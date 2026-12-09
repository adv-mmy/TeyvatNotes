import type { JsonObject } from "./agent.js";
import type { SessionSummary } from "./session.js";

export interface ContextPosition {
	readonly sessionId: string;
	readonly historyPosition: string;
	readonly rules: string;
}

/** 仅含可由会话重建的派生数据，不包含轮次、工具、权限或引用记录。 */
export interface DerivedContext {
	readonly confirmed: JsonObject;
	readonly latest?: {
		readonly index: number;
		readonly summary: SessionSummary;
	};
}

export interface ContextCache {
	read(
		key: ContextPosition,
		signal: AbortSignal,
	): Promise<
		{ kind: "hit"; value: DerivedContext } | { kind: "miss" | "unavailable" }
	>;
	write(
		key: ContextPosition,
		value: DerivedContext,
		signal: AbortSignal,
	): Promise<void>;
}
