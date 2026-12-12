import { expect, test } from "bun:test";
import { boundPreview, changePreview } from "../src/changes/preview";
import { chooseApproval, formatApproval, formatApprovalBody } from "../src/tui/operation-preview";
import { formatCommandResult } from "../src/tui/command-result";
import type { Job } from "../src/processes/supervisor";

test("approval preview states the escalation risk or that manual mode skipped review", () => {
	const escalated = formatApproval({
		tool: "bash",
		kind: "execute",
		target: "npm i -g tool",
		parameters: { timeoutMs: 10_000 },
		review: { decision: "ask", risk: "high", reason: "安装全局依赖会修改系统环境" },
	});
	expect(escalated).toContain("自动审核 · 风险高：安装全局依赖会修改系统环境");
	expect(escalated).toContain("运行命令");
	const manual = formatApproval({ tool: "bash", kind: "execute", target: "pwd", parameters: {} });
	expect(manual).toContain("手动授权：没有运行自动审核");
});

test("edit approval shows removed and added lines without turning the preview into a grant", () => {
	const request = {
		tool: "edit",
		kind: "write" as const,
		target: "/work/example.ts",
		parameters: { before: "old\n", after: "new\n", replaceAll: true, editsHash: "unchanged-binding" },
	};
	const original = structuredClone(request);
	const text = formatApproval(request);
	expect(text).toContain("-old");
	expect(text).toContain("+new");
	expect(text).toContain("全部匹配");
	expect(text).not.toContain("editsHash");
	expect(request).toEqual(original);
});

test("long replacement and new-file previews disclose incomplete coverage", () => {
	const edit = formatApproval({
		tool: "edit",
		kind: "write",
		target: "file",
		parameters: {
			before: "before",
			after: "after",
			previewTruncated: true,
		},
	});
	expect(edit).toContain("仅展示部分");
	const write = formatApproval({
		tool: "write",
		kind: "write",
		target: "new.txt",
		parameters: {
			preview: "line\n".repeat(200),
			previewTruncated: true,
		},
	});
	expect(write).toContain("不代表完整文件差异");
	expect(write).toContain("写入内容已截断");
	// The detail keeps both ends now; it no longer silently cuts at the head.
	expect(write).toContain("line");
	expect(write.split("\n").length).toBeLessThanOrEqual(401);
});

test("the paged detail keeps the complete command even when the header wraps", () => {
	const command = `printf '%s' '${"x".repeat(300)}'`;
	const body = formatApprovalBody({ tool: "bash", kind: "execute", target: command, parameters: {} });
	expect(body).toContain(command);
});

test("approval detail keeps the full automatic review reason", () => {
	const reason =
		"自动审核认为这次写入会修改发布配置，目标位于受保护的部署目录；请核对具体目标和本次影响范围，确认无误后再批准。";
	const body = formatApprovalBody({
		tool: "write",
		kind: "write",
		target: "deploy/config.json",
		parameters: changePreview("deploy/config.json", "old\n", "new\n"),
		review: { decision: "ask", risk: "high", reason },
	});
	expect(body).toContain(reason);
	expect(body).toContain("审核：自动审核 · 风险高");
});

test("bounded previews stay inside the byte cap and never invent a line range", () => {
	const huge = "x".repeat(40_000);
	const single = boundPreview(huge, 100, 32_000);
	expect(Buffer.byteLength(single.content)).toBeLessThanOrEqual(32_000);
	expect(single.content).toContain("内容过长");
	expect(single.content).not.toContain("第 2–1");
	const kept = single.content.split("\n…（")[0]!;
	expect(kept.startsWith("x")).toBe(true);
	expect(kept.endsWith("x")).toBe(true);

	const command = `echo ${"y".repeat(40_000)}`;
	const body = formatApprovalBody({ tool: "bash", kind: "execute", target: command, parameters: {} });
	expect(Buffer.byteLength(body)).toBeLessThanOrEqual(32_000);
	expect(body).not.toContain("第 2–1");
	expect(body).toContain("内容过长");
});

test("line-bounded previews report the omitted range from the final head and tail", () => {
	const text = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
	const bounded = boundPreview(text, 5, 200);
	expect(Buffer.byteLength(bounded.content)).toBeLessThanOrEqual(200);
	expect(bounded.content).toContain("line 1\n");
	expect(bounded.content).toContain("line 10");
	expect(bounded.content).toContain("第 4–9 行未显示，共 10 行");
	expect(bounded.omitted).toEqual({ from: 4, to: 9 });
	expect(bounded.shownLines).toBe(4);
});

test("bounded previews keep the first and last line and name the hidden range", () => {
	const content = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
	const preview = changePreview("/work/huge.txt", null, content);
	expect(preview.previewTruncated).toBe(true);
	const body = formatApprovalBody({ tool: "write", kind: "write", target: "/work/huge.txt", parameters: preview });
	expect(body).toContain("+line 1\n");
	expect(body).toContain("+line 400");
	expect(body).toMatch(/第 \d+–\d+ 行未显示，共 \d+ 行；已保留首尾/);
});

test("collapsed command output exposes nonzero exit and bounded logs while preserving the result", () => {
	const job: Job = {
		id: "job-1",
		command: "test",
		cwd: "/work",
		status: "failed",
		exitCode: 2,
		startedAt: "2026-10-28",
		log: "assertion failed\n".repeat(20),
		dropped: 100,
	};
	const original = structuredClone(job);
	const collapsed = formatCommandResult(job);
	expect(collapsed).toContain("失败 · 退出码 2");
	expect(collapsed).toContain("assertion failed");
	expect(collapsed).toContain("预览已截断");
	expect(collapsed).toContain("较早输出已淘汰");
	expect(formatCommandResult(job, true)).not.toContain("预览已截断");
	expect(job).toEqual(original);
});

test("running and cancelled commands never manufacture a successful exit code", () => {
	const job: Job = {
		id: "pending",
		command: "wait",
		cwd: "/work",
		status: "running",
		startedAt: "now",
		log: "",
		dropped: 0,
	};
	expect(formatCommandResult(job)).toContain("运行中 · 退出码 未取得");
	expect(formatCommandResult({ ...job, status: "cancelled", exitCode: null })).toContain("已取消 · 退出码 未取得");
});

test("dismissing the approval dialog returns a denial without aborting the task", async () => {
	const request = { tool: "edit", kind: "write" as const, target: "file", parameters: { before: "a", after: "b" } };
	let detailShown = 0;
	const denial = await chooseApproval(request, async (_request, body, onPhase) => {
		onPhase("detail");
		detailShown++;
		expect(body).toContain("-a");
		expect(body).toContain("+b");
		onPhase("confirm");
		return undefined;
	});
	expect(detailShown).toBe(1);
	expect(denial).toBe("deny");
});

test("only deliberate allow choices become grants; review still means no decision", async () => {
	const request = { tool: "write", kind: "write" as const, target: "file", parameters: {} };
	expect(await chooseApproval(request, async () => "review")).toBe("deny");
	expect(await chooseApproval(request, async () => "once")).toBe("once");
	expect(await chooseApproval(request, async () => "session")).toBe("session");
	expect(await chooseApproval(request, async () => "deny")).toBe("deny");
});

test("approval details strip terminal escapes before masking visible credentials", () => {
	const text = formatApproval({
		tool: "write",
		kind: "write",
		target: "file.txt",
		parameters: {
			previewKind: "create",
			diff: "+sk-\x1b[31mFAKE_ONLY\tvalue\x1b[2J",
			addedLines: 1,
			removedLines: 0,
		},
	});
	expect(text).toContain("[REDACTED]");
	expect(text).not.toContain("FAKE_ONLY");
	expect(text).not.toMatch(/[\x1b\t]/);
});
