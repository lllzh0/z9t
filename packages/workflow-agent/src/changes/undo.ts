import type { RunState } from "../runtime/state";
import type { Change } from "./journal";

export function latestFileTurn(state: Pick<RunState, "journal">): Change[] {
	return state.journal.latestTurn();
}

export type RestoreAction = "delete" | "overwrite" | "recreate";

export interface RestorePreview {
	files: { path: string; action: RestoreAction; changes: number }[];
	deleteCount: number;
	overwriteCount: number;
	recreateCount: number;
}

/**
 * Describe what restoring a set of journal entries would do. A file created by
 * the turn is deleted, a file deleted by the turn is recreated, and every other
 * file is overwritten with its pre-change text. The first recorded change for a
 * path decides the action, so create-then-edit still restores to "not exist".
 */
export function describeRestore(changes: Change[]): RestorePreview {
	const byPath = new Map<string, { path: string; action: RestoreAction; changes: number }>();
	for (const change of changes) {
		const existing = byPath.get(change.path);
		if (existing) {
			existing.changes++;
			continue;
		}
		byPath.set(change.path, {
			path: change.path,
			action: change.before === null ? "delete" : change.after === null ? "recreate" : "overwrite",
			changes: 1,
		});
	}
	const files = [...byPath.values()];
	return {
		files,
		deleteCount: files.filter(file => file.action === "delete").length,
		overwriteCount: files.filter(file => file.action === "overwrite").length,
		recreateCount: files.filter(file => file.action === "recreate").length,
	};
}

/** One approval covers the selected files; recheck after approval and queue waits. */
export async function restoreFileChanges(
	state: Pick<RunState, "cwd" | "policy" | "journal" | "jobs">,
	changes: Change[],
	ensureIdle: () => void,
): Promise<void> {
	const request = {
		tool: "file-restore",
		kind: "write" as const,
		target: state.cwd,
		parameters: {
			changes: changes.map(change => change.id),
			files: [...new Set(changes.map(change => change.path))],
		},
	};
	const beforeWrite = () => {
		ensureIdle();
		if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行；先停止任务再恢复文件。");
		state.policy.checkMode(request);
	};
	const validate = async () => {
		beforeWrite();
		for (const change of changes) {
			if ((await state.policy.resolvePath(change.path, "write")) !== change.path)
				throw new Error("恢复路径发生变化");
		}
		beforeWrite();
	};
	await validate();
	await state.policy.authorize(request);
	await state.journal.restoreMany(request.parameters.changes, { prepare: validate, beforeWrite });
}
