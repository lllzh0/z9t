import type { SessionKey } from "@z9t/tasks-core";

export * from "@z9t/tasks-core";

export const UI_STATE_SCHEMA_VERSION = 1;

export interface DraftKey extends SessionKey {
	/** Main chat or a side conversation; drafts are never shared between channels. */
	channelId: string;
}

export interface UiViewState {
	session?: SessionKey;
	panel?: "project" | "sidechat" | "trace" | "runtime";
	taskId?: string;
	scrollAnchors?: Record<string, number>;
}

export interface DraftEntry {
	key: DraftKey;
	text: string;
	updatedAt: number;
}

export interface WorkspaceUiState {
	schemaVersion: typeof UI_STATE_SCHEMA_VERSION;
	revision: number;
	view: UiViewState;
	drafts: DraftEntry[];
	updatedAt: number;
}

/** A patch, never a whole-file replacement: omitted fields stay untouched. */
export interface UiStateUpdate {
	view?: UiViewState;
	/** `null` deletes the draft for that key. */
	drafts?: { key: DraftKey; text: string | null }[];
}
