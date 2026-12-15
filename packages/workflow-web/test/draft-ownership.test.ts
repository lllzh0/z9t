import { expect, test } from "bun:test";
import {
	acceptDraftUiRevision,
	compositionTarget,
	decideDraftTakeover,
	draftKeyForSession,
	mainDraftEditAccess,
	parseStoredDraft,
	sameDraftKey,
	serializeStoredDraft,
	syncDraftWithServer,
	type CompositionOwner,
	type StoredDraft,
} from "../src/draft-ownership";

const key = { presetId: "default", sessionId: "session-a", channelId: "main" };

function stored(text: string, baseText = "", baseRevision = 1): StoredDraft {
	return { text, baseText, baseRevision, updatedAt: 1 };
}

test("a stored draft keeps the text and the server version it was based on", () => {
	const draft = stored("local edit", "server original", 7);
	expect(parseStoredDraft(serializeStoredDraft(draft))).toEqual(draft);
});

test("legacy plain-text drafts are still read, conservatively without a base", () => {
	expect(parseStoredDraft("old tab text")).toEqual({
		text: "old tab text",
		baseText: "",
		baseRevision: 0,
		updatedAt: 0,
	});
	expect(parseStoredDraft(null)).toBeUndefined();
});

test("takeover adopts the server draft when the local edit adds nothing", () => {
	expect(decideDraftTakeover({ local: stored("same", "same"), serverText: "same", serverRevision: 2 })).toEqual({
		kind: "adopt-server",
		text: "same",
	});
	expect(decideDraftTakeover({ local: stored("base", "base"), serverText: "new server", serverRevision: 3 })).toEqual({
		kind: "adopt-server",
		text: "new server",
	});
});

test("a local edit based on the unchanged server draft stays in the box", () => {
	expect(
		decideDraftTakeover({
			local: stored("local edit", "server original", 4),
			serverText: "server original",
			serverRevision: 9,
		}),
	).toEqual({
		kind: "keep-local",
		text: "local edit",
		baseText: "server original",
		baseRevision: 4,
	});
});

test("a server draft changed after the edit began is a conflict with both texts", () => {
	const local = stored("B old", "shared base", 2);
	const decision = decideDraftTakeover({ local, serverText: "A new", serverRevision: 6 });
	expect(decision.kind).toBe("conflict");
	if (decision.kind !== "conflict") throw new Error("expected conflict");
	expect(decision.local.text).toBe("B old");
	expect(decision.serverText).toBe("A new");
});

test("a legacy local draft conflicts with a non-empty server draft", () => {
	const decision = decideDraftTakeover({
		local: stored("legacy text", "", 0),
		serverText: "saved elsewhere",
		serverRevision: 1,
	});
	expect(decision.kind).toBe("conflict");
});

test("composition belongs to the key captured at composition start", () => {
	const owner: CompositionOwner = {
		key: { ...key },
		projectId: "project-a",
		baseText: "",
		baseRevision: 0,
	};
	expect(compositionTarget(owner, { key: { ...key }, projectId: "project-a" })).toBe("current");
	expect(compositionTarget(owner, { key: { ...key, sessionId: "session-b" }, projectId: "project-a" })).toBe(
		"original",
	);
	expect(compositionTarget(owner, { key: { ...key }, projectId: "project-b" })).toBe("original");
	expect(compositionTarget(undefined, { key: undefined, projectId: undefined })).toBe("current");
});

test("draft keys compare preset, session and channel", () => {
	expect(sameDraftKey(key, { ...key })).toBe(true);
	expect(sameDraftKey(key, { ...key, channelId: "side" })).toBe(false);
});

test("a takeover race with a newer server draft blocks the local save", () => {
	// B is read-only, starts from an empty server draft and types "B old".
	const before = { text: "B old", baseText: "", baseRevision: 1, dirty: true };
	// A saves "A new" before/around B taking control. The delayed ui event must
	// turn into a conflict, not be ignored because B is dirty.
	const result = syncDraftWithServer({ draft: before, serverText: "A new", serverRevision: 5 });
	expect(result.kind).toBe("conflict");
	if (result.kind !== "conflict") throw new Error("expected conflict");
	expect(result.local.text).toBe("B old");
	expect(result.serverText).toBe("A new");
	// The transitioned state now points at the server draft, so a later save can
	// only write the version the user explicitly chooses.
	expect(result.state).toEqual({ text: "A new", baseText: "A new", baseRevision: 5, dirty: false });
});

test("a delayed own-save event advances the base instead of conflicting", () => {
	// The user typed "newer" while "sent" was in flight. The server event for
	// "sent" arrives first: it is the new base for the still-dirty text.
	const result = syncDraftWithServer({
		draft: { text: "newer", baseText: "old base", baseRevision: 2, dirty: true },
		serverText: "sent",
		serverRevision: 6,
		savingText: "sent",
	});
	expect(result.kind).toBe("saved");
	expect(result.state).toEqual({ text: "newer", baseText: "sent", baseRevision: 6, dirty: true });
	// Saving the newer text is now safe because the server still matches base.
	expect(
		syncDraftWithServer({ draft: result.state, serverText: "sent", serverRevision: 6 }),
	).toEqual({ kind: "unchanged", state: result.state });
});

test("an unrelated server revision with the edit's base text is still saveable", () => {
	const draft = { text: "local edit", baseText: "server base", baseRevision: 3, dirty: true };
	const result = syncDraftWithServer({ draft, serverText: "server base", serverRevision: 99 });
	expect(result).toEqual({ kind: "unchanged", state: draft });
});

test("a local draft equal to the server is adopted as saved", () => {
	const result = syncDraftWithServer({
		draft: { text: "same", baseText: "old", baseRevision: 1, dirty: true },
		serverText: "same",
		serverRevision: 4,
	});
	expect(result.kind).toBe("saved");
	if (result.kind !== "saved") throw new Error("expected saved");
	expect(result.state.dirty).toBe(false);
	expect(result.state.baseText).toBe("same");
});

test("save replies only update a UI revision for the still-loaded project", () => {
	expect(acceptDraftUiRevision("project-a", "project-a", 5, 4)).toBe(true);
	expect(acceptDraftUiRevision("project-a", "project-b", 9, 1)).toBe(false);
	expect(acceptDraftUiRevision(undefined, undefined, 9, 1)).toBe(false);
});

test("a project without an active session has no draft target", () => {
	expect(draftKeyForSession(undefined)).toBeUndefined();
	expect(draftKeyForSession({ presetId: "default", sessionId: "session-a" })).toEqual({
		presetId: "default",
		sessionId: "session-a",
		channelId: "main",
	});
});

test("a late composition is blocked when the owner draft changed on the server", () => {
	const ownerBase = "original owner draft";
	const result = syncDraftWithServer({
		draft: { text: "late IME text", baseText: ownerBase, baseRevision: 2, dirty: true },
		serverText: "another window changed it",
		serverRevision: 7,
	});
	expect(result.kind).toBe("conflict");
	if (result.kind !== "conflict") throw new Error("expected conflict");
	expect(result.local.text).toBe("late IME text");
	expect(result.serverText).toBe("another window changed it");
});

test("all main draft editors share control, switching and conflict gates", () => {
	expect(mainDraftEditAccess({ canSend: true })).toEqual({ allowed: true, readonly: false });
	expect(mainDraftEditAccess({ canSend: false })).toMatchObject({
		allowed: false,
		readonly: true,
		reason: "readonly",
	});
	expect(mainDraftEditAccess({ canSend: true, switchingSession: true })).toMatchObject({
		allowed: false,
		readonly: true,
		reason: "switching",
	});
	expect(mainDraftEditAccess({ canSend: true, draftConflict: true })).toMatchObject({
		allowed: false,
		readonly: true,
		reason: "conflict",
	});
	expect(mainDraftEditAccess({ canSend: true, draftConflictRead: true })).toMatchObject({
		allowed: false,
		reason: "conflict",
	});
	expect(mainDraftEditAccess({ canSend: true, draftNeedsServer: true })).toMatchObject({
		allowed: false,
		reason: "conflict",
	});
	expect(mainDraftEditAccess({ canSend: true, taskDraftChoicePending: true })).toMatchObject({
		allowed: false,
		readonly: true,
		reason: "task-choice",
	});
});
