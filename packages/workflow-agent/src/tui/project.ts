import { implementationSession, taskNeedsAttention, criterionResults, type VersionRef } from "@z9t/tasks-core";
import { LEGACY_ACCEPTANCE_NOTE, type ProjectMemorySnapshot, type ProjectMemoryMode } from "@z9t/workflow-ui-protocol";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs } from "@oh-my-pi/pi-tui";
import { isProjectTasksEnabled } from "../gui/workbench-settings";
import { projectSummary, ProjectStore, type TaskBoard } from "../project/store";
import { ProjectExecution } from "../project/execution";
import {
	dailyProjectTasks,
	type ProjectEvidence,

	type ProjectStage,
	type ProjectTask,
	type ProjectWaitingKind,
} from "../project/types";
import type { Task as WorkflowTask, TaskStatus } from "../workflow/workflow";
import type { RunState } from "../runtime/state";

/** All displayed project data is user-controlled text from the workbench file. */
function singleLine(value: unknown): string {
	const text = typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
	return replaceTabs(sanitizeText(text))
		.replace(/[\r\n]+/g, " ")
		.trim();
}

export function projectPlainText(value: unknown): string {
	return singleLine(value);
}

function when(at: unknown): string {
	const date = new Date(typeof at === "number" ? at : Number.NaN);
	if (Number.isNaN(date.getTime())) return "时间未知";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function projectTaskLabel(task: Pick<ProjectTask, "number" | "id" | "title">): string {
	return task.number ? `T${task.number}` : singleLine(task.id.slice(-8) || task.id);
}

export function projectTaskHeading(task: ProjectTask): string {
	return `${projectTaskLabel(task)} · ${singleLine(task.title)}`;
}

const stageLabels: Record<ProjectStage, string> = {
	queued: "排队",
	active: "进行中",
	review: "待评审",
	done: "已完成",
};

export function projectStageLabel(stage: ProjectStage): string {
	return stageLabels[stage];
}

const waitingLabels: Record<ProjectWaitingKind, string> = {
	user: "待你决定",
	approval: "待审批",
	answer: "待回答",
	dependency: "等待外部依赖",
};

const evidenceLabels: Record<ProjectEvidence["kind"], string> = {
	agent: "Agent",
	check: "检查",
	user: "用户验收",
};

function waitingLabel(kind: ProjectWaitingKind): string {
	return (waitingLabels as Record<string, string>)[kind] ?? "等待";
}

function evidenceLabel(kind: ProjectEvidence["kind"]): string {
	return (evidenceLabels as Record<string, string>)[kind] ?? "依据";
}

const memoryModeLabels: Record<ProjectMemoryMode, [string, string]> = {
	manual: ["仅手动", "只有你手动保存的内容才会进入项目记忆。"],
	review: ["先审后存", "Agent 的建议进入待审列表，由你决定是否保存。"],
	auto: ["自动保存", "Agent 的新建议直接保存，你可以查看、修改或移除。"],
};

function statusSuffix(task: ProjectTask): string[] {
	return [
		task.cancelled ? "已取消" : undefined,
		task.archivedAt !== undefined ? "已归档" : undefined,
	].filter((value): value is string => !!value);
}

export function orderProjectTasks(tasks: readonly ProjectTask[]): ProjectTask[] {
	const rank: Record<ProjectStage, number> = { active: 0, review: 1, queued: 2, done: 3 };
	return [...tasks].sort((left, right) => {
		if ((left.stage === "done") !== (right.stage === "done")) return left.stage === "done" ? 1 : -1;
		if (left.focus !== right.focus) return left.focus ? -1 : 1;
		if (rank[left.stage] !== rank[right.stage]) return rank[left.stage] - rank[right.stage];
		return right.updatedAt - left.updatedAt;
	});
}

/** Number, `T#`, task id, linked session id or title substring; number wins. */
export function findProjectTasks(tasks: readonly ProjectTask[], query: string): ProjectTask[] {
	const raw = query.trim().replace(/^#/, "");
	if (!raw) return [];
	const number = /^[Tt]?(\d+)$/.exec(raw);
	if (number) return tasks.filter(task => task.number === Number(number[1]));
	const lower = raw.toLowerCase();
	return tasks.filter(task => {
		if (task.id === raw || singleLine(task.title).toLowerCase().includes(lower)) return true;
		return task.sessions.some(link => {
			if (!link || typeof link !== "object") return false;
			const session = singleLine(link.sessionId);
			const preset = singleLine(link.presetId);
			return (
				session === raw ||
				`${preset}/${session}` === raw ||
				(raw.length >= 4 && session.startsWith(raw))
			);
		});
	});
}

function evidenceSummary(evidence: ProjectEvidence): string {
	return `${evidenceLabel(evidence.kind)} · ${when(evidence.at)} · ${singleLine(evidence.summary)}`;
}

function linkLabel(link: ProjectTask["sessions"][number], short = false): string {
	const session = singleLine(link.sessionId);
	return `${singleLine(link.presetId)}/${short ? session.slice(0, 12) : session}`;
}

function sessionSummary(task: ProjectTask): string | undefined {
	const links = task.sessions.filter(link => link && typeof link === "object");
	if (!links.length) return undefined;
	const shown = links.slice(0, 3).map(link => linkLabel(link, true));
	if (links.length > shown.length) shown.push(`…共 ${links.length} 个`);
	return `会话：${shown.join("、")}`;
}

function taskLines(task: ProjectTask): string[] {
	const head = [
		projectTaskHeading(task),
		projectStageLabel(task.stage),
		...statusSuffix(task),
		...(task.focus && task.stage !== "done" ? ["关注"] : []),
	].join(" · ");
	const details: string[] = [];
	if (task.stage !== "done" && task.nextStep) details.push(`下一步：${singleLine(task.nextStep)}`);
	if (task.waiting && task.stage !== "done")
		details.push(`等待：${waitingLabel(task.waiting.kind)} · ${singleLine(task.waiting.reason)}`);
	const sessions = sessionSummary(task);
	if (sessions) details.push(sessions);
	if (task.acceptance.length) details.push(`验收条件 ${task.acceptance.length} 条`);
	const latest = task.evidence.at(-1);
	if (latest && typeof latest === "object")
		details.push(`最近依据（${evidenceLabel(latest.kind)}）：${singleLine(latest.summary)}`);
	return details.length ? [head, `  ${details.join(" · ")}`] : [head];
}

export interface ProjectLoad {
	file: string;
	exists: boolean;
	snapshot?: TaskBoard;
	error?: string;
	preservedPath?: string;
	/** Project-task integration is switched off; no project file was read. */
	disabled?: boolean;
}

export interface ActiveProjectTask {
	label: string;
	title: string;
	stage: string;
}

interface ActiveTaskCache {
	key: string;
	task?: ActiveProjectTask;
}

const activeTaskCache = new WeakMap<object, ActiveTaskCache>();
const activeTaskGenerations = new WeakMap<object, number>();

type ProjectContextState = Pick<RunState, "home" | "cwd"> &
	Partial<Pick<RunState, "sessionId" | "preset" | "config">>;

/** In-memory identity of the project/preset/session owning a cached task. */
export function projectTaskContextKey(state: ProjectContextState): string {
	return JSON.stringify([
		state.home,
		state.cwd,
		state.preset?.id ?? "legacy",
		state.sessionId ?? "",
	]);
}

function projectContext(state: ProjectContextState): { presetId: string; sessionId: string } {
	return { presetId: state.preset?.id ?? "legacy", sessionId: state.sessionId ?? "" };
}

/** A task attached to this exact session; never guesses from a title or another session. */
export function selectActiveProjectTask(
	tasks: readonly ProjectTask[],
	current: { presetId: string; sessionId: string },
): ActiveProjectTask | undefined {
	if (!current.sessionId) return undefined;
	const rank: Record<ProjectStage, number> = { active: 0, review: 1, queued: 2, done: 3 };
	const matches = tasks
		.filter(
			task =>
				!task.cancelled &&
				task.archivedAt === undefined &&
				task.stage !== "done" &&
				task.sessions.some(
					link =>
						link &&
						typeof link === "object" &&
						singleLine(link.presetId) === current.presetId &&
						singleLine(link.sessionId) === current.sessionId,
				),
		)
		.sort((left, right) => rank[left.stage] - rank[right.stage] || right.updatedAt - left.updatedAt);
	const task = matches[0];
	if (!task) return undefined;
	return { label: projectTaskLabel(task), title: singleLine(task.title), stage: projectStageLabel(task.stage) };
}

/** Store a fresh project read for the current context; errors/empty boards clear the slot. */
export function rememberActiveProjectTask(
	state: ProjectContextState,
	project: ProjectLoad,
): ActiveProjectTask | undefined {
	const key = projectTaskContextKey(state);
	activeTaskGenerations.set(state, (activeTaskGenerations.get(state) ?? 0) + 1);
	const task =
		!project.disabled && !project.error && project.snapshot
			? selectActiveProjectTask(project.snapshot.tasks, projectContext(state))
			: undefined;
	activeTaskCache.set(state, { key, task });
	return task;
}

/** Invalidate the cache without I/O; used before session switches and conflicts. */
export function clearActiveProjectTask(state: object): void {
	activeTaskCache.delete(state);
	activeTaskGenerations.set(state, (activeTaskGenerations.get(state) ?? 0) + 1);
}

/** Painting reads only this cache. A changed project/preset/session drops the old task. */
export function cachedActiveProjectTask(state: ProjectContextState): ActiveProjectTask | undefined {
	if (state.config?.workbench?.projectTasks === false) {
		activeTaskCache.delete(state);
		return undefined;
	}
	const entry = activeTaskCache.get(state);
	if (!entry) return undefined;
	if (entry.key !== projectTaskContextKey(state)) {
		activeTaskCache.delete(state);
		return undefined;
	}
	return entry.task;
}

/** Explicit settings check; a stored false wins without touching the disk. */
export async function projectTasksEnabled(state: Pick<RunState, "home"> & { config?: RunState["config"] }): Promise<boolean> {
	if (state.config?.workbench?.projectTasks === false) return false;
	return isProjectTasksEnabled(state.home);
}

/**
 * Refresh the cached task on explicit lifecycle events (startup, session switch,
 * project command). Never called from render.
 */
export async function refreshActiveProjectTask(
	state: Pick<RunState, "home" | "cwd"> & Partial<Pick<RunState, "sessionId" | "preset" | "config">>,
): Promise<ActiveProjectTask | undefined> {
	const key = projectTaskContextKey(state);
	const generation = (activeTaskGenerations.get(state) ?? 0) + 1;
	activeTaskGenerations.set(state, generation);
	if (!(await projectTasksEnabled(state))) {
		activeTaskCache.delete(state);
		return undefined;
	}
	let project: ProjectLoad;
	try {
		project = await loadProject(state);
	} catch {
		activeTaskCache.delete(state);
		return undefined;
	}
	if ((activeTaskGenerations.get(state) ?? 0) !== generation || projectTaskContextKey(state) !== key) return undefined;
	return rememberActiveProjectTask(state, project);
}

/** Reads only the product project file (under the product home), never workspace files. */
export async function loadProject(state: Pick<RunState, "home" | "cwd">): Promise<ProjectLoad> {
	let store: ProjectStore;
	try {
		store = await ProjectStore.open(state.home, state.cwd);
	} catch (error) {
		return {
			file: "",
			exists: false,
			error: `无法定位项目文件：${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const file = store.file;
	let exists = false;
	try {
		exists = await store.exists();
	} catch {
		// A failed existence check falls through to read(), which reports the cause.
	}
	if (!exists) return { file, exists: false };
	try {
		let snapshot=await store.readBoard();
		if(snapshot.schemaVersion===2 && snapshot.runs.some(run=>run.endedAt===null)){
			const executor=await ProjectExecution.open(state.home,state.cwd);
			await executor.recoverSavedReceipts();
			snapshot=await store.readBoard();
		}
		return { file, exists: true, snapshot };
	} catch (error) {
		return {
			file,
			exists: true,
			error: error instanceof Error ? error.message : String(error),
			preservedPath: (error as { preservedPath?: string }).preservedPath,
		};
	}
}

function projectEmptyLines(project: ProjectLoad): string[] {
	if (project.disabled) {
		return [
			"项目任务集成已关闭；终端不会读取项目文件。",
			"请在浏览器工作台「设置」中开启“项目任务”，或把 config.json 的 workbench.projectTasks 设为 true 后重试；终端不会修改配置。",
		];
	}
	if (project.error) {
		return [
			`项目文件无法读取：${singleLine(project.error)}`,
			...(project.preservedPath ? [`原件已保留：${singleLine(project.preservedPath)}`] : []),
			"请在工作台「项目」面板重新读取，或修复/恢复项目文件后重试；终端不会改动项目文件。",
			...(project.file ? [`项目文件：${singleLine(project.file)}`] : []),
		];
	}
	if (!project.exists) {
		return [
			"还没有项目文件（project.json）。项目任务只能在浏览器工作台创建；终端不会创建、启动或派发项目任务。",
			...(project.file ? [`项目文件位置：${singleLine(project.file)}`] : []),
		];
	}
	return [
		"项目文件已存在，但还没有项目任务。",
		...(project.file ? [`项目文件：${singleLine(project.file)}`] : []),
	];
}

const groupOrder: { label: string; match: (task: ProjectTask) => boolean }[] = [
	{ label: "待我处理", match: task => task.stage !== "done" && taskNeedsAttention(task) },
	{
		label: "关注中",
		match: task => task.stage !== "done" && task.focus && !taskNeedsAttention(task),
	},
	{
		label: "进行中",
		match: task => task.stage === "active" && !task.focus && !taskNeedsAttention(task),
	},
	{ label: "排队", match: task => task.stage === "queued" && !task.focus && !taskNeedsAttention(task) },
	{ label: "已完成", match: task => task.stage === "done" },
];

/** `/project` list: the workbench project board, never the agent's current task_list. */
export function formatProjectOverview(project: ProjectLoad): string {
	// On a short terminal the introduction can push the recovery status below the fold.
	const lines = project.error || project.disabled ? [] : ["项目任务（浏览器工作台「项目」面板；不是本轮的 task_list 步骤）", ""];
	const snapshot = project.snapshot;
	if (!snapshot || !snapshot.tasks.length) {
		lines.push(...projectEmptyLines(project));
		lines.push("", "查看本轮步骤：/todo · 项目记忆能力：/project memory");
		return lines.join("\n");
	}
	const daily = dailyProjectTasks(snapshot.tasks);
	const summary = projectSummary(snapshot);
	lines.push(`进度：已完成 ${summary.done}/${summary.total} · 关注 ${summary.focused} · 等你处理 ${summary.waiting}`);
	lines.push(`项目文件：${singleLine(project.file)}`);
	lines.push(`项目修订：${snapshot.revision} · 本机记录 · 审批和阶段修改在浏览器工作台`);
	if (!daily.length)
		lines.push("日常列表不包含已取消或已归档任务；可用 /project <T#> 或 /project find <词> 查看历史记录。");
	lines.push("");
	const ordered = orderProjectTasks(daily);
	for (const group of groupOrder) {
		const tasks = ordered.filter(group.match);
		if (!tasks.length) continue;
		lines.push(`${group.label} · ${tasks.length}`);
		for (const task of tasks) lines.push(...taskLines(task).map(line => `  ${line}`));
		lines.push("");
	}
	lines.push(
		"使用：/project <T#或标题> 查看详情 · /project find <词> 查找 · /project resume <T#> 恢复关联会话",
		"/todo 查看本轮步骤；两个列表来源不同，恢复会话不会自动发送任务提示。",
	);
	return lines.join("\n").trimEnd();
}

/**
 * What the workbench actually offers for a task that cannot be started:
 * done/cancelled tasks reopen from the browser, and waiting/review tasks hide
 * "开始任务".
 */
export function projectStartBlockedHint(task: ProjectTask): string | undefined {
	if (task.archivedAt !== undefined)
		return "任务已归档：仅从日常列表隐藏，不会停止仍在运行的工作；请在浏览器工作台「项目」面板恢复归档后再继续；终端不会创建会话或派发任务。";
	if (task.stage === "done")
		return "任务已完成验收；可在浏览器工作台重新打开已完成/已取消任务，再继续或验收；终端不会重开或派发。";
	if (task.cancelled)
		return `任务已取消（${singleLine(task.cancelled.reason)}）；可在浏览器工作台重新打开已完成/已取消任务，再继续；终端不会重开或派发。`;
	if (task.sessions.some(link => link && typeof link === "object")) return undefined;
	const blocked = [
		task.waiting ? `正在等待（${waitingLabel(task.waiting.kind)} · ${singleLine(task.waiting.reason)}）` : undefined,
		task.stage === "review" ? "处于待评审" : undefined,
	].filter((value): value is string => !!value);
	if (!blocked.length) return undefined;
	return `任务${blocked.join("，")}；工作台不会显示“开始任务”。请先在浏览器工作台「项目」面板${task.waiting ? "结束等待" : ""}${task.waiting && task.stage === "review" ? "并" : ""}${task.stage === "review" ? "退回修改" : ""}，再开始任务；终端不会创建会话或派发任务。`;
}

function sessionDetail(task: ProjectTask, current: { presetId: string; sessionId: string }): string[] {
	const links = task.sessions.filter(link => link && typeof link === "object");
	if (!links.length) return ["关联会话：未关联会话。"];
	return [
		`关联会话（${links.length}）：`,
		...links.map(link => {
			const labels = [
				`预设 ${singleLine(link.presetId)}`,
				`会话 ${singleLine(link.sessionId)}`,
				link.presetId === current.presetId && link.sessionId === current.sessionId ? "当前会话" : undefined,
			].filter((value): value is string => !!value);
			return `  - ${labels.join(" · ")}`;
		}),
	];
}

function continueLines(
	task: ProjectTask,
	current: { presetId: string; sessionId: string },
	handoffEnabled: boolean,
): string[] {
	const blocked = projectStartBlockedHint(task);
	if (blocked) return [`继续：${blocked}`];
	const linked = implementationSession(task);
	if (!linked)
		return [
			"继续：该任务还没有关联会话。请在浏览器工作台「项目」面板点击“开始任务”；终端不会创建会话或派发任务。",
		];
	const sessionId = singleLine(linked.sessionId);
	const linkedPreset = singleLine(linked.presetId);
	if (!sessionId || !linkedPreset)
		return ["继续：任务的关联会话记录不完整；请在浏览器工作台「项目」面板核对后继续。"];
	const lines = [`继续：关联会话 ${sessionId}（预设 ${linkedPreset}）。`];
	if (linked.presetId === current.presetId) {
		if (linked.sessionId === current.sessionId)
			lines.push("  该会话就是当前会话：直接输入新的要求即可；恢复操作不会自动发送任务提示。");
		else
			lines.push(
				`  终端输入 /resume ${sessionId}，或输入 /project resume ${projectTaskLabel(task)}；恢复不会自动发送任务提示。`,
			);
	} else if (handoffEnabled) {
		lines.push(`  当前终端启用了预设交接：/resume ${sessionId} 会沿既有交接路径切换到预设 ${linkedPreset}。`);
		lines.push(`  也可输入 /project resume ${projectTaskLabel(task)}；不会自动发送任务提示。`);
	} else {
		lines.push(
			`  该会话属于另一预设；当前终端未启用预设交接，不能直接在此恢复。请在浏览器工作台「项目」面板点击“继续任务”，或退出后用 --preset ${linkedPreset} 启动并输入 /resume ${sessionId}。`,
		);
	}
	if (task.waiting)
		lines.push(
			`  注意：任务正在等待（${waitingLabel(task.waiting.kind)} · ${singleLine(task.waiting.reason)}）；恢复会话不会解除等待，也不代表任务已经开始执行。`,
		);
	return lines;
}

/** One project task with its acceptance, evidence and an explicit continue path. */
export function formatProjectTaskDetail(
	task: ProjectTask,
	options: { presetId: string; sessionId: string; handoffEnabled: boolean;board?:TaskBoard;revisionRef?:VersionRef },
): string {
	const lines = [projectTaskHeading(task), `阶段：${projectStageLabel(task.stage)}${task.focus ? " · 关注" : ""}`];
	if (statusSuffix(task).length) lines.push(`状态：${statusSuffix(task).join(" · ")}`);
	if (task.archivedAt !== undefined)
		lines.push("归档：仅从日常列表隐藏，不会停止仍在运行的工作；恢复归档不会自动派单。");
	if (task.cancelled)
		lines.push(`当前取消：${singleLine(task.cancelled.reason)} · ${when(task.cancelled.at)}`);
	if (task.stage !== "done" && task.nextStep) lines.push(`下一步：${singleLine(task.nextStep)}`);
	if (task.stage !== "done" && task.waiting)
		lines.push(`等待：${waitingLabel(task.waiting.kind)} · ${singleLine(task.waiting.reason)}`);
	if (task.description) lines.push(`描述：${singleLine(task.description)}`);
	lines.push("");
	lines.push(task.acceptance.length ? `验收条件（${task.acceptance.length}）：` : "验收条件：未填写。");
	if(task.criteriaHistory?.length) {
		const board=options.board;
		const run=board?.schemaVersion===2?board.runs.findLast(item=>item.taskId===task.id && item.role!=="review" && item.startedAt!==null):undefined;
		const checks=task.checks??[];
		const statuses={pass:"通过",fail:"失败",stale:"待复验",untested:"未验证"};
		const conditions=criterionResults(task.criteriaHistory,checks,{runId:run?.runId??"",revisionRef:options.revisionRef??{kind:"unknown"},sources:checks.map(item=>item.source)});
		lines.push("条件版本 "+task.criteriaHistory.at(-1)!.version+" · 执行 "+(run?.runId??"无"));
		for(const [index,item] of conditions.entries())lines.push("  "+(index+1)+". "+singleLine(item.text)+" · "+statuses[item.state]);
		for(const check of checks)lines.push("  历史依据 · 条件 v"+check.criteriaVersion+" · "+check.runId+" · "+singleLine(check.summary));
		lines.push("用 /project verify T"+task.number+" 核对单项，GUI 可签收或退回修改。");
	} else for (const [index, item] of task.acceptance.entries()) lines.push(`  ${index + 1}. ${singleLine(item)}`);
	if (task.acceptances?.length) {
		lines.push("");
		lines.push(`验收记录（${task.acceptances.length}）：`);
		for (const record of task.acceptances) {
			const label =
				record.legacy || record.atUnknown ? LEGACY_ACCEPTANCE_NOTE : `${when(record.at)} · 已验收`;
			const criteria = record.criteria.length ? record.criteria.map(singleLine).join("；") : "（无）";
			lines.push(
				`  - 第 ${record.version} 次 · ${label} · 条件：${criteria} · 依据：${singleLine(record.evidence)}`,
			);
		}
	}
	lines.push("");
	lines.push(task.evidence.length ? `验收与依据（${task.evidence.length}）：` : "验收与依据：还没有记录。");
	for (const evidence of task.evidence)
		if (evidence && typeof evidence === "object") lines.push(`  - ${evidenceSummary(evidence)}`);
	if (task.cancellationHistory?.length) {
		lines.push("");
		lines.push(`取消与重开记录（${task.cancellationHistory.length}）：`);
		for (const entry of task.cancellationHistory)
			lines.push(
				`  - 取消：${singleLine(entry.reason)} · ${when(entry.at)} · 重开：${
					entry.reopenedAt === undefined ? "时间未知" : when(entry.reopenedAt)
				}`,
			);
	}
	lines.push("");
	lines.push(...sessionDetail(task, options));
	lines.push("");
	lines.push(...continueLines(task, options, options.handoffEnabled));
	lines.push("");
	lines.push("终端只显示项目记录；阶段、等待和验收修改请使用浏览器工作台。");
	return lines.join("\n");
}

export function formatProjectMatches(tasks: readonly ProjectTask[], query: string): string {
	const matches = orderProjectTasks(findProjectTasks(tasks, query));
	if (!matches.length)
		return [
			`没有找到匹配“${singleLine(query)}”的项目任务。`,
			"按 T#、编号、会话 ID 或标题片段查找；/project 查看全部项目任务。",
		].join("\n");
	const lines = [`匹配“${singleLine(query)}”的项目任务 ${matches.length} 个：`];
	for (const task of matches)
		lines.push(
			`  ${projectTaskHeading(task)} · ${[projectStageLabel(task.stage), ...statusSuffix(task)].join(" · ")}`,
		);
	if (matches.length === 1) lines.push("", `使用 /project ${projectTaskLabel(matches[0]!)} 查看详情。`);
	else lines.push("", "输入 /project <T#或标题> 查看详情；多个匹配时请使用编号。");
	return lines.join("\n");
}

const workflowStatusLabels: Record<TaskStatus, string> = {
	pending: "待处理",
	in_progress: "进行中",
	completed: "已完成",
	blocked: "受阻",
};

/** `/todo` workflow half. The agent's task_list is not the workbench project board. */
export function formatWorkflowSteps(tasks: readonly WorkflowTask[]): string {
	const lines = ["本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）"];
	if (!tasks.length) {
		lines.push("  还没有拆分步骤（task_list 为空）。");
		return lines.join("\n");
	}
	for (const [index, task] of tasks.entries()) {
		if (!task || typeof task !== "object") {
			lines.push(`  步骤 ${index + 1} · [未知状态] （记录无效）`);
			continue;
		}
		const evidence =
			typeof task.evidence === "string" && task.evidence.trim() ? ` · 证据：${singleLine(task.evidence)}` : "";
		const status = (workflowStatusLabels as Record<string, string>)[task.status] ?? "未知状态";
		lines.push(`  步骤 ${index + 1} · [${status}] ${singleLine(task.title)}${evidence}`);
	}
	return lines.join("\n");
}

function formatProjectForTodo(project: ProjectLoad): string {
	const lines = ["项目任务（浏览器工作台「项目」面板；不是本轮步骤）"];
	if (!project.snapshot || !project.snapshot.tasks.length) {
		lines.push(...projectEmptyLines(project).map(line => `  ${line}`));
		return lines.join("\n");
	}
	const daily = dailyProjectTasks(project.snapshot.tasks);
	const summary = projectSummary(project.snapshot);
	lines.push(
		`  已完成 ${summary.done}/${summary.total} · 等你处理 ${summary.waiting} · 文件：${singleLine(project.file)}`,
	);
	for (const task of orderProjectTasks(daily).slice(0, 8))
		lines.push(...taskLines(task).map(line => `  ${line}`));
	if (daily.length > 8) lines.push(`  ……还有 ${daily.length - 8} 个；/project 查看全部。`);
	if (!daily.length && project.snapshot.tasks.length)
		lines.push("  日常列表不包含已取消或已归档任务；/project <T#> 可查历史记录。");
	return lines.join("\n");
}

/** `/todo`: only the agent's current-round steps; project tasks live behind `/project`. */
export function formatWorkflowTodo(tasks: readonly WorkflowTask[]): string {
	return [
		formatWorkflowSteps(tasks),
		"",
		"提示：/project 查看项目任务详情 · /project memory 查看项目记忆能力 · /todo all 合并查看项目任务。",
	].join("\n");
}

/** `/todo all`: the legacy merged view, still available on explicit request. */
export function formatTodo(input: { workflow: readonly WorkflowTask[]; project: ProjectLoad }): string {
	return [
		"两个列表来源不同：本轮步骤由 Agent 在当前工作中拆分；项目任务来自浏览器工作台保存的项目文件。",
		"",
		formatWorkflowSteps(input.workflow),
		"",
		formatProjectForTodo(input.project),
		"",
		"提示：/project 查看项目任务详情 · /project memory 查看项目记忆能力 · 恢复关联会话不会自动发送任务提示。",
	].join("\n");
}

/** Count valid current-round steps for the one-line terminal task summary. */
export function workflowStepsProgress(tasks: readonly WorkflowTask[]): { done: number; total: number } {
	let done = 0;
	let total = 0;
	for (const task of tasks) {
		if (!task || typeof task !== "object") continue;
		total++;
		if (task.status === "completed") done++;
	}
	return { done, total };
}

export interface MemoryLoad {
	toolActive: boolean;
	light: boolean;
	file: string;
	fileExists: boolean;
	scope: "git" | "directory";
	snapshot?: ProjectMemorySnapshot;
	error?: string;
}

/** Reads the product memory file only to report its mode and counts; never writes. */
export async function loadProjectMemory(
	state: Pick<RunState, "projectMemory" | "light">,
	activeToolNames: readonly string[],
	memoryTool: string,
): Promise<MemoryLoad> {
	const file = state.projectMemory.file;
	const fileExists = await Bun.file(file).exists().catch(() => false);
	const base = {
		toolActive: activeToolNames.includes(memoryTool),
		light: state.light,
		file,
		fileExists,
		scope: state.projectMemory.scope,
	};
	try {
		return { ...base, snapshot: await state.projectMemory.read() };
	} catch (error) {
		return { ...base, error: error instanceof Error ? error.message : String(error) };
	}
}

export function formatProjectMemory(
	memory: MemoryLoad,
	context: { presetId: string; memoryTool: string },
): string {
	const lines = [
		`项目记忆 · 当前预设 ${context.presetId}`,
		"",
		`模型工具 ${context.memoryTool}：${memory.toolActive ? "已启用" : "未启用"}`,
	];
	if (memory.toolActive)
		lines.push("  当前工作台已向模型提供 project_memory；模型可以搜索已保存记忆，并按写入模式提出建议。");
	else if (memory.light) lines.push("  轻量模式不加载工作流工具，终端模型不能搜索或建议项目记忆。");
	else
		lines.push(
			"  终端不注册 project_memory 工具；这里的模型不能搜索或建议项目记忆。项目记忆的查看、审批和管理在浏览器工作台。",
		);
	lines.push("");
	if (memory.error) {
		lines.push(`写入模式：无法读取（${singleLine(memory.error)}）。`);
		lines.push("请到浏览器工作台「记忆」面板重新读取或修复记忆文件；终端不会创建或覆盖它。");
	} else if (memory.snapshot) {
		const [label, description] =
			(memoryModeLabels as Record<string, [string, string] | undefined>)[memory.snapshot.mode] ??
			memoryModeLabels.review;
		lines.push(
			`写入模式：${label}${memory.fileExists ? "" : "（默认；记忆文件尚未创建）"} · ${description}`,
		);
		lines.push(`已保存 ${memory.snapshot.entries.length} 条 · 待审 ${memory.snapshot.pending.length} 条`);
	}
	lines.push("");
	lines.push(`记忆文件：${singleLine(memory.file)}`);
	lines.push(
		memory.scope === "git"
			? "范围：当前 Git 仓库；同一仓库的关联 worktree 共享这份项目记忆。"
			: "范围：当前工作目录；其他目录不会共享这份项目记忆。",
	);
	lines.push(
		memory.toolActive
			? "管理入口：浏览器工作台「记忆」面板（查看、审批、编辑、移除、切换写入模式）。"
			: "管理入口：浏览器工作台「记忆」面板（查看、审批、编辑、移除、切换写入模式）；终端只显示状态。",
	);
	lines.push("只读说明：此处只读取记忆状态，不修改文件；终端不会自动加载项目记忆，也不会扩大模型读取范围。");
	return lines.join("\n");
}
