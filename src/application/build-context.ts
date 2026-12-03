import { createHash } from "node:crypto";
import type { QueryScope } from "../domain/query-scope.js";
import type {
	AgentRunInput,
	HistoryExchange,
	JsonObject,
	JsonValue,
	ModelRequestDraft,
	PreparedModelRequest,
} from "./ports/agent.js";
import type {
	ContextCache,
	ContextPosition,
	DerivedContext,
} from "./ports/context-cache.js";
import type {
	CommittedContext,
	SessionHistory,
	SessionSummary,
} from "./ports/session.js";
import type { TurnBudget } from "./turn-budget.js";

type PriorTurns = NonNullable<AgentRunInput["priorTurns"]>;

const contextRules = "context-v3/1";

function confirmed(history: SessionHistory): JsonObject {
	const fields = [
		"holdings",
		"equipmentHoldings",
		"teammates",
		"equipment",
	] as const;
	return Object.fromEntries(
		fields.flatMap((field) =>
			history.conditions[field] === undefined
				? []
				: [[field, history.conditions[field]]],
		),
	);
}

function position(history: SessionHistory, rules: string): ContextPosition {
	const hash = createHash("sha256").update(JSON.stringify(history.conditions));
	for (const turn of history.turns) hash.update("\n").update(turn.turnId);
	hash.update("\n").update(JSON.stringify(history.clarification ?? null));
	return {
		sessionId: history.sessionId,
		historyPosition: hash.digest("hex"),
		rules,
	};
}

function localProjection(history: SessionHistory): DerivedContext {
	const index = history.turns.findLastIndex((turn) => turn.context?.summary);
	const summary = history.turns[index]?.context?.summary;
	return {
		confirmed: confirmed(history),
		...(summary ? { latest: { index, summary } } : {}),
	};
}

function jsonObject(value: JsonValue): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 只投影已验证的候选摘要，不修改工具观察记录、回读正文或授权状态。 */
function trimToolResult(name: string, result: JsonValue): JsonValue {
	if (
		name !== "search_guides" ||
		!jsonObject(result) ||
		result.status !== "hit" ||
		!Array.isArray(result.candidates)
	)
		return result;
	let changed = false;
	const candidates = result.candidates.map((candidate: JsonValue) => {
		if (!jsonObject(candidate) || typeof candidate.preview !== "string")
			return candidate;
		changed = true;
		const { preview: _preview, ...identity } = candidate;
		return identity;
	});
	return changed ? { ...result, candidates } : result;
}

/** 保留完全相同的最近一轮，避免早期重复占用窗口。 */
function trimHistory<T extends HistoryExchange>(
	turns: readonly T[],
): readonly T[] {
	const seen = new Set<string>();
	return turns
		.slice()
		.reverse()
		.filter(({ prompt, answer }) => {
			const key = JSON.stringify([prompt, answer]);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.reverse();
}

export class BuildContext {
	private scopeKey: string | undefined;
	private summary: SessionSummary | undefined;

	private cacheAvailable = false;
	private readonly rules: string;
	private cachePath: "hit" | "miss" | "unavailable" | undefined;

	get cacheStatus() {
		return this.cachePath;
	}
	constructor(
		private readonly budget: TurnBudget,
		private readonly cache?: ContextCache,
	) {
		// 裁剪与摘要策略由规则修订、有效窗口及答复预留共同确定。
		this.rules = [
			contextRules,
			budget.limits.contextTokens,
			budget.limits.maxOutputTokens,
		].join(":");
	}

	async assemble(history: SessionHistory, scope?: QueryScope) {
		const signal = this.budget.signal;
		let projection: DerivedContext | undefined;
		if (this.cache) {
			const key = position(history, this.rules);
			const read = await this.cache
				.read(key, signal)
				.catch(() => ({ kind: "unavailable" as const }));
			signal.throwIfAborted();
			this.cacheAvailable = read.kind !== "unavailable";
			this.cachePath = read.kind;
			if (read.kind === "hit") {
				const { confirmed: facts, latest } = read.value;
				// Redis 不能改变用户条件或制造历史摘要；正文以本地已提交条目为准。
				if (
					JSON.stringify(facts) === JSON.stringify(confirmed(history)) &&
					(!latest ||
						JSON.stringify(latest.summary) ===
							JSON.stringify(history.turns[latest.index]?.context?.summary))
				)
					projection = read.value;
			}
			if (!projection && this.cacheAvailable) {
				this.cachePath = "miss";
				projection = localProjection(history);
				await this.cache.write(key, projection, signal).catch(() => {});
				signal.throwIfAborted();
			}
		}
		return {
			...this.history(history, scope, projection?.latest),
			conditions: scope
				? { queryScope: { ...scope } }
				: { ...history.conditions, ...projection?.confirmed },
		};
	}

	/** 已提交的位置才可为下一轮预热。缓存写失败不改变本地提交。 */
	async warmAfterCommit(snapshot: () => SessionHistory) {
		if (!this.cache || !this.cacheAvailable || this.budget.signal.aborted)
			return;
		const history = snapshot();
		await this.cache
			.write(
				position(history, this.rules),
				localProjection(history),
				this.budget.signal,
			)
			.catch(() => {});
	}

	history(
		history: SessionHistory,
		scope?: QueryScope,
		hint?: DerivedContext["latest"],
	): Pick<AgentRunInput, "priorTurns" | "compaction"> {
		const scopeKey = scope
			? createHash("sha256")
					.update(
						JSON.stringify([
							scope.entityId,
							scope.versionScope,
							scope.guideKind,
							scope.goal,
							scope.teamMode,
						]),
					)
					.digest("hex")
			: undefined;
		this.scopeKey = scopeKey;
		// 只选同一攻略范围的已提交对话，不读取历史工具原文、证据编号或未校验答复。
		const turns = history.turns.flatMap(
			({ turnId, context, prompt, outcome }) =>
				context?.scopeKey === scopeKey &&
				(outcome.status === "answered" ||
					outcome.status === "needs_clarification" ||
					outcome.status === "insufficient_evidence")
					? [{ prompt, answer: outcome.text, turnId }]
					: [],
		);
		const trimmed = trimHistory(turns);
		const recent = trimmed.slice(-1);
		const earlier = trimmed.slice(0, -1);
		const from = earlier.at(-1);
		const toExchange = ({
			prompt,
			answer,
		}: HistoryExchange): HistoryExchange => ({
			prompt,
			answer,
		});
		const priorTurns: PriorTurns = turns.map(toExchange);
		if (!from) return { priorTurns };

		// 匹配摘要所覆盖的活动历史前缀及当前事实；新事件、条件或规则可使其失效。
		const keys = new Map<string, { sourceKey: string; next: number }>();
		const hash = createHash("sha256").update(
			JSON.stringify([
				this.rules,
				history.sessionId,
				scopeKey,
				history.conditions,
				scope?.playerConstraints,
			]),
		);
		earlier.forEach((turn, i) => {
			hash.update("\n").update(JSON.stringify(turn));
			keys.set(turn.turnId, {
				sourceKey: hash.copy().digest("hex"),
				next: i + 1,
			});
		});
		let previous: SessionSummary | undefined;
		let covered = 0;
		const consider = (saved?: SessionSummary) => {
			const position = saved && keys.get(saved.throughTurnId);
			if (
				saved &&
				position?.sourceKey === saved.sourceKey &&
				position.next > covered
			) {
				previous = saved;
				covered = position.next;
			}
		};
		consider(hint?.summary);
		if (covered !== earlier.length) {
			for (let i = history.turns.length - 1; i >= 0; i--) {
				consider(history.turns[i]?.context?.summary);
				if (covered === earlier.length) break;
			}
		}
		const sourceKey = hash.digest("hex");
		return {
			priorTurns,
			compaction: {
				recent: recent.map(toExchange),
				uncovered: earlier.slice(covered).map(toExchange),
				...(previous ? { previousSummary: previous.text } : {}),
				record: (text) => {
					this.summary = { throughTurnId: from.turnId, sourceKey, text };
				},
			},
		};
	}

	committed(): CommittedContext | undefined {
		if (!this.scopeKey && !this.summary) return undefined;
		return {
			...(this.scopeKey ? { scopeKey: this.scopeKey } : {}),
			...(this.summary ? { summary: this.summary } : {}),
		};
	}

	readonly trim = { history: trimHistory, toolResult: trimToolResult };

	prepare(draft: ModelRequestDraft): PreparedModelRequest {
		const full = this.budget.prepare(draft);
		if (full.allowed || full.code !== "CONTEXT_WINDOW_EXCEEDED") return full;
		const trimmed = draft.trimmedContext?.();
		if (trimmed === undefined) return full;
		const reduced = this.budget.prepare({
			serializedContext: trimmed,
			signal: draft.signal,
		});
		return reduced.allowed
			? { ...reduced, contextVariant: "trimmed" }
			: reduced;
	}
}
