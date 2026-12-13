import { expect, test } from "bun:test";
import {
	emptyWorkspaceOnboarding,
	projectNextStep,
	SIDE_CHAT_EXPLANATION,
	STARTER_PROMPTS,
} from "../src/onboarding";

test("the first screen explains the three surfaces, directory and authorization", () => {
	const html = emptyWorkspaceOnboarding({ cwd: "/Users/me/project", approval: "manual", connected: true });
	expect(html).toContain("工作区对话");
	expect(html).toContain("聊天窗");
	expect(html).toContain("项目任务");
	expect(html).toContain("/Users/me/project");
	expect(html).toContain("手动授权");
	expect(html).toContain("写文件");
	expect(html).toContain("不会自动发送");
	expect(html).toContain("data-panel=\"runtime\"");
	expect(html).toContain("登录");
});

test("starter actions only fill the composer and never submit", () => {
	const html = emptyWorkspaceOnboarding({ cwd: "/tmp", approval: "auto", connected: true });
	expect(html).toContain('data-starter="coding"');
	expect(html).toContain('data-starter="research"');
	expect(html).toContain('id="starter-coding"');
	expect(html).toContain('id="starter-research"');
	expect(html).toContain('id="onboarding-settings"');
	expect(html).toContain('type="button"');
	expect(html).not.toContain('type="submit"');
	expect(html).toContain("只会填入输入框");
	expect(STARTER_PROMPTS.coding).toContain("不要修改文件");
	expect(STARTER_PROMPTS.research).toContain("不修改文件");
	// The browser has no /agent; onboarding must not recommend terminal-only commands.
	expect(html).not.toContain("/agent");
	expect(html).not.toContain("--demo");
});

test("read-only onboarding disables starters instead of creating a doomed draft", () => {
	const html = emptyWorkspaceOnboarding({ cwd: "/tmp", approval: "manual", connected: true, canSend: false });
	expect(html).toContain('id="starter-coding" data-starter="coding"');
	expect(html).toContain("disabled");
	expect(html).toContain("当前窗口只读");
	expect(html).not.toContain("只会填入输入框");
});

test("demo onboarding labels the simulated model instead of implying a paid one", () => {
	const html = emptyWorkspaceOnboarding({ cwd: "/tmp", approval: "manual", demo: true, connected: true });
	expect(html).toContain("离线演示");
	expect(html).toContain("本机模拟回复");
	expect(html).toContain("不调用真实模型");
});

test("the chat panel states group context and stop scope", () => {
	expect(SIDE_CHAT_EXPLANATION).toContain("聊天分组");
	expect(SIDE_CHAT_EXPLANATION).toContain("插入工作区草稿");
	expect(SIDE_CHAT_EXPLANATION).toContain("停止回复只停止本组");
	expect(SIDE_CHAT_EXPLANATION).toContain("不停止主任务");
});

test("the project card names the next step of unfinished work", () => {
	const task = {
		id: "t1",
		number: 1,
		title: "任务",
		sessions: [],
		stage: "active" as const,
		focused: false,
		revision: 1,
		acceptance: [],
		evidence: [],
		updatedAt: 1,
		nextStep: "补上失败测试",
	};
	expect(projectNextStep([task])).toBe("补上失败测试");
	expect(projectNextStep([{ ...task, stage: "done" }])).toBeUndefined();
});
