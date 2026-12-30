import { expect, test } from "bun:test";
import {
	TaskDraftBook,
	taskDraftChoiceLabels,
	taskDraftSubmitAccess,
	type TaskDraftScopeKey,
} from "../src/task-draft";

function scope(overrides: Partial<TaskDraftScopeKey> = {}): TaskDraftScopeKey {
	return {
		projectId: "project-a",
		presetId: "default",
		sessionId: "session-a",
		channelId: "main",
		kind: "task-edit",
		taskId: "task-1",
		...overrides,
	};
}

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

test("task drafts are isolated by project, preset, session, channel, kind and task id", () => {
	const book = new TaskDraftBook();
	const a = scope();
	book.open(a, { text: "server a", revision: 1 }, { canEdit: true });
	expect(book.edit(a, "local a")).toBe(true);
	const b = scope({ projectId: "project-b" });
	book.open(b, { text: "server b", revision: 1 }, { canEdit: true });
	expect(book.edit(a, "blocked write")).toBe(false);
	expect(book.get(a)?.text).toBe("local a");
	expect(taskDraftSubmitAccess(book.get(a), book.currentKey)).toMatchObject({
		allowed: false,
		reason: "scope-mismatch",
	});
	expect(taskDraftSubmitAccess(book.get(b), book.currentKey)).toEqual({ allowed: true });

	const task2 = scope({ taskId: "task-2" });
	book.open(task2, { text: "task 2", revision: 3 }, { canEdit: true });
	expect(book.get(task2)?.text).toBe("task 2");
	expect(book.get(a)?.text).toBe("local a");

	const presetB = scope({ presetId: "writer" });
	book.open(presetB, { text: "writer task", revision: 1 }, { canEdit: true });
	expect(book.get(presetB)?.text).toBe("writer task");
	expect(taskDraftSubmitAccess(book.get(presetB), a)).toMatchObject({
		allowed: false,
		reason: "scope-mismatch",
	});

	const created = scope({ taskId: null });
	book.open(created, { text: "", revision: 0 }, { canEdit: true });
	expect(book.edit(created, "brand new task")).toBe(true);
	expect(book.get(created)?.persisted).toBe(false);
	expect(book.get(a)?.text).toBe("local a");

	const handoff = scope({ kind: "handoff" });
	book.open(handoff, { text: "handoff source", revision: 4 }, { canEdit: true });
	expect(book.edit(handoff, "handoff preview")).toBe(true);
	expect(book.get(a)?.text).toBe("local a");
	expect(book.copySourceText(handoff)).toBe("handoff source");

	const otherSession = scope({ sessionId: "session-b" });
	book.open(otherSession, { text: "", revision: 0 }, { canEdit: true });
	expect(book.copyText(handoff)).toBe("handoff preview");
	expect(book.get(a)?.text).toBe("local a");
});

test("read-only browsing never gains control; takeover keeps copyable text and reread gates submit", () => {
	const book = new TaskDraftBook();
	const key = scope();
	const opened = book.open(key, { text: "server task", revision: 5 }, { canEdit: false });
	expect(opened.control).toBe("readonly");
	expect(book.edit(key, "secret write")).toBe(false);
	expect(taskDraftSubmitAccess(book.get(key), book.currentKey)).toMatchObject({
		allowed: false,
		reason: "readonly",
	});
	expect(book.copyText(key)).toBe("server task");

	const owned = book.open(key, { text: "server task", revision: 5 }, { canEdit: true });
	expect(owned.control).toBe("owned");
	expect(book.edit(key, "local edit")).toBe(true);
	expect(book.takeover(key)).toBe(true);
	expect(book.edit(key, "write while taken over")).toBe(false);
	expect(book.get(key)?.text).toBe("local edit");
	expect(book.copyText(key)).toBe("local edit");
	expect(taskDraftSubmitAccess(book.get(key), book.currentKey)).toMatchObject({
		allowed: false,
		reason: "taken-over",
	});

	expect(book.regainControl(key)).toBe(true);
	expect(taskDraftSubmitAccess(book.get(key), book.currentKey)).toMatchObject({
		allowed: false,
		reason: "reread-required",
	});
	expect(book.edit(key, "write before reread")).toBe(false);
	const reread = book.reread(key, { text: "server task", revision: 5 });
	expect(reread?.control).toBe("owned");
	expect(reread?.text).toBe("local edit");
	expect(taskDraftSubmitAccess(reread, book.currentKey)).toEqual({ allowed: true });
});

test("reread after regaining control surfaces a real server conflict instead of overwriting", () => {
	const book = new TaskDraftBook();
	const key = scope();
	book.open(key, { text: "original", revision: 3 }, { canEdit: true });
	expect(book.edit(key, "mine")).toBe(true);
	expect(book.takeover(key)).toBe(true);
	expect(book.regainControl(key)).toBe(true);
	const reread = book.reread(key, { text: "theirs", revision: 8 });
	expect(reread?.conflict).toEqual({
		localText: "mine",
		baseText: "original",
		baseRevision: 3,
		serverText: "theirs",
		serverRevision: 8,
	});
	expect(reread?.text).toBe("mine");
	expect(taskDraftSubmitAccess(reread, book.currentKey)).toMatchObject({
		allowed: false,
		reason: "conflict",
	});
	expect(book.edit(key, "blocked")).toBe(false);
	expect(book.resolveConflict(key, "local")).toBe(true);
	const afterLocal = book.get(key);
	expect(afterLocal?.text).toBe("mine");
	expect(afterLocal?.baseText).toBe("theirs");
	expect(afterLocal?.baseRevision).toBe(8);
	expect(afterLocal?.persisted).toBe(false);
	expect(afterLocal?.conflict).toBeUndefined();
	expect(taskDraftSubmitAccess(afterLocal, book.currentKey)).toEqual({ allowed: true });
});

test("a concrete external version conflict shows both texts and resolves explicitly", () => {
	const book = new TaskDraftBook();
	const key = scope();
	book.open(key, { text: "original", revision: 2 }, { canEdit: true });
	expect(book.edit(key, "my edit")).toBe(true);
	const conflicted = book.open(key, { text: "their edit", revision: 7 }, { canEdit: true });
	expect(conflicted.conflict).toEqual({
		localText: "my edit",
		baseText: "original",
		baseRevision: 2,
		serverText: "their edit",
		serverRevision: 7,
	});
	expect(taskDraftSubmitAccess(conflicted, book.currentKey)).toMatchObject({
		allowed: false,
		reason: "conflict",
	});
	expect(book.resolveConflict(key, "server")).toBe(true);
	expect(book.get(key)?.text).toBe("their edit");
	expect(book.get(key)?.persisted).toBe(true);
	expect(book.get(key)?.conflict).toBeUndefined();

	// A newer server revision with the unchanged base text is not a conflict.
	const cleanKey = scope({ taskId: "task-clean" });
	book.open(cleanKey, { text: "base", revision: 3 }, { canEdit: true });
	expect(book.edit(cleanKey, "local")).toBe(true);
	const reopened = book.open(cleanKey, { text: "base", revision: 9 }, { canEdit: true });
	expect(reopened.conflict).toBeUndefined();
	expect(reopened.text).toBe("local");
	expect(reopened.persisted).toBe(false);

	// A local draft matching the server is adopted as saved.
	const matchedKey = scope({ taskId: "task-matched" });
	book.open(matchedKey, { text: "start", revision: 1 }, { canEdit: true });
	expect(book.edit(matchedKey, "same")).toBe(true);
	const matched = book.open(matchedKey, { text: "same", revision: 4 }, { canEdit: true });
	expect(matched.conflict).toBeUndefined();
	expect(matched.persisted).toBe(true);
	expect(matched.baseRevision).toBe(4);
});

test("unsaved page-only content is flagged as copyable and never reported as saved", () => {
	const book = new TaskDraftBook();
	const key = scope({ taskId: null });
	book.open(key, { text: "", revision: 0 }, { canEdit: true });
	expect(book.get(key)?.persisted).toBe(false);
	expect(book.edit(key, "new task content")).toBe(true);
	const risk = book.leaveCheck(key);
	expect(risk.mustConfirm).toBe(true);
	expect(risk.persisted).toBe(false);
	expect(risk.copyText).toBe("new task content");
	expect(risk.canSave).toBe(true);
	expect(risk.note).toContain("尚未保存到服务器");
	expect(risk.note).toContain("仅保留在本页");
	expect(risk.note).not.toContain("已保存");

	expect(book.markSaved(key, 11)).toBe(true);
	expect(book.get(key)?.baseRevision).toBe(11);
	expect(book.get(key)?.persisted).toBe(true);
	const saved = book.leaveCheck(key);
	expect(saved.mustConfirm).toBe(false);
	expect(saved.persisted).toBe(true);

	expect(book.edit(key, "newer task content")).toBe(true);
	expect(book.leaveCheck(key).mustConfirm).toBe(true);
	expect(book.leaveCheck(key).canSave).toBe(true);
});

test("copy and leave checks stay available while control is lost or a conflict is open", () => {
	const book = new TaskDraftBook();
	const key = scope();
	book.open(key, { text: "original", revision: 1 }, { canEdit: true });
	expect(book.edit(key, "unsaved local")).toBe(true);
	const conflicted = book.open(key, { text: "other window", revision: 2 }, { canEdit: true });
	expect(conflicted.conflict?.localText).toBe("unsaved local");
	expect(book.copyText(key)).toBe("unsaved local");
	const risk = book.leaveCheck(key);
	expect(risk.mustConfirm).toBe(true);
	expect(risk.canSave).toBe(false);

	book.takeover(key);
	expect(book.copyText(key)).toBe("unsaved local");
	expect(book.leaveCheck(key).copyText).toBe("unsaved local");
	expect(book.edit(key, "blocked")).toBe(false);
	expect(book.resolveConflict(key, "local")).toBe(false);
});
