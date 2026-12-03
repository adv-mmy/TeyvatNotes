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

/** 读写分开连接；后台写不在读取连接上排队，也不积压待写快照。 */
export class RedisContextCache implements ContextCache {
	private readonly reader;
	private readonly writer;
	private writing: Promise<unknown> | undefined;
	constructor(
		private readonly config: {
			url: string;
			timeoutMs: number;
			ttlSeconds: number;
		},
	) {
		this.reader = this.createConnection();
		this.writer = this.createConnection();
	}
	private createConnection() {
		const client = createClient({
			url: this.config.url,
			disableOfflineQueue: true,
			socket: {
				connectTimeout: this.config.timeoutMs,
				reconnectStrategy: false,
			},
		});
		client.on("error", () => {}); // 缓存故障只走本地回退，不输出服务端错误正文。
		return client;
	}
	private async operation<T>(
		client: RedisContextCache["reader"],
		signal: AbortSignal,
		work: (s: AbortSignal) => Promise<T>,
	) {
		const bounded = AbortSignal.any([
			signal,
			AbortSignal.timeout(this.config.timeoutMs),
		]);
		try {
			return await untilAborted(async () => {
				if (!client.isReady) await client.connect();
				bounded.throwIfAborted();
				return work(bounded);
			}, bounded);
		} catch {
			if (client.isOpen) client.destroy();
			signal.throwIfAborted();
			return undefined;
		}
	}
	async read(
		position: ContextPosition,
		signal: AbortSignal,
	): ReturnType<ContextCache["read"]> {
		const raw = await this.operation(this.reader, signal, (s) =>
			this.reader.withAbortSignal(s).get(key(position)),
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
		if (this.writing) return;
		const raw = JSON.stringify(value);
		if (Buffer.byteLength(raw) > maxBytes) return;
		this.writing = this.operation(this.writer, signal, (s) =>
			this.writer
				.withAbortSignal(s)
				.set(key(position), raw, { EX: this.config.ttlSeconds }),
		);
		try {
			await this.writing;
		} finally {
			this.writing = undefined;
		}
	}
	async close() {
		// 只有 CLI 退出时才等待已经发起的限时写，交互路径无需等待。
		await this.writing?.catch(() => {});
		for (const client of [this.reader, this.writer])
			if (client.isOpen) client.destroy();
	}
}
