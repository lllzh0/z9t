import { expect, test } from "bun:test";
import type { AgentMessage, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { renderTranscript } from "../../workflow-web/src/transcript-tools";
import { transcriptEntriesFromMessages } from "../src/gui/projection";
import { HOST_TEST_TIMEOUT } from "./helpers";
import { toolFixture } from "./tool-fixture";

function fileChange(toolName: string, output: AgentToolResult<unknown>) {
	return transcriptEntriesFromMessages([
		{ role: "toolResult", toolName, toolCallId: "change", timestamp: 1, isError: false, ...output },
	])[0]?.tool?.fileChange;
}

test(
	"write, edit and report results project observed file changes and skip identical writes",
	async () => {
		const f = await toolFixture();
		try {
			const path = "notes.txt";
			const created = await f.run("write", { path, content: "before\n" });
			expect(fileChange("write", created)).toMatchObject({ kind: "added", relativePath: path });
			const same = await f.run("write", { path, content: "before\n" });
			expect(fileChange("write", same)).toBeUndefined();
			const edited = await f.run("edit", { path, old_string: "before", new_string: "after" });
			expect(fileChange("edit", edited)).toMatchObject({ kind: "modified", relativePath: path });
			expect(fileChange("edit", edited)?.diff).toContain("-before\n+after");
			const report = await f.run("write_report", {
				path: "report.md",
				claims: [{ text: "An inference", sourceIds: [], inference: true }],
			});
			expect(fileChange("write_report", report)).toMatchObject({ kind: "added", relativePath: "report.md" });
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"only a confirmed pre-write denial suppresses the missing-record warning, even with identical error text",
	async () => {
		const f = await toolFixture();
		try {
			f.policy.setApprover(async () => ({ decision: "deny", reason: "保留原文件" }));
			const output = await f.run("write", { path: "denied.txt", content: "never written" });
			expect(output.isError).toBe(true);
			expect(await Bun.file(`${f.cwd}/denied.txt`).exists()).toBe(false);
			const denied = {
				role: "toolResult" as const,
				toolName: "write",
				toolCallId: "denied",
				timestamp: 1,
				...output,
				isError: true,
			};
			const entries = transcriptEntriesFromMessages([denied]);
			const rendered = renderTranscript(entries, entry => entry.text);
			expect(rendered).toContain("拒绝，未执行");
			expect(rendered).toContain("保留原文件");
			expect(rendered).not.toContain("未核实");
			const unknown = transcriptEntriesFromMessages([{ ...denied, details: {} }]);
			expect(renderTranscript(unknown, entry => entry.text)).toContain("未核实：1 项");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a journal closed while a write finishes does not turn the successful write into an error",
	async () => {
		const f = await toolFixture();
		try {
			const journal = f.state.journal;
			const original = journal.turnChanges.bind(journal);
			let raced = false;
			journal.turnChanges = turn => {
				if (!raced) {
					raced = true;
					// close() marks the journal closed before its queue drains, exactly
					// like a shutdown during the write. turnChanges then throws even
					// though the change was already appended.
					void journal.close();
					return original(turn);
				}
				return original(turn);
			};
			const written = await f.run("write", { path: "race.txt", content: "done\n" });
			expect(raced).toBe(true);
			expect(written.isError).not.toBe(true);
			expect(await Bun.file(`${f.cwd}/race.txt`).text()).toBe("done\n");
			// The whole-turn projection falls back to this single recorded change.
			expect(fileChange("write", written)).toMatchObject({
				kind: "added",
				relativePath: "race.txt",
				turnOperations: 1,
			});
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("file change projection suppresses failed claims and removes credentials from successful diffs", () => {
	const details = {
		fileChange: {
			kind: "modified",
			path: "/work/notes.txt",
			relativePath: "notes.txt",
			diff: "+Bearer fixture-secret",
		},
	};
	expect(fileChange("write", { content: [], details, isError: true })).toBeUndefined();
	expect(fileChange("bash", { content: [], details })).toBeUndefined();
	expect(fileChange("write", { content: [], details })?.diff).toBe("+[REDACTED]");
});

function writeResult(callId: string, path: string, timestamp: number): AgentMessage {
	return {
		role: "toolResult",
		toolName: "write",
		toolCallId: callId,
		content: [{ type: "text", text: `Wrote ${path}` }],
		isError: false,
		timestamp,
		details: {
			path,
			resolvedPath: path,
			fileChange: { kind: "added", path, relativePath: path.replace("/work/", "") },
		},
	} as unknown as AgentMessage;
}

test("real messages group changes per main task and chat dispatch without merging or double counting", () => {
	const entries = transcriptEntriesFromMessages(
		[
			{ role: "user", content: "主任务", attribution: "user", timestamp: 1 },
			writeResult("a", "/work/a.txt", 2),
			{ role: "user", content: "中途引导", steering: true, timestamp: 3 },
			writeResult("a2", "/work/a.txt", 4),
			{
				role: "custom",
				customType: "my-agent.chat-work",
				display: true,
				attribution: "user",
				content: "来自聊天窗的后台任务",
				details: { chatWork: { id: "0190-1111-2222-3333", channelId: "main" } },
				timestamp: 5,
			},
			writeResult("b", "/work/b.txt", 6),
			{
				role: "custom",
				customType: "my-agent.chat-work",
				display: true,
				attribution: "user",
				content: "来自聊天窗的后台任务",
				details: { chatWork: { id: "0190-4444-5555-6666", channelId: "main" } },
				timestamp: 7,
			},
			writeResult("c", "/work/c.txt", 8),
		] as unknown as AgentMessage[],
	);
	const rendered = renderTranscript(entries, entry => entry.text, {
		fileActions: true,
		workspacePath: "/work",
	});
	const summaries = rendered.match(/<summary>执行 [^<]+<\/summary>/g) ?? [];
	expect(summaries).toEqual([
		"<summary>执行 1 · 主任务 · 文件变更 · 1 个</summary>",
		"<summary>执行 2 · 聊天窗派单 #22223333 · 文件变更 · 1 个</summary>",
		"<summary>执行 3 · 聊天窗派单 #55556666 · 文件变更 · 1 个</summary>",
	]);
	for (const path of ["a.txt", "b.txt", "c.txt"])
		expect(rendered.match(new RegExp(`<code>${path}</code>`, "g"))).toHaveLength(1);
	expect(rendered).not.toContain("本轮文件变更");
});
