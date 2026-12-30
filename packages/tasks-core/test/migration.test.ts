import { expect, test } from "bun:test";
import { parseSnapshot, ProjectStore } from "../src";
import { enableRunStorage, readRunStorage } from "../src/migration";
import { location, MemoryIO } from "./project-fixture";

async function legacyBoard() {
	const io = new MemoryIO();
	const place = location({ workspace: "/current", storageWorkspace: "/stored" });
	const store = new ProjectStore(place, io);
	const board = await store.apply({ type: "create", title: "带历史的任务", acceptance: ["保留会话与来源"] }, 0);
	await store.apply(
		{
			type: "startSession",
			taskId: board.tasks[0].id,
			session: { presetId: "local", sessionId: "session" },
		},
		board.revision,
	);
	const source = JSON.parse(io.files.get(place.file)!);
	io.writes.length = 0;
	return { io, place, source, store };
}

test("reading v1 is passive and an explicit upgrade preserves links, project identity and the exact original record", async () => {
	const { io, place, source, store } = await legacyBoard();
	const preview = await readRunStorage(place, io);
	expect(preview.schemaVersion).toBe(1);
	expect(preview.workspace).toBe(place.workspace);
	expect(io.writes).toEqual([]);
	const upgraded = await enableRunStorage(place, io, source.revision);
	expect(upgraded).toMatchObject({ schemaVersion: 2, revision: source.revision + 1, runs: [], tasks: source.tasks });
	expect(io.writes).toEqual([place.file + ".v1.bak", place.file]);
	expect(JSON.parse(io.files.get(place.file + ".v1.bak")!)).toEqual(source);
	expect(JSON.parse(io.files.get(place.file)!)).toEqual({ ...upgraded, workspace: place.storageWorkspace });
	expect(await readRunStorage(place, io)).toEqual(upgraded);
	expect(await enableRunStorage(place, io, source.revision)).toEqual(upgraded);
	expect(io.writes).toHaveLength(2);
	await expect(store.apply({ type: "create", title: "旧端写入" }, upgraded.revision)).rejects.toThrow("schemaVersion");
	expect(io.writes).toHaveLength(2);
});

test("unreadable or failed backups and interrupted replacement leave v1 usable and retryable", async () => {
	for (const failure of ["backup", "verification", "replace"]) {
		const { io, place, source, store } = await legacyBoard();
		const write = io.writeAtomicJson.bind(io);
		io.writeAtomicJson = async (file, document) => {
			if (failure === "backup" || (failure === "replace" && file === place.file)) throw new Error("fixture I/O");
			await write(file, failure === "verification" ? { ...source, tasks: [] } : document);
		};
		await expect(enableRunStorage(place, io, source.revision)).rejects.toThrow();
		expect(await store.read()).toEqual({ ...source, workspace: place.workspace });
		io.writeAtomicJson = write;
		if (failure === "verification") {
			await expect(enableRunStorage(place, io, source.revision)).rejects.toThrow("备份");
			expect(JSON.parse(io.files.get(place.file + ".v1.bak")!).tasks).toEqual([]);
		} else {
			expect((await enableRunStorage(place, io, source.revision)).schemaVersion).toBe(2);
		}
	}
});

test("a stale confirmation, duplicate task IDs, unknown versions and foreign workspaces cannot be upgraded", async () => {
	const { io, place, source } = await legacyBoard();
	await expect(enableRunStorage(place, io, source.revision - 1)).rejects.toThrow("修改");
	for (const bad of [
		{ ...source, schemaVersion: 9 },
		{ ...source, workspace: "/other" },
		{ ...source, tasks: [...source.tasks, { ...source.tasks[0], number: 2 }] },
		{ ...source, runs: [{ id: "would-be-lost" }] },
	]) {
		io.files.set(place.file, JSON.stringify(bad));
		await expect(enableRunStorage(place, io, source.revision)).rejects.toThrow();
	}
	expect(io.writes).toEqual([]);
	expect(() => parseSnapshot({ ...source, schemaVersion: 2, runs: [] })).toThrow("schemaVersion");
});
