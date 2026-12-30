import { expect, test } from "bun:test";
import {
	LEGACY_ACCEPTANCE_NOTE,
	MAX_FOCUSED_TASKS,
	MAX_TASK_FRAGMENTS,
	MAX_TASK_FRAGMENT_SNIPPET,
	MAX_TASK_NEXT_STEP_CHARS,
	ProjectStorageError,
	applyProjectCommand,
	emptyProject,
	projectSummary,
	summarizeProjectTasks,
	taskNeedsAttention,
	type ProjectCommand,
	type ProjectFragmentWire,
	type ProjectSnapshot,
	type ProjectTask,
} from "../src";

function create(
	snapshot: ProjectSnapshot,
	id: string,
	title: string,
	now: number,
	extra: Omit<Extract<ProjectCommand, { type: "create" }>, "type" | "id" | "title"> = {},
) {
	const command: ProjectCommand = { type: "create", id, title, ...extra };
	return applyProjectCommand(snapshot, command, now);
}

function expectInvalid(run: () => unknown): void {
	let caught: unknown;
	try {
		run();
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(ProjectStorageError);
	expect(caught).toMatchObject({ code: "invalid" });
}

test("create uses controlled ids and numbers, trims input and never mutates the previous snapshot", () => {
	const empty = emptyProject("project-1", "/workspace");
	expect(empty).toEqual({
		schemaVersion: 1,
		projectId: "project-1",
		workspace: "/workspace",
		revision: 0,
		tasks: [],
		updatedAt: 0,
	});
	const original = structuredClone(empty);
	const first = create(empty, "task-a", "  First task ", 100, {
		description: "  details ",
		nextStep: "  next action ",
		acceptance: ["  check one ", "   "],
	});
	expect(empty).toEqual(original);
	expect(first).toMatchObject({ revision: 1, updatedAt: 100 });
	expect(first.tasks[0]).toMatchObject({
		id: "task-a",
		number: 1,
		title: "First task",
		description: "details",
		nextStep: "next action",
		stage: "queued",
		focus: false,
		acceptance: ["check one"],
		evidence: [],
		sessions: [],
		createdAt: 100,
		updatedAt: 100,
		revision: 1,
	});

	const second = applyProjectCommand(first, { type: "create", title: "Second task" }, 200);
	expect(second.tasks.map(task => task.number)).toEqual([1, 2]);
	expect(second.tasks[0]).toEqual(first.tasks[0]);
	expect(second.tasks[1]?.id).toMatch(/^task-/);

	const beforeDuplicate = structuredClone(second);
	expectInvalid(() => create(second, "task-a", "Duplicate", 300));
	expectInvalid(() => create(second, "task-a", "Duplicate", 300));
	expect(second).toEqual(beforeDuplicate);
});

test("a fourth focus is rejected without changing the snapshot and accepting work frees a slot", () => {
	let snapshot = emptyProject("project-1", "/workspace");
	const ids = ["task-1", "task-2", "task-3", "task-4"];
	ids.forEach((id, index) => {
		snapshot = create(snapshot, id, `Task ${index + 1}`, index + 1);
	});
	for (let index = 0; index < MAX_FOCUSED_TASKS; index++) {
		snapshot = applyProjectCommand(snapshot, { type: "focus", taskId: ids[index]!, focus: true }, 10 + index);
	}
	expect(projectSummary(snapshot)).toMatchObject({ total: 4, focused: MAX_FOCUSED_TASKS });
	const before = structuredClone(snapshot);
	expectInvalid(() => applyProjectCommand(snapshot, { type: "focus", taskId: ids[3]!, focus: true }, 20));
	expect(snapshot).toEqual(before);

	snapshot = applyProjectCommand(snapshot, { type: "stage", taskId: ids[0]!, stage: "review" }, 21);
	snapshot = applyProjectCommand(
		snapshot,
		{ type: "accept", taskId: ids[0]!, evidence: { kind: "user", summary: "verified" } },
		22,
	);
	expect(projectSummary(snapshot)).toMatchObject({ total: 4, done: 1, focused: 2 });
	expectInvalid(() => applyProjectCommand(snapshot, { type: "focus", taskId: ids[0]!, focus: true }, 23));
	snapshot = applyProjectCommand(snapshot, { type: "focus", taskId: ids[3]!, focus: true }, 24);
	expect(snapshot.tasks.filter(task => task.focus).map(task => task.id)).toEqual(ids.slice(1));
});

test("session references round-trip presetId and sessionId, deduplicate and keep a started task queued", () => {
	let snapshot = create(emptyProject("project-1", "/workspace"), "task-1", "Linked task", 1);
	const session = { presetId: "legacy", sessionId: "same-session-id" };
	snapshot = applyProjectCommand(snapshot, { type: "linkSession", taskId: "task-1", session }, 2);
	const linked = applyProjectCommand(snapshot, { type: "linkSession", taskId: "task-1", session }, 3);
	expect(linked.tasks[0]?.sessions).toEqual([{ presetId: "legacy", sessionId: "same-session-id", linkedAt: 2 }]);
	expect(linked.tasks[0]?.sessions[0]).not.toHaveProperty("title");

	const otherPreset = applyProjectCommand(
		linked,
		{ type: "linkSession", taskId: "task-1", session: { presetId: "research", sessionId: "same-session-id" } },
		4,
	);
	expect(otherPreset.tasks[0]?.sessions.map(link => [link.presetId, link.sessionId])).toEqual([
		["legacy", "same-session-id"],
		["research", "same-session-id"],
	]);
	const unlinked = applyProjectCommand(otherPreset, { type: "unlinkSession", taskId: "task-1", session }, 5);
	expect(unlinked.tasks[0]?.sessions).toEqual([{ presetId: "research", sessionId: "same-session-id", linkedAt: 4 }]);

	let queued = create(emptyProject("project-1", "/workspace"), "task-2", "Queued task", 1);
	const beforeStart = structuredClone(queued);
	const started = applyProjectCommand(
		queued,
		{ type: "startSession", taskId: "task-2", session: { presetId: "coding", sessionId: "session-9" } },
		10,
	);
	expect(queued).toEqual(beforeStart);
	expect(started.tasks[0]).toMatchObject({ stage: "queued", revision: 2 });
	expect(started.tasks[0]?.sessions).toEqual([{ presetId: "coding", sessionId: "session-9", linkedAt: 10 }]);
	expectInvalid(() =>
		applyProjectCommand(
			started,
			{ type: "startSession", taskId: "task-2", session: { presetId: "coding", sessionId: "session-10" } },
			11,
		),
	);

	queued = applyProjectCommand(
		queued,
		{ type: "waiting", taskId: "task-2", waiting: { kind: "user", reason: "confirm" } },
		20,
	);
	expectInvalid(() =>
		applyProjectCommand(
			queued,
			{ type: "startSession", taskId: "task-2", session: { presetId: "coding", sessionId: "session-11" } },
			21,
		),
	);
	expect(queued.tasks[0]?.sessions).toEqual([]);
});

test("nextStep and fragment limits are shared rules and rejected writes leave the snapshot untouched", () => {
	const snapshot = create(emptyProject("project-1", "/workspace"), "task-1", "Limits", 1, {
		nextStep: "x".repeat(MAX_TASK_NEXT_STEP_CHARS),
	});
	expect(snapshot.tasks[0]?.nextStep).toHaveLength(MAX_TASK_NEXT_STEP_CHARS);
	const before = structuredClone(snapshot);
	expectInvalid(() =>
		applyProjectCommand(
			snapshot,
			{ type: "update", taskId: "task-1", nextStep: "x".repeat(MAX_TASK_NEXT_STEP_CHARS + 1) },
			2,
		),
	);
	expectInvalid(() =>
		create(snapshot, "task-2", "Too long", 2, { nextStep: "x".repeat(MAX_TASK_NEXT_STEP_CHARS + 1) }),
	);
	expect(snapshot).toEqual(before);
	const cleared = applyProjectCommand(snapshot, { type: "update", taskId: "task-1", nextStep: "" }, 3);
	expect(cleared.tasks[0]).not.toHaveProperty("nextStep");

	const session = { presetId: "legacy", sessionId: "s1" };
	const fragment = (sourceId: string, at: number, snippet = "body"): ProjectFragmentWire => ({
		sourceId,
		session,
		role: "assistant",
		snippet,
		at,
	});
	let fragments = applyProjectCommand(
		cleared,
		{ type: "attachFragment", taskId: "task-1", fragment: fragment("b", 20) },
		4,
	);
	fragments = applyProjectCommand(
		fragments,
		{ type: "attachFragment", taskId: "task-1", fragment: fragment("a", 10) },
		5,
	);
	const duplicate = applyProjectCommand(
		fragments,
		{ type: "attachFragment", taskId: "task-1", fragment: fragment("a", 10) },
		6,
	);
	expect(duplicate).toBe(fragments);
	expect(duplicate.tasks[0]?.fragments?.map(item => item.sourceId)).toEqual(["a", "b"]);

	const tooLong = structuredClone(fragments);
	expectInvalid(() =>
		applyProjectCommand(
			fragments,
			{
				type: "attachFragment",
				taskId: "task-1",
				fragment: fragment("long", 30, "x".repeat(MAX_TASK_FRAGMENT_SNIPPET + 1)),
			},
			7,
		),
	);
	expect(fragments).toEqual(tooLong);

	for (let index = 2; index < MAX_TASK_FRAGMENTS; index++) {
		fragments = applyProjectCommand(
			fragments,
			{ type: "attachFragment", taskId: "task-1", fragment: fragment(`f-${index}`, 100 + index) },
			100 + index,
		);
	}
	expect(fragments.tasks[0]?.fragments).toHaveLength(MAX_TASK_FRAGMENTS);
	const full = structuredClone(fragments);
	expectInvalid(() =>
		applyProjectCommand(
			fragments,
			{ type: "attachFragment", taskId: "task-1", fragment: fragment("one-too-many", 500) },
			500,
		),
	);
	expect(fragments).toEqual(full);
	const detached = applyProjectCommand(
		fragments,
		{ type: "detachFragment", taskId: "task-1", fragment: { session, sourceId: "a" } },
		600,
	);
	expect(detached.tasks[0]?.fragments).toHaveLength(MAX_TASK_FRAGMENTS - 1);
	expect(detached.tasks[0]?.fragments?.some(item => item.sourceId === "a")).toBe(false);
	const again = applyProjectCommand(
		detached,
		{ type: "detachFragment", taskId: "task-1", fragment: { session, sourceId: "a" } },
		601,
	);
	expect(again).toBe(detached);
});

test("acceptance requires a user decision, snapshots criteria and keeps every version across reopen", () => {
	let snapshot = create(emptyProject("project-1", "/workspace"), "task-1", "Signed task", 1, {
		acceptance: ["old criterion"],
	});
	snapshot = applyProjectCommand(snapshot, { type: "stage", taskId: "task-1", stage: "review" }, 2);
	const review = structuredClone(snapshot);
	expectInvalid(() =>
		applyProjectCommand(
			snapshot,
			{
				type: "accept",
				taskId: "task-1",
				evidence: { kind: "agent", summary: "agent says done" },
			} as unknown as ProjectCommand,
			3,
		),
	);
	expectInvalid(() =>
		applyProjectCommand(snapshot, { type: "accept", taskId: "task-1", evidence: { kind: "user", summary: "  " } }, 3),
	);
	expect(snapshot).toEqual(review);

	const accepted = applyProjectCommand(
		snapshot,
		{ type: "accept", taskId: "task-1", evidence: { kind: "user", summary: "first sign-off" } },
		10,
	);
	expect(accepted.tasks[0]).toMatchObject({
		stage: "done",
		focus: false,
		acceptances: [{ version: 1, at: 10, criteria: ["old criterion"], evidence: "first sign-off" }],
	});
	const renamed = applyProjectCommand(accepted, { type: "update", taskId: "task-1", title: "Cosmetic title" }, 11);
	expect(renamed.tasks[0]?.acceptances).toHaveLength(1);
	expectInvalid(() =>
		applyProjectCommand(renamed, { type: "update", taskId: "task-1", acceptance: ["new criterion"] }, 12),
	);
	expectInvalid(() => applyProjectCommand(renamed, { type: "stage", taskId: "task-1", stage: "active" }, 12));

	const reopened = applyProjectCommand(renamed, { type: "reopen", taskId: "task-1" }, 13);
	expect(reopened.tasks[0]).toMatchObject({ stage: "review" });
	expect(reopened.tasks[0]?.acceptances).toHaveLength(1);
	const edited = applyProjectCommand(
		reopened,
		{ type: "update", taskId: "task-1", acceptance: ["new criterion"] },
		14,
	);
	const reaccepted = applyProjectCommand(
		edited,
		{ type: "accept", taskId: "task-1", evidence: { kind: "user", summary: "second sign-off" } },
		15,
	);
	expect(reaccepted.tasks[0]?.acceptances?.map(item => [item.version, item.criteria, item.evidence])).toEqual([
		[1, ["old criterion"], "first sign-off"],
		[2, ["new criterion"], "second sign-off"],
	]);
});

test("legacy tasks backfill one clearly marked sign-off and never duplicate it", () => {
	const base = create(emptyProject("project-1", "/workspace"), "legacy", "Legacy task", 1, {
		acceptance: ["legacy criterion"],
	});
	const legacyTask = (override: Partial<ProjectTask>): ProjectSnapshot => ({
		...base,
		tasks: [{ ...base.tasks[0]!, ...override }],
	});
	const withEvidence = legacyTask({
		stage: "done",
		evidence: [{ kind: "check", summary: "legacy evidence", at: 500 }],
		updatedAt: 900,
	});
	const reopened = applyProjectCommand(withEvidence, { type: "reopen", taskId: "legacy" }, 1000);
	expect(reopened.tasks[0]?.acceptances).toEqual([
		{ version: 1, at: 500, criteria: ["legacy criterion"], evidence: "legacy evidence", legacy: true },
	]);
	const accepted = applyProjectCommand(
		reopened,
		{ type: "accept", taskId: "legacy", evidence: { kind: "user", summary: "new evidence" } },
		1001,
	);
	expect(accepted.tasks[0]?.acceptances?.map(item => item.version)).toEqual([1, 2]);
	expect(accepted.tasks[0]?.acceptances?.filter(item => item.legacy)).toHaveLength(1);

	const withoutEvidence = legacyTask({ stage: "done", evidence: [], updatedAt: 900 });
	const unknown = applyProjectCommand(withoutEvidence, { type: "reopen", taskId: "legacy" }, 1000);
	expect(unknown.tasks[0]?.acceptances).toEqual([
		{
			version: 1,
			at: 900,
			criteria: ["legacy criterion"],
			evidence: LEGACY_ACCEPTANCE_NOTE,
			legacy: true,
			atUnknown: true,
		},
	]);

	const fresh = create(emptyProject("project-1", "/workspace"), "fresh", "Fresh review", 1, {
		acceptance: ["initial"],
	});
	const freshReview = applyProjectCommand(fresh, { type: "stage", taskId: "fresh", stage: "review" }, 2);
	const freshEdited = applyProjectCommand(
		freshReview,
		{ type: "update", taskId: "fresh", acceptance: ["changed"] },
		3,
	);
	expect(freshEdited.tasks[0]).not.toHaveProperty("acceptances");
});

test("cancel, archive, restore and reopen keep daily summary counts and history separate", () => {
	let snapshot = emptyProject("project-1", "/workspace");
	for (const [index, id] of ["done", "cancelled", "archived", "waiting"].entries())
		snapshot = create(snapshot, id, `Task ${index + 1}`, index + 1);
	snapshot = applyProjectCommand(snapshot, { type: "stage", taskId: "done", stage: "review" }, 10);
	snapshot = applyProjectCommand(
		snapshot,
		{ type: "accept", taskId: "done", evidence: { kind: "user", summary: "shipped" } },
		11,
	);
	snapshot = applyProjectCommand(
		snapshot,
		{ type: "waiting", taskId: "waiting", waiting: { kind: "user", reason: "confirm scope" } },
		12,
	);
	snapshot = applyProjectCommand(snapshot, { type: "focus", taskId: "waiting", focus: true }, 13);
	snapshot = applyProjectCommand(snapshot, { type: "focus", taskId: "cancelled", focus: true }, 14);
	snapshot = applyProjectCommand(snapshot, { type: "focus", taskId: "archived", focus: true }, 15);
	expect(projectSummary(snapshot)).toMatchObject({ total: 4, done: 1, focused: 3, waiting: 1 });

	const cancelled = applyProjectCommand(snapshot, { type: "cancel", taskId: "cancelled", reason: "duplicate" }, 20);
	expect(cancelled.tasks.find(task => task.id === "cancelled")).toMatchObject({
		stage: "queued",
		focus: false,
		cancelled: { reason: "duplicate", at: 20 },
	});
	expect(projectSummary(cancelled)).toMatchObject({ total: 3, done: 1, focused: 2, waiting: 1 });
	expectInvalid(() => applyProjectCommand(cancelled, { type: "cancel", taskId: "cancelled", reason: "again" }, 21));
	const reopened = applyProjectCommand(cancelled, { type: "reopen", taskId: "cancelled" }, 22);
	expect(reopened.tasks.find(task => task.id === "cancelled")).toMatchObject({
		stage: "queued",
		cancellationHistory: [{ reason: "duplicate", at: 20, reopenedAt: 22 }],
	});
	expect(reopened.tasks.find(task => task.id === "cancelled")).not.toHaveProperty("cancelled");
	expect(projectSummary(reopened)).toMatchObject({ total: 4, done: 1, waiting: 1 });

	const archived = applyProjectCommand(reopened, { type: "archive", taskId: "archived" }, 23);
	expect(archived.tasks.find(task => task.id === "archived")).toMatchObject({
		stage: "queued",
		focus: false,
		archivedAt: 23,
	});
	expect(projectSummary(archived)).toMatchObject({ total: 3, focused: 1 });
	const archivedDone = applyProjectCommand(archived, { type: "archive", taskId: "done" }, 24);
	expect(projectSummary(archivedDone)).toMatchObject({ total: 2, done: 0 });
	const restored = applyProjectCommand(archivedDone, { type: "restore", taskId: "done" }, 25);
	expect(projectSummary(restored)).toMatchObject({ total: 3, done: 1 });
	expect(restored.tasks.find(task => task.id === "done")).toMatchObject({ stage: "done" });
	expect(restored.tasks.find(task => task.id === "done")).not.toHaveProperty("archivedAt");
});

test("shared attention and summary accept protocol-mapped wire tasks with focus/focused adaptation", () => {
	const wireTasks = [
		{
			stage: "review" as const,
			focused: true,
			waiting: { kind: "user" as const, reason: "confirm" },
		},
		{ stage: "active" as const, focused: true, waiting: { kind: "dependency" as const, reason: "wait" } },
		{ stage: "queued" as const, focused: false, cancelled: { reason: "duplicate", at: 1 } },
		{ stage: "active" as const, focused: false, archivedAt: 2 },
		{ stage: "done" as const, focused: false },
		{
			stage: "queued" as const,
			focused: false,
			waiting: { kind: "approval" as const, reason: "approve" },
		},
	];
	expect(wireTasks.map(task => taskNeedsAttention(task))).toEqual([true, false, false, false, false, true]);
	expect(summarizeProjectTasks(wireTasks.map(task => ({ ...task, focus: task.focused })))).toEqual({
		total: 4,
		done: 1,
		focused: 2,
		waiting: 2,
		waitingKinds: ["user", "approval"],
	});
});
