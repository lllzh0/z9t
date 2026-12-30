import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ProjectSnapshot, ProjectTask } from "../src/project/types";
import type { Task as WorkflowTask } from "../src/workflow/workflow";
import { ProjectMemoryStore } from "../src/project/memory";
import { applyProjectCommand, projectSummary, ProjectStore } from "../src/project/store";
import { projectProgress } from "../../workflow-web/src/state";
import {
	findProjectTasks,
	formatProjectMemory,
	formatProjectOverview,
	formatProjectTaskDetail,
	formatTodo,
	formatWorkflowSteps,
	formatWorkflowTodo,
	loadProject,
} from "../src/tui/project";
import { productCommandCatalog } from "../src/tui/commands";
import type { RunState } from "../src/runtime/state";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

const baseTask: ProjectTask = {
	number: 1,
	id: "task-project-1",
	title: "登录页修复",
	nextStep: "补测试",
	stage: "active",
	focus: false,
	acceptance: ["登录成功", "错误提示明确"],
	evidence: [],
	sessions: [],
	createdAt: 1,
	updatedAt: 1,
	revision: 1,
};

test("project and workflow tasks with the same title stay in separate labelled sections", () => {
	const project = {
		file: "/tmp/home/projects/id/project.json",
		exists: true,
		snapshot: {
			schemaVersion: 1 as const,
			projectId: "id",
			workspace: "/tmp/work",
			revision: 1,
			updatedAt: 1,
			tasks: [
				{
					...baseTask,
					waiting: { kind: "user" as const, reason: "请确认文案" },
					sessions: [{ presetId: "legacy", sessionId: "linked-session-1234567890", linkedAt: 2 }],
				},
			],
		},
	};
	const text = formatTodo({
		workflow: [{ title: "登录页修复", status: "in_progress", evidence: "手动测试通过" }],
		project,
	});
	const workflowAt = text.indexOf("本轮步骤");
	const projectAt = text.indexOf("项目任务（浏览器工作台");
	expect(workflowAt).toBeGreaterThanOrEqual(0);
	expect(projectAt).toBeGreaterThan(workflowAt);
	expect(text.slice(workflowAt, projectAt)).toContain("不是项目任务");
	expect(text.slice(workflowAt, projectAt)).toContain("步骤 1 · [进行中] 登录页修复");
	expect(text.slice(projectAt)).toContain("不是本轮步骤");
	expect(text.slice(projectAt)).toContain("T1 · 登录页修复 · 进行中");
	expect(text.slice(projectAt)).toContain("下一步：补测试");
	expect(text.slice(projectAt)).toContain("等待：待你决定 · 请确认文案");
	expect(text.slice(projectAt)).toContain("会话：legacy/linked-sessi");
});

test("project command completion exposes explicit human review, recovery and handoff actions", async () => {
	const catalog = productCommandCatalog({} as unknown as RunState);
	const todo = catalog.find(command => command.name === "todo")!;
	const project = catalog.find(command => command.name === "project")!;
	expect(todo.argumentHint).toBe("[all]");
	const todoValues = ((await todo.getArgumentCompletions?.("a")) ?? []).map(item => item.value);
	expect(todoValues).toEqual(["all"]);
	expect(await todo.getArgumentCompletions?.("all ")).toBeNull();
	const projectValues = ((await project.getArgumentCompletions?.("")) ?? []).map(item => item.value);
	for(const verb of ["list","find","new","link","start","handoff","unbind","check","verify","signoff","review","rework","inbox","resume","continue"]){
		expect(projectValues).toContain(verb);
		expect(project.argumentHint).toContain(verb);
	}
	expect(((await project.getArgumentCompletions?.("se")) ?? []).map(item => item.value)).toEqual(["search"]);
});

test("/todo shows only the current round steps and points to /project", () => {
	const text = formatWorkflowTodo([
		{ title: "检查窄屏布局", status: "in_progress", evidence: "复现溢出" },
		null as unknown as WorkflowTask,
	]);
	expect(text).toContain("本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）");
	expect(text).toContain("步骤 1 · [进行中] 检查窄屏布局");
	expect(text).toContain("步骤 2 · [未知状态] （记录无效）");
	expect(text).toContain("/project");
	expect(text).toContain("/todo all");
	expect(text).not.toContain("项目任务（浏览器工作台");
	expect(text).not.toContain("T1 ·");
});

test("lookup accepts T#, a bare number, a linked session id or a title fragment", () => {
	const tasks: ProjectTask[] = [
		baseTask,
		{
			...baseTask,
			number: 2,
			id: "task-project-2",
			title: "登录页检查",
			stage: "queued",
			sessions: [{ presetId: "legacy", sessionId: "linked-session-abcdef", linkedAt: 2 }],
		},
		{ ...baseTask, number: 3, id: "task-project-3", title: "部署文档", stage: "done" },
	];
	expect(findProjectTasks(tasks, "T2").map(task => task.number)).toEqual([2]);
	expect(findProjectTasks(tasks, "t3").map(task => task.number)).toEqual([3]);
	expect(findProjectTasks(tasks, "#1").map(task => task.number)).toEqual([1]);
	expect(findProjectTasks(tasks, "task-project-3").map(task => task.number)).toEqual([3]);
	expect(findProjectTasks(tasks, "linked-session-abcdef").map(task => task.number)).toEqual([2]);
	expect(findProjectTasks(tasks, "legacy/linked-session-abcdef").map(task => task.number)).toEqual([2]);
	expect(findProjectTasks(tasks, "linked-session").map(task => task.number)).toEqual([2]);
	expect(findProjectTasks(tasks, "检查").map(task => task.number)).toEqual([2]);
	expect(findProjectTasks(tasks, "登录").map(task => task.number)).toEqual([1, 2]);
	expect(findProjectTasks(tasks, "不存在")).toEqual([]);
});

test("task detail shows stage, next step, waiting, sessions, acceptance, evidence and an explicit continue path", () => {
	const evidenceAt = 1_700_000_000_000;
	const evidenceDate = new Date(evidenceAt);
	const pad = (value: number) => String(value).padStart(2, "0");
	const evidenceTime = `${evidenceDate.getFullYear()}-${pad(evidenceDate.getMonth() + 1)}-${pad(evidenceDate.getDate())} ${pad(evidenceDate.getHours())}:${pad(evidenceDate.getMinutes())}`;
	const task: ProjectTask = {
		...baseTask,
		waiting: { kind: "approval", reason: "等待发布审批" },
		sessions: [
			{ presetId: "legacy", sessionId: "session-current", linkedAt: 2 },
			{ presetId: "research", sessionId: "session-cross", linkedAt: 3 },
		],
		evidence: [{ kind: "user", summary: "通过旧版验收", at: evidenceAt }],
	};
	const text = formatProjectTaskDetail(task, {
		presetId: "legacy",
		sessionId: "session-current",
		handoffEnabled: false,
	});
	expect(text).toContain("T1 · 登录页修复");
	expect(text).toContain("阶段：进行中");
	expect(text).toContain("下一步：补测试");
	expect(text).toContain("等待：待审批 · 等待发布审批");
	expect(text).toContain("验收条件（2）：");
	expect(text).toContain("1. 登录成功");
	expect(text).toContain("2. 错误提示明确");
	expect(text).toContain(`用户验收 · ${evidenceTime} · 通过旧版验收`);
	expect(text).toContain("预设 legacy · 会话 session-current · 当前会话");
	expect(text).toContain("预设 research · 会话 session-cross");
	expect(text).toContain("当前终端未启用预设交接");
	expect(text).toContain("--preset research");
	expect(text).toContain("/resume session-cross");
	expect(text).toContain("恢复会话不会解除等待");

	const samePreset = formatProjectTaskDetail({ ...task, sessions: [task.sessions[0]!] }, {
		presetId: "legacy",
		sessionId: "another",
		handoffEnabled: false,
	});
	expect(samePreset).toContain("/resume session-current");
	expect(samePreset).toContain("/project resume T1");

	const noSessions = formatProjectTaskDetail({ ...baseTask, sessions: [] }, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(noSessions).toContain("关联会话：未关联会话。");
	expect(noSessions).toContain("还没有关联会话");
	expect(noSessions).toContain("浏览器工作台「项目」面板");

	const waitingNoLink = formatProjectTaskDetail(
		{ ...baseTask, waiting: { kind: "user", reason: "等文案" }, sessions: [] },
		{ presetId: "legacy", sessionId: "current", handoffEnabled: false },
	);
	expect(waitingNoLink).toContain("工作台不会显示“开始任务”");
	expect(waitingNoLink).toContain("结束等待");

	const reviewNoLink = formatProjectTaskDetail(
		{ ...baseTask, stage: "review", sessions: [] },
		{ presetId: "legacy", sessionId: "current", handoffEnabled: false },
	);
	expect(reviewNoLink).toContain("处于待评审");
	expect(reviewNoLink).toContain("退回修改");
	expect(reviewNoLink).not.toContain("点击“开始任务”");

	const done = formatProjectTaskDetail(
		{ ...baseTask, stage: "done", focus: false, evidence: [{ kind: "user", summary: "验收通过", at: 1 }] },
		{ presetId: "legacy", sessionId: "current", handoffEnabled: false },
	);
	expect(done).toContain("可在浏览器工作台重新打开已完成/已取消任务");
	expect(done).not.toContain("工作台没有重新打开已完成任务的入口");
	expect(done).not.toContain("新建任务");
});

test("empty project file, empty board and missing steps are described differently", () => {
	const noFile = formatProjectOverview({ file: "/tmp/home/projects/id/project.json", exists: false });
	expect(noFile).toContain("还没有项目文件");
	expect(noFile).toContain("只能在浏览器工作台创建");
	expect(noFile).not.toContain("但还没有项目任务");

	const emptyBoard = formatProjectOverview({
		file: "/tmp/home/projects/id/project.json",
		exists: true,
		snapshot: {
			schemaVersion: 1,
			projectId: "id",
			workspace: "/tmp/work",
			revision: 0,
			updatedAt: 0,
			tasks: [],
		},
	});
	expect(emptyBoard).toContain("项目文件已存在，但还没有项目任务");
	expect(emptyBoard).not.toContain("还没有项目文件");

	const noSteps = formatWorkflowSteps([]);
	expect(noSteps).toContain("还没有拆分步骤");
	expect(noSteps).toContain("不是项目任务");
});

test("corrupt project files, missing files, empty boards and disabled project tasks are distinct", () => {
	const file = "/tmp/home/projects/id/project.json";
	const missing = formatProjectOverview({ file, exists: false });
	const empty = formatProjectOverview({
		file,
		exists: true,
		snapshot: { schemaVersion: 1, projectId: "id", workspace: "/tmp/work", revision: 0, updatedAt: 0, tasks: [] },
	});
	const broken = formatProjectOverview({
		file,
		exists: true,
		error: "项目文件不是有效的 JSON",
		preservedPath: "/tmp/home/projects/id/project.json.broken",
	});
	const disabled = formatProjectOverview({ file, exists: false, disabled: true });
	expect(missing).toContain("还没有项目文件");
	expect(empty).toContain("项目文件已存在，但还没有项目任务");
	// The 40×9 document overlay has just three body rows before scrolling.
	expect(broken.split("\n", 1)[0]).toContain("项目文件无法读取：项目文件不是有效的 JSON");
	expect(broken).toContain("原件已保留");
	expect(broken).not.toContain("但还没有项目任务");
	expect(disabled.split("\n", 1)[0]).toContain("项目任务集成已关闭");
	expect(disabled).toContain("projectTasks");
	expect(disabled).toContain("设置");
	expect(disabled).not.toContain("还没有项目文件");
	expect(disabled).not.toContain("无法读取");
});

test("loadProject reports a missing file separately from an existing empty board", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-tui-empty-"));
	try {
		const home = path.join(root, "home");
		const workspace = path.join(root, "work");
		await fs.mkdir(workspace);
		const state = { home, cwd: workspace };
		const missing = await loadProject(state);
		expect(missing.exists).toBe(false);
		expect(missing.snapshot).toBeUndefined();

		const store = await ProjectStore.open(home, workspace);
		await fs.mkdir(store.dir, { recursive: true });
		await Bun.write(
			store.file,
			JSON.stringify({
				schemaVersion: 1,
				projectId: store.projectId,
				workspace: await fs.realpath(workspace),
				revision: 0,
				tasks: [],
				updatedAt: 0,
			}),
		);
		const empty = await loadProject(state);
		expect(empty.exists).toBe(true);
		expect(empty.snapshot?.tasks).toEqual([]);
		expect(formatProjectOverview(empty)).toContain("但还没有项目任务");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test(
	"corrupt or disabled project tasks never block /todo; /project explains how to restore a disabled setting",
	async () => {
		const f = await fixture();
		try {
			const store = await ProjectStore.open(f.home, await fs.realpath(f.cwd));
			await fs.mkdir(store.dir, { recursive: true });
			await Bun.write(store.file, "{ this is not valid project json");
			const corrupt = await f.run({ action: "commands", commands: ["/todo", "/todo all"] });
			expect(corrupt.code, corrupt.stderr).toBe(0);
			const corruptDisplays = corrupt.result.displays as { title: string; text: string }[];
			const corruptByTitle = (title: string) =>
				corruptDisplays.filter(item => item.title === title).map(item => item.text).join("\n");
			expect(corruptByTitle("本轮步骤")).toContain("/project");
			expect(corruptByTitle("本轮步骤")).not.toContain("项目文件无法读取");
			expect(corruptByTitle("任务与项目进度")).toContain("本轮步骤");
			expect(corruptByTitle("任务与项目进度")).toContain("项目文件无法读取");

			f.config.workbench = { ...f.config.workbench, projectTasks: false };
			const run = await f.run({
				action: "commands",
				commands: ["/todo", "/todo all", "/project", "/project T1", "/project find 登录", "/project resume T1", "/project memory"],
			});
			expect(run.code, run.stderr).toBe(0);
			const displays = run.result.displays as { title: string; text: string }[];
			const byTitle = (title: string) => displays.filter(item => item.title === title).map(item => item.text).join("\n");
			const todo = byTitle("本轮步骤");
			expect(todo).toContain("本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）");
			expect(todo).toContain("/project");
			expect(todo).not.toContain("项目任务（浏览器工作台");
			const merged = byTitle("任务与项目进度");
			expect(merged).toContain("本轮步骤");
			expect(merged).toContain("项目任务集成已关闭");
			expect(merged).not.toContain("项目文件无法读取");
			const disabled = byTitle("项目任务 · 集成已关闭");
			expect(disabled).toContain("projectTasks");
			expect(disabled).toContain("设置");
			expect(disabled).not.toContain("项目文件无法读取");
			expect(byTitle("项目记忆 · 能力与来源")).toContain("项目记忆");
			for (const item of displays) expect(item.text).not.toContain("this is not valid");
			expect(run.result.notifications.some((message: string) => message.includes("正在恢复"))).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"/todo and /project read a temp project board without running tasks or mixing in workflow steps",
	async () => {
		const f = await fixture();
		const workspace = await fs.realpath(f.cwd);
		const secret = path.join(f.root, "outside-secret.txt");
		await Bun.write(secret, "OUTSIDE_SECRET_DO_NOT_READ");
		try {
			const store = await ProjectStore.open(f.home, workspace);
			let snapshot = await store.read();
			snapshot = await store.apply(
				{
					type: "create",
					title: "登录页修复",
					nextStep: "补测试 sk-proj123456",
					acceptance: ["登录成功 sk-accept123", "错误提示明确"],
				},
				snapshot.revision,
			);
			const first = snapshot.tasks[0]!.id;
			snapshot = await store.apply({ type: "stage", taskId: first, stage: "active" }, snapshot.revision);
			snapshot = await store.apply(
				{
					type: "waiting",
					taskId: first,
					waiting: { kind: "user", reason: "请确认 Bearer proj-token-123" },
				},
				snapshot.revision,
			);
			snapshot = await store.apply(
				{ type: "linkSession", taskId: first, session: { presetId: "legacy", sessionId: "linked-session-1234567890" } },
				snapshot.revision,
			);
			snapshot = await store.apply(
				{ type: "create", title: "登录页修复（已完成）", acceptance: ["旧验收"] },
				snapshot.revision,
			);
			snapshot = await store.apply(
				{ type: "accept", taskId: snapshot.tasks[1]!.id, evidence: { kind: "user", summary: "用户确认通过" } },
				snapshot.revision,
			);
			expect(snapshot.tasks.map(task => task.number)).toEqual([1, 2]);
			expect(path.relative(f.cwd, store.file).startsWith("..")).toBe(true);

			const allocated = await f.run({ action: "commands", commands: ["/session"] });
			expect(allocated.code, allocated.stderr).toBe(0);
			const stateDir = allocated.result.stateDir as string;
			await Bun.write(
				path.join(stateDir, "workflow.json"),
				JSON.stringify([
					{
						title: "登录页修复 sk-flow123456",
						status: "in_progress",
						evidence: "手动测试通过 Bearer flow-token-123",
					},
					// A null entry in a hand-edited workflow file must not break /todo.
					null,
					{ title: "补测试", status: "pending" },
				]),
			);

			const run = await f.run({
				resume: allocated.result.sessionFile,
				action: "commands",
				commands: [
					"/todo",
					"/todo all",
					"/project",
					"/project T1",
					"/project T2",
					"/project find 登录",
					"/project find linked-session-1234567890",
					"/project 3",
					"/project 登录页修复",
					"/project resume 登录",
					"/project resume T1",
				],
			});
			expect(run.code, run.stderr).toBe(0);
			expect(f.requests).toHaveLength(0);
			const display = (title: string) =>
				(run.result.displays as { title: string; text: string }[])
					.filter(item => item.title === title)
					.map(item => item.text)
					.join("\n---\n");

			const todo = display("本轮步骤");
			expect(todo).toContain("本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）");
			expect(todo).toContain("步骤 1 · [进行中] 登录页修复");
			expect(todo).toContain("步骤 2 · [未知状态] （记录无效）");
			expect(todo).not.toContain("项目任务（浏览器工作台");
			expect(todo).toContain("/project");
			expect(todo).toContain("/todo all");
			const merged = display("任务与项目进度");
			expect(merged).toContain("本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）");
			expect(merged).toContain("步骤 1 · [进行中] 登录页修复");
			expect(merged).toContain("步骤 2 · [未知状态] （记录无效）");
			expect(merged).toContain("项目任务（浏览器工作台「项目」面板；不是本轮步骤）");
			expect(merged).toContain("T1 · 登录页修复 · 进行中");
			expect(merged).toContain("T2 · 登录页修复（已完成） · 已完成");

			const list = display("项目任务 · 列表");
			expect(list).toContain("进度：已完成 1/2");
			expect(list).toContain("T1 · 登录页修复 · 进行中");
			expect(list).toContain("下一步：补测试");
			expect(list).toContain("等待：待你决定 · 请确认");
			expect(list).toContain("会话：legacy/linked-sessi");
			expect(list).toContain("验收条件 2 条");
			expect(list).toContain("最近依据（用户验收）：用户确认通过");

			const firstDetail = display("项目任务 · T1");
			expect(firstDetail).toContain("阶段：进行中");
			expect(firstDetail).toContain("验收条件（2）：");
			expect(firstDetail).toContain("/resume linked-session-1234567890");
			expect(firstDetail).toContain("不会自动发送任务提示");
			expect(firstDetail).toContain("浏览器工作台");

			const doneDetail = display("项目任务 · T2");
			expect(doneDetail).toContain("已完成");
			expect(doneDetail).toContain("关联会话：未关联会话。");
			expect(doneDetail).toContain("可在浏览器工作台重新打开已完成/已取消任务");
			expect(doneDetail).not.toContain("工作台没有重新打开已完成任务的入口");

			const found = display("项目任务 · 查找");
			expect(found).toContain("T1 · 登录页修复");
			expect(found).toContain("T2 · 登录页修复（已完成）");
			expect(found).toContain("匹配“linked-session-1234567890”的项目任务 1 个");
			expect(display("项目任务 · 未找到")).toContain("没有找到匹配“3”");
			expect(display("项目任务 · 多个匹配")).toContain("输入 /project <T#或标题> 查看详情");
			// Ambiguous resume offers a choice instead of switching to the first match.
			const resumeNotices = run.result.notifications.filter((message: string) =>
				message.includes("正在恢复项目任务"),
			);
			expect(resumeNotices).toHaveLength(1);
			// An explicit resume of a missing linked session reports the existing
			// /resume failure and never claims the task is running.
			expect(
				run.result.notifications.some((message: string) =>
					message.includes("未能从终端恢复关联会话"),
				),
			).toBe(true);
			expect(run.result.notifications.some((message: string) => message.includes("已恢复"))).toBe(false);

			// Tokens copied into task titles, next steps, waiting reasons and evidence
			// are redacted before anything reaches the terminal document.
			for (const text of [todo, merged, list, firstDetail, doneDetail]) {
				expect(text).not.toMatch(/(?:Bearer\s+|sk-)[\w.-]+/);
				expect(text).not.toContain("proj-token-123");
				expect(text).not.toContain("flow-token-123");
			}
			expect(todo).toContain("[REDACTED]");
			expect(merged).toContain("[REDACTED]");
			expect(list).toContain("[REDACTED]");
			expect(firstDetail).toContain("[REDACTED]");

			// No command may read or leak unrelated files outside the workspace.
			for (const item of run.result.displays as { text: string }[])
				expect(item.text).not.toContain("OUTSIDE_SECRET_DO_NOT_READ");
			expect(await fs.readdir(f.cwd)).toEqual([]);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the /agent menu opens the same two-section task view instead of raw workflow entries",
	async () => {
		const f = await fixture();
		try {
			const store = await ProjectStore.open(f.home, await fs.realpath(f.cwd));
			const snapshot = await store.apply(
				{ type: "create", title: "菜单里的项目任务" },
				(await store.read()).revision,
			);
			expect(snapshot.tasks).toHaveLength(1);
			const run = await f.run({
				action: "input",
				command: "/agent",
				agentMenuSelection: "本轮步骤与项目任务",
			});
			expect(run.code, run.stderr).toBe(0);
			const text =
				run.result.displays.find((item: { title: string }) => item.title === "任务与项目进度")?.text ?? "";
			expect(text).toContain("本轮步骤（Agent 在当前会话拆出的 task_list；不是项目任务）");
			expect(text).toContain("项目任务（浏览器工作台「项目」面板；不是本轮步骤）");
			expect(text).toContain("菜单里的项目任务");
			expect(f.requests).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"project memory reports the real tool availability, source and write mode across terminal and workbench presets",
	async () => {
		const f = await fixture();
		const workspace = await fs.realpath(f.cwd);
		await fs.mkdir(f.home, { recursive: true });
		const home = await fs.realpath(f.home);
		try {
			const memory = await ProjectMemoryStore.open(home, workspace);
			await memory.apply({ type: "setMode", mode: "review" });
			await memory.suggest("待审建议：先跑迁移测试", { sessionId: "seed", presetId: "legacy" });
			await memory.apply({ type: "setMode", mode: "auto" });
			await memory.apply({ type: "save", text: "已保存经验：发布前检查锁文件" });

			const terminal = await f.run({ action: "commands", commands: ["/project memory"] });
			expect(terminal.code, terminal.stderr).toBe(0);
			const terminalText =
				terminal.result.displays.find((item: { title: string }) => item.title === "项目记忆 · 能力与来源")
					?.text ?? "";
			expect(terminalText).toContain("模型工具 project_memory：未启用");
			expect(terminalText).toContain("终端不注册 project_memory");
			expect(terminalText).toContain("浏览器工作台「记忆」面板");
			expect(terminalText).toContain("写入模式：自动保存");
			expect(terminalText).toContain("已保存 1 条 · 待审 1 条");
			expect(terminalText).toContain(`记忆文件：${memory.file}`);
			expect(terminalText).toContain("范围：当前工作目录");
			expect(terminalText).toContain("不会自动加载项目记忆");
			expect(terminalText).not.toContain("待审建议：先跑迁移测试");

			const workbench = await f.run({
				workbench: true,
				action: "commands",
				commands: ["/project memory"],
			});
			expect(workbench.code, workbench.stderr).toBe(0);
			const workbenchText =
				workbench.result.displays.find((item: { title: string }) => item.title === "项目记忆 · 能力与来源")
					?.text ?? "";
			expect(workbenchText).toContain("模型工具 project_memory：已启用");
			expect(workbenchText).toContain("可以搜索已保存记忆");

			const light = await f.run({ light: true, action: "commands", commands: ["/project memory"] });
			expect(light.code, light.stderr).toBe(0);
			const lightText =
				light.result.displays.find((item: { title: string }) => item.title === "项目记忆 · 能力与来源")?.text ?? "";
			expect(lightText).toContain("模型工具 project_memory：未启用");
			expect(lightText).toContain("轻量模式不加载工作流工具");

			expect(f.requests).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("memory formatting never claims TUI approval and flags unreadable files", () => {
	const inactive = formatProjectMemory(
		{
			toolActive: false,
			light: false,
			file: "/tmp/home/memory/projects/id/memory.json",
			fileExists: false,
			scope: "git",
			snapshot: { mode: "review", revision: 0, entries: [], pending: [] },
		},
		{ presetId: "local", memoryTool: "project_memory" },
	);
	expect(inactive).toContain("未启用");
	expect(inactive).toContain("（默认；记忆文件尚未创建）");
	expect(inactive).toContain("同一仓库的关联 worktree 共享");
	expect(inactive).toContain("终端只显示状态");

	const broken = formatProjectMemory(
		{
			toolActive: false,
			light: false,
			file: "/tmp/home/memory/projects/id/memory.json",
			fileExists: true,
			scope: "directory",
			error: "项目记忆设置格式不正确",
		},
		{ presetId: "local", memoryTool: "project_memory" },
	);
	expect(broken).toContain("无法读取");
	expect(broken).toContain("终端不会创建或覆盖它");
	expect(broken).not.toContain("已保存");
});

test("terminal overview shares daily filtering and counts with projectSummary across cancel, archive, restore and reopen", () => {
	const baseTask = (task: Pick<ProjectTask, "id" | "title" | "stage" | "number">): ProjectTask => ({
		focus: false,
		acceptance: [],
		evidence: [],
		sessions: [],
		createdAt: 1,
		updatedAt: 1,
		revision: 1,
		...task,
	});
	let snapshot: ProjectSnapshot = {
		schemaVersion: 1,
		projectId: "id",
		workspace: "/tmp/work",
		revision: 1,
		updatedAt: 1,
		tasks: [
			{ ...baseTask({ id: "task-focused", title: "执行中任务", stage: "active", number: 1 }), focus: true },
			{
				...baseTask({ id: "task-waiting", title: "等待任务", stage: "queued", number: 2 }),
				waiting: { kind: "user", reason: "等确认" },
			},
			{
				...baseTask({ id: "task-done", title: "已完成任务", stage: "done", number: 3 }),
				acceptance: ["通过"],
				evidence: [{ kind: "user", summary: "验收通过", at: 1 }],
				acceptances: [{ version: 1, at: 1, criteria: ["通过"], evidence: "验收通过" }],
			},
			{ ...baseTask({ id: "task-cancelled", title: "将取消任务", stage: "active", number: 4 }), focus: true },
		],
	};
	const load = () => ({ file: "/tmp/home/projects/id/project.json", exists: true, snapshot });
	const check = () => {
		const summary = projectSummary(snapshot);
		const overview = formatProjectOverview(load());
		expect(overview).toContain(
			`进度：已完成 ${summary.done}/${summary.total} · 关注 ${summary.focused} · 等你处理 ${summary.waiting}`,
		);
		return { summary, overview };
	};
	let checked = check();
	expect(checked.summary).toMatchObject({ total: 4, done: 1, focused: 2, waiting: 1 });
	expect(checked.overview).toContain("执行中任务");
	expect(checked.overview).toContain("将取消任务");

	// Cancel: the task leaves daily progress and focus but stays queryable by T#.
	snapshot = applyProjectCommand(
		snapshot,
		{ type: "cancel", taskId: "task-cancelled", reason: "重复创建" },
		10,
	);
	checked = check();
	expect(checked.summary).toMatchObject({ total: 3, done: 1, focused: 1, waiting: 1 });
	expect(checked.overview).not.toContain("将取消任务");
	expect(formatTodo({ workflow: [], project: load() })).toContain("已完成 1/3");
	expect(findProjectTasks(snapshot.tasks, "T4").map(task => task.id)).toEqual(["task-cancelled"]);
	const cancelledDetail = formatProjectTaskDetail(snapshot.tasks.find(task => task.id === "task-cancelled")!, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(cancelledDetail).toContain("状态：已取消");
	expect(cancelledDetail).toContain("当前取消：重复创建");
	expect(cancelledDetail).toContain("可在浏览器工作台重新打开已完成/已取消任务");

	// Reopen: the task returns to the daily queue and its past reason remains.
	snapshot = applyProjectCommand(snapshot, { type: "reopen", taskId: "task-cancelled" }, 20);
	checked = check();
	expect(checked.summary).toMatchObject({ total: 4, done: 1, focused: 1, waiting: 1 });
	expect(checked.overview).toContain("将取消任务");
	const reopenedDetail = formatProjectTaskDetail(snapshot.tasks.find(task => task.id === "task-cancelled")!, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(reopenedDetail).toContain("取消与重开记录（1）");
	expect(reopenedDetail).toContain("重复创建");

	// Archive: visibility changes, running stage and detail remain intact.
	snapshot = applyProjectCommand(snapshot, { type: "archive", taskId: "task-focused" }, 30);
	checked = check();
	expect(checked.summary).toMatchObject({ total: 3, done: 1, focused: 0, waiting: 1 });
	expect(checked.overview).not.toContain("执行中任务");
	const archivedDetail = formatProjectTaskDetail(snapshot.tasks.find(task => task.id === "task-focused")!, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(archivedDetail).toContain("状态：已归档");
	expect(archivedDetail).toContain("仅从日常列表隐藏，不会停止仍在运行的工作");

	// Restore: back in daily counts without starting or dispatching anything.
	snapshot = applyProjectCommand(snapshot, { type: "restore", taskId: "task-focused" }, 40);
	checked = check();
	expect(checked.summary).toMatchObject({ total: 4, done: 1, focused: 0, waiting: 1 });
	expect(checked.overview).toContain("执行中任务");
	expect(snapshot.tasks.find(task => task.id === "task-focused")).toMatchObject({
		stage: "active",
		sessions: [],
	});
	expect(snapshot.tasks.find(task => task.id === "task-focused")).not.toHaveProperty("archivedAt");

	// Reopening done work returns it to review and changes done/waiting counts.
	const doneDetail = formatProjectTaskDetail(snapshot.tasks.find(task => task.id === "task-done")!, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(doneDetail).toContain("可在浏览器工作台重新打开已完成/已取消任务");
	snapshot = applyProjectCommand(snapshot, { type: "reopen", taskId: "task-done" }, 50);
	checked = check();
	expect(checked.summary).toMatchObject({ total: 4, done: 0, focused: 0, waiting: 2 });
	expect(snapshot.tasks.find(task => task.id === "task-done")).toMatchObject({ stage: "review" });
});

test("task detail shows every cancellation history entry and unknown legacy timestamps", () => {
	const task: ProjectTask = {
		...baseTask,
		stage: "queued",
		focus: false,
		acceptances: [
			{
				version: 1,
				at: 0,
				criteria: ["旧条件"],
				evidence: "旧版记录，原始条件未核实",
				legacy: true,
				atUnknown: true,
			},
		],
		cancellationHistory: [
			{ reason: "第一次误取消", at: 1_700_000_000_000, reopenedAt: 1_700_000_060_000 },
			{ reason: "第二次取消", at: 1_700_000_120_000 },
		],
	};
	const text = formatProjectTaskDetail(task, {
		presetId: "legacy",
		sessionId: "current",
		handoffEnabled: false,
	});
	expect(text).toContain("验收记录（1）");
	expect(text).toContain("第 1 次 · 旧版记录，原始条件未核实");
	expect(text).toContain("取消与重开记录（2）");
	expect(text).toContain("第一次误取消");
	expect(text).toContain("第二次取消");
	expect(text).toContain("重开：时间未知");
	expect(text).not.toContain("1970-01-01");
});

test("web projectProgress and store projectSummary agree on daily counts and waitingKinds", () => {
	const make = (
		id: string,
		number: number,
		stage: ProjectTask["stage"],
		extra: Partial<ProjectTask> = {},
	): ProjectTask => ({
		...baseTask,
		id,
		number,
		title: `任务 ${number}`,
		stage,
		focus: false,
		acceptance: [],
		evidence: [],
		sessions: [],
		...extra,
	});
	const snapshot: ProjectSnapshot = {
		schemaVersion: 1,
		projectId: "id",
		workspace: "/tmp/work",
		revision: 1,
		updatedAt: 1,
		tasks: [
			make("review-dep", 1, "review", { waiting: { kind: "dependency", reason: "等外部" } }),
			make("queued-user", 2, "queued", { waiting: { kind: "user", reason: "等确认" } }),
			make("active-approval", 3, "active", { waiting: { kind: "approval", reason: "等审批" } }),
			make("active-dep", 4, "active", { waiting: { kind: "dependency", reason: "等依赖" } }),
			make("active-focus", 5, "active", { focus: true }),
			make("done-focus", 6, "done", { focus: true }),
			make("cancelled", 7, "active", { cancelled: { reason: "重复", at: 2 } }),
			make("archived", 8, "review", { archivedAt: 2 }),
		],
	};
	const wire = {
		v: 1 as const,
		projectId: snapshot.projectId,
		workspace: snapshot.workspace,
		revision: snapshot.revision,
		updatedAt: snapshot.updatedAt,
		tasks: snapshot.tasks.map(task => ({
			id: task.id,
			number: task.number,
			title: task.title,
			...(task.description === undefined ? {} : { description: task.description }),
			...(task.nextStep === undefined ? {} : { nextStep: task.nextStep }),
			stage: task.stage,
			focused: task.focus,
			acceptance: task.acceptance,
			evidence: task.evidence,
			sessions: task.sessions.map(({ presetId, sessionId }) => ({ presetId, sessionId })),
			...(task.waiting ? { waiting: task.waiting } : {}),
			...(task.acceptances?.length ? { acceptances: task.acceptances } : {}),
			...(task.cancelled ? { cancelled: task.cancelled } : {}),
			...(task.cancellationHistory?.length ? { cancellationHistory: task.cancellationHistory } : {}),
			...(task.archivedAt === undefined ? {} : { archivedAt: task.archivedAt }),
			updatedAt: task.updatedAt,
			revision: task.revision,
		})),
	};
	const summary = projectSummary(snapshot);
	expect(summary).toMatchObject({ total: 6, done: 1, focused: 1, waiting: 3 });
	expect(summary.waitingKinds).toEqual(["user", "approval"]);
	expect(projectProgress(wire)).toEqual(summary);
});
