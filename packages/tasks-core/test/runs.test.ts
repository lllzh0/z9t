import { expect, test } from "bun:test";
import { applyProjectCommand, emptyProject } from "../src";
import { enableRunStorage } from "../src/migration";
import { recordRunEvent, type RunEvent } from "../src/runs";
import { location, MemoryIO } from "./project-fixture";

async function fixture() {
	const io = new MemoryIO();
	const place = location();
	const board = applyProjectCommand(emptyProject(place.projectId, place.workspace), {
		type: "create",
		title: "执行一次",
	});
	const taskId = board.tasks[0].id;
	const session = { presetId: "fixture", sessionId: "session" };
	const linked = applyProjectCommand(board, { type: "startSession", taskId, session });
	io.files.set(place.file, JSON.stringify(linked));
	const project = await enableRunStorage(place, io, linked.revision);
	const prepare: RunEvent = {
		type: "prepare",
		eventId: "prepare-1",
		sequence: 1,
		at: 100,
		session,
		role: "implementation",
		criteriaVersion: null,
	};
	return { project, taskId, prepare };
}

test("a request receipt starts only on acceptance and delayed running events cannot undo a stop", async () => {
	const { project, taskId, prepare } = await fixture();
	const record = (board: typeof project, event: RunEvent) =>
		recordRunEvent(board, taskId, "request", event, board.revision);
	const prepared = record(project, prepare);
	expect(prepared.tasks[0].stage).toBe("queued");
	const accepted: RunEvent = { type: "accepted", eventId: "ack", at: 103, sequence: 2 };
	const active = record(prepared, accepted);
	expect(active.tasks[0].stage).toBe("active");
	expect(active.runs[0].startedAt).toBe(103);
	expect(recordRunEvent(active, taskId, "request", accepted, prepared.revision)).toBe(active);
	const stopped = record(active, { type: "stopped", eventId: "stop", sequence: 4, at: 107 });
	expect(stopped.runs[0]).toMatchObject({ state: "stopped", endedAt: 107 });
	expect(record(stopped, { type: "running", eventId: "late", sequence: 3, at: 106 })).toBe(stopped);
	expect(record(stopped, { type: "running", eventId: "again", sequence: 5, at: 109 })).toBe(stopped);
	expect(stopped.tasks[0].stage).toBe("active");
});

test("a lost receipt needs reconciliation, and rejecting a prepared message cannot activate it", async () => {
	const { project, taskId, prepare } = await fixture();
	const prepared = recordRunEvent(project, taskId, "request", prepare, project.revision);
	const uncertain = recordRunEvent(
		prepared,
		taskId,
		"request",
		{
			type: "unverified",
			eventId: "disconnect",
			sequence: 2,
			at: 110,
		},
		prepared.revision,
	);
	expect(uncertain.runs[0]).toMatchObject({ state: "unverified", startedAt: null, endedAt: null });
	expect(uncertain.tasks[0].stage).toBe("queued");
	const rejected = recordRunEvent(
		uncertain,
		taskId,
		"request",
		{
			type: "rejected",
			eventId: "refusal",
			sequence: 3,
			at: 111,
		},
		uncertain.revision,
	);
	expect(rejected.runs[0].state).toBe("failed");
	expect(rejected.runs[0].startedAt).toBeNull();
	expect(rejected.tasks[0].stage).toBe("queued");
});

test("an unlinked session or stale event cannot create a run or steal a request ID", async () => {
	const { project, taskId, prepare } = await fixture();
	const other = { ...prepare, session: { presetId: "other", sessionId: "session" } };
	expect(() => recordRunEvent(project, taskId, "request", other, project.revision)).toThrow("关联");
	expect(() => recordRunEvent(project, taskId, "request", prepare, 0)).toThrow("修改");
	const prepared = recordRunEvent(project, taskId, "request", prepare, project.revision);
	expect(() => recordRunEvent(prepared, taskId, "request", { ...prepare, role: "review" }, prepared.revision)).toThrow(
		"请求",
	);
	expect(project.runs).toHaveLength(0);
});
