import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
	GUI_PROTOCOL_VERSION,
	type GuiCommand,
	type GuiEvent,
	type PersonalMemoryView,
	type ProjectSnapshotWire,
	type ResourceSummary,
	type SessionKey,
	type SessionOrganizationAction,
	type SideChatReplyWire,
	type SideChatWorkWire,
	type RuntimeCompactionSnapshot,
	type TranscriptEntry,
	type TranscriptPage,
	type TranscriptEntryText,
} from "@z9t/workflow-ui-protocol";
import { guiWorkerEnvironment, GuiWorkerClient } from "../src/gui/worker-client";
import { GuiWorkerSupervisor } from "../src/gui/worker-supervisor";
import { chatGroupKey } from "../src/gui/chat-work";
import { workspaceSessionRoot } from "../src/gui/history";
import { lateSourceEntries, removeSessionStateDirectory } from "../src/gui/worker";
import { ProjectStore } from "../src/project/store";
import { ChangeJournal } from "../src/changes/journal";
import { sessionStateDirectory } from "../src/runtime/session-state";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";
import { expectAutoPolicy, systemPromptText } from "./intelligent-ui-policy";
import { insertFileReference } from "../../workflow-web/src/attachments";

test(
	"Git review checks the inspected patch again before making any model request",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			expect(await Bun.spawn(["git", "init", "-b", "main"], { cwd: f.cwd, stdout: "ignore" }).exited).toBe(0);
			const file = path.join(f.cwd, "local.ts");
			await Bun.write(file, "before\n");
			f.respond(() => ({ text: "READ_ONLY_REVIEW", delayMs: 400 }));
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			try {
				const { runtime: target } = await client.waitReady();
				const base = { v: GUI_PROTOCOL_VERSION, controllerId: "git-test", target } as const;
				const inspect = () => client.execute({ ...base, type: "project.diff", commandId: Bun.randomUUIDv7() });
				const review = (snapshotId: string) =>
					client.execute({
						...base,
						type: "project.review",
						confirmed: true,
						commandId: Bun.randomUUIDv7(),
						snapshotId,
					});
				const initial = await inspect();
				expect(initial.ok, initial.message).toBe(true);
				const diff = initial.data?.diff as { id: string; patch: string };
				expect(diff.patch).toContain("before");
				await Bun.write(file, "after\n");
				const stale = await review(diff.id);
				expect(stale.ok).toBe(false);
				expect(stale.message).toContain("重新查看");
				expect(f.requests).toHaveLength(0);
				const current = (await inspect()).data?.diff as { id: string };
				const pending = review(current.id);
				for (let i = 0; i < 100 && !f.requests.length; i++) await Bun.sleep(15);
				const reviewing = (await client.snapshot()).runtime?.reviewRunning;
				const result = await pending;
				expect(reviewing).toBe(true);
				expect((await client.snapshot()).runtime?.reviewRunning).toBe(false);
				expect(result.ok, result.message).toBe(true);
				expect(result.data?.review).toMatchObject({ output: "READ_ONLY_REVIEW" });
				expect(await Bun.file(file).text()).toBe("after\n");
			} finally {
				await client.close();
			}
		} finally {
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"review removes credential markers from comments and read results even when the patch is harmless",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			expect(await Bun.spawn(["git", "init", "-b", "main"], { cwd: f.cwd, stdout: "ignore" }).exited).toBe(0);
			await Bun.write(path.join(f.cwd, "local.ts"), "PUBLIC_CONTEXT\nsk-FAKE_SECONDARY_TOKEN\n");
			expect(await Bun.spawn(["git", "add", "."], { cwd: f.cwd, stdout: "ignore" }).exited).toBe(0);
			expect(
				await Bun.spawn(
					[
						"git",
						"-c",
						"user.name=Test",
						"-c",
						"user.email=local@example.test",
						"-c",
						"commit.gpgsign=false",
						"commit",
						"-m",
						"base",
					],
					{ cwd: f.cwd, stdout: "ignore" },
				).exited,
			).toBe(0);
			await Bun.write(path.join(f.cwd, "changed.ts"), "REVIEW_PUBLIC_PATCH\n");
			f.respond(body =>
				body.messages.some(message => message.role === "tool")
					? { text: "DONE" }
					: { call: { name: "read", arguments: { path: "local.ts" } } },
			);
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			try {
				const { runtime: target } = await client.waitReady();
				const meta = { v: GUI_PROTOCOL_VERSION, controllerId: "sensitive-review", target } as const;
				const preview = await client.execute({ ...meta, type: "project.diff", commandId: Bun.randomUUIDv7() });
				const diff = preview.data?.diff as { id: string; patch: string };
				expect(diff.patch).toContain("REVIEW_PUBLIC_PATCH");
				const result = await client.execute({
					...meta,
					type: "project.review",
					snapshotId: diff.id,
					confirmed: true,
					commandId: Bun.randomUUIDv7(),
					comment: "CHECK_FOCUS sk-FAKE_COMMENT_MARKER",
				});
				expect(result.ok, result.message).toBe(true);
				const messages = JSON.stringify(f.requests.map(body => body.messages));
				expect(messages).toContain("CHECK_FOCUS");
				expect(messages).toContain("PUBLIC_CONTEXT");
				expect(messages).not.toContain("FAKE_SECONDARY_TOKEN");
				expect(messages).not.toContain("FAKE_COMMENT_MARKER");
			} finally {
				await client.close();
			}
		} finally {
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"committed branch changes can be reviewed by path and history reopens without another request",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const git = async (...args: string[]) => {
				const cmd = [
					"git",
					"-c",
					"user.name=Test",
					"-c",
					"user.email=local@example.test",
					"-c",
					"commit.gpgsign=false",
				];
				expect(await Bun.spawn([...cmd, ...args], { cwd: f.cwd, stdout: "ignore" }).exited).toBe(0);
			};
			await git("init", "-b", "main");
			await git("commit", "--allow-empty", "-m", "start");
			await git("switch", "-c", "feature");
			await Bun.write(path.join(f.cwd, "selected.ts"), "KEEP_IN_REVIEW");
			await Bun.write(path.join(f.cwd, "skip.ts"), "OMIT_FROM_REVIEW");
			await git("add", ".");
			await git("commit", "-m", "feature");
			f.respond(() => ({ text: "SAVED_FINDING" }));
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			try {
				const { runtime: target } = await client.waitReady();
				const meta = () =>
					({ v: GUI_PROTOCOL_VERSION, controllerId: "git-test", target, commandId: Bun.randomUUIDv7() }) as const;
				const selection = { base: "main", excludedPaths: ["skip.ts"] };
				const preview = await client.execute({ ...meta(), type: "project.diff", ...selection });
				expect(preview.ok, preview.message).toBe(true);
				const diff = preview.data?.diff as { id: string; patch: string; files: { path: string }[] };
				expect(diff.patch).toContain("KEEP_IN_REVIEW");
				expect(diff.files.map(file => file.path)).toEqual(["selected.ts"]);
				const response = await client.execute({
					...meta(),
					type: "project.review",
					...selection,
					snapshotId: diff.id,
					confirmed: true,
					comment: "CHECK_THIS_LINE",
				});
				expect(response.ok, response.message).toBe(true);
				const history = await client.execute({ ...meta(), type: "project.review.history" });
				expect(history.ok, history.message).toBe(true);
				expect(history.data?.reviews).toMatchObject([{ output: "SAVED_FINDING" }]);
				expect(f.requests).toHaveLength(1);
				expect(JSON.stringify(f.requests[0]?.messages)).toContain("CHECK_THIS_LINE");
				expect(JSON.stringify(f.requests[0]?.messages)).not.toContain("OMIT_FROM_REVIEW");
				expect(f.requests[0]?.tools ?? []).toHaveLength(0);
			} finally {
				await client.close();
			}
		} finally {
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"workbench path references never inject the selected file or an unrelated prefix into the model request",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const files = ["报告", "报告 终稿.md", "plain.md", "with @private", "private"];
			for (const file of files) await Bun.write(path.join(f.cwd, file), "PRIVATE_REFERENCE_BODY_" + file);
			const text = files.slice(1, 4).reduce(insertFileReference, "核对路径");
			const receipt = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "file-reference",
				type: "chat.submit",
				target,
				text,
			});
			expect(receipt.ok, receipt.message).toBe(true);
			for (let n = 0; n < 250 && !f.requests.length; n++) await Bun.sleep(20);
			const wire = JSON.stringify(f.requests[0]?.messages);
			expect(wire).toContain("报告 终稿.md");
			expect(wire).not.toContain("PRIVATE_REFERENCE_BODY_");
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("a replacement worker cannot inherit the launcher session from a different preset", () => {
	const previous = process.env.MY_AGENT_GUI_RESUME;
	try {
		const session = path.join("fixture", "old-session.jsonl");
		process.env.MY_AGENT_GUI_RESUME = session;
		const options = { home: os.tmpdir(), cwd: os.tmpdir(), preset: "coding" };
		expect(guiWorkerEnvironment(options, "worker-token").MY_AGENT_GUI_RESUME).toBeUndefined();
		expect(guiWorkerEnvironment({ ...options, resume: session }, "worker-token").MY_AGENT_GUI_RESUME).toBe(session);
	} finally {
		if (previous === undefined) delete process.env.MY_AGENT_GUI_RESUME;
		else process.env.MY_AGENT_GUI_RESUME = previous;
	}
});

test(
	"permission switches acknowledge the issuing command without publishing a workbench banner",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const banners: string[] = [];
		const off = client.onEvent(event => {
			if (event.type === "notice" && event.payload.message.includes("自动授权已启用"))
				banners.push(event.payload.message);
		});
		try {
			const { runtime: target } = await client.waitReady();
			expect((await client.snapshot()).workspace.demo).toBe(true);
			const enableAuto = () =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					type: "permissions.set",
					target,
					mode: "auto",
				});
			const changed = await enableAuto();
			const repeated = await enableAuto();
			expect((await client.snapshot()).runtime?.permissions).toBe("auto");
			expect(banners).toEqual([]);
			expect(changed.ok, changed.message).toBe(true);
			expect(changed.data?.approvalModeNotice).toContain("自动授权已启用");
			expect(repeated.ok, repeated.message).toBe(true);
			expect(repeated.data?.approvalModeNotice).toBeUndefined();

			const setFull = (confirmed?: boolean) =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					type: "permissions.set",
					target,
					mode: "full",
					...(confirmed === undefined ? {} : { confirmed }),
				});
			// A programmatic switch without the pre-decision confirmation is refused
			// and leaves the displayed/runtime permission untouched.
			const updates: string[] = [];
			const unsubscribe = client.onEvent(event => {
				if (event.type === "runtime") updates.push(event.payload.permissions);
			});
			const refused = await setFull();
			expect(refused.ok).toBe(false);
			expect(refused.message).toContain("确认");
			expect((await client.snapshot()).runtime?.permissions).toBe("auto");
			unsubscribe();
			expect(updates).toEqual([]);

			const full = await setFull(true);
			expect(full.ok, full.message).toBe(true);
			expect(full.data?.approvalModeNotice).toContain("完整授权（无沙箱）");
			expect((await client.snapshot()).runtime?.permissions).toBe("full");

			// Downgrading must not repeat the confirmation.
			const downgrade = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "workbench",
				type: "permissions.set",
				target,
				mode: "manual",
			});
			expect(downgrade.ok, downgrade.message).toBe(true);
			expect((await client.snapshot()).runtime?.permissions).toBe("manual");
		} finally {
			off();
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"GUI history skips unused sessions but retains drafts, task-linked, pinned and archived sessions",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: scope.workspace,
				}) as const;
			const open = async () => {
				const result = await client.execute({ ...meta(), type: "sessions.new" });
				expect(result.ok, result.message).toBe(true);
				const session = (await client.snapshot()).runtime?.session;
				if (!session) throw new Error("新会话缺少运行时");
				return session;
			};
			const draftSession = { presetId: scope.runtime.presetId, sessionId: scope.runtime.sessionId };
			expect((await client.snapshot()).workspace.sessions).toEqual([]);
			const draftKey = { ...draftSession, channelId: "main" };
			const saved = await client.execute({
				...meta(),
				type: "ui.save",
				expectedRevision: 0,
				update: { drafts: [{ key: draftKey, text: "这条草稿还没发" }] },
			});
			expect(saved.ok, saved.message).toBe(true);
			const unopened = await open();
			const linkedSession = await open();
			const created = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "稍后继续的任务" },
			});
			const taskId = (created.data?.project as ProjectSnapshotWire | undefined)?.tasks[0]?.id;
			if (!taskId) throw new Error(created.message ?? "验收任务没有返回 ID");
			const linked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 1,
				command: { type: "linkSession", taskId, session: linkedSession },
			});
			expect(linked.ok, linked.message).toBe(true);
			const pinnedEmpty = await open();
			const pinned = await client.execute({
				...meta(),
				type: "sessions.organize",
				session: pinnedEmpty,
				action: { kind: "pin", pinned: true },
			});
			expect(pinned.ok, pinned.message).toBe(true);
			const archivedEmpty = await open();
			const archived = await client.execute({
				...meta(),
				type: "sessions.organize",
				session: archivedEmpty,
				action: { kind: "archive", archived: true },
			});
			expect(archived.ok, archived.message).toBe(true);
			const current = await open();
			const snapshot = await client.snapshot();
			expect(snapshot.runtime?.session).toEqual(current);
			expect(new Set(snapshot.workspace.sessions.map(row => row.key.sessionId))).toEqual(
				new Set([
					draftSession.sessionId,
					linkedSession.sessionId,
					pinnedEmpty.sessionId,
					archivedEmpty.sessionId,
				]),
			);
			// An unused empty session stays hidden, including the active blank one.
			expect(snapshot.workspace.sessions.some(row => row.key.sessionId === unopened.sessionId)).toBe(false);
			expect(snapshot.workspace.sessions.some(row => row.key.sessionId === current.sessionId)).toBe(false);
			expect(snapshot.workspace.sessions.find(row => row.key.sessionId === pinnedEmpty.sessionId)).toMatchObject({
				pinned: true,
			});
			expect(
				snapshot.workspace.sessions.find(row => row.key.sessionId === archivedEmpty.sessionId),
			).toMatchObject({ archived: true });
			const oldStub = await client.execute({ ...meta(), type: "sessions.read", session: unopened });
			expect(oldStub.data?.page).toMatchObject({ entries: [] });
			const resumed = await client.execute({ ...meta(), type: "sessions.activate", session: draftSession });
			expect(resumed.ok, resumed.message).toBe(true);
			const restored = await client.snapshot();
			expect(restored.runtime?.session).toEqual(draftSession);
			expect(restored.ui?.drafts).toContainEqual(
				expect.objectContaining({ key: draftKey, text: "这条草稿还没发" }),
			);
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the GUI worker can organize an inactive session and refuses to delete a task-linked original",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const original = { presetId: scope.runtime.presetId, sessionId: scope.runtime.sessionId };
			const removals: SessionKey[] = [];
			client.onEvent(event => {
				if (event.type === "session.deleted") removals.push(event.payload.session);
			});
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: scope.workspace,
				}) as const;
			const organize = (action: SessionOrganizationAction) =>
				client.execute({ ...meta(), type: "sessions.organize", session: original, action });
			const initialTitle = await organize({ kind: "rename", title: "初始会话" });
			expect(initialTitle.ok, initialTitle.message).toBe(true);
			const opened = await client.execute({ ...meta(), type: "sessions.new" });
			expect(opened.ok, opened.message).toBe(true);
			const renamed = await organize({ kind: "rename", title: "历史会话" });
			expect(renamed.ok, renamed.message).toBe(true);
			const pinned = await organize({ kind: "pin", pinned: true });
			expect(pinned.ok, pinned.message).toBe(true);
			const archived = await organize({ kind: "archive", archived: true });
			expect(archived.ok, archived.message).toBe(true);
			const list = (await client.snapshot()).workspace.sessions;
			expect(list.find(session => session.key.sessionId === original.sessionId)).toMatchObject({
				title: "历史会话",
				active: false,
				pinned: true,
				archived: true,
			});
			const project = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "保留关联原文" },
			});
			expect(project.ok, project.message).toBe(true);
			const taskId = (project.data?.project as ProjectSnapshotWire | undefined)?.tasks[0]?.id;
			if (!taskId) throw new Error("验收任务没有返回 ID");
			const linked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 1,
				command: { type: "linkSession", taskId, session: original },
			});
			expect(linked.ok, linked.message).toBe(true);
			const refused = await organize({ kind: "delete", confirmed: true });
			expect(refused.ok).toBe(false);
			expect(refused.message).toContain("关联");
			expect(removals).toEqual([]);
			const read = await client.execute({ ...meta(), type: "sessions.read", session: original });
			expect(read.ok, read.message).toBe(true);
			const unlinked = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 2,
				command: { type: "unlinkSession", taskId, session: original },
			});
			expect(unlinked.ok, unlinked.message).toBe(true);
			const current = (await client.snapshot()).runtime?.session;
			const deleted = await organize({ kind: "delete", confirmed: true });
			expect(deleted.ok, deleted.message).toBe(true);
			const afterDelete = await client.snapshot();
			expect(afterDelete.runtime?.session).toEqual(current);
			expect(removals).toEqual([original]);
			expect(afterDelete.workspace.deletedSessions).toContainEqual(original);
			expect(afterDelete.workspace.sessions.some(item => item.key.sessionId === original.sessionId)).toBe(false);
			const missing = await client.execute({ ...meta(), type: "sessions.read", session: original });
			expect(missing.ok).toBe(false);
			const staleLink = await client.execute({
				...meta(),
				type: "project.apply",
				expectedRevision: 3,
				command: { type: "linkSession", taskId, session: original },
			});
			expect(staleLink.ok, staleLink.message).toBe(false);
			expect((await client.snapshot()).project?.tasks[0].sessions).toEqual([]);
			if (!current) throw new Error("删除历史会话后缺少当前会话");
			const deletedCurrent = await client.execute({
				...meta(),
				type: "sessions.organize",
				session: current,
				action: { kind: "delete", confirmed: true },
			});
			expect(deletedCurrent.ok, deletedCurrent.message).toBe(true);
			const replacement = await client.snapshot();
			expect(replacement.runtime?.session.sessionId).not.toBe(current.sessionId);
			expect(replacement.workspace.sessions.some(item => item.key.sessionId === current.sessionId)).toBe(false);
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"session management honors a different preset's live claim and leaves its transcript intact",
	async () => {
		const f = await fixture();
		const options = { home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT };
		await fs.mkdir(f.home, { recursive: true });
		const canonicalHome = await fs.realpath(f.home);
		const alias = path.join(f.root, "home-alias");
		await fs.symlink(canonicalHome, alias, process.platform === "win32" ? "junction" : "dir");
		const envKeys = ["PI_TEST_SESSION_OWNERS_DIR", "XDG_STATE_HOME"] as const;
		const [owner, viewer] = (() => {
			const env = envKeys.map(key => process.env[key]);
			try {
				// Separate child processes must use their production lock directories.
				for (const key of envKeys) delete process.env[key];
				return [
					GuiWorkerClient.spawn({ ...options, home: alias, preset: "chat" }),
					GuiWorkerClient.spawn({ ...options, home: canonicalHome }),
				];
			} finally {
				for (const [index, key] of envKeys.entries()) {
					if (env[index] !== undefined) process.env[key] = env[index];
				}
			}
		})();
		try {
			const [owned, viewed] = await Promise.all([owner.waitReady(), viewer.waitReady()]);
			const session = { presetId: owned.runtime.presetId, sessionId: owned.runtime.sessionId };
			const organize = (client: GuiWorkerClient, action: SessionOrganizationAction) =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "workbench",
					target: viewed.workspace,
					type: "sessions.organize",
					session,
					action,
				});
			expect((await organize(owner, { kind: "rename", title: "原会话" })).ok).toBe(true);
			expect((await organize(viewer, { kind: "archive", archived: true })).ok).toBe(true);
			const rename = await organize(viewer, { kind: "rename", title: "其他窗口重命名" });
			const deletion = await organize(viewer, { kind: "delete", confirmed: true });
			expect(rename.ok, rename.message).toBe(false);
			expect(rename.message).toMatch(/占用|使用/);
			expect(deletion.ok, deletion.message).toBe(false);
			expect(deletion.message).toMatch(/占用|使用/);
			const kept = (await owner.snapshot()).workspace.sessions.find(
				item => item.key.sessionId === session.sessionId,
			);
			expect(kept).toMatchObject({ title: "原会话", archived: true });
			expect((await viewer.snapshot()).runtime?.session.sessionId).toBe(viewed.runtime.sessionId);
			await owner.close();
			expect((await organize(viewer, { kind: "rename", title: "退出后改名" })).ok).toBe(true);
			expect((await organize(viewer, { kind: "delete", confirmed: true })).ok).toBe(true);
			const missing = await viewer.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "workbench",
				target: viewed.workspace,
				type: "sessions.read",
				session,
			});
			expect(missing.ok).toBe(false);
		} finally {
			await Promise.all([owner.close(), viewer.close()]);
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"worker client performs a real handshake, snapshot and command roundtrip",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-worker-"));
		const home = path.join(root, "home");
		const cwd = path.join(root, "workspace");
		await fs.mkdir(cwd, { recursive: true });
		const client = GuiWorkerClient.spawn({ home, cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			expect(scope.runtime.sessionId.length).toBeGreaterThan(0);
			expect(scope.runtime.generation).toBe(0);
			expect(scope.workspace.projectId).toMatch(/^[0-9a-f]{64}$/);

			const initial = await client.snapshot();
			expect(initial.v).toBe(1);
			expect(initial.workspace.projectId).toBe(scope.workspace.projectId);
			expect(initial.workspace.models?.length).toBeGreaterThanOrEqual(1);
			expect(initial.runtime?.session.sessionId).toBe(scope.runtime.sessionId);
			expect(initial.pending).toEqual([]);

			const command: GuiCommand = {
				v: GUI_PROTOCOL_VERSION,
				commandId: "worker-command-1",
				controllerId: "worker-controller-1",
				type: "sessions.list",
				target: scope.workspace,
			};
			const result = await client.execute(command);
			expect(result.ok).toBe(true);
			expect(result.data?.sessions).toEqual([]);

			const stale = await client.execute({
				...command,
				commandId: "worker-command-2",
				type: "chat.stop",
				target: { ...scope.runtime, generation: scope.runtime.generation + 5 },
			} as GuiCommand);
			expect(stale.ok).toBe(false);
			expect(stale.code).toBe("stale_scope");

			const projectRead = await client.execute({
				...command,
				commandId: "worker-project-read",
				type: "project.read",
			} as GuiCommand);
			expect(projectRead.ok, projectRead.message).toBe(true);
			const project = (projectRead.data as { project: { revision: number; tasks: unknown[] } }).project;
			expect(project.revision).toBe(0);

			const applied = await client.execute({
				...command,
				commandId: "worker-project-apply",
				type: "project.apply",
				expectedRevision: project.revision,
				command: { type: "create", title: "GUI 集成任务" },
			} as GuiCommand);
			expect(applied.ok, applied.message).toBe(true);
			const after = (applied.data as { project: { revision: number; tasks: { id: string; title: string }[] } }).project;
			expect(after.revision).toBe(1);
			expect(after.tasks[0]?.title).toBe("GUI 集成任务");
			const taskId = after.tasks[0]!.id;

			// Acceptance versions, cancellation and archive flags survive the wire.
			const review = await client.execute({
				...command,
				commandId: "worker-project-review",
				type: "project.apply",
				expectedRevision: 1,
				command: { type: "stage", taskId, stage: "review" },
			} as GuiCommand);
			expect(review.ok, review.message).toBe(true);
			const accepted = await client.execute({
				...command,
				commandId: "worker-project-accept",
				type: "project.apply",
				expectedRevision: 2,
				command: { type: "accept", taskId, evidence: { kind: "user", summary: "macOS 通过" } },
			} as GuiCommand);
			expect(accepted.ok, accepted.message).toBe(true);
			const archived = await client.execute({
				...command,
				commandId: "worker-project-archive",
				type: "project.apply",
				expectedRevision: 3,
				command: { type: "archive", taskId },
			} as GuiCommand);
			expect(archived.ok, archived.message).toBe(true);
			const second = await client.execute({
				...command,
				commandId: "worker-project-second",
				type: "project.apply",
				expectedRevision: 4,
				command: { type: "create", title: "误建任务" },
			} as GuiCommand);
			const secondId = (second.data as { project: { tasks: { id: string }[] } }).project.tasks[1]!.id;
			const cancelled = await client.execute({
				...command,
				commandId: "worker-project-cancel",
				type: "project.apply",
				expectedRevision: 5,
				command: { type: "cancel", taskId: secondId, reason: "重复创建" },
			} as GuiCommand);
			expect(cancelled.ok, cancelled.message).toBe(true);
			const afterCancel = (await client.execute({
				...command,
				commandId: "worker-project-after-cancel",
				type: "project.read",
			} as GuiCommand)).data as { project: ProjectSnapshotWire };
			expect(afterCancel.project.tasks.find(task => task.id === secondId)?.cancelled).toEqual({
				reason: "重复创建",
				at: expect.any(Number),
			});
			const reopenedSecond = await client.execute({
				...command,
				commandId: "worker-project-reopen-second",
				type: "project.apply",
				expectedRevision: 6,
				command: { type: "reopen", taskId: secondId },
			} as GuiCommand);
			expect(reopenedSecond.ok, reopenedSecond.message).toBe(true);

			// Seed an old task without versioned sign-off/evidence, then let the
			// worker reopen it so the legacy record crosses the wire.
			const legacyCreated = await client.execute({
				...command,
				commandId: "worker-project-legacy-create",
				type: "project.apply",
				expectedRevision: 7,
				command: { type: "create", title: "旧版迁移任务", acceptance: ["旧条件"] },
			} as GuiCommand);
			expect(legacyCreated.ok, legacyCreated.message).toBe(true);
			const legacyTaskId = (
				legacyCreated.data?.project as ProjectSnapshotWire | undefined
			)?.tasks.find(task => task.title === "旧版迁移任务")?.id;
			if (!legacyTaskId) throw new Error("旧版任务没有返回 ID");
			const legacyReview = await client.execute({
				...command,
				commandId: "worker-project-legacy-review",
				type: "project.apply",
				expectedRevision: 8,
				command: { type: "stage", taskId: legacyTaskId, stage: "review" },
			} as GuiCommand);
			expect(legacyReview.ok, legacyReview.message).toBe(true);
			const legacyAccepted = await client.execute({
				...command,
				commandId: "worker-project-legacy-accept",
				type: "project.apply",
				expectedRevision: 9,
				command: { type: "accept", taskId: legacyTaskId, evidence: { kind: "user", summary: "旧验收" } },
			} as GuiCommand);
			expect(legacyAccepted.ok, legacyAccepted.message).toBe(true);
			const store = await ProjectStore.open(home, cwd);
			const rawProject = JSON.parse(await fs.readFile(store.file, "utf8")) as {
				tasks: Record<string, unknown>[];
			};
			const rawLegacy = rawProject.tasks.find(task => task.id === legacyTaskId)!;
			delete rawLegacy.acceptances;
			rawLegacy.evidence = [];
			await fs.writeFile(store.file, JSON.stringify(rawProject));
			const legacyReopened = await client.execute({
				...command,
				commandId: "worker-project-legacy-reopen",
				type: "project.apply",
				expectedRevision: 10,
				command: { type: "reopen", taskId: legacyTaskId },
			} as GuiCommand);
			expect(legacyReopened.ok, legacyReopened.message).toBe(true);

			const reread = (await client.execute({
				...command,
				commandId: "worker-project-reread",
				type: "project.read",
			} as GuiCommand)).data as { project: ProjectSnapshotWire };
			const acceptedTask = reread.project.tasks.find(task => task.id === taskId)!;
			expect(acceptedTask.acceptances).toEqual([
				{ version: 1, at: expect.any(Number), criteria: [], evidence: "macOS 通过" },
			]);
			expect(acceptedTask.archivedAt).toEqual(expect.any(Number));
			const reopenedTask = reread.project.tasks.find(task => task.id === secondId)!;
			expect(reopenedTask.cancelled).toBeUndefined();
			expect(reopenedTask.cancellationHistory).toEqual([
				{ reason: "重复创建", at: expect.any(Number), reopenedAt: expect.any(Number) },
			]);
			const legacyTask = reread.project.tasks.find(task => task.id === legacyTaskId)!;
			expect(legacyTask.acceptances).toEqual([
				{
					version: 1,
					at: expect.any(Number),
					criteria: ["旧条件"],
					evidence: "旧版记录，原始条件未核实",
					legacy: true,
					atUnknown: true,
				},
			]);

			const modeChanged = await client.execute({
				...command,
				commandId: "worker-memory-mode",
				type: "memory.apply",
				expectedRevision: 0,
				command: { type: "setMode", mode: "manual" },
			});
			expect(modeChanged.ok, modeChanged.message).toBe(true);
			const memorySaved = await client.execute({
				...command,
				commandId: "worker-memory-save",
				type: "memory.apply",
				expectedRevision: 1,
				command: { type: "save", text: "本机项目验收经验" },
			});
			expect(memorySaved.ok, memorySaved.message).toBe(true);
			const memory = await client.execute({ ...command, commandId: "worker-memory-read", type: "memory.read" });
			expect(memory.data?.memory).toMatchObject({
				mode: "manual",
				entries: [{ text: "本机项目验收经验" }],
				pending: [],
			});

			const draftKey = {
				presetId: scope.runtime.presetId,
				sessionId: scope.runtime.sessionId,
				channelId: "main",
			};
			const saved = await client.execute({
				...command,
				commandId: "worker-ui-save",
				type: "ui.save",
				expectedRevision: 0,
				update: { drafts: [{ key: draftKey, text: "未发送草稿" }] },
			} as GuiCommand);
			expect(saved.ok, saved.message).toBe(true);
			const ui = await client.execute({
				...command,
				commandId: "worker-ui-read",
				type: "ui.read",
			} as GuiCommand);
			expect(ui.ok).toBe(true);
			const drafts = (ui.data as { ui: { drafts: { key: typeof draftKey; text: string }[] } }).ui.drafts;
			expect(drafts.find(entry => entry.key.channelId === "main")?.text).toBe("未发送草稿");

			const traces = await client.execute({
				...command,
				commandId: "worker-traces-list",
				type: "traces.list",
			} as GuiCommand);
			expect(traces.ok, traces.message).toBe(true);
			expect(Array.isArray((traces.data as { traces: unknown[] }).traces)).toBe(true);
		} finally {
			await client.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a cross-preset continuation only replaces the worker after opening the requested saved session",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-cross-preset-"));
		const options = {
			home: path.join(root, "home"),
			cwd: path.join(root, "workspace"),
			demo: true,
			readyTimeoutMs: HOST_TEST_TIMEOUT,
		};
		await fs.mkdir(options.cwd, { recursive: true });
		const source = GuiWorkerClient.spawn({ ...options, preset: "chat" });
		let supervisor: GuiWorkerSupervisor | undefined;
		try {
			const saved = (await source.waitReady()).runtime;
			await source.close();
			supervisor = new GuiWorkerSupervisor({ spawn: options });
			const active = await supervisor.waitReady();
			const select = (sessionId: string): GuiCommand => ({
				v: GUI_PROTOCOL_VERSION,
				type: "presets.select",
				commandId: sessionId,
				controllerId: "cross-preset",
				target: active.workspace,
				presetId: "chat",
				sessionId,
			});
			await expect(supervisor.execute(select("missing"))).rejects.toThrow();
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: active.runtime.presetId,
				sessionId: active.runtime.sessionId,
			});
			const result = await supervisor.execute(select(saved.sessionId));
			expect(result.ok).toBe(true);
			expect((await supervisor.snapshot()).runtime?.session).toMatchObject({
				presetId: saved.presetId,
				sessionId: saved.sessionId,
			});
		} finally {
			await supervisor?.close();
			await source.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT * 3,
);

test(
	"worker delivers running-task guidance ahead of an earlier queued follow-up",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const original = "STEER_TEST_START";
		const followUp = "STEER_TEST_FOLLOW_UP";
		const guidance = "/tmp/reference.md is the new reference";
		const latest = (request: (typeof f.requests)[number]) => {
			const content = request.messages.findLast(message => message.role === "user")?.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content.map(part => part.text ?? "").join("\n")
						: undefined;
			return text?.split("\n").at(-1);
		};
		f.respond(request =>
			[original, followUp].includes(latest(request) ?? "")
				? { timedStream: [{ delayMs: 0, delta: { role: "assistant", content: "正在处理" } }], finishDelayMs: 2_500 }
				: { text: "已收到" },
		);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const submit = (text: string, steeringRunId?: string) => {
				const command: Extract<GuiCommand, { type: "chat.submit" }> = {
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "steer-test",
					type: "chat.submit",
					target,
					text,
				};
				return client.execute(steeringRunId ? { ...command, delivery: "steer", steeringRunId } : command);
			};
			expect((await submit(original)).ok).toBe(true);
			for (let n = 0; n < 200 && !f.requests.length; n++) await Bun.sleep(20);
			expect(f.requests).toHaveLength(1);
			const { steeringRunId } = (await client.snapshot()).runtime!;
			expect(steeringRunId).toBeTruthy();
			expect((await submit(followUp)).ok).toBe(true);
			expect((await submit("WITHDRAW_GUIDANCE", steeringRunId)).ok).toBe(true);
			expect((await submit("PAUSE_GUIDANCE", steeringRunId)).ok).toBe(true);
			expect((await submit(guidance, steeringRunId)).ok).toBe(true);
			const queued = (await client.snapshot()).runtime?.queuedMessages;
			const pause = queued?.find(message => message.text === "PAUSE_GUIDANCE");
			if (!pause) throw new Error("引导消息未进入待发队列");
			const paused = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "steer-test",
				type: "chat.queue.pause",
				target,
				queueId: pause.id,
			});
			expect(paused.ok).toBe(true);
			expect((await client.snapshot()).runtime?.pausedMessages).toMatchObject([
				{ text: "PAUSE_GUIDANCE", queue: "steer" },
			]);
			const withdrawn = queued?.find(message => message.text === "WITHDRAW_GUIDANCE");
			expect(withdrawn).toBeDefined();
			expect(
				(
					await client.execute({
						v: GUI_PROTOCOL_VERSION,
						commandId: Bun.randomUUIDv7(),
						controllerId: "steer-test",
						type: "chat.queue.remove",
						target,
						queueId: withdrawn!.id,
					})
				).ok,
			).toBe(true);
			expect((await client.snapshot()).runtime?.queuedMessages).toMatchObject([
				{ text: guidance, delivery: "steer" },
				{ text: followUp },
			]);
			for (let n = 0; n < 350 && f.requests.length < 3; n++) await Bun.sleep(20);
			expect(f.requests.map(latest)).toEqual([original, guidance, followUp]);
			const nextRun = (await client.snapshot()).runtime?.steeringRunId;
			expect(nextRun).toBeTruthy();
			expect(nextRun).not.toBe(steeringRunId);
			expect(await submit("STALE_GUIDANCE", steeringRunId)).toMatchObject({ ok: false, code: "refused" });
			using database = new Database(
				path.join(sessionStateDirectory(f.home, target.sessionId), "collaboration.sqlite"),
				{ readonly: true },
			);
			const objectives = database
				.query<{ value: string }, []>("SELECT value FROM team_meta WHERE key LIKE 'budget:%'")
				.all();
			expect(objectives.map(({ value }) => JSON.parse(value).objective)).toEqual([original, followUp]);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"stopping a turn pauses queued follow-ups and undelivered steers so a later prompt runs first",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const original = "PAUSE_TEST_A";
		const followUp = "PAUSE_TEST_B";
		const steer = "PAUSE_TEST_STEER";
		const later = "PAUSE_TEST_C";
		const latest = (request: (typeof f.requests)[number]) => {
			const content = request.messages.findLast(message => message.role === "user")?.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content.map(part => part.text ?? "").join("\n")
						: undefined;
			return text?.split("\n").at(-1);
		};
		f.respond(request =>
			latest(request) === original
				? { timedStream: [{ delayMs: 0, delta: { role: "assistant", content: "正在处理" } }], finishDelayMs: 3_000 }
				: { text: "已收到" },
		);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const notices: string[] = [];
		const offNotices = client.onEvent(event => {
			if (event.type === "notice") notices.push(event.payload.message);
		});
		try {
			const { runtime: target, workspace: workspaceTarget } = await client.waitReady();
			// Stopping an idle session is a no-op and must not invent paused messages.
			const idleStop = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "chat.stop",
				target,
			});
			expect(idleStop.ok, idleStop.message).toBe(true);
			expect((await client.snapshot()).runtime?.pausedMessages ?? []).toEqual([]);
			const submit = (text: string, steeringRunId?: string) => {
				const command: Extract<GuiCommand, { type: "chat.submit" }> = {
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "pause-test",
					type: "chat.submit",
					target,
					text,
				};
				return client.execute(steeringRunId ? { ...command, delivery: "steer", steeringRunId } : command);
			};
			const pausedId = (text: string) =>
				client.snapshot().then(snapshot => snapshot.runtime?.pausedMessages?.find(item => item.text === text)?.id);
			const waitFor = async <T>(
				read: () => T | undefined | Promise<T | undefined>,
				message: string,
			): Promise<T> => {
				for (let n = 0; n < 500; n++) {
					const value = await read();
					if (value !== undefined) return value;
					await Bun.sleep(20);
				}
				throw new Error(message);
			};

			expect((await submit(original)).ok).toBe(true);
			await waitFor(() => (f.requests.length ? true : undefined), "首个模型请求未到达");
			const { steeringRunId } = (await client.snapshot()).runtime!;
			expect(steeringRunId).toBeTruthy();
			expect((await submit(followUp)).ok).toBe(true);
			expect((await submit(steer, steeringRunId)).ok).toBe(true);
			await waitFor(
				async () =>
					(await client.snapshot()).runtime?.queuedMessages?.length === 2 ? true : undefined,
				"排队消息未出现在待发送列表",
			);

			const stoppedResult = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "chat.stop",
				target,
			});
			expect(stoppedResult.ok, stoppedResult.message).toBe(true);
			const paused = await waitFor(async () => {
				const snapshot = await client.snapshot();
				return snapshot.runtime?.status === "idle" && snapshot.runtime.pausedMessages?.length === 2
					? snapshot.runtime.pausedMessages
					: undefined;
			}, "停止后没有进入已暂停状态");
			expect(paused.map(item => [item.text, item.queue])).toEqual([
				[steer, "steer"],
				[followUp, "followUp"],
			]);
			expect(notices.some(message => message.includes("停止未确认"))).toBe(false);
			const stopped = await client.snapshot();
			expect(stopped.runtime?.queuedMessages ?? []).toEqual([]);
			// Neither the undelivered steer nor the queued follow-up became a user turn.
			const userTexts = (stopped.transcript ?? [])
				.filter(entry => entry.role === "user")
				.map(entry => entry.text.trim());
			expect(userTexts).not.toContain(steer);
			expect(userTexts).not.toContain(followUp);

			// New prompt C runs first; paused B/S never auto-run after it.
			expect((await submit(later)).ok).toBe(true);
			await waitFor(
				async () => (f.requests.length >= 2 && latest(f.requests[1]!) === later ? true : undefined),
				"新指令没有先于已暂停消息执行",
			);
			await Bun.sleep(800);
			expect(f.requests.map(latest)).toEqual([original, later]);
			expect(JSON.stringify(f.requests)).not.toContain(steer);
			expect(JSON.stringify(f.requests)).not.toContain(followUp);

			// A refresh must keep the paused list and send nothing.
			const refreshed = await client.snapshot();
			expect(refreshed.runtime?.pausedMessages?.map(item => item.text)).toEqual([steer, followUp]);

			const followUpId = await pausedId(followUp);
			expect(followUpId).toBeTruthy();
			const resumed = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "chat.paused.resume",
				target,
				pauseId: followUpId!,
			});
			expect(resumed).toMatchObject({ ok: true, data: { status: "resumed" } });
			await waitFor(
				async () => (f.requests.length >= 3 && latest(f.requests[2]!) === followUp ? true : undefined),
				"继续后没有发送且只发送一次",
			);
			expect((await client.snapshot()).runtime?.pausedMessages?.map(item => item.text)).toEqual([steer]);
			expect(f.requests.filter(request => latest(request) === followUp)).toHaveLength(1);

			// Repeating the same resume is a no-op (missing), not a second send.
			const repeated = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "chat.paused.resume",
				target,
				pauseId: followUpId!,
			});
			expect(repeated).toMatchObject({ ok: true, data: { status: "missing" } });
			await Bun.sleep(500);
			expect(f.requests.filter(request => latest(request) === followUp)).toHaveLength(1);
			expect(f.requests).toHaveLength(3);

			// Even if the browser never receives the transfer reply, a fresh
			// snapshot must contain the unsent draft and no paused duplicate.
			const steerId = await pausedId(steer);
			const before = await client.snapshot();
			await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "chat.paused.draft",
				target,
				expectedRevision: before.ui?.revision ?? 0,
				pauseId: steerId!,
			});
			const after = await client.snapshot();
			expect(after.ui?.drafts.find(entry => entry.key.sessionId === target.sessionId)?.text).toBe(steer);
			expect(after.runtime?.pausedMessages ?? []).toEqual([]);
			await Bun.sleep(500);
			expect(f.requests).toHaveLength(3);

			// Once decided, the session is switchable again.
			const created = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "pause-test",
				type: "sessions.new",
				target: workspaceTarget,
			});
			expect(created.ok, created.message).toBe(true);
		} finally {
			offNotices();
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"a stop that races a session switch keeps its pauses recoverable in the owning session",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const original = "RACE_TEST_A";
		const followUp = "RACE_TEST_B";
		const latest = (request: (typeof f.requests)[number]) => {
			const content = request.messages.findLast(message => message.role === "user")?.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content.map(part => part.text ?? "").join("\n")
						: undefined;
			return text?.split("\n").at(-1);
		};
		f.respond(request =>
			latest(request) === original
				? { timedStream: [{ delayMs: 0, delta: { role: "assistant", content: "正在处理" } }], finishDelayMs: 3_000 }
				: { text: "已收到" },
		);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { workspace: workspaceTarget } = await client.waitReady();
			const initialSession = (await client.snapshot()).runtime!.session;
			const created = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "sessions.new",
				target: workspaceTarget,
			});
			expect(created.ok, created.message).toBe(true);
			const second = (created.data as { session?: SessionKey } | undefined)?.session;
			expect(second).toBeDefined();
			const back = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "sessions.activate",
				target: workspaceTarget,
				session: initialSession,
			});
			expect(back.ok, back.message).toBe(true);

			const runScope = (await client.snapshot()).runtime!.scope;
			const submit = (text: string) => {
				const command: Extract<GuiCommand, { type: "chat.submit" }> = {
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "race-test",
					type: "chat.submit",
					target: runScope,
					text,
				};
				return client.execute(command);
			};
			expect((await submit(original)).ok).toBe(true);
			for (let n = 0; n < 200 && !f.requests.length; n++) await Bun.sleep(20);
			expect((await submit(followUp)).ok).toBe(true);
			for (let n = 0; n < 200; n++) {
				if ((await client.snapshot()).runtime?.queuedMessages?.length) break;
				await Bun.sleep(20);
			}
			const old = (await client.snapshot()).runtime!;
			expect(old.queuedMessages?.map(item => item.text)).toEqual([followUp]);

			// Resume the second session while the old turn is still running; the
			// concurrent stop captures the old queue and the switch commits, which
			// leaves those pauses stranded in the session that owns them.
			const [switched, stopped] = await Promise.all([
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "race-test",
					type: "sessions.activate",
					target: workspaceTarget,
					session: second!,
				}),
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "race-test",
					type: "chat.stop",
					target: old.scope,
				}),
			]);
			expect(switched.ok, switched.message).toBe(true);
			expect(stopped.ok, stopped.message).toBe(true);
			const stranded = await client.snapshot();
			expect(stranded.runtime?.session).toEqual(second);
			expect(stranded.runtime?.pausedMessages ?? []).toEqual([]);

			// The recovery advertised by the stale-pause notice: switch back to the
			// owning session; activation must commit, bump generation and show them.
			const recovered = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "sessions.activate",
				target: workspaceTarget,
				session: initialSession,
			});
			expect(recovered.ok, recovered.message).toBe(true);
			const reopened = await client.snapshot();
			expect(reopened.runtime?.session).toEqual(initialSession);
			expect(reopened.runtime?.scope.generation).toBeGreaterThan(stranded.runtime!.scope.generation);
			expect(reopened.runtime?.pausedMessages?.map(item => item.text)).toEqual([followUp]);

			// Deleting an unrelated session is allowed even though the active session
			// owns pauses; deleting the owner is refused with the owner-specific copy.
			const deleteOther = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "sessions.organize",
				target: workspaceTarget,
				session: second!,
				action: { kind: "delete", confirmed: true },
			});
			expect(deleteOther.ok, deleteOther.message).toBe(true);
			const deleteOwner = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "sessions.organize",
				target: workspaceTarget,
				session: initialSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(deleteOwner.ok).toBe(false);
			expect(deleteOwner.message).toContain("该会话还有已暂停的消息");
			expect((await client.snapshot()).runtime?.pausedMessages?.map(item => item.text)).toEqual([followUp]);

			// Continue works from the recovered session and sends exactly once.
			const pausedId = (await client.snapshot()).runtime!.pausedMessages![0]!.id;
			const resumed = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "race-test",
				type: "chat.paused.resume",
				target: reopened.runtime!.scope,
				pauseId: pausedId,
			});
			expect(resumed).toMatchObject({ ok: true, data: { status: "resumed" } });
			for (let n = 0; n < 300 && f.requests.filter(request => latest(request) === followUp).length === 0; n++)
				await Bun.sleep(20);
			expect(f.requests.filter(request => latest(request) === followUp)).toHaveLength(1);
			expect((await client.snapshot()).runtime?.pausedMessages ?? []).toEqual([]);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 3,
);

test(
	"worker routes a chat request through main approval and returns only the chat receipt",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		await Bun.write(path.join(f.cwd, "AGENTS.md"), "SYNTHETIC_WORK_RULE");
		f.respond(request => {
			const messages = JSON.stringify(request.messages);
			const latest = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content ?? "");
			if (latest.includes("这是一条已完成的后台任务回执"))
				return { text: "写好了，文件已经保存。" };
			if (latest.includes("继续闲聊")) return { text: "好，我们接着聊。" };
			if (latest.includes("测试个性化历史")) return { text: "SYNTHETIC_CHAT_USER" };
			if (latest.includes("测试风格前文")) return { text: "SYNTHETIC_STYLED_HISTORY" };
			if (latest.includes("只留在聊天窗的私人开场"))
				return {
					call: {
						name: "dispatch_to_main",
						arguments: {
							task: messages.includes("SYNTHETIC_CHAT_USER")
								? "SYNTHETIC_CHAT_USER"
								: "新建 approved.txt，写入 approved",
						},
					},
				};
			if (messages.includes("来自聊天窗的后台任务")) {
				if (!request.messages.some(message => message.role === "tool"))
					return { call: { name: "write", arguments: { path: "approved.txt", content: "approved" } } };
				return { text: "聊天回执：文件已经保存。\n\n工作详情 WORK_REPORT_ONLY" };
			}
			return { text: "非任务回复" };
		});
		const client = GuiWorkerClient.spawn({
			home: f.home,
			cwd: f.cwd,
			permissions: "manual",
			readyTimeoutMs: HOST_TEST_TIMEOUT,
		});
		try {
			const { runtime } = await client.waitReady();
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "dual-window", target: runtime } as const;
			const original = await client.execute({ ...base, commandId: "original-profile", type: "personal.read" });
			expect(original.ok, original.message).toBe(true);
			const profile = original.data?.personal as PersonalMemoryView;
			expect(profile.destination?.allowed).toBe(false);
			for (const document of ["user", "soul"] as const) {
				const saved = await client.execute({
					...base,
					commandId: `save-${document}`,
					type: "personal.save",
					document,
					text: `SYNTHETIC_CHAT_${document.toUpperCase()}`,
					revision: profile[document].revision,
				});
				expect(saved.ok, saved.message).toBe(true);
			}
			const neutral = await client.execute({
				...base,
				commandId: "default-reply",
				type: "sidechat.submit",
				channelId: "control",
				prompt: "先测试一条没有个性化的聊天。",
			});
			expect(neutral.ok, neutral.message).toBe(true);
			expect(f.requests.at(-1)?.tools?.some(tool => tool.function.name === "dispatch_to_main") ?? false).toBe(false);
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).not.toMatch(/SYNTHETIC_CHAT|SYNTHETIC_WORK_RULE/);
			const style = await client.execute({
				...base,
				commandId: "choose-soul",
				type: "sidechat.soul.set",
				channelId: "personal",
				soul: "dry-humor",
			});
			expect(style).toMatchObject({ ok: true, data: { sidechatSoul: "dry-humor" } });
			const styled = await client.execute({
				...base,
				commandId: "styled-history",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试风格前文",
			});
			expect(styled.data?.sidechat).toMatchObject({ replyText: "SYNTHETIC_STYLED_HISTORY" });
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).toContain("chat_soul");
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).not.toContain("SYNTHETIC_CHAT");
			const permitted = await client.execute({
				...base,
				commandId: "allow-profile",
				type: "personal.access",
				destinationId: profile.destination!.id,
				allow: true,
			});
			expect(permitted.ok, permitted.message).toBe(true);
			const custom = await client.execute({
				...base,
				commandId: "preserve-custom-soul",
				type: "sidechat.submit",
				channelId: "control",
				prompt: "测试默认风格。",
			});
			expect(custom.ok, custom.message).toBe(true);
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).toContain("SYNTHETIC_CHAT_SOUL");
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).not.toContain("chat_soul");
			const propose = (commandId: string) =>
				client.execute({
					...base,
					commandId,
					type: "sidechat.submit",
					channelId: "personal",
					allowDispatch: true,
					prompt: "只留在聊天窗的私人开场。请让后台创建文件。",
				});
			const nextInteraction = async () => {
				for (let attempt = 0; attempt < 150; attempt++) {
					const pending = (await client.snapshot()).pending[0];
					if (pending) return pending;
					await Bun.sleep(25);
				}
				throw new Error("未等到派单确认或文件审批");
			};
			const cancelled = propose("cancelled");
			const review = await nextInteraction();
			expect(review).toMatchObject({ kind: "question", sideChannelId: "personal" });
			expect(review.detail).toContain("新建 approved.txt，写入 approved");
			expect(review.detail).toContain(f.cwd);
			expect(review.detail).toContain("手动授权");
			expect(review.detail).toContain(runtime.sessionId);
			client.answerInteraction(review.requestId, runtime, { kind: "question", status: "cancelled" });
			expect((await cancelled).data?.sidechat).not.toHaveProperty("work");
			expect((await client.snapshot()).pending).toEqual([]);
			expect(f.requests.some(request => JSON.stringify(request.messages).includes("来自聊天窗的后台任务"))).toBe(
				false,
			);
			const setPlan = (plan: boolean) =>
				client.execute({
					...base,
					commandId: Bun.randomUUIDv7(),
					type: "mode.setPlan",
					plan,
				});
			expect((await setPlan(true)).ok).toBe(true);
			const changed = propose("changed-policy");
			const planned = await nextInteraction();
			expect(planned.detail).toContain("计划模式");
			expect((await setPlan(false)).ok).toBe(true);
			client.answerInteraction(planned.requestId, runtime, {
				kind: "question",
				status: "answered",
				value: "sidechat-dispatch",
			});
			expect((await changed).ok).toBe(false);
			expect(f.requests.some(request => JSON.stringify(request.messages).includes("来自聊天窗的后台任务"))).toBe(
				false,
			);
			const beforeTeam = f.requests.length;
			const team = await client.execute({
				...base,
				commandId: "human-team",
				type: "chat.submit",
				text: "/team list",
			});
			expect(team.ok, team.message).toBe(true);
			expect(f.requests).toHaveLength(beforeTeam);
			const dispatch = propose("first");
			const confirmation = await Promise.race([
				nextInteraction(),
				dispatch.then(result => {
					throw new Error(`未确认派单便已返回 ${JSON.stringify(result)}`);
				}),
			]);
			client.answerInteraction(confirmation.requestId, runtime, {
				kind: "question",
				status: "answered",
				value: "sidechat-dispatch",
			});
			const first = await dispatch;
			expect(first.ok, first.message).toBe(true);
			const dispatchRequests = f.requests
				.slice(beforeTeam)
				.filter(request =>
					JSON.stringify(request.messages.findLast(message => message.role === "user")).includes(
						"只留在聊天窗的私人开场",
					),
				);
			expect(dispatchRequests).toHaveLength(2);
			const [styledDraft, neutralDraft] = dispatchRequests.map(request => JSON.stringify(request.messages));
			expect(styledDraft).toContain("chat_soul");
			expect(styledDraft).toContain("SYNTHETIC_CHAT_USER");
			expect(styledDraft).not.toContain("SYNTHETIC_CHAT_SOUL");
			expect(neutralDraft).not.toMatch(/chat_soul|SYNTHETIC_CHAT|SYNTHETIC_STYLED_HISTORY/);
			const work = (first.data as { sidechat: SideChatReplyWire }).sidechat.work;
			expect(work?.status).toBe("queued");
			const approval = await nextInteraction();
			expect(approval).toMatchObject({ kind: "approval", sideChannelId: "personal" });
			const file = Bun.file(path.join(f.cwd, "approved.txt"));
			expect(await file.exists()).toBe(false);
			const side = await client.execute({
				...base,
				commandId: "continue",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "继续闲聊",
			});
			expect(side.data).toMatchObject({ sidechat: { replyText: "好，我们接着聊。" } });
			client.answerInteraction(approval!.requestId, approval!.scope, { kind: "approval", decision: "once" });
			let result: SideChatWorkWire | undefined;
			for (let attempt = 0; attempt < 150 && result?.status !== "completed"; attempt++) {
				const state = await client.execute({
					...base,
					commandId: `poll-${attempt}`,
					type: "sidechat.work",
					channelId: "personal",
				});
				result = (state.data as { sidechatWork: SideChatWorkWire[] }).sidechatWork[0];
				if (result?.status !== "completed") await Bun.sleep(25);
			}
			expect(result).toMatchObject({ id: work!.id, status: "completed", replyText: "写好了，文件已经保存。" });
			const delivery = f.requests.find(request =>
				JSON.stringify(request.messages.findLast(message => message.role === "user")).includes(
					"这是一条已完成的后台任务回执",
				),
			);
			expect(JSON.stringify(delivery?.messages)).toContain("chat_soul");
			const diskText = await fs.readFile(path.join(f.cwd, "approved.txt"), "utf8");
			const lastTool = f.requests
				.flatMap(request => request.messages.filter(message => message.role === "tool"))
				.at(-1);
			expect(diskText, JSON.stringify(lastTool)).toBe("approved");
			const workRequests = f.requests.filter(request =>
				JSON.stringify(request.messages).includes("来自聊天窗的后台任务"),
			);
			expect(workRequests.length).toBeGreaterThan(0);
			expect(JSON.stringify(workRequests)).toContain("SYNTHETIC_WORK_RULE");
			const workSystems = workRequests.flatMap(request =>
				request.messages.filter(message => message.role === "system"),
			);
			expect(JSON.stringify(workSystems)).not.toContain("回答展示策略");
			expect(JSON.stringify(workSystems)).not.toContain("z9t-ui");
			expect(JSON.stringify(workRequests)).not.toContain("SYNTHETIC_CHAT");
			expect(JSON.stringify(workRequests)).not.toMatch(/chat_soul|SYNTHETIC_STYLED_HISTORY/);
			expect(JSON.stringify(workRequests)).not.toContain("只留在聊天窗的私人开场");
			const personal = f.requests.filter(request => !workRequests.includes(request));
			expect(JSON.stringify(personal)).toContain("SYNTHETIC_CHAT_USER");
			expect(JSON.stringify(personal)).toContain("SYNTHETIC_CHAT_SOUL");
			expect(JSON.stringify(personal)).not.toContain("SYNTHETIC_WORK_RULE");
			expect(JSON.stringify(personal)).not.toContain("WORK_REPORT_ONLY");
			const echo = await client.execute({
				...base,
				commandId: "profile-echo",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试个性化历史。",
			});
			expect(echo.data?.sidechat).toMatchObject({ replyText: "SYNTHETIC_CHAT_USER" });
			const revoked = await client.execute({
				...base,
				commandId: "revoke-profile",
				type: "personal.access",
				destinationId: profile.destination!.id,
				allow: false,
			});
			expect(revoked.ok, revoked.message).toBe(true);
			const after = await client.execute({
				...base,
				commandId: "reply-after-revoke",
				type: "sidechat.submit",
				channelId: "personal",
				prompt: "测试撤回后的聊天。",
			});
			expect(after.ok, after.message).toBe(true);
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).not.toContain("SYNTHETIC_CHAT");
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).toContain("chat_soul");

			// After the background dispatch ends, the main session gets its card policy back.
			const restoreMark = f.requests.length;
			const restoredMain = await client.execute({
				...base,
				commandId: "restore-main-policy",
				type: "chat.submit",
				text: "恢复主回答，请讲解 ## 回答展示策略（auto）、智能回答卡片和 ```z9t-ui。",
			});
			expect(restoredMain.ok, restoredMain.message).toBe(true);
			let restoredRequest: (typeof f.requests)[number] | undefined;
			for (let attempt = 0; attempt < 250 && !restoredRequest; attempt++) {
				restoredRequest = f.requests
					.slice(restoreMark)
					.find(request =>
						JSON.stringify(request.messages.findLast(message => message.role === "user")?.content).includes(
							"恢复主回答",
						),
					);
				if (!restoredRequest) await Bun.sleep(20);
			}
			if (!restoredRequest) throw new Error("No model request for the restored main turn");
			expectAutoPolicy(systemPromptText(restoredRequest));
			for (let attempt = 0; attempt < 250; attempt++) {
				if ((await client.snapshot()).runtime?.status === "idle") break;
				await Bun.sleep(20);
			}
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"trace toggle reports the worker's committed state and stops adding records",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const events: GuiEvent[] = [];
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const off = client.onEvent(event => events.push(event));
		try {
			const scope = await client.waitReady();
			const base = {
				v: GUI_PROTOCOL_VERSION,
				controllerId: "trace-test",
				target: scope.workspace,
			} as const;
			const run = { ...base, target: scope.runtime };
			const toggle = (enabled: boolean) =>
				client.execute({ ...run, commandId: Bun.randomUUIDv7(), type: "traces.setEnabled", enabled });
			const submit = (text: string) =>
				client.execute({ ...run, commandId: Bun.randomUUIDv7(), type: "chat.submit", text });
			const waitRequests = async (count: number) => {
				for (let n = 0; n < 500 && f.requests.length < count; n++) await Bun.sleep(10);
			};
			const waitIdle = async () => {
				for (let n = 0; n < 500; n++) {
					if ((await client.snapshot()).runtime?.status === "idle") return;
					await Bun.sleep(10);
				}
			};

			expect((await client.snapshot()).workspace.tracesEnabled).toBe(false);
			const enabled = await toggle(true);
			expect(enabled.ok, enabled.message).toBe(true);
			expect(enabled.data?.traces).toMatchObject({ enabled: true });
			expect((await client.snapshot()).workspace.tracesEnabled).toBe(true);
			// Every window learns the committed state from a live resources event,
			// not only from a fresh snapshot.
			for (let n = 0; n < 100; n++) {
				if (
					events.some(
						event =>
							event.type === "resources" &&
							(event.payload as { tracesEnabled?: boolean }).tracesEnabled === true,
					)
				)
					break;
				await Bun.sleep(10);
			}
			expect(
				events.some(
					event =>
						event.type === "resources" &&
						(event.payload as { tracesEnabled?: boolean }).tracesEnabled === true,
				),
			).toBe(true);

			expect((await submit("TRACE_MARKER_ENABLED")).ok).toBe(true);
			await waitRequests(1);
			await waitIdle();
			let traces: { id: string }[] = [];
			for (let n = 0; n < 100; n++) {
				const list = await client.execute({ ...base, commandId: Bun.randomUUIDv7(), type: "traces.list" });
				traces = (list.data as { traces?: { id: string }[] } | undefined)?.traces ?? [];
				if (traces.length) break;
				await Bun.sleep(20);
			}
			expect(traces.length).toBeGreaterThan(0);
			const detail = await client.execute({
				...base,
				commandId: Bun.randomUUIDv7(),
				type: "traces.read",
				traceId: traces[0]!.id,
			});
			expect(detail.ok, detail.message).toBe(true);
			expect(JSON.stringify(detail.data?.trace)).toContain("TRACE_MARKER_ENABLED");
			const recorded = traces.length;

			const disabled = await toggle(false);
			expect(disabled.ok, disabled.message).toBe(true);
			expect(disabled.data?.traces).toMatchObject({ enabled: false });
			expect((await client.snapshot()).workspace.tracesEnabled).toBe(false);
			expect((await submit("TRACE_MARKER_DISABLED")).ok).toBe(true);
			await waitRequests(2);
			await waitIdle();
			const after = await client.execute({ ...base, commandId: Bun.randomUUIDv7(), type: "traces.list" });
			const afterTraces = (after.data as { traces?: unknown[] } | undefined)?.traces ?? [];
			// The request still reached the model, but the recorder did not add a
			// record for it after the confirmed stop.
			expect(afterTraces).toHaveLength(recorded);
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).toContain("TRACE_MARKER_DISABLED");
		} finally {
			off();
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"permanent delete removes drafts, side chats and session state, and a restart cannot restore them",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		let client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const projectId = scope.workspace.projectId;
			const presetId = scope.runtime.presetId;
			const source = { presetId, sessionId: scope.runtime.sessionId };
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "delete-test", target: scope.workspace } as const;
			const command = async (body: Record<string, unknown>) =>
				client.execute({ ...base, commandId: Bun.randomUUIDv7(), ...body } as GuiCommand);
			const draftsOf = async (): Promise<{ key: SessionKey & { channelId: string }; text: string }[]> => {
				const result = await command({ type: "ui.read" });
				expect(result.ok, result.message).toBe(true);
				return (result.data as { ui: { drafts: { key: SessionKey & { channelId: string }; text: string }[] } }).ui
					.drafts;
			};
			const saveDrafts = async (session: SessionKey, marker: string) => {
				const read = (await command({ type: "ui.read" })).data as { ui: { revision: number } };
				const saved = await command({
					type: "ui.save",
					expectedRevision: read.ui.revision,
					update: {
						drafts: [
							{ key: { ...session, channelId: "main" }, text: `${marker}_MAIN` },
							{ key: { ...session, channelId: "chat" }, text: `${marker}_CHAT` },
						],
					},
				});
				expect(saved.ok, saved.message).toBe(true);
			};
			const projectDir = (await ProjectStore.open(f.home, f.cwd)).dir;
			const sidechatFile = path.join(projectDir, "sidechats.json");
			const writeSidechats = async (records: unknown[]) =>
				Bun.write(sidechatFile, JSON.stringify({ schemaVersion: 1, records }));
			const groupA = chatGroupKey(scope.runtime, "main");

			await saveDrafts(source, "DRAFT_A");
			const sourceSessionDir = workspaceSessionRoot(f.home, f.cwd, presetId).sessionDir;
			const sourceFile = (await fs.readdir(sourceSessionDir)).find(name =>
				name.endsWith(`${source.sessionId}.jsonl`),
			)!;
			const sourceArtifacts = `${path.join(sourceSessionDir, sourceFile).slice(0, -6)}`;
			await fs.mkdir(sourceArtifacts, { recursive: true });
			await Bun.write(path.join(sourceArtifacts, "image.bin"), "ATTACHMENT_A");
			await fs.mkdir(sessionStateDirectory(f.home, source.sessionId), { recursive: true });
			await Bun.write(path.join(sessionStateDirectory(f.home, source.sessionId), "DELETE_ME_A"), "STATE_A_SECRET");
			await fs.mkdir(path.join(projectDir, "chat-souls"), { recursive: true });
			await Bun.write(path.join(projectDir, "chat-souls", `${groupA}.json`), JSON.stringify("radio"));
			await fs.mkdir(path.join(projectDir, "chat-work", groupA), { recursive: true });
			await Bun.write(path.join(projectDir, "chat-work", groupA, "marker.json"), "{}");

			// A second session survives the delete and keeps its own copies.
			const created = await command({ type: "sessions.new" });
			expect(created.ok, created.message).toBe(true);
			const runtimeB = (await client.snapshot()).runtime!;
			const targetB = { presetId: runtimeB.scope.presetId, sessionId: runtimeB.scope.sessionId };
			await saveDrafts(targetB, "DRAFT_B");
			const record = (channelId: string, sessionId: string, text: string) => ({
				channelId,
				scope: {
					kind: "runtime",
					projectId,
					presetId,
					sessionId,
					generation: 1,
				},
				prompt: text,
				replyText: `${text}_REPLY`,
				at: 1,
			});
			await writeSidechats([
				record("main", source.sessionId, "SIDECHAT_A"),
				record("main", targetB.sessionId, "SIDECHAT_B"),
			]);
			const groupB = chatGroupKey(runtimeB.scope, "main");
			await Bun.write(path.join(projectDir, "chat-souls", `${groupB}.json`), JSON.stringify("direct"));

			// A task link blocks deletion so evidence and task history stay intact.
			const projectRead = await command({ type: "project.read" });
			const project = (projectRead.data as { project: { revision: number } }).project;
			const createdTask = await command({
				type: "project.apply",
				expectedRevision: project.revision,
				command: { type: "create", title: "保留任务" },
			});
			const task = (createdTask.data as { project: { revision: number; tasks: { id: string }[] } }).project;
			const linked = await command({
				type: "project.apply",
				expectedRevision: task.revision,
				command: { type: "linkSession", taskId: task.tasks[0]!.id, session: source },
			});
			expect(linked.ok, linked.message).toBe(true);
			const blocked = await command({
				type: "sessions.organize",
				session: source,
				action: { kind: "delete", confirmed: true },
			});
			expect(blocked.ok).toBe(false);
			expect(blocked.message).toContain("关联项目任务");
			expect((await draftsOf()).some(entry => entry.key.sessionId === source.sessionId)).toBe(true);
			expect(await Bun.file(sidechatFile).text()).toContain("SIDECHAT_A");
			expect(await Bun.file(path.join(sessionStateDirectory(f.home, source.sessionId), "DELETE_ME_A")).exists()).toBe(
				true,
			);

			const afterLink = (await command({ type: "project.read" })).data as {
				project: { revision: number };
			};
			const unlinked = await command({
				type: "project.apply",
				expectedRevision: afterLink.project.revision,
				command: { type: "unlinkSession", taskId: task.tasks[0]!.id, session: source },
			});
			expect(unlinked.ok, unlinked.message).toBe(true);
			const deleted = await command({
				type: "sessions.organize",
				session: source,
				action: { kind: "delete", confirmed: true },
			});
			expect(deleted.ok, deleted.message).toBe(true);

			// Every local copy the UI could surface later is gone.
			const remainingDrafts = await draftsOf();
			expect(remainingDrafts.some(entry => entry.key.sessionId === source.sessionId)).toBe(false);
			expect(remainingDrafts.some(entry => entry.key.sessionId === targetB.sessionId)).toBe(true);
			const sidechats = await Bun.file(sidechatFile).text();
			expect(sidechats).not.toContain("SIDECHAT_A");
			expect(sidechats).toContain("SIDECHAT_B");
			expect(await Bun.file(path.join(sessionStateDirectory(f.home, source.sessionId), "DELETE_ME_A")).exists()).toBe(
				false,
			);
			expect(await Bun.file(path.join(projectDir, "chat-souls", `${groupA}.json`)).exists()).toBe(false);
			expect(await Bun.file(path.join(projectDir, "chat-souls", `${groupB}.json`)).exists()).toBe(true);
			expect(await Bun.file(path.join(projectDir, "chat-work", groupA, "marker.json")).exists()).toBe(false);
			expect(await Bun.file(path.join(sourceArtifacts, "image.bin")).exists()).toBe(false);
			const sessionDir = workspaceSessionRoot(f.home, f.cwd, presetId).sessionDir;
			const sessionFiles = (await fs.readdir(sessionDir)).filter(name => name.startsWith(source.sessionId));
			expect(sessionFiles).toEqual([]);
			const snapshot = await client.snapshot();
			expect(snapshot.workspace.sessions.some(item => item.key.sessionId === source.sessionId)).toBe(false);
			expect(snapshot.workspace.sessions.some(item => item.key.sessionId === targetB.sessionId)).toBe(true);

			// A worker restart re-reads the same files; deleted content stays gone.
			await client.close();
			client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			await client.waitReady();
			expect((await draftsOf()).some(entry => entry.key.sessionId === source.sessionId)).toBe(false);
			expect(await Bun.file(sidechatFile).text()).not.toContain("SIDECHAT_A");
			expect((await client.snapshot()).workspace.sessions.some(item => item.key.sessionId === source.sessionId)).toBe(
				false,
			);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 3,
);

async function holdWindowsFileHandle(target: string): Promise<() => Promise<void>> {
	const escaped = target.replaceAll("'", "''");
	const script = [
		`$stream = [System.IO.File]::Open('${escaped}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)`,
		"[Console]::Out.WriteLine('OPENED')",
		"[Console]::Out.Flush()",
		"[void][Console]::In.ReadLine()",
		"$stream.Dispose()",
	].join("; ");
	const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let output = "";
	const deadline = Date.now() + 15_000;
	try {
		while (!output.includes("OPENED")) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("等待 Windows 文件句柄就绪超时");
			const chunk = await Promise.race([reader.read(), Bun.sleep(remaining).then(() => null)]);
			if (!chunk) throw new Error("等待 Windows 文件句柄就绪超时");
			if (chunk.done) {
				const failure = await new Response(child.stderr).text();
				throw new Error(`Windows 文件句柄进程提前退出：${failure.trim()}`);
			}
			output += decoder.decode(chunk.value, { stream: true });
		}
	} catch (error) {
		child.kill();
		await child.exited.catch(() => undefined);
		throw error;
	}
	reader.releaseLock();
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		child.stdin.write("release\n");
		const ending = child.stdin.end();
		if (typeof ending !== "number") await ending.catch(() => undefined);
		const stopped = await Promise.race([child.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
		if (!stopped) {
			child.kill();
			await child.exited.catch(() => undefined);
		}
	};
}

test(
	"a failed artifact removal still purges drafts, side chats and state and reports the residue",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		let artifacts: string | undefined;
		let releaseArtifactsHandle: (() => Promise<void>) | undefined;
		try {
			const scope = await client.waitReady();
			const projectId = scope.workspace.projectId;
			const presetId = scope.runtime.presetId;
			const source = { presetId, sessionId: scope.runtime.sessionId };
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "delete-artifacts", target: scope.workspace } as const;
			const command = async (body: Record<string, unknown>) =>
				client.execute({ ...base, commandId: Bun.randomUUIDv7(), ...body } as GuiCommand);
			const read = (await command({ type: "ui.read" })).data as { ui: { revision: number } };
			const saved = await command({
				type: "ui.save",
				expectedRevision: read.ui.revision,
				update: { drafts: [{ key: { ...source, channelId: "main" }, text: "DRAFT_ARTIFACT_FAIL" }] },
			});
			expect(saved.ok, saved.message).toBe(true);
			await fs.mkdir(sessionStateDirectory(f.home, source.sessionId), { recursive: true });
			const stateMarker = path.join(sessionStateDirectory(f.home, source.sessionId), "STATE_SECRET");
			await Bun.write(stateMarker, "STATE_SECRET");
			const projectDir = (await ProjectStore.open(f.home, f.cwd)).dir;
			const sidechatFile = path.join(projectDir, "sidechats.json");
			await Bun.write(
				sidechatFile,
				JSON.stringify({
					schemaVersion: 1,
					records: [
						{
							channelId: "main",
							scope: { kind: "runtime", projectId, presetId, sessionId: source.sessionId, generation: 1 },
							prompt: "SIDECHAT_ARTIFACT_FAIL",
							replyText: "reply",
							at: 1,
						},
					],
				}),
			);

			const created = await command({ type: "sessions.new" });
			expect(created.ok, created.message).toBe(true);
			const sourceSessionDir = workspaceSessionRoot(f.home, f.cwd, presetId).sessionDir;
			const sourceFile = (await fs.readdir(sourceSessionDir)).find(name =>
				name.endsWith(`${source.sessionId}.jsonl`),
			)!;
			artifacts = `${path.join(sourceSessionDir, sourceFile).slice(0, -6)}`;
			const staleBackup = path.join(sourceSessionDir, `${sourceFile}.123456.bak`);
			await Bun.write(staleBackup, "STALE_SESSION_BACKUP");
			await fs.mkdir(artifacts, { recursive: true });
			const artifactImage = path.join(artifacts, "image.bin");
			await Bun.write(artifactImage, "ATTACHMENT_SECRET");
			if (process.platform === "win32") {
				releaseArtifactsHandle = await holdWindowsFileHandle(artifactImage);
			} else {
				await fs.chmod(artifacts, 0o500);
			}

			const deleted = await command({
				type: "sessions.organize",
				session: source,
				action: { kind: "delete", confirmed: true },
			});
			// The .jsonl is already unlinked but the artifacts directory remains:
			// the command must report partial cleanup, not stop after the throw.
			expect(deleted.ok).toBe(false);
			expect(deleted.message).toContain("会话删除未完成");
			expect(deleted.message).toContain(artifacts);
			expect(await Bun.file(artifactImage).exists()).toBe(true);

			const ui = await command({ type: "ui.read" });
			const drafts = (ui.data as { ui: { drafts: { key: SessionKey }[] } }).ui.drafts;
			expect(drafts.some(entry => entry.key.sessionId === source.sessionId)).toBe(false);
			expect(await Bun.file(sidechatFile).text()).not.toContain("SIDECHAT_ARTIFACT_FAIL");
			expect(await Bun.file(stateMarker).exists()).toBe(false);
			// The storage helper threw before its best-effort .bak cleanup; the
			// worker cleanup must still remove the stale backup copy.
			expect(await Bun.file(staleBackup).exists()).toBe(false);
		} finally {
			await releaseArtifactsHandle?.();
			if (artifacts) {
				if (process.platform !== "win32") await fs.chmod(artifacts, 0o700).catch(() => {});
				await fs.rm(artifacts, { recursive: true, force: true }).catch(() => {});
			}
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"an unlink failure keeps the session file and every companion copy",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		let sessionDir: string | undefined;
		let releaseSessionHandle: (() => Promise<void>) | undefined;
		try {
			const scope = await client.waitReady();
			const projectId = scope.workspace.projectId;
			const presetId = scope.runtime.presetId;
			const source = { presetId, sessionId: scope.runtime.sessionId };
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "delete-unlink", target: scope.workspace } as const;
			const command = async (body: Record<string, unknown>) =>
				client.execute({ ...base, commandId: Bun.randomUUIDv7(), ...body } as GuiCommand);
			const read = (await command({ type: "ui.read" })).data as { ui: { revision: number } };
			await command({
				type: "ui.save",
				expectedRevision: read.ui.revision,
				update: { drafts: [{ key: { ...source, channelId: "main" }, text: "DRAFT_UNLINK_FAIL" }] },
			});
			const stateMarker = path.join(sessionStateDirectory(f.home, source.sessionId), "STATE_UNLINK_SECRET");
			await Bun.write(stateMarker, "STATE_UNLINK_SECRET");
			const projectDir = (await ProjectStore.open(f.home, f.cwd)).dir;
			const sidechatFile = path.join(projectDir, "sidechats.json");
			await Bun.write(
				sidechatFile,
				JSON.stringify({
					schemaVersion: 1,
					records: [
						{
							channelId: "main",
							scope: { kind: "runtime", projectId, presetId, sessionId: source.sessionId, generation: 1 },
							prompt: "SIDECHAT_UNLINK_FAIL",
							replyText: "reply",
							at: 1,
						},
					],
				}),
			);
			expect((await command({ type: "sessions.new" })).ok).toBe(true);
			sessionDir = workspaceSessionRoot(f.home, f.cwd, presetId).sessionDir;
			const sourceFile = (await fs.readdir(sessionDir)).find(name =>
				name.endsWith(`${source.sessionId}.jsonl`),
			)!;
			const sourcePath = path.join(sessionDir, sourceFile);
			const staleBackup = path.join(sessionDir, `${sourceFile}.123456.bak`);
			await Bun.write(staleBackup, "STALE_BACKUP");
			if (process.platform === "win32") {
				releaseSessionHandle = await holdWindowsFileHandle(sourcePath);
			} else {
				await fs.chmod(sessionDir, 0o500);
			}

			const deleted = await command({
				type: "sessions.organize",
				session: source,
				action: { kind: "delete", confirmed: true },
			});
			expect(deleted.ok).toBe(false);
			expect(await Bun.file(sourcePath).exists()).toBe(true);
			expect(await Bun.file(staleBackup).exists()).toBe(true);
			const ui = await command({ type: "ui.read" });
			const drafts = (ui.data as { ui: { drafts: { key: SessionKey }[] } }).ui.drafts;
			expect(drafts.some(entry => entry.key.sessionId === source.sessionId)).toBe(true);
			expect(await Bun.file(sidechatFile).text()).toContain("SIDECHAT_UNLINK_FAIL");
			expect(await Bun.file(stateMarker).exists()).toBe(true);
		} finally {
			await releaseSessionHandle?.();
			if (sessionDir && process.platform !== "win32") await fs.chmod(sessionDir, 0o700).catch(() => {});
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"a paused-message refusal leaves the session file and all companion copies intact",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const first = "PAUSE_DELETE_START";
		const follow = "PAUSE_DELETE_FOLLOW";
		const latest = (request: (typeof f.requests)[number]) => {
			const content = request.messages.findLast(message => message.role === "user")?.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content.map(part => part.text ?? "").join("\n")
						: undefined;
			return text?.split("\n").at(-1);
		};
		f.respond(request =>
			latest(request) === first
				? { timedStream: [{ delayMs: 0, delta: { role: "assistant", content: "正在处理" } }], finishDelayMs: 2_000 }
				: { text: "已收到" },
		);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const projectId = scope.workspace.projectId;
			const presetId = scope.runtime.presetId;
			const source = { presetId, sessionId: scope.runtime.sessionId };
			const base = {
				v: GUI_PROTOCOL_VERSION,
				controllerId: "delete-paused",
				target: scope.workspace,
			} as const;
			const runtime = { ...base, target: scope.runtime };
			const submit = (text: string) =>
				client.execute({ ...runtime, commandId: Bun.randomUUIDv7(), type: "chat.submit", text });
			expect((await submit(first)).ok).toBe(true);
			for (let n = 0; n < 300 && !f.requests.length; n++) await Bun.sleep(10);
			expect((await submit(follow)).ok).toBe(true);
			for (let n = 0; n < 300; n++) {
				const queued = (await client.snapshot()).runtime?.queuedMessages ?? [];
				if (queued.some(message => message.text === follow)) break;
				await Bun.sleep(10);
			}
			// Companion copies exist before the stop/delete race. Neither a refusal
			// nor a pause captured mid-delete may purge them.
			const read = (await client.execute({ ...base, commandId: Bun.randomUUIDv7(), type: "ui.read" } as GuiCommand))
				.data as { ui: { revision: number } };
			await client.execute({
				...base,
				commandId: Bun.randomUUIDv7(),
				type: "ui.save",
				expectedRevision: read.ui.revision,
				update: { drafts: [{ key: { ...source, channelId: "main" }, text: "DRAFT_PAUSED_DELETE" }] },
			} as GuiCommand);
			const stateMarker = sessionStateDirectory(f.home, source.sessionId);
			await Bun.write(path.join(stateMarker, "PAUSED_STATE_SECRET"), "state");
			const projectDir = (await ProjectStore.open(f.home, f.cwd)).dir;
			const sidechatFile = path.join(projectDir, "sidechats.json");
			await Bun.write(
				sidechatFile,
				JSON.stringify({
					schemaVersion: 1,
					records: [
						{
							channelId: "main",
							scope: { kind: "runtime", projectId, presetId, sessionId: source.sessionId, generation: 1 },
							prompt: "SIDECHAT_PAUSED_DELETE",
							replyText: "reply",
							at: 1,
						},
					],
				}),
			);

			const [stopped, racedDelete] = await Promise.all([
				client.execute({ ...runtime, commandId: Bun.randomUUIDv7(), type: "chat.stop" }),
				client.execute({
					...base,
					commandId: Bun.randomUUIDv7(),
					type: "sessions.organize",
					session: source,
					action: { kind: "delete", confirmed: true },
				} as GuiCommand),
			]);
			expect(stopped.ok, stopped.message).toBe(true);
			expect(racedDelete.ok).toBe(false);
			for (let n = 0; n < 300; n++) {
				const snapshot = await client.snapshot();
				if (snapshot.runtime?.status === "idle" && snapshot.runtime.pausedMessages?.length) break;
				await Bun.sleep(10);
			}
			expect((await client.snapshot()).runtime?.pausedMessages?.map(message => message.text)).toContain(follow);

			const deleted = await client.execute({
				...base,
				commandId: Bun.randomUUIDv7(),
				type: "sessions.organize",
				session: source,
				action: { kind: "delete", confirmed: true },
			} as GuiCommand);
			expect(deleted.ok).toBe(false);
			expect(deleted.message).toContain("已暂停");
			const ui = await client.execute({ ...base, commandId: Bun.randomUUIDv7(), type: "ui.read" } as GuiCommand);
			const drafts = (ui.data as { ui: { drafts: { key: SessionKey }[] } }).ui.drafts;
			expect(drafts.some(entry => entry.key.sessionId === source.sessionId)).toBe(true);
			expect(await Bun.file(sidechatFile).text()).toContain("SIDECHAT_PAUSED_DELETE");
			expect(await Bun.file(path.join(stateMarker, "PAUSED_STATE_SECRET")).exists()).toBe(true);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"GUI changes list, preview and restore operate on the active session journal",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const sessionJournal = new ChangeJournal(
				sessionStateDirectory(f.home, scope.runtime.sessionId),
				f.cwd,
			);
			try {
				await sessionJournal.load();
				const target = path.join(f.cwd, "worker-change.txt");
				await sessionJournal.capture("turn-worker", target, () => Bun.write(target, "agent text"));
				const command = (value: Record<string, unknown>) =>
					({
						v: GUI_PROTOCOL_VERSION,
						commandId: Bun.randomUUIDv7(),
						controllerId: "workbench",
						target: scope.workspace,
						...value,
					}) as unknown as GuiCommand;

				const listed = await client.execute(command({ type: "changes.list" }));
				expect(listed.ok, listed.message).toBe(true);
				const view = listed.data?.changes as { revision: string; turns: { turn: string; files: { relativePath?: string }[] }[] };
				expect(view.turns).toHaveLength(1);
				expect(view.turns[0]?.files[0]?.relativePath).toBe("worker-change.txt");

				const previewResult = await client.execute(
					command({ type: "changes.preview", turn: "turn-worker" }),
				);
				expect(previewResult.ok, previewResult.message).toBe(true);
				const preview = previewResult.data?.preview as { revision: string; files: { diff?: string }[] };
				expect(preview.files[0]?.diff).toContain("+agent text");

				// A stale revision is refused without touching the file.
				const stale = await client.execute(
					command({
						type: "changes.restore",
						turn: "turn-worker",
						revision: "stale",
						confirmed: true,
					}),
				);
				expect(stale).toMatchObject({ ok: false, code: "conflict" });
				expect(await Bun.file(target).text()).toBe("agent text");

				const restored = await client.execute(
					command({
						type: "changes.restore",
						turn: "turn-worker",
						revision: preview.revision,
						confirmed: true,
					}),
				);
				expect(restored.ok, restored.message).toBe(true);
				expect(restored.data?.restore).toMatchObject({ complete: true, restored: 1 });
				expect(await Bun.file(target).exists()).toBe(false);
				const empty = await client.execute(command({ type: "changes.list" }));
				expect((empty.data?.changes as { turns: unknown[] }).turns).toEqual([]);
			} finally {
				await sessionJournal.close();
			}
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("state directory removal refuses a foreign manifest and leaves its files intact", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-state-foreign-"));
	try {
		const home = path.join(root, "home");
		const key = { presetId: "legacy", sessionId: "session-x" };
		const directory = sessionStateDirectory(home, key.sessionId);
		const marker = path.join(directory, "FOREIGN_STATE_SECRET");
		await Bun.write(marker, "FOREIGN_STATE_SECRET");
		await Bun.write(
			path.join(directory, "manifest.json"),
			JSON.stringify({ sessionId: "another-session", cwd: root }),
		);
		await expect(removeSessionStateDirectory(home, key)).rejects.toThrow("其他会话");
		expect(await Bun.file(marker).exists()).toBe(true);
		await Bun.write(
			path.join(directory, "manifest.json"),
			JSON.stringify({ sessionId: key.sessionId, preset: { id: key.presetId }, cwd: root }),
		);
		await removeSessionStateDirectory(home, key);
		expect(await Bun.file(marker).exists()).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

function resourceGrantFixture() {
	const calls: string[] = [];
	let closed = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method === "DELETE") {
				closed++;
				return new Response(null, { status: 200 });
			}
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const body = (await request.json()) as { id?: string; method: string; params?: { name?: string } };
			if (body.id === undefined) return new Response(null, { status: 202 });
			let result: unknown = {};
			if (body.method === "initialize")
				result = {
					protocolVersion: "2025-11-25",
					serverInfo: { name: "worker-grant-fixture", version: "1" },
					capabilities: { tools: {} },
				};
			if (body.method === "tools/list")
				result = {
					tools: ["read_record", "update_record"].map(name => ({
						name,
						inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
					})),
				};
			if (body.method === "tools/call") {
				calls.push(body.params?.name ?? "");
				result = { content: [{ type: "text", text: "WORKER_MCP_RESULT" }] };
			}
			return Response.json(
				{ jsonrpc: "2.0", id: body.id, result },
				{ headers: { "Mcp-Session-Id": "worker-grant-session" } },
			);
		},
	});
	return {
		url: `http://127.0.0.1:${server.port}/mcp`,
		calls,
		get closed() {
			return closed;
		},
		stop() {
			server.stop(true);
		},
	};
}

async function setFixtureKey(): Promise<() => void> {
	const previous = process.env.PRODUCT_TEST_KEY;
	process.env.PRODUCT_TEST_KEY = "local-fixture-key";
	return () => {
		if (previous === undefined) delete process.env.PRODUCT_TEST_KEY;
		else process.env.PRODUCT_TEST_KEY = previous;
	};
}

test(
	"temporary MCP grants publish resource rows and revoke them without a snapshot or reconnect",
	async () => {
		const f = await fixture();
		const server = resourceGrantFixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		let client: GuiWorkerClient | undefined;
		let off: (() => void) | undefined;
		try {
			f.config.permissions.allowNetwork = true;
			f.config.mcpServers = { fixture: { url: server.url } };
			await fs.mkdir(f.home, { recursive: true });
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			f.callTool("request_mcp", {
				server: "fixture",
				tool: "read_record",
				arguments: { query: "first" },
				reason: "worker fixture grant",
			});
			client = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				preset: "bare",
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			const events: GuiEvent[] = [];
			off = client.onEvent(event => {
				events.push(event);
				if (event.type !== "interaction") return;
				const pending = event.payload;
				if (pending.kind === "approval")
					client!.answerInteraction(pending.requestId, pending.scope, { kind: "approval", decision: "once" });
				else if (pending.kind === "resource-access")
					client!.answerInteraction(pending.requestId, pending.scope, {
						kind: "resource-access",
						decision: "run",
					});
				else if (pending.kind === "tool-access")
					client!.answerInteraction(pending.requestId, pending.scope, {
						kind: "tool-access",
						decision: "run",
					});
			});
			const scope = await client.waitReady();
			const submitted = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "grant-test",
				type: "chat.submit",
				target: scope.runtime,
				text: "USE_WORKER_MCP_FIXTURE",
			});
			expect(submitted.ok, submitted.message).toBe(true);
			const resourcesEvents = () =>
				events
					.filter((event): event is Extract<GuiEvent, { type: "resources" }> => event.type === "resources")
					.map(event => event.payload.resources);
			let grant: ResourceSummary | undefined;
			for (let attempt = 0; attempt < 750 && !grant; attempt++) {
				await Bun.sleep(20);
				grant = resourcesEvents()
					.at(-1)
					?.find(resource => resource.kind === "mcp" && resource.tool === "read_record");
			}
			expect(grant, client.stderrTail).toMatchObject({
				kind: "mcp",
				server: "fixture",
				tool: "read_record",
				scope: "tool",
				temporary: true,
				state: "temporary",
			});
			// The row arrived through an event; no snapshot or reconnect occurred.
			expect(events.some(event => event.type === "snapshot")).toBe(false);
			for (let attempt = 0; attempt < 500 && f.requests.length < 2; attempt++) await Bun.sleep(20);
			expect(server.calls).toEqual(["read_record"]);

			const beforeRevoke = resourcesEvents().length;
			const revoked = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "grant-test",
				type: "resources.revoke",
				target: { kind: "workspace", projectId: scope.workspace.projectId },
				kind: "mcp",
				key: grant!.key,
			});
			expect(revoked.ok, revoked.message).toBe(true);
			expect(
				(revoked.data as { resources?: ResourceSummary[] } | undefined)?.resources?.some(
					resource => resource.kind === "mcp" && resource.tool === "read_record",
				),
			).toBe(false);
			let after: ResourceSummary[] | undefined;
			for (let attempt = 0; attempt < 300; attempt++) {
				await Bun.sleep(20);
				after = resourcesEvents().at(-1);
				if (resourcesEvents().length > beforeRevoke && !after?.some(resource => resource.tool === "read_record"))
					break;
			}
			expect(resourcesEvents().length).toBeGreaterThan(beforeRevoke);
			expect(after?.some(resource => resource.kind === "mcp" && resource.tool === "read_record")).toBe(false);
			// The separately granted background connection remains visible.
			expect(after?.some(resource => resource.kind === "mcp" && resource.scope === "connection")).toBe(true);
		} finally {
			off?.();
			await client?.close();
			server.stop();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"legacy preset capabilities come from shared config rather than the active preset",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		try {
			await fs.mkdir(f.home, { recursive: true });
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			await Bun.write(
				path.join(f.home, "presets/limited/preset.json"),
				JSON.stringify({
					version: 1,
					id: "limited",
					name: "limited",
					mode: "agent",
					resources: { instructions: [], skills: [], appendSystem: [] },
					tools: ["read"],
					mcpServers: [],
				}),
			);
			const client = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				preset: "limited",
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			try {
				const presets = (await client.snapshot()).workspace.presets;
				expect(presets.find(preset => preset.id === "limited")?.capabilities).toMatchObject({
					read: true,
					write: false,
					execute: false,
					network: false,
					search: false,
				});
				expect(presets.find(preset => preset.id === "legacy")?.capabilities).toMatchObject({
					read: true,
					write: true,
					execute: true,
					network: true,
					search: true,
				});
			} finally {
				await client.close();
			}
		} finally {
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"sidechat history and context stay aligned with the mock model across a worker restart",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.respond(() => ({ text: "SIDE_REPLY" }));
		const spawn = (resumeSessionId?: string) =>
			GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				readyTimeoutMs: HOST_TEST_TIMEOUT,
				...(resumeSessionId ? { resumeSessionId } : {}),
			});
		const client = spawn();
		let restarted: GuiWorkerClient | undefined;
		try {
			const scope = await client.waitReady();
			const base = { v: GUI_PROTOCOL_VERSION, controllerId: "sidechat-context", target: scope.runtime } as const;
			let seq = 0;
			const run = (command: Record<string, unknown>) =>
				client.execute({ ...base, commandId: `side-${++seq}`, ...command } as GuiCommand);
			const submit = async (prompt: string) => {
				const result = await run({ type: "sidechat.submit", channelId: "main", prompt });
				expect(result.ok, result.message).toBe(true);
				return f.requests.at(-1)!;
			};
			const history = async () =>
				(await run({ type: "sidechat.history", channelId: "main" })).data?.sidechatHistory as {
					records: { prompt: string }[];
					includeHistory: boolean;
					excludedRecords: number;
					groups: { channelId: string; records: number }[];
				};

			await submit("FIRST_VISIBLE_PROMPT");
			expect(JSON.stringify((await history()).records.map(record => record.prompt))).toContain(
				"FIRST_VISIBLE_PROMPT",
			);
			const reset = await run({ type: "sidechat.context", channelId: "main", includeHistory: false });
			expect(reset.data?.sidechatHistory).toMatchObject({ includeHistory: false, excludedRecords: 1 });
			await submit("SECOND_AFTER_RESET");
			expect(JSON.stringify(f.requests.at(-1)?.messages ?? [])).not.toContain("FIRST_VISIBLE_PROMPT");
			// The first turn before the reset stays history-only, but the turn after
			// the reset is genuine context for the next ask.
			expect(await history()).toMatchObject({ includeHistory: false, excludedRecords: 1 });
			await submit("THIRD_AFTER_RESET");
			const third = JSON.stringify(f.requests.at(-1)?.messages ?? []);
			expect(third).not.toContain("FIRST_VISIBLE_PROMPT");
			expect(third).toContain("SECOND_AFTER_RESET");
			const include = await run({ type: "sidechat.context", channelId: "main", includeHistory: true });
			expect(include.data?.sidechatHistory).toMatchObject({ includeHistory: true, excludedRecords: 0 });
			expect((await history()).records.map(record => record.prompt)).toEqual([
				"FIRST_VISIBLE_PROMPT",
				"SECOND_AFTER_RESET",
				"THIRD_AFTER_RESET",
			]);
			await submit("FOURTH_WITH_HISTORY");
			const fourth = JSON.stringify(f.requests.at(-1)?.messages ?? []);
			expect(fourth).toContain("FIRST_VISIBLE_PROMPT");
			expect(fourth).toContain("THIRD_AFTER_RESET");

			const sessionId = scope.runtime.sessionId;
			await client.close();
			restarted = spawn(sessionId);
			const nextScope = await restarted.waitReady();
			expect(nextScope.runtime.sessionId).toBe(sessionId);
			const restartedBase = {
				v: GUI_PROTOCOL_VERSION,
				controllerId: "sidechat-context",
				target: nextScope.runtime,
			} as const;
			const restartedHistory = await restarted.execute({
				...restartedBase,
				commandId: "restart-history",
				type: "sidechat.history",
				channelId: "main",
			});
			expect(restartedHistory.data?.sidechatHistory).toMatchObject({
				includeHistory: true,
				excludedRecords: 0,
			});
			expect(
				(
					restartedHistory.data?.sidechatHistory as { records: { prompt: string }[] } | undefined
				)?.records.map(record => record.prompt),
			).toEqual(["FIRST_VISIBLE_PROMPT", "SECOND_AFTER_RESET", "THIRD_AFTER_RESET", "FOURTH_WITH_HISTORY"]);
			const fifth = await restarted.execute({
				...restartedBase,
				commandId: "restart-submit",
				type: "sidechat.submit",
				channelId: "main",
				prompt: "FIFTH_AFTER_RESTART",
			});
			expect(fifth.ok, fifth.message).toBe(true);
			const request = JSON.stringify(f.requests.at(-1)?.messages ?? []);
			expect(request).toContain("FIRST_VISIBLE_PROMPT");
			expect(request).toContain("FOURTH_WITH_HISTORY");
		} finally {
			await client.close();
			await restarted?.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a long live reply gains a persisted source id and can load its remainder",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const long = `LONG_LIVE_START ${Array.from(
			{ length: 700 },
			(_, index) => `${(index * 7919).toString(36)}-${(index * 104729).toString(36)}-${index}`,
		).join(" ")} LONG_LIVE_END`;
		f.respond(() => ({ text: long }));
		const events: GuiEvent[] = [];
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const off = client.onEvent(event => events.push(event));
		try {
			const scope = await client.waitReady();
			const session: SessionKey = {
				presetId: scope.runtime.presetId,
				sessionId: scope.runtime.sessionId,
			};
			const submitted = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "long-live",
				type: "chat.submit",
				target: scope.runtime,
				text: "LONG_LIVE_PROMPT",
			});
			expect(submitted.ok, submitted.message).toBe(true);
			const appendEntries = () =>
				events.flatMap(event => (event.type === "transcript.append" ? event.payload.entries : []));
			const assistantEntries = () =>
				appendEntries().filter(
					(entry): entry is TranscriptEntry =>
						entry.role === "assistant" && entry.text.startsWith("LONG_LIVE_START"),
				);
			let entry: TranscriptEntry | undefined;
			for (let n = 0; n < 600; n++) {
				entry = assistantEntries().find(candidate => candidate.sourceId !== undefined);
				if (entry) break;
				await Bun.sleep(10);
			}
			expect(entry, "the finalized assistant entry must gain its persisted source id").toBeDefined();
			expect(entry!.forkable).toBe(true);
			expect(entry!.truncated).toBe(true);
			expect(entry!.totalLength).toBeGreaterThan(8_000);
			expect(entry!.shownLength).toBeLessThan(entry!.totalLength!);
			// The late source merge re-emits the same entry id instead of a new row.
			const sameId = appendEntries().filter(candidate => candidate.id === entry!.id);
			expect(sameId.some(candidate => candidate.sourceId === undefined)).toBe(true);
			expect(sameId.some(candidate => candidate.sourceId === entry!.sourceId)).toBe(true);

			const base = {
				v: GUI_PROTOCOL_VERSION,
				controllerId: "long-live",
				target: scope.workspace,
			} as const;
			let offset = entry!.shownLength!;
			let rest = "";
			for (;;) {
				const read = await client.execute({
					...base,
					commandId: Bun.randomUUIDv7(),
					type: "sessions.entry",
					session,
					entryId: entry!.id,
					sourceId: entry!.sourceId,
					offset,
				});
				expect(read.ok, read.message).toBe(true);
				const slice = (read.data as { entry: TranscriptEntryText }).entry;
				expect(slice.offset).toBe(offset);
				rest += slice.text;
				if (slice.nextOffset === undefined) break;
				offset = slice.nextOffset;
			}
			expect(rest).toContain("LONG_LIVE_END");
			expect(entry!.text.length + rest.length).toBeGreaterThanOrEqual(entry!.totalLength!);
		} finally {
			off();
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a credential failure stays in place and chat.retry is the only replay path",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.failModel(401, "401 Unauthorized: invalid API key");
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const waitFor = async <T>(read: () => Promise<T | undefined>, message: string): Promise<T> => {
			for (let n = 0; n < 500; n++) {
				const value = await read();
				if (value !== undefined) return value;
				await Bun.sleep(20);
			}
			throw new Error(message);
		};
		try {
			const { runtime: target } = await client.waitReady();
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "recovery-test",
				type: "chat.submit",
				target,
				text: "DEPLOY_FAILED_APP",
			});
			expect(submit.ok, submit.message).toBe(true);
			const failed = await waitFor(
				async () => (await client.snapshot()).transcript?.find(entry => entry.recovery),
				"失败消息没有出现在会话记录",
			);
			expect(failed.recovery).toMatchObject({
				kind: "credential",
				delivery: "unconfirmed",
				retryable: true,
			});
			expect(failed.text).toContain("401");
			// The failed request alone is not replayed, not even by snapshot reads.
			await Bun.sleep(300);
			expect(f.requests).toHaveLength(1);
			expect((await client.snapshot()).runtime?.status).toBe("idle");
			expect((await client.snapshot()).runtime?.retry).toBeUndefined();

			const history = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "recovery-test",
				type: "sessions.read",
				target: { kind: "workspace", projectId: target.projectId },
				session: { presetId: target.presetId, sessionId: target.sessionId },
			});
			const page = history.data?.page as { entries: TranscriptEntry[] };
			expect(page.entries.findLast(entry => entry.recovery)?.recovery?.key).toBe(failed.recovery?.key);
			f.recoverModel();
			const stale = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "recovery-test",
				type: "chat.retry",
				target,
				recoveryId: "a-different-turn",
			});
			expect(stale.ok).toBe(false);
			const retry = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "recovery-test",
				type: "chat.retry",
				recoveryId: failed.recovery!.key,
				target,
			});
			expect(retry.ok, retry.message).toBe(true);
			expect(retry.data).toEqual({ started: true, mode: "continue", calls: [] });
			for (let n = 0; n < 300 && f.requests.length < 2; n++) await Bun.sleep(20);
			expect(f.requests).toHaveLength(2);
			await waitFor(
				async () =>
					(await client.snapshot()).transcript?.some(
						entry => entry.role === "assistant" && entry.text.includes("LOCAL_PRODUCT_OK"),
					) || undefined,
				"重试后没有成功回复",
			);
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"manual compaction returns immediately, records a result, and does not report idle while it runs",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const compact = () =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "compact-test",
					type: "chat.compact",
					target,
				});
			const started = await compact();
			expect(started.ok, started.message).toBe(true);
			expect(started.data).toEqual({ started: true });
			let result: RuntimeCompactionSnapshot | undefined;
			for (let n = 0; n < 300; n++) {
				const snapshot = await client.snapshot();
				if (snapshot.runtime?.compaction?.result) {
					result = snapshot.runtime.compaction;
					break;
				}
				if (snapshot.runtime?.compaction?.running) expect(snapshot.runtime.status).toBe("running");
				await Bun.sleep(20);
			}
			expect(result?.result).toBeDefined();
			expect(result?.running).toBe(false);
			expect(result?.result?.ok).toBe(false);
			expect(result?.result?.skipped).toBe(true);
			expect(result?.result?.message).toBeTruthy();
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a live write followed by a model failure reports the completed operation in place",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTool("write", { path: "live-write.txt", content: "LIVE_WRITE_OK" });
		f.failAfterTools(1);
		f.reviewReply("allow");
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const permissions = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "live-recovery-test",
				type: "permissions.set",
				target,
				mode: "auto",
			});
			expect(permissions.ok, permissions.message).toBe(true);
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "live-recovery-test",
				type: "chat.submit",
				target,
				text: "WRITE_THEN_FAIL_LIVE",
			});
			expect(submit.ok, submit.message).toBe(true);
			let recovery: TranscriptEntry["recovery"] | undefined;
			for (let n = 0; n < 500; n++) {
				const snapshot = await client.snapshot();
				recovery = snapshot.transcript?.find(entry => entry.recovery)?.recovery;
				if (recovery) break;
				await Bun.sleep(20);
			}
			expect(recovery).toMatchObject({
				kind: "credential",
				completed: [{ name: "write", status: "succeeded" }],
				unknown: [],
			});
			expect(await Bun.file(path.join(f.cwd, "live-write.txt")).text()).toBe("LIVE_WRITE_OK");
			const requestsAfterFailure = f.requests.length;
			await Bun.sleep(300);
			expect(f.requests).toHaveLength(requestsAfterFailure);
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a live interrupted bash call stays unknown in the in-place recovery block",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTool("bash", { command: "sleep 30" });
		f.reviewReply("allow");
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "live-interrupt-test",
				type: "permissions.set",
				target,
				mode: "auto",
			});
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "live-interrupt-test",
				type: "chat.submit",
				target,
				text: "INTERRUPT_BASH_LIVE",
			});
			expect(submit.ok, submit.message).toBe(true);
			for (let n = 0; n < 300; n++) {
				const snapshot = await client.snapshot();
				if (snapshot.runtime?.activity?.kind === "tool") break;
				await Bun.sleep(20);
			}
			const stop = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "live-interrupt-test",
				type: "chat.stop",
				target,
			});
			expect(stop.ok, stop.message).toBe(true);
			let recovery: TranscriptEntry["recovery"] | undefined;
			for (let n = 0; n < 500; n++) {
				const snapshot = await client.snapshot();
				recovery = snapshot.transcript?.find(entry => entry.recovery)?.recovery;
				if (recovery) break;
				await Bun.sleep(20);
			}
			expect(recovery).toMatchObject({ kind: "cancelled", completed: [] });
			expect(recovery?.unknown.map(item => item.name)).toContain("bash");
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"parallel interrupted calls render one actionable stopped card",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTools([
			{ name: "bash", arguments: { command: "sleep 30" } },
			{ name: "bash", arguments: { command: "sleep 30" } },
		]);
		f.reviewReply("allow");
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const liveEntries = new Map<string, TranscriptEntry>();
		const off = client.onEvent(event => {
			if (event.type === "transcript.append") {
				for (const entry of event.payload.entries) liveEntries.set(entry.id, entry);
			} else if (event.type === "transcript.remove") {
				for (const id of event.payload.entryIds) liveEntries.delete(id);
			}
		});
		try {
			const { runtime: target } = await client.waitReady();
			await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "parallel-stop-test",
				type: "permissions.set",
				target,
				mode: "auto",
			});
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "parallel-stop-test",
				type: "chat.submit",
				target,
				text: "PARALLEL_BASH_STOP",
			});
			expect(submit.ok, submit.message).toBe(true);
			for (let n = 0; n < 300; n++) {
				const snapshot = await client.snapshot();
				if (snapshot.runtime?.activity?.kind === "tool") break;
				await Bun.sleep(20);
			}
			expect(
				(
					await client.execute({
						v: GUI_PROTOCOL_VERSION,
						commandId: Bun.randomUUIDv7(),
						controllerId: "parallel-stop-test",
						type: "chat.stop",
						target,
					})
				).ok,
			).toBe(true);
			let stopped: TranscriptEntry[] = [];
			for (let n = 0; n < 500; n++) {
				const snapshot = await client.snapshot();
				stopped = (snapshot.transcript ?? []).filter(entry => entry.id.endsWith(":stopped"));
				if (stopped.length) {
					await Bun.sleep(200);
					stopped = ((await client.snapshot()).transcript ?? []).filter(entry => entry.id.endsWith(":stopped"));
					break;
				}
				await Bun.sleep(20);
			}
			expect(stopped).toHaveLength(1);
			// The live event stream (not just a later snapshot) must also contain
			// exactly one stopped card after two interrupted results.
			expect([...liveEntries.values()].filter(entry => entry.id.endsWith(":stopped"))).toHaveLength(1);
		} finally {
			off();
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("a late source-id append cannot resurrect a removed stopped card", () => {
	const projected: TranscriptEntry[] = [
		{ id: "m3:result", role: "tool", text: "Interrupted by user", at: 1 },
		{ id: "m3:stopped", role: "notice", text: "回答已停止", at: 1 },
	];
	// The next parallel interrupted result ran transcript.remove for m3:stopped
	// before this message's persistence callback settled.
	const completed: TranscriptEntry[] = [
		{ id: "m3:result", role: "tool", text: "Interrupted by user", at: 1 },
		{ id: "m4:stopped", role: "notice", text: "回答已停止", at: 2 },
	];
	const updated = lateSourceEntries(projected, "leaf-source", completed);
	expect(updated.map(entry => entry.id)).toEqual(["m3:result"]);
	expect(updated[0]?.sourceId).toBe("leaf-source");
	expect(updated.some(entry => entry.id.endsWith(":stopped"))).toBe(false);
});

test(
	"a failed tool batch stays unexecuted on the default continue action",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTools([{ name: "read", arguments: { path: "missing-after-partial-write.txt" } }]);
		f.failAfterTools(1);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const waitFor = async <T>(read: () => Promise<T | undefined>, message: string): Promise<T> => {
			for (let n = 0; n < 500; n++) {
				const value = await read();
				if (value !== undefined) return value;
				await Bun.sleep(20);
			}
			throw new Error(message);
		};
		try {
			const { runtime: target } = await client.waitReady();
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.submit",
				target,
				text: "COUNT_FAILED_TOOL",
			});
			expect(submit.ok, submit.message).toBe(true);
			const failed = await waitFor(
				async () => (await client.snapshot()).transcript?.findLast(entry => entry.recovery),
				"失败消息没有出现在会话记录",
			);
			expect(failed.recovery?.completed).toHaveLength(1);
			const completed = failed.recovery!.completed[0]!;
			expect(completed).toMatchObject({
				name: "read",
				status: "failed",
				target: "missing-after-partial-write.txt",
			});
			expect(typeof completed.callId).toBe("string");
			const callId = completed.callId!;
			const firstRun = (await client.snapshot()).transcript?.findLast(
				entry => entry.tool?.callId === callId && typeof entry.tool?.summary === "string",
			);
			expect(firstRun).toBeDefined();
			const firstAt = firstRun!.at;

			f.failAfterTools(undefined);
			const retry = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.retry",
				target,
				recoveryId: failed.recovery!.key,
			});
			expect(retry.ok, retry.message).toBe(true);
			expect(retry.data).toEqual({ started: true, mode: "continue", calls: [] });
			await waitFor(
				async () =>
					(await client.snapshot()).transcript?.some(
						entry => entry.role === "assistant" && entry.text.includes("LOCAL_PRODUCT_OK"),
					) || undefined,
				"继续后没有成功回复",
			);
			// Continue keeps the recorded failed result; no new tool execution appears.
			const afterContinue = (await client.snapshot()).transcript?.filter(
				entry => entry.tool?.callId === callId && typeof entry.tool?.summary === "string",
			);
			expect(afterContinue).toHaveLength(1);
			expect(afterContinue![0]!.at).toBe(firstAt);
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a replay confirmation is bound to the exact failed calls and executes them once",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTools([{ name: "read", arguments: { path: "missing-after-partial-write.txt" } }]);
		f.failAfterTools(1);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const waitFor = async <T>(read: () => Promise<T | undefined>, message: string): Promise<T> => {
			for (let n = 0; n < 500; n++) {
				const value = await read();
				if (value !== undefined) return value;
				await Bun.sleep(20);
			}
			throw new Error(message);
		};
		try {
			const { runtime: target } = await client.waitReady();
			await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.submit",
				target,
				text: "COUNT_FAILED_TOOL",
			});
			const failed = await waitFor(
				async () => (await client.snapshot()).transcript?.findLast(entry => entry.recovery),
				"失败消息没有出现在会话记录",
			);
			const callId = failed.recovery!.completed[0]!.callId!;
			const firstRun = (await client.snapshot()).transcript?.findLast(
				entry => entry.tool?.callId === callId && typeof entry.tool?.summary === "string",
			);
			expect(firstRun).toBeDefined();
			const firstAt = firstRun!.at;
			f.failAfterTools(undefined);

			const plan = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.retry.plan",
				target,
				recoveryId: failed.recovery!.key!,
			});
			expect(plan.ok, plan.message).toBe(true);
			expect(plan.data).toMatchObject({
				plan: {
					retryable: true,
					mode: "replay",
					calls: [{ callId, name: "read", target: "missing-after-partial-write.txt", lastResult: expect.any(String) }],
				},
			});

			// A replay without naming the failed turn is refused.
			const unbound = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.retry",
				target,
				replay: { callIds: [callId] },
			});
			expect(unbound.ok).toBe(false);

			// A confirmation that names a different call is refused without running anything.
			const stale = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.retry",
				target,
				recoveryId: failed.recovery!.key,
				replay: { callIds: ["not-the-approved-call"] },
			});
			expect(stale.ok).toBe(false);
			expect(
				(await client.snapshot()).transcript?.filter(
					entry => entry.tool?.callId === callId && typeof entry.tool?.summary === "string",
				),
			).toHaveLength(1);

			const replay = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "replay-test",
				type: "chat.retry",
				target,
				recoveryId: failed.recovery!.key,
				replay: { callIds: [callId] },
			});
			expect(replay.ok, replay.message).toBe(true);
			expect(replay.data).toMatchObject({
				started: true,
				mode: "replay",
				calls: [{ callId, name: "read" }],
			});
			await waitFor(
				async () =>
					(await client.snapshot()).transcript?.some(
						entry => entry.role === "assistant" && entry.text.includes("LOCAL_PRODUCT_OK"),
					) || undefined,
				"重放后没有成功回复",
			);
			// The replayed call produced a fresh result (new timestamp); continue
			// would have kept the original one only.
			const replayed = await waitFor(
				async () =>
					(await client.snapshot()).transcript?.find(
						entry =>
							entry.tool?.callId === callId &&
							entry.tool?.status !== undefined &&
							entry.at > firstAt,
					),
				"重放没有产生新的工具结果",
			);
			expect(replayed.at).toBeGreaterThan(firstAt);
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"with two failed tool batches the replay plan and execution cover only the trailing batch",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.callTools([
			{ name: "read", arguments: { path: "missing-batch-a.txt" } },
			{ name: "read", arguments: { path: "missing-batch-b.txt" } },
		]);
		f.failAfterTools(2);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		const waitFor = async <T>(read: () => Promise<T | undefined>, message: string): Promise<T> => {
			for (let n = 0; n < 500; n++) {
				const value = await read();
				if (value !== undefined) return value;
				await Bun.sleep(20);
			}
			throw new Error(message);
		};
		try {
			const { runtime: target } = await client.waitReady();
			await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "multi-batch-replay",
				type: "chat.submit",
				target,
				text: "TWO_FAILED_BATCHES",
			});
			const failed = await waitFor(
				async () => (await client.snapshot()).transcript?.findLast(entry => entry.recovery),
				"失败消息没有出现在会话记录",
			);
			const completed = failed.recovery!.completed;
			expect(completed).toHaveLength(2);
			expect(completed.map(item => item.target)).toEqual(["missing-batch-a.txt", "missing-batch-b.txt"]);
			const firstBatch = completed[0]!.callId!;
			const lastBatch = completed[1]!.callId!;
			const entries = (await client.snapshot()).transcript ?? [];
			const firstAt = entries.find(
				entry => entry.tool?.callId === firstBatch && typeof entry.tool?.summary === "string",
			)!.at;
			const lastAt = entries.find(
				entry => entry.tool?.callId === lastBatch && typeof entry.tool?.summary === "string",
			)!.at;

			const plan = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "multi-batch-replay",
				type: "chat.retry.plan",
				target,
				recoveryId: failed.recovery!.key!,
			});
			expect(plan.ok, plan.message).toBe(true);
			const planned = (plan.data as { plan: { mode: string; calls: { callId: string }[] } }).plan;
			expect(planned.mode).toBe("replay");
			// The whole user turn had two failed batches, but the underlying tail
			// replay only covers the last contiguous one.
			expect(planned.calls.map(call => call.callId)).toEqual([lastBatch]);

			f.failAfterTools(undefined);
			const replay = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "multi-batch-replay",
				type: "chat.retry",
				target,
				recoveryId: failed.recovery!.key,
				replay: { callIds: planned.calls.map(call => call.callId) },
			});
			expect(replay.ok, replay.message).toBe(true);
			expect(replay.data).toMatchObject({ started: true, mode: "replay" });
			expect((replay.data as { calls: { callId: string }[] }).calls.map(call => call.callId)).toEqual([lastBatch]);
			await waitFor(
				async () =>
					(await client.snapshot()).transcript?.some(
						entry => entry.role === "assistant" && entry.text.includes("LOCAL_PRODUCT_OK"),
					) || undefined,
				"重放后没有成功回复",
			);
			const after = (await client.snapshot()).transcript ?? [];
			const firstResults = after.filter(
				entry => entry.tool?.callId === firstBatch && typeof entry.tool?.summary === "string",
			);
			const lastResults = after.filter(
				entry => entry.tool?.callId === lastBatch && typeof entry.tool?.summary === "string",
			);
			// The earlier failed batch keeps its original result; only the trailing
			// batch gained a fresh execution. (The live snapshot may still show the
			// pre-replay row next to the fresh one until the next transcript rebuild.)
			expect(firstResults).toHaveLength(1);
			expect(firstResults[0]!.at).toBe(firstAt);
			expect(lastResults.some(result => result.at > lastAt)).toBe(true);

			const history = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "multi-batch-replay",
				type: "sessions.read",
				target: { kind: "workspace", projectId: target.projectId },
				session: { presetId: target.presetId, sessionId: target.sessionId },
			});
			const persisted = ((history.data?.page as TranscriptPage | undefined)?.entries ?? []).filter(
				entry => entry.tool?.callId === lastBatch && typeof entry.tool?.summary === "string",
			);
			expect(persisted).toHaveLength(1);
			expect(persisted[0]!.at).toBeGreaterThan(lastAt);
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a 102-message failed turn keeps the same recovery key in the live transcript and full history",
	async () => {
		const f = await fixture();
		const restoreKey = await setFixtureKey();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		await Bun.write(path.join(f.cwd, "probe.txt"), "probe body");
		f.callTools(Array.from({ length: 50 }, () => ({ name: "read", arguments: { path: "probe.txt" } })));
		f.failAfterTools(50);
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const submit = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "long-recovery-test",
				type: "chat.submit",
				target,
				text: "ORIGINAL_LONG_REQUIREMENT",
			});
			expect(submit.ok, submit.message).toBe(true);
			let liveRecovery: TranscriptEntry["recovery"] | undefined;
			for (let n = 0; n < 1_000; n++) {
				liveRecovery = (await client.snapshot()).transcript?.findLast(entry => entry.recovery)?.recovery;
				if (liveRecovery) break;
				await Bun.sleep(20);
			}
			expect(liveRecovery).toBeDefined();
			expect(liveRecovery?.prompt).toBe("ORIGINAL_LONG_REQUIREMENT");
			const history = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "long-recovery-test",
				type: "sessions.read",
				target: { kind: "workspace", projectId: target.projectId },
				session: { presetId: target.presetId, sessionId: target.sessionId },
			});
			const page = history.data?.page as { entries: TranscriptEntry[] };
			const historyRecovery = page.entries.findLast(entry => entry.recovery)?.recovery;
			expect(historyRecovery?.key).toBe(liveRecovery?.key);
			expect(historyRecovery?.prompt).toBe("ORIGINAL_LONG_REQUIREMENT");
		} finally {
			await client.close();
			restoreKey();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"versioned plans reject superseded approvals and execute the reviewed content only once",
	async () => {
		const f = await fixture();
		const restore = await setFixtureKey();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			await Bun.write(path.join(f.cwd, "plan-private.txt"), "PRIVATE_PLAN_ATTACHMENT");
			const replies = [
				"步骤一：检查项目，然后修复界面",
				"需要同时修复两端吗？",
				"我拒绝执行。",
				"这是范围说明。",
				"步骤二：仅修改前端 @plan-private.txt",
				"修订范围还要包括后端吗？",
			];
			f.respond(() => ({ text: replies[f.requests.length - 1] ?? "执行完成" }));
			const spawn = (resumeSessionId?: string) =>
				GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT, resumeSessionId });
			let client = spawn();
			try {
				let { runtime: target } = await client.waitReady();
				const meta = () =>
					({ v: GUI_PROTOCOL_VERSION, controllerId: "plan", target, commandId: Bun.randomUUIDv7() }) as const;
				expect((await client.execute({ ...meta(), type: "mode.setPlan", plan: true })).ok).toBe(true);
				const reply = async (text: string, expected: string) => {
					expect((await client.execute({ ...meta(), type: "chat.submit", text })).ok).toBe(true);
					for (let i = 0; i < 150; i++) {
						const snapshot = await client.snapshot();
						if (
							snapshot.runtime?.status === "idle" &&
							snapshot.transcript?.some(entry => entry.text === expected)
						)
							return snapshot.runtime;
						await Bun.sleep(20);
					}
					throw new Error("尚未收到回复 " + expected);
				};
				const submit = (id: string) => client.execute({ ...meta(), type: "plan.submit", id });
				const a = await reply("先检查方案", replies[0]!);
				expect(a.latestPlan).toBeUndefined();
				expect((await submit(a.planReplyId!)).ok).toBe(true);
				expect((await submit(a.planReplyId!)).ok).toBe(false);
				const first = (await client.snapshot()).runtime!.latestPlan!;
				expect(first.version).toBe(1);
				let staleId = "";
				for (const text of replies.slice(1, 4)) {
					const result = await reply("继续讨论", text);
					expect(result.latestPlan).toEqual(first);
					staleId = result.planReplyId!;
				}
				const b = await reply("缩小范围", replies[4]!);
				expect(b.latestPlan).toEqual(first);
				expect((await submit(staleId)).ok).toBe(false);
				expect((await submit(b.planReplyId!)).ok).toBe(true);
				const next = (await client.snapshot()).runtime!.latestPlan!;
				expect(next.version).toBe(2);
				const followUp = await reply("再核对一下范围", replies[5]!);
				expect(followUp.latestPlan).toEqual(next);
				await client.close();
				client = spawn(target.sessionId);
				target = (await client.waitReady()).runtime;
				expect((await client.snapshot()).runtime?.latestPlan).toEqual(next);
				expect((await client.execute({ ...meta(), type: "mode.setPlan", plan: true })).ok).toBe(true);
				const read = await client.execute({ ...meta(), type: "plan.read", id: first.id });
				expect(read.data?.document).toMatchObject({ version: 1, text: replies[0] });
				const execute = (id: string) => client.execute({ ...meta(), type: "plan.execute", id, confirmed: true });
				expect((await execute(first.id)).ok).toBe(false);
				expect((await client.snapshot()).runtime?.plan).toBe(true);
				expect(f.requests).toHaveLength(replies.length);
				const result = await execute(next.id);
				expect(result.ok, result.message).toBe(true);
				expect((await execute(next.id)).ok).toBe(false);
				for (let i = 0; i < 150 && f.requests.length === replies.length; i++) await Bun.sleep(20);
				expect(f.requests).toHaveLength(replies.length + 1);
				expect(JSON.stringify(f.requests.at(-1)?.messages)).not.toContain("PRIVATE_PLAN_ATTACHMENT");
				expect(JSON.stringify(f.requests.at(-1)?.messages.at(-1))).toContain("步骤二：仅修改前端");
				expect((await client.snapshot()).runtime).toMatchObject({ plan: false, permissions: "manual" });
			} finally {
				await client.close();
			}
		} finally {
			restore();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"user terminal worker rejects stale reviews and resumes the original process only after explicit consent",
	async () => {
		const f = await fixture();
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const { runtime: target } = await client.waitReady();
			const meta = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "terminal-test",
					target,
				}) as const;
			const full = await client.execute({ ...meta(), type: "permissions.set", mode: "full", confirmed: true });
			expect(full.ok, full.message).toBe(true);
			const snapshot = async () => (await client.snapshot()).runtime!;
			const review = {
				terminalRevision: (await snapshot()).terminalRevision!,
				permissions: "full",
				cwd: (await client.snapshot()).workspace.cwd,
			} as const;
			const run = (
				fields: Pick<Extract<GuiCommand, { type: "terminal.run" }>, "terminalRevision" | "cwd" | "permissions">,
			) =>
				client.execute({
					...meta(),
					type: "terminal.run",
					...fields,
					confirmed: true,
					command:
						process.platform === "win32"
							? "Write-Output 'started'; $v = [Console]::ReadLine(); Write-Output ('terminal-' + $v)"
							: "echo started; read -r value; echo terminal-$value",
				});
			const setPlan = async (plan: boolean) => {
				const reply = await client.execute({ ...meta(), type: "mode.setPlan", plan });
				expect(reply.ok, reply.message).toBe(true);
				return await snapshot();
			};
			expect((await run({ ...review, cwd: review.cwd + "-old" })).ok).toBe(false);
			expect((await run({ ...review, permissions: "manual" })).ok).toBe(false);
			expect((await snapshot()).jobs).toHaveLength(0);
			const result = await run(review);
			expect(result.ok, result.message).toBe(true);
			const jobId = result.data?.jobId as string;
			const stale = await client.execute({
				...meta(),
				target: { ...target, generation: target.generation + 1 },
				type: "terminal.input",
				terminalRevision: review.terminalRevision,
				jobId,
				line: "wrong",
			});
			expect(stale.ok).toBe(false);
			const input = (terminalRevision: number, line: string) =>
				client.execute({ ...meta(), type: "terminal.input", jobId, line, terminalRevision });
			const resume = (terminalRevision: number) =>
				client.execute({ ...meta(), type: "terminal.resumeInput", jobId, terminalRevision, confirmed: true });
			const paused = await setPlan(true);
			expect(paused.jobs[0]).toMatchObject({ id: jobId, inputState: "paused" });
			expect((await resume(paused.terminalRevision!)).ok).toBe(false);
			expect((await input(paused.terminalRevision!, "blocked")).ok).toBe(false);
			expect((await run({ ...review, terminalRevision: paused.terminalRevision! })).ok).toBe(false);
			const active = await setPlan(false);
			expect(active.jobs[0]).toMatchObject({ id: jobId, inputState: "confirm" });
			expect((await input(active.terminalRevision!, "premature")).ok).toBe(false);
			expect((await resume(review.terminalRevision)).ok).toBe(false);
			const restored = await resume(active.terminalRevision!);
			expect(restored.ok, restored.message).toBe(true);
			expect((await snapshot()).jobs[0]).toMatchObject({ id: jobId, inputState: "ready" });
			expect((await input(review.terminalRevision, "late")).ok).toBe(false);
			const sent = await input(active.terminalRevision!, "ok");
			expect(sent.ok, sent.message).toBe(true);
			for (let i = 0; i < 100; i++) {
				if (
					(await client.snapshot()).runtime?.jobs.some(
						j => j.id === jobId && j.status === "succeeded" && j.interactive,
					)
				)
					break;
				await Bun.sleep(20);
			}
			const log = await client.execute({
				...meta(),
				target: { kind: "workspace", projectId: target.projectId },
				type: "jobs.output",
				jobId,
			});
			const output = log.data?.text;
			expect(typeof output === "string" && output.trim().split(/\r?\n/)).toEqual(["started", "terminal-ok"]);
			for (const mode of ["manual", "full"] as const) {
				const change = await client.execute({ ...meta(), type: "permissions.set", mode, confirmed: true });
				expect(change.ok, change.message).toBe(true);
				expect((await run({ ...review, terminalRevision: active.terminalRevision! })).ok).toBe(false);
			}
			expect((await snapshot()).jobs).toHaveLength(1);
			expect(f.requests).toHaveLength(0);
		} finally {
			await client.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
