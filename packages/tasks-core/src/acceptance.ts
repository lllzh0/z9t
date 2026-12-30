import { ProjectStorageError } from "./types";

export interface Criterion {
	id: string;
	text: string;
}
export interface CriteriaSnapshot {
	version: number;
	at: number;
	items: Criterion[];
}
export type VersionRef =
	| { kind: "commit"; commit: string }
	| { kind: "working"; base: string | null; digest: string; manifest?: { path: string; digest: string }[] }
	| { kind: "unknown" };
export interface EvidenceSource {
	kind: "test" | "screenshot" | "report" | "user";
	id: string;
	revision: string;
	available: boolean;
}
export interface CriterionEvidence {
	id: string;
	criterionIds: string[];
	criteriaVersion: number;
	runId: string;
	revisionRef: VersionRef;
	verdict: "pass" | "fail";
	summary: string;
	source: EvidenceSource;
	at: number;
}
export interface EvaluationContext {
	runId: string;
	revisionRef: VersionRef;
	sources: EvidenceSource[];
}
export interface UserException {
	criterionId: string;
	reason: string;
}
export interface ConditionResult extends Criterion {
	state: "pass" | "fail" | "untested" | "stale";
	evidenceId?: string;
	canOpen: boolean;
}
export interface SignedReview {
	criteriaVersion: number;
	runId: string;
	revisionRef: VersionRef;
	conditions: ConditionResult[];
	summary: string;
	exceptions: UserException[];
}

function invalid(message: string): never {
	throw new ProjectStorageError("invalid", message);
}
export function currentCriteria(history: readonly CriteriaSnapshot[]): CriteriaSnapshot {
	const latest = history.at(-1);
	if (!latest) invalid("缺少验收条件快照，请重新加载任务。");
	return latest;
}

/** Identity is supplied by the editor; equal text does not imply equal identity. */
export function reviseCriteria(
	history: CriteriaSnapshot[],
	selection: readonly { id?: string; text: string }[],
	at: number,
): CriteriaSnapshot[] {
	const before = history.at(-1);
	const known = new Set(before?.items.map(item => item.id));
	const ids = new Set<string>();
	const items = selection.map(item => {
		const text = item.text.trim();
		if (!text || text.length > 4096) invalid("条件为空或过长");
		if (item.id !== undefined && (!known.has(item.id) || ids.has(item.id))) invalid("条件编号无效或已经重复");
		const id = item.id ?? crypto.randomUUID();
		ids.add(id);
		return { id, text };
	});
	if (
		before &&
		items.length === before.items.length &&
		items.every((item, index) => before.items[index].id === item.id && before.items[index].text === item.text)
	)
		return history;
	return [...history, { items, version: (before?.version ?? 0) + 1, at }];
}

/** A plain text editor supplies no identities. Keep matching occurrences in order,
 * and keep a unique condition's ID when it moves. Never reuse the ID of a deleted line. */
export function criteriaFromEditor(history: CriteriaSnapshot[], text: readonly string[], at: number) {
	const index = new Map<string, Criterion[]>();
	for (const item of history.at(-1)?.items ?? []) {
		const matches = index.get(item.text) ?? [];
		matches.push(item);
		index.set(item.text, matches);
	}
	return reviseCriteria(
		history,
		text.map(label => ({ id: index.get(label)?.shift()?.id, text: label })),
		at,
	);
}

export function recordEvidence(
	history: readonly CriteriaSnapshot[],
	prior: CriterionEvidence[],
	entry: CriterionEvidence,
): CriterionEvidence[] {
	const version = history.find(item => item.version === entry.criteriaVersion);
	if (
		!version ||
		!entry.runId?.trim() ||
		!entry.id?.trim() ||
		!entry.summary?.trim() ||
		!entry.source.id?.trim() ||
		!entry.source.revision?.trim() ||
		!Number.isSafeInteger(entry.at) ||
		entry.at < 0 ||
		!["pass", "fail"].includes(entry.verdict)
	)
		invalid("执行、检查范围、来源或依据不完整");
	if (
		!entry.criterionIds.length ||
		new Set(entry.criterionIds).size !== entry.criterionIds.length ||
		entry.criterionIds.some(id => !version.items.some(item => item.id === id))
	)
		invalid("依据须关联同一版中明确的条件编号");
	if (prior.some(item => item.id === entry.id)) invalid("证据编号已存在");
	return [...prior, structuredClone(entry)];
}

function sameContent(a: VersionRef, b: VersionRef): boolean {
	if (a.kind === "commit") return b.kind === "commit" && !!a.commit && b.commit === a.commit;
	return a.kind === "working" && b.kind === "working" && !!a.digest && a.base === b.base && a.digest === b.digest;
}

export function criterionResults(
	history: readonly CriteriaSnapshot[],
	proofs: readonly CriterionEvidence[],
	context: EvaluationContext,
): ConditionResult[] {
	const current = currentCriteria(history);
	return current.items.map(item => {
		const proof = proofs.findLast(entry => entry.criterionIds.includes(item.id));
		if (!proof) return { ...item, state: "untested", canOpen: false };
		const source = context.sources.find(ref => ref.kind === proof.source.kind && ref.id === proof.source.id);
		const canOpen = !!source?.available;
		const fresh =
			proof.criteriaVersion === current.version &&
			proof.runId === context.runId &&
			sameContent(proof.revisionRef, context.revisionRef) &&
			canOpen &&
			source?.revision === proof.source.revision;
		return { ...item, evidenceId: proof.id, canOpen, state: fresh ? proof.verdict : "stale" };
	});
}

export function signOff(
	history: readonly CriteriaSnapshot[],
	proofs: readonly CriterionEvidence[],
	context: EvaluationContext,
	decision: { confirmed: boolean; summary: string; exceptions: UserException[] },
): SignedReview {
	if (decision.confirmed !== true || !decision.summary.trim()) invalid("需要用户确认，且签收依据不能为空");
	const conditions = criterionResults(history, proofs, context);
	if (conditions.some(item => item.state === "fail")) invalid("有明确失败条件，请先返工或经用户确认修订范围");
	const pending = conditions.filter(item => item.state !== "pass");
	const ids = new Set(decision.exceptions.map(item => item.criterionId));
	if (
		decision.exceptions.length !== pending.length ||
		ids.size !== pending.length ||
		pending.some(item => !ids.has(item.id)) ||
		decision.exceptions.some(item => !item.reason.trim())
	)
		invalid("每一项待复验或未验证的条件都要填写例外原因");
	return structuredClone({
		criteriaVersion: currentCriteria(history).version,
		runId: context.runId,
		revisionRef: context.revisionRef,
		conditions,
		summary: decision.summary.trim(),
		exceptions: decision.exceptions,
	});
}
