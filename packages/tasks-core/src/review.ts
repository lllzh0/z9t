import { currentCriteria, type VersionRef } from "./acceptance";
import { ProjectStorageError, type ProjectTask, type SessionKey } from "./types";
import type { ProjectRun } from "./runs";

export interface LiveTarget {
	kind: "approval" | "answer";
	requestId: string;
	session: SessionKey;
	runId?: string;
	live: boolean;
}
export interface InboxTarget {
	kind: "approval" | "answer" | "verify" | "review" | "failed" | "user";
	id: string;
	session?: SessionKey;
	runId?: string;
}
export interface InboxRow {
	taskId: string;
	targets: InboxTarget[];
}
export type InboxRun = Pick<
	ProjectRun,
	"runId" | "requestId" | "taskId" | "session" | "state" | "preparedAt" | "endedAt" | "startedAt"
>;
export type InboxTask = Pick<ProjectTask, "id" | "waiting" | "stage" | "archivedAt" | "cancelled">;
export interface TaskInbox<T extends InboxTask = InboxTask> {
	items: InboxRow[];
	dependencies: T[];
	host: LiveTarget[];
}

function sameSession(a: SessionKey, b: SessionKey): boolean {
	return a.presetId === b.presetId && a.sessionId === b.sessionId;
}

/** Review links are historical targets. Only the original author can receive a rework draft. */
export function implementationSession<T extends SessionKey>(task: {
	sessions: readonly T[];
	reviews?: readonly { reviewId: string; reviewer: SessionKey; targetSession: SessionKey }[];
	rework?: { reviewId: string };
}): T | undefined {
	const target = task.rework && task.reviews?.find(review => review.reviewId === task.rework?.reviewId)?.targetSession;
	return task.sessions.findLast(
		link =>
			link &&
			typeof link === "object" &&
			(target ? sameSession(link, target) : !task.reviews?.some(review => sameSession(link, review.reviewer))),
	);
}

export function buildTaskInbox<T extends InboxTask>(
	tasks: readonly T[],
	runs: readonly InboxRun[],
	open: readonly LiveTarget[],
): TaskInbox<T> {
	const bySession = new Map(runs.map(item => [item.runId, item]));
	const visible = new Map(
		tasks.filter(t => t.archivedAt === undefined && !t.cancelled && t.stage !== "done").map(t => [t.id, t]),
	);
	const byTask = new Map<string, InboxRow>();
	const dependencies: T[] = [];
	const host: LiveTarget[] = [];
	function add(taskId: string, target: InboxTarget) {
		const row = byTask.get(taskId) ?? { taskId, targets: [] };
		if (!row.targets.some(item => item.id === target.id && item.kind === target.kind)) row.targets.push(target);
		byTask.set(taskId, row);
	}
	for (const request of open) {
		if (!request.live) continue;
		const active = runs.filter(
			run => run.startedAt !== null && run.endedAt === null && sameSession(run.session, request.session),
		);
		const run = request.runId ? bySession.get(request.runId) : active.length === 1 ? active[0] : undefined;
		if (!run || run.endedAt !== null || !visible.has(run.taskId) || !sameSession(run.session, request.session)) {
			host.push(request);
			continue;
		}
		add(run.taskId, { kind: request.kind, id: request.requestId, runId: run.runId, session: run.session });
	}
	for (const run of runs) {
		if (!visible.has(run.taskId)) continue;
		const task = visible.get(run.taskId)!;
		if (run.state === "unverified")
			add(run.taskId, { kind: "verify", session: run.session, id: run.requestId, runId: run.runId });
		if (
			["failed", "interrupted", "stopped"].includes(run.state) &&
			!runs.some(
				candidate =>
					candidate.taskId === run.taskId &&
					candidate.preparedAt > (run.endedAt ?? run.preparedAt) &&
					candidate.startedAt !== null,
			)
		)
			add(task.id, { kind: "failed", session: run.session, id: run.requestId, runId: run.runId });
	}
	for (const task of visible.values()) {
		if (task.waiting?.kind === "user") add(task.id, { kind: "user", id: task.id });
		if (task.stage === "review") add(task.id, { kind: "review", id: task.id });
		if (task.waiting?.kind === "dependency" && !byTask.has(task.id)) dependencies.push(task);
	}
	return { items: [...byTask.values()], dependencies, host };
}

export interface ReviewFinding {
	id: string;
	kind: "existing" | "new" | "unknown";
	criterionIds: string[];
	scope: string;
	reproduction: string;
	expected: string;
	actual: string;
	evidence: string;
	suggestion: string;
}
export interface ReadOnlyReviewer {
	newSession: boolean;
	readOnlyEnforced: boolean;
	session: SessionKey;
	modelId: string;
	sourceModelId?: string;
}
export interface ReviewScope {
	reviewId: string;
	taskId: string;
	inspectedRunId: string;
	criteriaVersion: number;
	targetSession: SessionKey;
	reviewer: SessionKey;
	criteriaIds: string[];
	checked: VersionRef;
	modelId: string;
	sameModel: boolean | null;
}
export interface ClosedReview extends ReviewScope {
	findings: ReviewFinding[];
	verdict: "pass" | "changes" | "unknown";
	completedAt: number;
}

function invalid(message: string): never {
	throw new ProjectStorageError("invalid", message);
}

export function openReview(
	task: ProjectTask,
	run: ProjectRun,
	actor: ReadOnlyReviewer,
	baseline: VersionRef,
): ReviewScope {
	if (task.id !== run.taskId || run.role === "review" || run.startedAt === null || run.endedAt === null)
		invalid("请先核对原实现执行的最终状态");
	if (!actor.newSession || !actor.readOnlyEnforced || sameSession(actor.session, run.session) || !actor.modelId.trim())
		invalid("复审必须使用新的执行端只读会话");
	const current = currentCriteria(task.criteriaHistory ?? []);
	if (current.version !== run.criteriaVersion) invalid("被检查执行使用的条件版本已变化");
	return {
		taskId: task.id,
		reviewId: crypto.randomUUID(),
		inspectedRunId: run.runId,
		criteriaVersion: current.version,
		criteriaIds: current.items.map(item => item.id),
		checked: structuredClone(baseline),
		targetSession: { ...run.session },
		reviewer: { ...actor.session },
		modelId: actor.modelId,
		sameModel: actor.sourceModelId ? actor.modelId === actor.sourceModelId : null,
	};
}

export function closeReview(
	scope: ReviewScope,
	items: readonly ReviewFinding[],
	verdict: ClosedReview["verdict"],
	at: number,
): ClosedReview {
	if (!Number.isSafeInteger(at) || at < 0 || !["pass", "changes", "unknown"].includes(verdict))
		invalid("复审结论或时间无效");
	if (verdict === "pass" && (items.length || scope.checked.kind === "unknown"))
		invalid("仍有问题或版本无法确认，请逐项记录");
	if (verdict === "changes" && !items.some(item => item.kind !== "unknown")) invalid("退回时请选择有依据的问题");
	const seen = new Set<string>();
	for (const row of items) {
		if (
			seen.has(row.id) ||
			!["existing", "new", "unknown"].includes(row.kind) ||
			![row.id, row.scope, row.expected, row.actual, row.evidence, row.reproduction, row.suggestion].every(
				value => typeof value === "string" && value.trim(),
			)
		)
			invalid("发现项缺少范围、复现、预期、实际、依据或建议，或编号重复");
		seen.add(row.id);
		if (
			(row.kind === "existing" && !row.criterionIds.length) ||
			row.criterionIds.some(id => !scope.criteriaIds.includes(id))
		)
			invalid("发现项没有绑定原条件");
	}
	return structuredClone({ ...scope, findings: [...items], verdict, completedAt: at });
}

export type ReworkSelection = {
	findings: string[];
	discoveries: { findingId: string; action: "include" | "separate" | "pending" }[];
};
export function prepareRework(review: ClosedReview, selection: ReworkSelection, version: VersionRef) {
	const chosen = new Set(selection.findings);
	const actions = new Map(selection.discoveries.map(item => [item.findingId, item.action]));
	if (chosen.size !== selection.findings.length || actions.size !== selection.discoveries.length)
		invalid("请移除重复问题");
	for (const id of chosen)
		if (!review.findings.some(item => item.id === id && item.kind === "existing")) invalid("新增问题需单独决定归属");
	for (const id of actions.keys())
		if (!review.findings.some(item => item.id === id && item.kind === "new")) invalid("未知的新问题");
	const same =
		version.kind === "commit"
			? review.checked.kind === "commit" && version.commit === review.checked.commit
			: version.kind === "working" &&
				review.checked.kind === "working" &&
				!!version.digest &&
				version.digest === review.checked.digest &&
				version.base === review.checked.base;
	return structuredClone({
		reviewId: review.reviewId,
		runId: review.inspectedRunId,
		criteriaVersion: review.criteriaVersion,
		stale: !same,
		selected: review.findings.filter(item => chosen.has(item.id) || actions.get(item.id) === "include"),
		separate: review.findings.filter(item => actions.get(item.id) === "separate"),
		pending: review.findings.filter(
			item =>
				item.kind === "unknown" ||
				(item.kind === "new" && (!actions.has(item.id) || actions.get(item.id) === "pending")),
		),
	});
}
