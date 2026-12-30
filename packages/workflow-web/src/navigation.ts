import type { ProjectTaskWire, ResourceSummary, SessionKey, SessionSummary } from "@z9t/workflow-ui-protocol";
import { runtimePending, sameSession, type WorkbenchState } from "./state";

export function tasksForSession(tasks: readonly ProjectTaskWire[], session: SessionKey | undefined): ProjectTaskWire[] {
	return tasks.filter(
		task =>
			task.archivedAt === undefined &&
			(task.sessions.some(link => sameSession(link, session)) ||
				task.fragments?.some(fragment => sameSession(fragment.session, session))),
	);
}

export function skillOptions(resources: ResourceSummary[], value: string, cursor: number): ResourceSummary[] {
	const prefix = /^[ \t]*\$([\w./:-]*)$/.exec(value.slice(0, cursor));
	if (!prefix || value.slice(cursor).startsWith(" ")) return [];
	const query = prefix[1]!.toLowerCase();
	return resources.filter(
		item => item.kind === "skill" && item.description !== undefined && item.key.toLowerCase().startsWith(query),
	);
}

export type SearchEnterAction = "next" | "prev" | "search";

/**
 * Decide what Enter in the in-session search box should do. Once a query has
 * results, repeated Enter / Shift+Enter reuse the existing next/previous hit
 * navigation instead of re-querying and resetting the current hit index.
 */
export function searchEnterAction(options: {
	query: string;
	lastQuery?: string;
	hasResults: boolean;
	shift?: boolean;
}): SearchEnterAction {
	const query = options.query.trim();
	if (!query || query !== (options.lastQuery ?? "").trim() || !options.hasResults) return "search";
	return options.shift ? "prev" : "next";
}

/** Move through loaded hits in either direction, wrapping around at the ends. */
export function searchHitIndex(index: number, total: number, delta: number): number {
	if (total <= 0) return -1;
	if (index < 0 || index >= total) return delta >= 0 ? 0 : total - 1;
	return (((index + delta) % total) + total) % total;
}

interface SessionBadge {
	kind: "approval" | "question" | "running" | "background" | "error" | "stopped" | "idle" | "unknown";
	label: string;
}

export function sessionBadge(summary: SessionSummary, state: WorkbenchState): SessionBadge {
	const { runtime } = state;
	const active = runtime && sameSession(runtime.session, summary.key);
	if (active) {
		if (state.status !== "open") return { kind: "unknown", label: "状态待确认" };
		const pending = runtimePending(state);
		if (pending.some(item => item.kind !== "question")) return { kind: "approval", label: "等待审批" };
		if (pending.length) return { kind: "question", label: "等待回答" };
		if (runtime.status !== "idle")
			return { kind: "running", label: runtime.status === "stopping" ? "正在停止" : "运行中" };
		if (runtime.jobs.some(job => job.status === "running")) return { kind: "background", label: "后台运行" };
	}
	switch (active ? runtime.outcome : summary.outcome) {
		case "error":
			return { kind: "error", label: "上次请求失败" };
		case "aborted":
			return { kind: "stopped", label: "已停止" };
		case "interrupted":
			return { kind: "stopped", label: "已中断" };
		case "pending":
		case "unknown":
			return { kind: "unknown", label: "状态待确认" };
		default:
			return { kind: "idle", label: active ? "空闲" : "历史" };
	}
}

export type MainView = "conversation" | "tasks";

export type TaskPageView = "list" | "detail" | "edit";

export interface TaskSourcePreview {
	session: SessionKey;
	sourceId?: string;
	taskId?: string;
	triggerId?: string;
}

/** Only identifiers and reading positions belong in the route; drafts stay in their own store. */
export interface TaskLocation {
	page: TaskPageView;
	taskId?: string;
	filter?: string;
	source?: TaskSourcePreview;
	scrollTop: number;
	triggerId?: string;
}

export interface WorkbenchRoute {
	main: MainView;
	projectId?: string;
	panel?: string;
	task: TaskLocation;
}

export type TaskBackFocus =
	| { kind: "task-edit"; taskId: string }
	| { kind: "opener"; triggerId?: string }
	| { kind: "task-fragment"; triggerId?: string }
	| { kind: "panel-title" };

export interface SavedNavigationView {
	panel?: string;
	taskId?: string;
	session?: SessionKey;
	scrollAnchors?: Record<string, number>;
}

export interface RestoreNavigationContext {
	projectId?: string;
	projectTasks: boolean;
	tasks?: readonly ProjectTaskWire[];
}

const SAVED_CONVERSATION_PANELS = new Set(["sidechat", "trace", "runtime"]);

export function initialTaskLocation(): TaskLocation {
	return { page: "list", scrollTop: 0 };
}

export function initialWorkbenchRoute(projectId?: string): WorkbenchRoute {
	return { main: "conversation", projectId, task: initialTaskLocation() };
}

export function switchProjectRoute(projectId: string | undefined): WorkbenchRoute {
	return initialWorkbenchRoute(projectId);
}

export function taskListRoute(
	route: WorkbenchRoute,
	options: { filter?: string; scrollTop?: number; triggerId?: string } = {},
): WorkbenchRoute {
	return {
		...route,
		main: "tasks",
		panel: undefined,
		task: {
			page: "list",
			taskId: undefined,
			filter: options.filter ?? route.task.filter,
			scrollTop: options.scrollTop ?? route.task.scrollTop,
			triggerId: options.triggerId,
		},
	};
}

export function taskDetailRoute(
	route: WorkbenchRoute,
	taskId: string,
	options: { filter?: string; scrollTop?: number; triggerId?: string; source?: TaskSourcePreview } = {},
): WorkbenchRoute {
	return {
		...route,
		main: "tasks",
		panel: undefined,
		task: {
			page: "detail",
			taskId,
			filter: options.filter ?? route.task.filter,
			source: options.source,
			scrollTop: options.scrollTop ?? 0,
			triggerId: options.triggerId,
		},
	};
}

export function taskEditRoute(route: WorkbenchRoute, taskId: string): WorkbenchRoute {
	return {
		...route,
		main: "tasks",
		panel: undefined,
		task: {
			page: "edit",
			taskId,
			filter: route.task.filter,
			scrollTop: route.task.scrollTop,
			triggerId: route.task.triggerId,
		},
	};
}

export function taskSourcePreviewRoute(
	route: WorkbenchRoute,
	options: { session: SessionKey; sourceId?: string; triggerId?: string; scrollTop?: number },
): WorkbenchRoute {
	const taskId = route.task.taskId;
	return {
		...route,
		main: "tasks",
		panel: undefined,
		task: {
			...route.task,
			page: "detail",
			scrollTop: options.scrollTop ?? route.task.scrollTop,
			source: { session: options.session, sourceId: options.sourceId, taskId, triggerId: options.triggerId },
		},
	};
}

export function returnFromTaskSourcePreview(route: WorkbenchRoute): {
	route: WorkbenchRoute;
	focus: TaskBackFocus;
} {
	const triggerId = route.task.source?.triggerId;
	return {
		route: { ...route, task: { ...route.task, source: undefined } },
		focus: triggerId !== undefined ? { kind: "task-fragment", triggerId } : { kind: "panel-title" },
	};
}

export function taskBackRoute(
	route: WorkbenchRoute,
	options: { scrollTop?: number } = {},
): { route: WorkbenchRoute; focus: TaskBackFocus } {
	if (route.main !== "tasks" || route.task.page === "list") {
		const triggerId = route.task.triggerId;
		return {
			route: { main: "conversation", projectId: route.projectId, task: initialTaskLocation() },
			focus: triggerId !== undefined ? { kind: "opener", triggerId } : { kind: "panel-title" },
		};
	}
	const taskId = route.task.taskId;
	if (route.task.page === "edit" && taskId) {
		return {
			route: {
				...route,
				task: {
					page: "detail",
					taskId,
					filter: route.task.filter,
					scrollTop: route.task.scrollTop,
					triggerId: route.task.triggerId,
				},
			},
			focus: { kind: "task-edit", taskId },
		};
	}
	const triggerId = route.task.triggerId;
	return {
		route: {
			...route,
			task: {
				page: "list",
				taskId: undefined,
				filter: route.task.filter,
				scrollTop: options.scrollTop ?? route.task.scrollTop,
			},
		},
		focus: triggerId !== undefined ? { kind: "opener", triggerId } : { kind: "panel-title" },
	};
}

export function restoreSavedNavigation(
	saved: SavedNavigationView,
	context: RestoreNavigationContext,
): { route: WorkbenchRoute; notice?: string } {
	const base = initialWorkbenchRoute(context.projectId);
	const scrollTop = saved.scrollAnchors?.tasks ?? saved.scrollAnchors?.project ?? 0;
	if (saved.panel === "project" || (saved.panel === undefined && saved.taskId !== undefined)) {
		if (!context.projectTasks) {
			return {
				route: base,
				notice: "项目任务已关闭，已回到会话；可在设置中开启“显示项目任务”。",
			};
		}
		const savedTaskId = saved.taskId;
		if (savedTaskId === undefined) return { route: taskListRoute(base, { scrollTop }) };
		const tasks = context.tasks;
		const found = tasks?.find(task => task.id === savedTaskId && task.archivedAt === undefined);
		if (tasks !== undefined && !found) {
			return {
				route: taskListRoute(base, { scrollTop }),
				notice: `任务 ${savedTaskId} 已不存在或已归档，已回到当前项目任务列表。`,
			};
		}
		return {
			route: taskDetailRoute(base, savedTaskId, {
				scrollTop,
				...(saved.session ? { source: { session: saved.session } } : {}),
			}),
		};
	}
	if (saved.panel !== undefined) {
		if (SAVED_CONVERSATION_PANELS.has(saved.panel))
			return { route: { ...base, panel: saved.panel, task: taskListRoute(base, { scrollTop }).task } };
		return { route: base, notice: "保存的视图链接已失效，已回到当前会话。" };
	}
	return { route: base };
}

export interface TaskActionAvailability {
	action: "continue" | "create";
	canRead: boolean;
	canSend: boolean;
	control: boolean;
	switchingSession: boolean;
	running: boolean;
	presetBlocked: boolean;
	taskStartPending: boolean;
	linkedSamePreset: boolean;
	writeDisabled: boolean;
}

/** Only an explicit continue/new-session action may switch; explain every blocker. */
export function taskActionBlockReason(input: TaskActionAvailability): string | undefined {
	if (!input.canRead) return "连接尚未就绪，暂时不能切换会话。";
	if (!input.control || !input.canSend) return "当前为只读窗口，接管控制后才能切换会话或新建会话。";
	if (input.switchingSession) return "正在切换会话，请稍候。";
	if (input.taskStartPending) return "正在创建或关联会话，请稍候。";
	if (input.action === "continue") {
		if (input.linkedSamePreset ? input.running : input.presetBlocked)
			return input.running
				? "当前会话仍在运行；请先停止或等待完成再继续原会话。"
				: "当前会话仍有待处理事项；请先处理后再继续原会话。";
		return undefined;
	}
	if (input.presetBlocked) return "当前会话仍在运行或待处理；请先停止或处理后再新建会话。";
	if (input.writeDisabled) return "当前项目为只读或正在保存，不能新建会话。";
	return undefined;
}
