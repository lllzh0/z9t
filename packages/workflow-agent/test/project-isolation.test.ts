import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	GUI_PROTOCOL_VERSION,
	type GuiEvent,
	type WorkbenchSettingsWire,
} from "@z9t/workflow-ui-protocol";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { workspaceSessions } from "../src/gui/workspaces";
import { ProjectStore } from "../src/project/store";
import { sessionStateDirectory } from "../src/runtime/session-state";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

function waitForSessions(client: GuiWorkerClient): Promise<void> {
	return new Promise(resolve => {
		const off = client.onEvent((event: GuiEvent) => {
			if (event.type !== "sessions") return;
			off();
			resolve();
		});
	});
}

test(
	"GUI snapshots and sessions remain usable when project.json is corrupt or from an unknown version",
	async () => {
		const f = await fixture();
		let client: GuiWorkerClient | undefined;
		try {
			const project = await ProjectStore.open(f.home, f.cwd);
			await fs.mkdir(project.dir, { recursive: true });
			const projectFile = path.join(project.dir, "project.json");
			const corrupt = "{broken-project-json";
			await Bun.write(projectFile, corrupt);
			client = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				demo: true,
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			const startupSessions = waitForSessions(client);
			const scope = await client.waitReady();
			await startupSessions;
			const base = () =>
				({
					v: GUI_PROTOCOL_VERSION,
					controllerId: "project-isolation",
					target: scope.workspace,
					commandId: Bun.randomUUIDv7(),
				}) as const;
			const preservedCopies = async () =>
				(await fs.readdir(project.dir)).filter(name => name.startsWith("project.json.corrupt-"));
			for (const name of await preservedCopies())
				await fs.rm(path.join(project.dir, name), { force: true });

			const initial = await client.snapshot();
			const copiesAfterSnapshot = await preservedCopies();
			const firstSession = initial.runtime?.session;
			if (!firstSession) throw new Error("工作进程缺少当前会话");
			expect(await Bun.file(projectFile).text()).toBe(corrupt);
			expect(initial.ui?.revision).toBe(0);
			expect(initial.workspace.projectTasks).toBe(true);
			expect(copiesAfterSnapshot.length).toBeGreaterThan(0);

			const explicitCorrupt = await client.execute({ ...base(), type: "project.read" });
			expect(explicitCorrupt.ok).toBe(false);
			expect(explicitCorrupt.code).toBe("corrupt");
			expect(explicitCorrupt.message).toContain("项目文件损坏");

			const savedFirst = await client.execute({
				...base(),
				type: "ui.save",
				expectedRevision: initial.ui?.revision ?? 0,
				update: {
					drafts: [
						{
							key: { ...firstSession, channelId: "main" },
							text: "损坏项目文件时的草稿",
						},
					],
				},
			});
			expect(savedFirst.ok, savedFirst.message).toBe(true);

			const created = await client.execute({ ...base(), type: "sessions.new" });
			expect(created.ok, created.message).toBe(true);
			const afterNew = await client.snapshot();
			const secondSession = afterNew.runtime?.session;
			if (!secondSession) throw new Error("新会话缺少运行时");
			expect(secondSession.sessionId).not.toBe(firstSession.sessionId);
			expect(afterNew.workspace.sessions.some(row => row.key.sessionId === firstSession.sessionId)).toBe(true);
			expect(
				afterNew.ui?.drafts.find(
					entry =>
						entry.key.sessionId === firstSession.sessionId &&
						entry.key.channelId === "main",
				)?.text,
			).toBe("损坏项目文件时的草稿");

			const savedSecond = await client.execute({
				...base(),
				type: "ui.save",
				expectedRevision: afterNew.ui?.revision ?? 0,
				update: {
					drafts: [
						{
							key: { ...secondSession, channelId: "main" },
							text: "另一会话草稿",
						},
					],
				},
			});
			expect(savedSecond.ok, savedSecond.message).toBe(true);

			const activated = await client.execute({
				...base(),
				type: "sessions.activate",
				session: firstSession,
			});
			expect(activated.ok, activated.message).toBe(true);

			const refusedCorruptDelete = await client.execute({
				...base(),
				type: "sessions.organize",
				session: secondSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedCorruptDelete.ok).toBe(false);
			expect(refusedCorruptDelete.code).toBe("corrupt");
			const afterCorruptRefusal = await client.snapshot();
			expect(
				afterCorruptRefusal.workspace.sessions.some(row => row.key.sessionId === secondSession.sessionId),
			).toBe(true);
			expect(
				afterCorruptRefusal.ui?.drafts.some(entry => entry.key.sessionId === secondSession.sessionId),
			).toBe(true);

			const unknownVersion = JSON.stringify({
				schemaVersion: 999,
				projectId: project.projectId,
				workspace: initial.workspace.cwd,
				revision: 0,
				tasks: [],
				updatedAt: 0,
			});
			await Bun.write(projectFile, unknownVersion);
			const beforeUnknownWrite = await client.snapshot();
			expect(
				beforeUnknownWrite.ui?.drafts.some(entry => entry.key.sessionId === firstSession.sessionId),
			).toBe(true);
			expect(
				beforeUnknownWrite.workspace.sessions.some(row => row.key.sessionId === secondSession.sessionId),
			).toBe(true);

			const explicitUnknown = await client.execute({ ...base(), type: "project.read" });
			expect(explicitUnknown.ok).toBe(false);
			expect(explicitUnknown.code).toBe("invalid");
			expect(explicitUnknown.message).toContain("schemaVersion");

			const savedUnknown = await client.execute({
				...base(),
				type: "ui.save",
				expectedRevision: beforeUnknownWrite.ui?.revision ?? 0,
				update: {
					drafts: [
						{
							key: { ...firstSession, channelId: "main" },
							text: "未知版本时仍可写草稿",
						},
					],
				},
			});
			expect(savedUnknown.ok, savedUnknown.message).toBe(true);

			const createdUnknown = await client.execute({ ...base(), type: "sessions.new" });
			expect(createdUnknown.ok, createdUnknown.message).toBe(true);
			const afterUnknownNew = await client.snapshot();
			const thirdSession = afterUnknownNew.runtime?.session;
			if (!thirdSession) throw new Error("未知版本下的新会话缺少运行时");
			expect(thirdSession.sessionId).not.toBe(firstSession.sessionId);
			expect(
				afterUnknownNew.ui?.drafts.find(
					entry =>
						entry.key.sessionId === firstSession.sessionId &&
						entry.key.channelId === "main",
				)?.text,
			).toBe("未知版本时仍可写草稿");

			const refusedUnknownDelete = await client.execute({
				...base(),
				type: "sessions.organize",
				session: firstSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedUnknownDelete.ok).toBe(false);
			expect(refusedUnknownDelete.code).toBe("invalid");
			const afterUnknownRefusal = await client.snapshot();
			expect(
				afterUnknownRefusal.workspace.sessions.some(row => row.key.sessionId === firstSession.sessionId),
			).toBe(true);
			expect(await Bun.file(projectFile).text()).toBe(unknownVersion);
		} finally {
			await client?.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"disabling project tasks applies live and after restart without reading project.json, while drafts and deletion checks stay active",
	async () => {
		const f = await fixture();
		let client: GuiWorkerClient | undefined;
		try {
			const project = await ProjectStore.open(f.home, f.cwd);
			await fs.mkdir(project.dir, { recursive: true });
			const projectFile = path.join(project.dir, "project.json");
			const corrupt = "{disabled-project-json";
			await Bun.write(projectFile, corrupt);
			const preservedCopies = async () =>
				(await fs.readdir(project.dir)).filter(name => name.startsWith("project.json.corrupt-"));
			const spawn = () => {
				const next = GuiWorkerClient.spawn({
					home: f.home,
					cwd: f.cwd,
					demo: true,
					readyTimeoutMs: HOST_TEST_TIMEOUT,
				});
				client = next;
				return next;
			};
			const base = (scope: { kind: "workspace"; projectId: string }) => () =>
				({
					v: GUI_PROTOCOL_VERSION,
					controllerId: "project-isolation-disabled",
					target: scope,
					commandId: Bun.randomUUIDv7(),
				}) as const;

			let worker = spawn();
			let sessionsEvent = waitForSessions(worker);
			let scope = await worker.waitReady();
			await sessionsEvent;
			for (const name of await preservedCopies())
				await fs.rm(path.join(project.dir, name), { force: true });

			const readSettings = await worker.execute({
				...base(scope.workspace)(),
				type: "settings.read",
			});
			expect(readSettings.ok, readSettings.message).toBe(true);
			const settings = readSettings.data?.settings as WorkbenchSettingsWire | undefined;
			if (!settings) throw new Error("settings.read 缺少设置");
			expect(settings.projectTasks).toBe(true);
			const savedSettings = await worker.execute({
				...base(scope.workspace)(),
				type: "settings.save",
				revision: settings.revision,
				values: {
					approval: settings.approval,
					searchLimit: settings.searchLimit,
					answerUi: settings.answerUi,
					projectTasks: false,
				},
			});
			expect(savedSettings.ok, savedSettings.message).toBe(true);
			expect((savedSettings.data?.settings as WorkbenchSettingsWire | undefined)?.projectTasks).toBe(false);

			const staleSettings = await worker.execute({
				...base(scope.workspace)(),
				type: "settings.save",
				revision: settings.revision,
				values: {
					approval: settings.approval,
					searchLimit: settings.searchLimit,
					projectTasks: true,
				},
			});
			expect(staleSettings.ok).toBe(false);
			expect(staleSettings.code).toBe("conflict");

			const liveSnapshot = await worker.snapshot();
			expect(liveSnapshot.workspace.projectTasks).toBe(false);
			expect(liveSnapshot.project).toBeUndefined();
			expect(await Bun.file(projectFile).text()).toBe(corrupt);
			expect(await preservedCopies()).toEqual([]);

			await worker.close();
			client = undefined;

			worker = spawn();
			sessionsEvent = waitForSessions(worker);
			scope = await worker.waitReady();
			await sessionsEvent;
			const restarted = await worker.snapshot();
			expect(restarted.workspace.projectTasks).toBe(false);
			expect(restarted.project).toBeUndefined();
			expect(await Bun.file(projectFile).text()).toBe(corrupt);
			expect(await preservedCopies()).toEqual([]);

			const firstSession = restarted.runtime?.session;
			if (!firstSession) throw new Error("关闭任务后缺少当前会话");
			const savedDraft = await worker.execute({
				...base(scope.workspace)(),
				type: "ui.save",
				expectedRevision: restarted.ui?.revision ?? 0,
				update: {
					drafts: [{ key: { ...firstSession, channelId: "main" }, text: "关闭任务后的草稿" }],
				},
			});
			expect(savedDraft.ok, savedDraft.message).toBe(true);
			const listed = await worker.execute({ ...base(scope.workspace)(), type: "sessions.list" });
			expect(listed.ok, listed.message).toBe(true);
			expect((await workspaceSessions(f.home, f.cwd)).length).toBeGreaterThan(0);
			expect(await preservedCopies()).toEqual([]);

			const created = await worker.execute({ ...base(scope.workspace)(), type: "sessions.new" });
			expect(created.ok, created.message).toBe(true);
			const afterNew = await worker.snapshot();
			const secondSession = afterNew.runtime?.session;
			if (!secondSession) throw new Error("关闭任务后的新会话缺少运行时");
			expect(
				afterNew.ui?.drafts.find(
					entry => entry.key.sessionId === firstSession.sessionId && entry.key.channelId === "main",
				)?.text,
			).toBe("关闭任务后的草稿");

			const refusedCreate = await worker.execute({
				...base(scope.workspace)(),
				type: "project.apply",
				expectedRevision: 0,
				command: { type: "create", title: "关闭时不应写入" },
			});
			expect(refusedCreate.ok).toBe(false);
			expect(refusedCreate.message).toContain("项目任务已关闭");
			const refusedRead = await worker.execute({ ...base(scope.workspace)(), type: "project.read" });
			expect(refusedRead.ok).toBe(false);
			expect(refusedRead.message).toContain("项目任务已关闭");
			expect(await Bun.file(projectFile).text()).toBe(corrupt);
			expect(await preservedCopies()).toEqual([]);

			const referencedTask = JSON.stringify({
				schemaVersion: 1,
				projectId: project.projectId,
				workspace: restarted.workspace.cwd,
				revision: 0,
				updatedAt: 1,
				tasks: [
					{
						id: "task-reference",
						number: 1,
						title: "引用会话",
						stage: "queued",
						focus: false,
						acceptance: [],
						evidence: [],
						sessions: [{ ...firstSession, linkedAt: 1 }],
						createdAt: 1,
						updatedAt: 1,
						revision: 1,
					},
				],
			});
			await Bun.write(projectFile, referencedTask);
			const refusedReference = await worker.execute({
				...base(scope.workspace)(),
				type: "sessions.organize",
				session: firstSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedReference.ok).toBe(false);
			expect(refusedReference.message).toContain("关联");
			expect(await Bun.file(projectFile).text()).toBe(referencedTask);

			const emptyProject = JSON.stringify({
				schemaVersion: 1,
				projectId: project.projectId,
				workspace: restarted.workspace.cwd,
				revision: 0,
				updatedAt: 1,
				tasks: [],
			});
			await Bun.write(projectFile, emptyProject);
			const scopeKey = `${project.projectId}\u0000${firstSession.presetId}\u0000${firstSession.sessionId}`;
			const pausedDir = sessionStateDirectory(f.home, firstSession.sessionId);
			await fs.mkdir(pausedDir, { recursive: true });
			await Bun.write(
				path.join(pausedDir, "paused-messages.json"),
				JSON.stringify({
					version: 1,
					projectId: project.projectId,
					presetId: firstSession.presetId,
					sessionId: firstSession.sessionId,
					savedAt: Date.now(),
					entries: [
						{
							id: "pause-1",
							text: "暂停中的消息",
							queue: "followUp",
							pausedAt: Date.now(),
							sessionKey: scopeKey,
						},
					],
				}),
			);
			const refusedPaused = await worker.execute({
				...base(scope.workspace)(),
				type: "sessions.organize",
				session: firstSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedPaused.ok).toBe(false);
			expect(refusedPaused.message).toContain("暂停");

			await Bun.write(projectFile, corrupt);
			const refusedCorruptDelete = await worker.execute({
				...base(scope.workspace)(),
				type: "sessions.organize",
				session: firstSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedCorruptDelete.ok).toBe(false);
			expect(refusedCorruptDelete.code).toBe("corrupt");

			const unknownVersion = JSON.stringify({
				schemaVersion: 999,
				projectId: project.projectId,
				workspace: restarted.workspace.cwd,
				revision: 0,
				tasks: [],
				updatedAt: 0,
			});
			await Bun.write(projectFile, unknownVersion);
			const refusedUnknownDelete = await worker.execute({
				...base(scope.workspace)(),
				type: "sessions.organize",
				session: firstSession,
				action: { kind: "delete", confirmed: true },
			});
			expect(refusedUnknownDelete.ok).toBe(false);
			expect(refusedUnknownDelete.code).toBe("invalid");
			expect(await Bun.file(projectFile).text()).toBe(unknownVersion);
			expect(secondSession.sessionId).not.toBe(firstSession.sessionId);
		} finally {
			await client?.close();
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);
