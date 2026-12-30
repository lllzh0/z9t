import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { LEGACY_ACCEPTANCE_NOTE } from "@z9t/workflow-ui-protocol";
import { projectProgress } from "../../workflow-web/src/state";
import { applyProjectCommand, projectSummary, ProjectStore } from "../src/project/store";
import type { ProjectSnapshot, ProjectSummary } from "../src/project/types";
import { draftOf, UiStateStore } from "../src/project/ui-state";
import { digest } from "../src/storage";
import { registerWorkspaceMove } from "../src/workspace-moves";

const T0 = 1_700_000_000_000;
const OLD_EVIDENCE_AT = 1_600_000_000_000;

const FROZEN_PROJECT_JSON = `{
  "schemaVersion": 1,
  "projectId": "__PROJECT_ID__",
  "workspace": "__WORKSPACE_JSON__",
  "revision": 26,
  "tasks": [
    {
      "id": "task-legacy-old",
      "title": "旧验收任务",
      "stage": "done",
      "focus": false,
      "acceptance": [
        "旧条件 A"
      ],
      "evidence": [
        {
          "kind": "user",
          "summary": "旧验收通过",
          "at": 1600000000000
        }
      ],
      "sessions": [],
      "createdAt": 1700000001000,
      "updatedAt": 1700000003000,
      "revision": 3
    },
    {
      "id": "task-legacy-unknown",
      "title": "无依据旧任务",
      "stage": "done",
      "focus": false,
      "acceptance": [
        "无依据条件"
      ],
      "evidence": [],
      "sessions": [],
      "createdAt": 1700000004000,
      "updatedAt": 1700000006000,
      "revision": 3
    },
    {
      "number": 3,
      "id": "task-focus-a",
      "title": "聚焦任务 A",
      "stage": "queued",
      "focus": true,
      "acceptance": [
        "条件 A"
      ],
      "evidence": [],
      "sessions": [],
      "createdAt": 1700000007000,
      "updatedAt": 1700000009000,
      "revision": 3,
      "waiting": {
        "kind": "answer",
        "reason": "等待回答"
      }
    },
    {
      "number": 4,
      "id": "task-focus-b",
      "title": "聚焦任务 B",
      "stage": "active",
      "focus": true,
      "acceptance": [
        "条件 B"
      ],
      "evidence": [],
      "sessions": [],
      "createdAt": 1700000010000,
      "updatedAt": 1700000012000,
      "revision": 3
    },
    {
      "number": 5,
      "id": "task-focus-c",
      "title": "聚焦任务 C",
      "stage": "review",
      "focus": true,
      "acceptance": [
        "条件 C"
      ],
      "evidence": [],
      "sessions": [],
      "createdAt": 1700000013000,
      "updatedAt": 1700000015000,
      "revision": 3
    },
    {
      "number": 6,
      "id": "task-cancelled",
      "title": "取消后重开任务",
      "stage": "queued",
      "focus": false,
      "acceptance": [],
      "evidence": [],
      "sessions": [],
      "createdAt": 1700000016000,
      "updatedAt": 1700000019000,
      "revision": 4,
      "cancellationHistory": [
        {
          "reason": "第一次误取消",
          "at": 1700000018000,
          "reopenedAt": 1700000019000
        }
      ]
    },
    {
      "number": 7,
      "id": "task-archived",
      "title": "归档与跨预设任务",
      "stage": "active",
      "focus": false,
      "acceptance": [],
      "evidence": [],
      "sessions": [
        {
          "presetId": "default",
          "sessionId": "shared-session",
          "linkedAt": 1700000021000
        },
        {
          "presetId": "research",
          "sessionId": "shared-session",
          "linkedAt": 1700000022000
        }
      ],
      "createdAt": 1700000020000,
      "updatedAt": 1700000026000,
      "revision": 7,
      "fragments": [
        {
          "sourceId": "msg-shared",
          "session": {
            "presetId": "research",
            "sessionId": "shared-session"
          },
          "role": "assistant",
          "snippet": "原文片段二",
          "at": 1600000000050
        },
        {
          "sourceId": "msg-shared",
          "session": {
            "presetId": "default",
            "sessionId": "shared-session"
          },
          "role": "user",
          "snippet": "原文片段一",
          "at": 1600000000100
        }
      ],
      "archivedAt": 1700000026000
    }
  ],
  "updatedAt": 1700000026000
}
`;

const FROZEN_UI_JSON = `{
  "schemaVersion": 1,
  "revision": 1,
  "view": {},
  "drafts": [
    {
      "key": {
        "presetId": "default",
        "sessionId": "shared-session",
        "channelId": "main"
      },
      "text": "未发送草稿：默认预设",
      "updatedAt": 1700000027000
    },
    {
      "key": {
        "presetId": "research",
        "sessionId": "shared-session",
        "channelId": "main"
      },
      "text": "未发送草稿：研究预设",
      "updatedAt": 1700000027000
    },
    {
      "key": {
        "presetId": "default",
        "sessionId": "shared-session",
        "channelId": "sidechat"
      },
      "text": "未发送草稿：侧聊频道",
      "updatedAt": 1700000027000
    }
  ],
  "updatedAt": 1700000027000
}
`;

function frozenProjectText(projectId: string, workspace: string): string {
	return FROZEN_PROJECT_JSON.replace("__PROJECT_ID__", projectId).replace(
		"__WORKSPACE_JSON__",
		JSON.stringify(workspace).slice(1, -1),
	);
}

async function frozenFixture(): Promise<{
	root: string;
	home: string;
	workspace: string;
	store: ProjectStore;
	ui: UiStateStore;
	projectText: string;
}> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-compatibility-"));
	const home = path.join(root, "home");
	const created = path.join(root, "workspace");
	await fs.mkdir(created, { recursive: true });
	const workspace = await fs.realpath(created);
	const store = await ProjectStore.open(home, workspace);
	const projectText = frozenProjectText(store.projectId, workspace);
	await Bun.write(store.file, projectText);
	await Bun.write(path.join(store.dir, "ui.json"), FROZEN_UI_JSON);
	return { root, home, workspace, store, ui: await UiStateStore.open(home, workspace), projectText };
}

function projectWire(snapshot: ProjectSnapshot) {
	return {
		v: 1 as const,
		projectId: snapshot.projectId,
		workspace: snapshot.workspace,
		revision: snapshot.revision,
		updatedAt: snapshot.updatedAt,
		tasks: snapshot.tasks.map(task => ({
			id: task.id,
			number: task.number,
			title: task.title,
			...(task.description === undefined ? {} : { description: task.description }),
			...(task.nextStep === undefined ? {} : { nextStep: task.nextStep }),
			stage: task.stage,
			focused: task.focus,
			acceptance: task.acceptance,
			evidence: task.evidence,
			sessions: task.sessions.map(({ presetId, sessionId }) => ({ presetId, sessionId })),
			...(task.waiting ? { waiting: task.waiting } : {}),
			...(task.acceptances?.length ? { acceptances: task.acceptances } : {}),
			...(task.cancelled ? { cancelled: task.cancelled } : {}),
			...(task.cancellationHistory?.length ? { cancellationHistory: task.cancellationHistory } : {}),
			...(task.archivedAt === undefined ? {} : { archivedAt: task.archivedAt }),
			updatedAt: task.updatedAt,
			revision: task.revision,
		})),
	};
}

test("the frozen v1 sample reads back with its recorded identity, versions and summary without rewriting files", async () => {
	const f = await frozenFixture();
	try {
		const snapshot = await f.store.read();
		expect(f.store.projectId).toMatch(/^[0-9a-f]{64}$/);
		expect(f.store.projectId).toBe(digest(f.workspace));
		expect(f.store.dir).toBe(path.join(f.home, "projects", f.store.projectId));
		expect(f.store.file).toBe(path.join(f.store.dir, "project.json"));
		expect(await f.store.exists()).toBe(true);
		expect(snapshot).toMatchObject({
			schemaVersion: 1,
			projectId: f.store.projectId,
			workspace: f.workspace,
			revision: 26,
			updatedAt: T0 + 26000,
		});
		expect(
			snapshot.tasks.map(task => ({
				id: task.id,
				number: task.number,
				revision: task.revision,
				stage: task.stage,
				focus: task.focus,
			})),
		).toEqual([
			{ id: "task-legacy-old", number: 1, revision: 3, stage: "done", focus: false },
			{ id: "task-legacy-unknown", number: 2, revision: 3, stage: "done", focus: false },
			{ id: "task-focus-a", number: 3, revision: 3, stage: "queued", focus: true },
			{ id: "task-focus-b", number: 4, revision: 3, stage: "active", focus: true },
			{ id: "task-focus-c", number: 5, revision: 3, stage: "review", focus: true },
			{ id: "task-cancelled", number: 6, revision: 4, stage: "queued", focus: false },
			{ id: "task-archived", number: 7, revision: 7, stage: "active", focus: false },
		]);

		const raw = JSON.parse(await Bun.file(f.store.file).text()) as {
			schemaVersion: number;
			tasks: { id: string; number?: number; acceptances?: unknown }[];
		};
		expect(raw.schemaVersion).toBe(1);
		expect(raw.tasks[0]).not.toHaveProperty("number");
		expect(raw.tasks[0]).not.toHaveProperty("acceptances");
		expect(raw.tasks[1]).not.toHaveProperty("number");
		expect(raw.tasks[1]).not.toHaveProperty("acceptances");
		expect(raw.tasks.slice(2).map(task => task.number)).toEqual([3, 4, 5, 6, 7]);

		expect(snapshot.tasks[0]).toMatchObject({
			acceptance: ["旧条件 A"],
			evidence: [{ kind: "user", summary: "旧验收通过", at: OLD_EVIDENCE_AT }],
		});
		expect(snapshot.tasks[0]).not.toHaveProperty("acceptances");
		expect(snapshot.tasks[1]).toMatchObject({ acceptance: ["无依据条件"], evidence: [] });
		expect(snapshot.tasks[1]).not.toHaveProperty("acceptances");
		expect(snapshot.tasks[2]).toMatchObject({
			stage: "queued",
			focus: true,
			waiting: { kind: "answer", reason: "等待回答" },
		});
		expect(snapshot.tasks[5]).toMatchObject({
			stage: "queued",
			cancellationHistory: [{ reason: "第一次误取消", at: T0 + 18000, reopenedAt: T0 + 19000 }],
		});
		expect(snapshot.tasks[5]).not.toHaveProperty("cancelled");
		expect(snapshot.tasks[6]).toMatchObject({
			archivedAt: T0 + 26000,
			focus: false,
			sessions: [
				{ presetId: "default", sessionId: "shared-session", linkedAt: T0 + 21000 },
				{ presetId: "research", sessionId: "shared-session", linkedAt: T0 + 22000 },
			],
			fragments: [
				{
					sourceId: "msg-shared",
					session: { presetId: "research", sessionId: "shared-session" },
					role: "assistant",
					snippet: "原文片段二",
					at: OLD_EVIDENCE_AT + 50,
				},
				{
					sourceId: "msg-shared",
					session: { presetId: "default", sessionId: "shared-session" },
					role: "user",
					snippet: "原文片段一",
					at: OLD_EVIDENCE_AT + 100,
				},
			],
		});

		const summary: ProjectSummary = { total: 6, done: 2, focused: 3, waiting: 2, waitingKinds: ["answer"] };
		expect(projectSummary(snapshot)).toEqual(summary);
		expect(projectProgress(projectWire(snapshot))).toEqual(summary);

		expect((await fs.readdir(f.store.dir)).sort()).toEqual(["project.json", "ui.json"]);
		expect(await fs.readdir(path.join(f.home, "projects"))).toEqual([f.store.projectId]);
		expect(await Bun.file(f.store.file).text()).toBe(f.projectText);
		expect(await Bun.file(path.join(f.store.dir, "ui.json")).text()).toBe(FROZEN_UI_JSON);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("a missing project file reads as an empty versioned snapshot without creating project files", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-compatibility-empty-"));
	try {
		const home = path.join(root, "home");
		const created = path.join(root, "workspace");
		await fs.mkdir(created, { recursive: true });
		const workspace = await fs.realpath(created);
		const store = await ProjectStore.open(home, workspace);
		const ui = await UiStateStore.open(home, workspace);
		expect(store.projectId).toBe(digest(workspace));
		expect(store.dir).toBe(path.join(home, "projects", store.projectId));
		expect(ui.dir).toBe(store.dir);
		expect(await store.exists()).toBe(false);
		expect(await store.read()).toEqual({
			schemaVersion: 1,
			projectId: store.projectId,
			workspace,
			revision: 0,
			tasks: [],
			updatedAt: 0,
		});
		expect(await ui.read()).toEqual({ schemaVersion: 1, revision: 0, view: {}, drafts: [], updatedAt: 0 });
		await expect(fs.stat(store.dir)).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("corrupt JSON is preserved while unsupported schema versions reject reads and writes without overwriting", async () => {
	const corruptRoot = await fs.mkdtemp(path.join(os.tmpdir(), "project-compatibility-corrupt-"));
	const versionRoot = await fs.mkdtemp(path.join(os.tmpdir(), "project-compatibility-version-"));
	try {
		const corruptWorkspace = path.join(corruptRoot, "workspace");
		await fs.mkdir(corruptWorkspace, { recursive: true });
		const corruptStore = await ProjectStore.open(path.join(corruptRoot, "home"), await fs.realpath(corruptWorkspace));
		await fs.mkdir(corruptStore.dir, { recursive: true });
		const corruptText = '{"schemaVersion":1,"broken":';
		await Bun.write(corruptStore.file, corruptText);
		await expect(corruptStore.read()).rejects.toMatchObject({
			code: "corrupt",
			preservedPath: expect.any(String),
		});
		await expect(corruptStore.apply({ type: "create", title: "不会写入" }, 0)).rejects.toMatchObject({
			code: "corrupt",
		});
		await expect(corruptStore.read()).rejects.toMatchObject({ code: "corrupt" });
		const preserved = (await fs.readdir(corruptStore.dir)).filter(name => name.includes(".corrupt-"));
		expect(preserved).toHaveLength(1);
		expect(await Bun.file(path.join(corruptStore.dir, preserved[0]!)).text()).toBe(corruptText);
		expect(await Bun.file(corruptStore.file).text()).toBe(corruptText);

		const versionWorkspace = path.join(versionRoot, "workspace");
		await fs.mkdir(versionWorkspace, { recursive: true });
		const canonicalVersionWorkspace = await fs.realpath(versionWorkspace);
		const versionStore = await ProjectStore.open(path.join(versionRoot, "home"), canonicalVersionWorkspace);
		await fs.mkdir(versionStore.dir, { recursive: true });
		const versionText = `${JSON.stringify(
			{
				schemaVersion: 2,
				projectId: versionStore.projectId,
				workspace: canonicalVersionWorkspace,
				revision: 3,
				updatedAt: 1,
				tasks: [],
			},
			null,
			2,
		)}\n`;
		await Bun.write(versionStore.file, versionText);
		await expect(versionStore.read()).rejects.toMatchObject({ code: "invalid" });
		await expect(versionStore.apply({ type: "create", title: "不会写入" }, 3)).rejects.toMatchObject({
			code: "invalid",
		});
		expect(await Bun.file(versionStore.file).text()).toBe(versionText);
		expect((await fs.readdir(versionStore.dir)).some(name => name.includes(".corrupt-"))).toBe(false);
	} finally {
		await fs.rm(corruptRoot, { recursive: true, force: true });
		await fs.rm(versionRoot, { recursive: true, force: true });
	}
});

test("legacy acceptance backfill keeps old timestamps and marks unknown time and evidence instead of today", async () => {
	const f = await frozenFixture();
	try {
		const snapshot = await f.store.read();
		const reopenedAt = T0 + 100_000;
		const oldReopened = applyProjectCommand(snapshot, { type: "reopen", taskId: "task-legacy-old" }, reopenedAt);
		expect(oldReopened.revision).toBe(27);
		expect(oldReopened.updatedAt).toBe(reopenedAt);
		expect(oldReopened.tasks[0]).toMatchObject({
			stage: "review",
			revision: 4,
			updatedAt: reopenedAt,
			acceptances: [
				{
					version: 1,
					at: OLD_EVIDENCE_AT,
					criteria: ["旧条件 A"],
					evidence: "旧验收通过",
					legacy: true,
				},
			],
		});
		expect(oldReopened.tasks[0]?.acceptances?.[0]).not.toHaveProperty("atUnknown");

		const unknownReopened = applyProjectCommand(
			snapshot,
			{ type: "reopen", taskId: "task-legacy-unknown" },
			reopenedAt,
		);
		expect(unknownReopened.tasks[1]).toMatchObject({
			stage: "review",
			revision: 4,
			updatedAt: reopenedAt,
			acceptances: [
				{
					version: 1,
					at: T0 + 6000,
					criteria: ["无依据条件"],
					evidence: LEGACY_ACCEPTANCE_NOTE,
					legacy: true,
					atUnknown: true,
				},
			],
		});
		expect(unknownReopened.tasks[1]?.acceptances?.[0]?.at).not.toBe(reopenedAt);
		expect(snapshot.revision).toBe(26);
		expect(snapshot.tasks[0]).not.toHaveProperty("acceptances");
		expect(snapshot.tasks[1]).not.toHaveProperty("acceptances");
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("commands continue numbering and keep snapshot and task versions without mutating input", async () => {
	const f = await frozenFixture();
	try {
		const snapshot = await f.store.read();
		await expect(
			f.store.apply({ type: "focus", taskId: "task-cancelled", focus: true }, snapshot.revision),
		).rejects.toMatchObject({ code: "invalid" });
		expect(await f.store.read()).toEqual(snapshot);

		const before = structuredClone(snapshot);
		const createdAt = T0 + 120_000;
		const next = applyProjectCommand(
			snapshot,
			{ type: "create", title: "第四项新任务", acceptance: ["条件 D"] },
			createdAt,
		);
		expect(snapshot).toEqual(before);
		expect(next.revision).toBe(27);
		expect(next.updatedAt).toBe(createdAt);
		expect(next.tasks.at(-1)).toMatchObject({
			number: 8,
			title: "第四项新任务",
			stage: "queued",
			focus: false,
			acceptance: ["条件 D"],
			revision: 1,
			createdAt,
			updatedAt: createdAt,
		});
		expect(next.tasks.slice(0, -1).map(task => [task.id, task.revision])).toEqual(
			before.tasks.map(task => [task.id, task.revision]),
		);

		const saved = await f.store.apply({ type: "reopen", taskId: "task-legacy-old" }, snapshot.revision);
		expect(saved.revision).toBe(27);
		expect(saved.tasks[0]).toMatchObject({
			number: 1,
			stage: "review",
			revision: 4,
			acceptances: [
				{
					version: 1,
					at: OLD_EVIDENCE_AT,
					criteria: ["旧条件 A"],
					evidence: "旧验收通过",
					legacy: true,
				},
			],
		});
		const reread = await (await ProjectStore.open(f.home, f.workspace)).read();
		expect(reread).toEqual(saved);
		const raw = JSON.parse(await Bun.file(f.store.file).text()) as {
			schemaVersion: number;
			projectId: string;
			workspace: string;
			tasks: { id: string; number?: number; acceptances?: unknown }[];
		};
		expect(raw).toMatchObject({ schemaVersion: 1, projectId: f.store.projectId, workspace: f.workspace });
		expect(raw.tasks.map(task => task.number)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(raw.tasks.find(task => task.id === "task-legacy-unknown")).not.toHaveProperty("acceptances");
		expect(raw.tasks.find(task => task.id === "task-legacy-old")?.acceptances).toEqual([
			{
				version: 1,
				at: OLD_EVIDENCE_AT,
				criteria: ["旧条件 A"],
				evidence: "旧验收通过",
				legacy: true,
			},
		]);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("unsent drafts stay isolated by preset, session and channel and remain usable when the project file is corrupt", async () => {
	const f = await frozenFixture();
	try {
		const state = await f.ui.read();
		expect(f.ui.dir).toBe(f.store.dir);
		expect(state).toMatchObject({ schemaVersion: 1, revision: 1, view: {}, updatedAt: T0 + 27000 });
		const mainDefault = { presetId: "default", sessionId: "shared-session", channelId: "main" };
		const mainResearch = { presetId: "research", sessionId: "shared-session", channelId: "main" };
		const sideDefault = { presetId: "default", sessionId: "shared-session", channelId: "sidechat" };
		expect(draftOf(state, mainDefault)?.text).toBe("未发送草稿：默认预设");
		expect(draftOf(state, mainResearch)?.text).toBe("未发送草稿：研究预设");
		expect(draftOf(state, sideDefault)?.text).toBe("未发送草稿：侧聊频道");
		expect(draftOf(state, { ...mainDefault, presetId: "coding" })).toBeUndefined();
		expect(draftOf(state, { ...mainDefault, sessionId: "other-session" })).toBeUndefined();
		expect(draftOf(state, { ...mainDefault, channelId: "other-channel" })).toBeUndefined();

		const projectText = await Bun.file(f.store.file).text();
		const saved = await f.ui.save(
			{ drafts: [{ key: { ...mainResearch, channelId: "sidechat" }, text: "研究侧聊草稿" }] },
			state.revision,
		);
		expect(saved.revision).toBe(2);
		expect(draftOf(saved, { ...mainResearch, channelId: "sidechat" })?.text).toBe("研究侧聊草稿");
		expect(await Bun.file(f.store.file).text()).toBe(projectText);

		const corruptText = '{"schemaVersion":1,"broken":';
		await Bun.write(f.store.file, corruptText);
		await expect(f.store.read()).rejects.toMatchObject({ code: "corrupt" });
		const reloaded = await (await UiStateStore.open(f.home, f.workspace)).read();
		expect(draftOf(reloaded, sideDefault)?.text).toBe("未发送草稿：侧聊频道");
		const cleaned = await f.ui.save({ drafts: [{ key: sideDefault, text: null }] }, reloaded.revision);
		expect(draftOf(cleaned, sideDefault)).toBeUndefined();
		expect(await Bun.file(f.store.file).text()).toBe(corruptText);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("real, dot-dot and symlink or junction workspace paths share the frozen project directory and drafts", async () => {
	const f = await frozenFixture();
	try {
		const canonicalSnapshot = await f.store.read();
		const real = await ProjectStore.open(f.home, f.workspace);
		expect(real.projectId).toBe(f.store.projectId);
		expect(real.dir).toBe(f.store.dir);
		expect(await real.read()).toEqual(canonicalSnapshot);

		const dotDotPath = `${f.workspace}${path.sep}..${path.sep}${path.basename(f.workspace)}${path.sep}`;
		expect(dotDotPath).toContain(`${path.sep}..${path.sep}`);
		const dotDot = await ProjectStore.open(f.home, dotDotPath);
		expect(dotDot.projectId).toBe(f.store.projectId);
		expect(dotDot.dir).toBe(f.store.dir);
		expect(await dotDot.read()).toEqual(canonicalSnapshot);

		const alias = path.join(f.root, "workspace-alias");
		await fs.symlink(f.workspace, alias, process.platform === "win32" ? "junction" : "dir");
		const linked = await ProjectStore.open(f.home, alias);
		expect(linked.projectId).toBe(f.store.projectId);
		expect(linked.dir).toBe(f.store.dir);
		expect(await linked.read()).toEqual(canonicalSnapshot);
		const linkedUi = await UiStateStore.open(f.home, alias);
		expect(linkedUi.dir).toBe(f.store.dir);
		expect(
			draftOf(await linkedUi.read(), {
				presetId: "default",
				sessionId: "shared-session",
				channelId: "sidechat",
			})?.text,
		).toBe("未发送草稿：侧聊频道");

		expect(await fs.readdir(path.join(f.home, "projects"))).toEqual([f.store.projectId]);
		expect((await fs.readdir(f.store.dir)).sort()).toEqual(["project.json", "ui.json"]);
		expect(await Bun.file(f.store.file).text()).toBe(f.projectText);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("registered move keeps the sample and drafts while a same-named unmigrated directory stays independent", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-compatibility-move-"));
	try {
		const home = path.join(root, "home");
		const previousDir = path.join(root, "old", "work");
		const currentDir = path.join(root, "new", "work");
		const controlDir = path.join(root, "elsewhere", "work");
		await fs.mkdir(previousDir, { recursive: true });
		await fs.mkdir(path.dirname(currentDir), { recursive: true });
		await fs.mkdir(controlDir, { recursive: true });
		const previous = await fs.realpath(previousDir);
		const store = await ProjectStore.open(home, previous);
		const projectText = frozenProjectText(store.projectId, previous);
		await Bun.write(store.file, projectText);
		await Bun.write(path.join(store.dir, "ui.json"), FROZEN_UI_JSON);
		const expectedSnapshot = await store.read();

		await fs.rename(previousDir, currentDir);
		await registerWorkspaceMove(home, previous, currentDir);
		const current = await fs.realpath(currentDir);
		const control = await fs.realpath(controlDir);
		expect(path.basename(control)).toBe(path.basename(current));

		const moved = await ProjectStore.open(home, current);
		expect(moved.projectId).toBe(store.projectId);
		expect(moved.dir).toBe(store.dir);
		expect(await moved.exists()).toBe(true);
		expect(await moved.read()).toEqual({ ...expectedSnapshot, workspace: current });
		const movedUi = await UiStateStore.open(home, current);
		expect(movedUi.dir).toBe(store.dir);
		expect(
			draftOf(await movedUi.read(), {
				presetId: "research",
				sessionId: "shared-session",
				channelId: "main",
			})?.text,
		).toBe("未发送草稿：研究预设");

		const other = await ProjectStore.open(home, control);
		expect(other.projectId).not.toBe(store.projectId);
		expect(other.projectId).toBe(digest(control));
		expect(other.dir).not.toBe(store.dir);
		expect(await other.exists()).toBe(false);
		expect(await other.read()).toEqual({
			schemaVersion: 1,
			projectId: other.projectId,
			workspace: control,
			revision: 0,
			tasks: [],
			updatedAt: 0,
		});
		const otherUi = await UiStateStore.open(home, control);
		expect(await otherUi.read()).toEqual({ schemaVersion: 1, revision: 0, view: {}, drafts: [], updatedAt: 0 });

		expect(await fs.readdir(path.join(home, "projects"))).toEqual([store.projectId]);
		expect(await Bun.file(store.file).text()).toBe(projectText);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a repaired project file can be read again by the same store instance after a corrupt read", async () => {
	const f = await frozenFixture();
	try {
		const original = await f.store.read();
		const corruptText = '{"schemaVersion":1,"broken":';
		await Bun.write(f.store.file, corruptText);
		await expect(f.store.read()).rejects.toMatchObject({ code: "corrupt", preservedPath: expect.any(String) });
		const preserved = (await fs.readdir(f.store.dir)).filter(name => name.includes(".corrupt-"));
		expect(preserved).toHaveLength(1);
		expect(await Bun.file(path.join(f.store.dir, preserved[0]!)).text()).toBe(corruptText);

		await Bun.write(f.store.file, f.projectText);
		expect(await f.store.read()).toEqual(original);
		expect(await Bun.file(f.store.file).text()).toBe(f.projectText);
		expect((await fs.readdir(f.store.dir)).filter(name => name.includes(".corrupt-"))).toHaveLength(1);
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
