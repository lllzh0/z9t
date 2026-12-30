import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Message } from "@oh-my-pi/pi-ai";
import {
	GUI_PROTOCOL_VERSION,
	type ProjectSnapshotWire,
	type SessionKey,
	type SessionOrganizationAction,
	type TranscriptEntry,
} from "@z9t/workflow-ui-protocol";
import { workspaceSessionRoot } from "../src/gui/history";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { ProjectStore } from "../src/project/store";
import type { ProjectTask } from "../src/project/types";
import { sessionStateDirectory } from "../src/runtime/session-state";
import { HOST_TEST_TIMEOUT } from "./helpers";

function userMessage(text: string, timestamp: number): Message {
	return { role: "user", content: text, timestamp };
}

async function waitForFile(file: string): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() > deadline) throw new Error(`barrier timed out: ${file}`);
		await Bun.sleep(5);
	}
}

async function makeRoot(prefix: string) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	const home = path.join(root, "home");
	const cwd = path.join(root, "workspace");
	await fs.mkdir(home, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	return { root, home, cwd };
}

interface RaceResult {
	ok: boolean;
	revision?: number;
	title?: string;
	error?: {
		name: string;
		message: string;
		code?: string;
		currentRevision?: number;
		currentTitle?: string;
	};
}

test(
	"A-01 two Bun processes updating the same revision: one wins, the other conflicts with the new snapshot",
	async () => {
		const { root, home, cwd } = await makeRoot("project-race-a01-");
		try {
			const store = await ProjectStore.open(home, cwd);
			const created = await store.apply({ type: "create", title: "初始标题" }, 0);
			const taskId = created.tasks[0]?.id;
			if (!taskId) throw new Error("fixture did not create a task");
			const expectedRevision = created.revision;
			const barrier = path.join(root, "barrier");
			await fs.mkdir(barrier, { recursive: true });
			const releaseFile = path.join(barrier, "release");
			const sides = [
				{ title: "窗口 A 标题", readyFile: path.join(barrier, "a.ready"), resultFile: path.join(root, "a.json") },
				{ title: "窗口 B 标题", readyFile: path.join(barrier, "b.ready"), resultFile: path.join(root, "b.json") },
			];
			const children: Subprocess<"ignore", "pipe", "pipe">[] = [];
			try {
				for (const side of sides) {
					children.push(
						Bun.spawn(
							[
								process.execPath,
								"--no-env-file",
								path.join(import.meta.dir, "project-race-fixture.ts"),
								JSON.stringify({
									home,
									cwd,
									taskId,
									title: side.title,
									expectedRevision,
									readyFile: side.readyFile,
									releaseFile,
									resultFile: side.resultFile,
								}),
							],
							{ stdout: "pipe", stderr: "pipe" },
						),
					);
				}
				await Promise.all(sides.map(side => waitForFile(side.readyFile)));
				await Bun.write(releaseFile, "go");
				const codes = await Promise.all(
					children.map(async child => {
						const [code] = await Promise.all([
							child.exited,
							new Response(child.stdout).text(),
							new Response(child.stderr).text(),
						]);
						return code;
					}),
				);
				expect(codes).toEqual([0, 0]);
				const results = await Promise.all(
					sides.map(async side => (await Bun.file(side.resultFile).json()) as RaceResult),
				);
				const winners = results.filter(result => result.ok);
				const losers = results.filter(result => !result.ok);
				expect(winners).toHaveLength(1);
				expect(losers).toHaveLength(1);
				const winnerIndex = results.findIndex(result => result.ok);
				const winner = results[winnerIndex]!;
				const loser = losers[0]!;
				const winnerTitle = winner.title;
				if (!winnerTitle) throw new Error("winner did not report its title");
				expect(loser.error?.name).toBe("ProjectStorageError");
				expect(loser.error?.code).toBe("conflict");
				expect(loser.error?.currentRevision).toBe(winner.revision);
				expect(loser.error?.currentTitle).toBe(winnerTitle);
				expect(winnerTitle).toBe(sides[winnerIndex]!.title);
				expect(winner.revision).toBe(expectedRevision + 1);

				const persisted = await store.read();
				expect(persisted.revision).toBe(expectedRevision + 1);
				expect(persisted.tasks[0]?.title).toBe(winnerTitle);

				const refreshed = await store.apply(
					{ type: "update", taskId, title: "刷新后重新编辑" },
					persisted.revision,
				);
				expect(refreshed.tasks[0]?.title).toBe("刷新后重新编辑");
			} finally {
				await Promise.all(
					children.map(async child => {
						if (child.exitCode === null) child.kill();
						await child.exited.catch(() => undefined);
					}),
				);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"A-02 two GUI worker processes: references stay consistent with ordered and concurrent permanent deletes",
	async () => {
		const { root, home, cwd } = await makeRoot("project-race-a02-");
		const options = { home, cwd, demo: true, readyTimeoutMs: HOST_TEST_TIMEOUT };
		const owner = GuiWorkerClient.spawn(options);
		const deleter = GuiWorkerClient.spawn(options);
		try {
			const [owned, deletedScope] = await Promise.all([owner.waitReady(), deleter.waitReady()]);
			const presetId = owned.runtime.presetId;
			const sessionDir = workspaceSessionRoot(home, cwd, presetId).sessionDir;
			await fs.mkdir(sessionDir, { recursive: true });
			const canonicalCwd = await fs.realpath(cwd);

			const meta = (scope: typeof owned.workspace) =>
				({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "project-race",
					target: scope,
				}) as const;
			const ownerMeta = () => meta(owned.workspace);
			const organize = (client: GuiWorkerClient, session: SessionKey, action: SessionOrganizationAction) =>
				client.execute({
					...meta(deletedScope.workspace),
					type: "sessions.organize",
					session,
					action,
				});
			const deleteSession = (session: SessionKey) => organize(deleter, session, { kind: "delete", confirmed: true });

			const seedSession = async (marker: string) => {
				const manager = SessionManager.create(canonicalCwd, sessionDir);
				manager.appendMessage(userMessage(marker, 1));
				await manager.ensureOnDisk();
				const file = manager.getSessionFile();
				const sessionId = manager.getSessionId();
				if (!file) throw new Error("seeded session file missing");
				await manager.close();
				const stateDir = sessionStateDirectory(home, sessionId);
				await fs.mkdir(stateDir, { recursive: true });
				await Bun.write(
					path.join(stateDir, "manifest.json"),
					JSON.stringify({ sessionId, cwd: canonicalCwd, preset: { id: presetId } }),
				);
				const key: SessionKey = { presetId, sessionId };
				const page = await owner.execute({
					...ownerMeta(),
					type: "sessions.read",
					session: key,
				});
				expect(page.ok, page.message).toBe(true);
				const entries = ((page.data as { page?: { entries?: TranscriptEntry[] } } | undefined)?.page?.entries ??
					[]) as TranscriptEntry[];
				const source = entries.find(entry => entry.text.includes(marker));
				if (!source?.sourceId) throw new Error(`seeded message has no sourceId: ${marker}`);
				return {
					key,
					file,
					sourceId: source.sourceId,
					sourceRole: source.role,
					sourceText: source.text,
					sourceAt: source.at,
				};
			};

			const created = await owner.execute({
				...ownerMeta(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "并发关联任务" },
			});
			expect(created.ok, created.message).toBe(true);
			const taskId = (created.data?.project as ProjectSnapshotWire | undefined)?.tasks[0]?.id;
			if (!taskId) throw new Error("fixture task id missing");
			const projectRevision = async () => {
				const read = await owner.execute({ ...ownerMeta(), type: "project.read" });
				expect(read.ok, read.message).toBe(true);
				const project = read.data?.project as ProjectSnapshotWire | undefined;
				if (!project) throw new Error("project revision missing");
				return project.revision;
			};

			const linkSession = (session: SessionKey, expectedRevision: number) =>
				owner.execute({
					...ownerMeta(),
					type: "project.apply",
					expectedRevision,
					command: { type: "linkSession", taskId, session },
				});
			const attachFragment = (session: SessionKey, sourceId: string, expectedRevision: number) =>
				owner.execute({
					...ownerMeta(),
					type: "project.apply",
					expectedRevision,
					command: {
						type: "attachFragment",
						taskId,
						fragment: { session, sourceId },
					},
				});
			const hasReference = (task: ProjectTask, session: SessionKey) =>
				task.sessions.some(link => link.presetId === session.presetId && link.sessionId === session.sessionId) ||
				(task.fragments ?? []).some(
					fragment =>
						fragment.session.presetId === session.presetId && fragment.session.sessionId === session.sessionId,
				) ||
				task.evidence.some(
					evidence =>
						evidence.session?.presetId === session.presetId && evidence.session.sessionId === session.sessionId,
				);

			const linkTarget = await seedSession("链接目标消息");
			const linked = await linkSession(linkTarget.key, await projectRevision());
			expect(linked.ok, linked.message).toBe(true);
			const linkDelete = await deleteSession(linkTarget.key);
			expect(linkDelete.ok).toBe(false);
			expect(linkDelete.message).toContain("关联");
			expect(await Bun.file(linkTarget.file).exists()).toBe(true);

			const fragmentTarget = await seedSession("片段来源消息");
			const attached = await attachFragment(fragmentTarget.key, fragmentTarget.sourceId, await projectRevision());
			expect(attached.ok, attached.message).toBe(true);
			const fragmentDelete = await deleteSession(fragmentTarget.key);
			expect(fragmentDelete.ok).toBe(false);
			expect(fragmentDelete.message).toContain("关联");
			expect(await Bun.file(fragmentTarget.file).exists()).toBe(true);

			const evidenceTarget = await seedSession("证据来源消息");
			const store = await ProjectStore.open(home, cwd);
			const raw = await store.read();
			const rawTask = raw.tasks.find(task => task.id === taskId);
			if (!rawTask) throw new Error("fixture task missing from project file");
			rawTask.evidence.push({
				kind: "agent",
				summary: "并发验证证据",
				at: Date.now(),
				session: evidenceTarget.key,
			});
			raw.revision += 1;
			raw.updatedAt = Date.now();
			await Bun.write(store.file, JSON.stringify(raw, null, 2));
			const readRawProject = async () => {
				const snapshot = await store.read();
				return snapshot.tasks.find(task => task.id === taskId)!;
			};
			const evidenceDelete = await deleteSession(evidenceTarget.key);
			expect(evidenceDelete.ok).toBe(false);
			expect(evidenceDelete.message).toContain("关联");
			expect(await Bun.file(evidenceTarget.file).exists()).toBe(true);

			const afterRefs = await readRawProject();
			expect(hasReference(afterRefs, linkTarget.key)).toBe(true);
			expect(hasReference(afterRefs, fragmentTarget.key)).toBe(true);
			expect(hasReference(afterRefs, evidenceTarget.key)).toBe(true);

			const deleteTarget = await seedSession("先删后关联消息");
			const deleted = await deleteSession(deleteTarget.key);
			expect(deleted.ok, deleted.message).toBe(true);
			expect(await Bun.file(deleteTarget.file).exists()).toBe(false);
			const staleLink = await linkSession(deleteTarget.key, await projectRevision());
			expect(staleLink.ok).toBe(false);
			const staleFragment = await attachFragment(deleteTarget.key, deleteTarget.sourceId, await projectRevision());
			expect(staleFragment.ok).toBe(false);
			const afterDelete = await readRawProject();
			expect(hasReference(afterDelete, deleteTarget.key)).toBe(false);

			const raceTarget = await seedSession("并发顺序未知消息");
			const raceRevision = await projectRevision();
			const [raceLink, raceDelete] = await Promise.all([
				linkSession(raceTarget.key, raceRevision),
				deleteSession(raceTarget.key),
			]);
			const raceProject = await readRawProject();
			const fileExists = await Bun.file(raceTarget.file).exists();
			if (raceLink.ok) {
				expect(raceDelete.ok).toBe(false);
				expect(raceDelete.message).toContain("关联");
				expect(fileExists).toBe(true);
				expect(hasReference(raceProject, raceTarget.key)).toBe(true);
			} else {
				expect(raceDelete.ok).toBe(true);
				expect(fileExists).toBe(false);
				expect(hasReference(raceProject, raceTarget.key)).toBe(false);
			}

			const raceFragmentTarget = await seedSession("并发原文片段消息");
			const raceFragmentRevision = await projectRevision();
			const [raceAttach, raceFragmentDelete] = await Promise.all([
				attachFragment(raceFragmentTarget.key, raceFragmentTarget.sourceId, raceFragmentRevision),
				deleteSession(raceFragmentTarget.key),
			]);
			const raceFragmentProject = await readRawProject();
			const raceFragmentFileExists = await Bun.file(raceFragmentTarget.file).exists();
			const raceFragments = (raceFragmentProject.fragments ?? []).filter(
				fragment =>
					fragment.session.presetId === raceFragmentTarget.key.presetId &&
					fragment.session.sessionId === raceFragmentTarget.key.sessionId,
			);
			if (raceAttach.ok) {
				expect(raceFragmentDelete.ok).toBe(false);
				expect(raceFragmentDelete.message).toContain("关联");
				expect(raceFragmentFileExists).toBe(true);
				expect(raceFragments).toHaveLength(1);
				expect(raceFragments[0]).toMatchObject({
					session: raceFragmentTarget.key,
					sourceId: raceFragmentTarget.sourceId,
					role: raceFragmentTarget.sourceRole,
					at: raceFragmentTarget.sourceAt,
					snippet: raceFragmentTarget.sourceText.trim(),
				});
				const sourcePage = await owner.execute({
					...ownerMeta(),
					type: "sessions.read",
					session: raceFragmentTarget.key,
					sourceId: raceFragmentTarget.sourceId,
				});
				expect(sourcePage.ok, sourcePage.message).toBe(true);
				const sourceEntries = (
					(sourcePage.data as { page?: { entries?: TranscriptEntry[] } } | undefined)?.page?.entries ?? []
				) as TranscriptEntry[];
				expect(
					sourceEntries.some(
						entry =>
							entry.sourceId === raceFragmentTarget.sourceId &&
							entry.text === raceFragmentTarget.sourceText,
					),
				).toBe(true);
			} else {
				expect(raceFragmentDelete.ok).toBe(true);
				expect(raceAttach.message).toContain("会话不存在");
				expect(raceFragmentFileExists).toBe(false);
				expect(raceFragments).toHaveLength(0);
				expect(hasReference(raceFragmentProject, raceFragmentTarget.key)).toBe(false);
			}
		} finally {
			await Promise.all([owner.close(), deleter.close()]);
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT * 2,
);
