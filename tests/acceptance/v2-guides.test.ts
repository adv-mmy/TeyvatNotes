import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type {
	CitationSnapshot,
	TurnOutcome,
} from "../../src/application/ports/session.js";
import { readConfig } from "../../src/bootstrap/config.js";

const linux = { skip: process.platform !== "linux", timeout: 30_000 };
const fixture = fileURLToPath(
	new URL("../fixtures/pi-controlled-model.js", import.meta.url),
);

async function open(t: TestContext, scenario: string) {
	const parent = await realpath(tmpdir());
	const root = await mkdtemp(join(parent, "tn-v2-guides-"));
	const child = spawn(process.execPath, [fixture, scenario], {
		// 不继承真实模型、存储、来源或会话配置。
		env: { TEYVAT_SESSION_DIR: root, TEYVAT_DIAGNOSTICS: "1" },
	});
	const closed = once(child, "close");
	child.stdin.on("error", () => {});
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
		await closed;
		const path = await realpath(root);
		assert.equal(dirname(path), parent);
		assert.match(basename(path), /^tn-v2-guides-[a-zA-Z0-9]+$/u);
		await rm(path, { recursive: true });
	});
	let stdout = "";
	let stderr = "";
	let cursor = 0;
	child.stdout.setEncoding("utf8").on("data", (data: string) => {
		stdout += data;
	});
	child.stderr.setEncoding("utf8").on("data", (data: string) => {
		stderr += data;
	});
	const api = {
		send(line: string) {
			child.stdin.write(`${line}\n`);
		},
		async until(pattern: RegExp) {
			for (let n = 0; n < 700; n++) {
				const match = stdout.slice(cursor).match(pattern);
				if (match) {
					cursor += (match.index ?? 0) + match[0].length;
					return match;
				}
				if (child.exitCode !== null) break;
				await delay(15);
			}
			assert.fail(`未收到 ${pattern}；stdout=${stdout}\nstderr=${stderr}`);
		},
		async close() {
			child.stdin.end("/exit\n");
			assert.deepEqual(await closed, [0, null], stderr);
		},
		diagnostics() {
			return stderr
				.split("\n")
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line));
		},
		output() {
			return stdout;
		},
		errors() {
			return stderr;
		},
	};
	api.send("/new");
	const [, sessionId] = await api.until(/已创建会话 ([0-9a-f-]{36})/u);
	assert.ok(sessionId);
	return {
		...api,
		readJournal: () => readFile(join(root, sessionId, "turns.jsonl"), "utf8"),
		async readPiMessages(turn: EvaluatedTurn) {
			const pi = turn.pi;
			if (!pi) return [];
			assert.equal(basename(pi.file), pi.file);
			assert.ok(pi.file.endsWith(`_${turn.turnId}.jsonl`));
			const journal = await readFile(join(root, sessionId, pi.file), "utf8");
			const committedIds = new Set(pi.entryIds);
			return jsonLines<{
				type: string;
				id: string;
				message?: ToolResultMessage;
			}>(journal).flatMap(({ type, id, message }) =>
				type === "message" &&
				committedIds.has(id) &&
				message?.role === "toolResult"
					? [message]
					: [],
			);
		},
	};
}

type EvaluatedTurn = {
	type: "turn_committed";
	turnId: string;
	outcome: TurnOutcome;
	pi: { file: string; entryIds: string[] } | null;
};

function jsonLines<T>(data: string): T[] {
	return data
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as T);
}

interface EvaluationCase {
	readonly id: string;
	readonly scenario: string;
	readonly question?: string;
	readonly answerHeading?: string;
	readonly retrieval: { hits: number; misses: number };
	readonly reads: { complete: number; incomplete: number };
	readonly status: TurnOutcome["status"];
	readonly error?: string;
	readonly reference?: {
		readonly location: string;
		readonly excerpts: readonly string[];
	};
}

const evaluationCases: readonly EvaluationCase[] = [
	{
		id: "supported_team",
		scenario: "guides-exact",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 1, incomplete: 0 },
		status: "answered",
		reference: {
			location: "第 2 段",
			excerpts: ["阵容：角色甲＋队友丙＋队友丁＋队友戊。"],
		},
	},
	{
		id: "omitted_empty_arrays",
		scenario: "guides-omitted-empty-arrays",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 1, incomplete: 0 },
		status: "answered",
		reference: {
			location: "第 2 段",
			excerpts: ["阵容：角色甲＋队友丙＋队友丁＋队友戊。"],
		},
	},
	{
		id: "supported_multiple_excerpts",
		scenario: "guides-observations",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 2, incomplete: 0 },
		status: "answered",
		reference: {
			location: "第 8 段",
			excerpts: ["角色甲的队友备选：队友丙。", "辅助位置参考：队友丁。"],
		},
	},
	{
		id: "usable_with_confirmed_inventory",
		scenario: "guides-equipment",
		question: "小甲 7.1 按库存配队；我有小甲、队友丙、队友丁、队友戊；我有小弓",
		answerHeading: "可用配队：",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 1, incomplete: 0 },
		status: "answered",
		reference: {
			location: "第 2 段",
			excerpts: ["阵容：角色甲＋队友丙＋队友丁＋队友戊；为队友丙装备试验弓。"],
		},
	},
	{
		id: "missing_target_clarified",
		scenario: "guides-exact",
		question: "怎么配队",
		retrieval: { hits: 0, misses: 0 },
		reads: { complete: 0, incomplete: 0 },
		status: "needs_clarification",
	},
	{
		id: "confirmed_miss",
		scenario: "guides-miss",
		retrieval: { hits: 0, misses: 1 },
		reads: { complete: 0, incomplete: 0 },
		status: "insufficient_evidence",
	},
	{
		id: "incomplete_read",
		scenario: "guides-truncated",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 0, incomplete: 1 },
		status: "insufficient_evidence",
	},
	{
		id: "candidate_rejected",
		scenario: "guides-candidate-as-citation",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 1, incomplete: 0 },
		status: "failed",
		error: "INVALID_CITATION",
	},
	{
		id: "forged_excerpt_rejected",
		scenario: "guides-observation-forged",
		retrieval: { hits: 1, misses: 0 },
		reads: { complete: 2, incomplete: 0 },
		status: "failed",
		error: "INVALID_CITATION",
	},
	{
		id: "retrieval_dependency_failed",
		scenario: "guides-fault",
		retrieval: { hits: 0, misses: 0 },
		reads: { complete: 0, incomplete: 0 },
		status: "failed",
		error: "RETRIEVAL_UNAVAILABLE",
	},
];

interface GuideToolPayload {
	status?: string;
	sourceUrl?: string;
	documentVersionId?: string;
	location?: string;
	excerpts?: readonly { text: string }[];
}

function measureGuideTools(messages: readonly ToolResultMessage[]) {
	const retrieval = { hits: 0, misses: 0 };
	const reads = { complete: 0, incomplete: 0 };
	const windows: GuideToolPayload[] = [];
	for (const { isError, toolName, content } of messages) {
		if (isError || (toolName !== "search_guides" && toolName !== "read_guide"))
			continue;
		const result = content[0];
		assert.ok(result?.type === "text", "攻略工具应回送 JSON");
		const payload = JSON.parse(result.text) as GuideToolPayload;
		if (toolName === "search_guides") {
			if (payload.status === "hit") retrieval.hits++;
			else if (payload.status === "miss") retrieval.misses++;
			else assert.fail("查库回送了未知状态");
		} else if (payload.status === "complete") {
			assert.ok(payload.excerpts?.length, "完整窗口必须有可引用片段");
			reads.complete++;
			windows.push(payload);
		} else if (payload.status === "incomplete") reads.incomplete++;
		else assert.fail("回读回送了未知状态");
	}
	return { retrieval, reads, windows };
}

function measureCitationSupport(
	citations: readonly CitationSnapshot[],
	windows: readonly GuideToolPayload[],
	reference: EvaluationCase["reference"],
	output: string,
) {
	const supported = citations.filter(
		(citation) =>
			windows.some(
				(window) =>
					window.sourceUrl === citation.url &&
					window.documentVersionId === citation.documentVersionId &&
					window.location === citation.location &&
					window.excerpts?.some(({ text }) => text === citation.excerpt),
			) &&
			output.includes(citation.excerpt) &&
			output.includes(`原文：${citation.url}`),
	);
	return {
		committed: citations.length,
		supported: supported.length,
		referenceMatched: reference
			? reference.excerpts.every((excerpt) =>
					supported.some(
						(citation) =>
							citation.excerpt === excerpt &&
							citation.location === reference.location &&
							citation.version === "7.1" &&
							citation.url === "https://example.test/guide",
					),
				)
			: null,
	};
}

async function evaluateQuestion(t: TestContext, item: EvaluationCase) {
	const cli = await open(t, item.scenario);
	cli.send(item.question ?? "小甲 7.1 通用配队");
	await cli.until(
		/原文：https:\/\/example\.test\/guide|需要补充条件：|资料不足：|[A-Z_]{4,}：/u,
	);
	await cli.close();
	const [diagnostic, ...extra] = cli.diagnostics();
	const commits = jsonLines<EvaluatedTurn>(await cli.readJournal()).filter(
		(entry) => entry.type === "turn_committed",
	);
	const [turn] = commits;
	assert.equal(commits.length, 1);
	assert.ok(turn);
	assert.ok(diagnostic);
	assert.equal(extra.length, 0);
	assert.equal(diagnostic.turnId, turn.turnId);
	assert.equal(diagnostic.status, turn.outcome.status);
	const error = turn.outcome.status === "failed" ? turn.outcome.code : null;
	assert.equal(diagnostic.errorCode ?? null, error);
	const { retrieval, reads, windows } = measureGuideTools(
		await cli.readPiMessages(turn),
	);
	const citations =
		"citations" in turn.outcome ? (turn.outcome.citations ?? []) : [];
	const output = cli.output();
	const citationSupport = measureCitationSupport(
		citations,
		windows,
		item.reference,
		output,
	);
	const taskCompleted =
		turn.outcome.status === "answered" &&
		output.includes(item.answerHeading ?? "参考配队：");
	const terminal = error
		? `${error}：`
		: turn.outcome.status === "needs_clarification"
			? "需要补充条件："
			: "资料不足：";
	const terminalShown =
		turn.outcome.status === "answered"
			? taskCompleted && output.includes("引用：")
			: !/引用：|原文：|参考配队：|可用配队：/u.test(output) &&
				output.includes(terminal);
	const { elapsedMs, modelCalls, toolCalls, estimatedTokens, actualTokens } =
		diagnostic;
	assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
	if (item.status === "needs_clarification") {
		assert.deepEqual(
			[modelCalls, toolCalls, estimatedTokens, actualTokens],
			[0, 0, 0, 0],
		);
	} else {
		assert.ok(Number.isSafeInteger(modelCalls) && modelCalls > 0);
		assert.ok(Number.isSafeInteger(toolCalls) && toolCalls > 0);
		assert.ok(
			Number.isSafeInteger(estimatedTokens) && estimatedTokens > actualTokens,
		);
	}
	assert.equal(actualTokens, 32 * modelCalls, "区分模拟回报的用量与预算估算");
	assert.equal(diagnostic.searchCalls, 0);
	assert.equal(diagnostic.fetchCalls, 0);
	assert.doesNotMatch(
		cli.errors(),
		/隔离攻略|小甲|队友丙|example\.test|teyvatnotes-controlled-only|索引依赖报错原文/u,
	);
	const matched =
		retrieval.hits === item.retrieval.hits &&
		retrieval.misses === item.retrieval.misses &&
		reads.complete === item.reads.complete &&
		reads.incomplete === item.reads.incomplete &&
		turn.outcome.status === item.status &&
		error === (item.error ?? null) &&
		terminalShown &&
		(item.reference
			? citationSupport.referenceMatched === true &&
				citationSupport.supported === citationSupport.committed
			: citationSupport.committed === 0);
	return {
		id: item.id,
		status: turn.outcome.status,
		error,
		retrieval,
		reads,
		citationSupport,
		taskCompleted,
		matched,
		elapsedMs,
		usage: {
			modelCalls,
			toolCalls,
			simulatedReportedTokens: actualTokens,
			estimatedTokens,
		},
	};
}

test("AT-09 · 固定样本问答评测", { ...linux, timeout: 120_000 }, async (t) => {
	const results: Awaited<ReturnType<typeof evaluateQuestion>>[] = [];
	for (const item of evaluationCases) {
		await t.test(item.id, async (caseTest) => {
			const result = await evaluateQuestion(caseTest, item);
			results.push(result);
			assert.ok(result.matched, "实际查询、回读、引用或答复不符合固定样本预期");
		});
	}
	// 只输出编号、状态和统计量。原文与会话只在本次隔离夹具中用于核对。
	t.diagnostic(
		JSON.stringify({
			suite: "AT-09",
			mode: "simulated",
			components: {
				cli: "real",
				pi: "real",
				model: "simulated",
				storage: "simulated",
				embedding: "simulated",
				web: "not_used",
			},
			limits: readConfig({}).limits,
			summary: {
				cases: evaluationCases.length,
				measured: results.length,
				matched: results.filter(({ matched }) => matched).length,
				answerable: evaluationCases.filter(
					({ status }) => status === "answered",
				).length,
				completed: results.filter(({ taskCompleted }) => taskCompleted).length,
			},
			results,
		}),
	);
});

for (const scenario of ["guides-hit", "guides-exact"]) {
	test(
		`真实 CLI＋Pi：向量续取或权威清单补查命中后，下一批回读才可引用（${scenario}）`,
		linux,
		async (t) => {
			const cli = await open(t, scenario);
			cli.send("小甲 7.1 怎么配队");
			await cli.until(/引用：隔离攻略 G-01｜7.1｜第 2 段/u);
			await cli.until(/原文：https:\/\/example\.test\/guide/u);
			await cli.close();
			const [trace] = cli.diagnostics();
			assert.equal(trace.status, "answered");
			assert.equal(trace.modelCalls, 3);
			assert.equal(trace.toolCalls, 2);
			assert.equal(trace.rejectedTools, scenario === "guides-hit" ? 1 : 0);
		},
	);
}

for (const [scenario, expected, toolCalls, modelCalls] of [
	["guides-miss", "资料不足", 1, 2],
	["guides-incomplete", "RETRIEVAL_INCOMPLETE", 1, 1],
	["guides-fault", "RETRIEVAL_UNAVAILABLE", 1, 1],
	["guides-missing-vector", "RETRIEVAL_UNAVAILABLE", 1, 1],
	["guides-truncated", "资料不足", 2, 3],
	["guides-forged", "INVALID_CITATION", 1, 2],
] as const) {
	test(`真实 CLI＋Pi：${scenario} 不展示无效证据`, linux, async (t) => {
		const cli = await open(t, scenario);
		cli.send("小甲 7.1 怎么配队");
		await cli.until(new RegExp(expected, "u"));
		await cli.close();
		assert.doesNotMatch(
			cli.output(),
			/引用：|索引依赖报错原文不可公开|参考配队：|可用配队：/u,
		);
		const [trace] = cli.diagnostics();
		assert.deepEqual(
			[trace.toolCalls, trace.modelCalls],
			[toolCalls, modelCalls],
		);
	});
}

for (const [scenario, detail] of [
	["guides-format-fence", "json_code_fence"],
	["guides-format-missing", "missing_field:$.recommendations[0].team"],
	["guides-format-conflict", "status_conflict:both_nonempty"],
] as const) {
	test(
		`真实 CLI＋Pi：攻略格式细分原因仅进入诊断（${detail}）`,
		linux,
		async (t) => {
			const cli = await open(t, scenario);
			cli.send("小甲 7.1 怎么配队；不能进入普通诊断的测试问题标记");
			await cli.until(/INVALID_ANSWER_STRUCTURE：回答不符合格式，未展示。/u);
			cli.send("/history");
			await cli.until(/问题：小甲 7.1 怎么配队/u);
			await cli.until(/INVALID_ANSWER_STRUCTURE：回答不符合格式，未展示。/u);
			await cli.close();
			const [trace, ...extra] = cli.diagnostics();
			assert.equal(extra.length, 0);
			assert.equal(trace.errorCode, "INVALID_ANSWER_STRUCTURE");
			assert.equal(trace.validationDetail, detail);
			assert.equal(trace.modelCalls, 3);
			assert.equal(trace.toolCalls, 2);
			assert.doesNotMatch(
				cli.output(),
				/validationDetail|引用：|不能进入普通诊断的模拟/u,
			);
			assert.doesNotMatch(cli.errors(), /不能进入普通诊断|未公开/u);
		},
	);
}

test(
	"真实 CLI＋Pi：两份密集分块不耗尽默认上下文，原文不丢失",
	linux,
	async (t) => {
		const cli = await open(t, "guides-dense-excerpts");
		cli.send("小甲 7.1 通用配队");
		await cli.until(/配队思路：/u);
		await cli.until(/引用：隔离攻略 G-01｜7.1｜第 8 段/u);
		await cli.close();
		const [trace] = cli.diagnostics();
		assert.equal(trace.status, "answered");
		assert.deepEqual([trace.modelCalls, trace.toolCalls], [3, 3]);
		assert.doesNotMatch(cli.output(), /CONTEXT_WINDOW_EXCEEDED/u);
	},
);

test(
	"真实 CLI＋Pi：按编号定位同篇攻略的第二个回读窗口，历史可恢复",
	linux,
	async (t) => {
		const cli = await open(t, "guides-observations");
		cli.send("小甲 7.1 通用配队");
		const readAnswer = async () => {
			await cli.until(/配队思路：\n队友选择：可以从队友丙入手/u);
			await cli.until(
				/配队建议（模型整理）：\n参考配队：角色甲＋队友丙＋队友丁＋队友戊/u,
			);
			await cli.until(/原文：https:\/\/example\.test\/guide/u);
		};
		await readAnswer();
		cli.send("/history");
		await cli.until(/问题：小甲 7.1 通用配队/u);
		await readAnswer();
		await cli.close();
		const [trace, ...extra] = cli.diagnostics();
		assert.equal(extra.length, 0);
		assert.equal(trace.status, "answered");
		assert.deepEqual([trace.modelCalls, trace.toolCalls], [3, 3]);
		assert.equal(cli.output().match(/引用：隔离攻略 G-01/gu)?.length, 4);
		assert.equal(
			cli.output().match(/引用：隔离攻略 G-01｜7.1｜第 8 段/gu)?.length,
			4,
		);
		assert.equal(cli.output().match(/角色甲的队友备选：队友丙。/gu)?.length, 2);
		assert.doesNotMatch(
			cli.output(),
			/资料不足：|INVALID_ANSWER_CONDITIONS|只作测试的第一个证据窗口/u,
		);
		assert.doesNotMatch(cli.errors(), /队友丙/u);
	},
);

test(
	"真实 CLI＋Pi：伪造片段拒绝，诊断只暴露规则和字段路径",
	linux,
	async (t) => {
		const cli = await open(t, "guides-observation-forged");
		cli.send("小甲 7.1 通用配队");
		await cli.until(/INVALID_CITATION：回答中有无效或未经本轮授权的引用/u);
		await cli.close();
		const [trace, ...extra] = cli.diagnostics();
		assert.equal(extra.length, 0);
		assert.equal(trace.validationDetail, "citation:not_authorized");
		assert.equal(trace.validationPath, "$.observations[0].citationIds[0]");
		assert.deepEqual([trace.modelCalls, trace.toolCalls], [3, 3]);
		assert.doesNotMatch(
			cli.output(),
			/配队思路：|引用：|cite_forged_test_id|validationPath/u,
		);
		assert.doesNotMatch(cli.errors(), /cite_forged_test_id|队友丙/u);
	},
);

test(
	"真实 CLI＋Pi：完整回读后误填真实候选 ID，拒绝并给出数组元素路径",
	linux,
	async (t) => {
		const cli = await open(t, "guides-candidate-as-citation");
		cli.send("小甲 7.1 通用配队");
		await cli.until(/INVALID_CITATION：/u);
		await cli.close();
		const [trace, ...extra] = cli.diagnostics();
		assert.equal(extra.length, 0);
		assert.equal(trace.validationDetail, "citation:candidate_id_not_allowed");
		assert.equal(trace.validationPath, "$.recommendations[0].citationIds[1]");
		assert.deepEqual([trace.modelCalls, trace.toolCalls], [3, 2]);
		assert.doesNotMatch(cli.output(), /配队建议：|参考配队：|引用：/u);
		assert.doesNotMatch(cli.errors(), /cand_[a-f0-9-]{36}|cite_[\w-]+\./u);
	},
);

test(
	"真实 CLI＋Pi：引用快照保留控制字符，显示和历史回放统一清理",
	linux,
	async (t) => {
		const cli = await open(t, "guides-control-display");
		cli.send("小甲 7.1 通用配队");
		const displayed =
			/引用：隔离攻略 G-01[^\n]*\n第一行：甲 乙 \[2J\n第二行：丙。\n原文：https:\/\/example\.test\/guide/u;
		await cli.until(displayed);
		const beforeHistory = await cli.readJournal();
		cli.send("/history");
		await cli.until(/问题：小甲 7.1 通用配队/u);
		await cli.until(displayed);
		await cli.close();
		for (const control of ["\f", "\x1b"])
			assert.equal(cli.output().includes(control), false);
		const journal = await cli.readJournal();
		assert.equal(journal, beforeHistory);
		const entries = journal
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const saved = entries.find((entry) => entry.type === "turn_committed");
		assert.equal(saved?.outcome.status, "answered");
		assert.equal(
			saved.outcome.citations[0]?.excerpt,
			"第一行：甲\f乙\x1b[2J\n第二行：丙。",
		);
		assert.deepEqual(
			cli.diagnostics().map(({ modelCalls }) => modelCalls),
			[3],
		);
	},
);

test("真实 CLI＋Pi：候选没读完仍拒绝把实际命中当资料不足", linux, async (t) => {
	const cli = await open(t, "guides-condition-unread");
	cli.send("小甲 7.1 通用配队；不公开的模拟问题标记");
	const terminal =
		/INVALID_ANSWER_CONDITIONS：回答与已确认条件或证据前提不符，未展示。/u;
	await cli.until(terminal);
	cli.send("/history");
	await cli.until(/问题：小甲 7.1 通用配队/u);
	await cli.until(terminal);
	await cli.close();
	const [trace, ...extra] = cli.diagnostics();
	assert.equal(extra.length, 0);
	assert.equal(trace.errorCode, "INVALID_ANSWER_CONDITIONS");
	assert.equal(
		trace.validationDetail,
		"insufficient_evidence:unread_candidates",
	);
	assert.deepEqual([trace.modelCalls, trace.toolCalls], [3, 2]);
	assert.doesNotMatch(
		cli.output(),
		/引用：|validationDetail|不公开的模拟模型原文/u,
	);
	assert.doesNotMatch(cli.errors(), /不公开的模拟|队友丙/u);
});

test("未持有或本轮排除目标时，两种模式仍展示原文参考", linux, async (t) => {
	const cli = await open(t, "guides-reference");
	cli.send("小甲 7.1 按库存配队我没有小甲");
	await cli.until(/参考配队：角色甲＋队友丙＋队友丁＋队友戊/u);
	await cli.until(/尚未持有角色「角色甲」/u);
	await cli.until(/原文：https:\/\/example\.test\/guide/u);
	cli.send("小甲 7.1 通用配队本轮不用小甲");
	await cli.until(/本轮排除角色「角色甲」/u);
	await cli.until(/原文：https:\/\/example\.test\/guide/u);
	await cli.close();
	assert.deepEqual(
		cli
			.diagnostics()
			.map(({ modelCalls, searchCalls }) => [modelCalls, searchCalls]),
		[
			[3, 0],
			[3, 0],
		],
	);
});

test("必需装备未知先给参考，确认持有后新轮可展示可用配队", linux, async (t) => {
	const cli = await open(t, "guides-equipment");
	cli.send("小甲 7.1 按库存配队；我有小甲、队友丙、队友丁、队友戊");
	await cli.until(/参考配队：/u);
	await cli.until(/必要装备持有状态未确认/u);
	await cli.until(/引用：隔离攻略 G-01/u);
	cli.send("小甲 7.1 按库存配队；我有小弓");
	await cli.until(/可用配队：/u);
	await cli.until(/适用前提：需持有试验弓/u);
	await cli.until(/引用：隔离攻略 G-01/u);
	await cli.close();
	const rows = cli.diagnostics();
	assert.deepEqual(
		rows.map(({ status, modelCalls, toolCalls }) => [
			status,
			modelCalls,
			toolCalls,
		]),
		[
			["answered", 3, 2],
			["answered", 3, 2],
		],
	);
	assert.equal(new Set(rows.map(({ turnId }) => turnId)).size, 2);
});
