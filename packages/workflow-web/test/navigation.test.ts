import { expect, test } from "bun:test";
import type { ProjectSnapshotWire, ProjectTaskWire, ResourceSummary, SessionKey } from "@z9t/workflow-ui-protocol";
import {
	type MainView,
	initialWorkbenchRoute,
	restoreSavedNavigation,
	returnFromTaskSourcePreview,
	skillOptions,
	sessionBadge,
	switchProjectRoute,
	taskActionBlockReason,
	taskBackRoute,
	taskDetailRoute,
	taskEditRoute,
	taskListRoute,
	taskSourcePreviewRoute,
	tasksForSession,
} from "../src/navigation";
import { initialState } from "../src/state";

const key = { presetId: "legacy", sessionId: "a" };
const summary = { key, title: "会话", updatedAt: 0, active: true } as const;
const scope = { ...key, kind: "runtime", projectId: "project", generation: 2 } as const;

test("only dollar prefixes open the skill menu and long descriptions keep their text", () => {
	const description = "完整描述 ".repeat(130);
	const skills: ResourceSummary[] = [
		{ kind: "skill", key: "brainstorming", label: "brainstorming", enabled: true, temporary: false, description },
	];
	expect(skillOptions(skills, "/bra", 4)).toEqual([]);
	expect(skillOptions(skills, "$bra", 4).map(item => item.description)).toEqual([description]);
	expect(skillOptions(skills, "$brainstorming 提问", 17)).toEqual([]);
});

test("stale approvals and tool errors do not mask a running or stopped main request", () => {
	const state = {
		...initialState(),
		status: "open" as const,
		runtime: {
			scope,
			session: key,
			plan: false,
			permissions: "manual" as const,
			jobs: [],
			status: "running" as const,
		},
		pending: [
			{
				requestId: "old",
				scope: { ...scope, generation: 1 },
				kind: "approval" as const,
				title: "旧审批",
				createdAt: 0,
			},
		],
	};
	expect(sessionBadge(summary, state).kind).toBe("running");
	expect(sessionBadge(summary, { ...state, pending: [{ ...state.pending[0]!, scope }] }).kind).toBe("approval");
	expect(
		sessionBadge(summary, { ...state, runtime: { ...state.runtime, status: "idle", outcome: "aborted" } }).kind,
	).toBe("stopped");
	expect(sessionBadge(summary, { ...state, status: "closed" }).kind).toBe("unknown");
});

test("the task context follows the viewed preset and session, even when their IDs overlap", () => {
	const first = {
		id: "first",
		number: 1,
		title: "任务一",
		sessions: [key],
		stage: "active" as const,
		focused: true,
		revision: 1,
		acceptance: [],
		evidence: [],
		updatedAt: 1,
	};
	const second = { ...first, id: "second", number: 2, sessions: [{ ...key, presetId: "chat" }] };
	expect(tasksForSession([first, second], second.sessions[0]).map(item => item.id)).toEqual(["second"]);
});

const sessionA: SessionKey = { presetId: "legacy", sessionId: "a" };
const task18: ProjectTaskWire = {
	id: "task-18",
	number: 18,
	title: "整理导航",
	stage: "review",
	focused: true,
	description: "保留来源",
	nextStep: "补充测试",
	acceptance: ["返回原任务"],
	evidence: [],
	sessions: [{ ...sessionA, title: "会话 A" }],
	fragments: [
		{
			session: { presetId: "legacy", sessionId: "removed-source" },
			sourceId: "src-18",
			role: "assistant",
			snippet: "保留的来源摘要",
			at: 1,
		},
	],
	waiting: { kind: "user", reason: "确认" },
	updatedAt: 1,
	revision: 1,
};
const project: ProjectSnapshotWire = {
	v: 1,
	projectId: "project-a",
	workspace: "/fixture",
	revision: 1,
	updatedAt: 1,
	tasks: [task18],
};

function names(value: MainView) {
	return value;
}

test("saved panel project maps to the tasks view and keeps valid task ids, anchors and source sessions", () => {
	const restored = restoreSavedNavigation(
		{
			panel: "project",
			taskId: "task-18",
			session: { presetId: "legacy", sessionId: "removed-source" },
			scrollAnchors: { tasks: 240, project: 120 },
		},
		{ projectId: "project-a", projectTasks: true, tasks: project.tasks },
	);
	expect(names(restored.route.main)).toBe("tasks");
	expect(restored.route.task.page).toBe("detail");
	expect(restored.route.task.taskId).toBe("task-18");
	expect(restored.route.task.scrollTop).toBe(240);
	expect(restored.route.task.source).toEqual({
		session: { presetId: "legacy", sessionId: "removed-source" },
	});
	expect(restored.notice).toBeUndefined();
});

test("a saved project link with a missing task falls back to the current project list with a reason", () => {
	const restored = restoreSavedNavigation(
		{ panel: "project", taskId: "missing" },
		{ projectId: "project-a", projectTasks: true, tasks: project.tasks },
	);
	expect(restored.route.main).toBe("tasks");
	expect(restored.route.task.page).toBe("list");
	expect(restored.route.task.taskId).toBeUndefined();
	expect(restored.notice).toContain("missing");
	expect(restored.notice).toContain("当前项目任务列表");

	const otherProject = restoreSavedNavigation(
		{ panel: "project", taskId: "task-18" },
		{ projectId: "project-b", projectTasks: true, tasks: [] },
	);
	expect(otherProject.route.task.page).toBe("list");
	expect(otherProject.notice).toContain("当前项目任务列表");
});

test("disabling project tasks closes a saved task route without opening an empty task view", () => {
	const restored = restoreSavedNavigation(
		{ panel: "project", taskId: "task-18" },
		{ projectId: "project-a", projectTasks: false, tasks: project.tasks },
	);
	expect(restored.route.main).toBe("conversation");
	expect(restored.route.panel).toBeUndefined();
	expect(restored.route.task.page).toBe("list");
	expect(restored.notice).toContain("显示项目任务");
});

test("task layers return edit to detail, detail to list, and source preview to the same task and opener", () => {
	let route = taskDetailRoute(initialWorkbenchRoute("project-a"), "task-18", {
		scrollTop: 80,
		triggerId: "task-view-task-18",
	});
	const sourcePreview = taskSourcePreviewRoute(route, {
		session: task18.fragments![0]!.session,
		sourceId: "src-18",
		triggerId: "fragment-button",
		scrollTop: 90,
	});
	const fromPreview = returnFromTaskSourcePreview(sourcePreview);
	expect(fromPreview.route.task.page).toBe("detail");
	expect(fromPreview.route.task.taskId).toBe("task-18");
	expect(fromPreview.route.task.scrollTop).toBe(90);
	expect(fromPreview.focus).toEqual({ kind: "task-fragment", triggerId: "fragment-button" });

	route = taskEditRoute(fromPreview.route, "task-18");
	expect(route.main).toBe("tasks");
	expect(route.task.page).toBe("edit");
	const fromEdit = taskBackRoute(route);
	expect(fromEdit.route.task.page).toBe("detail");
	expect(fromEdit.route.task.taskId).toBe("task-18");
	expect(fromEdit.focus).toEqual({ kind: "task-edit", taskId: "task-18" });

	const fromDetail = taskBackRoute(fromEdit.route, { scrollTop: 35 });
	expect(fromDetail.route.task.page).toBe("list");
	expect(fromDetail.route.task.taskId).toBeUndefined();
	expect(fromDetail.route.task.scrollTop).toBe(35);
	expect(fromDetail.focus).toEqual({ kind: "opener", triggerId: "task-view-task-18" });
});

test("switching projects clears the previous project's task, filter, source and scroll route", () => {
	let route = taskSourcePreviewRoute(
		taskDetailRoute(initialWorkbenchRoute("project-a"), "task-18", { scrollTop: 80, triggerId: "chip" }),
		{ session: sessionA, sourceId: "src-18", triggerId: "fragment-button" },
	);
	route = taskListRoute(route, { filter: "waiting", scrollTop: 12, triggerId: "chip" });
	const switched = switchProjectRoute("project-b");
	expect(switched.main).toBe("conversation");
	expect(switched.projectId).toBe("project-b");
	expect(switched.task.page).toBe("list");
	expect(switched.task.taskId).toBeUndefined();
	expect(switched.task.filter).toBeUndefined();
	expect(switched.task.source).toBeUndefined();
	expect(switched.task.scrollTop).toBe(0);
	expect(switched.task.triggerId).toBeUndefined();
});

test("running or read-only sessions explain why continue or new-session actions are blocked", () => {
	const base = {
		canRead: true,
		canSend: true,
		control: true,
		switchingSession: false,
		running: true,
		presetBlocked: false,
		taskStartPending: false,
		linkedSamePreset: true,
		writeDisabled: false,
	} as const;
	expect(taskActionBlockReason({ ...base, action: "continue", running: false })).toBeUndefined();
	expect(taskActionBlockReason({ ...base, action: "continue" })).toContain("运行");
	expect(taskActionBlockReason({ ...base, action: "create", linkedSamePreset: false, presetBlocked: true })).toContain(
		"新建会话",
	);
	expect(taskActionBlockReason({ ...base, action: "continue", control: false, canSend: false })).toContain("只读");
	expect(taskActionBlockReason({ ...base, action: "create", running: false, writeDisabled: true })).toContain("只读");
});
