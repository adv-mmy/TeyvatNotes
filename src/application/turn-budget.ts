import type { ModelRequestDraft, PreparedModelRequest } from "./ports/agent.js";

export interface TurnLimits {
	readonly turnMs: number;
	readonly modelMs: number;
	readonly toolMs: number;
	readonly searchMs?: number;
	readonly fetchMs?: number;
	readonly modelCalls: number;
	readonly toolCalls: number;
	readonly searchCalls?: number;
	readonly fetchCalls?: number;
	readonly contextTokens: number;
	readonly cumulativeTokens: number;
	readonly maxOutputTokens: number;
}

/** 不依赖具体供应商的估算，以 UTF-8 字节为保守上界，外加协议余量。 */
export class TurnBudget {
	readonly deadline: AbortSignal;
	readonly signal: AbortSignal;
	private readonly timer: NodeJS.Timeout;
	private models = 0;
	private tools = 0;
	private searches = 0;
	private fetches = 0;
	private rejected = 0;
	private estimatedTokens = 0;
	private actualTokens = 0;
	private accountedTokens = 0;
	// Pi 逐次等待模型结果；没有返回有效用量时，保留该次请求的预留。
	private pendingEstimate: number | undefined;

	constructor(
		readonly limits: TurnLimits,
		parent: AbortSignal,
	) {
		const deadline = new AbortController();
		this.timer = setTimeout(() => deadline.abort(), limits.turnMs);
		this.deadline = deadline.signal;
		this.signal = AbortSignal.any([parent, this.deadline]);
	}

	close(): void {
		clearTimeout(this.timer);
	}

	prepare(draft: ModelRequestDraft): PreparedModelRequest {
		this.signal.throwIfAborted();
		draft.signal.throwIfAborted();
		const output = draft.compaction
			? Math.min(1_024, this.limits.maxOutputTokens)
			: this.limits.maxOutputTokens;
		const estimate = this.estimate(draft.serializedContext, output);
		if (estimate > this.limits.contextTokens)
			return { allowed: false, code: "CONTEXT_WINDOW_EXCEEDED" };
		const next = draft.compaction
			? this.estimate(
					draft.compaction.minimumAnswerContext,
					this.limits.maxOutputTokens,
				)
			: 0;
		if (next > this.limits.contextTokens)
			return { allowed: false, code: "CONTEXT_WINDOW_EXCEEDED" };
		if (
			this.models + (draft.compaction ? 2 : 1) > this.limits.modelCalls ||
			this.accountedTokens + estimate + next > this.limits.cumulativeTokens
		)
			return { allowed: false, code: "BUDGET_EXHAUSTED" };
		this.models++;
		this.estimatedTokens += estimate;
		this.accountedTokens += estimate;
		this.pendingEstimate = estimate;
		return {
			allowed: true,
			maxOutputTokens: output,
			deadline: AbortSignal.timeout(this.limits.modelMs),
		};
	}

	private estimate(serializedContext: string, output: number) {
		return Buffer.byteLength(serializedContext, "utf8") + 128 + output;
	}

	recordUsage(tokens: number): boolean {
		const estimate = this.pendingEstimate;
		this.pendingEstimate = undefined;
		if (Number.isSafeInteger(tokens) && tokens >= 0) {
			this.actualTokens += tokens;
			// 逐次结算：其他请求的低用量不能抵消本次超出预留的部分。
			this.accountedTokens += Math.max(0, tokens - (estimate ?? 0));
		}
		return this.accountedTokens <= this.limits.cumulativeTokens;
	}

	get hasToolCapacity(): boolean {
		return this.tools < this.limits.toolCalls;
	}

	/** 补查工具已计数：若发布成功，仍需模型驱动重检、回读和最终生成。 */
	get canFinishSupplement(): boolean {
		return (
			this.limits.modelCalls - this.models >= 3 &&
			this.limits.toolCalls - this.tools >= 2
		);
	}

	startTool(): AbortSignal | undefined {
		this.signal.throwIfAborted();
		if (!this.hasToolCapacity) return undefined;
		this.tools++;
		return AbortSignal.timeout(this.limits.toolMs);
	}

	recordRejection(count = 1): void {
		this.rejected += count;
	}

	get canStartSource(): boolean {
		return (
			this.searches < (this.limits.searchCalls ?? 1) && this.canReadSourcePage
		);
	}

	get canReadSourcePage(): boolean {
		return (this.limits.fetchCalls ?? 3) - this.fetches >= 2;
	}

	startSource(operation: "search" | "fetch"): AbortSignal | undefined {
		this.signal.throwIfAborted();
		if (operation === "search") {
			if (this.searches >= (this.limits.searchCalls ?? 1)) return undefined;
			this.searches++;
		} else {
			if (this.fetches >= (this.limits.fetchCalls ?? 3)) return undefined;
			this.fetches++;
		}
		return AbortSignal.timeout(
			(operation === "search" ? this.limits.searchMs : this.limits.fetchMs) ??
				this.limits.toolMs,
		);
	}

	summary() {
		return {
			modelCalls: this.models,
			toolCalls: this.tools,
			searchCalls: this.searches,
			fetchCalls: this.fetches,
			rejectedTools: this.rejected,
			estimatedTokens: this.estimatedTokens,
			actualTokens: this.actualTokens,
			accountedTokens: this.accountedTokens,
		};
	}
}
