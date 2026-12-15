import * as path from "node:path";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@oh-my-pi/pi-tui";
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
	/**
	 * Two distinct journal paths collapsed to the same display text. The entry
	 * exists as a menu row, but must never execute a restore.
	 */
	conflict?: boolean;
}

/**
 * Full display path for a preview or confirmation. It still strips control
 * characters, but never cuts the text: a truncated path would make two
 * different files look identical at the exact moment the user confirms which
 * file to write.
 */
export function fullPathLabel(value: string): string {
	return value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
}

/**
 * Short menu label for a long path. Keeps the file name and as many trailing
 * folders as the budget allows, so two files under a shared long prefix still
 * show what distinguishes them.
 */
export function restoreMenuPathLabel(displayPath: string, limit: number): string {
	const safe = fullPathLabel(displayPath);
	if (visibleWidth(safe) <= limit) return safe;
	const prefix = "…/";
	const budget = limit - visibleWidth(prefix);
	if (budget <= 0) return truncateToWidth(safe, limit);
	const segments = safe.split(/[\\/]/u);
	const name = segments.at(-1) ?? safe;
	let label = name;
	const width = visibleWidth(name);
	if (width > budget) label = sliceByColumn(name, width - budget, budget, true);
	else {
		for (let index = segments.length - 2; index >= 0; index--) {
			const candidate = `${segments[index]}/${label}`;
			if (visibleWidth(candidate) > budget) break;
			label = candidate;
		}
	}
	return prefix + label;
}

/**
 * Resolve the exact menu entry the terminal selector returned. Labels are
 * generated unique for this menu; a duplicate means the displayed text cannot
 * identify one journal path, so selection must fail rather than pick the first
 * match.
 */
export function resolveRestoreMenuChoice(
	choices: readonly RestoreMenuChoice[],
	selected: string,
): RestoreMenuChoice | undefined {
	const matches = choices.filter(choice => choice.label === selected);
	return matches.length === 1 ? matches[0] : undefined;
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
	return truncateToWidth(fullPathLabel(value), limit);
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

interface RestoreFileMenuEntry {
	kind: "file";
	choice: RestoreMenuChoice;
	display: string;
	prefix: string;
	action: RestoreAction;
	changes: number;
}

type RestoreMenuEntry = { kind: "turn"; choice: RestoreMenuChoice } | RestoreFileMenuEntry;

/**
 * Terminal restore menu entries. Labels carry the path, action, write count and
 * turn time instead of raw journal IDs; the turn id and path stay in the value
 * so a stale label cannot select a different change set. File labels are unique
 * for this menu: when short paths collide, they expand to the full path, and a
 * still-identical display text is marked as a conflict the caller must reject.
 * When the limit hides entries, a final informational row says how many are not
 * shown.
 */
export function restoreMenuChoices(
	turns: readonly PendingTurnChanges[],
	cwd: string,
	limit = 60,
): RestoreMenuChoice[] {
	const entries: RestoreMenuEntry[] = [];
	for (const [index, turn] of turns.entries()) {
		const when = timeLabel(turn.lastAt);
		const prefix = `轮次 ${index + 1}（${when}）`;
		const counts = { delete: 0, overwrite: 0, recreate: 0 };
		for (const file of turn.files) counts[restoreAction(file.created, file.deleted)]++;
		entries.push({
			kind: "turn",
			choice: {
				label: `${prefix} · 整轮 · ${turn.files.length} 个文件 · 删除 ${counts.delete}、覆盖 ${counts.overwrite}、重建 ${counts.recreate}`,
				turn: turn.turn,
			},
		});
		for (const file of turn.files) {
			const action = restoreAction(file.created, file.deleted);
			entries.push({
				kind: "file",
				display: displayWorkspacePath(cwd, file.path),
				prefix,
				action,
				changes: file.changes,
				choice: { label: "", turn: turn.turn, path: file.path },
			});
		}
	}
	assignUniqueFileLabels(entries);
	const choices = entries.map(entry => entry.choice);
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

export const RESTORE_MENU_PAGE_SIZE = 20;

export interface RestoreMenuPage {
	choices: RestoreMenuChoice[];
	page: number;
	pageCount: number;
	start: number;
	end: number;
}

/**
 * One bounded page of the restore menu. Pages clamp to the available range so
 * a menu reopened after a restore still lands on a valid page instead of an
 * empty slice. Returns the clamped page number for the caller to remember.
 */
export function paginateRestoreMenuChoices(
	choices: readonly RestoreMenuChoice[],
	page: number,
	pageSize = RESTORE_MENU_PAGE_SIZE,
): RestoreMenuPage {
	const size = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : RESTORE_MENU_PAGE_SIZE;
	const pageCount = Math.max(1, Math.ceil(choices.length / size));
	const requested = Number.isFinite(page) ? Math.floor(page) : 0;
	const current = Math.min(Math.max(0, requested), pageCount - 1);
	const start = current * size;
	const end = Math.min(choices.length, start + size);
	return { choices: choices.slice(start, end), page: current, pageCount, start, end };
}

/**
 * Filter restore menu entries by a file/path substring. Both the displayed
 * label and the full stored path are searched, so a long label shortened with
 * an ellipsis is still findable, and selecting the result still resolves
 * through the original turn+path choice object rather than the label text.
 */
export function filterRestoreMenuChoices(
	choices: readonly RestoreMenuChoice[],
	query: string,
): RestoreMenuChoice[] {
	const normalize = (value: string): string => value.trim().toLocaleLowerCase().replaceAll("\\", "/");
	const needle = normalize(query);
	const visible = choices.filter(choice => choice.hiddenCount === undefined);
	if (!needle) return visible;
	return visible.filter(choice => normalize(`${choice.label}\n${choice.path ?? ""}`).includes(needle));
}

/**
 * Build each file row's label. The same journal path can appear in several
 * pending turns; those rows are distinct choices because the turn prefix names
 * a different change set. Only rows with the same turn *and* the same sanitized
 * full path are genuinely indistinguishable. Short labels expand to full paths
 * when they collide, and a still-ambiguous display text is marked so the caller
 * refuses to restore it.
 */
function assignUniqueFileLabels(entries: readonly RestoreMenuEntry[]): void {
	const files = entries.filter((entry): entry is RestoreFileMenuEntry => entry.kind === "file");
	const countLabels = (labels: readonly string[]): Map<string, number> => {
		const counts = new Map<string, number>();
		for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
		return counts;
	};
	const labelFor = (entry: RestoreFileMenuEntry, pathLabel: string): string =>
		`${entry.prefix} · 文件 · ${pathLabel} · ${restoreActionLabels[entry.action]} · ${entry.changes} 次修改`;
	const paths = files.map(entry => ({
		short: restoreMenuPathLabel(entry.display, 160),
		full: fullPathLabel(entry.display),
	}));
	const shortLabels = files.map((entry, index) => labelFor(entry, paths[index]!.short));
	const shortCounts = countLabels(shortLabels);
	// A turn id and the complete display path identify one journal target. The
	// same path in another turn keeps its own turn prefix and stays selectable.
	const identities = files.map((entry, index) => `${entry.choice.turn}\u0000${paths[index]!.full}`);
	const identityCounts = countLabels(identities);
	const seenConflicts = new Map<string, number>();
	for (const [index, entry] of files.entries()) {
		const { full } = paths[index]!;
		const identity = identities[index]!;
		if ((identityCounts.get(identity) ?? 0) > 1) {
			const duplicateIndex = (seenConflicts.get(identity) ?? 0) + 1;
			seenConflicts.set(identity, duplicateIndex);
			entry.choice.conflict = true;
			entry.choice.label = `${entry.prefix} · 文件 · 显示名冲突，无法确定目标 · ${full}（第 ${duplicateIndex} 项） · ${restoreActionLabels[entry.action]} · ${entry.changes} 次修改`;
			continue;
		}
		entry.choice.label =
			(shortCounts.get(shortLabels[index]!) ?? 0) === 1 ? shortLabels[index]! : labelFor(entry, full);
	}
	// A short label of one row could coincide with the expanded full label of
	// another. Keep the final rows individually selectable and mark any remaining
	// duplicate as ambiguous rather than guessing.
	const active = files.filter(entry => !entry.choice.conflict);
	const finalCounts = countLabels(active.map(entry => entry.choice.label));
	const finalSeen = new Map<string, number>();
	for (const entry of active) {
		const label = entry.choice.label;
		if ((finalCounts.get(label) ?? 0) <= 1) continue;
		const duplicateIndex = (finalSeen.get(label) ?? 0) + 1;
		finalSeen.set(label, duplicateIndex);
		entry.choice.conflict = true;
		entry.choice.label = `${entry.prefix} · 文件 · 显示名冲突，无法确定目标 · ${fullPathLabel(entry.display)}（第 ${duplicateIndex} 项） · ${restoreActionLabels[entry.action]} · ${entry.changes} 次修改`;
	}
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
