import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	MAX_CHAT_MESSAGE_CHARS,
	MAX_IMAGE_ATTACHMENTS,
	type PausedMessage,
	type RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import { sessionStateDirectory } from "../runtime/session-state";
import { atomicText } from "../storage";
import { imageContentsFromWire } from "./image-attachments";

export const PAUSED_MESSAGES_FILE = "paused-messages.json";
export const PAUSED_MESSAGES_VERSION = 1;
/** Bounds on one session's persisted paused queue (memory may still hold more). */
export const MAX_PAUSED_ENTRIES_PER_SESSION = 20;
export const MAX_PAUSED_FILE_BYTES = 32 * 1024 * 1024;
// Old v1 writers counted compact entries but indented the file. Allow only
// bounded whitespace overhead for the 20 entries and up to 80 image objects.
const LEGACY_INDENTATION_BYTES = 16 * 1024;

export interface PausedEntry extends PausedMessage, RestoredQueuedMessage {
	/**
	 * Project/preset/session identity the message was paused in. Ids are only
	 * resumable in that session; a stop that races a session switch must not make
	 * the old queue addressable in the replacement session.
	 */
	sessionKey: string;
}

export function pauseScopeKey(scope: Pick<RuntimeScope, "projectId" | "presetId" | "sessionId">): string {
	return `${scope.projectId}\u0000${scope.presetId}\u0000${scope.sessionId}`;
}

export function pausedMessagesFile(home: string, sessionId: string): string {
	return path.join(sessionStateDirectory(home, sessionId), PAUSED_MESSAGES_FILE);
}

async function validateEntry(value: unknown, expectedScopeKey: string): Promise<PausedEntry | undefined> {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.id !== "string" ||
		!value.id ||
		value.id.length > 200 ||
		typeof value.text !== "string" ||
		value.text.length > MAX_CHAT_MESSAGE_CHARS ||
		(value.queue !== "steer" && value.queue !== "followUp") ||
		typeof value.pausedAt !== "number" ||
		!Number.isFinite(value.pausedAt) ||
		value.sessionKey !== expectedScopeKey
	)
		return undefined;
	let images: ImageContent[] = [];
	if (value.images !== undefined) {
		if (!Array.isArray(value.images) || value.images.length > MAX_IMAGE_ATTACHMENTS) return undefined;
		for (const item of value.images) {
			if (
				!isRecord(item) ||
				item.type !== "image" ||
				typeof item.mimeType !== "string" ||
				typeof item.data !== "string"
			)
				return undefined;
			images.push({ type: "image", data: item.data, mimeType: item.mimeType.toLowerCase() });
		}
		try {
			images = await imageContentsFromWire(images);
		} catch {
			// A corrupt attachment invalidates its message, never its neighbors.
			return undefined;
		}
	}
	if (!value.text.trim() && !images.length) return undefined;
	return {
		id: value.id,
		text: value.text,
		queue: value.queue,
		pausedAt: value.pausedAt,
		sessionKey: expectedScopeKey,
		...(images.length ? { images } : {}),
	};
}

/** Reading never submits messages or changes the file. */
export async function loadPausedEntries(home: string, scope: RuntimeScope): Promise<PausedEntry[]> {
	const file = pausedMessagesFile(home, scope.sessionId);
	const unreadable = new Error("无法读取本地暂停记录，已保护原文件。请检查文件和权限，修复后重新打开会话。");
	let parsed: unknown;
	const stat = await fs.lstat(file).catch(error => {
		if (error.code === "ENOENT") return undefined;
		throw unreadable;
	});
	if (!stat) return [];
	if (!stat.isFile() || stat.size > MAX_PAUSED_FILE_BYTES + LEGACY_INDENTATION_BYTES) throw unreadable;
	try {
		parsed = await Bun.file(file).json();
	} catch {
		throw unreadable;
	}
	if (
		(stat.size > MAX_PAUSED_FILE_BYTES && Buffer.byteLength(JSON.stringify(parsed)) > MAX_PAUSED_FILE_BYTES) ||
		!isRecord(parsed) ||
		parsed.version !== PAUSED_MESSAGES_VERSION ||
		parsed.projectId !== scope.projectId ||
		parsed.presetId !== scope.presetId ||
		parsed.sessionId !== scope.sessionId ||
		!Array.isArray(parsed.entries)
	)
		throw unreadable;
	const scopeKey = pauseScopeKey(scope);
	const seen = new Set<string>();
	const entries: PausedEntry[] = [];
	for (const item of parsed.entries) {
		if (entries.length >= MAX_PAUSED_ENTRIES_PER_SESSION) break;
		const entry = await validateEntry(item, scopeKey);
		if (!entry || seen.has(entry.id)) continue;
		seen.add(entry.id);
		entries.push(entry);
	}
	if (parsed.entries.length && !entries.length) throw unreadable;
	return entries;
}

/**
 * Keep the newest messages that fit. Return the one-based positions of
 * memory-only messages in the same order as the session's pause list.
 */
export async function savePausedEntries(
	home: string,
	scope: RuntimeScope,
	entries: readonly PausedEntry[],
	requireAll = false,
): Promise<number[]> {
	const file = pausedMessagesFile(home, scope.sessionId);
	const scopeKey = pauseScopeKey(scope);
	const selected: PausedEntry[] = [];
	const payload = {
		version: PAUSED_MESSAGES_VERSION,
		projectId: scope.projectId,
		presetId: scope.presetId,
		sessionId: scope.sessionId,
		savedAt: Date.now(),
		entries: selected,
	};
	// The empty envelope includes both array brackets and the final newline.
	// Each added entry costs exactly its compact UTF-8 bytes plus any comma.
	const serialize = () => `${JSON.stringify(payload)}\n`;
	let bytes = Buffer.byteLength(serialize());
	const unsaved: number[] = [];
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry =
			selected.length < MAX_PAUSED_ENTRIES_PER_SESSION ? await validateEntry(entries[index], scopeKey) : undefined;
		if (!entry) {
			unsaved.push(index + 1);
			continue;
		}
		const size = Buffer.byteLength(JSON.stringify(entry)) + (selected.length ? 1 : 0);
		if (bytes + size > MAX_PAUSED_FILE_BYTES) {
			unsaved.push(index + 1);
			continue;
		}
		selected.push(entry);
		bytes += size;
	}
	// Editing may grow an item. Never overwrite a good queue with a truncated one.
	if (requireAll && unsaved.length) throw new Error("暂停列表超过本地存储上限，请减小附件或先处理其他暂停消息。");
	if (!selected.length) {
		await fs.rm(file, { force: true });
	} else {
		selected.reverse();
		await atomicText(file, serialize());
	}
	return unsaved.reverse();
}
