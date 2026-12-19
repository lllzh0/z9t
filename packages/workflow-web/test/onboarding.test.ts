import { expect, test } from "bun:test";
import { projectNextStep, SIDE_CHAT_EXPLANATION } from "../src/onboarding";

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
