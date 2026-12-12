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
