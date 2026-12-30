import * as fs from "node:fs/promises";
import * as path from "node:path";
import { gitInfo, requireGit } from "@oh-my-pi/pi-natives/vcs";
import type { VersionRef } from "@z9t/tasks-core";
import { collectProductDiff } from "../review/diff";
import type { RunState } from "../runtime/state";

const excluded = new Set([".git", "node_modules", ".z9t", ".cache"]);
const maxBytes = 32 * 1024 * 1024;
const maxFiles = 3000;

/** A partial scan or redacted diff must never certify the current worktree. */
export async function workspaceVersion(workspace: string, state?: RunState): Promise<VersionRef> {
	try {
		if (gitInfo(workspace)) {
			if (!state || state.cwd !== workspace) return { kind: "unknown" };
			const repo = requireGit(workspace);
			const head = (await repo.headSha()) ?? null;
			const diff = await collectProductDiff(state);
			if (!diff.complete || !diff.allowContextReads || head !== ((await repo.headSha()) ?? null))
				return { kind: "unknown" };
			if (!diff.files.length && head) return { kind: "commit", commit: head };
			return { kind: "working", base: head, digest: diff.id };
		}
		const manifest: Array<{ path: string; digest: string }> = [];
		let bytes = 0;
		const walk = async (dir: string): Promise<void> => {
			const children = await fs.readdir(dir, { withFileTypes: true });
			for (const child of children) {
				if (excluded.has(child.name)) continue;
				const filename = path.join(dir, child.name);
				if (child.isSymbolicLink()) throw new Error("link");
				if (child.isDirectory()) {
					await walk(filename);
					continue;
				}
				if (!child.isFile() || manifest.length >= maxFiles) throw new Error("unsupported");
				const stat = await fs.lstat(filename);
				bytes += stat.size;
				if (bytes > maxBytes) throw new Error("budget");
				const digest = new Bun.CryptoHasher("sha256");
				for await (const chunk of Bun.file(filename).stream()) digest.update(chunk);
				const after = await fs.lstat(filename);
				if (stat.size !== after.size || after.mtimeMs !== stat.mtimeMs || after.isSymbolicLink())
					throw new Error("changed");
				manifest.push({
					path: path.relative(workspace, filename).replaceAll("\\", "/"),
					digest: digest.digest("hex"),
				});
			}
		};
		await walk(workspace);
		manifest.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
		return {
			kind: "working",
			base: null,
			digest: new Bun.CryptoHasher("sha256").update(JSON.stringify(manifest)).digest("hex"),
			manifest,
		};
	} catch {
		return { kind: "unknown" };
	}
}
