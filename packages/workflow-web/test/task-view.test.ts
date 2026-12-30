import { expect, test } from "bun:test";
import type { ProjectSnapshotWire, ProjectTaskWire, SessionKey } from "@z9t/workflow-ui-protocol";
import {
	type TaskDraftAvailability,
	type TaskForm,
	type TaskViewInput,
	groupProjectTasks,
	renderTaskCard,
	renderTaskForm,
	renderTaskPanel,
	renderTaskPanelHeading,
	taskEditTriggerId,
	taskLabel,
	taskStatusLabel,
	taskStatusTooltip,
} from "../src/task-view";

const currentSession: SessionKey = { presetId: "legacy", sessionId: "session-a" };
const missingSession: SessionKey = { presetId: "legacy", sessionId: "removed-session" };
const sourceSession: SessionKey = { presetId: "legacy", sessionId: "removed-source" };
const task: ProjectTaskWire = {
	id: "task-18",
	number: 18,
	title: "整理导航",
	stage: "review",
	focused: true,
	description: "保留来源摘要",
	nextStep: "补充返回测试",
	acceptance: ["返回原任务", "草稿保留"],
	evidence: [{ kind: "agent", summary: "已跑定向测试", at: 2 }],
	sessions: [{ ...missingSession, title: "已保留的会话标题" }],
	fragments: [
		{
			session: sourceSession,
			sourceId: "src-18",
			role: "assistant",
			snippet: "保留的来源摘要",
			at: 1,
		},
	],
	waiting: { kind: "user", reason: "等你确认" },
	updatedAt: 1,
	revision: 1,
};
const project: ProjectSnapshotWire = {
	v: 1,
	projectId: "project-a",
	workspace: "/fixture",
	revision: 1,
	updatedAt: 1,
	tasks: [
		task,
		{ ...task, id: "task-19", number: 19, title: "新建任务", stage: "queued", focused: false, waiting: undefined, sessions: [] },
		{ ...task, id: "task-20", number: 20, title: "等待外部", stage: "active", focused: false, waiting: { kind: "dependency", reason: "维护" } },
		{ ...task, id: "task-21", number: 21, title: "已完成", stage: "done", focused: false, waiting: undefined },
		{ ...task, id: "task-22", number: 22, title: "待发送", stage: "queued", focused: false, waiting: undefined, sessions: [currentSession] },
	],
};

const noDrafts: ReadonlyMap<string, TaskDraftAvailability> = new Map();

function input(overrides: Partial<TaskViewInput> = {}): TaskViewInput {
	return {
		projectId: project.projectId,
		project,
		selectedTaskId: "task-18",
		showArchived: false,
		expandedGroups: new Set(),
		sessions: [],
		presets: [{ id: "legacy", label: "默认预设", light: false }],
		currentSession,
		canRead: true,
		canSend: true,
		control: true,
		switchingSession: false,
		running: false,
		presetBlocked: false,
		taskStartPending: false,
		projectSaving: false,
		projectReaderActive: false,
		fragmentBusy: false,
		draftConflict: false,
		draftSwitchDisabled: false,
		taskDrafts: noDrafts,
		unlinkedTaskSessions: new Set(),
		unclearTaskStarts: new Set(),
		...overrides,
	};
}

test("task grouping keeps decisions once, splits unsent and collapsible groups, and filters by group", () => {
	const groups = groupProjectTasks(project.tasks);
	expect(groups.map(group => [group.id, group.tasks.map(item => item.id)])).toEqual([
		["waiting", ["task-18"]],
		["active", ["task-20"]],
		["unsent", ["task-22"]],
		["queued", ["task-19"]],
		["done", ["task-21"]],
	]);
	expect(groups.find(group => group.id === "queued")?.collapsible).toBe(true);
	expect(groupProjectTasks(project.tasks, "done").map(group => group.id)).toEqual(["done"]);
	expect(taskLabel(task)).toBe("T18 · 整理导航");
	expect(taskStatusLabel(task)).toBe("待验收");
	expect(taskStatusTooltip(task)).toContain("等你确认");
});

test("review without an explicit blocker still takes priority over focus", () => {
	const groups = groupProjectTasks([{ ...task, waiting: undefined, focused: true }]);
	expect(groups.map(group => group.id)).toEqual(["waiting"]);
	expect(groups[0]?.tasks.map(item => item.id)).toEqual([task.id]);
});

test("task detail keeps retained summaries for missing sessions and exposes source fragments", () => {
	const inputState = input();
	const html = renderTaskPanel(inputState);
	expect(html).toContain('data-project-task="task-18"');
	expect(html).toContain("已保留的会话标题");
	expect(html).toContain("保留的来源摘要");
	expect(html).toContain("已跑定向测试");
	expect(html).toContain('data-open-fragment="task-18"');
	expect(html).toContain("继续原会话");
	expect(html).toContain("当前会话不变");
	expect(renderTaskCard(task, true, inputState)).toContain("返回原任务");
});

test("running sessions explain why the primary continue action cannot switch away", () => {
	const html = renderTaskPanel(input({ running: true }));
	expect(html).toContain("当前会话仍在运行");
	const primary = html.match(/<button[^>]*data-task-primary="task-18"[^>]*>/)?.[0] ?? "";
	expect(primary).toContain("disabled");
	expect(primary).toContain("运行");
	expect(primary).toContain("data-session-action=\"continue\"");
});

test("the edit form template is typed and keeps read-only acceptance for done tasks", () => {
	const form: TaskForm = {
		type: "update",
		taskId: "task-21",
		title: "已完成",
		description: "",
		nextStep: "",
		acceptance: "旧条件",
	};
	const html = renderTaskForm(input({ form, formProjectId: project.projectId }));
	expect(html).toContain('id="task-form"');
	expect(html).toContain('name="acceptance"');
	expect(html).toContain("readonly");
	expect(html).toContain("编辑任务");
	const heading = renderTaskPanelHeading(input({ selectedTaskId: undefined }));
	expect(heading.title).toBe("任务");
	expect(heading.primary).toContain("新任务");
	expect(heading.back).toBeUndefined();
});

test("the panel shows the route notice when a saved task link falls back to the list", () => {
	const html = renderTaskPanel(
		input({ selectedTaskId: undefined, routeNotice: "任务 missing 已不存在，已回到当前项目任务列表。" }),
	);
	expect(html).toContain("任务 missing 已不存在");
	expect(html).toContain("task-18");
	expect(taskEditTriggerId("task-18")).toBe("task-edit-task-18");
});
