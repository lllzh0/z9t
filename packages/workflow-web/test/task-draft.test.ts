import { expect, test } from "bun:test";
import { taskDraftChoiceLabels } from "../src/task-draft";

test("the comparison names the auto-saved copy and the page-only copy", () => {
	const initial = taskDraftChoiceLabels("personal", "brief");
	expect(initial.existingTitle).toContain("现有草稿");
	expect(initial.existingTitle).toContain("自动保存");
	expect(initial.preparedTitle).toContain("任务说明");
	expect(initial.preparedTitle).toContain("仅本页");
	expect(initial.existingAction).toBe("保留现有草稿");
	expect(initial.preparedAction).toContain("原稿仍在本页");
	expect(initial.note).toContain("现有草稿会随草稿自动保存");
	expect(initial.note).toContain("任务说明仅保留在本页");
	expect(initial.note).toContain("刷新或切换项目后不可用");
	expect(initial.note).toContain("切换不会发送消息");
	expect(initial.note).not.toContain("两版都只保留在本页");

	const restore = taskDraftChoiceLabels("brief", "personal");
	expect(restore.existingTitle).toContain("当前任务说明");
	expect(restore.existingTitle).toContain("自动保存");
	expect(restore.preparedTitle).toContain("原草稿");
	expect(restore.preparedTitle).toContain("仅本页");
	expect(restore.preparedAction).toContain("两版都保留");
	expect(restore.existingAction).toBe("保留当前任务说明");
	expect(restore.note).toContain("任务说明会随草稿自动保存");
	expect(restore.note).toContain("原草稿仅保留在本页");
	expect(restore.note).toContain("刷新或切换项目后不可用");
	expect(restore.note).toContain("切换不会发送消息");

	// Neither action is described as a send or delete operation.
	for (const labels of [initial, restore]) {
		expect(labels.preparedAction).not.toContain("发送");
		expect(labels.existingAction).not.toContain("删除");
	}
});
