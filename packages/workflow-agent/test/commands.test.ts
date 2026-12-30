import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { ChangeJournal } from "../src/changes/journal";
import { describeRestore, resolveRestoreMenuChoice, restoreMenuChoices } from "../src/changes/undo";
import { Policy } from "../src/policy/policy";
import type { RunState } from "../src/runtime/state";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { recordPlanReply, latestPlan } from "../src/runtime/plan-documents";
import { handleProductCommand, restoreFromCommand } from "../src/tui/commands";
import { productExtension } from "../src/tui/extension";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

for (const partial of [false, true])
	test(
		partial
			? "undo reports a restored file outside the recent list when the next file fails"
			: "undo reports every restored file when a turn exceeds the recent list",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-notification-")));
			const cwd = path.join(root, "work");
			await fs.mkdir(cwd);
			const targets = Array.from({ length: 105 }, (_value, index) => path.join(cwd, `undo-${index}.txt`));
			const journal = new ChangeJournal(path.join(root, "state"), cwd, async target => {
				if (partial && target === targets[1] && !(await Bun.file(targets[0]).exists()))
					throw new Error("stop after the first restored file");
			});
			const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
			policy.setApprover(async () => "once");
			const messages: string[] = [];
			try {
				for (const target of targets) await journal.capture("large-turn", target, () => Bun.write(target, "agent"));
				await restoreFromCommand(
					{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
					{ hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext,
					{
						sendMessage(message: { content: unknown }) {
							if (typeof message.content === "string") messages.push(message.content);
						},
					} as ExtensionAPI,
					journal.latestTurn(),
					() => {},
				);
				expect(messages).toHaveLength(1);
				if (partial) {
					expect(messages[0]).toContain("undo-0.txt");
					expect(messages[0]).not.toContain("undo-1.txt");
					expect((await journal.stats()).pending).toBe(104);
					expect(await Bun.file(targets[0]).exists()).toBe(false);
					expect(await Bun.file(targets[1]).text()).toBe("agent");
				} else {
					for (const target of targets) expect(messages[0]).toContain(path.basename(target));
					expect((await journal.stats()).pending).toBe(0);
					expect(await fs.readdir(cwd)).toEqual([]);
				}
			} finally {
				await journal.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		HOST_TEST_TIMEOUT,
	);

test("restore preview separates files that will be deleted, recreated or overwritten", () => {
	const base = { id: "a", turn: "t", mode: 0o644, at: "", restored: false, after: "after" as string | null };
	const preview = describeRestore([
		{ ...base, id: "created-1", path: "/work/created.txt", before: null },
		{ ...base, id: "created-2", path: "/work/created.txt", before: "first edit" },
		{ ...base, id: "deleted-1", path: "/work/deleted.txt", before: "user original", after: null },
		{ ...base, id: "edited-1", path: "/work/existing.txt", before: "user original" },
	]);
	expect(preview.files).toEqual([
		{ path: "/work/created.txt", action: "delete", changes: 2 },
		{ path: "/work/deleted.txt", action: "recreate", changes: 1 },
		{ path: "/work/existing.txt", action: "overwrite", changes: 1 },
	]);
	expect(preview.deleteCount).toBe(1);
	expect(preview.recreateCount).toBe(1);
	expect(preview.overwriteCount).toBe(1);
});

test(
	"the undo preview and selector strip control characters from file names",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-unsafe-path-")));
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd);
		const weird = path.join(cwd, "evil\u001b[31m-\u202efile\n.txt");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		let previewText = "";
		let selectorTitle = "";
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async (_title: string, text: string) => {
					previewText = text;
					return "";
				},
				select: async (title: string) => {
					selectorTitle = title;
					return "取消恢复";
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		try {
			await journal.capture("turn-unsafe", weird, () => Bun.write(weird, "agent"));
			await restoreFromCommand(
				{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
				ctx,
				{} as ExtensionAPI,
				journal.latestTurn(),
				() => {},
			);
			expect(previewText).toContain("evil[31m-file.txt");
			expect(previewText).not.toContain("\u001b");
			expect(previewText).not.toContain("\u202e");
			expect(selectorTitle).toContain("evil[31m-file.txt");
			expect(selectorTitle).not.toContain("\u001b");
			expect(selectorTitle).not.toContain("\u202e");
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a confirmed undo restores once and a stale selection cannot restore twice",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-once-")));
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd);
		const existing = path.join(cwd, "existing.txt");
		const created = path.join(cwd, "created.txt");
		await Bun.write(existing, "user original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		const messages: string[] = [];
		let confirmations = 0;
		const notifications: string[] = [];
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async () => "",
				select: async () => {
					confirmations++;
					return "确认恢复";
				},
				notify: (message: string) => notifications.push(message),
			},
		} as unknown as ExtensionContext;
		const api = {
			sendMessage(message: { content: unknown }) {
				if (typeof message.content === "string") messages.push(message.content);
			},
		} as ExtensionAPI;
		try {
			await journal.capture("turn", existing, () => Bun.write(existing, "agent edit"));
			await journal.capture("turn", created, () => Bun.write(created, "agent create"));
			const changes = journal.latestTurn();
			await restoreFromCommand(
				{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
				ctx,
				api,
				changes,
				() => {},
			);
			expect(confirmations).toBe(1);
			expect(await Bun.file(existing).text()).toBe("user original");
			expect(await Bun.file(created).exists()).toBe(false);
			expect(messages).toHaveLength(1);
			expect(notifications.some(message => message.includes("已恢复 2 个文件"))).toBe(true);

			// The same stale selection must not write again or notify the model twice.
			await restoreFromCommand(
				{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
				ctx,
				api,
				changes,
				() => {},
			);
			expect(confirmations).toBe(1);
			expect(messages).toHaveLength(1);
			expect(await Bun.file(existing).text()).toBe("user original");
			expect(await Bun.file(created).exists()).toBe(false);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

for (const mode of ["manual", "auto", "full"] as const)
	test(`cancelling the undo preview aborts before restore in ${mode} mode`, async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-cancel-")));
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd);
		const existing = path.join(cwd, "existing.txt");
		const created = path.join(cwd, "created.txt");
		await Bun.write(existing, "user original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprovalMode(mode);
		policy.setApprover(async () => "once");
		const messages: string[] = [];
		let confirmations = 0;
		const notifications: string[] = [];
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async () => undefined,
				select: async () => {
					confirmations++;
					return "确认恢复";
				},
				notify: (message: string) => notifications.push(message),
			},
		} as unknown as ExtensionContext;
		const api = {
			sendMessage(message: { content: unknown }) {
				if (typeof message.content === "string") messages.push(message.content);
			},
		} as ExtensionAPI;
		try {
			await journal.capture("turn", existing, () => Bun.write(existing, "agent edit"));
			await journal.capture("turn", created, () => Bun.write(created, "agent create"));
			await restoreFromCommand(
				{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
				ctx,
				api,
				journal.latestTurn(),
				() => {},
			);
			expect(confirmations).toBe(0);
			expect(messages).toHaveLength(0);
			expect(notifications.some(message => message.includes("已取消恢复"))).toBe(true);
			expect(await Bun.file(existing).text()).toBe("agent edit");
			expect(await Bun.file(created).text()).toBe("agent create");
			expect((await journal.stats()).pending).toBe(2);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	}, HOST_TEST_TIMEOUT);

test(
	"non-TUI hasUI hosts still review every path before restoring",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-rpc-")));
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd);
		const existing = path.join(cwd, "existing.txt");
		await Bun.write(existing, "user original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprovalMode("full");
		let prompts = 0;
		let confirmationText = "";
		let confirmationOptions: string[] = [];
		const ctx = {
			hasUI: true,
			mode: "rpc",
			ui: {
				// The ACP/RPC editor may be unavailable; the select still has to
				// show the paths and require confirmation.
				editor: async () => undefined,
				select: async (title: string, options: string[]) => {
					prompts++;
					confirmationText = title;
					confirmationOptions = [...options];
					return "确认恢复";
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext;
		const messages: string[] = [];
		try {
			await journal.capture("turn", existing, () => Bun.write(existing, "agent edit"));
			await restoreFromCommand(
				{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
				ctx,
				{
					sendMessage(message: { content: unknown }) {
						if (typeof message.content === "string") messages.push(message.content);
					},
				} as ExtensionAPI,
				journal.latestTurn(),
				() => {},
			);
			expect(prompts).toBe(1);
			expect(confirmationOptions[0]).toBe("取消恢复");
			expect(confirmationText).toContain(existing);
			expect(await Bun.file(existing).text()).toBe("user original");
			expect(messages).toHaveLength(1);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test("undo preview redacts secrets before display", async () => {
	const secret = "undo-preview-secret-value";
	process.env.UNDO_PREVIEW_SECRET = secret;
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-redact-")));
	const cwd = path.join(root, "work");
	await fs.mkdir(cwd);
	const target = path.join(cwd, "secret.txt");
	await Bun.write(target, "user original");
	const journal = new ChangeJournal(path.join(root, "state"), cwd);
	const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setApprovalMode("full");
	let previewText = "";
	try {
		await journal.capture("turn", target, () => Bun.write(target, `agent wrote ${secret}`));
		await restoreFromCommand(
			{ cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState,
			{
				hasUI: true,
				mode: "tui",
				ui: {
					editor: async (_title: string, text?: string) => {
						previewText = text ?? "";
						return undefined;
					},
					notify: () => {},
				},
			} as unknown as ExtensionContext,
			{} as ExtensionAPI,
			journal.latestTurn(),
			() => {},
		);
		expect(previewText).not.toContain(secret);
		expect(previewText).toContain("[REDACTED]");
	} finally {
		delete process.env.UNDO_PREVIEW_SECRET;
		await journal.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("undo confirmation caps long path lists and keeps the full preview", async () => {
	const changes = Array.from({ length: 10 }, (_value, index) => ({
		id: `change-${index}`,
		turn: "turn",
		path: `/work/file-${index}.txt`,
		before: "user original",
		after: "agent edit",
		mode: 0o644,
		at: "",
		restored: false,
	}));
	let confirmationText = "";
	let previewText = "";
	await restoreFromCommand(
		{
			journal: {
				get: (id: string) => changes.find(change => change.id === id),
				diff: () => "diff",
			},
		} as unknown as RunState,
		{
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async (_title: string, text?: string) => {
					previewText = text ?? "";
					return "";
				},
				select: async (title: string) => {
					confirmationText = title;
					return "取消恢复";
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext,
		{} as ExtensionAPI,
		changes as never,
		() => {},
	);
	expect(previewText).toContain("/work/file-9.txt");
	expect(confirmationText).toContain("/work/file-7.txt");
	expect(confirmationText).not.toContain("/work/file-8.txt");
	expect(confirmationText).toContain("还有 2 个文件，完整列表见预览");
	expect(confirmationText).toContain("写入中若某文件变化会停止并列出已恢复文件");
	expect(confirmationText).not.toContain("整批都不会写入");
});

test(
	"the second long-prefix file previews, confirms and restores itself without touching the first",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-same-prefix-")));
		const cwd = path.join(root, "work");
		const longDir = path.join(cwd, "d".repeat(90), "e".repeat(90));
		const first = path.join(longDir, "one.txt");
		const second = path.join(longDir, "two.txt");
		await Bun.write(first, "first original");
		await Bun.write(second, "second original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		let phase: "preview-cancel" | "confirm-cancel" | "confirm" = "preview-cancel";
		let previewText = "";
		let confirmationText = "";
		const notifications: string[] = [];
		const messages: string[] = [];
		const api = {
			sendMessage(message: { content: unknown }) {
				if (typeof message.content === "string") messages.push(message.content);
			},
		} as ExtensionAPI;
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async (_title: string, text?: string) => {
					previewText = text ?? "";
					return phase === "preview-cancel" ? undefined : "";
				},
				select: async (title: string) => {
					confirmationText = title;
					return phase === "confirm-cancel" ? "取消恢复" : "确认恢复";
				},
				notify: (message: string) => notifications.push(message),
			},
		} as unknown as ExtensionContext;
		const state = { cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState;
		try {
			await journal.capture("turn-prefix", first, () => Bun.write(first, "first agent edit"));
			await journal.capture("turn-prefix", second, () => Bun.write(second, "second agent edit"));
			const choices = restoreMenuChoices(journal.pendingTurns(), cwd);
			const rows = choices.filter(choice => choice.path !== undefined);
			expect(rows.map(choice => choice.label)).toEqual([
				expect.stringContaining("one.txt"),
				expect.stringContaining("two.txt"),
			]);
			expect(rows[0]!.label).not.toBe(rows[1]!.label);
			const target = resolveRestoreMenuChoice(choices, rows[1]!.label);
			expect(target?.path).toBe(second);
			expect(target?.path).not.toBe(first);
			expect((await journal.stats()).pending).toBe(2);
			const relativeSecond = path.relative(cwd, second).split(path.sep).join("/");
			expect(relativeSecond.length).toBeGreaterThan(160);

			// Esc at the preview must not write anything.
			await restoreFromCommand(
				state,
				ctx,
				api,
				journal.turnChanges(target!.turn).filter(change => change.path === target!.path),
				() => {},
			);
			expect(notifications.at(-1)).toContain("已取消恢复");
			expect(await Bun.file(first).text()).toBe("first agent edit");
			expect(await Bun.file(second).text()).toBe("second agent edit");
			expect((await journal.stats()).pending).toBe(2);

			// Declining the second confirmation also leaves both files untouched.
			phase = "confirm-cancel";
			await restoreFromCommand(
				state,
				ctx,
				api,
				journal.turnChanges(target!.turn).filter(change => change.path === target!.path),
				() => {},
			);
			expect(notifications.at(-1)).toContain("已取消恢复");
			expect(await Bun.file(first).text()).toBe("first agent edit");
			expect(await Bun.file(second).text()).toBe("second agent edit");

			// The preview and confirmation show the complete second path, not the
			// shared 160-character prefix.
			phase = "confirm";
			previewText = "";
			await restoreFromCommand(
				state,
				ctx,
				api,
				journal.turnChanges(target!.turn).filter(change => change.path === target!.path),
				() => {},
			);
			expect(previewText).toContain(relativeSecond);
			expect(confirmationText).toContain(relativeSecond);
			expect(await Bun.file(second).text()).toBe("second original");
			expect(await Bun.file(first).text()).toBe("first agent edit");
			expect(journal.list().find(change => change.path === second)?.restored).toBe(true);
			expect(journal.list().find(change => change.path === first)?.restored).toBe(false);
			expect((await journal.stats()).pending).toBe(1);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the same path pending in two turns stays resolvable and restores each turn separately",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-cross-turn-")));
		const cwd = path.join(root, "work");
		const target = path.join(cwd, "a.txt");
		await Bun.write(target, "user original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		const notifications: string[] = [];
		const ctx = {
			hasUI: true,
			mode: "tui",
			ui: {
				editor: async () => "",
				select: async () => "确认恢复",
				notify: (message: string) => notifications.push(message),
			},
		} as unknown as ExtensionContext;
		const state = { cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState;
		const api = {
			sendMessage() {},
		} as unknown as ExtensionAPI;
		try {
			await journal.capture("turn-early", target, () => Bun.write(target, "first agent edit"));
			await journal.capture("turn-late", target, () => Bun.write(target, "second agent edit"));
			const turns = journal.pendingTurns();
			expect(turns).toHaveLength(2);
			const choices = restoreMenuChoices(turns, cwd);
			const rows = choices.filter(choice => choice.path === target);
			expect(rows).toHaveLength(2);
			expect(rows.every(choice => choice.conflict !== true)).toBe(true);
			expect(rows.map(choice => choice.label)).toEqual([
				expect.stringContaining("轮次 1"),
				expect.stringContaining("轮次 2"),
			]);
			const early = rows.find(choice => choice.turn === "turn-early")!;
			const late = rows.find(choice => choice.turn === "turn-late")!;
			expect(resolveRestoreMenuChoice(choices, early.label)).toMatchObject({
				turn: "turn-early",
				path: target,
			});
			expect(resolveRestoreMenuChoice(choices, late.label)).toMatchObject({
				turn: "turn-late",
				path: target,
			});
			const changeIn = (turn: string) => journal.turnChanges(turn).find(change => change.path === target)!;
			const earlyChange = changeIn("turn-early");
			const lateChange = changeIn("turn-late");

			// Restore the newer turn first. The older turn is a separate choice and
			// must remain pending and unmodified by this restore.
			await restoreFromCommand(state, ctx, api, journal.turnChanges(late.turn), () => {});
			expect(await Bun.file(target).text()).toBe("first agent edit");
			expect(journal.get(lateChange.id)?.restored).toBe(true);
			expect(journal.get(earlyChange.id)?.restored).toBe(false);
			expect((await journal.stats()).pending).toBe(1);

			// The earlier turn now matches its recorded after-state and can be
			// restored by its own menu entry.
			await restoreFromCommand(state, ctx, api, journal.turnChanges(early.turn), () => {});
			expect(await Bun.file(target).text()).toBe("user original");
			expect(journal.get(earlyChange.id)?.restored).toBe(true);
			expect((await journal.stats()).pending).toBe(0);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the restore menu pages and searches past 60 entries, cancels safely and resets after restore",
	async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "undo-menu-page-")));
		const cwd = path.join(root, "work");
		const files = Array.from({ length: 65 }, (_, index) =>
			path.join(cwd, `file-${String(index).padStart(2, "0")}.txt`),
		);
		const first = files[0]!;
		const last = files.at(-1)!;
		await Bun.write(first, "first original");
		await Bun.write(last, "last original");
		const journal = new ChangeJournal(path.join(root, "state"), cwd);
		const policy = new Policy(cwd, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "once");
		const notifications: string[] = [];
		const selectLog: { title: string; options: string[]; initialIndex?: number }[] = [];
		const selectReplies: (string | undefined)[] = [
			"文件修改与恢复",
			"下一页",
			"搜索文件或路径…",
			"__last__",
			"文件修改与恢复",
			undefined,
			"文件修改与恢复",
			"__last__",
			"确认恢复",
			"文件修改与恢复",
			undefined,
		];
		let lastLabel = "";
		let inputQuery = "";
		let editorReply: string | undefined;
		const ctx = {
			hasUI: true,
			mode: "tui",
			isIdle: () => true,
			hasPendingMessages: () => false,
			ui: {
				async select(title: string, options: string[], settings?: { initialIndex?: number }) {
					selectLog.push({ title, options, initialIndex: settings?.initialIndex });
					const next = selectReplies.shift();
					return next === "__last__" ? lastLabel : next;
				},
				async input() {
					return inputQuery;
				},
				async editor() {
					return editorReply;
				},
				notify(message: string) {
					notifications.push(message);
				},
			},
		} as unknown as ExtensionContext;
		const state = { cwd, policy, journal, jobs: { hasActiveJobs: false } } as RunState;
		let open: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
		const api = {
			on() {},
			registerCommand(name: string, command: { handler: typeof open }) {
				if (name === "agent") open = command.handler;
			},
			sendMessage() {},
		} as unknown as ExtensionAPI;
		try {
			for (const file of files) await journal.capture("turn-large", file, () => Bun.write(file, "agent edit"));
			const menuChoices = restoreMenuChoices(journal.pendingTurns(), cwd, Number.MAX_SAFE_INTEGER);
			expect(menuChoices).toHaveLength(66);
			const lastChoice = menuChoices.find(choice => choice.path === last)!;
			lastLabel = lastChoice.label;
			expect(lastChoice.label).not.toBe(menuChoices.find(choice => choice.path === first)!.label);
			inputQuery = "file-6";
			await productExtension(state, undefined, async () => {}, () => undefined)(api);
			if (!open) throw new Error("No /agent command");

			await open("", ctx);
			// Page 2 starts at file-19 (the turn row is entry 0).
			expect(selectLog[1]?.title).toContain("第 1/4 页");
			expect(selectLog[1]?.options.join("\n")).not.toContain("更多 · 已隐藏");
			expect(selectLog[2]?.title).toContain("第 2/4 页");
			expect(selectLog[2]?.options[0]).toContain("file-19.txt");
			expect(selectLog[2]?.options.slice(-4)).toEqual(["上一页", "下一页", "搜索文件或路径…", "返回"]);
			expect(selectLog[3]?.title).toContain("搜索“file-6”");
			expect(selectLog[3]?.options[4]).toBe(lastLabel);
			expect(selectLog[3]?.options.slice(5)).toEqual(["搜索文件或路径…", "返回"]);
			expect(notifications.at(-1)).toContain("已取消恢复");
			expect(await Bun.file(first).text()).toBe("agent edit");
			expect(await Bun.file(last).text()).toBe("agent edit");
			expect((await journal.stats()).pending).toBe(65);

			// Reopening keeps the search view on the previously located entry.
			await open("", ctx);
			expect(selectLog[5]?.title).toContain("搜索“file-6”");
			expect(selectLog[5]?.initialIndex).toBe(4);
			expect(selectLog[5]?.options[4]).toBe(lastLabel);
			expect(await Bun.file(first).text()).toBe("agent edit");
			expect(await Bun.file(last).text()).toBe("agent edit");
			expect((await journal.stats()).pending).toBe(65);

			// Confirming the previously searched entry restores only that file.
			editorReply = "";
			await open("", ctx);
			expect(selectLog[7]?.title).toContain("搜索“file-6”");
			expect(selectLog[7]?.initialIndex).toBe(4);
			expect(selectLog[7]?.options[4]).toBe(lastLabel);
			expect(selectLog[8]?.options).toEqual(["取消恢复", "确认恢复"]);
			expect(await Bun.file(last).text()).toBe("last original");
			expect(await Bun.file(first).text()).toBe("agent edit");
			expect((await journal.stats()).pending).toBe(64);

			// A completed restore clears the remembered search/page instead of
			// reopening on an empty "共 0 项" page.
			await open("", ctx);
			expect(selectLog[10]?.title).not.toContain("搜索“file-6”");
			expect(selectLog[10]?.title).toContain("第 1/4 页");
			expect(selectLog[10]?.options[0]).toContain("整轮");
			expect(selectLog[10]?.options.join("\n")).not.toContain("更多 · 已隐藏");
			expect(await Bun.file(first).text()).toBe("agent edit");
			expect(await Bun.file(last).text()).toBe("last original");
			expect((await journal.stats()).pending).toBe(64);
		} finally {
			await journal.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test("unknown journal ids are absent rather than pending", async () => {
	const notifications: string[] = [];
	const ctx = {
		hasUI: false,
		ui: { notify: (message: string) => notifications.push(message) },
	} as unknown as ExtensionContext;
	const state = {
		journal: {
			get: () => undefined,
		},
	} as unknown as RunState;
	await restoreFromCommand(
		state,
		ctx,
		{} as ExtensionAPI,
		[{ id: "missing", path: "/tmp/missing", before: null } as never],
		() => {},
	);
	expect(notifications).toHaveLength(1);
	expect(notifications[0]).toContain("没有尚未恢复");
});

test(
	"permissions commands enable auto for real writes without an approving callback",
	async () => {
		const f = await fixture();
		try {
			f.callTool("write", { path: "auto.txt", content: "AUTO_MODE_WRITE_OK" });
			const run = await f.run({
				action: "commands",
				commands: ["/permissions auto", "/session"],
				promptAfterCommands: "Create auto.txt in this project",
			});
			expect(run.code, run.stderr).toBe(0);
			expect(await Bun.file(path.join(f.cwd, "auto.txt")).text()).toBe("AUTO_MODE_WRITE_OK");
			const info = JSON.parse(run.result.displays.find((item: { title: string }) => item.title === "会话信息").text);
			expect(info.permissions).toBe("auto");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"full access is selected by a human command and is not inherited by resume",
	async () => {
		const f = await fixture();
		try {
			const external = path.join(f.root, "outside.txt");
			f.callTool("write", { path: external, content: "FULL_EXTERNAL_OK" });
			const first = await f.run({
				action: "commands",
				commands: ["/permissions full"],
				promptAfterCommands: "Create the selected outside file",
			});
			expect(first.code, first.stderr).toBe(0);
			expect(await Bun.file(external).text()).toBe("FULL_EXTERNAL_OK");
			const resumed = await f.run({ resume: first.result.sessionFile, action: "commands", commands: ["/session"] });
			expect(resumed.code, resumed.stderr).toBe(0);
			const info = JSON.parse(
				resumed.result.displays.find((item: { title: string }) => item.title === "会话信息").text,
			);
			expect(info.permissions).toBe("manual");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"basic information commands show product state without calling the model or enabling native subcommands",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({
				action: "commands",
				commands: [
					"/help",
					"/context",
					"/usage",
					"/session",
					"/tools",
					"/access",
					"/access list",
					"/rules",
					"/jobs",
					"/todo",
					"/mcp reload",
					"/session delete",
					"/compact remote",
				],
			});
			expect(run.code, run.stderr).toBe(0);
			const help = run.result.displays.find((item: { title: string }) => item.title === "命令帮助").text;
			expect(help).toContain("/redo");
			expect(help).toContain("/undo");
			expect(help).not.toContain("/reload-plugins");
			const tools = run.result.displays.find((item: { title: string }) => item.title === "工具状态 · 只读").text;
			expect(tools).toMatch(/基线启用[^\n]*write/);
			expect(tools).not.toMatch(/(?:基线启用|临时启用|关闭)[^\n]*eval/);
			const access = run.result.displays.filter(
				(item: { title: string }) => item.title === "授权分层 · 只读",
			);
			expect(access).toHaveLength(2);
			expect(access[0].text).toContain("授权分三层");
			expect(access[0].text).toContain("命令沙箱");
			const rules = run.result.displays.find(
				(item: { title: string }) => item.title === "项目规则来源 · 只读",
			);
			expect(rules.text).toContain("工作目录");
			expect(rules.text).toContain("AGENTS.md");
			expect(run.result.displays.some((item: { title: string }) => item.title === "上下文")).toBe(true);
			expect(run.result.displays.some((item: { title: string }) => item.title === "本地用量")).toBe(true);
			expect(run.result.notifications.filter((text: string) => text.includes("用法"))).toHaveLength(3);
			expect(f.requests).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"effort and plan commands change only the active session and reject unsupported arguments",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({
				action: "commands",
				commands: [
					"/effort low",
					"/effort impossible",
					"/plan on",
					"/plan on",
					"/plan status",
					"/plan off",
					"/plan status",
					"/plan extra",
				],
			});
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.thinking).toBe("low");
			expect(run.result.notifications.filter((text: string) => text.startsWith("当前模式"))).toEqual([
				"当前模式为只读计划。",
				"当前模式为执行。",
			]);
			expect(run.result.notifications.filter((text: string) => text.includes("用法"))).toHaveLength(2);
			expect(f.requests).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("a refused plan stays read-only and can be retried until the terminal receives admission", async () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({
		role: "assistant",
		stopReason: "stop",
		content: [{ type: "text", text: "PLAN_TO_RETRY" }],
		timestamp: Date.now(),
	} as AssistantMessage);
	recordPlanReply(manager);
	const policy = new Policy(process.cwd(), { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.mode = "plan";
	const state = { cwd: process.cwd(), sessionId: manager.getSessionId(), policy } as RunState;
	const messages: string[] = [];
	const ctx = {
		mode: "tui",
		hasUI: true,
		isIdle: () => true,
		hasPendingMessages: () => false,
		ui: {
			editor: async () => "",
			notify: (text: string) => messages.push(text),
			select: async () => "确认并执行第 1 版",
			setStatus: () => {},
		},
	} as unknown as ExtensionContext;
	const submissions: string[] = [];
	const session = {
		sessionManager: manager,
		getGoalModeState: () => undefined,
		prompt: async (text: string, options: { onPromptDispatched(): void }) => {
			submissions.push(text);
			if (submissions.length === 1) throw new Error("fixture admission refused");
			options.onPromptDispatched();
			return true;
		},
	} as unknown as AgentSession;
	const command = (args: string) =>
		handleProductCommand("/plan " + args, state, ctx, {} as ExtensionAPI, () => session);
	const review = () => command("review");
	expect(latestPlan(manager)).toBeUndefined();
	await command("submit");
	expect(latestPlan(manager)?.version).toBe(1);
	await command("submit");
	expect(latestPlan(manager)?.version).toBe(1);
	expect(submissions).toHaveLength(0);
	await review();
	expect(latestPlan(manager)?.started).toBeFalsy();
	expect(state.policy.mode).toBe("plan");
	expect(messages.at(-1)).toContain("已恢复只读");
	expect(messages.at(-1)).toContain("fixture admission refused");
	expect(await review()).toEqual({ handled: true });
	expect(latestPlan(manager)?.started).toBe(true);
	expect(state.policy.mode).toBe("execute");
	expect(submissions).toHaveLength(2);
	expect(submissions[0]).toContain("PLAN_TO_RETRY");
	expect(submissions[1]).toBe(submissions[0]);
});

test(
	"/redo without an interactive confirmation cannot send another request",
	async () => {
		const f = await fixture();
		try {
			f.failModel(401, "fixture failed once");
			const first = await f.run();
			expect(first.code, first.stderr).toBe(0);
			f.recoverModel();
			const second = await f.run({ resume: first.result.sessionFile, action: "commands", commands: ["/redo"] });
			expect(second.code, second.stderr).toBe(0);
			expect(f.requests).toHaveLength(1);
			expect(second.result.notifications.join(" ")).toContain("/retry");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

for (const command of ["/retry", "/redo", "/continue"])
	test(
		`${command} resumes the failed turn without inserting another user prompt`,
		async () => {
			const f = await fixture();
			try {
				f.failModel(401, "fixture failed once");
				const first = await f.run();
				expect(first.code, first.stderr).toBe(0);
				expect(first.result.messages.at(-1).stopReason).toBe("error");
				f.recoverModel();
				const second = await f.run({
					resume: first.result.sessionFile,
					action: "commands",
					commands: [command],
					confirmRedo: command === "/redo",
				});
				expect(second.code, second.stderr).toBe(0);
				expect(second.result.messages.at(-1).content).toContainEqual({ type: "text", text: "LOCAL_PRODUCT_OK" });
				expect(second.result.messages.filter((message: { role: string }) => message.role === "user")).toHaveLength(
					1,
				);
				expect(f.requests).toHaveLength(2);
			} finally {
				await f.close();
			}
		},
		HOST_TEST_TIMEOUT,
	);

test(
	"undo restores the latest file turn, preserves earlier edits and history, and can continue after resume",
	async () => {
		const f = await fixture();
		try {
			const first = await f.run({ action: "undo", approve: true });
			expect(first.code, first.stderr).toBe(0);
			expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("first turn");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).exists()).toBe(false);
			if (process.platform !== "win32") expect(first.result.undoExpectedMode).toBe(0o755);
			expect((await fs.stat(path.join(f.cwd, "existing.txt"))).mode & 0o777).toBe(first.result.undoExpectedMode);
			expect(first.result.changes.filter((item: { restored: boolean }) => item.restored)).toHaveLength(3);
			expect(
				first.result.messages.some(
					(item: { role: string; customType?: string }) =>
						item.role === "custom" && item.customType === "file-undo",
				),
			).toBe(true);
			expect(first.result.messages.filter((item: { role: string }) => item.role === "user")).toHaveLength(1);
			expect(f.requests).toHaveLength(1);
			const second = await f.run({
				resume: first.result.sessionFile,
				approve: true,
				action: "commands",
				commands: ["/undo", "/undo"],
			});
			expect(second.code, second.stderr).toBe(0);
			expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("user original");
			expect(second.result.changes.every((item: { restored: boolean }) => item.restored)).toBe(true);
			expect(f.requests).toHaveLength(1);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

for (const scenario of [
	"conflict",
	"denied",
	"plan-after-approval",
	"queued-plan",
	"pending-job",
	"late-plan",
] as const)
	test(
		`undo preserves all files when ${scenario}`,
		async () => {
			const f = await fixture();
			try {
				const run = await f.run({
					action: "undo",
					approve: scenario !== "denied",
					undoScenario: scenario === "denied" ? "normal" : scenario,
				});
				expect(run.code, run.stderr).toBe(0);
				expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("second final");
				expect(await Bun.file(path.join(f.cwd, "created.txt")).text()).toBe(
					scenario === "conflict" ? "user continued editing" : "new file",
				);
				expect(run.result.changes.every((item: { restored: boolean }) => !item.restored)).toBe(true);
				const reason =
					scenario === "conflict"
						? "冲突"
						: scenario === "denied"
							? "拒绝"
							: scenario === "pending-job"
								? "后台任务"
								: "计划模式";
				expect(run.result.notifications.some((text: string) => text.includes(reason))).toBe(true);
				expect(run.result.messages.some((item: { customType?: string }) => item.customType === "file-undo")).toBe(
					false,
				);
			} finally {
				await f.close();
			}
		},
		HOST_TEST_TIMEOUT,
	);

test(
	"undo keeps separate file turns across retries resumed in different processes",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.cwd, "round.txt"), "user original");
			f.callTools([
				{ name: "write", arguments: { path: "round.txt", content: "first attempt" } },
				{ name: "write", arguments: { path: "round.txt", content: "second attempt" } },
				{ name: "write", arguments: { path: "round.txt", content: "third attempt" } },
			]);
			f.failAfterTools(1);
			const first = await f.run({ approve: true });
			expect(first.code, first.stderr).toBe(0);
			expect(first.result.messages.at(-1).stopReason).toBe("error");
			f.failAfterTools(2);
			const second = await f.run({
				resume: first.result.sessionFile,
				approve: true,
				action: "commands",
				commands: ["/retry"],
			});
			expect(second.code, second.stderr).toBe(0);
			expect(second.result.messages.at(-1).stopReason).toBe("error");
			expect(await Bun.file(path.join(f.cwd, "round.txt")).text()).toBe("second attempt");
			f.failAfterTools(undefined);
			const third = await f.run({
				resume: first.result.sessionFile,
				approve: true,
				action: "commands",
				commands: ["/redo"],
				confirmRedo: true,
			});
			expect(third.code, third.stderr).toBe(0);
			expect(await Bun.file(path.join(f.cwd, "round.txt")).text()).toBe("third attempt");
			const undo = await f.run({
				resume: first.result.sessionFile,
				approve: true,
				action: "commands",
				commands: ["/undo"],
			});
			expect(undo.code, undo.stderr).toBe(0);
			expect(await Bun.file(path.join(f.cwd, "round.txt")).text()).toBe("second attempt");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"fresh preserves the transcript and next request uses new provider connection state",
	async () => {
		const f = await fixture();
		try {
			const first = await f.run();
			const fresh = await f.run({
				resume: first.result.sessionFile,
				action: "commands",
				commands: ["/fresh", "/retry", "/redo extra"],
				promptAfterCommands: "AFTER_FRESH",
			});
			expect(fresh.code, fresh.stderr).toBe(0);
			expect(fresh.result.messages.filter((item: { role: string }) => item.role === "user")).toHaveLength(2);
			expect(f.requests).toHaveLength(2);
			expect(JSON.stringify(f.requests[1].messages)).toContain("PRODUCT_HISTORY");
			expect(JSON.stringify(f.requests[1].messages)).toContain("AFTER_FRESH");
			expect(f.requestHeaders[1].sessionId).not.toBe(f.requestHeaders[0].sessionId);
			expect(fresh.result.sessionFile).toBe(first.result.sessionFile);
			expect(fresh.result.notifications.some((text: string) => text.includes("没有可重试"))).toBe(true);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"undo preview and its actual approval may both outlast the input handler budget",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ action: "undo", undoScenario: "slow-ui" });
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.actionResult).toEqual({ handled: true });
			const preview = run.result.displays.find((item: { title: string }) => item.title.includes("恢复预览"))!;
			expect(preview.title).toContain("Esc 取消");
			expect(preview.text).toContain("删除（本轮创建");
			expect(preview.text).toContain("覆盖（恢复为修改前的内容）");
			expect(preview.text).toContain("恢复会先整批校验");
			expect(preview.text).not.toContain("整批都不会写入");
			// The editor opens at the end, so the file list must be last.
			expect(preview.text.lastIndexOf('"files"')).toBeGreaterThan(preview.text.lastIndexOf('"diffs"'));
			expect(run.result.undoConfirmations).toBe(1);
			expect(run.result.undoConfirmationText).toContain(path.join(f.cwd, "existing.txt"));
			expect(run.result.undoConfirmationText).toContain(path.join(f.cwd, "created.txt"));
			expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("first turn");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).exists()).toBe(false);
			expect(run.result.notifications.some((text: string) => text.includes("timed out"))).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"cancelling the undo preview with Esc leaves files and the journal untouched",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ action: "undo", undoScenario: "preview-cancel" });
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.actionResult).toEqual({ handled: true });
			expect(run.result.displays.some((item: { title: string }) => item.title.includes("恢复预览"))).toBe(true);
			expect(run.result.undoConfirmations).toBe(0);
			expect(run.result.notifications.some((text: string) => text.includes("已取消恢复"))).toBe(true);
			expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("second final");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).text()).toBe("new file");
			expect(
				(run.result.changes as { restored: boolean }[]).every(change => change.restored === false),
			).toBe(true);
			expect(
				(run.result.messages as { customType?: string }[]).some(item => item.customType === "file-undo"),
			).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"declining the second undo confirmation leaves files and the journal untouched",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ action: "undo", undoScenario: "preview-decline" });
			expect(run.code, run.stderr).toBe(0);
			expect(run.result.actionResult).toEqual({ handled: true });
			const preview = run.result.displays.find((item: { title: string }) => item.title.includes("恢复预览"))!;
			expect(preview.text).toContain("删除（本轮创建");
			expect(run.result.undoConfirmations).toBe(1);
			expect(run.result.notifications.some((text: string) => text.includes("已取消恢复"))).toBe(true);
			expect(await Bun.file(path.join(f.cwd, "existing.txt")).text()).toBe("second final");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).text()).toBe("new file");
			expect(
				(run.result.changes as { restored: boolean }[]).every(change => change.restored === false),
			).toBe(true);
			expect(
				(run.result.messages as { customType?: string }[]).some(item => item.customType === "file-undo"),
			).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

for (const resumed of [false, true])
	test(
		`undo notification is kept when ${resumed ? "resumed redo" : "retry"} continues a failed model response`,
		async () => {
			const f = await fixture();
			try {
				await Bun.write(path.join(f.cwd, "retry-undo.txt"), "user original");
				f.callTools([{ name: "write", arguments: { path: "retry-undo.txt", content: "agent modification" } }]);
				f.failAfterTools(1);
				const first = await f.run({ approve: true });
				expect(first.code, first.stderr).toBe(0);
				f.failAfterTools(undefined);
				let sessionFile = first.result.sessionFile;
				if (resumed) {
					const undo = await f.run({
						resume: sessionFile,
						action: "commands",
						approve: true,
						commands: ["/undo"],
					});
					expect(undo.code, undo.stderr).toBe(0);
					sessionFile = undo.result.sessionFile;
				}
				const retry = await f.run({
					resume: sessionFile,
					action: "commands",
					approve: true,
					commands: resumed ? ["/redo"] : ["/undo", "/retry"],
					confirmRedo: resumed,
				});
				expect(retry.code, retry.stderr).toBe(0);
				expect(retry.result.messages.at(-1).content).toContainEqual({ type: "text", text: "LOCAL_PRODUCT_OK" });
				expect(await Bun.file(path.join(f.cwd, "retry-undo.txt")).text()).toBe("user original");
				expect(JSON.stringify(f.requests.at(-1)!.messages)).toContain("retry-undo.txt");
				expect(JSON.stringify(f.requests.at(-1)!.messages)).toContain("重新读取");
			} finally {
				await f.close();
			}
		},
		HOST_TEST_TIMEOUT,
	);
