import type { DraftKeyWire } from "@z9t/workflow-ui-protocol";

/**
 * A draft kept in this tab. `baseText` and `baseRevision` describe the server
 * version the edit started from, so a takeover can tell an untouched server
 * draft from one another window changed in the meantime.
 */
export interface StoredDraft {
	text: string;
	baseText: string;
	baseRevision: number;
	updatedAt: number;
}

export type TakeoverDraftDecision =
	| { kind: "no-local"; text: string }
	| { kind: "adopt-server"; text: string }
	| { kind: "keep-local"; text: string; baseText: string; baseRevision: number }
	| {
			kind: "conflict";
			local: StoredDraft;
			serverText: string;
			serverRevision: number;
	  };

export function sameDraftKey(left: DraftKeyWire | undefined, right: DraftKeyWire | undefined): boolean {
	return (
		!!left &&
		!!right &&
		left.presetId === right.presetId &&
		left.sessionId === right.sessionId &&
		left.channelId === right.channelId
	);
}

/** A project with no active session has no draft target to keep or save. */
export function draftKeyForSession(
	session: { presetId: string; sessionId: string } | undefined,
	channelId = "main",
): DraftKeyWire | undefined {
	if (!session) return undefined;
	return { presetId: session.presetId, sessionId: session.sessionId, channelId };
}

/** Only a reply for the still-loaded project may update its UI revision. */
export function acceptDraftUiRevision(
	targetProjectId: string | undefined,
	currentProjectId: string | undefined,
	incomingRevision: number,
	currentRevision: number,
): boolean {
	return !!targetProjectId && targetProjectId === currentProjectId && incomingRevision >= currentRevision;
}

export function serializeStoredDraft(draft: StoredDraft): string {
	return JSON.stringify({
		text: draft.text,
		baseText: draft.baseText,
		baseRevision: draft.baseRevision,
		updatedAt: draft.updatedAt,
	});
}

/** Legacy tabs stored only the text; treating their base as empty is conservative. */
export function parseStoredDraft(raw: string | null | undefined): StoredDraft | undefined {
	if (raw === null || raw === undefined || raw === "") return undefined;
	try {
		const value = JSON.parse(raw) as Partial<StoredDraft> | null;
		if (
			value &&
			typeof value === "object" &&
			typeof value.text === "string" &&
			typeof value.baseText === "string" &&
			typeof value.baseRevision === "number"
		)
			return {
				text: value.text,
				baseText: value.baseText,
				baseRevision: value.baseRevision,
				updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
			};
	} catch {
		// fall through to the legacy plain-text shape
	}
	return { text: raw, baseText: "", baseRevision: 0, updatedAt: 0 };
}

/**
 * Decides what taking control of a read-only tab should do with a local draft.
 * A server draft that still matches the edit's base cannot be lost by keeping
 * the local edit; any other divergence keeps both sides and asks the user.
 * Unrelated workspace revisions do not create a conflict by themselves.
 */
export function decideDraftTakeover(input: {
	local: StoredDraft | undefined;
	serverText: string;
	serverRevision: number;
}): TakeoverDraftDecision {
	const { local, serverText, serverRevision } = input;
	if (!local) return { kind: "no-local", text: serverText };
	if (local.text === serverText) return { kind: "adopt-server", text: serverText };
	// Nothing worth preserving locally: the edit returned to its starting text.
	if (local.text === local.baseText) return { kind: "adopt-server", text: serverText };
	if (serverText === local.baseText)
		return {
			kind: "keep-local",
			text: local.text,
			baseText: local.baseText,
			baseRevision: local.baseRevision,
		};
	return { kind: "conflict", local, serverText, serverRevision };
}

export interface CompositionOwner {
	key: DraftKeyWire;
	projectId: string | undefined;
	baseText: string;
	baseRevision: number;
}

/** The editable draft plus the server version its current text was based on. */
export interface DraftCheckpoint {
	text: string;
	baseText: string;
	baseRevision: number;
	dirty: boolean;
}

export type DraftSyncResult =
	| { kind: "unchanged"; state: DraftCheckpoint }
	/** The server already holds this text (own delayed save or same text elsewhere). */
	| { kind: "saved"; state: DraftCheckpoint }
	/** Local text had no edit beyond its base, so the server text wins. */
	| { kind: "adopted"; state: DraftCheckpoint }
	| {
			kind: "conflict";
			state: DraftCheckpoint;
			local: StoredDraft;
			serverText: string;
			serverRevision: number;
	  };

/**
 * Reconciles the edit checkpoint with the server draft on every `ui` event and
 * right before a save. The critical invariant: if the server draft no longer
 * matches the text the local edit started from, the save must not proceed.
 * `savingText` identifies this tab's own in-flight save so its delayed event
 * advances the base instead of raising a false conflict.
 */
export function syncDraftWithServer(input: {
	draft: DraftCheckpoint;
	serverText: string;
	serverRevision: number;
	savingText?: string;
}): DraftSyncResult {
	const { draft, serverText, serverRevision, savingText } = input;
	const conflictState: DraftCheckpoint = {
		text: serverText,
		baseText: serverText,
		baseRevision: serverRevision,
		dirty: false,
	};
	if (serverText === draft.baseText) return { kind: "unchanged", state: draft };
	if (serverText === savingText || serverText === draft.text)
		return {
			kind: "saved",
			state: {
				...draft,
				baseText: serverText,
				baseRevision: serverRevision,
				dirty: draft.text !== serverText,
			},
		};
	if (draft.text === draft.baseText) return { kind: "adopted", state: conflictState };
	return {
		kind: "conflict",
		state: conflictState,
		local: {
			text: draft.text,
			baseText: draft.baseText,
			baseRevision: draft.baseRevision,
			updatedAt: 0,
		},
		serverText,
		serverRevision,
	};
}

/**
 * Where a late `compositionend` belongs. The owner is captured at composition
 * start, so a session or project switch while the IME is open must save the
 * result back to the original key instead of the newly shown session.
 */
export function compositionTarget(
	owner: CompositionOwner | undefined,
	current: { key: DraftKeyWire | undefined; projectId: string | undefined },
): "current" | "original" {
	if (!owner) return "current";
	if (owner.projectId !== current.projectId) return "original";
	return sameDraftKey(owner.key, current.key) ? "current" : "original";
}

export type MainDraftEditBlock = "readonly" | "switching" | "conflict" | "task-choice";

export interface MainDraftEditAccessInput {
	canSend: boolean;
	switchingSession?: boolean;
	draftConflict?: boolean;
	draftConflictRead?: boolean;
	draftNeedsServer?: boolean;
	taskDraftChoicePending?: boolean;
}

export interface MainDraftEditDecision {
	allowed: boolean;
	readonly: boolean;
	reason?: MainDraftEditBlock;
	message?: string;
}

/**
 * One gate for every entry point that mutates the main composer draft (typing,
 * side-chat insertion, file references, task briefs, pasted/dropped images and
 * paused-message transfers). A read-only window or a conflict/pending choice
 * must never change the formal draft; local copies stay local until explicit
 * takeover/conflict resolution.
 */
export function mainDraftEditAccess(input: MainDraftEditAccessInput): MainDraftEditDecision {
	if (!input.canSend)
		return {
			allowed: false,
			readonly: true,
			reason: "readonly",
			message: "当前页只读或连接不可用；请先接管控制后再修改主草稿。",
		};
	if (input.switchingSession)
		return {
			allowed: false,
			readonly: true,
			reason: "switching",
			message: "正在切换会话；请稍后再修改主草稿。",
		};
	if (input.draftConflict || input.draftConflictRead || input.draftNeedsServer)
		return {
			allowed: false,
			readonly: true,
			reason: "conflict",
			message: "请先处理草稿冲突或等待草稿核对完成，再修改主草稿。",
		};
	if (input.taskDraftChoicePending)
		return {
			allowed: false,
			readonly: true,
			reason: "task-choice",
			message: "请先选择保留现有草稿还是改用任务说明，再修改主草稿。",
		};
	return { allowed: true, readonly: false };
}
