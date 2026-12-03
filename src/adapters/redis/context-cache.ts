import { createClient } from "redis";
import { untilAborted } from "../../application/ports/agent.js";
import type {
	ContextCache,
	ContextPosition,
	DerivedContext,
} from "../../application/ports/context-cache.js";
import { maxSessionSummaryBytes } from "../../application/ports/session.js";

const maxBytes = 65_536;
function key(position: ContextPosition): string {
	return [
		"teyvatnotes",
		"context",
		position.rules,
		position.sessionId,
		position.historyPosition,
	]
		.map(encodeURIComponent)
		.join(":");
}

function decode(raw: string): DerivedContext | undefined {
	if (Buffer.byteLength(raw) > maxBytes) return;
	const value = JSON.parse(raw) as Partial<DerivedContext> | null;
	if (
		!value?.confirmed ||
		typeof value.confirmed !== "object" ||
		Array.isArray(value.confirmed)
	)
		return;
	const latest = value.latest;
	if (
		latest !== undefined &&
		(!Number.isSafeInteger(latest?.index) ||
			latest.index < 0 ||
			typeof latest.summary?.text !== "string" ||
			!latest.summary.text ||
			Buffer.byteLength(latest.summary.text) > maxSessionSummaryBytes ||
			typeof latest.summary.throughTurnId !== "string" ||
			typeof latest.summary.sourceKey !== "string")
	)
		return;
	return { confirmed: value.confirmed, ...(latest ? { latest } : {}) };
}

/** 每个 CLI 串行使用一个惰性连接；一次操作只有一个含建连在内的截止时间。 */
export class RedisContextCache implements ContextCache {
	private readonly client;
	constructor(
		private readonly config: {
			url: string;
			timeoutMs: number;
			ttlSeconds: number;
		},
	) {
		this.client = createClient({
			url: config.url,
			disableOfflineQueue: true,
			socket: { connectTimeout: config.timeoutMs, reconnectStrategy: false },
		});
		this.client.on("error", () => {}); // 缓存故障只走本地回退，不输出服务端错误正文。
	}
	private async operation<T>(
		signal: AbortSignal,
		work: (s: AbortSignal) => Promise<T>,
	) {
		const bounded = AbortSignal.any([
			signal,
			AbortSignal.timeout(this.config.timeoutMs),
		]);
		try {
			return await untilAborted(async () => {
				if (!this.client.isReady) await this.client.connect();
				bounded.throwIfAborted();
				return work(bounded);
			}, bounded);
		} catch {
			this.close();
			signal.throwIfAborted();
			return undefined;
		}
	}
	async read(
		position: ContextPosition,
		signal: AbortSignal,
	): ReturnType<ContextCache["read"]> {
		const raw = await this.operation(signal, (s) =>
			this.client.withAbortSignal(s).get(key(position)),
		);
		if (raw === undefined) return { kind: "unavailable" };
		if (raw !== null) {
			try {
				const value = decode(raw);
				if (value) return { kind: "hit", value };
			} catch {}
		}
		return { kind: "miss" };
	}
	async write(
		position: ContextPosition,
		value: DerivedContext,
		signal: AbortSignal,
	) {
		const raw = JSON.stringify(value);
		if (Buffer.byteLength(raw) > maxBytes) return;
		await this.operation(signal, (s) =>
			this.client
				.withAbortSignal(s)
				.set(key(position), raw, { EX: this.config.ttlSeconds }),
		);
	}
	close() {
		if (this.client.isOpen) this.client.destroy();
	}
}
