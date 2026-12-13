import * as path from "node:path";
import type { RunState } from "../runtime/state";
import { contained } from "../policy/paths";
import { changePreview } from "./preview";
import type { Change, PendingTurnChanges, RestoreOutcome } from "./journal";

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

export interface ChangeFilePlan {
	path: string;
	action: RestoreAction;
	changes: number;
	firstAt: string;
	lastAt: string;
}

export function restoreAction(created: boolean, deleted: boolean): RestoreAction {
	return created ? "delete" : deleted ? "recreate" : "overwrite";
}

/**
 * Action for one path's whole turn. The first change decides whether the path
 * existed before the turn; the last change decides whether it exists when
 * restore runs. Delete-then-recreate therefore resolves to "overwrite", which
 * is exactly what restoreMany does: it writes the pre-turn text back.
 */
export function restoreActionForChanges(changes: readonly Change[]): RestoreAction {
	const first = changes[0];
	const last = changes.at(-1);
	if (!first || !last) throw new Error("没有可恢复的修改记录");
	return restoreAction(first.before === null, last.after === null);
}

/** Human-readable path inside the workspace; outside paths stay absolute. */
export function displayWorkspacePath(cwd: string, target: string): string {
	return contained(cwd, target) ? path.relative(cwd, target).split(path.sep).join("/") : target;
}

/**
 * Group journal entries by path. Created/deleted state comes from the turn's
 * first and last entry for that path (first.before and last.after), so the
 * preview agrees with the list and with restoreMany. Timestamps cover the
 * whole path in the turn.
 */
export function describeChangeFiles(changes: readonly Change[]): ChangeFilePlan[] {
	const byPath = new Map<string, ChangeFilePlan>();
	const firstByPath = new Map<string, Change>();
	const lastByPath = new Map<string, Change>();
	for (const change of changes) {
		const existing = byPath.get(change.path);
		if (existing) {
			existing.changes++;
			existing.lastAt = change.at;
		} else {
			byPath.set(change.path, {
				path: change.path,
				// Filled in below once the last entry for this path is known.
				action: "overwrite",
				changes: 1,
				firstAt: change.at,
				lastAt: change.at,
			});
			firstByPath.set(change.path, change);
		}
		lastByPath.set(change.path, change);
	}
	for (const [target, plan] of byPath)
		plan.action = restoreActionForChanges([firstByPath.get(target)!, lastByPath.get(target)!]);
	return [...byPath.values()];
}

/** Start-of-turn to final recorded state for one file. */
export function turnFilePreview(
	changes: readonly Change[],
	displayPath?: string,
): {
	diff: string;
	truncated: boolean;
	beforeBytes: number;
	afterBytes: number;
} {
	const first = changes[0];
	const last = changes.at(-1);
	if (!first || !last) throw new Error("没有可预览的修改记录");
	const preview = changePreview(displayPath ?? first.path, first.before, last.after ?? "", false);
	return {
		diff: preview.diff,
		truncated: preview.previewTruncated === true,
		beforeBytes: preview.beforeBytes,
		afterBytes: preview.afterBytes,
	};
}

export interface RestoreMenuChoice {
	label: string;
	turn: string;
	path?: string;
	/** Informational entry: this many more choices were hidden by the limit. */
	hiddenCount?: number;
}

const restoreActionLabels: Record<RestoreAction, string> = {
	delete: "删除",
	overwrite: "覆盖",
	recreate: "重建",
};

/**
 * Sanitize untrusted text for the terminal selector. Control and format
 * characters can spoof lines or reorder the menu, so they are stripped; the
 * remaining text is trimmed and bounded.
 */
export function terminalSafe(value: string, limit: number): string {
	const safe = value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
	return safe.length > limit ? `${safe.slice(0, limit)}…` : safe;
}

function timeLabel(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		// Journal timestamps are not user-facing text; never let a malformed value
		// inject control sequences into the terminal menu.
		return terminalSafe(value, 40) || "时间未知";
	}
	return new Intl.DateTimeFormat("zh-CN", {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).format(date);
}

/**
 * Terminal restore menu entries. Labels carry the path, action, write count and
 * turn time instead of raw journal IDs; the turn id stays in the value so a
 * stale label can never select a different change set. When the limit hides
 * entries, a final informational row says how many are not shown.
 */
export function restoreMenuChoices(
	turns: readonly PendingTurnChanges[],
	cwd: string,
	limit = 60,
): RestoreMenuChoice[] {
	const choices: RestoreMenuChoice[] = [];
	for (const [index, turn] of turns.entries()) {
		const when = timeLabel(turn.lastAt);
		const counts = { delete: 0, overwrite: 0, recreate: 0 };
		for (const file of turn.files) counts[restoreAction(file.created, file.deleted)]++;
		choices.push({
			label: `轮次 ${index + 1}（${when}）· 整轮 · ${turn.files.length} 个文件 · 删除 ${counts.delete}、覆盖 ${counts.overwrite}、重建 ${counts.recreate}`,
			turn: turn.turn,
		});
		for (const file of turn.files)
			choices.push({
				label: `轮次 ${index + 1}（${when}）· 文件 · ${terminalSafe(displayWorkspacePath(cwd, file.path), 160)} · ${restoreActionLabels[restoreAction(file.created, file.deleted)]} · ${file.changes} 次修改`,
				turn: turn.turn,
				path: file.path,
			});
	}
	const bounded = Math.max(0, limit);
	if (bounded === 0) return [];
	if (choices.length <= bounded) return choices;
	// Reserve the last row for the indicator so the menu still has `limit` rows.
	const visible = choices.slice(0, bounded - 1);
	const hiddenCount = choices.length - visible.length;
	return [
		...visible,
		{
			label: `更多 · 已隐藏 ${hiddenCount} 项（先恢复较早记录后再打开本菜单）`,
			turn: "",
			hiddenCount,
		},
	];
}

/**
 * Describe what restoring a set of journal entries would do. The action uses
 * the first recorded state of a path (absent before the turn → delete) and its
 * last recorded state (absent now → recreate), so create-then-edit still
 * restores to "not exist" while delete-then-recreate is an overwrite.
 */
export function describeRestore(changes: Change[]): RestorePreview {
	const files = describeChangeFiles(changes).map(({ path, action, changes }) => ({ path, action, changes }));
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
): Promise<RestoreOutcome> {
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
	return state.journal.restoreMany(request.parameters.changes, { prepare: validate, beforeWrite });
}
