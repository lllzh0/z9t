import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProjectLocation } from "../src/project/location";
import { ProjectStore } from "../src/project/store";
import { digest } from "../src/storage";
import { registerWorkspaceMove } from "../src/workspace-moves";

function rejectionCodeOf(error: unknown): string {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string") return code;
	}
	return String(error);
}

async function rejectionCode(run: () => Promise<unknown>): Promise<string | undefined> {
	try {
		await run();
		return undefined;
	} catch (error) {
		return rejectionCodeOf(error);
	}
}

test("resolveProjectLocation canonicalizes a direct workspace without creating storage", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-location-direct-"));
	try {
		const home = path.join(root, "home");
		const created = path.join(root, "workspace");
		await fs.mkdir(created, { recursive: true });
		const workspace = await fs.realpath(created);
		const dotDot = `${workspace}${path.sep}..${path.sep}${path.basename(workspace)}${path.sep}`;
		const expected = {
			projectId: digest(workspace),
			dir: path.join(home, "projects", digest(workspace)),
			workspace,
			storageWorkspace: workspace,
		};

		expect(await resolveProjectLocation(home, dotDot)).toEqual(expected);
		expect(await resolveProjectLocation(home, workspace)).toEqual(expected);
		await expect(fs.stat(home)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(fs.stat(path.join(root, "projects"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("resolveProjectLocation follows a registered move without adding files or directories", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-location-registered-"));
	try {
		const home = path.join(root, "home");
		const previousDir = path.join(root, "previous");
		const currentDir = path.join(root, "current");
		await fs.mkdir(previousDir, { recursive: true });
		const previous = await fs.realpath(previousDir);
		await fs.rename(previousDir, currentDir);
		const current = await fs.realpath(currentDir);
		await registerWorkspaceMove(home, previous, current);
		const homeBefore = (await fs.readdir(home)).sort();
		const projectId = digest(previous);

		const location = await resolveProjectLocation(home, current);

		expect(location).toEqual({
			projectId,
			dir: path.join(home, "projects", projectId),
			workspace: current,
			storageWorkspace: previous,
		});
		expect((await fs.readdir(home)).sort()).toEqual(homeBefore);
		expect(homeBefore).not.toContain("projects");
		await expect(fs.stat(path.join(home, "projects"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("an unmigrated workspace rejects another workspace's project snapshot on read and apply without overwriting it", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-location-foreign-"));
	try {
		const home = path.join(root, "home");
		const aDir = path.join(root, "workspace-a");
		const bDir = path.join(root, "workspace-b");
		await fs.mkdir(aDir, { recursive: true });
		await fs.mkdir(bDir, { recursive: true });
		const a = await fs.realpath(aDir);
		const b = await fs.realpath(bDir);
		const storeA = await ProjectStore.open(home, a);
		const snapshotA = await storeA.apply({ type: "create", title: "A 的任务" }, 0);
		const foreignText = await Bun.file(storeA.file).text();
		const storeB = await ProjectStore.open(home, b);
		expect(storeB.projectId).not.toBe(storeA.projectId);
		await fs.mkdir(storeB.dir, { recursive: true });
		await Bun.write(storeB.file, foreignText);

		const readCode = await rejectionCode(() => storeB.read());
		const applyCode = await rejectionCode(() =>
			storeB.apply({ type: "create", title: "B 的新任务" }, snapshotA.revision),
		);
		expect({
			readCode,
			applyCode,
			foreignSnapshotIntact: (await Bun.file(storeB.file).text()) === foreignText,
			originalFileUnchanged: (await Bun.file(storeA.file).text()) === foreignText,
		}).toEqual({
			readCode: "invalid",
			applyCode: "invalid",
			foreignSnapshotIntact: true,
			originalFileUnchanged: true,
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a registered migration matches the original storage workspace and project directory while exposing the new path", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-location-migrated-"));
	try {
		const home = path.join(root, "home");
		const aDir = path.join(root, "workspace-a");
		const movedDir = path.join(root, "workspace-moved");
		await fs.mkdir(aDir, { recursive: true });
		const a = await fs.realpath(aDir);
		const storeA = await ProjectStore.open(home, a);
		const snapshotA = await storeA.apply({ type: "create", title: "迁移前任务" }, 0);
		const originalId = storeA.projectId;
		const originalDir = storeA.dir;
		const originalText = await Bun.file(storeA.file).text();

		await fs.rename(aDir, movedDir);
		await registerWorkspaceMove(home, a, movedDir);
		const moved = await fs.realpath(movedDir);
		const relocated = await ProjectStore.open(home, moved);
		expect(relocated.projectId).toBe(originalId);
		expect(relocated.dir).toBe(originalDir);
		expect(relocated.dir).toBe(path.join(home, "projects", originalId));
		const read = await relocated.read();
		expect(read).toEqual({ ...snapshotA, workspace: moved });
		expect(read.projectId).toBe(originalId);
		expect(read.workspace).toBe(moved);
		expect(await Bun.file(storeA.file).text()).toBe(originalText);
		const rawBefore = JSON.parse(originalText) as { projectId: string; workspace: string };
		expect(rawBefore).toMatchObject({ projectId: originalId, workspace: a });

		const updated = await relocated.apply({ type: "create", title: "迁移后任务" }, snapshotA.revision);
		expect(updated).toMatchObject({ projectId: originalId, workspace: moved, revision: snapshotA.revision + 1 });
		expect(updated.tasks.map(task => task.title)).toEqual(["迁移前任务", "迁移后任务"]);
		const rawAfter = JSON.parse(await Bun.file(storeA.file).text()) as {
			projectId: string;
			workspace: string;
			revision: number;
			tasks: { title: string }[];
		};
		expect(rawAfter).toMatchObject({ projectId: originalId, workspace: a, revision: snapshotA.revision + 1 });
		expect(rawAfter.tasks.map(task => task.title)).toEqual(["迁移前任务", "迁移后任务"]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
