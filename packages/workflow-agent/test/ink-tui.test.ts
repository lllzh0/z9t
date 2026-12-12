import { beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TUI, visibleWidth } from "@oh-my-pi/pi-tui";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { changePreview } from "../src/changes/preview";
import type { Request } from "../src/policy/policy";
import { InkApproval } from "../src/tui/ink-approval";
import { InkLayout } from "../src/tui/ink-layout";
import { InkPicker } from "../src/tui/ink-picker";
import { approvalHint, historyHeader, taskStatus } from "../src/tui/ink-shell";
import { formatApprovalBody } from "../src/tui/operation-preview";
import { productCommandCatalog, showProductData } from "../src/tui/commands";
import { SessionDrafts } from "../src/tui/session-drafts";

beforeAll(() => initTheme());

test("picker filters by description, clamps selection after search and cancels without choosing", () => {
	const selected: (string | undefined)[] = [];
	const picker = new InkPicker(
		"操作",
		[
			{ value: "model", label: "模型", description: "连接设置" },
			{ value: "diff", label: "差异", description: "文件修改" },
		],
		value => selected.push(value),
		() => 14,
	);
	picker.handleInput("\x1b[B");
	picker.handleInput("连接");
	picker.handleInput("\r");
	expect(selected).toEqual(["model"]);
	picker.handleInput("不存在");
	picker.handleInput("\r");
	expect(selected).toEqual(["model"]);
	picker.handleInput("\x1b");
	expect(selected).toEqual(["model", undefined]);
});

test("picker keeps keyboard selection visible in a short terminal and bounds Chinese labels", () => {
	const picker = new InkPicker(
		"技能",
		Array.from({ length: 20 }, (_, n) => ({ value: String(n), label: `技能-${n}很长的中文名称` })),
		() => {},
		() => 12,
	);
	for (let n = 0; n < 19; n++) picker.handleInput("\x1b[B");
	const rows = picker.render(24);
	expect(rows.some(row => Bun.stripANSI(row).includes("技能-19"))).toBe(true);
	expect(rows.every(row => visibleWidth(row) <= 24)).toBe(true);
	expect(rows.length).toBeLessThanOrEqual(12);
});

test("workspace layout hides the rail at narrow widths and strips control codes from status data", () => {
	const layout = new InkLayout(() => ({
		workspace: "项目\n坏标题\x1b[31m",
		session: "讨论",
		model: "demo",
		status: "就绪",
		permission: "手动",
		trace: false,
		sessions: ["旧会话"],
		skills: ["brainstorming"],
		tools: 7,
		queued: 0,
	}));
	for (const columns of [120, 80, 32]) {
		const viewport = { columns, rows: 24 };
		const insets = layout.measure(viewport);
		const result = layout.render(viewport, ["正文"], insets);
		expect(result.every(row => visibleWidth(row) <= columns && !row.includes("\n"))).toBe(true);
		expect(result.join("\n")).not.toContain("\x1b[31m");
		expect(result.join("\n").includes("brainstorming")).toBe(columns >= 100);
	}
});

test("running tasks keep the stop/steer/queue hint visible in the layout rail and header", () => {
	const base = {
		workspace: "项目",
		session: "讨论",
		model: "demo",
		status: "执行中",
		permission: "完整授权（无沙箱） · 仅本会话",
		fullAccess: true,
		trace: false,
		sessions: [],
		skills: [],
		tools: 3,
		queued: 0,
	};
	const layout = new InkLayout(() => ({
		...base,
		runHint: "Esc 停止（立即中止） · Enter 引导（下一次可接收步骤） · Ctrl+Q 排队（当前任务结束后）",
	}));
	const viewport = { columns: 120, rows: 24 };
	const lines = layout.render(viewport, ["正文"], layout.measure(viewport));
	const text = Bun.stripANSI(lines.join("\n"));
	expect(text).toContain("停止（立即中止）");
	expect(text).toContain("引导（下一次可接收步骤）");
	expect(text).toContain("排队（当前任务结束后）");
	expect(text).toContain("完整授权（无沙箱）");
	// Without a run hint the separator returns; the rail must not leak a stale hint.
	const idle = new InkLayout(() => base);
	const idleText = Bun.stripANSI(
		idle.render(viewport, ["正文"], idle.measure(viewport)).join("\n"),
	);
	expect(idleText).not.toContain("下一次可接收步骤");
});

test("session drafts restore text, pasted atoms and images after switching, including committed UI failures", async () => {
	const tui = new TUI(new VirtualTerminal());
	const editor = new CustomEditor(tui);
	let session = "a";
	const drafts = new SessionDrafts(
		() => editor,
		() => session,
		tui,
	);
	editor.insertAtom("[Text #1]", "一段较长的草稿内容");
	editor.pendingImages = [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }];
	await drafts.switch(async () => {
		session = "b";
		editor.clearDraft();
	});
	expect(editor.getText()).toBe("");
	expect(editor.pendingImages).toHaveLength(0);
	editor.setText("B 的草稿");
	await expect(
		drafts.switch(async () => {
			session = "a";
			editor.clearDraft();
			throw new Error("refresh failed");
		}),
	).rejects.toThrow("refresh failed");
	expect(editor.getExpandedText()).toContain("一段较长的草稿内容");
	expect(editor.pendingImages[0]?.data).toBe("aGVsbG8=");
	await expect(
		drafts.switch(async () => {
			editor.clearDraft();
			throw new Error("not switched");
		}),
	).rejects.toThrow("not switched");
	expect(editor.getExpandedText()).toContain("一段较长的草稿内容");
	await drafts.switch(async () => {
		session = "b";
		editor.clearDraft();
	});
	expect(editor.getText()).toBe("B 的草稿");
});

test("session transition does not display keys that a later draft restore would erase", async () => {
	const tui = new TUI(new VirtualTerminal());
	const editor = new CustomEditor(tui);
	tui.setFocus(editor);
	editor.setText("原草稿");
	const reported: boolean[] = [];
	const drafts = new SessionDrafts(
		() => editor,
		() => "a",
		tui,
		discarded => reported.push(discarded),
	);
	const pause = Promise.withResolvers<void>();
	const switching = drafts.switch(() => pause.promise);
	tui.injectDebugInput("切换中新增内容");
	expect(editor.getText()).toBe("原草稿");
	pause.resolve();
	await switching;
	expect(reported).toEqual([true]);
	tui.injectDebugInput("已就绪");
	expect(editor.getText()).toBe("原草稿已就绪");
});

const APPROVAL_TARGET =
	"/work/projects/z9t/packages/workflow-agent/src/tui/approval-target-file-with-a-very-long-name.ts";

function approvalRequest(
	parameters: Record<string, unknown>,
	tool = "write",
	kind: Request["kind"] = "write",
): Request {
	return { tool, kind, target: APPROVAL_TARGET, parameters };
}

function approvalScreen(
	request: Request,
	columns: number,
	rows: number,
	done: (choice: string | undefined) => void = () => {},
	phases: string[] = [],
): InkApproval {
	const ink = new InkApproval(
		request,
		formatApprovalBody(request),
		done,
		() => Math.max(5, rows - 2),
		phase => phases.push(phase),
	);
	ink.render(columns);
	return ink;
}

test("approval header keeps action, exact target and impact visible at 60x14, 80x24 and wide", () => {
	const create = approvalRequest(changePreview(APPROVAL_TARGET, null, `${"created line\n".repeat(99)}created line`));
	const overwrite = approvalRequest(changePreview(APPROVAL_TARGET, "old\n", "new\n"));
	const replace = {
		...approvalRequest({ ...changePreview(APPROVAL_TARGET, "old", "new", true), replaceAll: true }, "edit"),
	};
	const cases = [
		{ action: "创建新文件", impact: "新增 100 行", request: create },
		{ action: "覆盖现有文件", impact: "文件 4 字节 → 4 字节", request: overwrite },
		{ action: "替换全部匹配", impact: "替换全部匹配", request: replace },
		{
			action: "运行命令",
			impact: "超时 2 分钟",
			request: approvalRequest({ timeoutMs: 120_000 }, "bash", "execute"),
		},
	];
	for (const { columns, rows } of [
		{ columns: 60, rows: 14 },
		{ columns: 80, rows: 24 },
		{ columns: 140, rows: 30 },
	]) {
		for (const item of cases) {
			const done: (string | undefined)[] = [];
			const ink = approvalScreen(item.request, columns, rows, value => done.push(value));
			const rendered = ink.render(columns);
			const text = rendered.map(row => Bun.stripANSI(row)).join("\n");
			expect(text).toContain(item.action);
			expect(text.replace(/\s+/g, "")).toContain(APPROVAL_TARGET.replace(/\s+/g, ""));
			expect(text).toContain(item.impact);
			expect(text).toContain("› 查看修改详情");
			expect(text).not.toContain("› 仅本次允许");
			expect(text).toContain("Esc 拒绝本次");
			expect(rendered.every(row => visibleWidth(row) <= columns)).toBe(true);
			expect(rendered.length).toBeLessThanOrEqual(rows - 2);
			expect(done).toEqual([]);
		}
	}
});

test("first Enter opens read-only detail, approval needs deliberate navigation, Esc denies only this request", () => {
	const request = approvalRequest(changePreview(APPROVAL_TARGET, "before", "after", true), "edit");
	const decisions: (string | undefined)[] = [];
	const phases: string[] = [];
	const ink = approvalScreen(request, 80, 24, value => decisions.push(value), phases);
	ink.handleInput("\r");
	expect(decisions).toEqual([]);
	expect(phases).toEqual(["detail"]);
	const detail = Bun.stripANSI(ink.render(80).join("\n"));
	expect(detail).toContain("修改详情 · 只读 · 仍未批准");
	expect(detail).toContain("匹配片段差异");
	ink.handleInput("\x1b[6~");
	expect(Bun.stripANSI(ink.render(80).join("\n"))).toContain("-before");
	ink.handleInput("\x1b[6~");
	expect(Bun.stripANSI(ink.render(80).join("\n"))).toContain("+after");
	ink.handleInput("\x1b");
	expect(decisions).toEqual([]);
	expect(phases).toEqual(["detail", "confirm"]);
	// Allowing is only reachable after an explicit arrow press.
	ink.handleInput("\x1b[B");
	ink.handleInput("\r");
	expect(decisions).toEqual(["once"]);

	const denied: (string | undefined)[] = [];
	const denyInk = approvalScreen(request, 80, 24, value => denied.push(value));
	denyInk.handleInput("\x1b");
	expect(denied).toEqual(["deny"]);
});

test("long diff detail starts at the top, reaches the last line and states the omitted range", () => {
	const content = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
	const request: Request = {
		tool: "write",
		kind: "write",
		target: "/work/huge.txt",
		parameters: changePreview("/work/huge.txt", null, content),
	};
	const body = formatApprovalBody(request);
	expect(body).toContain("+line 1");
	expect(body).toContain("+line 400");
	expect(body).toMatch(/第 \d+–\d+ 行未显示，共 \d+ 行；已保留首尾/);
	const decisions: (string | undefined)[] = [];
	const ink = approvalScreen(request, 80, 24, value => decisions.push(value));
	ink.handleInput("\r");
	const top = Bun.stripANSI(ink.render(80).join("\n"));
	expect(top).toContain("line 1");
	expect(top).not.toContain("line 400");
	ink.handleInput("\x1b[F");
	const end = Bun.stripANSI(ink.render(80).join("\n"));
	expect(end).toContain("line 400");
	expect(end).toMatch(/第 \d+–\d+\/\d+ 行/);
	expect(decisions).toEqual([]);
});

test("60-column approval detail keeps the complete automatic review reason", () => {
	const reason =
		"自动审核认为这次写入会修改发布配置，目标位于受保护的部署目录；请核对具体目标和本次影响范围，确认无误后再批准。";
	const request: Request = {
		tool: "write",
		kind: "write",
		target: APPROVAL_TARGET,
		parameters: changePreview(APPROVAL_TARGET, "old\n", "new\n"),
		review: { decision: "ask", risk: "high", reason },
	};
	const body = formatApprovalBody(request);
	expect(body).toContain(reason);
	expect(body).toContain("审核：自动审核 · 风险高");
	const decisions: (string | undefined)[] = [];
	const ink = approvalScreen(request, 60, 14, value => decisions.push(value));
	ink.handleInput("\r");
	const pages: string[] = [];
	for (let index = 0; index < 12; index++) {
		const rows = ink.render(60).map(row => Bun.stripANSI(row));
		const title = rows.findIndex(row => row.includes("修改详情 · 只读 · 仍未批准"));
		pages.push(title < 0 ? "" : rows.slice(title + 1, -2).join("\n"));
		ink.handleInput("\x1b[6~");
	}
	expect(pages.join("\n").replace(/\s+/g, "")).toContain(reason.replace(/\s+/g, ""));
	expect(decisions).toEqual([]);
});

test("an open approval replaces the Esc-stop status and hint", () => {
	const confirm = taskStatus({
		approval: "confirm",
		switching: false,
		compacting: false,
		streaming: true,
	});
	expect(confirm).toContain("Esc 拒绝本次");
	expect(confirm).not.toContain("Esc 停止");
	const detail = taskStatus({
		approval: "detail",
		switching: false,
		compacting: false,
		streaming: true,
	});
	expect(detail).toContain("Esc 返回审批");
	expect(detail).not.toContain("Esc 停止");
	expect(approvalHint(false)).toContain("Esc 拒绝本次");
	expect(approvalHint(false)).not.toContain("停止（");
	const layout = new InkLayout(() => ({
		workspace: "项目",
		session: "讨论",
		model: "demo",
		status: confirm,
		permission: "手动授权",
		trace: false,
		sessions: [],
		skills: [],
		tools: 3,
		queued: 0,
		runHint: approvalHint(false),
	}));
	const viewport = { columns: 60, rows: 14 };
	const text = Bun.stripANSI(layout.render(viewport, [], layout.measure(viewport)).join("\n"));
	expect(text).toContain("Esc 拒绝本次");
	expect(text).not.toContain("Esc 停止");
	expect(text).not.toContain("立即中止");
});

test("a named-preset F2 A→B→A round trip keeps multiline text, images, links and the caret", async () => {
	const tui = new TUI(new VirtualTerminal());
	const editor = new CustomEditor(tui);
	let session = "a";
	const preset = "bare";
	const drafts = new SessionDrafts(
		() => editor,
		() => `${preset}:${session}`,
		tui,
	);
	editor.setDraft("第一行草稿\n第二行草稿", [
		{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
	]);
	editor.pendingImageLinks = ["file:///tmp/pasted.png"];
	editor.imageLinks = [...editor.pendingImageLinks];
	editor.applyHostEdit({ from: 3, to: 3, text: "", cursor: 3, len: editor.getText().length });
	const caret = editor.getCursor();
	await drafts.switch(async () => {
		session = "b";
		editor.clearDraft();
	});
	expect(editor.getText()).toBe("");
	editor.setDraft("B 的草稿");
	await drafts.switch(async () => {
		session = "a";
		editor.clearDraft();
	});
	expect(editor.getExpandedText()).toBe("第一行草稿\n第二行草稿");
	expect(editor.pendingImages).toHaveLength(1);
	expect(editor.pendingImages[0]?.data).toBe("aW1hZ2U=");
	expect(editor.pendingImageLinks).toEqual(["file:///tmp/pasted.png"]);
	expect(editor.getCursor()).toEqual(caret);
});

test("cross-preset handoff carries the draft to the target process exactly once and a cancel keeps it", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-draft-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	try {
		const sourceTui = new TUI(new VirtualTerminal());
		const sourceEditor = new CustomEditor(sourceTui);
		const source = new SessionDrafts(
			() => sourceEditor,
			() => "a",
			sourceTui,
		);
		sourceEditor.setDraft("CROSS_PRESET_LINE1\nLINE2", [
			{ type: "image", data: "c291cmNl", mimeType: "image/png" },
		]);
		sourceEditor.pendingImageLinks = ["file:///tmp/source.png"];
		sourceEditor.imageLinks = [...sourceEditor.pendingImageLinks];
		expect(await source.saveForHandoff(root, cwd, "b")).toBe(true);

		const targetTui = new TUI(new VirtualTerminal());
		const targetEditor = new CustomEditor(targetTui);
		const target = new SessionDrafts(
			() => targetEditor,
			() => "b",
			targetTui,
		);
		expect(await target.restoreHandoff(root, cwd, "b")).toBe(true);
		expect(targetEditor.getExpandedText()).toBe("CROSS_PRESET_LINE1\nLINE2");
		expect(targetEditor.pendingImages[0]?.data).toBe("c291cmNl");
		expect(targetEditor.pendingImageLinks).toEqual(["file:///tmp/source.png"]);
		expect(await target.restoreHandoff(root, cwd, "b")).toBe(false);

		// A canceled or failed switch leaves the live editor untouched and drops the copy.
		expect(await source.saveForHandoff(root, cwd, "b")).toBe(true);
		await source.discardHandoff(root, cwd, "b");
		expect(await target.restoreHandoff(root, cwd, "b")).toBe(false);
		expect(sourceEditor.getExpandedText()).toBe("CROSS_PRESET_LINE1\nLINE2");
		sourceEditor.clearDraft();
		expect(await source.saveForHandoff(root, cwd, "b")).toBe(false);
		expect(await target.restoreHandoff(root, cwd, "b")).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a resumed first screen summarizes the loaded history instead of claiming a blank chat", () => {
	const empty = historyHeader({
		messages: [],
		sessionId: "abcd1234",
		cwd: "/work/project",
		permission: "手动授权",
	});
	expect(empty).toBeUndefined();
	const text = historyHeader({
		messages: [
			{ role: "user", content: [{ type: "text", text: "  修复登录入口\n并补充测试  " }] },
			{ role: "assistant", content: [{ type: "text", text: "完成" }] },
			{ role: "user", content: "再检查一遍" },
		],
		sessionId: "abcd1234",
		sessionName: "登录修复",
		presetId: "bare",
		cwd: "/work/project",
		permission: "手动授权",
	});
	expect(text).toContain("已载入历史 · 3 条消息 · 2 轮对话");
	expect(text).toContain("原任务：修复登录入口 并补充测试");
	expect(text).toContain("会话 登录修复 · 预设 bare · 目录 /work/project");
	expect(text).toContain("权限 手动授权");
	expect(text).toContain("/new");
	expect(text).toContain("/resume");
});

test("read-only product output opens the paged document at the top instead of the editable editor", async () => {
	const body =
		productCommandCatalog({ resources: {} } as never)
			.map(command => `/${command.name} — ${command.description}`)
			.join("\n") + "\n\n技能单独使用 $名称 [需求] 调用；输入 $ 查看已启用技能。";
	let rendered = "";
	let editorCalls = 0;
	const ctx = {
		mode: "tui",
		hasUI: true,
		signal: undefined,
		ui: {
			supportsEditor: true,
			async editor() {
				editorCalls++;
				return "";
			},
			async custom(factory: (...args: unknown[]) => unknown) {
				const component = factory({ terminal: { rows: 24, columns: 80 } } as never, undefined, undefined, () => {});
				rendered = (component as { render(width: number): string[] }).render(80).join("\n");
				(component as { handleInput(data: string): void }).handleInput("\x1b[F");
				rendered += `\n---\n${(component as { render(width: number): string[] }).render(80).join("\n")}`;
			},
		},
	} as unknown as ExtensionContext;
	await showProductData(ctx, "命令帮助", body);
	expect(editorCalls).toBe(0);
	const [firstPage, lastPage] = rendered.split("\n---\n");
	const first = Bun.stripANSI(firstPage!);
	expect(first).toContain("/help — 显示当前产品支持的命令");
	expect(first.indexOf("/retry")).toBeGreaterThan(first.indexOf("/help —"));
	expect(first).not.toContain("技能单独使用 $名称");
	expect(first).not.toMatch(/Ctrl\+G|external editor|提交/);
	expect(Bun.stripANSI(lastPage!)).toContain("技能单独使用 $名称");
});
