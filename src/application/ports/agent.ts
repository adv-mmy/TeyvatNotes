export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };

export interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly parameters: JsonObject;
	/** 只由应用装配指定；不改变工具授权或执行路径。 */
	readonly registration?: "trusted_extension";
}

/** 已由受控资源装配确认的指导；不包含路径，也不授予工具或证据权限。 */
export interface GuideSkill {
	readonly name: string;
	readonly description: string;
	readonly revision: string;
	readonly content: string;
}

export interface ToolCall {
	readonly id: string;
	readonly name: string;
	readonly arguments: JsonObject;
}

export type ToolRejection =
	| "TOOL_NOT_ALLOWED"
	| "INVALID_TOOL_ARGUMENT"
	| "CANDIDATE_NOT_AUTHORIZED";

/** 同一条模型回复形成一批。rejected 仅供记账，不能执行。 */
export interface ToolBatch {
	readonly calls: readonly ToolCall[];
	readonly rejected: readonly {
		id: string;
		name: string;
		code: ToolRejection;
	}[];
	readonly signal: AbortSignal;
}

export type ToolResult =
	| { readonly id: string; readonly ok: true; readonly content: JsonValue }
	| {
			readonly id: string;
			readonly ok: false;
			readonly code: ToolRejection | "TOOL_FAILED" | "TOOL_TIMEOUT";
	  };

export interface HistoryExchange {
	readonly prompt: string;
	readonly answer: string;
}

export interface HistoryCompaction {
	readonly recent: readonly HistoryExchange[];
	readonly uncovered: readonly HistoryExchange[];
	readonly previousSummary?: string;
	readonly record: (text: string) => void;
}

export interface AgentRunInput {
	readonly prompt: string;
	readonly answerInstructions?: string;
	readonly tools: readonly ToolDefinition[];
	readonly turnId?: string;
	readonly priorTurns?: readonly HistoryExchange[];
	readonly compaction?: HistoryCompaction;
	readonly conditions?: JsonObject;
	readonly trimContext?: {
		history(
			turns: NonNullable<AgentRunInput["priorTurns"]>,
		): NonNullable<AgentRunInput["priorTurns"]>;
		toolResult(name: string, result: JsonValue): JsonValue;
	};
}

export interface ModelRequestDraft {
	/** 本次发送候选的完整序列化会话上下文；仅供应用检查，不记日志。 */
	readonly serializedContext: string;
	/** 仅在原始请求超窗口时构建，序列化的是实际候选载荷。 */
	readonly trimmedContext?: () => string | undefined;
	/** 摘要占一次模型额度，并为接下来的答复保留最小输入与输出额度。 */
	readonly compaction?: {
		readonly minimumAnswerContext: string;
	};
	readonly signal: AbortSignal;
}

export type ModelGateError = "BUDGET_EXHAUSTED" | "CONTEXT_WINDOW_EXCEEDED";
export type PreparedModelRequest =
	| {
			readonly allowed: true;
			readonly deadline?: AbortSignal;
			readonly maxOutputTokens?: number;
			/** 摘要嵌进下一次请求后，JSON 字符串内容（不含外层引号）的字节上限。 */
			readonly summaryJsonBytes?: number;
			readonly contextVariant?: "trimmed";
	  }
	| { readonly allowed: false; readonly code: ModelGateError };

export type AgentRunError =
	| ModelGateError
	| "INVALID_INPUT"
	| "INVALID_TOOL_DEFINITION"
	| "DUPLICATE_TOOL_CALL"
	| "INVALID_MODEL_RESPONSE"
	| "INVALID_TOOL_RESULT"
	| "MODEL_FAILED"
	| "MODEL_TIMEOUT"
	| "MODEL_OUTPUT_LIMIT"
	| "TOOL_BATCH_FAILED"
	| "RUNTIME_FAILED";

export type AgentRunResult =
	| { readonly status: "completed"; readonly text: string }
	| { readonly status: "cancelled" }
	| { readonly status: "failed"; readonly code: AgentRunError };

/** 只向订阅方传递投影后的活动事件，不传原生 Pi 消息或工具参数。 */
export type AgentActivity =
	| { readonly type: "agent_started" | "agent_ended" }
	| { readonly type: "model_started"; readonly phase: "answer" | "compaction" }
	| {
			readonly type: "model_finished";
			readonly phase: "answer" | "compaction";
			readonly elapsedMs: number;
			readonly status: "completed" | "failed" | "aborted";
	  }
	| {
			readonly type: "tool_result_prepared";
			readonly tool: string;
			readonly ok: boolean;
	  };

/** 观察者不能改变本轮结果，也不必等待异步观察者完成。 */
export function observeSafely<T>(
	observe: ((event: T) => void) | undefined,
	event: T,
): void {
	try {
		if (observe) void Promise.resolve(observe(event)).catch(() => {});
	} catch {}
}

export interface AgentRunHost {
	prepareModelRequest(draft: ModelRequestDraft): Promise<PreparedModelRequest>;
	executeToolBatch(batch: ToolBatch): Promise<readonly ToolResult[]>;
	/** 运行时确认该批结果已进入循环上下文后、下一次请求检查前通知应用。 */
	toolResultsDelivered?(callIds: readonly string[]): void;
	recordModelUsage?(tokens: number): void;
	observeActivity?(event: AgentActivity): void;
}

/** 同时中止实际操作和对它的等待，避免非正常传输阻塞 Pi 的停止。 */
export function untilAborted<T>(
	work: () => T | Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return work();
			})
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", abort));
	});
}

export interface AgentRuntime {
	run(
		input: AgentRunInput,
		host: AgentRunHost,
		signal: AbortSignal,
	): Promise<AgentRunResult>;
}
