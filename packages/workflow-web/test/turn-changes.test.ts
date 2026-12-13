import { expect, test } from "bun:test";
import type { TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { renderTranscript } from "../src/transcript-tools";

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

function result(id: string, fileChange: FileChange, status: "succeeded" | "failed" = "succeeded"): TranscriptEntry {
	return { id, role: "tool", text: "tool output", at: 1, tool: { name: "edit", status, fileChange } };
}

function message(id: string, role: "user" | "assistant"): TranscriptEntry {
	return { id, role, text: id, at: 1 };
}

test("completed turns summarize each changed path once and show the whole turn, not only the last write", () => {
	const path = "/workspace/new.txt";
	const entries = [
		message("first prompt", "user"),
		result("1:result", {
			kind: "added",
			path,
			relativePath: "new.txt",
			diff: "+first",
			turn: "turn-a",
			changeId: "change-1",
			turnKind: "added",
			turnOperations: 1,
			turnDiff: "+first",
		}),
		message("working", "assistant"),
		result("2:result", {
			kind: "modified",
			path,
			relativePath: "new.txt",
			diff: "+latest",
			turn: "turn-a",
			changeId: "change-2",
			turnKind: "added",
			turnOperations: 2,
			turnDiff: "+first\n+latest",
		}),
		result("3:result", { kind: "modified", path: "/workspace/older.txt", relativePath: "older.txt" }),
		message("finished", "assistant"),
		message("next prompt", "user"),
	];
	const rendered = renderTranscript(entries, item => item.text, {
		showTrailingChanges: false,
		fileActions: true,
		workspacePath: "/workspace",
		canRestore: true,
	});
	expect(rendered).toContain("本轮文件变更 · 2 个");
	expect(rendered.match(/data-files-preview="new\.txt"/g)).toHaveLength(1);
	expect(rendered).toMatch(/新增<\/span>\s*<code[^>]*>new\.txt<\/code>/);
	expect(rendered).toMatch(/修改<\/span>\s*<code[^>]*>older\.txt<\/code>/);
	// The per-file diff starts at the turn's first state and ends at the latest.
	expect(rendered).toContain("本轮开始→最终 · 2 次记录");
	expect(rendered).toContain("+first\n+latest");
	expect(rendered).toContain("+latest");
	expect(rendered).not.toContain("最近一次差异");
	// The file can be previewed/restored as part of its turn.
	expect(rendered).toContain('data-changes-turn="turn-a"');
	expect(rendered).toContain('data-changes-path="/workspace/new.txt"');
	expect(rendered).toContain("恢复本轮");
	expect(rendered.indexOf("本轮文件变更")).toBeGreaterThan(rendered.indexOf("finished"));
	expect(rendered.indexOf("本轮文件变更")).toBeLessThan(rendered.indexOf("next prompt"));
});

test("turns without whole-turn metadata still fall back to the latest diff and expose no restore", () => {
	const entries = [
		message("prompt", "user"),
		result("1:result", { kind: "modified", path: "/workspace/file.txt", relativePath: "file.txt", diff: "+last" }),
	];
	const rendered = renderTranscript(entries, item => item.text, { canRestore: true });
	expect(rendered).toContain("最近一次差异");
	expect(rendered).toContain("+last");
	expect(rendered).not.toContain("data-changes-turn");
	expect(rendered).not.toContain("差异与恢复");
});

test("command effects are labeled unknown and unverified file results are separated", () => {
	const file = {
		kind: "modified" as const,
		path: "/workspace/file.txt",
		relativePath: "file.txt",
		diff: "+agent",
		turn: "turn-a",
		changeId: "change-1",
		turnKind: "modified" as const,
		turnOperations: 1,
		turnDiff: "-user\n+agent",
	};
	const bash: TranscriptEntry = {
		id: "2:result",
		role: "tool",
		text: "created shell.txt",
		at: 1,
		tool: { name: "bash", status: "succeeded", job: { id: "job-1", command: "touch shell.txt", status: "succeeded" } },
	};
	const failedWrite: TranscriptEntry = {
		id: "3:result",
		role: "tool",
		text: "write failed after partial edit",
		at: 1,
		error: true,
		tool: { name: "write", status: "failed", path: "/workspace/broken.txt" },
	};
	const rendered = renderTranscript(
		[message("prompt", "user"), result("1:result", file), bash, failedWrite],
		item => item.text,
		{ canRestore: true },
	);
	expect(rendered).toContain("本轮文件变更 · 1 个 · 另 1 条命令影响未记录");
	expect(rendered).toContain("命令影响（范围未知）");
	expect(rendered).toContain("命令写入不进入可恢复列表");
	expect(rendered).toContain("未核实：1 项");
	expect(rendered).toContain("/workspace/broken.txt");
});

test("a lone failed write still warns that its result could not be verified", () => {
	const entries = [
		message("prompt", "user"),
		{
			id: "1:result",
			role: "tool",
			text: "write failed after partial edit",
			at: 1,
			error: true,
			tool: { name: "write", status: "failed", path: "/workspace/broken.txt" },
		} satisfies TranscriptEntry,
	];
	const rendered = renderTranscript(entries, item => item.text);
	expect(rendered).toContain('class="turn-change-unknown"');
	expect(rendered).toContain("未核实：1 项文件工具结果没有对应的修改记录");
	expect(rendered).toContain("/workspace/broken.txt");
	expect(rendered).toContain("请自行核对");
	expect(rendered).not.toContain("本轮文件变更");
});

test("terminal failed and timed-out commands keep an unknown-impact warning; code_run counts too", () => {
	const failedBash: TranscriptEntry = {
		id: "1:result",
		role: "tool",
		text: "command failed",
		at: 1,
		error: true,
		tool: { name: "bash", status: "failed", job: { id: "job-1", command: "false", status: "failed" } },
	};
	const failedOnly = renderTranscript([message("prompt", "user"), failedBash], item => item.text);
	expect(failedOnly).toContain("命令影响（范围未知）");
	expect(failedOnly).toContain("本轮有 1 条命令失败/超时，可能有未记录的影响");
	expect(failedOnly).not.toContain("条命令成功执行");
	expect(failedOnly).toContain('data-turn-command-failures="1"');

	const timedOut: TranscriptEntry = {
		id: "2:result",
		role: "tool",
		text: "command timed out",
		at: 1,
		error: true,
		tool: { name: "bash", status: "failed", job: { id: "job-2", command: "sleep 999", status: "timed_out" } },
	};
	const timedOutOnly = renderTranscript([message("prompt", "user"), timedOut], item => item.text);
	expect(timedOutOnly).toContain("本轮有 1 条命令失败/超时，可能有未记录的影响");

	const cancelled: TranscriptEntry = {
		id: "4:result",
		role: "tool",
		text: "command cancelled",
		at: 1,
		error: true,
		tool: { name: "bash", status: "failed", job: { id: "job-3", command: "sleep 9", status: "cancelled" } },
	};
	const cancelledOnly = renderTranscript([message("prompt", "user"), cancelled], item => item.text);
	expect(cancelledOnly).toContain("本轮有 1 条命令取消/中断，可能有未记录的影响");
	expect(cancelledOnly).not.toContain("失败/超时");

	const codeRun: TranscriptEntry = {
		id: "5:result",
		role: "tool",
		text: "script finished",
		at: 1,
		tool: { name: "code_run", status: "succeeded" },
	};
	const rendered = renderTranscript([message("prompt", "user"), codeRun], item => item.text);
	expect(rendered).toContain("命令影响（范围未知）");
	expect(rendered).toContain("本轮有 1 条命令成功执行");
	expect(rendered).not.toContain("命令失败/超时");
});

test("background bash uses live job status and stays visible when no live job exists", () => {
	const background: TranscriptEntry = {
		id: "1:result",
		role: "tool",
		text: "started in background",
		at: 1,
		tool: {
			name: "bash",
			status: "succeeded",
			job: { id: "job-bg", command: "long-running &", status: "running" },
		},
	};
	const noLive = renderTranscript([message("prompt", "user"), background], item => item.text);
	expect(noLive).toContain("命令影响（范围未知）");
	expect(noLive).toContain("本轮有 1 条命令仍在运行或状态未知，可能有未记录的影响");
	expect(noLive).not.toContain("条命令成功执行");

	const liveSucceeded = renderTranscript([message("prompt", "user"), background], item => item.text, {
		jobs: [
			{
				id: "job-bg",
				command: "long-running &",
				status: "succeeded",
				startedAt: 1,
				exitCode: 0,
			},
		],
	});
	expect(liveSucceeded).toContain("本轮有 1 条命令成功执行");
	expect(liveSucceeded).not.toContain("仍在运行或状态未知");

	const liveFailed = renderTranscript([message("prompt", "user"), background], item => item.text, {
		jobs: [
			{
				id: "job-bg",
				command: "long-running &",
				status: "failed",
				startedAt: 1,
				exitCode: 1,
			},
		],
	});
	expect(liveFailed).toContain("本轮有 1 条命令失败/超时，可能有未记录的影响");
});

test("running turns, failed results and pending calls cannot advertise a file change", () => {
	const file = { kind: "modified", path: "/workspace/file.txt", relativePath: "file.txt" } as const;
	const entries = [message("prompt", "user"), result("1:result", file)];
	expect(renderTranscript(entries, item => item.text, { showTrailingChanges: false })).not.toContain("本轮文件变更");
	expect(renderTranscript(entries, item => item.text)).toContain("本轮文件变更");
	expect(
		renderTranscript(
			[...entries.slice(0, 1), result("1:call:0", file), result("2:result", file, "failed")],
			item => item.text,
		),
	).not.toContain("本轮文件变更");
});

test("file summaries escape paths and diffs, and only offer preview for a trusted relative path in the current workspace", () => {
	const entries = [
		result("1:result", { kind: "added", path: '/workspace/a"b', relativePath: 'a"b', diff: "+<script>" }),
		result("2:result", { kind: "added", path: "/other/secret", relativePath: "../other/secret" }),
	];
	expect(renderTranscript(entries, item => item.text)).not.toContain("data-files-preview");
	const rendered = renderTranscript(entries, item => item.text, { fileActions: true, workspacePath: "/workspace" });
	expect(rendered).toContain('data-files-preview="a&quot;b"');
	expect(rendered).not.toContain('data-files-preview="../other/secret"');
	expect(rendered).toContain("+&lt;script&gt;");
	expect(rendered).not.toContain("<script>");
	expect(renderTranscript(entries, item => item.text, { fileActions: true, workspacePath: "/moved" })).not.toContain(
		"data-files-preview",
	);
});

test("main tasks and chat dispatches keep separate change cards while steering stays in the running task", () => {
	const entries: TranscriptEntry[] = [
		{ id: "main", role: "user", text: "主任务", at: 1, execution: { kind: "main", label: "主任务" } },
		result("1:result", { kind: "added", path: "/workspace/a.txt", relativePath: "a.txt" }),
		{ id: "steer", role: "user", text: "中途引导", at: 2, steering: true },
		result("2:result", { kind: "modified", path: "/workspace/a.txt", relativePath: "a.txt" }),
		result("3:result", { kind: "modified", path: "/workspace/d.txt", relativePath: "d.txt" }),
		{
			id: "work-one",
			role: "notice",
			text: "来自聊天窗的后台派单 · #aaaaaaa1",
			at: 3,
			execution: { kind: "chat-work", label: "聊天窗派单 #aaaaaaa1" },
		},
		result("4:result", { kind: "added", path: "/workspace/b.txt", relativePath: "b.txt" }),
		{
			id: "work-two",
			role: "notice",
			text: "来自聊天窗的后台派单 · #bbbbbbb2",
			at: 4,
			execution: { kind: "chat-work", label: "聊天窗派单 #bbbbbbb2" },
		},
		result("5:result", { kind: "added", path: "/workspace/c.txt", relativePath: "c.txt" }),
	];
	const rendered = renderTranscript(entries, item => item.text, {
		fileActions: true,
		workspacePath: "/workspace",
	});
	expect(rendered).not.toContain("本轮文件变更");
	const cards = rendered.match(/<summary>执行 [^<]+<\/summary>/g) ?? [];
	expect(cards).toHaveLength(3);
	expect(cards[0]).toContain("执行 1 · 主任务 · 文件变更 · 2 个");
	expect(cards[1]).toContain("执行 2 · 聊天窗派单 #aaaaaaa1 · 文件变更 · 1 个");
	expect(cards[2]).toContain("执行 3 · 聊天窗派单 #bbbbbbb2 · 文件变更 · 1 个");
	for (const path of ["a.txt", "b.txt", "c.txt", "d.txt"])
		expect(rendered.match(new RegExp(`<code>${path}</code>`, "g"))).toHaveLength(1);
	expect(rendered.indexOf("主任务")).toBeLessThan(rendered.indexOf("中途引导"));
	expect(rendered.indexOf("中途引导")).toBeLessThan(rendered.indexOf("执行 1"));
	expect(rendered.indexOf("执行 1")).toBeLessThan(rendered.indexOf("聊天窗派单 #aaaaaaa1"));
	expect(rendered.indexOf("执行 2")).toBeLessThan(rendered.indexOf("来自聊天窗的后台派单 · #bbbbbbb2"));
	expect(rendered.indexOf("来自聊天窗的后台派单 · #bbbbbbb2")).toBeLessThan(rendered.indexOf("执行 3"));
});

test("read-only windows keep restore visible but disabled", () => {
	const path = "/workspace/new.txt";
	const rendered = renderTranscript(
		[
			message("prompt", "user"),
			result("1:result", {
				kind: "added",
				path,
				relativePath: "new.txt",
				turn: "turn-a",
				changeId: "change-1",
				turnKind: "added",
				turnOperations: 1,
				turnDiff: "+first",
			}),
		],
		item => item.text,
		{ canRestore: false },
	);
	expect(rendered).toContain("差异与恢复");
	expect(rendered).toContain('disabled title="接管控制后可预览并恢复"');
});
