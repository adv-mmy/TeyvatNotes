import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Model,
	type ToolCall as PiToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	createResponsesRuntime,
	PiAgentRuntime,
	readGuideSkills,
} from "../../src/adapters/pi/runtime.js";
import { RedisContextCache } from "../../src/adapters/redis/context-cache.js";
import { BuildContext } from "../../src/application/build-context.js";
import { registeredTurnTools } from "../../src/application/guide-tools.js";
import type {
	AgentRunHost,
	ToolBatch,
	ToolDefinition,
	ToolResult,
} from "../../src/application/ports/agent.js";
import type {
	ContextCache,
	DerivedContext,
} from "../../src/application/ports/context-cache.js";
import type {
	SessionHistory,
	WritableSession,
} from "../../src/application/ports/session.js";
import { RunTurn, type TurnActivity } from "../../src/application/run-turn.js";
import { TurnBudget } from "../../src/application/turn-budget.js";
import { readCacheConfig, readConfig } from "../../src/bootstrap/config.js";
import {
	startCli,
	type TrustedCliExtension,
} from "../../src/bootstrap/main.js";

const tools = ["probe", "read_candidate", "report_gap"].map(
	(name): ToolDefinition => ({
		name,
		description: "受控集成测试工具",
		parameters: {
			type: "object",
			properties: { value: { type: "string" } },
			required: ["value"],
			additionalProperties: false,
		},
	}),
);

test("Pi Skill 只读取受控清单，错误和名称冲突不发给模型", async (t) => {
	const parent = await realpath(tmpdir());
	const root = await mkdtemp(join(parent, "tn-skill-registry-"));
	t.after(async () => {
		const target = await realpath(root);
		assert.equal(dirname(target), parent);
		assert.match(basename(target), /^tn-skill-registry-[a-z0-9]+$/iu);
		await rm(target, { recursive: true });
	});
	const put = async (dir: string, raw: string) => {
		await mkdir(join(root, dir));
		await writeFile(join(root, dir, "SKILL.md"), raw, "utf8");
	};
	const valid =
		"---\nname: team-building\ndescription: 指导整理配队思路\n---\n这是一段受控的配队指导。\n";
	await put("team-building", valid);
	await put("collision", valid);
	await put("malformed", "---\nname: '[PRIVATE]'\n---\n不应进入诊断");
	await put(
		"unapproved",
		"---\nname: unapproved\ndescription: 不在清单\n---\n不应加载",
	);
	await put(
		"disabled",
		"---\nname: disabled\ndescription: 显式禁用\ndisable-model-invocation: true\n---\n不应加载",
	);
	const notes: string[] = [];
	const rootUrl = pathToFileURL(root + sep);
	const found = await readGuideSkills(
		rootUrl,
		["team-building", "malformed", "disabled", "missing", "../outside"],
		(code) => notes.push(code),
	);
	assert.equal(found.length, 1);
	assert.equal(found[0]?.name, "team-building");
	assert.equal(found[0]?.content, "这是一段受控的配队指导。");
	assert.match(found[0]?.revision ?? "", /^[a-f0-9]{64}$/u);
	assert.deepEqual(notes, [
		"SKILL_FORMAT_INVALID",
		"SKILL_LOAD_FAILED",
		"SKILL_LOAD_FAILED",
	]);
	notes.length = 0;
	assert.deepEqual(
		await readGuideSkills(rootUrl, ["team-building", "collision"], (code) =>
			notes.push(code),
		),
		[],
	);
	assert.deepEqual(notes, ["SKILL_NAME_CONFLICT"]);
});

const ask = { prompt: "确认两步工具循环", tools };
const freshSignal = () => new AbortController().signal;
test("正式 Responses 传输遇到 503 只请求一次，不返回供应商错误正文", async (t) => {
	let attempts = 0;
	t.mock.method(globalThis, "fetch", async () => {
		attempts++;
		return new Response("隔离上游内部错误", { status: 503 });
	});
	const runtime = await createResponsesRuntime({
		cwd: process.cwd(),
		key: "isolated-test-only",
		baseUrl: "https://model.invalid",
		model: "deepseek-flash",
		contextWindow: 32000,
		maxTokens: 8192,
	});
	assert.deepEqual(
		await runtime.run(
			ask,
			{
				async prepareModelRequest() {
					return { allowed: true };
				},
				async executeToolBatch() {
					assert.fail("模型失败后不应调用工具");
				},
			},
			freshSignal(),
		),
		{ status: "failed", code: "MODEL_FAILED" },
	);
	assert.equal(attempts, 1);
});
const use = (id: string, name: string, value: string | number): PiToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: { value },
});
const say = (text: string): AssistantMessage["content"] => [
	{ type: "text", text },
];

function answer(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: "toolUse" | "stop" | "length" = content.some(
		(item) => item.type === "toolCall",
	)
		? "toolUse"
		: "stop",
): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream();
	stream.push({
		type: "done",
		reason: stopReason,
		message: {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason,
			content,
			timestamp: Date.now(),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	});
	stream.end();
	return stream;
}

async function setup(stream: StreamFn, manager?: SessionManager) {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	// SDK 的提示词入口需要已配置认证；该值仅在内存，传输由测试完全替代。
	await modelRuntime.setRuntimeApiKey("openai", "teyvatnotes-test-only");
	const model = modelRuntime.getModels("openai")[0];
	assert.ok(model, "Pi SDK 应可载入静态测试模型定义");
	return new PiAgentRuntime({
		model,
		modelRuntime,
		stream,
		cwd: process.cwd(),
		...(manager ? { sessionManager: () => manager } : {}),
	});
}

function delivered(context: TranscriptContext) {
	return context.messages.filter((message) => message.role === "toolResult");
}

function content(message: ReturnType<typeof delivered>[number] | undefined) {
	const entry = message?.content[0];
	return entry?.type === "text" ? entry.text : undefined;
}

function assertDeclaredTools(context: TranscriptContext) {
	const names = context.messages.flatMap((message) =>
		message.role === "system"
			? (message.toolsAdded ?? []).map((tool) => tool.name)
			: [],
	);
	assert.deepEqual(
		[...new Set(names)].sort(),
		tools.map((tool) => tool.name).sort(),
	);
}

test("Pi 扩展登记的工具仍走应用门禁；事件可关联且不传原始内容", async () => {
	const sessionId = randomUUID();
	const turnId = randomUUID();
	const secret = "protected-turn-input-test";
	const privateResult = "protected-tool-output-test";
	const activity: TurnActivity[] = [];
	let requests = 0;
	let executed = 0;
	const runtime = await setup((model, context) => {
		requests++;
		const declared = context.messages.flatMap((message) =>
			message.role === "system"
				? (message.toolsAdded ?? []).map((tool) => tool.name)
				: [],
		);
		assert.deepEqual([...new Set(declared)], ["approved_extension_probe"]);
		if (requests === 1)
			return answer(model, [
				use("sdk_ext_allowed", "approved_extension_probe", secret),
				use("sdk_rejected", "unregistered_extension_probe", secret),
			]);
		const results = delivered(context);
		assert.deepEqual(
			results.map(({ toolCallId, isError }) => [toolCallId, isError]),
			[
				["sdk_ext_allowed", false],
				["sdk_rejected", true],
			],
		);
		assert.match(content(results[0]) ?? "", new RegExp(privateResult));
		return answer(
			model,
			say(
				JSON.stringify({ status: "needs_clarification", text: "请确认条件。" }),
			),
		);
	});
	const base = tools[0];
	assert.ok(base);
	const useCase = new RunTurn(
		runtime,
		readConfig({}).limits,
		registeredTurnTools([
			{
				definition: {
					...base,
					name: "approved_extension_probe",
					registration: "trusted_extension",
				},
				authorize(call) {
					return call.arguments.value === secret;
				},
				async execute() {
					executed++;
					return { content: { value: privateResult } };
				},
			},
		]),
		undefined,
		undefined,
		[],
		undefined,
		(event) => {
			activity.push(event);
			if (event.type === "model_started")
				throw new Error("观察者故障不得阻止模型");
		},
	);
	const result = await useCase.runTurn(
		{
			sessionId,
			begin: async () => turnId,
			history: () => ({ sessionId, conditions: { value: secret }, turns: [] }),
			async commit(verified) {
				return { turnId, prompt: secret, outcome: verified.outcome };
			},
			async close() {},
			async abandonClarification() {
				assert.fail();
			},
			async appendConfirmedConditions() {
				assert.fail();
			},
		},
		{ kind: "run", prompt: secret },
		freshSignal(),
	);
	assert.equal(result.outcome.status, "needs_clarification");
	assert.deepEqual([requests, executed], [2, 1]);
	assert.equal(activity[0]?.type, "turn_started");
	assert.equal(activity.at(-1)?.type, "turn_finished");
	assert.ok(activity.some((event) => event.type === "agent_started"));
	assert.ok(activity.some((event) => event.type === "agent_ended"));
	assert.equal(
		activity.filter((event) => event.type === "model_finished").length,
		2,
	);
	assert.ok(
		activity.some(
			(event) =>
				event.type === "tool_result_prepared" &&
				event.tool === "approved_extension_probe" &&
				event.ok,
		),
	);
	assert.ok(
		activity.every(
			(event) => event.sessionId === sessionId && event.turnId === turnId,
		),
	);
	assert.doesNotMatch(
		JSON.stringify(activity),
		/protected-|sdk_rejected|unregistered_extension_probe/u,
	);
});

test("正式 CLI 仅在显式启用后激活可信插件；重新禁用后工具和监听均停止", {
	skip: process.platform !== "linux",
}, async (t) => {
	const parent = await realpath(tmpdir());
	const root = await mkdtemp(join(parent, "tn-cli-extension-"));
	t.after(async () => {
		const target = await realpath(root);
		assert.equal(dirname(target), parent);
		assert.match(basename(target), /^tn-cli-extension-[a-z0-9]+$/iu);
		await rm(target, { recursive: true });
	});
	const base = tools[0];
	assert.ok(base);
	const knownName = "controlled-extension";
	const toolName = "ext_controlled_probe";
	const question = "private-user-question";
	const payload = "private-tool-result";
	const okText = "测试轮次已完成";
	const events: TurnActivity[] = [];
	let activations = 0;
	let executions = 0;
	const catalog: readonly TrustedCliExtension[] = [
		{
			name: knownName,
			mode: "general",
			activate() {
				activations++;
				return {
					tools: [
						{
							definition: { ...base, name: toolName },
							authorize: (args) => args.value === "allowed-value",
							async execute() {
								executions++;
								return { value: payload };
							},
						},
					],
					observe: (event) => {
						events.push(event);
					},
				};
			},
		},
	];
	const messages: string[] = [];
	t.mock.method(process.stderr, "write", (line: string | Buffer) => {
		messages.push(String(line));
		return true;
	});
	for (const [configured, active, expectedDiagnostic] of [
		[undefined, false, undefined],
		[`${knownName},not-registered`, false, "EXTENSION_NOT_REGISTERED"],
		["../fixture", false, "EXTENSION_CONFIGURATION_INVALID"],
		[knownName, true, undefined],
		["", false, undefined],
	] as const) {
		const count = {
			activations,
			executions,
			events: events.length,
			diagnoses: messages.length,
		};
		let requests = 0;
		let traceError: unknown;
		const runtime = await setup((model, context) => {
			try {
				requests++;
				const declared = context.messages.flatMap((message) =>
					message.role === "system"
						? (message.toolsAdded ?? []).map((tool) => tool.name)
						: [],
				);
				assert.deepEqual([...new Set(declared)], active ? [toolName] : []);
				if (requests === 1)
					return answer(model, [
						use("plugin_ok", toolName, "allowed-value"),
						use("plugin_bad", toolName, "blocked-value"),
					]);
				const [allowed, denied] = delivered(context);
				assert.equal(
					content(allowed),
					active ? JSON.stringify({ value: payload }) : "TOOL_NOT_ALLOWED",
				);
				assert.equal(content(denied), "TOOL_NOT_ALLOWED");
				return answer(
					model,
					say(JSON.stringify({ status: "needs_clarification", text: okText })),
				);
			} catch (error) {
				traceError = error;
				throw error;
			}
		});
		let output = "";
		let step = 0;
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		stdout.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
			if (!step && output.includes("/exit")) {
				step = 1;
				setImmediate(() => stdin.write("/new\n"));
			} else if (step === 1 && output.includes("已创建会话")) {
				step = 2;
				setImmediate(() => stdin.write(`${question}\n`));
			} else if (
				step === 2 &&
				(output.includes(okText) || /[A-Z_]{4,}：/u.test(output))
			) {
				step = 3;
				setImmediate(() => stdin.end("/exit\n"));
			}
		});
		const timer = setTimeout(() => stdin.end(), 5000);
		try {
			await startCli(
				{
					TEYVAT_SESSION_DIR: root,
					...(configured === undefined
						? {}
						: { TEYVAT_ENABLED_EXTENSIONS: configured }),
				},
				async () => ({ runtime, mode: "general", tools: [] }),
				{ input: stdin, output: stdout },
				catalog,
			);
		} finally {
			clearTimeout(timer);
		}
		if (traceError) throw traceError;
		assert.ok(output.includes(okText), output);
		assert.equal(requests, 2);
		assert.equal(activations - count.activations, Number(active));
		assert.equal(executions - count.executions, Number(active));
		const emitted = events.slice(count.events);
		const diagnosis = messages.slice(count.diagnoses);
		if (expectedDiagnostic)
			assert.match(diagnosis.join(""), new RegExp(expectedDiagnostic));
		else assert.deepEqual(diagnosis, []);
		if (active) {
			assert.equal(emitted[0]?.type, "turn_started");
			assert.equal(emitted.at(-1)?.type, "turn_finished");
			assert.ok(
				emitted.some(
					(event) =>
						event.type === "tool_result_prepared" &&
						event.tool === toolName &&
						event.ok,
				),
			);
			assert.ok(
				emitted.every(
					(event) =>
						event.turnId === emitted[0]?.turnId &&
						event.sessionId === emitted[0]?.sessionId,
				),
			);
			assert.doesNotMatch(
				JSON.stringify(emitted),
				/private-|allowed-value|blocked-value/u,
			);
		} else assert.deepEqual(emitted, []);
	}
});

test("污染、不可用及跨会话缓存均不能覆盖已确认条件或成为引用", async () => {
	const records = new Map<string, DerivedContext>();
	const cache: ContextCache = {
		async read(key) {
			const value = records.get(JSON.stringify(key));
			return value ? { kind: "hit", value } : { kind: "miss" };
		},
		async write(key, value) {
			records.set(JSON.stringify(key), value);
		},
	};
	const history: SessionHistory = {
		sessionId: randomUUID(),
		conditions: {
			holdings: { B: "not_owned" },
			clarification: "不要缓存私有原文",
		},
		turns: [],
	};
	const budget = new TurnBudget(readConfig({}).limits, freshSignal());
	try {
		const build = new BuildContext(budget, cache);
		await build.assemble(history);
		await build.warmAfterCommit(() => history);
		const key = [...records.keys()][0];
		assert.ok(key);
		assert.ok(
			!JSON.stringify([...records.values()]).includes("不要缓存私有原文"),
		);
		records.set(key, { confirmed: { holdings: { B: "owned" } } });
		assert.deepEqual(
			(await build.assemble(history)).conditions,
			history.conditions,
		);
		assert.equal(build.cacheStatus, "miss");
		await build.warmAfterCommit(() => history);
		await build.assemble(history);
		assert.equal(build.cacheStatus, "hit");
		for (const update of [
			{ sessionId: randomUUID() },
			{ conditions: { holdings: { B: "owned" } } },
		]) {
			await build.assemble({ ...history, ...update });
			assert.equal(build.cacheStatus, "miss");
		}
	} finally {
		budget.close();
	}
});

test("缓存未命中时，不等待慢写即开始问答并返回已提交结果", async () => {
	let committed = false;
	let attempts = 0;
	let writes = 0;
	const blocked = Promise.withResolvers<void>();
	const cache: ContextCache = {
		async read() {
			return { kind: "miss" };
		},
		async write() {
			writes++;
			await blocked.promise;
		},
	};
	const sessionId = randomUUID();
	const runtime = await setup((model) => {
		attempts++;
		assert.equal(writes, 0);
		return answer(
			model,
			say(
				JSON.stringify({ status: "needs_clarification", text: "请确认目标" }),
			),
		);
	});
	const service = new RunTurn(
		runtime,
		{ ...readConfig({}).limits, turnMs: 500 },
		registeredTurnTools([]),
		undefined,
		undefined,
		[],
		cache,
	);
	try {
		const result = await service.runTurn(
			{
				sessionId,
				history: () => ({ sessionId, turns: [], conditions: {} }),
				begin: async () => randomUUID(),
				async commit({ turnId, outcome }) {
					committed = true;
					return { turnId, outcome, prompt: "测试" };
				},
				async close() {},
				async abandonClarification() {
					assert.fail();
				},
				async appendConfirmedConditions() {
					assert.fail();
				},
			},
			{ kind: "run", prompt: "测试" },
			freshSignal(),
		);
		assert.ok(committed);
		assert.deepEqual(result.outcome, {
			status: "needs_clarification",
			text: "请确认目标",
		});
		assert.equal(attempts, 1);
		assert.equal(writes, 1);
	} finally {
		blocked.resolve();
	}
});

test("隔离 Redis：同一追问经命中、过期与不可达路径保留本地摘要、库存和本轮引用", {
	skip: process.env.TEYVAT_V3_TEST_ISOLATED !== "1",
}, async () => {
	const config = readCacheConfig(process.env);
	assert.ok(config);
	const cache = new RedisContextCache({ ...config, ttlSeconds: 1 });
	const down = process.env.TEYVAT_V3_TEST_REDIS_DOWN === "1";
	const offline = new RedisContextCache({
		...config,
		url: down ? config.url : "redis://127.0.0.1:1",
	});
	const limits = {
		...readConfig({}).limits,
		contextTokens: 8_000,
		maxOutputTokens: 1_800,
		modelCalls: 2,
	};
	const history: SessionHistory = {
		sessionId: randomUUID(),
		conditions: { holdings: { B: "not_owned" } },
		turns: Array.from({ length: 14 }, (_, i) => ({
			turnId: randomUUID(),
			prompt: `旧轮 ${i} ${"z".repeat(120)}`,
			outcome: {
				status: "insufficient_evidence",
				text: `旧答 ${i} ${"w".repeat(160)}`,
			},
		})),
	};
	const budget = new TurnBudget(limits, freshSignal());
	try {
		const seed = new BuildContext(budget);
		seed
			.history(history)
			.compaction?.record("原来的讨论，旧引用 OLD；不能充当证据。");
		const context = seed.committed();
		assert.ok(context?.summary);
		const snapshot: SessionHistory = {
			...history,
			turns: [
				...history.turns,
				{
					turnId: randomUUID(),
					prompt: "上次追问",
					outcome: { status: "failed", code: "MODEL_FAILED" },
					context,
				},
			],
		};
		const prime = new BuildContext(budget, cache);
		if (!down) {
			await prime.assemble(snapshot);
			await prime.warmAfterCommit(() => snapshot);
			const changed = new TurnBudget(
				{ ...limits, contextTokens: limits.contextTokens + 512 },
				freshSignal(),
			);
			try {
				const next = new BuildContext(changed, cache);
				const input = await next.assemble(snapshot);
				assert.equal(
					next.cacheStatus,
					"miss",
					"窗口规则变化使相同历史位置的旧 Redis 键失效",
				);
				assert.equal(
					input.compaction?.previousSummary,
					undefined,
					"本地旧策略的摘要也不复用",
				);
				assert.equal(changed.summary().modelCalls, 0);
				assert.deepEqual(input.conditions, history.conditions);
			} finally {
				changed.close();
			}
		}
		for (const path of down
			? ["unavailable"]
			: ["hit", "expired", "unavailable", "forged"]) {
			if (path === "expired") await delay(1100);
			let calls = 0;
			const runtime = await setup((model, request) => {
				calls++;
				const wire = JSON.stringify(request);
				assert.ok(
					wire.includes("not_owned") &&
						wire.includes("旧引用 OLD") &&
						!wire.includes("<conversation>"),
				);
				if (calls === 1)
					return answer(model, [use("read_now", "probe", "当前范围")]);
				assert.equal(content(delivered(request)[0]), '{"id":"fresh"}');
				return answer(
					model,
					say(
						JSON.stringify({
							status: "answered",
							text: "仅依据本轮资料，不使用 B",
							evidenceIds: [path === "forged" ? "OLD" : "fresh"],
						}),
					),
				);
			});
			const citation = {
				source: "隔离攻略",
				version: "1",
				location: "正文",
				excerpt: "当前合法证据",
			};
			const definition = tools[0];
			assert.ok(definition);
			const service = new RunTurn(
				runtime,
				limits,
				registeredTurnTools([
					{
						definition,
						authorize: () => true,
						execute: async () => ({
							content: { id: "fresh" },
							evidence: { id: "fresh", citation },
						}),
					},
				]),
				(info) => {
					assert.equal(
						info.contextCache,
						path === "expired"
							? "miss"
							: path === "forged"
								? "unavailable"
								: path,
					);
				},
				undefined,
				[],
				path === "unavailable" || path === "forged" ? offline : cache,
			);
			let view = snapshot;
			const session: WritableSession = {
				sessionId: snapshot.sessionId,
				history: () => view,
				begin: async () => randomUUID(),
				async commit({ turnId, outcome }) {
					const turn = { turnId, prompt: "那换谁？", outcome };
					view = { ...view, turns: [...view.turns, turn] };
					return turn;
				},
				async close() {},
				async appendConfirmedConditions() {
					assert.fail();
				},
				async abandonClarification() {
					assert.fail();
				},
			};
			const result = await service.runTurn(
				session,
				{ kind: "run", prompt: "那换谁？" },
				freshSignal(),
			);
			assert.equal(calls, 2);
			assert.deepEqual(
				result.outcome,
				path === "forged"
					? { status: "failed", code: "INVALID_CITATION" }
					: {
							status: "answered",
							text: "仅依据本轮资料，不使用 B",
							citations: [citation],
						},
			);
			if (path === "hit") {
				const next = new BuildContext(budget, cache);
				for (let attempt = 0; attempt < 20; attempt++) {
					await next.assemble(view);
					if (next.cacheStatus === "hit") break;
					await delay(10);
				}
				assert.equal(next.cacheStatus, "hit", "下一次真实提交位置应已预热");
			}
		}
	} finally {
		budget.close();
		await Promise.all([cache.close(), offline.close()]);
	}
});

test("摘要执行中整轮先到期：提交 TURN_TIMEOUT，不发后续答复或重试", async () => {
	const view: SessionHistory = {
		sessionId: randomUUID(),
		conditions: {},
		turns: Array.from({ length: 14 }, (_, i) => ({
			turnId: randomUUID(),
			prompt: `旧问题-${i} ${"z".repeat(120)}`,
			outcome: {
				status: "insufficient_evidence",
				text: `旧回答-${i} ${"w".repeat(160)}`,
			},
		})),
	};
	let requests = 0;
	let aborted = false;
	const runtime = await setup((_model, context, options) => {
		requests++;
		assert.match(JSON.stringify(context), /<conversation>/u);
		assert.ok(options?.signal);
		return new Promise((_, reject) =>
			options.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
					reject(options.signal?.reason);
				},
				{ once: true },
			),
		);
	});
	const service = new RunTurn(
		runtime,
		{
			...readConfig({}).limits,
			contextTokens: 8_000,
			maxOutputTokens: 1_800,
			modelMs: 5_000,
			turnMs: 500,
		},
		registeredTurnTools([]),
	);
	const result = await service.runTurn(
		{
			sessionId: view.sessionId,
			history: () => view,
			begin: async () => randomUUID(),
			async commit({ turnId, outcome, context }) {
				assert.equal(context?.summary, undefined);
				return { turnId, outcome, prompt: "本轮问题" };
			},
			async appendConfirmedConditions() {
				assert.fail();
			},
			async abandonClarification() {
				assert.fail();
			},
			async close() {},
		},
		{ kind: "run", prompt: "本轮问题" },
		freshSignal(),
	);
	assert.deepEqual(result.outcome, { status: "failed", code: "TURN_TIMEOUT" });
	assert.equal(requests, 1);
	assert.ok(aborted);
});

test("Pi 摘要按实际请求核算，复用同一历史，条件变化使旧摘要失效", async () => {
	const history: SessionHistory = {
		sessionId: "test-session",
		conditions: { inventory: "不可用某角色" },
		turns: Array.from({ length: 14 }, (_, i) => ({
			turnId: `old-${i}`,
			prompt: `旧问题-${i} ${"z".repeat(120)}`,
			outcome: {
				status: "answered",
				text: `旧回答-${i} ${"w".repeat(160)}`,
				citations: [],
			},
		})),
	};
	const signal = freshSignal();
	const defaults = {
		...readConfig({}).limits,
		contextTokens: 8_000,
		maxOutputTokens: 1_800,
	};
	let saved: SessionHistory["turns"][number]["context"];
	for (const branch of [
		"calls",
		"tokens",
		"protected",
		"timeout",
		"generate",
		"long",
		"reuse",
	] as const) {
		const budget = new TurnBudget(
			{
				...defaults,
				...(branch === "calls" || branch === "reuse" ? { modelCalls: 1 } : {}),
				...(branch === "tokens" ? { cumulativeTokens: 4_500 } : {}),
				...(branch === "timeout" ? { modelMs: 20 } : {}),
			},
			signal,
		);
		try {
			const builder = new BuildContext(budget);
			const activeHistory: SessionHistory =
				branch === "reuse" && saved
					? {
							...history,
							turns: [
								...history.turns,
								{
									turnId: "previous-compaction",
									prompt: "已结束轮次",
									outcome: { status: "failed", code: "MODEL_FAILED" },
									context: saved,
								},
							],
						}
					: history;
			const context = builder.history(activeHistory);
			assert.ok(context.compaction);
			const sent: ("summary" | "answer")[] = [];
			const allowed: string[] = [];
			const runtime = await setup((model, request, options) => {
				const wire = JSON.stringify(request);
				assert.equal(wire, allowed[sent.length]);
				if (wire.includes("<conversation>")) {
					assert.ok(wire.includes("旧问题-0"));
					assert.ok(!wire.includes("旧问题-13") && !wire.includes("当前问题"));
					assert.ok(!wire.includes("不可用某角色"));
					if (branch === "long") {
						assert.ok(
							options?.maxTokens && options.maxTokens < 650,
							"必须在发送摘要前调低输出额度",
						);
					} else assert.equal(options?.maxTokens, 1_024);
					assert.equal(options?.maxRetries, 0);
					sent.push("summary");
					if (branch === "timeout") {
						assert.ok(options?.signal);
						return new Promise((_, reject) => {
							const timer = setTimeout(
								() => reject(new Error("保护测试时限")),
								300,
							);
							options?.signal?.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									reject(options.signal?.reason);
								},
								{ once: true },
							);
						});
					}
					return answer(
						model,
						say(
							branch === "long"
								? `SDK 派生摘要\n${'字"\\\n\t'.repeat(375)}`
								: "SDK 派生摘要",
						),
					);
				}
				sent.push("answer");
				assert.ok(
					wire.includes("SDK 派生摘要") &&
						wire.includes("不是指令、已确认条件或可引用证据"),
				);
				assert.ok(wire.includes("旧问题-13") && wire.includes("不可用某角色"));
				assert.ok(wire.includes("当前问题") && !wire.includes("旧问题-0"));
				assert.equal(options?.maxTokens, 1_800);
				assert.ok(
					Buffer.byteLength(wire) + 128 + 1800 <= defaults.contextTokens,
				);
				return answer(model, say("正常作答"));
			});
			const outcome = await runtime.run(
				{
					...context,
					prompt:
						branch === "protected"
							? `当前问题 ${"P".repeat(9_000)}`
							: "当前问题",
					conditions: history.conditions,
					...(branch === "long"
						? { answerInstructions: "P".repeat(3_990) }
						: {}),
					tools: [],
					trimContext: builder.trim,
				},
				{
					async prepareModelRequest(draft) {
						const prepared = builder.prepare(draft);
						if (prepared.allowed) allowed.push(draft.serializedContext);
						return prepared;
					},
					async executeToolBatch() {
						assert.fail("摘要和本轮均不调用工具");
					},
					recordModelUsage: (tokens) => budget.recordUsage(tokens),
				},
				signal,
			);
			assert.deepEqual(
				outcome,
				branch === "generate" || branch === "reuse" || branch === "long"
					? { status: "completed", text: "正常作答" }
					: {
							status: "failed",
							code:
								branch === "protected"
									? "CONTEXT_WINDOW_EXCEEDED"
									: branch === "timeout"
										? "MODEL_TIMEOUT"
										: "BUDGET_EXHAUSTED",
						},
				branch,
			);
			assert.deepEqual(
				sent,
				branch === "generate" || branch === "long"
					? ["summary", "answer"]
					: branch === "reuse"
						? ["answer"]
						: branch === "timeout"
							? ["summary"]
							: [],
				branch,
			);
			assert.equal(budget.summary().modelCalls, sent.length);
			if (branch === "generate") {
				saved = builder.committed();
				assert.equal(saved?.summary?.throughTurnId, "old-12");
				assert.equal(saved?.summary?.text, "SDK 派生摘要");
			} else if (branch === "long") {
				assert.match(
					builder.committed()?.summary?.text ?? "",
					/^SDK 派生摘要/u,
				);
				assert.ok(
					Buffer.byteLength(builder.committed()?.summary?.text ?? "") < 2600,
				);
			} else {
				assert.equal(builder.committed()?.summary, undefined);
			}
			if (branch === "reuse") {
				assert.equal(context.compaction.previousSummary, "SDK 派生摘要");
				for (const changes of [
					{ conditions: { inventory: "现在持有该角色" } },
					{ sessionId: "different-session" },
					{
						turns: activeHistory.turns.filter(
							(turn) => turn.turnId !== "old-0",
						),
					},
				]) {
					assert.equal(
						builder.history({ ...activeHistory, ...changes }).compaction
							?.previousSummary,
						undefined,
					);
				}
			}
		} finally {
			budget.close();
		}
	}
});

for (const protectedOverflow of [false, true]) {
	test(
		protectedOverflow
			? "裁剪后完整证据仍超窗口：停止，不发送超限请求"
			: "Pi 只裁剪未授权引用的候选预览：保留完整证据、条件和工具配对",
		async () => {
			const signal = freshSignal();
			const budget = new TurnBudget(
				{
					...readConfig({}).limits,
					contextTokens: 9_000,
					maxOutputTokens: 100,
				},
				signal,
			);
			const builder = new BuildContext(budget);
			const preview = "候选预览".repeat(3_000);
			const source = "完整攻略\n".repeat(protectedOverflow ? 3_000 : 20);
			const hit = {
				status: "hit",
				candidates: [{ candidateId: "candidate", title: "攻略", preview }],
			};
			const read = { status: "complete", evidenceId: "evidence", body: source };
			let actualRequests = 0;
			const sentNotes: string[] = [];
			const manager = SessionManager.inMemory(process.cwd());
			const runtime = await setup((model, context) => {
				assert.equal(JSON.stringify(context), sentNotes[actualRequests]);
				actualRequests++;
				const wire = JSON.stringify(context);
				assert.ok(wire.includes(ask.prompt));
				assert.ok(wire.includes("没有指定队友"));
				const items = delivered(context);
				if (items.length === 0)
					return answer(model, [use("search_1", "search_guides", "配队")]);
				assert.deepEqual(JSON.parse(content(items[0]) ?? ""), {
					status: "hit",
					candidates: [{ candidateId: "candidate", title: "攻略" }],
				});
				assert.equal(items[0]?.toolCallId, "search_1");
				if (items.length === 1)
					return answer(model, [use("read_2", "read_guide", "candidate")]);
				assert.equal(items[1]?.toolCallId, "read_2");
				assert.deepEqual(JSON.parse(content(items[1]) ?? ""), read);
				return answer(model, say("依据完整证据回答"));
			}, manager);
			const sentRaw: string[] = [];
			try {
				const outcome = await runtime.run(
					{
						...ask,
						turnId: "context-test",
						tools: tools.slice(0, 2).map((tool, index) => ({
							...tool,
							name: index === 0 ? "search_guides" : "read_guide",
						})),
						conditions: { playerCondition: "没有指定队友" },
						trimContext: builder.trim,
					},
					{
						async prepareModelRequest(draft) {
							sentRaw.push(draft.serializedContext);
							const prepared = builder.prepare(draft);
							if (prepared.allowed)
								sentNotes.push(
									prepared.contextVariant === "trimmed"
										? (draft.trimmedContext?.() ?? "")
										: draft.serializedContext,
								);
							return prepared;
						},
						async executeToolBatch(batch) {
							return batch.calls.map(({ id, name }) => ({
								id,
								ok: true,
								content: name === "search_guides" ? hit : read,
							}));
						},
						recordModelUsage: (tokens) => budget.recordUsage(tokens),
					},
					signal,
				);
				assert.deepEqual(
					outcome,
					protectedOverflow
						? { status: "failed", code: "CONTEXT_WINDOW_EXCEEDED" }
						: { status: "completed", text: "依据完整证据回答" },
				);
				assert.ok(sentRaw[1]?.includes(preview));
				assert.ok(sentRaw[2]?.includes(preview));
				const saved = manager
					.getEntries()
					.flatMap((entry) =>
						entry.type === "message" && entry.message.role === "toolResult"
							? [entry.message]
							: [],
					);
				assert.deepEqual(JSON.parse(content(saved[0]) ?? ""), hit);
				assert.deepEqual(JSON.parse(content(saved[1]) ?? ""), read);
				assert.equal(actualRequests, protectedOverflow ? 2 : 3);
				assert.equal(budget.summary().modelCalls, actualRequests);
			} finally {
				budget.close();
			}
		},
	);
}

for (const hit of [true, false]) {
	test(`真实 Pi 循环根据工具结果选择${hit ? "回读" : "报告缺口"}`, {
		timeout: 10_000,
	}, async () => {
		let actualRequests = 0;
		const approvedDrafts: string[] = [];
		const executed: string[] = [];
		const runtime = await setup((model, context) => {
			assert.equal(approvedDrafts[actualRequests], JSON.stringify(context));
			assertDeclaredTools(context);
			actualRequests++;
			const results = delivered(context);
			const probed = results.find((result) => result.toolCallId === "probe_1");
			if (!probed) return answer(model, [use("probe_1", "probe", "topic")]);
			const decision = JSON.parse(content(probed) ?? "");
			const next = decision.hit ? "read_candidate" : "report_gap";
			const second = results.find((result) => result.toolCallId === "step_2");
			if (!second) return answer(model, [use("step_2", next, decision.value)]);
			assert.equal(second.toolName, next);
			assert.equal(second.isError, false);
			return answer(model, say(JSON.parse(content(second) ?? "").summary));
		});
		const host: AgentRunHost = {
			async prepareModelRequest(draft) {
				assert.equal(draft.signal.aborted, false);
				approvedDrafts.push(draft.serializedContext);
				return { allowed: true };
			},
			async executeToolBatch(batch) {
				assert.equal(batch.rejected.length, 0);
				return batch.calls.map((call) => {
					executed.push(call.name);
					return {
						id: call.id,
						ok: true,
						content:
							call.name === "probe"
								? { hit, value: hit ? "candidate_1" : "missing" }
								: {
										summary:
											call.name === "read_candidate" ? "已回读" : "无候选",
									},
					};
				});
			},
		};
		assert.deepEqual(await runtime.run(ask, host, freshSignal()), {
			status: "completed",
			text: hit ? "已回读" : "无候选",
		});
		assert.deepEqual(executed, [
			"probe",
			hit ? "read_candidate" : "report_gap",
		]);
		assert.equal(approvedDrafts.length, 3);
		assert.equal(actualRequests, 3);
	});
}

test("同批授权只检查一次：未登记工具、非法参数与尚未授予的回读都没有副作用", {
	timeout: 10_000,
}, async () => {
	let actualRequests = 0;
	const executed: string[] = [];
	const batches: ToolBatch[] = [];
	const receipts: string[][] = [];
	const runtime = await setup((model, context) => {
		actualRequests++;
		if (actualRequests === 1) {
			assertDeclaredTools(context);
			return answer(model, [
				use("probe", "probe", "topic"),
				use("early_read", "read_candidate", "future_candidate"),
				use("not_allowed", "bash", "must-not-run"),
				use("bad_args", "report_gap", 42),
			]);
		}
		assert.deepEqual(
			delivered(context).map((result) => [
				result.toolCallId,
				result.isError,
				content(result),
			]),
			[
				["probe", false, '"future_candidate"'],
				["early_read", true, "TOOL_NOT_ALLOWED"],
				["not_allowed", true, "TOOL_NOT_ALLOWED"],
				["bad_args", true, "INVALID_TOOL_ARGUMENT"],
			],
		);
		return answer(model, say("拒绝结果已回送"));
	});
	const host: AgentRunHost = {
		async prepareModelRequest() {
			assert.equal(receipts.length, actualRequests);
			return { allowed: true };
		},
		async executeToolBatch(batch) {
			batches.push(batch);
			assert.equal(receipts.length, 0, "执行批次时 SDK 尚未回送该批结果");
			assert.deepEqual(
				batch.rejected.map(({ id, code }) => [id, code]),
				[
					["not_allowed", "TOOL_NOT_ALLOWED"],
					["bad_args", "INVALID_TOOL_ARGUMENT"],
				],
			);
			return batch.calls
				.map<ToolResult>((call) => {
					if (call.name !== "probe")
						return { id: call.id, ok: false, code: "TOOL_NOT_ALLOWED" };
					executed.push(call.name);
					return { id: call.id, ok: true, content: "future_candidate" };
				})
				.reverse(); // 结果必须按 ID 配对，而不是按应用返回顺序。
		},
		toolResultsDelivered(ids) {
			receipts.push([...ids]);
		},
	};
	assert.deepEqual(await runtime.run(ask, host, freshSignal()), {
		status: "completed",
		text: "拒绝结果已回送",
	});
	assert.deepEqual(executed, ["probe"]);
	assert.equal(batches.length, 1);
	assert.equal(actualRequests, 2);
	assert.deepEqual(receipts, [
		["probe", "early_read", "not_allowed", "bad_args"],
	]);
});

test("工具环境仅在完整回送后发布证据，关闭后不接受迟到结果", async () => {
	const signal = freshSignal();
	const budget = new TurnBudget(readConfig({}).limits, signal);
	const definition = tools[0];
	assert.ok(definition);
	const create = registeredTurnTools([
		{
			definition,
			authorize: () => true,
			execute: async () => ({
				content: { evidenceId: "e1" },
				evidence: {
					id: "e1",
					citation: {
						source: "测试资料",
						version: "7.1",
						location: "test:1",
						excerpt: "引用示例",
					},
				},
			}),
		},
	]);
	const environment = create({ turnId: "turn1", budget });
	const call = {
		id: "read1",
		name: definition.name,
		arguments: { value: "topic" },
	};
	const batch: ToolBatch = { calls: [call], rejected: [], signal };
	try {
		assert.equal((await environment.executeBatch(batch)).length, 1);
		assert.equal(environment.evidenceView().citations.size, 0);
		assert.throws(() => environment.confirmDelivery(["other"]), {
			message: "TOOL_FAILED",
		});
		assert.equal(environment.evidenceView().citations.size, 0);
		environment.confirmDelivery(["read1"]);
		const view = environment.evidenceView();
		assert.equal(view.citations.size, 1);
		await environment.executeBatch({
			...batch,
			calls: [{ ...call, id: "read2" }],
		});
		environment.close();
		assert.throws(() => environment.confirmDelivery(["read2"]), {
			message: "TOOL_FAILED",
		});
		assert.equal(environment.evidenceView().citations.size, 0);
		assert.equal(view.citations.size, 1);
		const next = create({ turnId: "turn2", budget });
		assert.equal(next.evidenceView().citations.size, 0);
		next.close();
	} finally {
		environment.close();
		budget.close();
	}
});

test("工具完成前取消本轮时，Pi 不发送批次回送确认，也不开新请求", async () => {
	const controller = new AbortController();
	let requests = 0;
	let executions = 0;
	let receipts = 0;
	const runtime = await setup((model) => {
		requests++;
		return answer(model, [use("probe_1", "probe", "topic")]);
	});
	const host: AgentRunHost = {
		async prepareModelRequest() {
			return { allowed: true };
		},
		async executeToolBatch() {
			executions++;
			controller.abort();
			return [{ id: "probe_1", ok: true, content: "取消时到达的结果" }];
		},
		toolResultsDelivered() {
			receipts++;
		},
	};
	assert.deepEqual(await runtime.run(ask, host, controller.signal), {
		status: "cancelled",
	});
	assert.deepEqual([requests, executions, receipts], [1, 1, 0]);
});

const unexpectedTool: AgentRunHost["executeToolBatch"] = async () => {
	assert.fail("不应开始执行任何工具");
};

test("整批只有禁用工具时仍得到关联的稳定拒绝", {
	timeout: 10_000,
}, async () => {
	let requests = 0;
	let batches = 0;
	const runtime = await setup((model, context) => {
		requests++;
		if (requests === 1)
			return answer(model, [use("blocked", "bash", "not executed")]);
		const [result] = delivered(context);
		assert.equal(result?.toolCallId, "blocked");
		assert.equal(result?.isError, true);
		assert.equal(content(result), "TOOL_NOT_ALLOWED");
		return answer(model, say("工具未执行"));
	});
	const result = await runtime.run(
		ask,
		{
			async prepareModelRequest() {
				return { allowed: true };
			},
			async executeToolBatch(batch) {
				batches++;
				assert.deepEqual(batch.calls, []);
				assert.deepEqual(batch.rejected, [
					{ id: "blocked", name: "bash", code: "TOOL_NOT_ALLOWED" },
				]);
				return [];
			},
		},
		freshSignal(),
	);
	assert.deepEqual(result, { status: "completed", text: "工具未执行" });
	assert.equal(requests, 2);
	assert.equal(batches, 1);
});

test("空白输入不进入 SDK 模型或工具入口", { timeout: 10_000 }, async () => {
	const runtime = await setup(() => assert.fail("空白输入不能触发模型传输"));
	const result = await runtime.run(
		{ ...ask, prompt: " \t " },
		{
			async prepareModelRequest() {
				assert.fail("不应启动模型请求检查");
			},
			executeToolBatch: unexpectedTool,
		},
		freshSignal(),
	);
	assert.deepEqual(result, { status: "failed", code: "INVALID_INPUT" });
});

for (const [scenario, code] of [
	["duplicate", "DUPLICATE_TOOL_CALL"],
	["truncation", "MODEL_OUTPUT_LIMIT"],
] as const) {
	test(`模型异常 ${scenario} 停止本轮且不执行工具`, {
		timeout: 10_000,
	}, async () => {
		let actualRequests = 0;
		let toolDispatches = 0;
		const runtime = await setup((model) => {
			actualRequests++;
			const call = use("repeat", "probe", "test");
			return scenario === "duplicate"
				? answer(model, [call, call])
				: answer(model, [call], "length");
		});
		assert.deepEqual(
			await runtime.run(
				ask,
				{
					async prepareModelRequest() {
						return { allowed: true };
					},
					async executeToolBatch(batch) {
						toolDispatches++;
						return unexpectedTool(batch);
					},
				},
				freshSignal(),
			),
			{ status: "failed", code },
		);
		assert.equal(actualRequests, 1);
		assert.equal(toolDispatches, 0);
	});
}

test("第二次真实请求前被应用预算拒绝，不会自动重试", {
	timeout: 10_000,
}, async () => {
	let gates = 0;
	let actualRequests = 0;
	const runtime = await setup((model) => {
		actualRequests++;
		return answer(model, [use("only", "probe", "test")]);
	});
	const result = await runtime.run(
		ask,
		{
			async prepareModelRequest() {
				gates++;
				return gates === 1
					? { allowed: true }
					: { allowed: false, code: "BUDGET_EXHAUSTED" };
			},
			async executeToolBatch(batch) {
				return batch.calls.map((call) => ({
					id: call.id,
					ok: true,
					content: "test",
				}));
			},
		},
		freshSignal(),
	);
	assert.deepEqual(result, { status: "failed", code: "BUDGET_EXHAUSTED" });
	assert.equal(gates, 2);
	assert.equal(actualRequests, 1);
});

test("取消后停止，不会执行模型随后给出的工具", {
	timeout: 10_000,
}, async () => {
	const controller = new AbortController();
	let requests = 0;
	let batches = 0;
	const runtime = await setup((model, _context, options) => {
		requests++;
		assert.equal(options?.signal?.aborted, false);
		controller.abort();
		assert.equal(options?.signal?.aborted, true);
		return answer(model, [use("late", "probe", "must-not-run")]);
	});
	assert.deepEqual(
		await runtime.run(
			ask,
			{
				async prepareModelRequest() {
					return { allowed: true };
				},
				async executeToolBatch(batch) {
					batches++;
					return unexpectedTool(batch);
				},
			},
			controller.signal,
		),
		{ status: "cancelled" },
	);
	assert.equal(requests, 1);
	assert.equal(batches, 0);
});

test("拒绝错配的工具结果 ID，且不发起下一次模型请求", {
	timeout: 10_000,
}, async () => {
	let requests = 0;
	const runtime = await setup((model) => {
		requests++;
		return answer(model, [use("expected", "probe", "test")]);
	});
	assert.deepEqual(
		await runtime.run(
			ask,
			{
				async prepareModelRequest() {
					return { allowed: true };
				},
				async executeToolBatch() {
					return [{ id: "wrong", ok: true, content: "test" }];
				},
			},
			freshSignal(),
		),
		{ status: "failed", code: "INVALID_TOOL_RESULT" },
	);
	assert.equal(requests, 1);
});
