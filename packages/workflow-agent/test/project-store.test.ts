import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectStore, projectSummary } from "../src/project/store";
import type { ProjectCommand, ProjectSnapshot } from "../src/project/types";

async function fixture(): Promise<{ home: string; workspace: string; store: ProjectStore; root: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-store-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	await fs.mkdir(workspace, { recursive: true });
	return { root, home, workspace, store: await ProjectStore.open(home, workspace) };
}

async function created(store: ProjectStore, title: string): Promise<ProjectSnapshot> {
	return store.apply({ type: "create", title }, (await store.read()).revision);
}

test("a missing project file reads as an empty versioned snapshot", async () => {
	const { root, store } = await fixture();
	try {
		const snapshot = await store.read();
		expect(snapshot).toMatchObject({ schemaVersion: 1, revision: 0, tasks: [] });
		expect(snapshot.projectId).toMatch(/^[0-9a-f]{64}$/);
		expect(store.dir).toBe(path.join(root, "home", "projects", snapshot.projectId));
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("accepting a focused task frees a slot for another unfinished task", async () => {
	const { root, store } = await fixture();
	try {
		const first = await created(store, "第一项");
		const taskId = first.tasks[0]!.id;
		let next = await store.apply({ type: "focus", taskId, focus: true }, first.revision);
		for (const title of ["第二项", "第三项"]) {
			next = await created(store, title);
			next = await store.apply({ type: "focus", taskId: next.tasks.at(-1)!.id, focus: true }, next.revision);
		}
		next = await store.apply({ type: "accept", taskId, evidence: { kind: "user", summary: "通过" } }, next.revision);
		expect(next.tasks[0]).toMatchObject({ stage: "done", focus: false });
		next = await created(store, "第四项");
		const fourth = next.tasks.at(-1)!.id;
		const updated = await store.apply({ type: "focus", taskId: fourth, focus: true }, next.revision);
		expect(updated.tasks.filter(task => task.focus).map(task => task.title)).toEqual(["第二项", "第三项", "第四项"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("tasks get a stable id and only a human acceptance with evidence marks them done", async () => {
	const { root, store } = await fixture();
	try {
		const create = await created(store, " 接入登录 ");
		const taskId = create.tasks[0]!.id;
		expect(create.tasks[0]).toMatchObject({ title: "接入登录", stage: "queued", focus: false, revision: 1 });

		const active = await store.apply({ type: "stage", taskId, stage: "active" }, create.revision);
		expect(active.tasks[0]?.stage).toBe("active");
		expect(active.tasks[0]?.id).toBe(taskId);

		await expect(
			store.apply({ type: "accept", taskId, evidence: { kind: "user", summary: "  " } }, active.revision),
		).rejects.toMatchObject({ code: "invalid" });
		await expect(
			store.apply(
				{
					type: "accept",
					taskId,
					evidence: { kind: "agent", summary: "模型说完成了" },
				} as unknown as ProjectCommand,
				active.revision,
			),
		).rejects.toMatchObject({ code: "invalid" });

		const accepted = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "用户确认通过" } },
			active.revision,
		);
		expect(accepted.tasks[0]?.stage).toBe("done");
		expect(accepted.tasks[0]?.evidence).toEqual([{ kind: "user", summary: "用户确认通过", at: expect.any(Number) }]);
		expect(projectSummary(accepted)).toMatchObject({ total: 1, done: 1 });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a fourth focus entry is rejected and leaves the stored snapshot unchanged", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.read();
		for (let index = 0; index < 4; index++) snapshot = await created(store, `任务 ${index}`);
		for (let index = 0; index < 3; index++)
			snapshot = await store.apply(
				{ type: "focus", taskId: snapshot.tasks[index]!.id, focus: true },
				snapshot.revision,
			);
		const before = snapshot.revision;
		await expect(
			store.apply({ type: "focus", taskId: snapshot.tasks[3]!.id, focus: true }, snapshot.revision),
		).rejects.toMatchObject({ code: "invalid" });
		const reread = await store.read();
		expect(reread.revision).toBe(before);
		expect(reread.tasks.filter(task => task.focus)).toHaveLength(3);
		expect(projectSummary(reread).focused).toBe(3);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("session links keep the task id, deduplicate and allow other presets", async () => {
	const { root, store } = await fixture();
	try {
		const create = await created(store, "跨会话任务");
		const taskId = create.tasks[0]!.id;
		const linked = await store.apply(
			{
				type: "linkSession",
				taskId,
				session: { presetId: "default", sessionId: "session-1" },
			},
			create.revision,
		);
		const again = await store.apply(
			{
				type: "linkSession",
				taskId,
				session: { presetId: "default", sessionId: "session-1" },
			},
			linked.revision,
		);
		expect(again.tasks[0]?.sessions).toHaveLength(1);
		const otherPreset = await store.apply(
			{ type: "linkSession", taskId, session: { presetId: "coding", sessionId: "session-2" } },
			again.revision,
		);
		expect(otherPreset.tasks[0]?.id).toBe(taskId);
		expect(otherPreset.tasks[0]?.sessions.map(link => link.presetId)).toEqual(["default", "coding"]);
		const unlinked = await store.apply(
			{ type: "unlinkSession", taskId, session: { presetId: "default", sessionId: "session-1" } },
			otherPreset.revision,
		);
		expect(unlinked.tasks[0]?.sessions.map(link => link.sessionId)).toEqual(["session-2"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a stale expectedRevision conflicts without overwriting the newer snapshot", async () => {
	const { root, workspace, store } = await fixture();
	try {
		const first = await created(store, "任务 A");
		const second = await ProjectStore.open(path.join(root, "home"), workspace);
		await expect(second.apply({ type: "create", title: "任务 B" }, first.revision - 1)).rejects.toMatchObject({
			code: "conflict",
			current: { revision: 1 },
		});
		const reread = await store.read();
		expect(reread.tasks.map(task => task.title)).toEqual(["任务 A"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a corrupt project file is preserved and blocks writes instead of being cleared", async () => {
	const { root, store } = await fixture();
	try {
		const file = path.join(store.dir, "project.json");
		await Bun.write(file, "{not json");
		await expect(store.read()).rejects.toMatchObject({ code: "corrupt", preservedPath: expect.any(String) });
		await expect(store.apply({ type: "create", title: "x" }, 0)).rejects.toMatchObject({ code: "corrupt" });
		expect(await Bun.file(file).text()).toBe("{not json");
		expect(await Bun.file(`${file}`).text()).toBe("{not json");
		const preserved = (await fs.readdir(store.dir)).filter(name => name.includes(".corrupt-"));
		expect(preserved).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("canonical workspace paths share one project directory", async () => {
	const { root, store } = await fixture();
	try {
		const messy = path.join(root, "workspace", "..", "workspace") + path.sep;
		const other = await ProjectStore.open(path.join(root, "home"), messy);
		expect(other.projectId).toBe(store.projectId);
		expect(other.dir).toBe(store.dir);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("legacy task records get stable numbers and new tasks continue that sequence", async () => {
	const { root, store, workspace } = await fixture();
	try {
		await fs.mkdir(store.dir, { recursive: true });
		await fs.writeFile(
			path.join(store.dir, "project.json"),
			JSON.stringify({
				schemaVersion: 1,
				projectId: store.projectId,
				workspace,
				revision: 1,
				updatedAt: 1,
				tasks: [
					{
						id: "legacy-id",
						title: "旧任务",
						stage: "queued",
						focus: false,
						acceptance: [],
						evidence: [],
						sessions: [],
						createdAt: 1,
						updatedAt: 1,
						revision: 1,
					},
				],
			}),
		);
		expect((await store.read()).tasks[0]).toMatchObject({ id: "legacy-id", number: 1 });
		await created(store, "新任务");
		expect((await store.read()).tasks.map(task => task.number)).toEqual([1, 2]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a task persists nonconsecutive fragments once and removing one preserves the rest", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await created(store, "回看需求和测试");
		const taskId = snapshot.tasks[0]!.id;
		const session = { presetId: "default", sessionId: "session" };
		const later = { session, sourceId: "c", at: 30, role: "assistant" as const, snippet: "测试通过" };
		const earlier = { session, sourceId: "a", at: 10, role: "user" as const, snippet: "需求" };
		for (const fragment of [later, earlier, earlier]) {
			snapshot = await store.apply({ type: "attachFragment", taskId, fragment }, snapshot.revision);
		}
		expect((await store.read()).tasks[0]?.fragments).toEqual([earlier, later]);
		snapshot = await store.apply({ type: "detachFragment", taskId, fragment: earlier }, snapshot.revision);
		expect((await store.read()).tasks[0]?.fragments).toEqual([later]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a task next step survives reopening, remains on unrelated edits, and can be cleared", async () => {
	const { root, home, workspace, store } = await fixture();
	try {
		const legacy = await created(store, "旧任务");
		const legacyId = legacy.tasks[0]!.id;
		expect(legacy.tasks[0]).not.toHaveProperty("nextStep");
		const withNextStep = await store.apply(
			{ type: "create", title: "XY 标注", nextStep: "  先人工标注边界题  " },
			legacy.revision,
		);
		const taskId = withNextStep.tasks[1]!.id;
		const reopened = await ProjectStore.open(home, workspace);
		expect((await reopened.read()).tasks[0]).not.toHaveProperty("nextStep");
		expect((await reopened.read()).tasks[1]?.nextStep).toBe("先人工标注边界题");
		const edited = await reopened.apply(
			{ type: "update", taskId, description: "留出集不混训" },
			withNextStep.revision,
		);
		expect(edited.tasks[1]?.nextStep).toBe("先人工标注边界题");
		const cleared = await reopened.apply({ type: "update", taskId, nextStep: "" }, edited.revision);
		expect(cleared.tasks[1]).not.toHaveProperty("nextStep");
		expect((await reopened.read()).tasks[1]).not.toHaveProperty("nextStep");
		await expect(
			reopened.apply({ type: "update", taskId: legacyId, nextStep: "长".repeat(241) }, cleared.revision),
		).rejects.toMatchObject({ code: "invalid" });
		expect((await reopened.read()).revision).toBe(cleared.revision);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("starting a pending task links its session without marking it active", async () => {
	const { root, store } = await fixture();
	try {
		const before = await created(store, "SCP 核对实际请求");
		const taskId = before.tasks[0]!.id;
		const session = { presetId: "research", sessionId: "test-session" };
		const command = { type: "startSession", taskId, session } as const;
		const started = await store.apply(command, before.revision);
		expect(started.revision).toBe(before.revision + 1);
		expect(started.tasks[0]).toMatchObject({
			stage: "queued",
			revision: 2,
			sessions: [{ ...session, linkedAt: expect.any(Number) }],
		});
		// The first accepted message is what moves it to active.
		const active = await store.apply({ type: "stage", taskId, stage: "active" }, started.revision);
		expect(active.tasks[0]).toMatchObject({ stage: "active", sessions: [{ ...session }] });
		await expect(store.apply(command, active.revision)).rejects.toMatchObject({ code: "invalid" });
		expect((await store.read()).tasks[0]?.sessions).toHaveLength(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("start session preserves waiting, review and completed tasks without linking them", async () => {
	const { root, store } = await fixture();
	try {
		const initial = await created(store, "等人工标注");
		const taskId = initial.tasks[0]!.id;
		const cmd = {
			type: "startSession",
			taskId,
			session: { presetId: "research", sessionId: "test-session" },
		} as const;
		const waiting = await store.apply(
			{ type: "waiting", taskId, waiting: { kind: "user", reason: "等评分" } },
			initial.revision,
		);
		await expect(store.apply(cmd, waiting.revision)).rejects.toMatchObject({ code: "invalid" });
		const unblocked = await store.apply({ type: "waiting", taskId }, waiting.revision);
		const review = await store.apply({ type: "stage", taskId, stage: "review" }, unblocked.revision);
		await expect(store.apply(cmd, review.revision)).rejects.toMatchObject({ code: "invalid" });
		const done = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "验收通过" } },
			review.revision,
		);
		await expect(store.apply(cmd, done.revision)).rejects.toMatchObject({ code: "invalid" });
		expect(await store.read()).toEqual(done);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("each acceptance keeps the criteria it signed off and done edits require reopening", async () => {
	const { root, store } = await fixture();
	try {
		const createdTask = await store.apply(
			{ type: "create", title: "跨平台验证", acceptance: ["macOS 成功"] },
			(await store.read()).revision,
		);
		const taskId = createdTask.tasks[0]!.id;
		const review = await store.apply({ type: "stage", taskId, stage: "review" }, createdTask.revision);
		const accepted = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "macOS 通过" } },
			review.revision,
		);
		expect(accepted.tasks[0]?.acceptances).toEqual([
			{ version: 1, at: expect.any(Number), criteria: ["macOS 成功"], evidence: "macOS 通过" },
		]);

		// A title-only correction is cosmetic and keeps the sign-off.
		const renamed = await store.apply({ type: "update", taskId, title: "跨平台验收" }, accepted.revision);
		expect(renamed.tasks[0]?.acceptance).toEqual(["macOS 成功"]);
		expect(renamed.tasks[0]?.acceptances).toHaveLength(1);

		// Changing the criteria after done must not silently inherit the old sign-off.
		await expect(
			store.apply({ type: "update", taskId, acceptance: ["Linux 成功"] }, renamed.revision),
		).rejects.toMatchObject({ code: "invalid" });
		expect((await store.read()).revision).toBe(renamed.revision);

		const reopened = await store.apply({ type: "reopen", taskId }, renamed.revision);
		expect(reopened.tasks[0]).toMatchObject({ stage: "review" });
		expect(reopened.tasks[0]?.acceptances).toHaveLength(1);
		expect(projectSummary(reopened)).toMatchObject({ total: 1, done: 0 });

		const edited = await store.apply({ type: "update", taskId, acceptance: ["Linux 成功"] }, reopened.revision);
		const reaccepted = await store.apply(
			{ type: "accept", taskId, evidence: { kind: "user", summary: "Linux 通过" } },
			edited.revision,
		);
		expect(reaccepted.tasks[0]?.acceptances?.map(item => [item.criteria, item.evidence])).toEqual([
			[["macOS 成功"], "macOS 通过"],
			[["Linux 成功"], "Linux 通过"],
		]);
		expect(reaccepted.tasks[0]?.evidence.map(item => item.summary)).toEqual(["macOS 通过", "Linux 通过"]);
		expect(projectSummary(reaccepted)).toMatchObject({ total: 1, done: 1 });

		// Moving a done task away from done must go through reopen as well.
		await expect(
			store.apply({ type: "stage", taskId, stage: "active" }, reaccepted.revision),
		).rejects.toMatchObject({ code: "invalid" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("cancelled and archived tasks leave progress, focus slots and evidence intact", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.read();
		for (const title of ["误建任务", "重复任务", "进行中任务", "已验收任务"])
			snapshot = await created(store, title);
		const [typo, duplicate, running, acceptedTask] = snapshot.tasks.map(task => task.id) as [
			string,
			string,
			string,
			string,
		];
		const session = { presetId: "research", sessionId: "kept-session" };
		const fragment = {
			sourceId: "message-1",
			session,
			role: "user" as const,
			snippet: "保留的原文证据",
			at: 1,
		};
		snapshot = await store.apply({ type: "linkSession", taskId: duplicate, session }, snapshot.revision);
		snapshot = await store.apply({ type: "attachFragment", taskId: duplicate, fragment }, snapshot.revision);
		snapshot = await store.apply({ type: "stage", taskId: duplicate, stage: "active" }, snapshot.revision);
		snapshot = await store.apply({ type: "stage", taskId: running, stage: "active" }, snapshot.revision);
		snapshot = await store.apply({ type: "stage", taskId: acceptedTask, stage: "review" }, snapshot.revision);
		snapshot = await store.apply(
			{ type: "accept", taskId: acceptedTask, evidence: { kind: "user", summary: "已验收" } },
			snapshot.revision,
		);
		for (const taskId of [typo, duplicate, running])
			snapshot = await store.apply({ type: "focus", taskId, focus: true }, snapshot.revision);
		expect(projectSummary(snapshot)).toMatchObject({ total: 4, done: 1, focused: 3 });

		// Cancel is a work conclusion, not a fourth "done".
		await expect(store.apply({ type: "cancel", taskId: typo, reason: "  " }, snapshot.revision)).rejects.toMatchObject({
			code: "invalid",
		});
		const cancelled = await store.apply({ type: "cancel", taskId: typo, reason: "重复创建" }, snapshot.revision);
		expect(cancelled.tasks[0]).toMatchObject({
			stage: "queued",
			focus: false,
			cancelled: { reason: "重复创建", at: expect.any(Number) },
		});
		expect(projectSummary(cancelled)).toMatchObject({ total: 3, done: 1, focused: 2 });

		// Cancelling frees the focus slot for another task.
		const extra = await created(store, "新任务");
		const extraId = extra.tasks.at(-1)!.id;
		const focusedExtra = await store.apply({ type: "focus", taskId: extraId, focus: true }, extra.revision);
		expect(projectSummary(focusedExtra)).toMatchObject({ focused: 3 });
		await expect(
			store.apply(
				{ type: "startSession", taskId: typo, session: { presetId: "research", sessionId: "blocked" } },
				focusedExtra.revision,
			),
		).rejects.toMatchObject({ code: "invalid" });

		// Archiving keeps the record but removes it from progress and focus.
		const archived = await store.apply({ type: "archive", taskId: duplicate }, focusedExtra.revision);
		const archivedDuplicate = archived.tasks.find(task => task.id === duplicate)!;
		expect(archivedDuplicate).toMatchObject({
			stage: "active",
			focus: false,
			archivedAt: expect.any(Number),
			sessions: [expect.objectContaining(session)],
			fragments: [fragment],
		});
		expect(projectSummary(archived)).toMatchObject({ total: 3, done: 1, focused: 2 });
		await expect(
			store.apply(
				{ type: "startSession", taskId: duplicate, session: { presetId: "research", sessionId: "blocked" } },
				archived.revision,
			),
		).rejects.toMatchObject({ code: "invalid" });

		// Archiving the accepted task removes it from the done count; restore
		// brings the exact stage and evidence back.
		const archivedDone = await store.apply({ type: "archive", taskId: acceptedTask }, archived.revision);
		expect(projectSummary(archivedDone)).toMatchObject({ total: 2, done: 0 });
		const restoredDone = await store.apply({ type: "restore", taskId: acceptedTask }, archivedDone.revision);
		expect(restoredDone.tasks.find(task => task.id === acceptedTask)).toMatchObject({
			stage: "done",
			acceptances: [expect.objectContaining({ evidence: "已验收" })],
		});
		expect(projectSummary(restoredDone)).toMatchObject({ total: 3, done: 1 });

		const restored = await store.apply({ type: "restore", taskId: duplicate }, restoredDone.revision);
		expect(restored.tasks.find(task => task.id === duplicate)).toMatchObject({
			stage: "active",
			sessions: [expect.objectContaining(session)],
			fragments: [fragment],
		});
		expect(restored.tasks.find(task => task.id === duplicate)).not.toHaveProperty("archivedAt");

		// Cancelled and archived tasks cannot be concluded again or edited in place.
		await expect(
			store.apply({ type: "cancel", taskId: typo, reason: "再次取消" }, restored.revision),
		).rejects.toMatchObject({ code: "invalid" });
		const reopened = await store.apply({ type: "reopen", taskId: typo }, restored.revision);
		expect(reopened.tasks.find(task => task.id === typo)).toMatchObject({ stage: "queued" });
		expect(reopened.tasks.find(task => task.id === typo)).not.toHaveProperty("cancelled");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("archive and restore round-trips typos, duplicates, active and accepted work", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.read();
		for (const title of ["误建任务", "重复任务", "执行中任务", "已验收任务"])
			snapshot = await created(store, title);
		const [typo, duplicate, running, acceptedTask] = snapshot.tasks.map(task => task.id) as [
			string,
			string,
			string,
			string,
		];
		const session = { presetId: "research", sessionId: "round-trip" };
		const fragment = {
			sourceId: "message-round-trip",
			session,
			role: "assistant" as const,
			snippet: "保留的交付证据",
			at: 1,
		};
		snapshot = await store.apply({ type: "linkSession", taskId: duplicate, session }, snapshot.revision);
		snapshot = await store.apply({ type: "attachFragment", taskId: duplicate, fragment }, snapshot.revision);
		snapshot = await store.apply({ type: "stage", taskId: running, stage: "active" }, snapshot.revision);
		snapshot = await store.apply({ type: "stage", taskId: acceptedTask, stage: "review" }, snapshot.revision);
		snapshot = await store.apply(
			{ type: "accept", taskId: acceptedTask, evidence: { kind: "user", summary: "验收通过" } },
			snapshot.revision,
		);
		snapshot = await store.apply({ type: "cancel", taskId: typo, reason: "重复创建" }, snapshot.revision);

		const expected: [string, Record<string, unknown>][] = [
			[typo, { stage: "queued", cancelled: { reason: "重复创建", at: expect.any(Number) } }],
			[duplicate, { stage: "queued", sessions: [expect.objectContaining(session)], fragments: [fragment] }],
			[running, { stage: "active" }],
			[
				acceptedTask,
				{
					stage: "done",
					acceptances: [expect.objectContaining({ version: 1, criteria: [], evidence: "验收通过" })],
				},
			],
		];
		for (const [taskId, record] of expected) {
			const archived = await store.apply({ type: "archive", taskId }, snapshot.revision);
			expect(archived.tasks.find(task => task.id === taskId)).toMatchObject({
				...record,
				archivedAt: expect.any(Number),
			});
			expect(projectSummary(archived).total).toBe(taskId === typo ? 3 : 2);
			snapshot = await store.apply({ type: "restore", taskId }, archived.revision);
			const restored = snapshot.tasks.find(task => task.id === taskId)!;
			expect(restored).toMatchObject(record);
			expect(restored).not.toHaveProperty("archivedAt");
			expect(projectSummary(snapshot).total).toBe(3);
		}

		// An active task can be cancelled, archived and restored as cancelled,
		// then reopened without losing the reason history; done work cannot be
		// cancelled without reopening first.
		const cancelledRunning = await store.apply(
			{ type: "cancel", taskId: running, reason: "方案放弃" },
			snapshot.revision,
		);
		expect(cancelledRunning.tasks.find(task => task.id === running)).toMatchObject({
			stage: "active",
			cancelled: { reason: "方案放弃", at: expect.any(Number) },
		});
		const archivedCancelled = await store.apply({ type: "archive", taskId: running }, cancelledRunning.revision);
		const restoredCancelled = await store.apply({ type: "restore", taskId: running }, archivedCancelled.revision);
		expect(restoredCancelled.tasks.find(task => task.id === running)).toMatchObject({
			stage: "active",
			cancelled: { reason: "方案放弃", at: expect.any(Number) },
		});
		const reopenedRunning = await store.apply({ type: "reopen", taskId: running }, restoredCancelled.revision);
		expect(reopenedRunning.tasks.find(task => task.id === running)).toMatchObject({ stage: "queued" });
		expect(reopenedRunning.tasks.find(task => task.id === running)).not.toHaveProperty("cancelled");
		await expect(
			store.apply({ type: "cancel", taskId: acceptedTask, reason: "直接取消" }, reopenedRunning.revision),
		).rejects.toMatchObject({ code: "invalid" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

async function writeLegacyTask(
	store: ProjectStore,
	options: { acceptance?: string[]; evidence?: { kind: string; summary: string; at: number }[] } = {},
): Promise<{ id: string; snapshot: ProjectSnapshot }> {
	let snapshot = await store.apply(
		{ type: "create", title: "旧版任务", acceptance: options.acceptance ?? ["旧条件 A"] },
		(await store.read()).revision,
	);
	const id = snapshot.tasks[0]!.id;
	snapshot = await store.apply({ type: "stage", taskId: id, stage: "review" }, snapshot.revision);
	snapshot = await store.apply(
		{ type: "accept", taskId: id, evidence: { kind: "user", summary: "旧验收通过" } },
		snapshot.revision,
	);
	const raw = JSON.parse(await fs.readFile(store.file, "utf8")) as {
		tasks: Record<string, unknown>[];
	};
	const task = raw.tasks.find(item => item.id === id)!;
	delete task.acceptances;
	if (options.evidence !== undefined) task.evidence = options.evidence;
	await fs.writeFile(store.file, JSON.stringify(raw));
	return { id, snapshot: await store.read() };
}

test("legacy tasks backfill one marked acceptance record before reopen and keep versions unique", async () => {
	const { root, home, workspace, store } = await fixture();
	try {
		const { id } = await writeLegacyTask(store);
		// Repeated loads never backfill on their own or duplicate a record.
		expect((await store.read()).tasks[0]?.acceptances).toBeUndefined();
		expect((await (await ProjectStore.open(home, workspace)).read()).tasks[0]?.acceptances).toBeUndefined();

		const before = await store.read();
		const reopened = await store.apply({ type: "reopen", taskId: id }, before.revision);
		expect(reopened.tasks[0]?.stage).toBe("review");
		expect(reopened.tasks[0]?.acceptances).toEqual([
			{
				version: 1,
				at: expect.any(Number),
				criteria: ["旧条件 A"],
				evidence: "旧验收通过",
				legacy: true,
			},
		]);
		// Loading again after the backfill keeps exactly one legacy record.
		expect((await (await ProjectStore.open(home, workspace)).read()).tasks[0]?.acceptances).toHaveLength(1);

		const edited = await store.apply(
			{ type: "update", taskId: id, acceptance: ["新条件 B"] },
			reopened.revision,
		);
		expect(edited.tasks[0]?.acceptances).toHaveLength(1);
		expect(edited.tasks[0]?.acceptances?.[0]).toMatchObject({ version: 1, legacy: true });
		const accepted = await store.apply(
			{ type: "accept", taskId: id, evidence: { kind: "user", summary: "新验收通过" } },
			edited.revision,
		);
		expect(accepted.tasks[0]?.acceptances?.map(item => [item.version, item.criteria, item.evidence])).toEqual([
			[1, ["旧条件 A"], "旧验收通过"],
			[2, ["新条件 B"], "新验收通过"],
		]);
		expect(accepted.tasks[0]?.acceptances?.[0]?.legacy).toBe(true);
		expect(accepted.tasks[0]?.acceptances?.[1]?.legacy).toBeUndefined();

		// A second reopen and acceptance keeps the old record and never repeats 1 or 2.
		const reopenedAgain = await store.apply({ type: "reopen", taskId: id }, accepted.revision);
		const editedAgain = await store.apply(
			{ type: "update", taskId: id, acceptance: ["第三版 C"] },
			reopenedAgain.revision,
		);
		const acceptedAgain = await store.apply(
			{ type: "accept", taskId: id, evidence: { kind: "user", summary: "第三版通过" } },
			editedAgain.revision,
		);
		expect(acceptedAgain.tasks[0]?.acceptances?.map(item => item.version)).toEqual([1, 2, 3]);
		expect(acceptedAgain.tasks[0]?.acceptances?.filter(item => item.legacy)).toHaveLength(1);
		expect(acceptedAgain.tasks[0]?.acceptances?.[0]).toMatchObject({
			criteria: ["旧条件 A"],
			evidence: "旧验收通过",
			legacy: true,
		});
		const reread = await (await ProjectStore.open(home, workspace)).read();
		expect(reread.tasks[0]?.acceptances).toHaveLength(3);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("legacy backfill uses the last readable evidence or clearly marks unknown evidence", async () => {
	const { root, store } = await fixture();
	try {
		const multiple = await writeLegacyTask(store, {
			acceptance: ["多依据条件"],
			evidence: [
				{ kind: "agent", summary: "旧检查", at: 100 },
				{ kind: "user", summary: "旧验收", at: 200 },
				{ kind: "check", summary: "最后一条旧依据", at: 300 },
			],
		});
		let snapshot = await store.read();
		snapshot = await store.apply({ type: "reopen", taskId: multiple.id }, snapshot.revision);
		expect(snapshot.tasks[0]?.acceptances).toEqual([
			{
				version: 1,
				at: 300,
				criteria: ["多依据条件"],
				evidence: "最后一条旧依据",
				legacy: true,
			},
		]);

		const noEvidence = await store.apply(
			{ type: "create", title: "无旧依据任务", acceptance: ["无依据条件"] },
			snapshot.revision,
		);
		const noEvidenceId = noEvidence.tasks.at(-1)!.id;
		snapshot = await store.apply({ type: "stage", taskId: noEvidenceId, stage: "review" }, noEvidence.revision);
		snapshot = await store.apply(
			{ type: "accept", taskId: noEvidenceId, evidence: { kind: "user", summary: "旧验收" } },
			snapshot.revision,
		);
		// Remove both versioned history and evidence to simulate an old record.
		const raw = JSON.parse(await fs.readFile(store.file, "utf8")) as {
			tasks: Record<string, unknown>[];
		};
		const rawTask = raw.tasks.find(item => item.id === noEvidenceId)!;
		delete rawTask.acceptances;
		rawTask.evidence = [];
		await fs.writeFile(store.file, JSON.stringify(raw));
		snapshot = await store.read();
		snapshot = await store.apply({ type: "reopen", taskId: noEvidenceId }, snapshot.revision);
		const legacy = snapshot.tasks.find(task => task.id === noEvidenceId)?.acceptances?.[0];
		expect(legacy).toMatchObject({
			version: 1,
			criteria: ["无依据条件"],
			evidence: "旧版记录，原始条件未核实",
			legacy: true,
			atUnknown: true,
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("tasks with versioned sign-offs are never backfilled, and new task behavior is unchanged", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.apply(
			{ type: "create", title: "新任务", acceptance: ["条件一"] },
			(await store.read()).revision,
		);
		const id = snapshot.tasks[0]!.id;
		snapshot = await store.apply({ type: "stage", taskId: id, stage: "review" }, snapshot.revision);
		snapshot = await store.apply(
			{ type: "accept", taskId: id, evidence: { kind: "user", summary: "第一次验收" } },
			snapshot.revision,
		);
		expect(snapshot.tasks[0]?.acceptances).toEqual([
			{ version: 1, at: expect.any(Number), criteria: ["条件一"], evidence: "第一次验收" },
		]);
		const reopened = await store.apply({ type: "reopen", taskId: id }, snapshot.revision);
		expect(reopened.tasks[0]?.acceptances).toHaveLength(1);
		expect(reopened.tasks[0]?.acceptances?.[0]).not.toHaveProperty("legacy");
		const edited = await store.apply(
			{ type: "update", taskId: id, acceptance: ["条件二"] },
			reopened.revision,
		);
		const accepted = await store.apply(
			{ type: "accept", taskId: id, evidence: { kind: "user", summary: "第二次验收" } },
			edited.revision,
		);
		expect(accepted.tasks[0]?.acceptances?.map(item => item.version)).toEqual([1, 2]);
		expect(accepted.tasks[0]?.acceptances?.some(item => item.legacy)).toBe(false);

		// A task with multiple existing versions keeps numbering from its maximum.
		const raw = JSON.parse(await fs.readFile(store.file, "utf8")) as {
			tasks: Record<string, unknown>[];
		};
		const rawTask = raw.tasks.find(item => item.id === id)!;
		rawTask.acceptances = [
			{ version: 2, at: 1, criteria: ["条件一"], evidence: "第一次验收" },
			{ version: 5, at: 2, criteria: ["条件二"], evidence: "第二次验收" },
		];
		await fs.writeFile(store.file, JSON.stringify(raw));
		snapshot = await store.read();
		snapshot = await store.apply({ type: "reopen", taskId: id }, snapshot.revision);
		expect(snapshot.tasks[0]?.acceptances?.map(item => item.version)).toEqual([2, 5]);
		snapshot = await store.apply({ type: "update", taskId: id, acceptance: ["条件三"] }, snapshot.revision);
		snapshot = await store.apply(
			{ type: "accept", taskId: id, evidence: { kind: "user", summary: "第三次验收" } },
			snapshot.revision,
		);
		expect(snapshot.tasks[0]?.acceptances?.map(item => item.version)).toEqual([2, 5, 6]);
		expect(snapshot.tasks[0]?.acceptances?.some(item => item.legacy)).toBe(false);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("consecutive cancel and reopen keeps both reasons and times without starting the task", async () => {
	const { root, home, workspace, store } = await fixture();
	try {
		let snapshot = await created(store, "反复取消的任务");
		const id = snapshot.tasks[0]!.id;
		snapshot = await store.apply({ type: "stage", taskId: id, stage: "active" }, snapshot.revision);
		snapshot = await store.apply({ type: "cancel", taskId: id, reason: "第一次误取消" }, snapshot.revision);
		const firstCancelAt = snapshot.tasks[0]!.cancelled!.at;
		snapshot = await store.apply({ type: "reopen", taskId: id }, snapshot.revision);
		const firstReopenAt = snapshot.tasks[0]!.updatedAt;
		expect(snapshot.tasks[0]).toMatchObject({
			stage: "queued",
			sessions: [],
			cancellationHistory: [
				{ reason: "第一次误取消", at: firstCancelAt, reopenedAt: firstReopenAt },
			],
		});
		expect(snapshot.tasks[0]).not.toHaveProperty("cancelled");

		snapshot = await store.apply({ type: "cancel", taskId: id, reason: "第二次取消" }, snapshot.revision);
		const secondCancelAt = snapshot.tasks[0]!.cancelled!.at;
		expect(snapshot.tasks[0]?.stage).toBe("queued");
		snapshot = await store.apply({ type: "reopen", taskId: id }, snapshot.revision);
		const secondReopenAt = snapshot.tasks[0]!.updatedAt;
		expect(snapshot.tasks[0]).toMatchObject({
			stage: "queued",
			sessions: [],
			cancellationHistory: [
				{ reason: "第一次误取消", at: firstCancelAt, reopenedAt: firstReopenAt },
				{ reason: "第二次取消", at: secondCancelAt, reopenedAt: secondReopenAt },
			],
		});
		expect(snapshot.tasks[0]).not.toHaveProperty("cancelled");
		expect(snapshot.tasks[0]?.stage).not.toBe("active");
		const reread = await (await ProjectStore.open(home, workspace)).read();
		expect(reread.tasks[0]?.cancellationHistory).toEqual(snapshot.tasks[0]?.cancellationHistory);
		expect(reread.tasks[0]?.stage).toBe("queued");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("legacy review tasks with evidence backfill when criteria change, but new tasks do not", async () => {
	const { root, store } = await fixture();
	try {
		let snapshot = await store.apply(
			{ type: "create", title: "旧版待评审", acceptance: ["旧条件"] },
			(await store.read()).revision,
		);
		const oldId = snapshot.tasks[0]!.id;
		snapshot = await store.apply({ type: "stage", taskId: oldId, stage: "review" }, snapshot.revision);
		const raw = JSON.parse(await fs.readFile(store.file, "utf8")) as { tasks: Record<string, unknown>[] };
		const oldRaw = raw.tasks.find(task => task.id === oldId)!;
		oldRaw.evidence = [
			{ kind: "agent", summary: "旧检查", at: 100 },
			{ kind: "check", summary: "旧复核", at: 200 },
		];
		await fs.writeFile(store.file, JSON.stringify(raw));
		snapshot = await store.read();

		const updated = await store.apply(
			{ type: "update", taskId: oldId, acceptance: ["新条件 A"] },
			snapshot.revision,
		);
		expect(updated.tasks[0]?.acceptances).toEqual([
			{
				version: 1,
				at: 200,
				criteria: ["旧条件"],
				evidence: "旧复核",
				legacy: true,
			},
		]);
		const editedAgain = await store.apply(
			{ type: "update", taskId: oldId, acceptance: ["新条件 B"] },
			updated.revision,
		);
		expect(editedAgain.tasks[0]?.acceptances).toHaveLength(1);
		expect(editedAgain.tasks[0]?.acceptances?.[0]).toMatchObject({
			version: 1,
			criteria: ["旧条件"],
			legacy: true,
		});
		const accepted = await store.apply(
			{ type: "accept", taskId: oldId, evidence: { kind: "user", summary: "新验收" } },
			editedAgain.revision,
		);
		expect(accepted.tasks[0]?.acceptances?.map(item => [item.version, item.criteria])).toEqual([
			[1, ["旧条件"]],
			[2, ["新条件 B"]],
		]);

		// A brand new review task with no evidence or acceptances stays clean.
		const fresh = await store.apply(
			{ type: "create", title: "新待评审", acceptance: ["初始条件"] },
			accepted.revision,
		);
		const freshId = fresh.tasks.at(-1)!.id;
		const freshReview = await store.apply({ type: "stage", taskId: freshId, stage: "review" }, fresh.revision);
		const freshEdited = await store.apply(
			{ type: "update", taskId: freshId, acceptance: ["修改后的初始条件"] },
			freshReview.revision,
		);
		expect(freshEdited.tasks.find(task => task.id === freshId)).not.toHaveProperty("acceptances");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("project parser rejects malformed cancellation history entries", async () => {
	const { root, store } = await fixture();
	try {
		const snapshot = await created(store, "带历史的任务");
		const id = snapshot.tasks[0]!.id;
		const raw = JSON.parse(await fs.readFile(store.file, "utf8")) as { tasks: Record<string, unknown>[] };
		const task = raw.tasks.find(item => item.id === id)!;
		const badValues: unknown[] = [
			"not-array",
			[{ reason: "", at: 1 }],
			[{ reason: "误取消", at: "1" }],
			[{ reason: "误取消", at: 1, reopenedAt: "2" }],
		];
		for (const bad of badValues) {
			task.cancellationHistory = bad;
			await fs.writeFile(store.file, JSON.stringify(raw));
			await expect(store.read()).rejects.toMatchObject({ code: "invalid" });
		}
		task.cancellationHistory = [
			{ reason: "第一次误取消", at: 1, reopenedAt: 2 },
			{ reason: "第二次取消", at: 3 },
		];
		await fs.writeFile(store.file, JSON.stringify(raw));
		const reread = await store.read();
		expect(reread.tasks[0]?.cancellationHistory).toEqual([
			{ reason: "第一次误取消", at: 1, reopenedAt: 2 },
			{ reason: "第二次取消", at: 3 },
		]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
