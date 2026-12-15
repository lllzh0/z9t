import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	describeRetryPlan,
	jobSummaries,
	MAX_ENTRY_CHARS,
	sessionSummaries,
	transcriptEntriesFromMessages,
} from "../src/gui/projection";
import type { Job } from "../src/processes/supervisor";

function messages(value: unknown[]): AgentMessage[] {
	return value as unknown as AgentMessage[];
}

function sessionInfo(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: `/sessions/${id}.jsonl`,
		id,
		cwd: "C:/workspace",
		created: new Date(1),
		modified: new Date(2),
		messageCount: 1,
		size: 10,
		firstMessage: `first message ${id}`,
		allMessagesText: "",
		...overrides,
	};
}

test("user text and images project without provider payloads", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "你好", timestamp: 10 },
			{
				role: "user",
				content: [
					{ type: "text", text: "看图" },
					{ type: "image", data: "BASE64", mimeType: "image/png" },
				],
				timestamp: 11,
			},
		]),
	);
	expect(entries).toEqual([
		{ id: "0:user", role: "user", text: "你好", at: 10, execution: { kind: "main", label: "主任务" } },
		{
			id: "1:user",
			role: "user",
			text: "看图\n[图片]",
			at: 11,
			execution: { kind: "main", label: "主任务" },
			images: [{ imageIndex: 0, mimeType: "image/png", available: true }],
		},
	]);
	expect(JSON.stringify(entries)).not.toContain("BASE64");
});

test("chat-window dispatches expose stable execution boundaries and steering stays in the running task", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "主任务", attribution: "user", timestamp: 1 },
			{
				role: "custom",
				customType: "my-agent.chat-work",
				display: true,
				attribution: "user",
				content: "来自聊天窗的后台任务",
				details: { chatWork: { id: "01a26cae-aaaa-bbbb-cccc", channelId: "main" } },
				timestamp: 2,
			},
			{ role: "user", content: "中途引导", steering: true, timestamp: 3 },
			{
				role: "custom",
				customType: "my-agent.chat-work",
				display: true,
				attribution: "user",
				content: "来自聊天窗的后台任务",
				details: { chatWork: { id: "01a26cae-dddd", channelId: "main" } },
				timestamp: 4,
			},
		]),
	);
	expect(entries[0]?.execution).toEqual({ kind: "main", label: "主任务" });
	expect(entries[1]).toMatchObject({
		role: "notice",
		text: "来自聊天窗的后台派单 · #bbbbcccc",
		execution: { kind: "chat-work", label: "聊天窗派单 #bbbbcccc" },
	});
	expect(entries[2]?.steering).toBe(true);
	expect(entries[2]?.execution).toBeUndefined();
	expect(entries[3]?.execution).toEqual({ kind: "chat-work", label: "聊天窗派单 #6caedddd" });
	expect(entries[1]?.execution?.label).not.toBe(entries[3]?.execution?.label);
});

test("assistant text and tool calls pair with tool results", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "run it", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "PRIVATE_REASONING" },
					{ type: "text", text: "我来执行。" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "file.txt" }],
				isError: false,
				timestamp: 3,
			},
		]),
	);
	expect(entries.map(entry => entry.role)).toEqual(["user", "assistant", "tool", "tool"]);
	expect(entries[2]?.tool).toEqual({ name: "bash", callId: "call-1", status: "succeeded" });
	expect(entries[3]).toMatchObject({
		text: "file.txt",
		tool: { name: "bash", callId: "call-1", status: "succeeded" },
	});
	expect(JSON.stringify(entries)).not.toContain("PRIVATE_REASONING");
	const liveCall = transcriptEntriesFromMessages(
		messages([{ role: "assistant", content: [{ type: "toolCall", id: "live", name: "bash" }], timestamp: 4 }]),
	);
	expect(liveCall[0]?.tool).toEqual({ name: "bash", callId: "live" });
});

test("the tool result links commands and edits to their actual outcomes", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "toolResult",
				toolCallId: "command",
				toolName: "bash",
				content: "完整的命令输出",
				isError: false,
				details: {
					job: {
						id: "job",
						command: "node --test tests/example.test.js",
						status: "failed",
						exitCode: 1,
						log: "TAP version 13\nnot ok 1 - validates placement\n# tests 1",
					},
				},
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "edit",
				toolName: "edit",
				content: "Successfully edited model.js",
				isError: false,
				details: { path: "/fixture/model.js", diff: "-old\n+new", oldText: "unrelated file content" },
				timestamp: 2,
			},
		]),
	);
	expect(entries[0]?.tool).toMatchObject({
		callId: "command",
		summary: "not ok 1 - validates placement",
		job: { id: "job", command: "node --test tests/example.test.js", status: "failed", exitCode: 1 },
	});
	expect(entries[1]?.tool?.path).toBe("/fixture/model.js");
	expect(entries[1]?.text).toContain("-old\n+new");
	expect(JSON.stringify(entries)).not.toContain("unrelated file content");
});

test("a failed tool result is marked failed on both the call and the result", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-2", name: "write", arguments: {} }],
				stopReason: "toolUse",
				timestamp: 1,
			},
			{ role: "toolResult", toolCallId: "call-2", toolName: "write", content: [], isError: true, timestamp: 2 },
		]),
	);
	expect(entries[0]?.tool?.status).toBe("failed");
	expect(entries[1]).toMatchObject({ error: true, tool: { name: "write", status: "failed" } });
});

test("assistant errors and developer messages surface as notices", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "developer", content: "SYSTEM_NOTE", timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "upstream exploded", timestamp: 2 },
		]),
	);
	expect(entries[0]).toMatchObject({ role: "notice", text: "SYSTEM_NOTE" });
	expect(entries[1]).toMatchObject({ role: "notice", error: true, text: "upstream exploded" });
});

test("synthetic users and custom messages keep their provenance visible", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "auto continue", synthetic: true, timestamp: 1 },
			{ role: "custom", customType: "goal-continuation", timestamp: 2 },
		]),
	);
	expect(entries[0]?.role).toBe("notice");
	expect(entries[1]).toEqual({ id: "1:custom", role: "custom", text: "[goal-continuation]", at: 2 });
});

test("oversized output is truncated and marked", () => {
	const entries = transcriptEntriesFromMessages(
		messages([{ role: "user", content: "x".repeat(MAX_ENTRY_CHARS + 10), timestamp: 1 }]),
	);
	expect(entries[0]?.truncated).toBe(true);
	expect(entries[0]?.text.length).toBeGreaterThanOrEqual(MAX_ENTRY_CHARS);
	expect(entries[0]?.text.endsWith("…（已截断）")).toBe(true);
});

test("empty messages do not create empty transcript entries", () => {
	expect(transcriptEntriesFromMessages(messages([{ role: "user", content: "   ", timestamp: 1 }]))).toEqual([]);
	expect(transcriptEntriesFromMessages(messages([{ role: "assistant", content: [], stopReason: "stop" }]))).toEqual(
		[],
	);
});

test("session summaries carry the preset key and active flag", () => {
	const summaries = sessionSummaries(
		[sessionInfo("a", { title: " Fix bug " }), sessionInfo("b", { title: undefined })],
		"default",
		"b",
	);
	expect(summaries[0]).toEqual({
		key: { presetId: "default", sessionId: "a" },
		title: "Fix bug",
		updatedAt: 2,
		active: false,
	});
	expect(summaries[1]?.title).toBe("first message b");
	expect(summaries[1]?.active).toBe(true);
});

test("job summaries normalize timestamps and drop null exit codes", () => {
	const jobs = [
		{
			id: "job-1",
			command: "bun test",
			cwd: "C:/workspace",
			status: "running",
			startedAt: "2026-11-09T00:00:00.000Z",
			log: "",
			dropped: 0,
		},
		{
			id: "job-2",
			command: "bun run check",
			cwd: "C:/workspace",
			status: "failed",
			exitCode: null,
			startedAt: "not-a-date",
			log: "",
			dropped: 0,
		},
	] satisfies Job[];
	const summaries = jobSummaries(jobs);
	expect(summaries[0]).toMatchObject({ id: "job-1", status: "running" });
	expect(summaries[0]?.exitCode).toBeUndefined();
	expect(summaries[0]?.startedAt).toBe(Date.parse("2026-11-09T00:00:00.000Z"));
	expect(summaries[1]).toMatchObject({ id: "job-2", startedAt: 0 });
	expect(summaries[1] && "exitCode" in summaries[1]).toBe(false);
});

test("skill prompts show and search the authored command without exposing the expanded body", () => {
	const input = messages([
		{
			role: "custom",
			customType: "skill-prompt",
			content: "PRIVATE_SKILL_BODY",
			attribution: "user",
			details: { prompt: "$browser-skill 帮我梳理接口" },
			timestamp: 1,
		},
		{
			role: "custom",
			customType: "skill-prompt",
			content: "PRIVATE_AUTOLOAD_BODY",
			attribution: "agent",
			details: { prompt: "PRIVATE_AUTOLOAD_COMMAND" },
			timestamp: 2,
		},
	]);
	for (const searchText of [false, true]) {
		const result = transcriptEntriesFromMessages(input, searchText);
		expect(result.filter(entry => entry.role === "user").map(entry => entry.text)).toEqual([
			"$browser-skill 帮我梳理接口",
		]);
		expect(JSON.stringify(result)).not.toContain("PRIVATE_");
	}
});

test("a 401 reply is classified as a credential failure with next-step recovery metadata", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "DEPLOY_APP", timestamp: 1 },
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "401 Unauthorized: invalid API key",
				timestamp: 2,
			},
		]),
	);
	expect(entries[1]).toMatchObject({
		role: "notice",
		error: true,
		recovery: {
			kind: "credential",
			delivery: "unconfirmed",
			retryable: true,
			completed: [],
			unknown: [],
			prompt: "DEPLOY_APP",
		},
	});
});

test("a rate-limited reply keeps its provider text and exposes retry", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "LONG_TASK", timestamp: 1 },
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "429 Too Many Requests: rate limit exceeded, retry later",
				timestamp: 2,
			},
		]),
	);
	expect(entries[1]?.recovery?.kind).toBe("rate-limit");
	expect(entries[1]?.recovery?.delivery).toBe("unconfirmed");
	expect(entries[1]?.text).toContain("429");
});

test("a stream disconnect after a completed write lists the side effect and marks delivery unconfirmed", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "WRITE_THEN_FAIL", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-write", name: "write", arguments: { path: "out.txt" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-write",
				toolName: "write",
				content: [{ type: "text", text: "wrote 12 bytes" }],
				timestamp: 3,
			},
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "fetch failed: socket hang up",
				timestamp: 4,
			},
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		kind: "network",
		delivery: "unconfirmed",
		completed: [{ name: "write", status: "succeeded" }],
		unknown: [],
	});
});

test("an interrupted tool call stays unknown so a retry cannot silently replay it", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "RUN_IT", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "rm data.txt" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [],
				stopReason: "aborted",
				errorMessage: "Interrupted by user",
				timestamp: 3,
			},
		]),
	);
	expect(entries.at(-1)).toMatchObject({
		text: "回答已停止",
		recovery: {
			kind: "cancelled",
			delivery: "unconfirmed",
			completed: [],
			unknown: [{ name: "bash" }],
		},
	});
});

test("an error without a provider message still becomes a recoverable notice", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "NO_MESSAGE", timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", timestamp: 2 },
		]),
	);
	expect(entries[1]).toMatchObject({ role: "notice", error: true, text: "模型请求失败（未返回原因）" });
	expect(entries[1]?.recovery?.retryable).toBe(true);
});

test("a restored process-exit result with an unknown outcome is not treated as completed", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "RESTORED_TURN", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-restored", name: "bash", arguments: { command: "rm out.txt" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-restored",
				toolName: "bash",
				content: [
					{
						type: "text",
						text: "Previous OMP process exited before this tool returned; its outcome is unknown.",
					},
				],
				isError: true,
				timestamp: 3,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "interrupted", timestamp: 4 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		kind: "cancelled",
		completed: [],
		unknown: [{ name: "bash" }],
	});
});

test("unknown calls are prioritized over completed operations when the recovery list is capped", () => {
	const calls = Array.from({ length: 30 }, (_, index) => ({
		type: "toolCall" as const,
		id: `call-${index}`,
		name: "read",
		arguments: {},
	}));
	const results = Array.from({ length: 30 }, (_, index) => ({
		role: "toolResult" as const,
		toolCallId: `call-${index}`,
		toolName: "read",
		content: [{ type: "text" as const, text: `ok-${index}` }],
		timestamp: 2,
	}));
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "MANY_CALLS", timestamp: 1 },
			{
				role: "assistant",
				content: [
					...calls,
					{ type: "toolCall", id: "call-unknown", name: "bash", arguments: { command: "sleep 1" } },
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			...results,
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "fetch failed", timestamp: 3 },
		]),
	);
	const recovery = entries.at(-1)?.recovery;
	expect(recovery?.completed).toHaveLength(24);
	expect(recovery?.unknown).toEqual([{ callId: "call-unknown", name: "bash", target: "sleep 1" }]);
	expect(recovery?.truncated).toBe(true);
});

test("the recovery prompt keeps the full long input separate from the clipped entry text", () => {
	const prompt = `LONG_PROMPT_${"x".repeat(12_000)}`;
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: prompt, timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized", timestamp: 2 },
		]),
	);
	expect(entries[0]?.truncated).toBe(true);
	expect(entries[0]?.text).toContain("…（已截断）");
	expect(entries[1]?.recovery?.prompt).toBe(prompt);
	expect(entries[1]?.recovery?.promptTruncated).toBeUndefined();
});

test("an interrupted tool result becomes a stopped reply with the call left unknown", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "INTERRUPTED_TOOL", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-interrupted", name: "bash", arguments: { command: "sleep 30" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-interrupted",
				toolName: "bash",
				content: [{ type: "text", text: "Interrupted by user" }],
				isError: true,
				timestamp: 3,
			},
		]),
	);
	expect(entries.at(-1)).toMatchObject({
		role: "notice",
		text: "回答已停止",
		recovery: {
			kind: "cancelled",
			delivery: "unconfirmed",
			completed: [],
			unknown: [{ name: "bash" }],
			prompt: "INTERRUPTED_TOOL",
		},
	});
});

test("a synthetic goal continuation is not offered as the recovery prompt", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "REAL_GOAL_OBJECTIVE", timestamp: 1 },
			{ role: "user", content: "Continue working on the goal.", synthetic: true, timestamp: 2 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "fetch failed", timestamp: 3 },
		]),
	);
	expect(entries.at(-1)?.recovery?.prompt).toBe("REAL_GOAL_OBJECTIVE");
});

test("a mid-session skill prompt is preferred over the earlier user prompt", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "FIRST_USER_PROMPT", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "stop", timestamp: 2 },
			{
				role: "custom",
				customType: "skill-prompt",
				content: "EXPANDED_SKILL_BODY",
				attribution: "user",
				details: { prompt: "$browser-skill 梳理接口" },
				timestamp: 3,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "timeout", timestamp: 4 },
		]),
	);
	expect(entries.at(-1)?.recovery?.prompt).toBe("$browser-skill 梳理接口");
});

test("a first-message skill prompt is offered when there is no user message", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "custom",
				customType: "skill-prompt",
				content: "EXPANDED_SKILL_BODY",
				attribution: "user",
				details: { prompt: "$first-skill 首次调用" },
				timestamp: 1,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized", timestamp: 2 },
		]),
	);
	expect(entries.at(-1)?.recovery?.prompt).toBe("$first-skill 首次调用");
});

test("prose containing interrupted words stays a completed operation", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "READ_PROSE", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-read", name: "read", arguments: { path: "notes.txt" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-read",
				toolName: "read",
				content: [
					{
						type: "text",
						text: "The run was uninterrupted; no job was aborted or cancelled and no stream was interrupted.",
					},
				],
				isError: false,
				timestamp: 3,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "timeout", timestamp: 4 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		completed: [{ name: "read", status: "succeeded" }],
		unknown: [],
	});
});

test("image-only prompt content is flagged instead of restored as a placeholder", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "user",
				content: [
					{ type: "text", text: "看图调整布局" },
					{ type: "image", data: "BASE64" },
				],
				timestamp: 1,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "timeout", timestamp: 2 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		prompt: "看图调整布局",
		promptHasImages: true,
	});
	expect(entries.at(-1)?.recovery?.prompt).not.toContain("[图片]");
});

test("parallel interrupted results produce one stopped card and it is the last result", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "PARALLEL_INTERRUPT", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call-a", name: "bash", arguments: { command: "sleep 30" } },
					{ type: "toolCall", id: "call-b", name: "bash", arguments: { command: "sleep 30" } },
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-a",
				toolName: "bash",
				content: [{ type: "text", text: "Interrupted by user" }],
				isError: true,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "call-b",
				toolName: "bash",
				content: [{ type: "text", text: "Interrupted by user" }],
				isError: true,
				timestamp: 4,
			},
		]),
	);
	const stopped = entries.filter(entry => entry.id.endsWith(":stopped"));
	expect(stopped).toHaveLength(1);
	expect(stopped[0]?.recovery?.unknown.map(item => item.name)).toEqual(["bash", "bash"]);
});

test("same-millisecond failures with different text keep distinct recovery keys", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "TWO_FAILURES", timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "aaaa", timestamp: 5 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "bbbb", timestamp: 5 },
		]),
	);
	const keys = entries.filter(entry => entry.recovery).map(entry => entry.recovery?.key);
	expect(keys).toHaveLength(2);
	expect(keys[0]).not.toBe(keys[1]);
	expect(keys[0]).toBeTruthy();
});

test("an image-only first prompt is a recovery state, not a missing prompt", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: [{ type: "image", data: "BASE64" }], timestamp: 1 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "401 Unauthorized", timestamp: 2 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		prompt: "",
		promptHasImages: true,
	});
	expect(entries.at(-1)?.recovery?.prompt).not.toContain("[图片]");
});

test("an image-only mid-session prompt does not fall back to the earlier text turn", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "EARLIER_TEXT_TURN", timestamp: 1 },
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 2 },
			{ role: "user", content: [{ type: "image", data: "BASE64" }], timestamp: 3 },
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "timeout", timestamp: 4 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		prompt: "",
		promptHasImages: true,
	});
});

test("a started-then-interrupted structured result is unknown, not failed", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "INTERRUPTED_STARTED", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-started", name: "bash", arguments: { command: "sleep 5" } }],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-started",
				toolName: "bash",
				content: [{ type: "text", text: "Skipped due to an interrupt; inspect before retrying." }],
				details: { __interrupted: true, source: "interrupt_skipped", execution: "started" },
				isError: true,
				timestamp: 3,
			},
			{ role: "assistant", content: [], stopReason: "aborted", errorMessage: "Interrupted by user", timestamp: 4 },
		]),
	);
	expect(entries.at(-1)?.recovery).toMatchObject({
		completed: [],
		unknown: [{ name: "bash" }],
	});
});

test("malformed image blocks do not shift the shared image index", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{
				role: "user",
				content: [
					{ type: "image" },
					{ type: "image", data: "" },
					{ type: "image", data: "", mimeType: "image/png" },
					{ type: "image", data: "AAA", mimeType: "image/png" },
				],
				timestamp: 3,
			},
		]),
	);
	expect(entries[0]?.images).toMatchObject([
		{ imageIndex: 0, mimeType: "image/png", available: false },
		{ imageIndex: 1, mimeType: "image/png", available: true },
	]);
});

/** One long turn: a prompt at index 0, tool pairs, then a failed assistant reply. */
function longTurn(totalMessages: number): AgentMessage[] {
	const model = {
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "deepseek-v4.1-flash",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const out: AgentMessage[] = [{ role: "user", content: "ORIGINAL_LONG_REQUIREMENT", timestamp: 1 } as AgentMessage];
	let call = 0;
	while (out.length < totalMessages - 1) {
		if ((totalMessages - 1 - out.length) % 2 === 1) {
			out.push({
				role: "developer",
				content: [{ type: "text", text: `notice ${out.length}` }],
				timestamp: 2,
			} as AgentMessage);
			continue;
		}
		out.push({
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: `call-${call}`,
					name: "read",
					arguments: { path: `file-${call}.txt` },
				},
			],
			stopReason: "toolUse",
			...model,
			timestamp: 3 + call * 2,
		} as AgentMessage);
		out.push({
			role: "toolResult",
			toolCallId: `call-${call}`,
			toolName: "read",
			content: [{ type: "text", text: `result ${call}` }],
			timestamp: 4 + call * 2,
		} as AgentMessage);
		call++;
	}
	out.push({
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "network interrupted before the reply",
		...model,
		timestamp: 10_000,
	} as AgentMessage);
	return out;
}

test("recovery identity is computed before the live 100-message trim at every boundary", () => {
	for (const total of [99, 100, 101, 102, 150]) {
		const all = longTurn(total);
		expect(all).toHaveLength(total);
		const full = transcriptEntriesFromMessages(all);
		const fullRecovery = full.findLast(entry => entry.recovery)?.recovery;
		expect(fullRecovery?.prompt).toBe("ORIGINAL_LONG_REQUIREMENT");
		expect(fullRecovery?.key).toBeDefined();

		const offset = Math.max(0, all.length - 100);
		const live = transcriptEntriesFromMessages(all.slice(offset), false, undefined, {
			recovery: { messages: all, offset },
		});
		const liveRecovery = live.findLast(entry => entry.recovery)?.recovery;
		expect(liveRecovery?.prompt, `prompt at ${total} messages`).toBe("ORIGINAL_LONG_REQUIREMENT");
		expect(liveRecovery?.key, `key at ${total} messages`).toBe(fullRecovery?.key);
	}
});

test("a recovery operation names the failed call and its display target for the replay plan", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "WRITE_AND_FAIL", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call-write", name: "write", arguments: { path: "src/report.md" } },
					{ type: "toolCall", id: "call-bash", name: "bash", arguments: { command: "npm test" } },
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-write",
				toolName: "write",
				content: [{ type: "text", text: "disk full" }],
				isError: true,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "call-bash",
				toolName: "bash",
				content: [{ type: "text", text: "exit 1" }],
				isError: true,
				timestamp: 4,
			},
			{
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "the next request failed",
				timestamp: 5,
			},
		]),
	);
	expect(entries.at(-1)?.recovery?.completed).toEqual([
		{
			callId: "call-write",
			name: "write",
			status: "failed",
			target: "src/report.md",
			summary: "disk full",
		},
		{
			callId: "call-bash",
			name: "bash",
			status: "failed",
			target: "npm test",
			summary: "exit 1",
		},
	]);
});

test("recovery targets redact credentials from commands and URLs", () => {
	const entries = transcriptEntriesFromMessages(
		messages([
			{ role: "user", content: "REDACT_TARGETS", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call-bash",
						name: "bash",
						arguments: { command: "curl -H 'Authorization: Bearer sk-live-secret-123456' https://example.test" },
					},
					{
						type: "toolCall",
						id: "call-browser",
						name: "browser",
						arguments: { url: "https://example.test/?access_token=sk-live-secret-654321" },
					},
					{
						type: "toolCall",
						id: "call-basic",
						name: "bash",
						arguments: {
							command:
								"curl -H 'Authorization: Basic dXNlcjpwYXNz' 'https://example.test/?token=plain-token-value&password=hunter2'",
						},
					},
				],
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call-bash",
				toolName: "bash",
				content: [{ type: "text", text: "unauthorized" }],
				isError: true,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "call-browser",
				toolName: "browser",
				content: [{ type: "text", text: "unauthorized" }],
				isError: true,
				timestamp: 4,
			},
			{
				role: "toolResult",
				toolCallId: "call-basic",
				toolName: "bash",
				content: [{ type: "text", text: "unauthorized" }],
				isError: true,
				timestamp: 4,
			},
			{ role: "assistant", content: [], stopReason: "error", errorMessage: "network", timestamp: 5 },
		]),
	);
	const completed = entries.at(-1)?.recovery?.completed ?? [];
	expect(completed).toHaveLength(3);
	for (const item of completed) {
		expect(item.target).toContain("[REDACTED]");
		expect(item.target).not.toContain("sk-live-secret-");
		expect(item.target).not.toContain("plain-token-value");
		expect(item.target).not.toContain("hunter2");
		expect(item.target).not.toContain("dXNlcjpwYXNz");
	}
});

test("a long turn exposes only the actual replay batch with its redacted target and last outcome", () => {
	const history = messages([
		{ role: "user", content: "long task" },
		...Array.from({ length: 26 }, (_, i) => [
			{
				role: "assistant",
				content: [{ type: "toolCall", name: "read", id: String(i), arguments: { path: "skip-" + i } }],
			},
			{ role: "toolResult", toolCallId: String(i), toolName: "read", content: [{ type: "text", text: "ok" }] },
		]).flat(),
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "late",
					name: "fetch",
					arguments: { url: "https://example.test/file?token=private" },
				},
			],
		},
		{
			role: "toolResult",
			toolCallId: "late",
			toolName: "fetch",
			isError: true,
			content: [{ type: "text", text: "request failed" }],
		},
	]);
	const { calls } = describeRetryPlan(history, {
		mode: "replay",
		retryable: true,
		calls: [{ callId: "late", name: "fetch" }],
	});
	expect(calls).toHaveLength(1);
	expect(calls[0]?.target).toContain("example.test/file");
	expect(calls[0]?.target).not.toContain("private");
	expect(calls[0]?.lastResult).toBe("request failed");
});

test("a replay confirmation shows later command lines and flags clipped targets", () => {
	const target = (command: string) =>
		describeRetryPlan(
			messages([
				{ role: "assistant", content: [{ type: "toolCall", id: "cmd", name: "bash", arguments: { command } }] },
			]),
			{ mode: "replay", retryable: true, calls: [{ callId: "cmd", name: "bash" }] },
		).calls[0]?.target;
	expect(target("cd docs\nprintf draft > report.md")).toContain("report.md");
	expect(target("cd docs\n" + "x".repeat(300))).toContain("…");
});
