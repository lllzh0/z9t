import type { SessionKey } from "@z9t/workflow-ui-protocol";
import type { ComposerImage } from "./attachments";

/**
 * One row per pasted/dropped/selected image, kept in attachment order. A row
 * starts as a placeholder while its bytes load and only later carries the
 * ComposerImage; removing it invalidates the in-flight read instead of letting
 * a late result reappear.
 */
export interface ComposerAttachment {
	id: string;
	name: string;
	bytes: number;
	session: SessionKey | undefined;
	projectId: string | undefined;
	image?: ComposerImage;
}

/** Keep the composer memory bounded across sessions/projects (LRU). */
export const MAX_COMPOSER_ATTACHMENT_DRAFTS = 8;

export const COMPOSER_DRAFT_LIMIT_NOTE =
	"本页附件草稿按项目/预设/会话分别保留在内存中（最多保留最近 8 个会话的草稿），仅当前标签页可见；刷新或关闭页面后不保留。每个会话最多 4 张图片，单张不超过 6 MiB，合计不超过 8 MiB。";

export function composerDraftKey(projectId: string | undefined, session: SessionKey | undefined): string | undefined {
	if (!projectId || !session) return undefined;
	return JSON.stringify([projectId, session.presetId, session.sessionId]);
}

/**
 * In-memory attachment drafts for the current page. Nothing is written to disk
 * or sessionStorage: switching sessions/presets restores the matching draft,
 * while refresh/close intentionally clears every draft.
 */
export class ComposerAttachmentDraftStore {
	readonly #drafts = new Map<string, ComposerAttachment[]>();

	/** Reading sidebar metadata must not change the eviction order. */
	sessions(projectId: string | undefined, presetId: string | undefined): SessionKey[] {
		if (!projectId || !presetId) return [];
		const sessions: SessionKey[] = [];
		for (const [first] of this.#drafts.values()) {
			if (first?.projectId === projectId && first.session?.presetId === presetId) sessions.push(first.session);
		}
		return sessions;
	}

	keys(): string[] {
		return [...this.#drafts.keys()];
	}

	getKey(key: string | undefined): ComposerAttachment[] {
		if (!key) return [];
		const list = this.#drafts.get(key);
		if (!list) return [];
		// Touch on read so returning to a draft counts as recent use.
		this.#drafts.delete(key);
		this.#drafts.set(key, list);
		return [...list];
	}

	get(projectId: string | undefined, session: SessionKey | undefined): ComposerAttachment[] {
		return this.getKey(composerDraftKey(projectId, session));
	}

	setKey(key: string | undefined, attachments: readonly ComposerAttachment[]): void {
		if (!key) return;
		this.#drafts.delete(key);
		if (attachments.length) this.#drafts.set(key, [...attachments]);
		while (this.#drafts.size > MAX_COMPOSER_ATTACHMENT_DRAFTS) {
			const oldest = this.#drafts.keys().next().value;
			if (oldest === undefined) break;
			this.#drafts.delete(oldest);
		}
	}

	set(
		projectId: string | undefined,
		session: SessionKey | undefined,
		attachments: readonly ComposerAttachment[],
	): void {
		this.setKey(composerDraftKey(projectId, session), attachments);
	}

	hasAttachment(key: string | undefined, attachment: ComposerAttachment): boolean {
		if (!key) return false;
		return (this.#drafts.get(key) ?? []).some(item => item.id === attachment.id);
	}

	/** Fills a still-present placeholder; returns false when it was already removed. */
	replaceAttachment(key: string | undefined, attachment: ComposerAttachment, next: ComposerAttachment): boolean {
		if (!key) return false;
		const list = this.#drafts.get(key);
		if (!list) return false;
		const index = list.findIndex(item => item.id === attachment.id);
		if (index < 0) return false;
		this.#drafts.set(
			key,
			list.map((item, itemIndex) => (itemIndex === index ? next : item)),
		);
		return true;
	}

	removeAttachment(key: string | undefined, attachment: ComposerAttachment): boolean {
		if (!key) return false;
		const list = this.#drafts.get(key);
		if (!list) return false;
		const next = list.filter(item => item.id !== attachment.id);
		if (next.length === list.length) return false;
		this.setKey(key, next);
		return true;
	}

	removeIds(key: string | undefined, ids: readonly string[]): number {
		if (!key || !ids.length) return 0;
		const list = this.#drafts.get(key);
		if (!list) return 0;
		const sent = new Set(ids);
		const next = list.filter(item => !sent.has(item.id));
		const removed = list.length - next.length;
		if (removed) this.setKey(key, next);
		return removed;
	}

	removeSession(projectId: string, key: SessionKey): void {
		this.#drafts.delete(composerDraftKey(projectId, key) ?? "");
	}

	removeProject(projectId: string): void {
		for (const key of this.#drafts.keys()) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(key);
			} catch {
				continue;
			}
			if (Array.isArray(parsed) && parsed[0] === projectId) this.#drafts.delete(key);
		}
	}

	clear(): void {
		this.#drafts.clear();
	}
}
