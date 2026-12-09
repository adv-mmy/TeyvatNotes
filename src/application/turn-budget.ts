import type { ModelRequestDraft, PreparedModelRequest } from "./ports/agent.js";

export interface TurnLimits {
	readonly turnMs: number;
	readonly modelMs: number;
	readonly toolMs: number;
	readonly webSupplementMs?: number;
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
		const { contextTokens, maxOutputTokens, cumulativeTokens, modelCalls } =
			this.limits;
		const input = this.estimate(draft.serializedContext, 0);
		const next = draft.compaction
			? this.estimate(draft.compaction.minimumAnswerContext, maxOutputTokens)
			: 0;
		const remaining = cumulativeTokens - this.accountedTokens;
		// 4 是输出预算与序列化字节配额的分配比例，不假设供应商的 Token 恒等于字节。
		// 适配器还会执行实际 JSON 字节上限，包含引号、换行等转义的开销。
		const serializedBytesPerToken = 4;
		const windowOutput = draft.compaction
			? Math.min(
					1_024,
					maxOutputTokens,
					contextTokens - input,
					Math.floor((contextTokens - next) / serializedBytesPerToken),
				)
			: maxOutputTokens;
		if (windowOutput < 1 || input + windowOutput > contextTokens)
			return { allowed: false, code: "CONTEXT_WINDOW_EXCEEDED" };
		const output = draft.compaction
			? Math.min(
					windowOutput,
					Math.floor(
						(remaining - input - next) / (1 + serializedBytesPerToken),
					),
				)
			: windowOutput;
		const estimate = input + output;
		if (
			output < 1 ||
			this.models + (draft.compaction ? 2 : 1) > modelCalls ||
			estimate > remaining
		)
			return { allowed: false, code: "BUDGET_EXHAUSTED" };
		this.models++;
		this.estimatedTokens += estimate;
		this.accountedTokens += estimate;
		this.pendingEstimate = estimate;
		return {
			allowed: true,
			maxOutputTokens: output,
			...(draft.compaction
				? { summaryJsonBytes: output * serializedBytesPerToken }
				: {}),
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

	startTool(timeClass?: "webSupplement"): AbortSignal | undefined {
		this.signal.throwIfAborted();
		if (!this.hasToolCapacity) return undefined;
		this.tools++;
		const timeout =
			timeClass === "webSupplement"
				? (this.limits.webSupplementMs ?? this.limits.toolMs)
				: this.limits.toolMs;
		return AbortSignal.timeout(timeout);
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
