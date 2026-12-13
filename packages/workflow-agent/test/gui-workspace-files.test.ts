import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listWorkspaceFiles, openWorkspaceFile, previewWorkspaceFile } from "../src/gui/workspace-files";

async function withWorkspace(run: (workspace: string, temp: string) => Promise<void>): Promise<void> {
	const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gui-workspace-files-")));
	const workspace = path.join(temp, "workspace");
	try {
		await fs.mkdir(workspace);
		await run(workspace, temp);
	} finally {
		await fs.rm(temp, { recursive: true, force: true });
	}
}

test("lists immediate children with directory entries first and workspace-relative paths", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "目录", "file.txt"), "preview");
		await Bun.write(path.join(workspace, "a.txt"), "root");
		expect(await listWorkspaceFiles(workspace)).toEqual({
			path: "",
			entries: [
				{ path: "目录", name: "目录", kind: "directory" },
				{ path: "a.txt", name: "a.txt", kind: "file" },
			],
			truncated: false,
			partial: false,
			scanned: 2,
			total: 2,
			offset: 0,
		});
		expect((await listWorkspaceFiles(workspace, "./目录")).entries).toEqual([
			{ path: "目录/file.txt", name: "file.txt", kind: "file" },
		]);
	});
});

test("pages directories over 200 entries and searches file names without losing containment", async () => {
	await withWorkspace(async workspace => {
		await Promise.all(Array.from({ length: 200 }, (_, i) => Bun.write(path.join(workspace, `item-${i}`), "")));
		const first = await listWorkspaceFiles(workspace);
		expect(first.entries).toHaveLength(200);
		expect(first).toMatchObject({ total: 200, offset: 0, truncated: false });
		expect(first.nextOffset).toBeUndefined();

		await Bun.write(path.join(workspace, "item-200"), "");
		const boundary = await listWorkspaceFiles(workspace);
		expect(boundary.entries).toHaveLength(200);
		expect(boundary).toMatchObject({ total: 201, offset: 0, truncated: true, nextOffset: 200 });
		const second = await listWorkspaceFiles(workspace, "", { offset: boundary.nextOffset });
		expect(second.entries).toHaveLength(1);
		expect(second.total).toBe(201);
		expect(second.offset).toBe(200);
		expect(second.truncated).toBe(false);
		expect(new Set([...boundary.entries, ...second.entries].map(entry => entry.name)).size).toBe(201);

		const search = await listWorkspaceFiles(workspace, "", { query: "ITEM-19" });
		expect(search.total).toBe(11);
		expect(search.entries.map(entry => entry.name)).toContain("item-19");
		expect(search.entries.every(name => name.name.includes("item-19"))).toBe(true);
		expect(search).toMatchObject({ offset: 0, query: "ITEM-19", truncated: false });
		const noMatch = await listWorkspaceFiles(workspace, "", { query: "missing" });
		expect(noMatch.entries).toEqual([]);
		expect(noMatch.total).toBe(0);
	});
});

test("filename search scans past the plain listing scan budget", async () => {
	await withWorkspace(async workspace => {
		for (let start = 0; start < 2_050; start += 200) {
			await Promise.all(
				Array.from({ length: Math.min(200, 2_050 - start) }, (_, offset) =>
					Bun.write(path.join(workspace, `item-${start + offset}`), ""),
				),
			);
		}
		const search = await listWorkspaceFiles(workspace, "", { query: "item" });
		expect(search).toMatchObject({ partial: false, scanned: 2_050, total: 2_050, truncated: true });
		const plain = await listWorkspaceFiles(workspace);
		expect(plain).toMatchObject({ partial: true, scanned: 2_000, total: 2_000 });
	});
});

test("a capped search reports a partial scan instead of a complete directory", async () => {
	await withWorkspace(async workspace => {
		await Promise.all(Array.from({ length: 6 }, (_, i) => Bun.write(path.join(workspace, `item-${i}`), "")));
		const limited = await listWorkspaceFiles(workspace, "", { query: "item", scanLimit: 3 });
		expect(limited).toMatchObject({ partial: true, scanned: 3, truncated: true });
		expect(limited.total).toBeLessThanOrEqual(3);
		const complete = await listWorkspaceFiles(workspace, "", { query: "item", scanLimit: 10 });
		expect(complete).toMatchObject({ partial: false, scanned: 6, total: 6, truncated: false });
	});
});

test("rejects relative traversal, absolute paths, and junctions for workspace actions", async () => {
	await withWorkspace(async (workspace, temp) => {
		const outside = path.join(temp, "outside");
		await Bun.write(path.join(outside, "private.txt"), "synthetic outside data");
		await fs.symlink(outside, path.join(workspace, "linked"), process.platform === "win32" ? "junction" : "dir");
		expect((await listWorkspaceFiles(workspace)).entries).toEqual([]);
		await expect(listWorkspaceFiles(workspace, "linked")).rejects.toThrow();
		for (const target of [
			"../outside/private.txt",
			"..\\outside\\private.txt",
			"linked/private.txt",
			path.join(outside, "private.txt"),
			"C:private.txt",
		]) {
			await expect(previewWorkspaceFile(workspace, target)).rejects.toThrow();
			await expect(openWorkspaceFile(workspace, target)).rejects.toThrow();
		}
		await expect(listWorkspaceFiles(path.join(workspace, "linked"))).rejects.toThrow();
	});
});

test("shows UTF-8 text with spaces and Chinese names and omits binary content", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "测试.txt"), "测试\n");
		await Bun.write(path.join(workspace, "我的 文件.md"), "空格与中文\n");
		await Bun.write(path.join(workspace, "data.bin"), new Uint8Array([65, 0, 66]));
		expect(await previewWorkspaceFile(workspace, "测试.txt")).toMatchObject({
			path: "测试.txt",
			size: 7,
			content: "测试\n",
			truncated: false,
			offset: 0,
			endOffset: 7,
		});
		expect((await previewWorkspaceFile(workspace, "./我的 文件.md")).content).toBe("空格与中文\n");
		expect(await previewWorkspaceFile(workspace, "data.bin")).toMatchObject({
			path: "data.bin",
			size: 3,
			truncated: false,
			offset: 0,
			reason: "binary",
		});
	});
});

test("explains non-UTF-8 files instead of returning replacement text", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "latin1.txt"), new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
		const preview = await previewWorkspaceFile(workspace, "latin1.txt");
		expect(preview).toMatchObject({ path: "latin1.txt", size: 4, reason: "encoding" });
		expect(preview.content).toBeUndefined();
	});
});

test("truncates a large preview by bytes without breaking a UTF-8 character and continues from a safe offset", async () => {
	await withWorkspace(async workspace => {
		const prefix = "x".repeat(65_535);
		const original = `${prefix}中tail`;
		await Bun.write(path.join(workspace, "large.txt"), original);
		const first = await previewWorkspaceFile(workspace, "large.txt");
		expect(first).toMatchObject({
			path: "large.txt",
			size: 65_542,
			content: prefix,
			truncated: true,
			offset: 0,
			endOffset: 65_535,
			nextOffset: 65_535,
		});
		const second = await previewWorkspaceFile(workspace, "large.txt", first.nextOffset);
		expect(second).toMatchObject({ content: "中tail", truncated: false, offset: 65_535, endOffset: 65_542 });
		expect(`${first.content ?? ""}${second.content ?? ""}`).toBe(original);
	});
});

test("preview reflects external rewrites, deletion and same-name recreation", async () => {
	await withWorkspace(async workspace => {
		const file = path.join(workspace, "foo.md");
		await Bun.write(file, "这是旧版本\n");
		const before = await previewWorkspaceFile(workspace, "foo.md");
		expect(before.content).toBe("这是旧版本\n");

		await Bun.write(file, "这是新版本\n");
		const rewritten = await previewWorkspaceFile(workspace, "foo.md");
		expect(rewritten.content).toBe("这是新版本\n");
		expect(rewritten.modifiedAt).toBeGreaterThanOrEqual(before.modifiedAt);

		await fs.rm(file);
		await expect(previewWorkspaceFile(workspace, "foo.md")).rejects.toThrow();

		await Bun.write(file, "同名重建\n");
		const recreated = await previewWorkspaceFile(workspace, "foo.md");
		expect(recreated.content).toBe("同名重建\n");

		await fs.rename(file, path.join(workspace, "moved.md"));
		await expect(previewWorkspaceFile(workspace, "foo.md")).rejects.toThrow();
		expect((await previewWorkspaceFile(workspace, "moved.md")).content).toBe("同名重建\n");
	});
});

test("listing reflects a directory that was replaced under the same relative path", async () => {
	await withWorkspace(async workspace => {
		await Bun.write(path.join(workspace, "docs", "old.txt"), "old");
		expect((await listWorkspaceFiles(workspace, "docs/")).entries.map(entry => entry.name)).toEqual(["old.txt"]);

		await fs.rm(path.join(workspace, "docs"), { recursive: true });
		await Bun.write(path.join(workspace, "docs", "new.txt"), "new");
		expect((await listWorkspaceFiles(workspace, "docs")).entries.map(entry => entry.name)).toEqual(["new.txt"]);
	});
});
