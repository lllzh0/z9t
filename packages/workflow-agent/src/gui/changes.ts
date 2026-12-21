import type {
	ChangeFileWire,
	ChangeTurnWire,
	ChangesPreviewWire,
	ChangesRestoreWire,
	ChangesViewWire,
	RestoreFileStatusWire,
} from "@z9t/workflow-ui-protocol";
import type { Change, ChangeJournal, RestoreOutcome } from "../changes/journal";
import {
	describeChangeFiles,
	displayWorkspacePath,
	restoreAction,
	turnFilePreview,
	type ChangeFilePlan,
} from "../changes/undo";
import { digest, redact } from "../storage";

/** Only recorded direct text writes can be restored; command effects stay unknown. */
export const CHANGE_RESTORE_BOUNDARY =
	"只恢复本会话记录的直接文本写入。命令、Git、MCP、外部服务和后端副作用不在恢复范围；命令可能修改的文件不会被猜测，请自行核对。恢复前会检查文件是否在本轮之后被改过，冲突时停止。" as const;

const MAX_PREVIEW_FILES = 20;
const MAX_PREVIEW_DIFF_BYTES = 64_000;

export interface RestoreChangeInput {
	turn: string;
	path?: string;
	revision: string;
	confirmed: true;
}

export interface RestoreChangeHooks {
	/** Rejects while the session, approval flow or background jobs are busy. */
	ensureIdle(): void;
	/** Re-resolves the canonical write path and applies plan-mode/protected-path checks. */
	validatePath(path: string): Promise<void>;
}

function revisionOf(ids: readonly string[]): string {
	return digest(ids.join("\n"));
}

function fileWire(plan: ChangeFilePlan, cwd: string, unchanged: boolean): ChangeFileWire {
	return {
		path: plan.path,
		relativePath: displayWorkspacePath(cwd, plan.path),
		action: plan.action,
		...(unchanged ? { unchanged: true } : {}),
		changes: plan.changes,
		firstAt: plan.firstAt,
		lastAt: plan.lastAt,
	};
}

function counts(files: readonly ChangeFileWire[]): {
	deleteCount: number;
	overwriteCount: number;
	recreateCount: number;
} {
	return {
		deleteCount: files.filter(file => !file.unchanged && file.action === "delete").length,
		overwriteCount: files.filter(file => !file.unchanged && file.action === "overwrite").length,
		recreateCount: files.filter(file => !file.unchanged && file.action === "recreate").length,
	};
}

function groupByPath(changes: readonly Change[]): Map<string, Change[]> {
	const groups = new Map<string, Change[]>();
	for (const change of changes) groups.set(change.path, [...(groups.get(change.path) ?? []), change]);
	return groups;
}

/** Pending turns and files without snapshot text or diffs. */
export function changesView(
	journal: Pick<ChangeJournal, "pendingTurns" | "pendingIds">,
	cwd: string,
): ChangesViewWire {
	const turns: ChangeTurnWire[] = journal.pendingTurns().map(turn => {
		const files = turn.files.map(file =>
			fileWire(
				{
					path: file.path,
					// Same helper as the menu and preview: created (first.before)
					// wins, deleted (last.after) means the file is absent now.
					action: restoreAction(file.created, file.deleted),
					changes: file.changes,
					firstAt: file.firstAt,
					lastAt: file.lastAt,
				},
				cwd,
				file.unchanged === true,
			),
		);
		return {
			turn: turn.turn,
			firstAt: turn.firstAt,
			lastAt: turn.lastAt,
			changes: turn.changes,
			files,
			...counts(files),
		};
	});
	return { revision: revisionOf(journal.pendingIds()), turns, boundary: CHANGE_RESTORE_BOUNDARY };
}

/** Start-to-end preview for one turn, optionally limited to one path. */
export function changesPreview(
	journal: Pick<ChangeJournal, "turnChanges">,
	turn: string,
	cwd: string,
	path?: string,
): ChangesPreviewWire {
	const selected = journal.turnChanges(turn).filter(change => path === undefined || change.path === path);
	if (!selected.length)
		throw Object.assign(new Error("没有尚未恢复的修改记录；请刷新列表后重试。"), {
			code: "conflict",
		});
	const plans = describeChangeFiles(selected);
	const groups = groupByPath(selected);
	const files: ChangeFileWire[] = [];
	let usedBytes = 0;
	for (const plan of plans) {
		const changes = groups.get(plan.path) ?? [];
		const file = fileWire(plan, cwd, changes[0]!.before === changes.at(-1)!.after);
		const showDiff = files.length < MAX_PREVIEW_FILES && usedBytes < MAX_PREVIEW_DIFF_BYTES;
		if (showDiff) {
			const preview = turnFilePreview(changes);
			const diff = String(redact(preview.diff));
			const bytes = Buffer.byteLength(diff);
			if (usedBytes + bytes <= MAX_PREVIEW_DIFF_BYTES) {
				files.push({ ...file, diff, ...(preview.truncated ? { truncated: true } : {}) });
				usedBytes += bytes;
				continue;
			}
		}
		files.push({ ...file, diffOmitted: true });
	}
	return {
		revision: revisionOf(selected.map(change => change.id)),
		turn,
		...(path === undefined ? {} : { path }),
		firstAt: plans[0]!.firstAt,
		lastAt: plans.map(plan => plan.lastAt).sort().at(-1)!,
		changes: selected.length,
		files,
		...counts(files),
		boundary: CHANGE_RESTORE_BOUNDARY,
	};
}

function reportFiles(
	plans: readonly ChangeFilePlan[],
	cwd: string,
	statusFor: (path: string) => { status: RestoreFileStatusWire; message?: string },
): ChangesRestoreWire["files"] {
	return plans.map(plan => ({
		path: plan.path,
		relativePath: displayWorkspacePath(cwd, plan.path),
		action: plan.action,
		...statusFor(plan.path),
	}));
}

function restoreFailure(
	message: string,
	plans: readonly ChangeFilePlan[],
	cwd: string,
	journal: Pick<ChangeJournal, "pendingIds">,
	turn: string,
	path: string | undefined,
	statusFor: (path: string) => { status: RestoreFileStatusWire; message?: string },
): Error {
	const files = reportFiles(plans, cwd, statusFor);
	const restored = files.filter(file => file.status === "restored").length;
	const conflict = files.filter(file => file.status === "conflict").length;
	const pending = files.filter(file => file.status === "pending").length;
	return Object.assign(new Error(message), {
		code: "conflict",
		data: {
			revision: revisionOf(journal.pendingIds()),
			turn,
			...(path === undefined ? {} : { path }),
			files,
			restored,
			unchanged: 0,
			conflict,
			pending,
			complete: false,
			boundary: CHANGE_RESTORE_BOUNDARY,
		} satisfies ChangesRestoreWire,
	});
}

/**
 * Restore a single file or the whole turn after an explicit confirmation.
 * Conflict detection runs before any write; a failure during the batch reports
 * exactly which paths were restored, conflicted or left pending.
 */
export async function restoreChanges(
	journal: ChangeJournal,
	input: RestoreChangeInput,
	cwd: string,
	hooks: RestoreChangeHooks,
): Promise<ChangesRestoreWire> {
	const selected = journal
		.turnChanges(input.turn)
		.filter(change => input.path === undefined || change.path === input.path);
	if (!selected.length)
		throw Object.assign(new Error("没有尚未恢复的修改记录；请刷新列表后重试。"), {
			code: "conflict",
		});
	const plans = describeChangeFiles(selected);
	if (revisionOf(selected.map(change => change.id)) !== input.revision) {
		throw restoreFailure(
			"修改记录已变化；请重新预览后再确认。",
			plans,
			cwd,
			journal,
			input.turn,
			input.path,
			() => ({
				status: "pending",
				message: "未执行：记录已变化",
			}),
		);
	}
	const groups = groupByPath(selected);
	const conflicts = new Set<string>();
	for (const [path, changes] of groups) {
		let actual: string | null;
		try {
			actual = await journal.inspect(path);
		} catch (error) {
			throw Object.assign(
				new Error(error instanceof Error ? error.message : String(error)),
				{ code: "invalid", data: { turn: input.turn, path: input.path } },
			);
		}
		if (actual !== changes.at(-1)!.after) conflicts.add(path);
	}
	if (conflicts.size)
		throw restoreFailure(
			`恢复冲突：${[...conflicts].map(path => displayWorkspacePath(cwd, path)).join("、")} 在本轮之后有新的修改，未覆盖任何文件。`,
			plans,
			cwd,
			journal,
			input.turn,
			input.path,
			path =>
				conflicts.has(path)
					? { status: "conflict", message: "本轮之后有新的修改" }
					: { status: "pending", message: "因冲突未执行" },
		);

	hooks.ensureIdle();
	for (const path of groups.keys()) await hooks.validatePath(path);
	const validate = async () => {
		hooks.ensureIdle();
		for (const path of groups.keys()) await hooks.validatePath(path);
	};
	let outcome: RestoreOutcome;
	try {
		outcome = await journal.restoreMany(
			selected.map(change => change.id),
			{ prepare: validate, beforeWrite: hooks.ensureIdle },
		);
	} catch (error) {
		const statusFor = async (path: string): Promise<{ status: RestoreFileStatusWire; message?: string }> => {
			const changes = groups.get(path) ?? [];
			if (changes.length && changes.every(change => journal.get(change.id)?.restored === true))
				return { status: "restored" };
			try {
				const actual = await journal.inspect(path);
				return actual === changes.at(-1)!.after
					? { status: "pending", message: "未处理" }
					: { status: "conflict", message: "恢复过程中文件发生变化" };
			} catch {
				return { status: "pending", message: "未能复核" };
			}
		};
		const statuses = new Map<string, { status: RestoreFileStatusWire; message?: string }>();
		for (const path of groups.keys()) statuses.set(path, await statusFor(path));
		const failure = restoreFailure(
			`${error instanceof Error ? error.message : String(error)}`,
			plans,
			cwd,
			journal,
			input.turn,
			input.path,
			path => statuses.get(path) ?? { status: "pending" },
		);
		throw failure;
	}
	const unchanged = new Set(outcome.unchanged);
	const files: ChangesRestoreWire["files"] = plans.map(plan =>
		unchanged.has(plan.path)
			? {
					path: plan.path,
					relativePath: displayWorkspacePath(cwd, plan.path),
					action: plan.action,
					status: "unchanged",
					message: "已处于本轮开始时的状态",
				}
			: {
					path: plan.path,
					relativePath: displayWorkspacePath(cwd, plan.path),
					action: plan.action,
					status: "restored",
				},
	);
	return {
		revision: revisionOf(journal.pendingIds()),
		turn: input.turn,
		...(input.path === undefined ? {} : { path: input.path }),
		files,
		restored: outcome.restored.length,
		unchanged: outcome.unchanged.length,
		conflict: 0,
		pending: 0,
		complete: true,
		boundary: CHANGE_RESTORE_BOUNDARY,
	};
}
