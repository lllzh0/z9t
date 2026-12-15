import { expect, test } from "bun:test";
import {
	COMPOSER_DRAFT_LIMIT_NOTE,
	ComposerAttachmentDraftStore,
	MAX_COMPOSER_ATTACHMENT_DRAFTS,
	composerDraftKey,
	type ComposerAttachment,
} from "../src/composer-attachment-drafts";
import { composerImageAddError, type ComposerImage } from "../src/attachments";

const project = "project-a";
const sessionA = { presetId: "fixture", sessionId: "session-a" };
const sessionB = { presetId: "fixture", sessionId: "session-b" };
const otherPreset = { presetId: "other", sessionId: "session-a" };

function attachment(id: string, session = sessionA, image?: ComposerImage): ComposerAttachment {
	return {
		id,
		name: `${id}.png`,
		bytes: image?.bytes ?? 68,
		session,
		projectId: project,
		...(image ? { image } : {}),
	};
}

function image(id: string, bytes = 68): ComposerImage {
	return {
		id,
		name: `${id}.png`,
		mimeType: "image/png",
		data: "AAAA",
		bytes,
		previewUrl: "data:image/png;base64,AAAA",
	};
}

test("attachment drafts are isolated by project, preset and session", () => {
	const store = new ComposerAttachmentDraftStore();
	const a1 = attachment("a1");
	const a2 = attachment("a2");
	store.set(project, sessionA, [a1, a2]);
	store.set(project, sessionB, [attachment("b1", sessionB)]);
	store.set("project-b", sessionA, [attachment("p2", sessionA)]);

	expect(store.get(project, sessionA).map(item => item.id)).toEqual(["a1", "a2"]);
	expect(store.get(project, sessionB).map(item => item.id)).toEqual(["b1"]);
	expect(store.get("project-b", sessionA).map(item => item.id)).toEqual(["p2"]);
	expect(store.get(project, otherPreset)).toEqual([]);
	expect(composerDraftKey(project, sessionA)).not.toBe(composerDraftKey(project, sessionB));
	expect(composerDraftKey(project, sessionA)).not.toBe(composerDraftKey(project, otherPreset));
	expect(composerDraftKey(undefined, sessionA)).toBeUndefined();

	// Each session keeps its own capacity budget; filling A does not consume B's.
	expect(
		composerImageAddError([...store.get(project, sessionA), { bytes: 1 }, { bytes: 1 }], {
			type: "image/png",
			size: 68,
		}),
	).toContain("最多 4 张");
	expect(composerImageAddError(store.get(project, sessionB), { type: "image/png", size: 68 })).toBeUndefined();
	expect(composerImageAddError([], { type: "image/png", size: 7 * 1024 * 1024 })).toContain("单张 6 MiB");
	expect(COMPOSER_DRAFT_LIMIT_NOTE).toContain("刷新或关闭页面后不保留");
	expect(COMPOSER_DRAFT_LIMIT_NOTE).toContain("最多 4 张");
});

test("removing a session, project or sent ids only clears that attachment draft", () => {
	const store = new ComposerAttachmentDraftStore();
	const a1 = attachment("a1");
	const a2 = attachment("a2");
	store.set(project, sessionA, [a1, a2]);
	store.set(project, sessionB, [attachment("b1", sessionB)]);
	store.set("project-b", sessionA, [attachment("p2", sessionA)]);

	expect(store.removeIds(composerDraftKey(project, sessionA), ["a1"])).toBe(1);
	expect(store.get(project, sessionA).map(item => item.id)).toEqual(["a2"]);
	expect(store.get(project, sessionB).map(item => item.id)).toEqual(["b1"]);

	store.removeSession(project, sessionA);
	expect(store.get(project, sessionA)).toEqual([]);
	expect(store.get(project, sessionB).map(item => item.id)).toEqual(["b1"]);
	expect(store.get("project-b", sessionA).map(item => item.id)).toEqual(["p2"]);

	store.removeProject(project);
	expect(store.get(project, sessionB)).toEqual([]);
	expect(store.get("project-b", sessionA).map(item => item.id)).toEqual(["p2"]);
});

test("a late image read updates only still-present placeholders in their own draft", () => {
	const store = new ComposerAttachmentDraftStore();
	const placeholder = attachment("a1");
	const removed = attachment("a2");
	const key = composerDraftKey(project, sessionA)!;
	store.set(project, sessionA, [placeholder, removed]);

	store.set(project, sessionB, [attachment("b1", sessionB)]);
	const loaded = { ...placeholder, image: image("a1"), bytes: 68 };
	expect(store.replaceAttachment(key, placeholder, loaded)).toBe(true);
	expect(store.get(project, sessionB).map(item => item.id)).toEqual(["b1"]);
	expect(store.get(project, sessionA)[0]).toEqual(loaded);

	store.removeAttachment(key, removed);
	expect(store.replaceAttachment(key, removed, { ...removed, image: image("a2") })).toBe(false);
	expect(store.get(project, sessionA).map(item => item.id)).toEqual(["a1"]);
});

test("the draft store keeps a bounded LRU set across sessions and projects", () => {
	const store = new ComposerAttachmentDraftStore();
	const sessionIds = Array.from({ length: MAX_COMPOSER_ATTACHMENT_DRAFTS }, (_, index) => `session-${index}`);
	for (const [index, sessionId] of sessionIds.entries()) {
		const session = { presetId: "fixture", sessionId };
		store.set(project, session, [attachment(`draft-${index}`, session)]);
	}
	expect(store.keys()).toHaveLength(MAX_COMPOSER_ATTACHMENT_DRAFTS);
	// Reading the oldest draft refreshes its recency.
	expect(store.get(project, { presetId: "fixture", sessionId: sessionIds[0]! })).toHaveLength(1);
	const newest = { presetId: "fixture", sessionId: "session-new" };
	store.set(project, newest, [attachment("draft-new", newest)]);
	expect(store.keys()).toHaveLength(MAX_COMPOSER_ATTACHMENT_DRAFTS);
	expect(store.get(project, { presetId: "fixture", sessionId: sessionIds[0]! }).map(item => item.id)).toEqual([
		"draft-0",
	]);
	expect(store.get(project, { presetId: "fixture", sessionId: sessionIds[1]! })).toEqual([]);
	expect(store.get(project, newest).map(item => item.id)).toEqual(["draft-new"]);
});
