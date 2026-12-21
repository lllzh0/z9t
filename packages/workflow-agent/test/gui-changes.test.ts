import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { transcriptEntriesFromMessages } from "../src/gui/projection";
import { changesPreview, changesView, restoreChanges } from "../src/gui/changes";
import { restoreMenuChoices } from "../src/changes/undo";
import { HOST_TEST_TIMEOUT } from "./helpers";
import { toolFixture } from "./tool-fixture";

function hooks(cwd: string, idle?: () => void) {
	return {
		ensureIdle: idle ?? (() => {}),
		validatePath: async (target: string) => {
			if (!target.startsWith(cwd)) throw new Error("恢复路径发生变化");
		},
	};
}

test("the last listed turn matches terminal undo even when writes interleave", async () => {
	const f = await toolFixture();
	try {
		for (const turn of ["a", "b", "a"]) {
			f.state.turn = turn;
			await f.run("write", { path: `${turn}.txt`, content: Bun.randomUUIDv7() });
		}
		expect(changesView(f.state.journal, f.cwd).turns.at(-1)?.turn).toBe("a");
	} finally {
		await f.close();
	}
});

test(
	"a file created then edited keeps one start-to-end entry and deletes on restore",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-create-edit";
			const created = await f.run("write", { path: "new.txt", content: "first" });
			const edited = await f.run("edit", { path: "new.txt", old_string: "first", new_string: "second" });
			const view = changesView(f.state.journal, cwd);
			expect(view.turns).toHaveLength(1);
			expect(view.turns[0]).toMatchObject({
				turn: "turn-create-edit",
				changes: 2,
				files: [{ relativePath: "new.txt", action: "delete", changes: 2 }],
				deleteCount: 1,
			});
			const preview = changesPreview(f.state.journal, "turn-create-edit", cwd);
			expect(preview.files).toHaveLength(1);
			expect(preview.files[0]).toMatchObject({ action: "delete", relativePath: "new.txt" });
			expect(preview.files[0]?.diff).toContain("+second");
			expect(preview.files[0]?.diff).not.toContain("+first");

			// The tool result carries the whole-turn projection, not only this call.
			const projected = transcriptEntriesFromMessages([
				{ role: "toolResult", toolName: "edit", toolCallId: "edit", timestamp: 1, isError: false, ...edited },
			])[0]?.tool?.fileChange;
			expect(projected).toMatchObject({
				turn: "turn-create-edit",
				turnKind: "added",
				turnOperations: 2,
			});
			expect(projected?.turnDiff).toContain("+second");
			expect(projected?.turnDiff).not.toContain("+first");
			expect((created.details as { fileChange?: unknown } | undefined)?.fileChange).toMatchObject({
				turnOperations: 1,
			});

			const report = await restoreChanges(
				f.state.journal,
				{ turn: "turn-create-edit", revision: preview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(report).toMatchObject({ complete: true, restored: 1, conflict: 0, pending: 0 });
			expect(await Bun.file(path.join(cwd, "new.txt")).exists()).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"an existing file edited twice previews the original text and restores to it",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			const target = path.join(cwd, "existing.txt");
			await Bun.write(target, "original\n");
			f.state.turn = "turn-twice";
			await f.run("write", { path: "existing.txt", content: "one\n" });
			await f.run("edit", { path: "existing.txt", old_string: "one", new_string: "two" });
			const view = changesView(f.state.journal, cwd);
			expect(view.turns[0]?.files[0]).toMatchObject({ action: "overwrite", changes: 2 });
			const preview = changesPreview(f.state.journal, "turn-twice", cwd);
			expect(preview.files[0]?.diff).toContain("-original");
			expect(preview.files[0]?.diff).toContain("+two");
			expect(preview.files[0]?.diff).not.toContain("+one");
			const report = await restoreChanges(
				f.state.journal,
				{ turn: "turn-twice", revision: preview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(report.complete).toBe(true);
			expect(await Bun.file(target).text()).toBe("original\n");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a manual edit after the turn blocks restore and reports conflict without writing another file",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-conflict";
			await f.run("write", { path: "a.txt", content: "agent a" });
			await f.run("write", { path: "b.txt", content: "agent b" });
			await Bun.write(path.join(cwd, "b.txt"), "human b");
			const preview = changesPreview(f.state.journal, "turn-conflict", cwd);
			let failure: (Error & { code?: string; data?: unknown }) | undefined;
			try {
				await restoreChanges(
					f.state.journal,
					{ turn: "turn-conflict", revision: preview.revision, confirmed: true },
					cwd,
					hooks(cwd),
				);
			} catch (error) {
				failure = error as Error & { code?: string; data?: unknown };
			}
			expect(failure?.code).toBe("conflict");
			expect(failure?.message).toContain("恢复冲突");
			expect(failure?.data).toMatchObject({
				turn: "turn-conflict",
				complete: false,
				restored: 0,
				conflict: 1,
				pending: 1,
				files: expect.arrayContaining([
					expect.objectContaining({ relativePath: "a.txt", status: "pending" }),
					expect.objectContaining({ relativePath: "b.txt", status: "conflict" }),
				]),
			});
			expect(await Bun.file(path.join(cwd, "a.txt")).text()).toBe("agent a");
			expect(await Bun.file(path.join(cwd, "b.txt")).text()).toBe("human b");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"per-file restore leaves the rest pending, then a whole-turn restore finishes it",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-partial-selection";
			await f.run("write", { path: "a.txt", content: "agent a" });
			await f.run("write", { path: "b.txt", content: "agent b" });
			const filePreview = changesPreview(f.state.journal, "turn-partial-selection", cwd, path.join(cwd, "a.txt"));
			expect(filePreview.files).toHaveLength(1);
			const first = await restoreChanges(
				f.state.journal,
				{ turn: "turn-partial-selection", path: path.join(cwd, "a.txt"), revision: filePreview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(first).toMatchObject({ complete: true, restored: 1, files: [{ relativePath: "a.txt" }] });
			expect(await Bun.file(path.join(cwd, "a.txt")).exists()).toBe(false);
			expect(await Bun.file(path.join(cwd, "b.txt")).text()).toBe("agent b");

			const turnPreview = changesPreview(f.state.journal, "turn-partial-selection", cwd);
			expect(turnPreview.files.map(file => file.relativePath)).toEqual(["b.txt"]);
			const rest = await restoreChanges(
				f.state.journal,
				{ turn: "turn-partial-selection", revision: turnPreview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(rest).toMatchObject({ complete: true, restored: 1 });
			expect(await Bun.file(path.join(cwd, "b.txt")).exists()).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"delete then recreate in one turn is an overwrite in the list, menu and preview",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			const target = path.join(cwd, "churn.txt");
			await Bun.write(target, "original\n");
			const turn = "turn-delete-recreate";
			// No product tool deletes files, so record the journal sequence directly:
			// the file disappears and is recreated within one turn.
			await f.state.journal.capture(turn, target, async () => {
				await fs.unlink(target);
			});
			await f.state.journal.capture(turn, target, async () => {
				await Bun.write(target, "recreated\n");
			});

			const view = changesView(f.state.journal, cwd);
			expect(view.turns[0]?.files[0]).toMatchObject({
				relativePath: "churn.txt",
				action: "overwrite",
				changes: 2,
			});
			expect(view.turns[0]).toMatchObject({ deleteCount: 0, overwriteCount: 1, recreateCount: 0 });
			const preview = changesPreview(f.state.journal, turn, cwd);
			expect(preview.files[0]).toMatchObject({ action: "overwrite", relativePath: "churn.txt" });
			expect(preview).toMatchObject({ deleteCount: 0, overwriteCount: 1, recreateCount: 0 });
			expect(restoreMenuChoices(f.state.journal.pendingTurns(), cwd)[0]?.label).toContain(
				"整轮 · 1 个文件 · 删除 0、覆盖 1、重建 0",
			);

			const report = await restoreChanges(
				f.state.journal,
				{ turn, revision: preview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(report).toMatchObject({ complete: true, restored: 1 });
			expect(await Bun.file(target).text()).toBe("original\n");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"restoring a create-then-delete that is already absent reports no-op instead of failing unlink",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			const target = path.join(cwd, "ephemeral.txt");
			const turn = "turn-create-delete";
			await f.state.journal.capture(turn, target, async () => {
				await Bun.write(target, "temporary\n");
			});
			await f.state.journal.capture(turn, target, async () => {
				await fs.unlink(target);
			});
			expect(await Bun.file(target).exists()).toBe(false);

			const view = changesView(f.state.journal, cwd);
			expect(view.turns[0]?.files[0]).toMatchObject({ relativePath: "ephemeral.txt", unchanged: true });
			const preview = changesPreview(f.state.journal, turn, cwd);
			expect(preview.files[0]?.unchanged).toBe(true);
			expect(preview.deleteCount).toBe(0);
			const report = await restoreChanges(
				f.state.journal,
				{ turn, revision: preview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(report).toMatchObject({
				complete: true,
				restored: 0,
				unchanged: 1,
				conflict: 0,
				pending: 0,
				files: [
					{
						relativePath: "ephemeral.txt",
						status: "unchanged",
						message: "已处于本轮开始时的状态",
					},
				],
			});
			expect(await Bun.file(target).exists()).toBe(false);
			expect(changesView(f.state.journal, cwd).turns).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a failure after the first write reports restored, pending and never claims full success",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-mid-failure";
			await f.run("write", { path: "a.txt", content: "agent a" });
			await f.run("write", { path: "b.txt", content: "agent b" });
			const preview = changesPreview(f.state.journal, "turn-mid-failure", cwd);
			let calls = 0;
			let idleCalls = 0;
			const idle = () => {
				idleCalls++;
				// Explicit check, restore validation, first prepare, first write...
				// fail on the second file's prepare so the first stays restored.
				if (idleCalls === 5) throw new Error("暂停恢复");
			};
			let failure: (Error & { data?: unknown }) | undefined;
			try {
				await restoreChanges(
					f.state.journal,
					{ turn: "turn-mid-failure", revision: preview.revision, confirmed: true },
					cwd,
					{ ensureIdle: () => { calls++; idle(); }, validatePath: async () => {} },
				);
			} catch (error) {
				failure = error as Error & { data?: unknown };
			}
			expect(calls).toBeGreaterThan(0);
			expect(failure?.data).toMatchObject({
				complete: false,
				restored: 1,
				pending: 1,
				files: expect.arrayContaining([
					expect.objectContaining({ relativePath: "a.txt", status: "restored" }),
					expect.objectContaining({ relativePath: "b.txt", status: "pending" }),
				]),
			});
			expect(await Bun.file(path.join(cwd, "a.txt")).exists()).toBe(false);
			expect(await Bun.file(path.join(cwd, "b.txt")).text()).toBe("agent b");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a command write stays outside the recorded turn and is not advertised as restorable",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-command";
			await f.run("write", { path: "direct.txt", content: "agent direct" });
			const command = await f.run("bash", { command: "printf 'shell write' > command.txt" });
			expect(command.isError).not.toBe(true);
			const view = changesView(f.state.journal, cwd);
			expect(view.turns).toHaveLength(1);
			expect(view.turns[0]?.files.map(file => file.relativePath)).toEqual(["direct.txt"]);
			expect(await Bun.file(path.join(cwd, "command.txt")).text()).toBe("shell write");
			// The journal cannot prove the command's effect, so restore only
			// touches the recorded file.
			const preview = changesPreview(f.state.journal, "turn-command", cwd);
			expect(preview.files.map(file => file.relativePath)).toEqual(["direct.txt"]);
			const report = await restoreChanges(
				f.state.journal,
				{ turn: "turn-command", revision: preview.revision, confirmed: true },
				cwd,
				hooks(cwd),
			);
			expect(report).toMatchObject({ complete: true, restored: 1 });
			expect(await Bun.file(path.join(cwd, "direct.txt")).exists()).toBe(false);
			expect(await Bun.file(path.join(cwd, "command.txt")).text()).toBe("shell write");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"listing and previewing never restore or replay changes",
	async () => {
		const f = await toolFixture();
		const cwd = await fs.realpath(f.cwd);
		try {
			f.state.turn = "turn-read-only";
			await f.run("write", { path: "a.txt", content: "agent a" });
			const view = changesView(f.state.journal, cwd);
			changesPreview(f.state.journal, "turn-read-only", cwd);
			expect(view.turns).toHaveLength(1);
			expect(await Bun.file(path.join(cwd, "a.txt")).text()).toBe("agent a");
			expect((await f.state.journal.stats()).pending).toBe(1);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
