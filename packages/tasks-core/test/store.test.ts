import { expect, test } from "bun:test";
import { ProjectStorageError, ProjectStore, emptyProject, parseSnapshot, type ProjectSnapshot } from "../src";
import { location, MemoryIO } from "./project-fixture";

function rawSnapshot(snapshot: ProjectSnapshot): unknown {
	return JSON.parse(JSON.stringify(snapshot));
}

test("a missing project reads empty without creating storage and the first apply creates and persists it", async () => {
	const io = new MemoryIO();
	const place = location();
	const store = new ProjectStore(place, io);

	expect(await store.exists()).toBe(false);
	expect(await store.read()).toEqual(emptyProject(place.projectId, place.workspace));
	expect(io.dirs.size).toBe(0);
	expect(io.files.size).toBe(0);
	expect(io.writes).toEqual([]);

	const created = await store.apply({ type: "create", title: " 第一项 " }, 0);
	expect(io.dirs.has(place.dir)).toBe(true);
	expect(io.writes).toEqual([place.file]);
	expect(created).toMatchObject({
		schemaVersion: 1,
		projectId: place.projectId,
		workspace: place.workspace,
		revision: 1,
	});
	expect(created.tasks[0]).toMatchObject({ title: "第一项", number: 1 });
	expect(rawSnapshot(created)).toEqual(JSON.parse(io.files.get(place.file)!));
	expect(await store.exists()).toBe(true);
});

test("a stale revision conflicts with the current snapshot before resolving a prepare callback or writing", async () => {
	const io = new MemoryIO();
	const place = location();
	const store = new ProjectStore(place, io);
	const created = await store.apply({ type: "create", title: "已保存" }, 0);
	const storedText = io.files.get(place.file);
	let prepared = 0;

	await expect(
		store.apply(async () => {
			prepared++;
			return { type: "create", title: "不应执行" };
		}, created.revision - 1),
	).rejects.toMatchObject({ code: "conflict", current: { revision: created.revision } });
	expect(prepared).toBe(0);
	expect(io.writes).toHaveLength(1);
	expect(io.files.get(place.file)).toBe(storedText);

	const updated = await store.apply(async () => {
		prepared++;
		return { type: "update", taskId: created.tasks[0]!.id, title: "已更新" };
	}, created.revision);
	expect(prepared).toBe(1);
	expect(updated.tasks[0]?.title).toBe("已更新");
	expect(updated.revision).toBe(created.revision + 1);
});

test("apply and withLockedSnapshot serialize on the same file lock", async () => {
	const io = new MemoryIO();
	const place = location();
	const store = new ProjectStore(place, io);
	const created = await store.apply({ type: "create", title: "一" }, 0);
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const locked = store.withLockedSnapshot(async snapshot => {
		expect(snapshot.revision).toBe(created.revision);
		entered.resolve();
		await gate.promise;
		return "checked";
	});
	await entered.promise;

	let applySettled = false;
	const applying = store.apply({ type: "create", title: "二" }, created.revision).finally(() => {
		applySettled = true;
	});
	await Promise.resolve();
	await Promise.resolve();
	expect(applySettled).toBe(false);
	expect(io.writes).toHaveLength(1);

	gate.resolve();
	expect(await locked).toBe("checked");
	const after = await applying;
	expect(after.revision).toBe(created.revision + 1);
	expect(after.tasks.map(task => task.title)).toEqual(["一", "二"]);
	expect(io.writes).toHaveLength(2);
});

test("a moved project reads under its new workspace while writes keep the original storage workspace", async () => {
	const io = new MemoryIO();
	const place = location({ workspace: "/new", storageWorkspace: "/old" });
	const stored = {
		schemaVersion: 1,
		projectId: place.projectId,
		workspace: "/old",
		revision: 2,
		updatedAt: 5,
		tasks: [],
	};
	const before = JSON.stringify(stored);
	io.files.set(place.file, before);
	const store = new ProjectStore(place, io);

	const read = await store.read();
	expect(read).toMatchObject({ projectId: place.projectId, workspace: "/new", revision: 2 });
	expect(io.files.get(place.file)).toBe(before);
	expect(await store.exists()).toBe(true);

	const updated = await store.apply({ type: "create", title: "搬移后任务" }, 2);
	expect(updated).toMatchObject({ projectId: place.projectId, workspace: "/new", revision: 3 });
	const raw = JSON.parse(io.files.get(place.file)!) as { workspace: string; projectId: string; revision: number };
	expect(raw).toMatchObject({ workspace: "/old", projectId: place.projectId, revision: 3 });
	expect((await store.read()).workspace).toBe("/new");
	expect((await store.read()).tasks[0]?.title).toBe("搬移后任务");
});

test("a foreign project id or workspace path is rejected on read and apply without overwriting the file", async () => {
	for (const mutation of [{ projectId: "project-b" }, { workspace: "/somewhere-else" }]) {
		const io = new MemoryIO();
		const place = location();
		const foreign = {
			schemaVersion: 1,
			projectId: place.projectId,
			workspace: place.storageWorkspace,
			revision: 1,
			updatedAt: 1,
			tasks: [],
			...mutation,
		};
		const before = JSON.stringify(foreign);
		io.files.set(place.file, before);
		const store = new ProjectStore(place, io);

		await expect(store.read()).rejects.toMatchObject({ code: "invalid" });
		await expect(store.apply({ type: "create", title: "不应写入" }, 1)).rejects.toMatchObject({
			code: "invalid",
		});
		expect(io.files.get(place.file)).toBe(before);
		expect(io.writes).toEqual([]);
	}
});

test("unsupported versions and corrupt documents block writes and propagate their failure codes", async () => {
	const io = new MemoryIO();
	const place = location();
	const unsupported = JSON.stringify({
		schemaVersion: 2,
		projectId: place.projectId,
		workspace: place.storageWorkspace,
		revision: 3,
		updatedAt: 1,
		tasks: [],
	});
	io.files.set(place.file, unsupported);
	const store = new ProjectStore(place, io);
	let prepared = 0;
	await expect(
		store.apply(async () => {
			prepared++;
			return { type: "create", title: "不应写入" };
		}, 3),
	).rejects.toMatchObject({ code: "invalid" });
	expect(prepared).toBe(0);
	expect(io.files.get(place.file)).toBe(unsupported);
	expect(io.writes).toEqual([]);

	const corrupt = "{truncated";
	io.files.set(place.file, corrupt);
	await expect(store.read()).rejects.toMatchObject({
		code: "corrupt",
		preservedPath: `${place.file}.corrupt-test.json`,
	});
	await expect(store.apply({ type: "create", title: "不应写入" }, 3)).rejects.toMatchObject({
		code: "corrupt",
	});
	expect(io.files.get(place.file)).toBe(corrupt);
	expect(io.writes).toEqual([]);
});

test("a failed atomic write rejects instead of reporting success and the recovered write succeeds", async () => {
	const io = new MemoryIO();
	const place = location();
	const store = new ProjectStore(place, io);
	const created = await store.apply({ type: "create", title: "安全版本" }, 0);
	const taskId = created.tasks[0]!.id;
	const storedText = io.files.get(place.file);

	io.failWrites = new Error("disk full");
	await expect(store.apply({ type: "update", taskId, title: "未落盘" }, created.revision)).rejects.toThrow(
		"disk full",
	);
	expect(io.files.get(place.file)).toBe(storedText);

	const reopened = new ProjectStore(place, io);
	expect(await reopened.read()).toEqual(created);
	const recovered = await reopened.apply({ type: "update", taskId, title: "重试成功" }, created.revision);
	expect(recovered.revision).toBe(created.revision + 1);
	expect(recovered.tasks[0]?.title).toBe("重试成功");
	expect((await new ProjectStore(place, io).read()).tasks[0]?.title).toBe("重试成功");
});

test("parseSnapshot keeps duplicate task numbers corrupt and backfills missing numbers", () => {
	const base: ProjectSnapshot = {
		...emptyProject("project-a", "/workspace"),
		revision: 1,
		tasks: [
			{
				id: "task-1",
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
	};
	expect(parseSnapshot(rawSnapshot(base)).tasks[0]?.number).toBe(1);
	const duplicate = {
		...base,
		tasks: [
			{ ...base.tasks[0]!, number: 2 },
			{ ...base.tasks[0]!, id: "task-2", number: 2 },
		],
	};
	expect(() => parseSnapshot(duplicate)).toThrow(ProjectStorageError);
	expect(() => parseSnapshot({ ...base, schemaVersion: 2 })).toThrow(ProjectStorageError);
});
