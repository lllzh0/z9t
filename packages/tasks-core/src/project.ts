import {
	LEGACY_ACCEPTANCE_NOTE,
	MAX_FOCUSED_TASKS,
	MAX_TASK_FRAGMENTS,
	MAX_TASK_FRAGMENT_SNIPPET,
	MAX_TASK_NEXT_STEP_CHARS,
	PROJECT_SCHEMA_VERSION,
	ProjectStorageError,
	dailyProjectTasks,
	type ProjectCommand,
	type ProjectFragmentRef,
	type ProjectFragmentWire,
	type ProjectSnapshot,
	type ProjectSummary,
	type ProjectTask,
	type SessionLink,
} from "./types";

export function emptyProject(projectId: string, workspace: string): ProjectSnapshot {
	return {
		schemaVersion: PROJECT_SCHEMA_VERSION,
		projectId,
		workspace,
		revision: 0,
		tasks: [],
		updatedAt: 0,
	};
}

export function taskNeedsAttention(task: Pick<ProjectTask, "stage" | "cancelled" | "archivedAt" | "waiting">): boolean {
	if (task.stage === "done" || task.cancelled || task.archivedAt !== undefined) return false;
	return task.stage === "review" || (task.waiting !== undefined && task.waiting.kind !== "dependency");
}

/** Shared daily summary; hosts adapt protocol field names with structural tasks. */
export function summarizeProjectTasks(
	tasks: readonly (Pick<ProjectTask, "stage" | "cancelled" | "archivedAt" | "waiting"> & { focus: boolean })[],
): ProjectSummary {
	// Archived and cancelled work stays readable but is not part of the daily
	// progress, focus or waiting counts.
	const active = dailyProjectTasks(tasks);
	const done = active.filter(task => task.stage === "done").length;
	const waiting = active.filter(taskNeedsAttention);
	const kinds = [
		...new Set(
			waiting.flatMap(task => (task.waiting && task.waiting.kind !== "dependency" ? [task.waiting.kind] : [])),
		),
	];
	return {
		total: active.length,
		done,
		focused: active.filter(task => task.focus && task.stage !== "done").length,
		waiting: waiting.length,
		waitingKinds: kinds,
	};
}

export function projectSummary(snapshot: Pick<ProjectSnapshot, "tasks">): ProjectSummary {
	return summarizeProjectTasks(snapshot.tasks);
}

/**
 * Preserve the readable criteria and evidence summary of an older task before
 * its stage or criteria change. It is inferred once and clearly marked legacy;
 * a task that already has versioned sign-offs is never touched.
 */
function ensureLegacyAcceptance(task: ProjectTask): void {
	if (task.acceptances?.length) return;
	const userEvidence = task.evidence.some(
		item => item && typeof item === "object" && item.kind === "user" && typeof item.summary === "string",
	);
	// Older versions have no versioned sign-offs at all: a done task or a
	// review task with readable evidence and criteria may have been accepted.
	// A new task without evidence or acceptance history stays untouched.
	const hasLegacyHistory =
		task.stage === "done" || userEvidence || (task.acceptance.length > 0 && task.evidence.length > 0);
	if (!hasLegacyHistory) return;
	const last = [...task.evidence]
		.reverse()
		.find(
			item => item && typeof item === "object" && typeof item.summary === "string" && item.summary.trim().length > 0,
		);
	const atKnown = last !== undefined && typeof last.at === "number" && Number.isFinite(last.at);
	task.acceptances = [
		{
			version: 1,
			at: atKnown ? last.at : task.updatedAt,
			...(atKnown ? {} : { atUnknown: true }),
			criteria: [...task.acceptance],
			evidence: last?.summary.trim() || LEGACY_ACCEPTANCE_NOTE,
			legacy: true,
		},
	];
}

function sameAcceptance(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((item, index) => item === right[index]);
}

function requireEditable(task: ProjectTask): void {
	if (task.archivedAt !== undefined) throw new ProjectStorageError("invalid", "任务已归档，请先恢复再修改");
	if (task.cancelled) throw new ProjectStorageError("invalid", "任务已取消，请先重新打开再修改");
}

function sameSession(left: { presetId: string; sessionId: string }, right: { presetId: string; sessionId: string }) {
	return left.presetId === right.presetId && left.sessionId === right.sessionId;
}

function sameFragment(left: ProjectFragmentRef, right: ProjectFragmentRef): boolean {
	return left.sourceId === right.sourceId && sameSession(left.session, right.session);
}

export function isProjectFragment(value: unknown): value is ProjectFragmentWire {
	if (!value || typeof value !== "object") return false;
	const fragment = value as Partial<ProjectFragmentWire>;
	return (
		typeof fragment.sourceId === "string" &&
		fragment.sourceId.length > 0 &&
		fragment.sourceId.length <= 200 &&
		typeof fragment.session?.presetId === "string" &&
		!!fragment.session.presetId &&
		typeof fragment.session?.sessionId === "string" &&
		!!fragment.session.sessionId &&
		(fragment.role === "user" || fragment.role === "assistant") &&
		typeof fragment.at === "number" &&
		Number.isFinite(fragment.at) &&
		typeof fragment.snippet === "string" &&
		fragment.snippet.length > 0 &&
		fragment.snippet.length <= MAX_TASK_FRAGMENT_SNIPPET
	);
}

function requireText(value: string | undefined, label: string): string {
	const trimmed = value?.trim();
	if (!trimmed) throw new ProjectStorageError("invalid", `${label}不能为空`);
	return trimmed;
}

export function parseTaskNextStep(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length > MAX_TASK_NEXT_STEP_CHARS)
		throw new ProjectStorageError("invalid", `下一步必须是最多 ${MAX_TASK_NEXT_STEP_CHARS} 字符的文本`);
	return value.trim() || undefined;
}

function findTask(snapshot: ProjectSnapshot, taskId: string): ProjectTask {
	const task = snapshot.tasks.find(candidate => candidate.id === taskId);
	if (!task) throw new ProjectStorageError("invalid", "项目任务不存在");
	return task;
}

function touch(task: ProjectTask, now: number): void {
	task.updatedAt = now;
	task.revision++;
}

function nextTaskId(): string {
	return `task-${crypto.randomUUID()}`;
}

/**
 * Applies one user command to a project snapshot. The reducer never derives a
 * task id from array position, never completes a task from agent output alone
 * and never lets the fourth focus entry in: each of those would make the
 * project record disagree with what the user actually accepted.
 */
export function applyProjectCommand(
	snapshot: ProjectSnapshot,
	command: ProjectCommand,
	now = Date.now(),
): ProjectSnapshot {
	const next = structuredClone(snapshot);
	switch (command.type) {
		case "create": {
			const nextStep = parseTaskNextStep(command.nextStep);
			const providedId = command.id === undefined ? undefined : requireText(command.id, "任务 ID");
			if (providedId && next.tasks.some(task => task.id === providedId))
				throw new ProjectStorageError("invalid", "任务 ID 已存在");
			const task: ProjectTask = {
				number: snapshot.tasks.reduce((max, item) => Math.max(max, item.number ?? 0), 0) + 1,
				id: providedId ?? nextTaskId(),
				title: requireText(command.title, "任务标题"),
				...(command.description?.trim() ? { description: command.description.trim() } : {}),
				...(nextStep === undefined ? {} : { nextStep }),
				stage: "queued",
				focus: false,
				acceptance: (command.acceptance ?? []).map(item => item.trim()).filter(Boolean),
				evidence: [],
				sessions: [],
				createdAt: now,
				updatedAt: now,
				revision: 1,
			};
			next.tasks.push(task);
			break;
		}
		case "update": {
			const task = findTask(next, command.taskId);
			requireEditable(task);
			if (command.title !== undefined) task.title = requireText(command.title, "任务标题");
			if (command.description !== undefined) task.description = command.description.trim() || undefined;
			if (command.nextStep !== undefined) {
				const nextStep = parseTaskNextStep(command.nextStep);
				if (nextStep === undefined) delete task.nextStep;
				else task.nextStep = nextStep;
			}
			if (command.acceptance !== undefined) {
				const acceptance = command.acceptance.map(item => item.trim()).filter(Boolean);
				// A completed task was signed off against the old criteria. Cosmetic
				// fields may change, but new criteria require an explicit reopen so
				// the old sign-off is never silently inherited.
				if (task.stage === "done" && !sameAcceptance(task.acceptance, acceptance))
					throw new ProjectStorageError("invalid", "已完成任务需先重新打开，才能修改验收条件");
				if (!sameAcceptance(task.acceptance, acceptance)) ensureLegacyAcceptance(task);
				task.acceptance = acceptance;
			}
			touch(task, now);
			break;
		}
		case "stage": {
			const task = findTask(next, command.taskId);
			if (task.stage === "done") throw new ProjectStorageError("invalid", "已完成任务需先重新打开");
			requireEditable(task);
			task.stage = command.stage;
			touch(task, now);
			break;
		}
		case "focus": {
			const task = findTask(next, command.taskId);
			if (command.focus) {
				if (task.stage === "done") throw new ProjectStorageError("invalid", "已完成的任务无需关注");
				if (task.cancelled) throw new ProjectStorageError("invalid", "已取消的任务无需关注");
				if (task.archivedAt !== undefined) throw new ProjectStorageError("invalid", "已归档的任务无需关注");
				const focused = next.tasks.filter(
					candidate =>
						candidate.focus &&
						!candidate.cancelled &&
						candidate.archivedAt === undefined &&
						candidate.id !== task.id,
				).length;
				if (focused >= MAX_FOCUSED_TASKS) throw new ProjectStorageError("invalid", "最多只能关注三项任务");
			}
			task.focus = command.focus;
			touch(task, now);
			break;
		}
		case "waiting": {
			const task = findTask(next, command.taskId);
			requireEditable(task);
			if (command.waiting)
				task.waiting = {
					kind: command.waiting.kind,
					reason: requireText(command.waiting.reason, "等待原因"),
				};
			else task.waiting = undefined;
			touch(task, now);
			break;
		}
		case "startSession": {
			const task = findTask(next, command.taskId);
			requireEditable(task);
			if (task.waiting || task.sessions.length || (task.stage !== "queued" && task.stage !== "active"))
				throw new ProjectStorageError("invalid", "任务已关联会话、正在等待或不处于可开始阶段");
			requireText(command.session.presetId, "预设 ID");
			requireText(command.session.sessionId, "会话 ID");
			task.sessions.push({
				presetId: command.session.presetId,
				sessionId: command.session.sessionId,
				linkedAt: now,
			});
			// The user still has to review and send the prepared draft. Only an
			// accepted first message moves the task to active.
			touch(task, now);
			break;
		}
		case "linkSession": {
			const task = findTask(next, command.taskId);
			requireText(command.session.presetId, "预设 ID");
			requireText(command.session.sessionId, "会话 ID");
			if (!task.sessions.some(link => sameSession(link, command.session))) {
				const link: SessionLink = { ...command.session, linkedAt: now };
				task.sessions.push(link);
			}
			touch(task, now);
			break;
		}
		case "unlinkSession": {
			const task = findTask(next, command.taskId);
			task.sessions = task.sessions.filter(link => !sameSession(link, command.session));
			touch(task, now);
			break;
		}
		case "attachFragment": {
			const task = findTask(next, command.taskId);
			const fragment = command.fragment;
			if (!isProjectFragment(fragment)) throw new ProjectStorageError("invalid", "任务片段无效");
			const fragments = (task.fragments ??= []);
			if (fragments.some(item => sameFragment(item, fragment))) return snapshot;
			if (fragments.length >= MAX_TASK_FRAGMENTS)
				throw new ProjectStorageError("invalid", `每个任务最多保存 ${MAX_TASK_FRAGMENTS} 条片段`);
			fragments.push(fragment);
			fragments.sort((left, right) => left.at - right.at);
			touch(task, now);
			break;
		}
		case "detachFragment": {
			const task = findTask(next, command.taskId);
			const remaining = task.fragments?.filter(item => !sameFragment(item, command.fragment));
			if (remaining?.length === task.fragments?.length) return snapshot;
			task.fragments = remaining;
			touch(task, now);
			break;
		}
		case "accept": {
			const task = findTask(next, command.taskId);
			const summary = requireText(command.evidence.summary, "验收依据");
			if (command.evidence.kind !== "user") throw new ProjectStorageError("invalid", "只有用户验收才能完成任务");
			if (task.stage === "done") throw new ProjectStorageError("invalid", "任务已经完成");
			requireEditable(task);
			// Snapshot this version's criteria before marking it done: a later edit
			// and re-acceptance must keep both sign-offs separate. Older tasks get
			// their inferred record first, and versions never reuse a number.
			ensureLegacyAcceptance(task);
			const acceptances = (task.acceptances ??= []);
			const nextVersion = acceptances.reduce((max, item) => Math.max(max, item.version), 0) + 1;
			acceptances.push({
				version: nextVersion,
				at: now,
				criteria: [...task.acceptance],
				evidence: summary,
			});
			task.stage = "done";
			task.focus = false;
			task.evidence.push({ kind: "user", summary, at: now });
			task.waiting = undefined;
			touch(task, now);
			break;
		}
		case "cancel": {
			const task = findTask(next, command.taskId);
			requireEditable(task);
			const reason = requireText(command.reason, "取消原因");
			if (task.stage === "done") throw new ProjectStorageError("invalid", "已完成任务请先重新打开再取消");
			if (task.cancelled) throw new ProjectStorageError("invalid", "任务已经取消");
			task.cancelled = { reason, at: now };
			task.focus = false;
			task.waiting = undefined;
			touch(task, now);
			break;
		}
		case "archive": {
			const task = findTask(next, command.taskId);
			if (task.archivedAt !== undefined) throw new ProjectStorageError("invalid", "任务已经归档");
			// Archiving is a list-visibility choice, never a stop: stage, evidence,
			// sessions and fragments all stay exactly as they were.
			task.archivedAt = now;
			task.focus = false;
			touch(task, now);
			break;
		}
		case "restore": {
			const task = findTask(next, command.taskId);
			if (task.archivedAt === undefined) throw new ProjectStorageError("invalid", "任务不在归档中");
			delete task.archivedAt;
			touch(task, now);
			break;
		}
		case "reopen": {
			const task = findTask(next, command.taskId);
			if (task.archivedAt !== undefined) throw new ProjectStorageError("invalid", "任务已归档，请先恢复再重新打开");
			if (task.stage !== "done" && !task.cancelled)
				throw new ProjectStorageError("invalid", "任务未完成或取消，无需重新打开");
			ensureLegacyAcceptance(task);
			if (task.stage === "done") {
				// Keep every earlier acceptance record; the task returns to review
				// so changing criteria requires a fresh sign-off.
				task.stage = "review";
			} else if (task.cancelled) {
				const cancelled = task.cancelled;
				delete task.cancelled;
				(task.cancellationHistory ??= []).push({
					reason: cancelled.reason,
					at: cancelled.at,
					reopenedAt: now,
				});
				task.stage = task.stage === "active" ? "queued" : task.stage;
			}
			task.waiting = undefined;
			task.focus = false;
			touch(task, now);
			break;
		}
	}
	next.revision = snapshot.revision + 1;
	next.updatedAt = now;
	return next;
}
