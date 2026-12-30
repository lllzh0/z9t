import { beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { TUI, visibleWidth } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { changePreview } from "../src/changes/preview";
import type { Request } from "../src/policy/policy";
import { InkApproval } from "../src/tui/ink-approval";
import { modelErrorHint, productHotkeys } from "../src/tui/guidance";
import { InkLayout, type InkSnapshot } from "../src/tui/ink-layout";
import { InkPicker } from "../src/tui/ink-picker";
import { approvalHint, historyHeader, sessionIdWidth, taskStatus } from "../src/tui/ink-shell";
import { formatApprovalBody } from "../src/tui/operation-preview";
import { productCommandCatalog, showProductData } from "../src/tui/commands";
import { temporaryMcpMenu } from "../src/tui/resource-access";
import { Research } from "../src/research/research";
import type { RunState } from "../src/runtime/state";
import { productExtension } from "../src/tui/extension";
import { SessionDrafts } from "../src/tui/session-drafts";

beforeAll(() => initTheme());

test("model recovery suggests the applicable connection fix, wait or network check", () => {
	expect(modelErrorHint("401 unauthorized", "native")).toContain("/login");
	expect(modelErrorHint("401 unauthorized", "connections")).not.toContain("/login");
	expect(modelErrorHint("429 too many requests", "native")).toContain("限流");
	expect(modelErrorHint("socket closed", "native")).toContain("网络");
	expect(modelErrorHint("ETIMEDOUT", "native")).toContain("超时");
	expect(modelErrorHint("429 too many requests", "native")).not.toContain("/login");
});

test("the Chinese shortcuts page follows reassigned keys and omits disabled bindings", () => {
	const keys = KeybindingsManager.inMemory({
		"app.message.followUp": "f9",
		"app.message.dequeue": "f10",
		"app.tools.expand": [],
	});
	const text = productHotkeys(keys);
	expect(text).toMatch(/F9.*排队/);
	expect(text).toMatch(/F10.*待发消息/);
	expect(text).not.toContain("展开或折叠执行记录");
});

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

test("Tab preview follows its session when reads finish out of order and never picks it", async () => {
	const pending = Promise.withResolvers<string>();
	const selected: (string | undefined)[] = [];
	const picker = new InkPicker(
		"会话",
		[
			{ value: "a", label: "同名", preview: () => pending.promise },
			{ value: "b", label: "同名", preview: async () => "second reply" },
		],
		value => selected.push(value),
		() => 16,
	);
	picker.handleInput("\t");
	picker.handleInput("\x1b[B");
	picker.handleInput("\t");
	pending.resolve("first reply");
	await Bun.sleep(0);
	const screen = picker.render(40).join("\n");
	expect(screen).toContain("second reply");
	expect(screen).not.toContain("first reply");
	expect(selected).toEqual([]);
	picker.handleInput("\r");
	expect(selected).toEqual(["b"]);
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

test("active task stays one line, respects width priorities and hides at extreme terminal sizes", () => {
	const task: NonNullable<InkSnapshot["activeTask"]> = {
		label: "T18",
		title: `窄屏审批框${"长".repeat(60)}尾部标记`,
		stage: "进行中",
		steps: { done: 2, total: 4 },
	};
	const base: InkSnapshot = {
		workspace: "项目",
		session: "讨论",
		model: "demo",
		status: "就绪",
		permission: "手动授权",
		trace: false,
		sessions: [],
		skills: [],
		tools: 3,
	};
	const render = (snapshot: InkSnapshot, columns: number, rows: number, content: readonly string[] = []) => {
		const layout = new InkLayout(() => snapshot);
		const viewport = { columns, rows };
		const insets = layout.measure(viewport);
		return { layout, viewport, insets, lines: layout.render(viewport, content, insets) };
	};
	const wide = render({ ...base, activeTask: task }, 120, 24);
	const wideText = Bun.stripANSI(wide.lines.join("\n"));
	expect(wideText).toContain("T18");
	expect(wideText).toContain("进行中");
	expect(wideText).toContain("本轮步骤 2/4");
	expect(wideText.split("T18")).toHaveLength(2);
	expect(wideText).toContain("手动授权");

	const wideRunning = render(
		{ ...base, activeTask: task, runHint: "Esc 停止 · Enter 引导" },
		120,
		24,
	);
	const runningText = Bun.stripANSI(wideRunning.lines.join("\n"));
	expect(runningText).toContain("Esc 停止 · Enter 引导");
	expect(runningText).toContain("T18");
	expect(runningText).toContain("进行中");
	expect(runningText).toContain("2/4");
	expect(runningText.split("T18")).toHaveLength(2);

	for (const [columns, rows] of [
		[80, 24],
		[60, 16],
	] as const) {
		const narrow = render({ ...base, activeTask: task }, columns, rows);
		expect(narrow.insets).toEqual({ top: 2, left: 0 });
		const text = Bun.stripANSI(narrow.lines.join("\n"));
		expect(text).toContain("T18");
		expect(text).toContain("进行中");
		expect(text).toContain("本轮步骤 2/4");
		expect(text).not.toContain("尾部标记");
		expect(text).not.toContain("\x1b[31m");
		expect(narrow.lines.every(row => visibleWidth(row) <= columns)).toBe(true);
	}

	const narrowApproval = render(
		{ ...base, activeTask: task, runHint: approvalHint(false) },
		60,
		16,
	);
	const approvalText = Bun.stripANSI(narrowApproval.lines.join("\n"));
	expect(approvalText).toContain("Esc 拒绝本次");
	expect(approvalText).not.toContain("T18");

	const narrowFull = render(
		{ ...base, activeTask: task, permission: "完整授权（无沙箱） · 仅本会话", fullAccess: true },
		60,
		16,
	);
	const fullText = Bun.stripANSI(narrowFull.lines.join("\n"));
	expect(fullText).toContain("完整授权");
	expect(fullText).not.toContain("T18");

	const tiny = render({ ...base, activeTask: task }, 40, 9, ["输入内容保持"]);
	expect(tiny.insets).toEqual({ top: 0, left: 0 });
	const tinyText = Bun.stripANSI(tiny.lines.join("\n"));
	expect(tinyText).toContain("输入内容保持");
	expect(tinyText).not.toContain("T18");
	expect(tiny.lines.every(row => visibleWidth(row) <= 40)).toBe(true);
	const restored = render({ ...base, activeTask: task }, 120, 24, ["输入内容保持"]);
	expect(Bun.stripANSI(restored.lines.join("\n"))).toContain("T18");

	const idle = render(base, 80, 24);
	const idleText = Bun.stripANSI(idle.lines.join("\n"));
	expect(idleText).not.toContain("T18");
	expect(idleText).not.toContain("本轮步骤");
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
	expect(drafts.hasDraft("a")).toBe(true);
	expect(drafts.hasDraft("b")).toBe(false);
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

test("55x16 approvals show the parent directory, full impact and selected grant before deciding", () => {
	for (const folder of ["订单与用户管理", "会员与权限管理"]) {
		const suffix = `${folder}/非常长的目标文件名-用户权限设置-Test-002.md`;
		const target = `/work/${"repeated-prefix/".repeat(12)}${suffix}`;
		const request = { ...approvalRequest(changePreview(target, null, "hello")), target };
		const decisions: (string | undefined)[] = [];
		const ink = approvalScreen(request, 53, 16, value => decisions.push(value));
		for (const hint of [
			"仍不批准",
			"本次操作完成后失效",
			"开始处理下一条消息（含引导）前有效",
			"只拒绝本次，不停止任务",
		]) {
			const rows = ink.render(53).map(row => Bun.stripANSI(row));
			expect(rows.every(row => visibleWidth(row) <= 53)).toBe(true);
			expect(rows.length).toBeLessThanOrEqual(14);
			expect(rows.join("").replace(/\s+/g, "")).toContain(suffix);
			expect(rows.join("\n")).toContain("差异完整");
			expect(rows.some(row => !row.includes("›") && row.includes(hint))).toBe(true);
			expect(rows.at(-1)).toContain("Esc 拒绝本次");
			expect(rows.at(-1)).toContain("Enter");
			expect(rows.at(-1)).not.toContain("…");
			ink.handleInput("\x1b[B");
		}
		expect(decisions).toEqual([]);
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

test("cross-preset handoff carries every active and parked draft, scoped by session", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-draft-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	try {
		const sourceTui = new TUI(new VirtualTerminal());
		const sourceEditor = new CustomEditor(sourceTui);
		let sourceSession = "session-a";
		const source = new SessionDrafts(
			() => sourceEditor,
			() => sourceSession,
			sourceTui,
		);
		// Park A behind a new session B, then leave a different active draft in B.
		sourceEditor.setDraft("PARKED_A_DRAFT\nLINE2", [
			{ type: "image", data: "cGFya2Vk", mimeType: "image/png" },
		]);
		sourceEditor.pendingImageLinks = ["file:///tmp/parked.png"];
		sourceEditor.imageLinks = [...sourceEditor.pendingImageLinks];
		await source.switch(async () => {
			sourceSession = "session-b";
			sourceEditor.clearDraft();
		});
		sourceEditor.setDraft("ACTIVE_B_DRAFT");
		const file = await source.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-b",
			requestId: Bun.randomUUIDv7(),
		});
		expect(await Bun.file(file).exists()).toBe(true);
		if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o777).toBe(0o600);

		let targetSession = "target-c";
		const targetTui = new TUI(new VirtualTerminal());
		const targetEditor = new CustomEditor(targetTui);
		const target = new SessionDrafts(
			() => targetEditor,
			() => targetSession,
			targetTui,
		);
		const imported = await target.importHandoff({
			home: root,
			cwd,
			file,
			activeSession: "target-c",
			takeover: false,
		});
		expect(imported).toBeDefined();
		expect(imported!.restoredActive).toBe(false);
		expect(imported!.count).toBe(2);
		// An unrelated target session must not receive the source session's draft.
		expect(targetEditor.getText()).toBe("");
		// A second live reader cannot claim the same bundle.
		expect(
			await target.importHandoff({ home: root, cwd, file, activeSession: "target-c", takeover: false }),
		).toBeUndefined();
		// Resuming A then B in the target process restores each parked draft.
		await target.switch(async () => {
			targetSession = "session-a";
			targetEditor.clearDraft();
		});
		expect(targetEditor.getExpandedText()).toBe("PARKED_A_DRAFT\nLINE2");
		expect(targetEditor.pendingImages[0]?.data).toBe("cGFya2Vk");
		expect(targetEditor.pendingImageLinks).toEqual(["file:///tmp/parked.png"]);
		await target.switch(async () => {
			targetSession = "session-b";
			targetEditor.clearDraft();
		});
		expect(targetEditor.getExpandedText()).toBe("ACTIVE_B_DRAFT");
		await imported!.commit();
		expect(await Bun.file(file).exists()).toBe(false);
		expect(await Bun.file(`${file}.lock`).exists()).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a rollback takes over a bundle left by a crashed target and restores the source draft", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-rollback-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	try {
		const sourceTui = new TUI(new VirtualTerminal());
		const sourceEditor = new CustomEditor(sourceTui);
		const source = new SessionDrafts(
			() => sourceEditor,
			() => "session-a",
			sourceTui,
		);
		sourceEditor.setDraft("ROLLBACK_TARGET_A");
		const file = await source.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		// The prepared target claims and reads but crashes before online/commit.
		const crashedTui = new TUI(new VirtualTerminal());
		const crashedEditor = new CustomEditor(crashedTui);
		const crashed = new SessionDrafts(
			() => crashedEditor,
			() => "target-b",
			crashedTui,
		);
		const crashedImport = await crashed.importHandoff({
			home: root,
			cwd,
			file,
			activeSession: "target-b",
			takeover: false,
		});
		expect(crashedImport).toBeDefined();
		expect(await Bun.file(`${file}.lock`).exists()).toBe(true);
		expect(await Bun.file(file).exists()).toBe(true);
		// The rollback child has no PREPARE flag and may take over the stale lock.
		const rollbackTui = new TUI(new VirtualTerminal());
		const rollbackEditor = new CustomEditor(rollbackTui);
		const rollback = new SessionDrafts(
			() => rollbackEditor,
			() => "session-a",
			rollbackTui,
		);
		const restored = await rollback.importHandoff({
			home: root,
			cwd,
			file,
			activeSession: "session-a",
			takeover: true,
		});
		expect(restored?.restoredActive).toBe(true);
		expect(rollbackEditor.getExpandedText()).toBe("ROLLBACK_TARGET_A");
		await restored!.commit();
		expect(await Bun.file(file).exists()).toBe(false);
		expect(await Bun.file(`${file}.lock`).exists()).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("handoff bundles are unique, TTL-bound, report discarded keys and keep other slots", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-bundle-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	try {
		const tui = new TUI(new VirtualTerminal());
		const editor = new CustomEditor(tui);
		const drafts = new SessionDrafts(
			() => editor,
			() => "session-a",
			tui,
		);
		editor.setDraft("FIRST_BUNDLE_DRAFT");
		const first = await drafts.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		editor.clearDraft();
		const second = await drafts.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		expect(first).not.toBe(second);
		await drafts.finalizeHandoff(second, true);
		// Discarding one handoff must not delete another slot.
		await drafts.discardHandoff(first);
		expect(await Bun.file(first).exists()).toBe(false);
		expect(await Bun.file(second).exists()).toBe(true);

		const targetSession = "session-a";
		const targetEditor = new CustomEditor(new TUI(new VirtualTerminal()));
		const target = new SessionDrafts(
			() => targetEditor,
			() => targetSession,
			new TUI(new VirtualTerminal()),
		);
		// A bundle for another workspace is left intact for its own target/TTL.
		expect(
			await target.importHandoff({
				home: root,
				cwd: "/other-workspace",
				file: second,
				activeSession: "session-a",
				takeover: false,
			}),
		).toBeUndefined();
		expect(await Bun.file(second).exists()).toBe(true);
		const imported = await target.importHandoff({
			home: root,
			cwd,
			file: second,
			activeSession: "session-a",
			takeover: false,
		});
		expect(imported?.discarded).toBe(true);
		expect(imported?.restoredActive).toBe(false);
		await imported!.commit();

		// Expired bundles are removed instead of resurrecting much later.
		const stale = await drafts.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		const value = JSON.parse(await Bun.file(stale).text()) as { createdAt: number };
		value.createdAt = Date.now() - 11 * 60_000;
		await Bun.write(stale, JSON.stringify(value));
		expect(
			await target.importHandoff({ home: root, cwd, file: stale, activeSession: "session-a", takeover: false }),
		).toBeUndefined();
		expect(await Bun.file(stale).exists()).toBe(false);
		expect(targetEditor.getExpandedText()).toBe("");
		// Explicit manual recovery may take over an expired bundle and a stale lock.
		editor.setDraft("MANUAL_STALE_DRAFT");
		const manual = await drafts.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		const manualValue = JSON.parse(await Bun.file(manual).text()) as { createdAt: number };
		manualValue.createdAt = Date.now() - 11 * 60_000;
		await Bun.write(manual, JSON.stringify(manualValue));
		await Bun.write(`${manual}.lock`, "stale-lock");
		const manualEditor = new CustomEditor(new TUI(new VirtualTerminal()));
		const manualTarget = new SessionDrafts(
			() => manualEditor,
			() => "session-a",
			new TUI(new VirtualTerminal()),
		);
		const manualImport = await manualTarget.importHandoff({
			home: root,
			cwd,
			file: manual,
			activeSession: "session-a",
			takeover: true,
			allowExpired: true,
		});
		expect(manualImport?.restoredActive).toBe(true);
		expect(manualEditor.getExpandedText()).toBe("MANUAL_STALE_DRAFT");
		await manualImport!.commit();
		expect(await Bun.file(manual).exists()).toBe(false);
		expect(await Bun.file(`${manual}.lock`).exists()).toBe(false);
		// An empty editor still writes only its own unique slot; cancel keeps the live draft.
		editor.setDraft("CANCEL_KEEPS_ME");
		const canceled = await drafts.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-a",
			requestId: Bun.randomUUIDv7(),
		});
		await drafts.discardHandoff(canceled);
		expect(editor.getExpandedText()).toBe("CANCEL_KEEPS_ME");
		expect(
			await target.importHandoff({ home: root, cwd, file: canceled, activeSession: "session-a", takeover: false }),
		).toBeUndefined();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session labels stay distinct even if the last eight digits collide with the current session", () => {
	const ids = ["01a29113-1111-0000-1111-0000af123456", "01a29113-2222-0000-1111-0000af123456"];
	const width = sessionIdWidth(ids);
	expect(new Set(ids.map(id => id.slice(-width))).size).toBe(2);
});

test("a resumed first screen summarizes the loaded history instead of claiming a blank chat", () => {
	const empty = historyHeader({
		messages: [],
		restored: false,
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
		restored: true,
		sessionId: "abcd1234",
		sessionName: "登录修复",
		presetId: "bare",
		cwd: "/work/project",
		permission: "手动授权",
	});
	expect(text).toContain("已载入历史 · 3 条消息 · 2 轮对话");
	expect(text).toContain("原任务：修复登录入口 并补充测试");
	expect(text).toContain("会话 #abcd1234 登录修复 · 预设 bare · 目录 /work/project");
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

test("an unmaterialized image link serializes as null and one bad optional field keeps every draft", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "handoff-image-"));
	const cwd = path.join(root, "workspace");
	await fs.mkdir(cwd);
	try {
		const sourceTui = new TUI(new VirtualTerminal());
		const sourceEditor = new CustomEditor(sourceTui);
		let sourceSession = "session-a";
		const source = new SessionDrafts(
			() => sourceEditor,
			() => sourceSession,
			sourceTui,
		);
		sourceEditor.setDraft("IMAGE_A_DRAFT", [{ type: "image", data: "aW1n", mimeType: "image/png" }]);
		sourceEditor.pendingImageLinks = [undefined];
		sourceEditor.imageLinks = [undefined];
		await source.switch(async () => {
			sourceSession = "session-b";
			sourceEditor.clearDraft();
		});
		sourceEditor.setDraft("TEXT_B_DRAFT");
		const file = await source.exportHandoff({
			home: root,
			cwd,
			sourcePreset: "bare",
			activeSession: "session-b",
			requestId: Bun.randomUUIDv7(),
		});
		const raw = JSON.parse(await Bun.file(file).text()) as {
			drafts: Record<string, { links: unknown[]; cursor?: unknown }>;
		};
		// undefined becomes null in JSON; write it explicitly so the reader accepts it.
		expect(raw.drafts["session-a"]!.links).toEqual([null]);
		// A bad optional cursor on another slot must not discard the whole bundle.
		raw.drafts["session-b"]!.cursor = "broken";
		await Bun.write(file, JSON.stringify(raw));

		let targetSession = "target-c";
		const targetEditor = new CustomEditor(new TUI(new VirtualTerminal()));
		const target = new SessionDrafts(
			() => targetEditor,
			() => targetSession,
			new TUI(new VirtualTerminal()),
		);
		const imported = await target.importHandoff({
			home: root,
			cwd,
			file,
			activeSession: "target-c",
			takeover: false,
		});
		expect(imported?.count).toBe(2);
		await target.switch(async () => {
			targetSession = "session-a";
			targetEditor.clearDraft();
		});
		expect(targetEditor.getExpandedText()).toBe("IMAGE_A_DRAFT");
		expect(targetEditor.pendingImages[0]?.data).toBe("aW1n");
		expect(targetEditor.pendingImageLinks).toEqual([undefined]);
		await target.switch(async () => {
			targetSession = "session-b";
			targetEditor.clearDraft();
		});
		expect(targetEditor.getExpandedText()).toBe("TEXT_B_DRAFT");
		await imported!.commit();
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("MCP temporary status uses the paged read-only document instead of the editor", async () => {
	let editorCalls = 0;
	let rendered = "";
	const ui = {
		select: async () => "查看临时状态",
		editor: async () => {
			editorCalls++;
			return "";
		},
		custom: async (factory: (...args: unknown[]) => unknown) => {
			const component = factory(
				{ terminal: { rows: 24, columns: 80 } } as never,
				undefined,
				undefined,
				() => {},
			) as { render(width: number): string[] };
			rendered = Bun.stripANSI(component.render(80).join("\n"));
		},
		notify() {},
		input: async () => undefined,
		confirm: async () => true,
	};
	await temporaryMcpMenu(
		{
			list: () => [
				{
					enabled: true,
					name: "docs-service",
					connected: true,
					target: "https://example.test/mcp",
					tools: [{ name: "search_docs", temporary: false }],
				},
			],
		} as never,
		ui as never,
		undefined,
		() => {},
		{ mode: "tui", hasUI: true, supportsEditor: true },
	);
	expect(editorCalls).toBe(0);
	expect(rendered).toContain("MCP 临时状态");
	expect(rendered).toContain("docs-service");
	expect(rendered).toContain("search_docs");
});

test("approval keeps the file suffix after spaces wrap a long path beyond two lines", () => {
	for (const [target, truncated] of [
		[`/work/My Files/${"a".repeat(80)}.env`, false],
		[`/work/My Files/${"文".repeat(80)}.env`, true],
	] as const) {
		const request = { ...approvalRequest(changePreview(target, "old", "new")), target };
		const rows = approvalScreen(request, 60, 14).render(60);
		const text = rows.map(row => Bun.stripANSI(row)).join("\n");
		expect(text).toContain("/work/My Files/");
		expect(text).toContain(".env");
		if (truncated) expect(text).toContain("…");
		else expect(text.replace(/\n +/g, "")).toContain(target);
		expect(rows.every(row => visibleWidth(row) <= 60)).toBe(true);
		expect(rows.length).toBeLessThanOrEqual(12);
	}
});

test("typing after a restored multiline paste inserts at the original caret, not the first line", async () => {
	const tui = new TUI(new VirtualTerminal());
	const editor = new CustomEditor(tui);
	let session = "a";
	const drafts = new SessionDrafts(
		() => editor,
		() => session,
		tui,
	);
	const paste = Array.from({ length: 15 }, (_, i) => `第${i + 1}行`).join("\n");
	editor.handleInput(`\x1b[200~${paste}\x1b[201~`);
	editor.handleInput("X");
	editor.handleInput("\x1b[D");
	await drafts.switch(async () => {
		session = "b";
	});
	await drafts.switch(async () => {
		session = "a";
	});
	editor.handleInput("Y");
	expect(editor.getExpandedText()).toBe(`${paste}YX`);
});

test("a skill chip after a paste stays collapsed without shifting the restored insertion point", async () => {
	const tui = new TUI(new VirtualTerminal());
	const editor = new CustomEditor(tui);
	editor.skillFilePath = name => (name === "review" ? "/review/SKILL.md" : undefined);
	let session = "a";
	const drafts = new SessionDrafts(
		() => editor,
		() => session,
		tui,
	);
	const paste = "paste\n".repeat(14);
	editor.handleInput(`\x1b[200~${paste}\x1b[201~`);
	editor.setCollapsedText(`${editor.getText()} /skill:review X`);
	editor.handleInput("\x1b[D");
	await drafts.switch(async () => {
		session = "b";
	});
	await drafts.switch(async () => {
		session = "a";
	});
	editor.handleInput("Y");
	expect(editor.getExpandedText()).toBe(`${paste} /skill:review YX`);
	expect(editor.getText()).not.toContain("/skill:review");
});

test("the /agent menu lets classic users continue old evidence and return to the same source page", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "classic-sources-"));
	const research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
	try {
		for (let index = 1; index <= 51; index++) {
			const file = path.join(home, `source-${index}.md`);
			await fs.writeFile(file, index === 1 ? `${"文".repeat(6000)}OLDEST_EVIDENCE` : `record ${index}`);
			await research.document(file);
		}
		let open: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
		const api = {
			on() {},
			registerCommand(name: string, command: { handler: typeof open }) {
				if (name === "agent") open = command.handler;
			},
		} as unknown as ExtensionAPI;
		await productExtension(
			{ research } as RunState,
			undefined,
			async () => {},
			() => undefined,
		)(api);
		if (!open) throw new Error("No /agent command");
		const steps = ["研究来源", "更早来源", "S1 ·", "继续读", "完成", "较新来源"];
		const pages: string[] = [];
		const documents: string[] = [];
		const ctx = {
			ui: {
				async select(_title: string, options: (string | { label: string })[]) {
					const labels = options.map(item => (typeof item === "string" ? item : item.label));
					if (labels[0]?.startsWith("S")) pages.push(labels[0].split(" ")[0]!);
					const action = steps.shift();
					if (action) return labels.find(label => label.startsWith(action));
				},
				async editor(_title: string, body: string) {
					documents.push(body);
				},
			},
		} as unknown as ExtensionContext;
		await open("", ctx);
		expect(documents.at(-1)).toContain("OLDEST_EVIDENCE");
		expect(pages).toEqual(["S51", "S1", "S1", "S51"]);
	} finally {
		await research.close();
		await fs.rm(home, { recursive: true, force: true });
	}
});
