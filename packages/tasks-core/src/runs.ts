import type { RunSnapshot } from "./migration";
import { type ProjectTask, ProjectStorageError, type SessionKey } from "./types";

const runStates = [
	"preparing",
	"running",
	"approval",
	"answer",
	"finished",
	"failed",
	"stopped",
	"interrupted",
	"unverified",
] as const;
type RunState = (typeof runStates)[number];
type RunRole = "implementation" | "review" | "rework";
type Receipt = {
	eventId: string;
	sequence: number;
	at: number;
};
type Preparation = {
	type: "prepare";
	session: SessionKey;
	role: RunRole;
	modelId?: string;
	criteriaVersion: number | null;
};
export type RunEvent = Receipt & (Preparation | { type: Exclude<RunState, "preparing"> | "accepted" | "rejected" });

export interface ProjectRun {
	runId: string;
	taskId: string;
	requestId: string;
	role: RunRole;
	modelId?: string;
	session: SessionKey;
	criteriaVersion: number | null;
	state: RunState;
	preparedAt: number;
	startedAt: number | null;
	endedAt: number | null;
	sequence: number;
	eventIds: string[];
	rework?: ProjectTask["rework"];
	manualEnd?: { note: string; at: number };
	manualCheck?: { observed: "accepted" | "rejected"; note: string; at: number };
}

function validId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validTime(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Stored and replayed receipts may come from another runtime version. */
export function isRunReceipt(value: unknown): value is Exclude<RunEvent, Preparation> {
	if (!value || typeof value !== "object") return false;
	const event = value as Partial<RunEvent>;
	if (!validId(event.eventId) || !validTime(event.at) || !validTime(event.sequence)) return false;
	return (
		event.type === "accepted" ||
		event.type === "rejected" ||
		(!!event.type && event.type !== "prepare" && runStates.includes(event.type))
	);
}

function validTarget(run: Partial<ProjectRun>): boolean {
	return (
		validId(run.session?.presetId) &&
		validId(run.session?.sessionId) &&
		(run.role === "implementation" || run.role === "review" || run.role === "rework") &&
		(run.criteriaVersion === null || (validTime(run.criteriaVersion) && run.criteriaVersion > 0))
	);
}

function terminal(state: RunState): boolean {
	return state === "finished" || state === "failed" || state === "stopped" || state === "interrupted";
}

function validRun(value: unknown, taskIds: Set<string>): value is ProjectRun {
	if (!value || typeof value !== "object") return false;
	const run = value as Partial<ProjectRun>;
	if (!validId(run.runId) || !validId(run.requestId) || !run.taskId || !taskIds.has(run.taskId) || !validTarget(run))
		return false;
	if (!run.state || !runStates.includes(run.state) || !validTime(run.preparedAt)) return false;
	if (
		run.manualEnd &&
		(run.state !== "interrupted" ||
			run.manualEnd.at !== run.endedAt ||
			!validId(run.manualEnd.note) ||
			run.manualEnd.note.length > 1000)
	)
		return false;
	const proof = run.manualCheck;
	if (
		proof !== undefined &&
		(!proof ||
			(proof.observed !== "accepted" && proof.observed !== "rejected") ||
			!validId(proof.note) ||
			proof.note.length > 1000 ||
			!validTime(proof.at))
	)
		return false;
	if (run.startedAt !== null && (!validTime(run.startedAt) || run.startedAt < run.preparedAt)) return false;
	if (run.endedAt !== null && (!validTime(run.endedAt) || run.endedAt < (run.startedAt ?? run.preparedAt)))
		return false;
	if (terminal(run.state) !== (run.endedAt !== null)) return false;
	if (run.state === "preparing" && run.startedAt !== null) return false;
	if (run.startedAt === null && !["preparing", "failed", "unverified"].includes(run.state)) return false;
	return (
		validTime(run.sequence) &&
		Array.isArray(run.eventIds) &&
		run.eventIds.length > 0 &&
		run.eventIds.every(validId) &&
		new Set(run.eventIds).size === run.eventIds.length
	);
}

export function parseRuns(value: unknown, tasks: readonly ProjectTask[]): ProjectRun[] {
	if (!Array.isArray(value)) throw new ProjectStorageError("corrupt", "缺少执行记录列表");
	const taskIds = new Set(tasks.map(task => task.id));
	const ids = new Set<string>();
	const requests = new Set<string>();
	const runs: ProjectRun[] = [];
	for (const run of value) {
		if (!validRun(run, taskIds) || ids.has(run.runId) || requests.has(run.requestId))
			throw new ProjectStorageError("corrupt", "执行记录无效、重复或引用了不存在的任务");
		ids.add(run.runId);
		requests.add(run.requestId);
		runs.push(run);
	}
	return runs;
}

function prepareRun(task: ProjectTask, requestId: string, event: Receipt & Preparation): ProjectRun {
	if (
		!validTarget(event) ||
		!task.sessions.some(s => s.presetId === event.session.presetId && s.sessionId === event.session.sessionId)
	)
		throw new ProjectStorageError("invalid", "执行会话未关联当前任务");
	if (task.archivedAt !== undefined || task.cancelled || task.stage === "done")
		throw new ProjectStorageError("invalid", "任务当前不可启动");
	return {
		runId: crypto.randomUUID(),
		taskId: task.id,
		requestId,
		role: event.role,
		...(event.modelId ? { modelId: event.modelId } : {}),
		session: { ...event.session },
		criteriaVersion: event.criteriaVersion,
		state: "preparing",
		preparedAt: event.at,
		startedAt: null,
		endedAt: null,
		sequence: event.sequence,
		eventIds: [event.eventId],
	};
}

function reduceReceipt(run: ProjectRun, event: Exclude<RunEvent, Preparation>): ProjectRun {
	if (event.at < (run.startedAt ?? run.preparedAt)) throw new ProjectStorageError("invalid", "执行回执时间早于请求");
	if (event.type === "rejected" && run.startedAt !== null)
		throw new ProjectStorageError("conflict", "已接收的请求不能改为拒绝发送");
	if (event.type === "accepted" && run.startedAt !== null) return run;
	if (run.startedAt === null && event.type !== "accepted" && event.type !== "unverified" && event.type !== "rejected")
		throw new ProjectStorageError("invalid", "请先核对执行端接收回执");
	const state = event.type === "accepted" ? "running" : event.type === "rejected" ? "failed" : event.type;
	if (!runStates.includes(state)) throw new ProjectStorageError("invalid", "未知执行状态");
	return {
		...run,
		state,
		startedAt: event.type === "accepted" ? event.at : run.startedAt,
		endedAt: terminal(state) ? event.at : null,
		sequence: event.sequence,
		eventIds: [...run.eventIds, event.eventId],
	};
}

/** Replay precedes the revision check so retrying an acknowledged write needs no extra write. */
export function recordRunEvent(
	project: RunSnapshot,
	taskId: string,
	requestId: string,
	event: RunEvent,
	expectedRevision: number,
): RunSnapshot {
	if (!validId(requestId) || !validId(event.eventId) || !validTime(event.sequence) || !validTime(event.at))
		throw new ProjectStorageError("invalid", "请求、事件标识或顺序无效");
	const task = project.tasks.find(item => item.id === taskId);
	if (!task) throw new ProjectStorageError("invalid", "执行目标任务不存在");
	const current = project.runs.find(run => run.requestId === requestId);
	if (current) {
		if (
			current.taskId !== taskId ||
			(event.type === "prepare" &&
				(current.session.presetId !== event.session.presetId ||
					current.session.sessionId !== event.session.sessionId ||
					current.role !== event.role ||
					current.criteriaVersion !== event.criteriaVersion))
		)
			throw new ProjectStorageError("conflict", "请求已属于另一任务或执行目标");
		if (current.eventIds.includes(event.eventId) || event.sequence <= current.sequence || terminal(current.state))
			return project;
	}
	if (project.revision !== expectedRevision) throw new ProjectStorageError("conflict", "项目已修改，请核对执行回执");
	let next: ProjectRun;
	if (event.type === "prepare") {
		if (current) return project;
		if (
			project.runs.some(
				item => item.taskId === taskId && (item.state === "preparing" || item.state === "unverified"),
			)
		)
			throw new ProjectStorageError("conflict", "上一次请求待核对，请先查看原会话。");
		next = prepareRun(task, requestId, event);
	} else {
		if (!current) throw new ProjectStorageError("invalid", "缺少准备记录，不能凭回执新建执行");
		next = reduceReceipt(current, event);
		if (next === current) return project;
	}
	const consumed = event.type === "accepted" && next.role === "rework" && current?.startedAt === null && task.rework;
	if (consumed) next = { ...next, rework: structuredClone(consumed) };
	const startsTask =
		event.type === "accepted" &&
		task.stage === "queued" &&
		!task.cancelled &&
		task.archivedAt === undefined &&
		!task.waiting &&
		next.role !== "review";
	const updatedAt = Math.max(project.updatedAt, event.at);
	return {
		...project,
		revision: project.revision + 1,
		updatedAt,
		runs: current ? project.runs.map(run => (run === current ? next : run)) : [...project.runs, next],
		tasks:
			startsTask || consumed
				? project.tasks.map(item =>
						item === task
							? {
									...task,
									...(consumed ? { rework: undefined } : {}),
									stage: startsTask ? "active" : task.stage,
									revision: task.revision + 1,
									updatedAt,
								}
							: item,
					)
				: project.tasks,
	};
}
