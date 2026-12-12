import { expect, test } from "bun:test";
import {
	compositionTarget,
	decideDraftTakeover,
	parseStoredDraft,
	sameDraftKey,
	serializeStoredDraft,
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
