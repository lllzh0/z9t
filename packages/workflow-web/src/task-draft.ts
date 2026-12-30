import type { DraftKeyWire } from "@z9t/workflow-ui-protocol";
import { sameDraftKey, syncDraftWithServer } from "./draft-ownership";

/** A number identifies an additional server draft kept only on this page. */
export type TaskDraftVersion = "brief" | "personal" | number;

export interface TaskDraftChoiceLabels {
	existingTitle: string;
	preparedTitle: string;
	existingAction: string;
	preparedAction: string;
	/** Which copy auto-saves and which is lost on refresh or project switch. */
	note: string;
}

export function taskDraftChoiceLabels(existing: TaskDraftVersion, prepared: TaskDraftVersion): TaskDraftChoiceLabels {
	if (existing === "personal" && prepared === "brief")
		return {
			existingTitle: "现有草稿（输入框，自动保存）",
			preparedTitle: "任务说明（仅本页）",
			existingAction: "保留现有草稿",
			preparedAction: "改用任务说明（原稿仍在本页）",
			note: "输入框中的现有草稿会随草稿自动保存到服务器；任务说明仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
		};
	if (existing === "brief" && prepared === "personal")
		return {
			existingTitle: "当前任务说明（输入框，自动保存）",
			preparedTitle: "原草稿（仅本页）",
			existingAction: "保留当前任务说明",
			preparedAction: "切回原草稿（两版都保留）",
			note: "输入框中的任务说明会随草稿自动保存到服务器；原草稿仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
		};
	const label = (version: TaskDraftVersion) =>
		version === "brief" ? "任务说明" : version === "personal" ? "原草稿" : `草稿第 ${version} 版`;
	return {
		existingTitle: `${label(existing)}（输入框，自动保存）`,
		preparedTitle: `${label(prepared)}（仅本页）`,
		existingAction: "保留当前草稿",
		preparedAction: `改用${label(prepared)}`,
		note: "输入框中的草稿会自动保存。切换后，其他版本仍可从任务卡找回，仅保留在本页，刷新或切换项目后不可用。切换不会发送消息。",
	};
}

export type TaskDraftKind = "task-edit" | "handoff";

/**
 * Identity of a task edit, new-task draft or handoff preview. `taskId: null`
 * marks a new-task draft so it never shares state with an existing task.
 */
export interface TaskDraftScopeKey extends DraftKeyWire {
	projectId: string;
	kind: TaskDraftKind;
	taskId: string | null;
}

export function taskDraftScopeId(key: TaskDraftScopeKey): string {
	return JSON.stringify([key.projectId, key.presetId, key.sessionId, key.channelId, key.kind, key.taskId]);
}

export function sameTaskDraftScope(left: TaskDraftScopeKey | undefined, right: TaskDraftScopeKey | undefined): boolean {
	return (
		!!left &&
		!!right &&
		left.projectId === right.projectId &&
		left.kind === right.kind &&
		left.taskId === right.taskId &&
		sameDraftKey(left, right)
	);
}

export type TaskDraftControl = "owned" | "readonly" | "taken-over" | "reread-required";

export interface TaskDraftConflict {
	localText: string;
	baseText: string;
	baseRevision: number;
	serverText: string;
	serverRevision: number;
}

export interface TaskDraftRecord {
	key: TaskDraftScopeKey;
	/** Text first read for this draft; handoff previews keep the original input here. */
	sourceText: string;
	text: string;
	baseText: string;
	baseRevision: number;
	/** True only after the server holds `text`; false means page-only content. */
	persisted: boolean;
	control: TaskDraftControl;
	conflict?: TaskDraftConflict;
}

export interface TaskDraftServerVersion {
	text: string;
	revision: number;
}

export interface TaskDraftOpenOptions {
	/** A pure browse passes false and never gains control implicitly. */
	canEdit: boolean;
	persisted?: boolean;
}

export type TaskSubmitBlock = "missing" | "scope-mismatch" | "readonly" | "taken-over" | "reread-required" | "conflict";

export interface TaskSubmitDecision {
	allowed: boolean;
	reason?: TaskSubmitBlock;
}

export function taskDraftSubmitAccess(
	record: TaskDraftRecord | undefined,
	currentKey: TaskDraftScopeKey | undefined,
): TaskSubmitDecision {
	if (!record) return { allowed: false, reason: "missing" };
	if (!sameTaskDraftScope(record.key, currentKey)) return { allowed: false, reason: "scope-mismatch" };
	if (record.control === "readonly") return { allowed: false, reason: "readonly" };
	if (record.control === "taken-over") return { allowed: false, reason: "taken-over" };
	if (record.control === "reread-required") return { allowed: false, reason: "reread-required" };
	if (record.conflict) return { allowed: false, reason: "conflict" };
	return { allowed: true };
}

export interface TaskDraftLeaveCheck {
	mustConfirm: boolean;
	persisted: boolean;
	copyText: string;
	canSave: boolean;
	/** Present only when page-only content would be lost on leave/refresh. */
	note?: string;
}

/**
 * Per-scope draft book for task edits, new-task drafts and handoff previews.
 * Unrelated scopes stay retained when another scope is opened, and only this
 * book's class holds control state; the main session input draft remains in
 * draft-ownership.
 */
export class TaskDraftBook {
	#records = new Map<string, TaskDraftRecord>();
	#currentId: string | undefined;

	get currentKey(): TaskDraftScopeKey | undefined {
		const id = this.#currentId;
		return id === undefined ? undefined : this.#records.get(id)?.key;
	}

	get(key: TaskDraftScopeKey): TaskDraftRecord | undefined {
		return this.#records.get(taskDraftScopeId(key));
	}

	copyText(key: TaskDraftScopeKey): string | undefined {
		return this.get(key)?.text;
	}

	copySourceText(key: TaskDraftScopeKey): string | undefined {
		return this.get(key)?.sourceText;
	}

	open(key: TaskDraftScopeKey, server: TaskDraftServerVersion, options: TaskDraftOpenOptions): TaskDraftRecord {
		const id = taskDraftScopeId(key);
		const existing = this.#records.get(id);
		this.#currentId = id;
		if (!existing) {
			const record: TaskDraftRecord = {
				key,
				sourceText: server.text,
				text: server.text,
				baseText: server.text,
				baseRevision: server.revision,
				persisted: options.persisted ?? (key.kind === "task-edit" && key.taskId !== null),
				control: options.canEdit ? "owned" : "readonly",
			};
			this.#records.set(id, record);
			return record;
		}
		const control: TaskDraftControl = options.canEdit
			? existing.control === "taken-over" || existing.control === "reread-required"
				? existing.control
				: "owned"
			: existing.control === "owned"
				? "owned"
				: existing.control === "taken-over"
					? "taken-over"
					: existing.control === "reread-required"
						? "reread-required"
						: "readonly";
		const updated: TaskDraftRecord = { ...this.#reconcile(existing, server), control };
		this.#records.set(id, updated);
		return updated;
	}

	edit(key: TaskDraftScopeKey, text: string): boolean {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return false;
		const record = this.#records.get(id);
		if (!record || record.control !== "owned" || record.conflict) return false;
		const persisted = text === record.baseText ? record.persisted : false;
		this.#records.set(id, { ...record, text, persisted });
		return true;
	}

	takeover(key: TaskDraftScopeKey): boolean {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return false;
		const record = this.#records.get(id);
		if (!record) return false;
		this.#records.set(id, { ...record, control: "taken-over" });
		return true;
	}

	regainControl(key: TaskDraftScopeKey): boolean {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return false;
		const record = this.#records.get(id);
		if (!record || record.control !== "taken-over") return false;
		this.#records.set(id, { ...record, control: "reread-required" });
		return true;
	}

	/**
	 * Re-reads the server version. Granting control is only allowed for an owned
	 * or reread-required draft; a readonly or taken-over draft stays blocked.
	 */
	reread(key: TaskDraftScopeKey, server: TaskDraftServerVersion): TaskDraftRecord | undefined {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return undefined;
		const record = this.#records.get(id);
		if (!record) return undefined;
		if (record.control === "readonly" || record.control === "taken-over") return record;
		const updated: TaskDraftRecord = { ...this.#reconcile(record, server), control: "owned" };
		this.#records.set(id, updated);
		return updated;
	}

	resolveConflict(key: TaskDraftScopeKey, choice: "local" | "server"): boolean {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return false;
		const record = this.#records.get(id);
		if (!record?.conflict || record.control !== "owned") return false;
		const conflict = record.conflict;
		const resolved: TaskDraftRecord =
			choice === "server"
				? {
						key: record.key,
						sourceText: record.sourceText,
						text: conflict.serverText,
						baseText: conflict.serverText,
						baseRevision: conflict.serverRevision,
						persisted: true,
						control: record.control,
					}
				: {
						key: record.key,
						sourceText: record.sourceText,
						text: conflict.localText,
						baseText: conflict.serverText,
						baseRevision: conflict.serverRevision,
						persisted: false,
						control: record.control,
					};
		this.#records.set(id, resolved);
		return true;
	}

	markSaved(key: TaskDraftScopeKey, revision: number): boolean {
		const id = taskDraftScopeId(key);
		if (this.#currentId !== id) return false;
		const record = this.#records.get(id);
		if (!record || record.control !== "owned" || record.conflict) return false;
		this.#records.set(id, {
			key: record.key,
			sourceText: record.sourceText,
			text: record.text,
			baseText: record.text,
			baseRevision: revision,
			persisted: true,
			control: record.control,
		});
		return true;
	}

	leaveCheck(key: TaskDraftScopeKey): TaskDraftLeaveCheck {
		const record = this.get(key);
		if (!record) return { mustConfirm: false, persisted: true, copyText: "", canSave: false };
		const canSave = record.control === "owned" && !record.conflict && record.text !== "";
		const mustConfirm = record.text !== "" && !record.persisted;
		if (!mustConfirm) return { mustConfirm: false, persisted: record.persisted, copyText: record.text, canSave };
		return {
			mustConfirm: true,
			persisted: false,
			copyText: record.text,
			canSave,
			note: "这份内容尚未保存到服务器，仅保留在本页；刷新或切换项目后会丢失，请先复制或保存。",
		};
	}

	#reconcile(record: TaskDraftRecord, server: TaskDraftServerVersion): TaskDraftRecord {
		if (record.conflict) {
			if (server.text === record.text)
				return {
					key: record.key,
					sourceText: record.sourceText,
					text: record.text,
					baseText: server.text,
					baseRevision: server.revision,
					persisted: true,
					control: record.control,
				};
			if (server.text === record.conflict.serverText)
				return {
					...record,
					conflict: { ...record.conflict, serverRevision: server.revision },
				};
			return {
				...record,
				baseText: server.text,
				baseRevision: server.revision,
				persisted: false,
				conflict: {
					localText: record.text,
					baseText: record.conflict.baseText,
					baseRevision: record.conflict.baseRevision,
					serverText: server.text,
					serverRevision: server.revision,
				},
			};
		}
		const result = syncDraftWithServer({
			draft: {
				text: record.text,
				baseText: record.baseText,
				baseRevision: record.baseRevision,
				dirty: record.text !== record.baseText,
			},
			serverText: server.text,
			serverRevision: server.revision,
		});
		switch (result.kind) {
			case "unchanged":
				return record;
			case "saved":
				return {
					key: record.key,
					sourceText: record.sourceText,
					text: record.text,
					baseText: result.state.baseText,
					baseRevision: result.state.baseRevision,
					persisted: true,
					control: record.control,
				};
			case "adopted":
				return {
					key: record.key,
					sourceText: record.sourceText,
					text: result.state.text,
					baseText: result.state.baseText,
					baseRevision: result.state.baseRevision,
					persisted: true,
					control: record.control,
				};
			case "conflict":
				return {
					...record,
					baseText: result.state.baseText,
					baseRevision: result.state.baseRevision,
					persisted: false,
					conflict: {
						localText: result.local.text,
						baseText: result.local.baseText,
						baseRevision: result.local.baseRevision,
						serverText: result.serverText,
						serverRevision: result.serverRevision,
					},
				};
		}
	}
}
