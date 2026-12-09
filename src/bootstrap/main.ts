#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { ChromaVectorIndex } from "../adapters/chroma/vector-index.js";
import { OllamaEmbedder } from "../adapters/ollama/embedder.js";
import {
	createResponsesRuntime,
	readGuideSkills,
} from "../adapters/pi/runtime.js";
import { PiSessionStore } from "../adapters/pi/session-store.js";
import { PostgreSqlGuideRepository } from "../adapters/postgres/guide-repository.js";
import { migrate } from "../adapters/postgres/migrate.js";
import { RedisContextCache } from "../adapters/redis/context-cache.js";
import { BwikiSource } from "../adapters/web/bwiki-source.js";
import { parseWebGuide } from "../adapters/web/metadata-parser.js";
import { Clarification } from "../application/clarification.js";
import {
	createGuideTools,
	type LoadSupplement,
	registeredTurnTools,
	type SupplementConfiguration,
	type TurnTool,
} from "../application/guide-tools.js";
import {
	IngestError,
	IngestGuide,
	prepareGuide,
	webSupplement,
} from "../application/ingest-guide.js";
import {
	type AgentRuntime,
	type JsonObject,
	type JsonValue,
	observeSafely,
	type ToolDefinition,
} from "../application/ports/agent.js";
import type { GuideData } from "../application/ports/guide-data.js";
import {
	GuideRetrieval,
	type RetrievalLimits,
} from "../application/retrieve-guides.js";
import { RunTurn, type TurnActivity } from "../application/run-turn.js";
import {
	maintenanceMessage,
	parseMaintenance,
	type QuestionAvailability,
	runCli,
} from "../cli/runner.js";
import type { TerminologyEntry } from "../domain/query-scope.js";
import {
	readAnswerConfig,
	readCacheConfig,
	readConfig,
	readDatabaseConfig,
	readEnabledExtensions,
	readGuideStorageConfig,
	readTerminology,
	readWebConfig,
	TerminologyError,
} from "./config.js";

type QuestionRuntimeFactory = (context: {
	readonly cwd: string;
	readonly sessionManager: PiSessionStore["managerFor"];
}) => Promise<
	{ readonly runtime: AgentRuntime } & (
		| ({
				readonly mode: "guide";
				readonly terminology?: readonly TerminologyEntry[];
		  } & (
				| {
						readonly data: GuideData;
						readonly supplement?: SupplementConfiguration;
						readonly retrievalLimits?: RetrievalLimits;
				  }
				| { readonly tools: readonly TurnTool[] }
		  ))
		| { readonly mode: "general"; readonly tools: readonly TurnTool[] }
	)
>;

type ExtensionObserver = (event: TurnActivity) => void;

/** 由宿主代码显式登记，不能由配置指定文件或由模型加载。 */
export interface TrustedCliExtension {
	readonly name: string;
	readonly mode: "guide" | "general";
	activate(): {
		readonly tools: readonly {
			readonly definition: ToolDefinition;
			authorize(args: JsonObject): boolean;
			execute(args: JsonObject, signal: AbortSignal): Promise<JsonValue>;
		}[];
		readonly observe?: ExtensionObserver;
	};
}

function assembleTrustedExtensions(
	env: NodeJS.ProcessEnv,
	catalog: readonly TrustedCliExtension[],
	mode: TrustedCliExtension["mode"],
	reserved: readonly TurnTool[],
): { tools: readonly TurnTool[]; observers: readonly ExtensionObserver[] } {
	const names = readEnabledExtensions(env);
	const selected = names.map((name) => {
		const matching = catalog.filter((entry) => entry.name === name);
		if (matching.length !== 1) throw new Error("EXTENSION_NOT_REGISTERED");
		return matching[0];
	});
	const occupied = new Set(reserved.map(({ definition }) => definition.name));
	const tools: TurnTool[] = [];
	const observers: ExtensionObserver[] = [];
	for (const plugin of selected) {
		if (!plugin || plugin.mode !== mode) continue;
		const { tools: exposed, observe } = plugin.activate();
		for (const tool of exposed) {
			const { name } = tool.definition;
			// 扩展名称空间不与攻略工具、Skill 工具或 Pi 内建工具重叠。
			if (!/^ext_[a-z0-9_]{1,59}$/u.test(name) || occupied.has(name))
				throw new Error("EXTENSION_TOOL_CONFLICT");
			occupied.add(name);
			tools.push({
				definition: { ...tool.definition, registration: "trusted_extension" },
				authorize: (call) => tool.authorize(call.arguments) === true,
				async execute(call, signal) {
					signal.throwIfAborted();
					// 不接受扩展写入证据登记簿、补查状态或资料缺口。
					return { content: await tool.execute(call.arguments, signal) };
				},
			});
		}
		if (observe) observers.push(observe);
	}
	return { tools, observers };
}

export async function startCli(
	env: NodeJS.ProcessEnv = process.env,
	createQuestionRuntime?: QuestionRuntimeFactory,
	io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
	trustedExtensions: readonly TrustedCliExtension[] = [],
) {
	const config = readConfig(env);
	const cwd = process.cwd();
	const store = new PiSessionStore(config.sessionDirectory, cwd);
	const context: Parameters<QuestionRuntimeFactory>[0] = {
		cwd,
		sessionManager: (turnId) => store.managerFor(turnId),
	};
	let pool: pg.Pool | undefined;
	let loadSupplement: LoadSupplement | undefined;
	let cache: RedisContextCache | undefined;
	let availability: QuestionAvailability = {
		kind: "unavailable",
		code: "MODEL_NOT_CONFIGURED",
	};
	try {
		let questions = await createQuestionRuntime?.(context);
		if (!createQuestionRuntime) {
			const answer = await readAnswerConfig(env);
			if (answer) {
				availability = {
					kind: "unavailable",
					code: "GUIDE_STORAGE_UNAVAILABLE",
				};
				pool = new pg.Pool(await readDatabaseConfig(env));
				const data = createGuideStorage(pool, env);
				availability = {
					kind: "unavailable",
					code: "MODEL_CONFIGURATION_INVALID",
				};
				const runtime = await createResponsesRuntime({
					...context,
					...answer,
					contextWindow: config.limits.contextTokens,
					maxTokens: config.limits.maxOutputTokens,
				});
				const terminology = await readTerminology();
				const ingest = new IngestGuide(
					data.repository,
					data.embeddings,
					data.vectorIndex,
					data.config,
				);
				const source = new BwikiSource();
				loadSupplement = async (signal) => {
					const webConfig = await readWebConfig(env, signal).catch(() => {
						signal.throwIfAborted();
						return "WEB_SOURCE_UNAVAILABLE" as const;
					});
					const permits =
						typeof webConfig === "object"
							? webConfig.permits.filter((permit) => source.canFetch(permit))
							: [];
					if (!permits.length)
						return webConfig === "WEB_SOURCE_UNAVAILABLE"
							? webConfig
							: undefined;
					return webSupplement({
						source,
						permits,
						terms: terminology,
						parse: parseWebGuide,
						ingest,
						archive: (page, s) => data.repository.archiveIncomplete(page, s),
					});
				};
				questions = {
					runtime,
					data,
					terminology,
					mode: "guide",
				};
			}
		}
		if (questions) {
			try {
				const cacheConfig = readCacheConfig(env);
				if (cacheConfig) cache = new RedisContextCache(cacheConfig);
			} catch {
				// 缓存配置错误不应让合法的模型或离线历史变得不可用。
				process.stderr.write(
					"CONTEXT_CACHE_CONFIGURATION_INVALID：Redis 配置无效，使用本地会话。\n",
				);
			}
			const terms =
				questions.mode === "guide"
					? (questions.terminology ?? (await readTerminology()))
					: undefined;
			const refresh = loadSupplement;
			let extensions: ReturnType<typeof assembleTrustedExtensions> = {
				tools: [],
				observers: [],
			};
			try {
				extensions = assembleTrustedExtensions(
					env,
					trustedExtensions,
					questions.mode,
					"tools" in questions ? questions.tools : [],
				);
			} catch (error) {
				const code =
					error instanceof Error &&
					[
						"EXTENSION_CONFIGURATION_INVALID",
						"EXTENSION_NOT_REGISTERED",
						"EXTENSION_TOOL_CONFLICT",
					].includes(error.message)
						? error.message
						: "EXTENSION_LOAD_FAILED";
				process.stderr.write(`${code}：可信扩展未启用，继续正常问答。\n`);
			}
			const { tools: extensionTools, observers } = extensions;
			const diagnostics = env.TEYVAT_EVENT_DIAGNOSTICS === "1";
			const reportActivity: ExtensionObserver | undefined =
				diagnostics || observers.length
					? (event) => {
							if (diagnostics)
								process.stderr.write(
									`${JSON.stringify({ activity: event })}\n`,
								);
							for (const observe of observers)
								observeSafely(observe, { ...event });
						}
					: undefined;
			const skills =
				"data" in questions
					? await readGuideSkills(
							new URL("../../../resources/skills/", import.meta.url),
							["team-building"],
							(errorCode) =>
								process.stderr.write(
									`${errorCode}：配队指导未加载，继续正常问答。\n`,
								),
						)
					: [];
			const toolEnvironment =
				"data" in questions
					? (() => {
							const retrieval = new GuideRetrieval(
								questions.data,
								questions.retrievalLimits,
							);
							return refresh
								? async (
										turn: Parameters<ReturnType<typeof createGuideTools>>[0],
									) =>
										createGuideTools(
											retrieval,
											await refresh(turn.budget.signal),
											refresh,
											skills,
											extensionTools,
										)(turn)
								: createGuideTools(
										retrieval,
										questions.supplement,
										undefined,
										skills,
										extensionTools,
									);
						})()
					: registeredTurnTools([...questions.tools, ...extensionTools]);
			availability = {
				kind: "ready",
				turn: new RunTurn(
					questions.runtime,
					config.limits,
					toolEnvironment,
					(info) => {
						if (env.TEYVAT_DIAGNOSTICS === "1")
							process.stderr.write(`${JSON.stringify(info)}\n`);
					},
					new Clarification(terms, config.currentGameVersion),
					terms,
					cache,
					reportActivity,
				),
			};
		}
	} catch (error) {
		if (error instanceof TerminologyError)
			availability = { kind: "unavailable", code: error.code };
		else if (createQuestionRuntime) throw error;
		else if (
			availability.kind !== "unavailable" ||
			availability.code !== "GUIDE_STORAGE_UNAVAILABLE"
		)
			availability = {
				kind: "unavailable",
				code: "MODEL_CONFIGURATION_INVALID",
			};
	}
	try {
		await runCli(store, availability, io.input, io.output);
	} finally {
		await cache?.close();
		await pool?.end();
	}
}

function createGuideStorage(pool: pg.Pool, env: NodeJS.ProcessEnv) {
	const config = readGuideStorageConfig(env);
	return {
		config: config.embedding,
		repository: new PostgreSqlGuideRepository(pool, config.embedding.id),
		embeddings: new OllamaEmbedder(config.ollama, config.embedding),
		vectorIndex: new ChromaVectorIndex(
			config.chroma,
			config.collection,
			config.embedding,
		),
	};
}

async function readImport(file: string, signal: AbortSignal) {
	const ext = extname(file).toLowerCase();
	if (ext !== ".json" && ext !== ".md" && ext !== ".markdown")
		throw new IngestError("GUIDE_INVALID");
	let raw: string;
	try {
		const handle = await open(file, "r");
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > 1_048_576) throw new Error();
			const buffer = Buffer.alloc(stat.size + 1);
			let offset = 0;
			while (offset < buffer.length) {
				signal.throwIfAborted();
				const { bytesRead } = await handle.read(
					buffer,
					offset,
					buffer.length - offset,
				);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (offset !== stat.size) throw new Error();
			raw = new TextDecoder("utf-8", { fatal: true }).decode(
				buffer.subarray(0, offset),
			);
		} finally {
			await handle.close();
		}
	} catch {
		signal.throwIfAborted();
		throw new IngestError("GUIDE_INVALID");
	}
	return prepareGuide(
		raw,
		ext === ".json" ? "json" : "markdown",
		await readTerminology(),
	);
}

async function startMaintenance(args: readonly string[], env = process.env) {
	const command = parseMaintenance(args);
	if (!command) {
		console.error(maintenanceMessage("MAINTENANCE_USAGE"));
		process.exitCode = 2;
		return;
	}
	const controller = new AbortController();
	const cancel = () => controller.abort();
	process.once("SIGINT", cancel);
	process.once("SIGTERM", cancel);
	const signal = AbortSignal.any([
		controller.signal,
		AbortSignal.timeout(180_000),
	]);
	let pool: pg.Pool | undefined;
	try {
		const document =
			command.kind === "import"
				? await readImport(command.file, signal)
				: undefined;
		pool = new pg.Pool(await readDatabaseConfig(env));
		if (command.kind === "migrate") {
			const applied = await migrate(pool, signal);
			console.log(
				applied ? "已初始化攻略库。" : "攻略库迁移已执行，无需重复更新。",
			);
			return;
		}
		const { repository, embeddings, vectorIndex, config } = createGuideStorage(
			pool,
			env,
		);
		const ingest = new IngestGuide(repository, embeddings, vectorIndex, config);
		if (command.kind === "publish") {
			await ingest.publish(command.id, signal);
			console.log(`已发布攻略：${command.id}`);
		} else if (document) {
			const result = await ingest.import(document, command.publish, signal);
			console.log(
				`${result.published ? "已发布" : "待发布"}攻略：${result.id}`,
			);
		}
	} catch (error) {
		console.error(
			error instanceof Error && error.message.startsWith("配置 TEYVAT_")
				? error.message
				: maintenanceMessage(
						signal.aborted
							? "MAINTENANCE_TIMEOUT"
							: error instanceof IngestError
								? error.code
								: error instanceof Error &&
										error.message === "MIGRATION_CHECKSUM_MISMATCH"
									? "MIGRATION_CHECKSUM_MISMATCH"
									: "GUIDE_STORAGE_UNAVAILABLE",
					),
		);
		process.exitCode = 1;
	} finally {
		try {
			await pool?.end();
		} finally {
			process.removeListener("SIGINT", cancel);
			process.removeListener("SIGTERM", cancel);
		}
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
)
	await (process.argv.length > 2
		? startMaintenance(process.argv.slice(2))
		: startCli()
	).catch((error: unknown) => {
		console.error(
			error instanceof Error && error.message.startsWith("配置 TEYVAT_")
				? error.message
				: "CLI_START_FAILED：无法启动 TeyvatNotes。",
		);
		process.exitCode = 1;
	});
