import {
	type FrozenQueryScope,
	type GameVersions,
	type InventoryRejection,
	inventoryRejection,
	matchesVersionLayer,
	resolveTerm,
	type TerminologyEntry,
	versionLayers,
} from "./query-scope.js";

export interface GuideCitation {
	readonly source: string;
	readonly url: string;
	readonly version: string | null;
	readonly documentVersionId: string;
	readonly location: string;
	readonly excerpt: string;
}
export const maxGuideExcerptCharacters = 360;

/** 正文偏移为 JavaScript 字符串的半开区间，片段编号只在本轮可用。 */
export interface GuideExcerpt {
	readonly citationId: string;
	readonly start: number;
	readonly end: number;
}

export interface GuideEvidence {
	readonly evidenceId: string;
	readonly turnId: string;
	readonly scopeId: string;
	readonly entityId: string;
	readonly guideKind: "team";
	readonly gameVersions: GameVersions;
	readonly windowComplete: boolean;
	readonly chunkId: string;
	readonly fromWeb?: boolean;
	readonly applicabilityUnknown?: boolean;
	readonly requiredCharacterIds: readonly string[];
	readonly requiredEquipmentIds: readonly string[];
	readonly conditions: readonly string[];
	readonly citation: GuideCitation;
	readonly excerpts: readonly GuideExcerpt[];
}

const supplementGaps = [
	"recheck_miss",
	"no_results",
	"source_restricted",
	"no_readable_body",
	"metadata_incomplete",
	"scope_mismatch",
	"inventory_mismatch",
] as const;
export type SupplementGap = (typeof supplementGaps)[number];
export function isSupplementGap(value: unknown): value is SupplementGap {
	return supplementGaps.some((reason) => reason === value);
}

export interface GuideEvidenceView {
	readonly versionLayer?: string | null;
	readonly supplementGap?: SupplementGap;
	readonly evidence: ReadonlyMap<string, GuideEvidence>;
	/** 只用于区分误填的真实候选和一般非法引用，不授予引用权限。 */
	readonly candidateIds?: ReadonlySet<string>;
	readonly gap: boolean;
	readonly hasUnreadCandidates: boolean;
}

export type GuideStructureDetail =
	| "json_invalid"
	| "json_code_fence"
	| "root_not_object"
	| "status_conflict:both_empty"
	| "status_conflict:both_nonempty"
	| "invalid_gap_count"
	| "unsupported_gap_kind"
	| `${"missing_field" | "invalid_field" | "unexpected_fields"}:${string}`;

export type GuideConditionDetail =
	| "recommendation:target_missing"
	| "insufficient_evidence:unread_candidates"
	| "insufficient_evidence:gap_not_established"
	| "insufficient_evidence:evidence_not_used"
	| "conflict:premise_not_matched_exactly";

export type GuideValidationDetail =
	| GuideStructureDetail
	| GuideConditionDetail
	| GuideCitationDetail;
type GuideCitationDetail =
	| "citation:candidate_id_not_allowed"
	| "citation:not_authorized"
	| "citation:conflict_shared_chunk"
	| "citation:conflict_text_not_supported";
type CitationListPath =
	| `$.${"observations" | "recommendations"}[${number}].citationIds`
	| `$.gaps[0].sides[${number}].citationIds`;
export type GuideValidationPath = `${CitationListPath}[${number}]`;

export type GuideValidation =
	| {
			readonly status: "answered";
			readonly text: string;
			readonly citations: readonly GuideCitation[];
	  }
	| {
			readonly status: "insufficient_evidence";
			readonly text: string;
			readonly supplementGap?: SupplementGap;
	  }
	| {
			readonly status: "failed";
			readonly code: "INVALID_ANSWER_STRUCTURE";
			readonly validationDetail: GuideStructureDetail;
	  }
	| {
			readonly status: "failed";
			readonly code: "INVALID_ANSWER_CONDITIONS";
			readonly validationDetail: GuideConditionDetail;
	  }
	| {
			readonly status: "failed";
			readonly code: "INVALID_CITATION";
			readonly validationDetail: GuideCitationDetail;
			readonly validationPath: GuideValidationPath;
	  };

const invalidCitation = (
	validationPath: GuideValidationPath,
	validationDetail: GuideCitationDetail = "citation:not_authorized",
): GuideValidation => ({
	status: "failed",
	code: "INVALID_CITATION",
	validationDetail,
	validationPath,
});
const condition = (
	validationDetail: GuideConditionDetail,
): GuideValidation => ({
	status: "failed",
	code: "INVALID_ANSWER_CONDITIONS",
	validationDetail,
});
const structure = (
	validationDetail: GuideStructureDetail,
): GuideValidation => ({
	status: "failed",
	code: "INVALID_ANSWER_STRUCTURE",
	validationDetail,
});

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}
function strings(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.every(text) &&
		new Set(value).size === value.length
	);
}

/** 只有省略字段才默认空数组；显式 null 或其他类型仍须由各字段校验拒绝。 */
function optionalArrayField(
	value: Record<string, unknown>,
	key: string,
): unknown {
	return Object.hasOwn(value, key) ? value[key] : [];
}

/** 诊断路径与字段名只来自下方固定协议；不回显模型提供的属性名或值。 */
function fieldShape(
	value: Record<string, unknown>,
	path: string,
	keys: readonly string[],
	optional: readonly string[] = [],
): GuideStructureDetail | undefined {
	const missing = keys.find((key) => !Object.hasOwn(value, key));
	if (missing) return `missing_field:${path}.${missing}`;
	if (
		Object.keys(value).some(
			(key) => !keys.includes(key) && !optional.includes(key),
		)
	)
		return `unexpected_fields:${path}`;
	return undefined;
}

function relevant(
	scope: FrozenQueryScope,
	turnId: string,
	evidence: GuideEvidence,
	layer: string | null | undefined,
): boolean {
	const selected =
		layer === undefined && scope.versionScope.kind === "exact"
			? scope.versionScope.version
			: layer;
	return (
		selected !== undefined &&
		versionLayers(scope.versionScope).includes(selected) &&
		evidence.turnId === turnId &&
		evidence.scopeId === scope.scopeId &&
		evidence.entityId === scope.entityId &&
		evidence.guideKind === scope.guideKind &&
		evidence.windowComplete &&
		matchesVersionLayer(selected, evidence.gameVersions) &&
		(evidence.citation.version === null) === (evidence.gameVersions === null)
	);
}

interface ResolvedCitation {
	readonly key: string;
	readonly source: GuideEvidence;
	readonly citation: GuideCitation;
	readonly path: GuideValidationPath;
}

function citationLocation(
	citation: GuideCitation,
	start: number,
	end: number,
): string {
	const lines = (value: string) => value.split("\n").length;
	const match = /^(.* · 第 )(\d+)–(\d+) 行$/u.exec(citation.location);
	if (!match) return citation.location;
	const first = Number(match[2]);
	const last = Number(match[3]);
	// 只细化能与整个父窗口逐行核对的范围，其他来源沿用真实窗口定位。
	if (last - first + 1 !== lines(citation.excerpt)) return citation.location;
	const from = first + lines(citation.excerpt.slice(0, start)) - 1;
	const through = first + lines(citation.excerpt.slice(0, end)) - 1;
	return `${match[1]}${from}–${through} 行`;
}

function citationResolver(
	scope: FrozenQueryScope,
	turnId: string,
	view: GuideEvidenceView,
) {
	const byId = new Map<
		string,
		{ source: GuideEvidence; span: GuideExcerpt } | null
	>();
	for (const [key, source] of view.evidence) {
		for (const span of source.excerpts)
			byId.set(
				span.citationId,
				byId.has(span.citationId) ||
					key !== source.evidenceId ||
					!relevant(scope, turnId, source, view.versionLayer)
					? null
					: { source, span },
			);
	}
	return (
		value: unknown,
		list: CitationListPath,
	): ResolvedCitation[] | { error: GuideValidation } => {
		if (!Array.isArray(value) || !value.length)
			return { error: structure(`invalid_field:${list}`) };
		const result: ResolvedCitation[] = [];
		for (const [i, id] of value.entries()) {
			const path: GuideValidationPath = `${list}[${i}]`;
			if (!text(id)) return { error: structure(`invalid_field:${path}`) };
			if (view.candidateIds?.has(id))
				return {
					error: invalidCitation(path, "citation:candidate_id_not_allowed"),
				};
			const entry = byId.get(id);
			if (!entry) return { error: invalidCitation(path) };
			const {
				source,
				span: { start, end },
			} = entry;
			const body = source.citation.excerpt;
			if (
				!Number.isInteger(start) ||
				!Number.isInteger(end) ||
				start < 0 ||
				end <= start ||
				end > body.length ||
				!body.slice(start, end).trim()
			)
				return { error: invalidCitation(path) };
			result.push({
				key: JSON.stringify([
					source.citation.documentVersionId,
					source.chunkId,
					source.citation.location,
					start,
					end,
				]),
				source,
				path,
				citation: {
					...source.citation,
					location: citationLocation(source.citation, start, end),
					excerpt: body.slice(start, end),
				},
			});
		}
		return result;
	};
}

function parentWindows(refs: readonly ResolvedCitation[]): GuideEvidence[] {
	return [
		...new Map(
			refs.map(({ source }) => [
				JSON.stringify([
					source.citation.documentVersionId,
					source.chunkId,
					source.citation.location,
				]),
				source,
			]),
		).values(),
	];
}

function premises(
	conditions: readonly string[],
	evidence: readonly GuideEvidence[],
): boolean {
	return evidence.every((record) =>
		record.conditions.every((name) => conditions.includes(name)),
	);
}

function cited(refs: readonly ResolvedCitation[]): readonly GuideCitation[] {
	return [
		...new Map(refs.map(({ key, citation }) => [key, citation])).values(),
	];
}

function show(
	text: string,
	declared: readonly string[],
	sources: readonly GuideEvidence[],
): string {
	const conditions = [
		...new Set([
			...declared,
			...sources.flatMap((source) => [
				...source.requiredCharacterIds.map((id) => `需持有角色「${id}」`),
				...source.requiredEquipmentIds.map((id) => `需持有装备「${id}」`),
			]),
		]),
	];
	return conditions.length
		? `${text}\n适用前提：${conditions.join("；")}`
		: text;
}

function displayedConditions(sources: readonly GuideEvidence[]): string[] {
	const conditions = sources.flatMap((record) => record.conditions);
	if (sources.some((record) => record.applicabilityUnknown))
		conditions.push("适用条件未确认");
	return conditions;
}

const observationLabels = {
	teammate: "队友选择",
	role: "位置分工",
	restriction: "条件提示",
} as const;

function validObservation(value: unknown): value is string {
	return (
		text(value) &&
		value.length <= 420 &&
		!/\p{C}|https?:\/\/|www\.|\]\s*\(|(?:你|您|玩家)(?:当前|已经|确认|明确|已)?(?:持有|拥有)|(?:当前|现在|已确认)可用/iu.test(
			value,
		)
	);
}

function prepareObservations(
	items: readonly unknown[],
	resolve: ReturnType<typeof citationResolver>,
): { output: string[]; refs: ResolvedCitation[] } | { error: GuideValidation } {
	const output: string[] = [];
	const refs: ResolvedCitation[] = [];
	for (const [i, item] of items.entries()) {
		const at = `$.observations[${i}]`;
		if (!object(item)) return { error: structure(`invalid_field:${at}`) };
		const shape = fieldShape(item, at, ["kind", "text", "citationIds"]);
		if (shape) return { error: structure(shape) };
		if (
			item.kind !== "teammate" &&
			item.kind !== "role" &&
			item.kind !== "restriction"
		)
			return { error: structure(`invalid_field:${at}.kind`) };
		if (!validObservation(item.text))
			return { error: structure(`invalid_field:${at}.text`) };
		const selected = resolve(
			item.citationIds,
			`$.observations[${i}].citationIds`,
		);
		if ("error" in selected) return selected;
		const line = `${observationLabels[item.kind]}：${item.text.trim()}`;
		if (!output.includes(line)) output.push(line);
		refs.push(...selected);
	}
	return { output, refs };
}

type TeamSlot = {
	readonly characterId: string;
	readonly equipmentIds: readonly string[];
};

/** 仅供来源适配器规范化原文，回答不按此格式检查阵容。 */
export function readExplicitTeam(
	text: string,
	terms: readonly TerminologyEntry[],
): { team: readonly string[]; equipmentNote?: string } | undefined {
	const line = text
		.trim()
		.replace(/^[*#;:]\s*/u, "")
		.replace(/。$/u, "");
	const label =
		/^(?:(?:四人|完整|推荐|参考|示例)?(?:阵容|队伍|配队)(?:示例)?\s*(?:为|[:：])|推荐(?:使用|由)?\s*)\s*/u;
	const [, literal, ending] =
		/^([^。；;]+)(?:[。；;]\s*(.+))?$/u.exec(line.replace(label, "")) ?? [];
	if (!literal) return;
	const [, before, after] =
		/^(.+?)\s*(?:可?组队|组成(?:一支)?队伍)(?:[，,]\s*(.+))?$/u.exec(literal) ??
		[];
	if (!label.test(line) && !before && literal.split(/[+＋]/u).length !== 4)
		return;
	const stated = (before ?? literal).replace(/[＋+]/gu, "＋");
	const slots = stated.includes("＋")
		? stated.split("＋")
		: stated.split(/[、，,]/u);
	if (slots.length !== 4) return;
	const team = slots.map((field) =>
		resolveTerm(field.trim().replace(/^[（(](.*)[）)]$/u, "$1"), terms, [
			"character",
		]),
	);
	if (!team.every((id) => id !== undefined) || new Set(team).size !== 4) return;
	const note = [after, ending].filter(Boolean).join("；");
	return { team, ...(note ? { equipmentNote: note } : {}) };
}

function validateTeam(
	value: unknown,
	path: string,
	terms: readonly TerminologyEntry[],
): { team: readonly TeamSlot[] } | { detail: GuideStructureDetail } {
	if (!Array.isArray(value) || value.length !== 4)
		return { detail: `invalid_field:${path}` };
	const team: TeamSlot[] = [];
	const characters = new Set<string>();
	for (const [i, slot] of (value as unknown[]).entries()) {
		const at = `${path}[${i}]`;
		if (!object(slot)) return { detail: `invalid_field:${at}` };
		const fields = fieldShape(slot, at, ["characterId"], ["equipmentIds"]);
		if (fields) return { detail: fields };
		const id = text(slot.characterId)
			? resolveTerm(slot.characterId, terms, ["character"])
			: undefined;
		if (!id || characters.has(id))
			return { detail: `invalid_field:${at}.characterId` };
		const equipmentIds = optionalArrayField(slot, "equipmentIds");
		if (!strings(equipmentIds))
			return { detail: `invalid_field:${at}.equipmentIds` };
		const equipment = new Set<string>();
		let weapons = 0;
		for (const label of equipmentIds) {
			const name = resolveTerm(label, terms, ["weapon", "artifact"]);
			if (
				!name ||
				equipment.has(name) ||
				(resolveTerm(label, terms, ["weapon"]) && ++weapons > 1)
			)
				return { detail: `invalid_field:${at}.equipmentIds` };
			equipment.add(name);
		}
		characters.add(id);
		team.push({ characterId: id, equipmentIds: [...equipment] });
	}
	return { team };
}

function showTeam(
	scope: FrozenQueryScope,
	team: readonly TeamSlot[],
	sources: readonly GuideEvidence[],
	terms: readonly TerminologyEntry[],
): { text: string; usable: boolean } {
	const lineup = team
		.map(({ characterId, equipmentIds }) =>
			equipmentIds.length
				? `${characterId}（${equipmentIds.join("、")}）`
				: characterId,
		)
		.join("＋");
	const characters = [
		...new Set([
			...team.map(({ characterId }) => characterId),
			...sources.flatMap((r) => r.requiredCharacterIds),
		]),
	];
	const chosenEquipment = team.flatMap((slot) => slot.equipmentIds);
	const equipment = [
		...new Set([
			...chosenEquipment,
			...sources.flatMap((r) => r.requiredEquipmentIds),
		]),
	];
	const c = scope.playerConstraints;
	const issues: string[] = [];
	const add = (label: string, ids: readonly string[]) => {
		if (ids.length) issues.push(`${label}「${ids.join("、")}」`);
	};
	const roleAvoided = characters.filter((id) =>
		c.avoidedCharacters?.includes(id),
	);
	const gearAvoided = equipment.filter((id) =>
		c.avoidedEquipment?.includes(id),
	);
	add("本轮排除角色", roleAvoided);
	add("本轮排除装备", gearAvoided);
	add(
		"尚未持有角色",
		characters.filter(
			(id) =>
				!roleAvoided.includes(id) &&
				(c.excludedCharacters?.includes(id) ||
					(id === scope.entityId && c.targetHolding === "not_owned")),
		),
	);
	add(
		"尚未持有装备",
		equipment.filter(
			(id) => !gearAvoided.includes(id) && c.excludedEquipment?.includes(id),
		),
	);
	if (c.noTeammates && characters.some((id) => id !== scope.entityId))
		issues.push("已确认队友清单为空");
	if (
		c.equipment.kind === "known" &&
		!c.equipment.items.length &&
		equipment.length
	)
		issues.push("已确认装备清单为空");
	const conditions = displayedConditions(sources);
	const unstated = sources.some((record) => record.applicabilityUnknown);
	const unverifiedCondition = sources.some((record) =>
		record.conditions.some((text) => {
			const name =
				/^(?:(?:须|必须|需|需要)?持有(?:角色|装备)?\s*|仅装备\s*)(.+?)(?:时)?$/u.exec(
					text.trim(),
				)?.[1];
			return !(
				name &&
				(record.requiredCharacterIds.includes(
					resolveTerm(name, terms, ["character"]) ?? "",
				) ||
					record.requiredEquipmentIds.includes(
						resolveTerm(name, terms, ["weapon", "artifact"]) ?? "",
					))
			);
		}),
	);
	const fit = inventoryRejection(scope, {
		requiredCharacterIds: characters,
		requiredEquipmentIds: equipment,
	});
	if (scope.teamMode === "inventory" && fit && !issues.length) {
		const explanations: Record<InventoryRejection, string> = {
			teammates_disallowed: "已确认没有可用队友",
			character_excluded: "阵容包含未持有或已排除的角色",
			target_not_owned: "尚未持有目标角色",
			target_unconfirmed: "目标角色持有状态未确认",
			teammates_unconfirmed: "队友持有状态未确认",
			character_not_in_confirmed_list: "部分角色不在已确认队友清单",
			equipment_excluded: "阵容包含未持有或已排除的装备",
			equipment_list_empty: "已确认装备清单为空",
			equipment_not_in_allowed_list: "部分装备不在本轮限用清单",
			equipment_unconfirmed: "必要装备持有状态未确认",
		};
		issues.push(explanations[fit]);
	}
	if (scope.teamMode === "inventory" && unverifiedCondition && !unstated)
		issues.push("原文明示的前提尚未确认满足");
	const usable =
		scope.teamMode === "inventory" &&
		!fit &&
		!unstated &&
		!unverifiedCondition &&
		!issues.length;
	if (scope.teamMode === "general")
		conditions.unshift("需持有阵容中的四名角色及所列装备");
	const text = show(
		`${usable ? "可用配队" : "参考配队"}：${lineup}`,
		conditions,
		sources,
	);
	return {
		usable,
		text: issues.length ? `${text}\n当前可用性：${issues.join("；")}。` : text,
	};
}

/** 引用必须来自本轮完整回读；模型整理的组合只检查结构和库存可用性。 */
export function validateGuideAnswer(
	raw: string,
	scope: FrozenQueryScope,
	turnId: string,
	view: GuideEvidenceView,
	terms: readonly TerminologyEntry[],
): GuideValidation {
	let draft: unknown;
	try {
		draft = JSON.parse(raw);
	} catch {
		return structure(
			/^\s*(?:```|~~~)/u.test(raw) ? "json_code_fence" : "json_invalid",
		);
	}
	if (!object(draft)) return structure("root_not_object");
	const root = fieldShape(
		draft,
		"$",
		[],
		["recommendations", "observations", "gaps"],
	);
	if (root) return structure(root);
	const recommendations = optionalArrayField(draft, "recommendations");
	const gaps = optionalArrayField(draft, "gaps");
	const observations = optionalArrayField(draft, "observations");
	if (!Array.isArray(recommendations))
		return structure("invalid_field:$.recommendations");
	if (!Array.isArray(gaps)) return structure("invalid_field:$.gaps");
	if (!Array.isArray(observations) || observations.length > 8)
		return structure("invalid_field:$.observations");
	const hasAnswer = recommendations.length > 0 || observations.length > 0;
	if (!hasAnswer && !gaps.length)
		return structure("status_conflict:both_empty");
	if (hasAnswer && gaps.length)
		return structure("status_conflict:both_nonempty");

	const resolve = citationResolver(scope, turnId, view);
	if (hasAnswer) {
		const notes = prepareObservations(observations, resolve);
		if ("error" in notes) return notes.error;
		const refs = [...notes.refs];
		const teams: { text: string; usable: boolean }[] = [];
		for (const [i, item] of (recommendations as unknown[]).entries()) {
			const path = `$.recommendations[${i}]`;
			if (!object(item)) return structure(`invalid_field:${path}`);
			const fields = fieldShape(item, path, ["team", "citationIds"]);
			if (fields) return structure(fields);
			const result = validateTeam(item.team, `${path}.team`, terms);
			if ("detail" in result) return structure(result.detail);
			const { team } = result;
			const selected = resolve(
				item.citationIds,
				`$.recommendations[${i}].citationIds`,
			);
			if ("error" in selected) return selected.error;
			if (!team.some((slot) => slot.characterId === scope.entityId))
				return condition("recommendation:target_missing");
			refs.push(...selected);
			teams.push(showTeam(scope, team, parentWindows(selected), terms));
		}
		teams.sort((a, b) => Number(b.usable) - Number(a.usable));
		const sections: string[] = [];
		if (notes.output.length) {
			const noteSources = parentWindows(notes.refs);
			sections.push(
				show(
					`配队思路：\n${notes.output.join("\n")}`,
					displayedConditions(noteSources),
					noteSources,
				),
			);
		}
		if (teams.length)
			sections.push(
				`配队建议（模型整理）：\n${teams.map(({ text }) => text).join("\n\n")}`,
			);
		return {
			status: "answered",
			text: sections.join("\n\n"),
			citations: cited(refs),
		};
	}
	if (gaps.length !== 1) return structure("invalid_gap_count");
	const gapPath = "$.gaps[0]";
	const gap: unknown = gaps[0];
	if (!object(gap)) return structure(`invalid_field:${gapPath}`);
	if (!Object.hasOwn(gap, "kind"))
		return structure(`missing_field:${gapPath}.kind`);
	if (gap.kind === "insufficient_evidence") {
		const fields = fieldShape(gap, gapPath, ["kind", "text"]);
		if (fields) return structure(fields);
		if (!text(gap.text)) return structure(`invalid_field:${gapPath}.text`);
		if (!view.gap)
			return condition(
				view.hasUnreadCandidates
					? "insufficient_evidence:unread_candidates"
					: "insufficient_evidence:gap_not_established",
			);
		if (
			[...view.evidence.values()].some((item) =>
				relevant(scope, turnId, item, view.versionLayer),
			)
		)
			return condition("insufficient_evidence:evidence_not_used");
		return {
			status: "insufficient_evidence",
			text: "没有取得适用且可引用的完整攻略证据。",
			...(view.supplementGap ? { supplementGap: view.supplementGap } : {}),
		};
	}
	if (gap.kind !== "conflict") return structure("unsupported_gap_kind");
	const fields = fieldShape(gap, gapPath, ["kind", "sides"]);
	if (fields) return structure(fields);
	if (!Array.isArray(gap.sides) || gap.sides.length !== 2)
		return structure(`invalid_field:${gapPath}.sides`);
	const chunks = new Set<string>();
	const refs: ResolvedCitation[] = [];
	const output: string[] = [];
	for (const [i, item] of (gap.sides as unknown[]).entries()) {
		const path = `${gapPath}.sides[${i}]`;
		if (!object(item)) return structure(`invalid_field:${path}`);
		const sideFields = fieldShape(
			item,
			path,
			["conclusion", "citationIds"],
			["conditions"],
		);
		if (sideFields) return structure(sideFields);
		if (!text(item.conclusion))
			return structure(`invalid_field:${path}.conclusion`);
		const conditions = optionalArrayField(item, "conditions");
		if (!strings(conditions))
			return structure(`invalid_field:${path}.conditions`);
		const selected = resolve(
			item.citationIds,
			`$.gaps[0].sides[${i}].citationIds`,
		);
		if ("error" in selected) return selected.error;
		const shared = selected.find(({ source }) => chunks.has(source.chunkId));
		if (shared)
			return invalidCitation(shared.path, "citation:conflict_shared_chunk");
		const sources = parentWindows(selected);
		if (!premises(conditions, sources))
			return condition("conflict:premise_not_matched_exactly");
		const { conclusion } = item;
		if (
			sources.some((record) => record.fromWeb) &&
			(!selected.some(({ citation }) =>
				citation.excerpt.includes(conclusion),
			) ||
				conditions.some(
					(condition) =>
						!sources.some((record) => record.conditions.includes(condition)) &&
						!selected.some(({ citation }) =>
							citation.excerpt.includes(condition),
						),
				))
		)
			return invalidCitation(
				`$.gaps[0].sides[${i}].citationIds[0]`,
				"citation:conflict_text_not_supported",
			);
		for (const source of sources) chunks.add(source.chunkId);
		output.push(show(conclusion, conditions, sources));
		refs.push(...selected);
	}
	return {
		status: "answered",
		text: `已回读的攻略存在分歧，不能给出唯一结论。\n\n${output.map((value, i) => `观点 ${i + 1}：${value}`).join("\n\n")}`,
		citations: cited(refs),
	};
}
