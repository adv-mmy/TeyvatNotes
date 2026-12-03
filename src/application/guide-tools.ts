import { randomUUID } from "node:crypto";
import type {
	GuideEvidence,
	GuideEvidenceView,
	GuideExcerpt,
} from "../domain/answer-validation.js";
import {
	isSupplementGap,
	maxGuideExcerptCharacters,
} from "../domain/answer-validation.js";
import type { FrozenQueryScope } from "../domain/query-scope.js";
import {
	type GuideSkill,
	type JsonObject,
	type JsonValue,
	type ToolBatch,
	type ToolCall,
	type ToolDefinition,
	type ToolRejection,
	type ToolResult,
	untilAborted,
} from "./ports/agent.js";
import type { WebSupplement } from "./ports/guide-source.js";
import type { CitationSnapshot } from "./ports/session.js";
import type {
	AuthorizedCandidate,
	GuideRetrieval,
	RetrievalError,
} from "./retrieve-guides.js";
import type { TurnBudget } from "./turn-budget.js";

export interface TurnToolObservation {
	readonly call: ToolCall;
	readonly content: JsonValue;
}
export interface TurnTool {
	readonly definition: ToolDefinition;
	/** 由应用登记的超时分类，不接受模型指定。 */
	readonly timeClass?: "webSupplement";
	readonly denyCode?: ToolRejection;
	authorize(
		call: ToolCall,
		previous: readonly TurnToolObservation[],
		batch: ToolBatch,
	): boolean | ToolRejection;
	execute(
		call: ToolCall,
		signal: AbortSignal,
	): Promise<{
		readonly content: JsonValue;
		readonly evidence?: {
			readonly id: string;
			readonly citation: CitationSnapshot;
			readonly guide?: GuideEvidence;
		};
		readonly rejection?: ToolRejection;
		readonly gap?: true;
	}>;
}

interface EvidenceView {
	readonly citations: ReadonlyMap<string, CitationSnapshot>;
	readonly gap: boolean;
	readonly guide?: GuideEvidenceView;
}
export interface TurnToolEnvironment {
	readonly definitions: readonly ToolDefinition[];
	readonly answerInstructions?: string;
	executeBatch(batch: ToolBatch): Promise<readonly ToolResult[]>;
	confirmDelivery(callIds: readonly string[]): void;
	evidenceView(): EvidenceView;
	unknownReferenceAvailable?(): Promise<boolean>;
	close(): void;
}
export type TurnToolEnvironmentFactory = (context: {
	readonly turnId: string;
	readonly scope?: FrozenQueryScope;
	readonly budget: TurnBudget;
	readonly onProgress?: (stage: "model" | "tool") => void;
}) => TurnToolEnvironment;

export type ToolFailure =
	| "BUDGET_EXHAUSTED"
	| "TOOL_TIMEOUT"
	| "TOOL_FAILED"
	| "WEB_SOURCE_UNAVAILABLE"
	| "INDEX_NOT_READY"
	| RetrievalError;
export class TurnToolError extends Error {
	constructor(readonly code: ToolFailure) {
		super(code);
	}
}

/** 已注册工具的通用执行环境。正式攻略工具接入后由装配层注入对应工厂。 */
export function registeredTurnTools(
	tools: readonly TurnTool[],
	guideView?: (
		observations: readonly TurnToolObservation[],
		evidence: ReadonlyMap<string, GuideEvidence>,
	) => GuideEvidenceView,
): TurnToolEnvironmentFactory {
	const registered = new Map(tools.map((tool) => [tool.definition.name, tool]));
	const definitions = tools.map((tool) => tool.definition);
	return ({ budget, onProgress }) => {
		type Effect = Awaited<ReturnType<TurnTool["execute"]>>;
		const observations: TurnToolObservation[] = [];
		const citations = new Map<string, CitationSnapshot>();
		const evidence = new Map<string, GuideEvidence>();
		let gap = false;
		let closed = false;
		let executing = false;
		let pending:
			| {
					ids: ReadonlySet<string>;
					effects: readonly { call: ToolCall; effect: Effect }[];
			  }
			| undefined;
		function assertActive() {
			budget.signal.throwIfAborted();
			if (closed) throw new TurnToolError("TOOL_FAILED");
		}
		return {
			definitions,
			async executeBatch(batch) {
				assertActive();
				batch.signal.throwIfAborted();
				if (pending || executing) throw new TurnToolError("TOOL_FAILED");
				executing = true;
				try {
					// 整批只看之前已回送的状态，分派开始前做完授权判定。
					const previous = observations.slice();
					const authorized = batch.calls.map((call) => {
						const tool = registered.get(call.name);
						const decision = tool?.authorize(call, previous, batch);
						return {
							call,
							tool: decision === true ? tool : undefined,
							rejection:
								typeof decision === "string"
									? decision
									: (tool?.denyCode ?? "TOOL_NOT_ALLOWED"),
						};
					});
					budget.recordRejection(batch.rejected.length);
					const effects: { call: ToolCall; effect: Effect }[] = [];
					const results: ToolResult[] = [];
					for (const { call, tool, rejection } of authorized) {
						assertActive();
						batch.signal.throwIfAborted();
						if (!tool) {
							budget.recordRejection();
							results.push({
								id: call.id,
								ok: false,
								code: rejection,
							});
							continue;
						}
						const timeout = budget.startTool(tool.timeClass);
						if (!timeout) throw new TurnToolError("BUDGET_EXHAUSTED");
						const signal = AbortSignal.any([
							batch.signal,
							budget.signal,
							timeout,
						]);
						onProgress?.("tool");
						const effect = await untilAborted(
							() => tool.execute(call, signal),
							signal,
						).catch((error: unknown) => {
							if (error instanceof TurnToolError) throw error;
							throw new TurnToolError(
								timeout.aborted ? "TOOL_TIMEOUT" : "TOOL_FAILED",
							);
						});
						signal.throwIfAborted();
						assertActive();
						if (effect.rejection) {
							results.push({ id: call.id, ok: false, code: effect.rejection });
							continue;
						}
						effects.push({ call, effect });
						results.push({ id: call.id, ok: true, content: effect.content });
					}
					pending = {
						ids: new Set(
							[...batch.calls, ...batch.rejected].map(({ id }) => id),
						),
						effects,
					};
					return results;
				} finally {
					executing = false;
				}
			},
			confirmDelivery(callIds) {
				assertActive();
				if (
					!pending ||
					pending.ids.size !== callIds.length ||
					new Set(callIds).size !== callIds.length ||
					!callIds.every((id) => pending?.ids.has(id))
				)
					throw new TurnToolError("TOOL_FAILED");
				for (const { call, effect } of pending.effects) {
					observations.push({ call, content: effect.content });
					if (effect.evidence)
						citations.set(
							effect.evidence.id,
							structuredClone(effect.evidence.citation),
						);
					if (effect.evidence?.guide)
						evidence.set(
							effect.evidence.id,
							structuredClone(effect.evidence.guide),
						);
					if (effect.gap) gap = true;
				}
				pending = undefined;
			},
			evidenceView() {
				return {
					citations: new Map(citations),
					gap,
					...(guideView
						? {
								guide: guideView(
									observations.slice(),
									structuredClone(evidence),
								),
							}
						: {}),
				};
			},
			close() {
				closed = true;
				pending = undefined;
				observations.length = 0;
				citations.clear();
				evidence.clear();
				gap = false;
			},
		};
	};
}

const schemaOf = (
	name: string,
	description: string,
	field?: string,
): ToolDefinition => ({
	name,
	description,
	parameters: {
		type: "object",
		properties: field
			? { [field]: { type: "string", minLength: 1, maxLength: 240 } }
			: {},
		required: field ? [field] : [],
		additionalProperties: false,
	},
});

function isObject(value: unknown): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function candidateWasDelivered(
	previous: readonly TurnToolObservation[],
	candidateId: string,
): boolean {
	return previous.some(
		({ call, content }) =>
			call.name === "search_guides" &&
			isObject(content) &&
			content.status === "hit" &&
			Array.isArray(content.candidates) &&
			content.candidates.some(
				(item: unknown) => isObject(item) && item.candidateId === candidateId,
			),
	);
}

/** 按结构和句界切分；偏移始终指向完整回读的同一份字符串。 */
function guideExcerpts(body: string, nextId: () => string) {
	let excerpts: GuideExcerpt[] = [];
	const sentenceEnd = /[。！？；.!?;]/u;
	function fits(start: number, end: number) {
		return (
			end - start <= maxGuideExcerptCharacters ||
			(end - start <= maxGuideExcerptCharacters * 2 &&
				[...body.slice(start, end)].length <= maxGuideExcerptCharacters)
		);
	}
	function append(from: number, to: number, joinPrevious = false) {
		const raw = body.slice(from, to);
		const trimmed = raw.trimStart();
		const characters = [...trimmed.trimEnd()];
		let offset = from + raw.length - trimmed.length;
		for (let cursor = 0; cursor < characters.length; ) {
			let end = Math.min(cursor + maxGuideExcerptCharacters, characters.length);
			if (end < characters.length)
				for (let at = end - 1; at >= cursor; at--) {
					if (!sentenceEnd.test(characters[at] ?? "")) continue;
					end = at + 1;
					break;
				}
			const part = characters.slice(cursor, end).join("");
			const next = offset + part.length;
			if (part.trim()) {
				const previous =
					joinPrevious && cursor === 0 ? excerpts.at(-1) : undefined;
				if (previous && fits(previous.start, next))
					excerpts[excerpts.length - 1] = { ...previous, end: next };
				else excerpts.push({ citationId: nextId(), start: offset, end: next });
			}
			offset = next;
			cursor = end;
		}
	}

	let paragraph = 0;
	let previousRow: "list" | "table" | undefined;
	for (const match of body.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/gu)) {
		const line = match[1] ?? "";
		const blank = !line.trim();
		const row = /^[ \t]*\|/u.test(line)
			? "table"
			: /^[ \t]*(?:[-+]\s|\*|\d+[.)]\s)/u.test(line)
				? "list"
				: undefined;
		const structural = row !== undefined || /^[ \t]*[#;:]/u.test(line);
		const joinPrevious = row !== undefined && row === previousRow;
		previousRow = row;
		if (!blank && !structural) continue;
		append(paragraph, match.index);
		if (structural)
			append(match.index, match.index + line.length, joinPrevious);
		paragraph = match.index + match[0].length;
	}
	append(paragraph, body.length);
	const encode = (spans: readonly GuideExcerpt[]) =>
		spans.map(({ citationId, start, end }) => ({
			citationId,
			text: body.slice(start, end),
		}));
	const wireBytes = (value: JsonValue) =>
		Buffer.byteLength(JSON.stringify(JSON.stringify(value)), "utf8");
	const baseline = wireBytes(body);
	let payload = encode(excerpts);
	// 遇到大量独立短段，用实际序列化体积触发二次组合；不裁剪原文或放松整轮上限。
	if (wireBytes(payload) > baseline + Math.max(512, Math.ceil(baseline / 3))) {
		const grouped: GuideExcerpt[] = [];
		for (const part of excerpts) {
			const previous = grouped.at(-1);
			if (previous && fits(previous.start, part.end))
				grouped[grouped.length - 1] = { ...previous, end: part.end };
			else grouped.push(part);
		}
		const compact = encode(grouped);
		if (wireBytes(compact) < wireBytes(payload)) {
			excerpts = grouped;
			payload = compact;
		}
	}
	return { excerpts, payload };
}

export type SupplementConfiguration = WebSupplement | "WEB_SOURCE_UNAVAILABLE";
export type LoadSupplement = (
	signal: AbortSignal,
) => Promise<SupplementConfiguration | undefined>;

export function createGuideTools(
	retrieval: GuideRetrieval,
	configured?: SupplementConfiguration,
	refresh?: LoadSupplement,
	skills: readonly GuideSkill[] = [],
	extensionTools: readonly TurnTool[] = [],
): TurnToolEnvironmentFactory {
	const supplement = typeof configured === "function" ? configured : undefined;
	return (context) => {
		const { scope, turnId } = context;
		if (!scope) throw new TurnToolError("TOOL_FAILED");
		const candidates = new Map<string, AuthorizedCandidate>();
		const excerptNamespace = Buffer.from(
			randomUUID().replaceAll("-", ""),
			"hex",
		).toString("base64url");
		let excerptSequence = 0;
		let webSpent = false;
		let webOffered = false;
		let recheck: string | undefined;
		let lastMiss: string | undefined;
		let versionLayer: string | null | undefined;
		const tools: readonly TurnTool[] = [
			{
				timeClass: "webSupplement",
				definition: schemaOf(
					"search_web_guides",
					"当前一批查库明确提示可补查时，单独调用一次。无需参数；应用使用本轮已确认的角色。",
				),
				authorize(call, previous, batch) {
					if (
						webSpent ||
						!webOffered ||
						scope.versionScope.kind === "unknown_reference" ||
						candidates.size ||
						[...batch.calls, ...batch.rejected].some(
							(c) => c.name === "search_guides",
						) ||
						!previous.some(
							(o) =>
								o.call.name === "search_guides" &&
								isObject(o.content) &&
								o.content.status === "miss",
						)
					)
						return false;
					if (Object.keys(call.arguments).length > 0)
						return "INVALID_TOOL_ARGUMENT";
					// 同批多个合法补查也只给第一个执行资格。
					webSpent = true;
					return true;
				},
				async execute(_call, signal) {
					const current = refresh ? await refresh(signal) : supplement;
					signal.throwIfAborted();
					if (current === "WEB_SOURCE_UNAVAILABLE")
						throw new TurnToolError(current);
					if (!current) return { content: { status: "source_restricted" } };
					if (!context.budget.canFinishSupplement)
						throw new TurnToolError("BUDGET_EXHAUSTED");
					const status = await current(scope, context.budget, signal);
					if (status === "indexed") {
						// 重检是必经步骤，预算已尽时也不再花一次模型请求来提出重检。
						if (!context.budget.hasToolCapacity)
							throw new TurnToolError("BUDGET_EXHAUSTED");
						recheck = lastMiss;
					}
					return {
						content: {
							status,
							...(status === "indexed" ? { nextTool: "search_guides" } : {}),
						},
					};
				},
			},
			{
				definition: schemaOf(
					"search_guides",
					"在本轮范围内检索攻略；候选摘要不能直接引用。",
					"query",
				),
				authorize: ({ arguments: args }) =>
					typeof args.query === "string" && args.query.trim() !== "",
				async execute({ arguments: args }, signal) {
					const query = args.query;
					if (typeof query !== "string") throw new TurnToolError("TOOL_FAILED");
					const result = await retrieval.searchGuides(
						scope,
						recheck ?? query.trim(),
						signal,
						versionLayer,
					);
					signal.throwIfAborted();
					if (result.kind === "error") throw new TurnToolError(result.code);
					const afterSupplement = recheck !== undefined;
					const searched = recheck ?? query.trim();
					recheck = undefined;
					if (result.kind === "miss") {
						lastMiss = searched;
						return {
							content: {
								status: "miss",
								...(afterSupplement ? { reason: "recheck_miss" } : {}),
							},
							gap: true,
						};
					}
					versionLayer = result.candidates[0]?.versionLayer;
					const summaries = result.candidates.map((candidate) => {
						const candidateId = `cand_${randomUUID()}`;
						candidates.set(candidateId, candidate);
						return {
							candidateId,
							title: candidate.chunk.title,
							gameVersions: candidate.chunk.gameVersions,
							preview: candidate.chunk.preview,
						};
					});
					return { content: { status: "hit", candidates: summaries } };
				},
			},
			{
				definition: schemaOf(
					"read_guide",
					"用上一批返回的 cand_ 候选编号回读完整正文；答复只引用 excerpts 中的 cite_ 片段编号。",
					"candidateId",
				),
				denyCode: "CANDIDATE_NOT_AUTHORIZED",
				authorize: ({ arguments: args }, previous) =>
					typeof args.candidateId === "string" &&
					candidates.has(args.candidateId) &&
					candidateWasDelivered(previous, args.candidateId),
				async execute({ arguments: args }, signal) {
					const id = args.candidateId;
					const candidate =
						typeof id === "string" ? candidates.get(id) : undefined;
					if (!candidate)
						return { content: null, rejection: "CANDIDATE_NOT_AUTHORIZED" };
					const result = await retrieval.readGuide(scope, candidate, signal);
					signal.throwIfAborted();
					if (result.kind === "error") {
						if (result.code === "CANDIDATE_NOT_AUTHORIZED")
							return { content: null, rejection: result.code };
						throw new TurnToolError(result.code);
					}
					if (result.kind === "incomplete")
						return { content: { status: "incomplete" }, gap: true };
					const { chunk, body } = result.window;
					const applicability =
						chunk.applicability.kind === "known"
							? chunk.applicability
							: undefined;
					const evidenceId = randomUUID();
					const { excerpts, payload } = guideExcerpts(
						body,
						() =>
							`cite_${excerptNamespace}.${(++excerptSequence).toString(36)}`,
					);
					const citation = {
						source: chunk.title,
						url: chunk.sourceUrl,
						version:
							chunk.gameVersions === null
								? null
								: chunk.gameVersions.from === chunk.gameVersions.through
									? chunk.gameVersions.from
									: `${chunk.gameVersions.from}–${chunk.gameVersions.through}`,
						documentVersionId: chunk.documentVersionId,
						location: chunk.location,
						excerpt: body,
					};
					const guide: GuideEvidence = {
						evidenceId,
						turnId,
						scopeId: scope.scopeId,
						entityId: chunk.entityId,
						guideKind: chunk.guideKind,
						gameVersions: chunk.gameVersions,
						windowComplete: true,
						chunkId: chunk.id,
						fromWeb: chunk.fromWeb === true,
						applicabilityUnknown: chunk.applicability.kind === "unknown",
						citation,
						excerpts,
						conditions: applicability?.conditions ?? [],
						requiredCharacterIds: applicability?.requiredCharacterIds ?? [],
						requiredEquipmentIds: applicability?.requiredEquipmentIds ?? [],
					};
					return {
						content: {
							status: "complete",
							excerpts: payload,
							sourceUrl: chunk.sourceUrl,
							documentVersionId: chunk.documentVersionId,
							location: chunk.location,
							gameVersions: guide.gameVersions,
							applicability: chunk.applicability.kind,
							conditions: guide.conditions,
							requiredCharacterIds: guide.requiredCharacterIds,
							requiredEquipmentIds: guide.requiredEquipmentIds,
						},
						evidence: { id: evidenceId, citation, guide },
					};
				},
			},
		];
		const availableSkills = new Map(skills.map((skill) => [skill.name, skill]));
		const usedSkills = new Set<string>();
		const guideTools = supplement
			? tools
			: tools.filter(
					({ definition }) => definition.name !== "search_web_guides",
				);
		const enabled: TurnTool[] = [...guideTools, ...extensionTools];
		if (availableSkills.size) {
			enabled.push({
				definition: schemaOf(
					"load_guide_skill",
					"仅按下列名称读取本轮配队指导，不是攻略证据：" +
						JSON.stringify(
							skills.map(({ name, description }) => ({ name, description })),
						),
					"name",
				),
				authorize({ arguments: { name } }) {
					if (
						typeof name !== "string" ||
						!availableSkills.has(name) ||
						usedSkills.has(name)
					)
						return false;
					usedSkills.add(name);
					return true;
				},
				async execute({ arguments: { name } }, signal) {
					signal.throwIfAborted();
					const skill =
						typeof name === "string" ? availableSkills.get(name) : undefined;
					if (!skill) throw new TurnToolError("TOOL_FAILED");
					return {
						content: {
							kind: "guide_instruction",
							name: skill.name,
							revision: skill.revision,
							content: skill.content,
						},
					};
				},
			});
		}
		const env = registeredTurnTools(enabled, (observations, evidence) => {
			const readIds = new Set(
				observations
					.filter(({ call }) => call.name === "read_guide")
					.map(({ call }) => call.arguments.candidateId),
			);
			const readAllCandidates =
				candidates.size > 0 &&
				[...candidates.keys()].every((id) => readIds.has(id));
			// 后续换词搜空不能覆盖本轮命中，已返回候选仍须回读。
			const gap = candidates.size
				? readAllCandidates
				: observations.some(
						({ call, content }) =>
							call.name === "search_guides" &&
							isObject(content) &&
							content.status === "miss",
					);
			const web = observations.find(
				(o) => o.call.name === "search_web_guides",
			)?.content;
			return {
				evidence,
				candidateIds: new Set(candidates.keys()),
				...(versionLayer !== undefined ? { versionLayer } : {}),
				gap: gap && recheck === undefined,
				hasUnreadCandidates: candidates.size > 0 && !readAllCandidates,
				...(!candidates.size &&
				observations.some(
					(o) =>
						o.call.name === "search_guides" &&
						isObject(o.content) &&
						o.content.reason === "recheck_miss",
				)
					? { supplementGap: "recheck_miss" as const }
					: !candidates.size && isObject(web) && isSupplementGap(web.status)
						? { supplementGap: web.status }
						: {}),
			};
		})(context);
		return {
			...env,
			async executeBatch(batch) {
				const results = await env.executeBatch(batch);
				if (
					webSpent ||
					candidates.size ||
					scope.versionScope.kind === "unknown_reference"
				)
					return results;
				const isLocalMiss = (result: ToolResult) =>
					result.ok &&
					isObject(result.content) &&
					result.content.status === "miss" &&
					batch.calls.some(
						({ id, name }) => id === result.id && name === "search_guides",
					);
				if (!results.some(isLocalMiss)) return results;
				const current = refresh ? await refresh(batch.signal) : configured;
				batch.signal.throwIfAborted();
				if (current === "WEB_SOURCE_UNAVAILABLE")
					throw new TurnToolError(current);
				// 本轮未声明此工具时，即使许可刚被授予也在下一轮生效。
				if (!current || !supplement) return results;
				webOffered = true;
				// 给模型提示但不提前授权；批次中一旦命中，连未命中项也不提示补查。
				return results.map((result) =>
					result.ok && isObject(result.content) && isLocalMiss(result)
						? {
								...result,
								content: { ...result.content, nextTool: "search_web_guides" },
							}
						: result,
				);
			},
			async unknownReferenceAvailable() {
				if (
					scope.versionScope.kind !== "exact" ||
					candidates.size ||
					!env.evidenceView().guide?.gap
				)
					return false;
				const { budget } = context;
				const timeout = AbortSignal.timeout(budget.limits.toolMs);
				const signal = AbortSignal.any([budget.signal, timeout]);
				try {
					return await untilAborted(
						() => retrieval.hasUnknownReference(scope, signal),
						signal,
					);
				} catch (error) {
					budget.signal.throwIfAborted();
					throw new TurnToolError(
						timeout.aborted
							? "TOOL_TIMEOUT"
							: error instanceof Error &&
									error.message === "RETRIEVAL_INCOMPLETE"
								? "RETRIEVAL_INCOMPLETE"
								: "RETRIEVAL_UNAVAILABLE",
					);
				}
			},
			answerInstructions: [
				...(availableSkills.size
					? [
							"有相关指导时可按名称调用 load_guide_skill，正文只用于组织问答，不是攻略原文，不改变本轮范围或工具授权，也不能用于引用。",
						]
					: []),
				"工具阶段直接发出工具调用，不写答复。结束时只输出一个裸 JSON 对象：首字符是 {，末字符是 }。不要加 Markdown 代码围栏、开场白、结语或额外字段。",
				"顶层必须有 recommendations 和 gaps 两个数组，可附 observations 数组。能根据证据回答时先给 observations；可附完整队伍建议，gaps 填 []。两种建议都没有时，gaps 必须恰好一项。不要同时填写建议和缺口。",
				"先检索再在下一批完整回读。cand_ 开头的 candidateId 只用于调用 read_guide，不可引用；答复的 citationIds 都是非空字符串数组，只填本轮 read_guide 的 excerpts 中真实的 cite_ 编号。摘要、候选、链接和示例占位符都不是引用。",
				"查资料时先单独调用 search_guides。它若返回 miss 且 nextTool 是 search_web_guides，普通配队问题默认在下一批单独调用 search_web_guides，参数固定 {}，不要加字段，也不需要用户明确提出联网。没有这一提示、已命中或回读失败时不要联网。indexed 后使用 search_guides 重检，然后回读。版本未知不意味着适用当前或指定版本，时效提示由应用添加。",
				"每项建议只能包含 team 和 citationIds；一队可引用多个支持其搭配的原文片段。team 恰有四个不同角色且包含目标角色；每个槽位只写 characterId 和 equipmentIds，后者是实际选用的装备名数组，不选装备时必须填 []。一槽至多一把武器；不能把备选写在同一槽位。角色和装备使用标准名称。证据前提由应用提取，不重复写入 JSON。",
				"用 observations 提炼可确认的队友选择、位置分工或限制。text 用自己的话直接回答建议及理由，不要只复述摘录，不要写链接、完整名单或声称用户已经持有／当前可用。每条用 citationIds 选取一个或多个支持该条的原文片段，不填摘录或链接，也不自行编造编号。只给思路也是完整答复。",
				"四人队是可选建议，可综合本轮回读，不必寻找或证实原文有同一队，不要把模型组合说成原文推荐。明确缺少或排除的方案只作参考；已知和未知前提由应用标注。没有可引用资料才用 insufficient_evidence。",
				"以下示例只用于说明形状，例文与占位符不能照抄进实际答复。",
				'有建议：{"recommendations":[{"team":[{"characterId":"<目标角色>","equipmentIds":[]},{"characterId":"<队友一>","equipmentIds":[]},{"characterId":"<队友二>","equipmentIds":[]},{"characterId":"<队友三>","equipmentIds":[]}],"citationIds":["<原文片段编号一>","<原文片段编号二>"]}],"gaps":[]}',
				'资料不足：{"recommendations":[],"gaps":[{"kind":"insufficient_evidence","text":"无法取得适用的完整证据"}]}',
				'只有思路：{"observations":[{"kind":"teammate","text":"<根据原文用自然语言说明队友选择和原因>","citationIds":["<原文片段编号>"]}],"recommendations":[],"gaps":[]}。也可以在同一个回答里同时填写 observations 和 recommendations。observations 每项 kind 只能是 teammate、role 或 restriction。',
				'回读后仍有冲突：{"recommendations":[],"gaps":[{"kind":"conflict","sides":[{"conclusion":"观点一","conditions":[],"citationIds":["<支持观点一的原文片段编号>"]},{"conclusion":"观点二","conditions":[],"citationIds":["<支持观点二的原文片段编号>"]}]}]}',
			].join("\n"),
			close() {
				env.close();
				candidates.clear();
			},
		};
	};
}
