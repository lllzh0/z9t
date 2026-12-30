import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectStore } from "../src/project/store";

async function fixture(): Promise<{ root: string; home: string; workspace: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-write-failure-"));
	const home = path.join(root, "home");
	const created = path.join(root, "workspace");
	await fs.mkdir(created, { recursive: true });
	return { root, home, workspace: await fs.realpath(created) };
}

async function blockWrites(file: string, dir: string): Promise<() => Promise<void>> {
	if (process.platform === "win32") {
		await fs.chmod(file, 0o444);
		return () => fs.chmod(file, 0o644);
	}
	await fs.chmod(dir, 0o500);
	return () => fs.chmod(dir, 0o700);
}

test("a rejected atomic save is not reported as success, keeps the complete previous file and can be retried", async () => {
	const f = await fixture();
	let release: (() => Promise<void>) | undefined;
	try {
		const store = await ProjectStore.open(f.home, f.workspace);
		const created = await store.apply({ type: "create", title: "保存前任务" }, 0);
		const taskId = created.tasks[0]!.id;
		const before = await Bun.file(store.file).text();

		release = await blockWrites(store.file, store.dir);
		let rejected = false;
		try {
			await store.apply({ type: "update", taskId, title: "不应落盘" }, created.revision);
		} catch {
			rejected = true;
		}
		expect(rejected).toBe(true);
		expect(await Bun.file(store.file).text()).toBe(before);
		expect((await fs.readdir(store.dir)).filter(name => name.endsWith(".tmp"))).toEqual([]);

		const reopened = await ProjectStore.open(f.home, f.workspace);
		expect(await reopened.read()).toEqual(created);
		await release();
		release = undefined;

		const recovered = await reopened.apply(
			{ type: "update", taskId, title: "恢复后保存" },
			created.revision,
		);
		expect(recovered.revision).toBe(created.revision + 1);
		expect(recovered.tasks[0]?.title).toBe("恢复后保存");
		const reread = await (await ProjectStore.open(f.home, f.workspace)).read();
		expect(reread).toEqual(recovered);
	} finally {
		await release?.().catch(() => {});
		await fs.rm(f.root, { recursive: true, force: true });
	}
});

test("a truncated project file is preserved verbatim, blocks writes and reads back after repair", async () => {
	const f = await fixture();
	try {
		const store = await ProjectStore.open(f.home, f.workspace);
		const created = await store.apply({ type: "create", title: "完整任务" }, 0);
		const complete = await Bun.file(store.file).text();
		const truncated = complete.slice(0, Math.floor(complete.length / 2));
		await Bun.write(store.file, truncated);

		await expect(store.read()).rejects.toMatchObject({
			code: "corrupt",
			preservedPath: expect.any(String),
		});
		await expect(store.apply({ type: "create", title: "损坏时不可写" }, created.revision)).rejects.toMatchObject({
			code: "corrupt",
		});
		expect(await Bun.file(store.file).text()).toBe(truncated);
		const preserved = (await fs.readdir(store.dir)).filter(name => name.startsWith("project.json.corrupt-"));
		expect(preserved).toHaveLength(1);
		expect(await Bun.file(path.join(store.dir, preserved[0]!)).text()).toBe(truncated);

		await Bun.write(store.file, complete);
		const reopened = await ProjectStore.open(f.home, f.workspace);
		expect(await reopened.read()).toEqual(created);
		const repaired = await reopened.apply(
			{ type: "update", taskId: created.tasks[0]!.id, title: "修复后保存" },
			created.revision,
		);
		expect(repaired.revision).toBe(created.revision + 1);
		expect(repaired.tasks[0]?.title).toBe("修复后保存");
	} finally {
		await fs.rm(f.root, { recursive: true, force: true });
	}
});
