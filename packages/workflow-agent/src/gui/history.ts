import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { listSessionsReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	MAX_TASK_FRAGMENT_SNIPPET,
	type ProjectFragmentWire,
	type SessionKey,
	type SessionSummary,
	type TranscriptEntry,
	type TranscriptEntryText,
	type TranscriptMatch,
	type TranscriptPage,
} from "@z9t/workflow-ui-protocol";
import { sessionStateDirectory } from "../runtime/session-state";
import {
	isUnusedSession,
	loadSessionOrganization,
	sessionAgentDirectory,
	withReviewTitle,
} from "../runtime/session-organization";
import {
	BlobStore,
	isBlobRef,
	parseBlobRef,
	resolveImageData,
} from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { getBlobsDir } from "@oh-my-pi/pi-utils";
import { isStoredImageBlock } from "./image-blocks";
import { digest, readJson, record } from "../storage";
import { MAX_ENTRY_CHARS, safeSliceEnd, safeSliceStart, sessionSummaries, transcriptEntriesFromMessages } from "./projection";

export const DEFAULT_PAGE_SIZE = 40;
export const MAX_PAGE_SIZE = 200;
/** The workbench receives a base64 data URL; keep one frame well below the socket buffer. */
const MAX_HISTORY_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Roots resolved by the launching preset. History reads stay read-only: they
 * never open a session writer, never take the exclusive lock and never activate
 * the preset. `blobRoots` is preserved for the preset-scoped image slice; the
 * current loader resolves blobs through the process blob directory.
 */
export interface SessionRoot {
	sessionDir: string;
	blobRoots: string[];
	scope?: { home: string; cwd: string; presetId: string };
}

export function workspaceSessionRoot(home: string, cwd: string, presetId: string, sessionDir?: string): SessionRoot {
	return {
		sessionDir:
			sessionDir ??
			(presetId === "legacy" ? path.join(home, "sessions") : path.join(home, "presets", presetId, "sessions")),
		blobRoots: [],
		scope: { home, cwd, presetId },
	};
}

export function workspaceSessionAgentDir(home: string, presetId: string): string {
	return sessionAgentDirectory(home, presetId);
}

export interface TranscriptRequest {
	root: SessionRoot;
	key: SessionKey;
	cursor?: string;
	limit?: number;
	match?: TranscriptMatch;
	sourceId?: string;
}

export interface TranscriptEntryRequest {
	root: SessionRoot;
	key: SessionKey;
	entryId: string;
	sourceId?: string;
	offset?: number;
}

function matchOccurrence(text: string, query: string, occurrence = 1): RegExpExecArray | null {
	const escaped = RegExp.escape(query.trim());
	if (occurrence <= 1) return new RegExp(escaped, "iu").exec(text);
	const pattern = new RegExp(escaped, "giu");
	let seen = 0;
	let match: RegExpExecArray | null;
	while ((match = pattern.exec(text))) {
		if (++seen === occurrence) return match;
	}
	return null;
}

function normalizeEntryId(entryId: string): string {
	return entryId.startsWith("history:") ? entryId.slice("history:".length) : entryId;
}

function entryIdSuffix(entryId: string): string {
	const normalized = normalizeEntryId(entryId);
	const index = normalized.indexOf(":");
	return index < 0 ? "" : normalized.slice(index);
}

/**
 * Resolves one entry in the full (unclipped) transcript projection. Live rows
 * carry a transient runtime id, so `sourceId` plus the stable block suffix is
 * the portable key; pages and search hits also match by their exact id.
 */
function findFullEntry(
	entries: readonly TranscriptEntry[],
	entryId: string,
	sourceId: string | undefined,
): TranscriptEntry | undefined {
	const normalized = normalizeEntryId(entryId);
	// Live rows come from the collapsed transcript; their numeric prefix is not
	// the full-history index, so only the persisted source id can resolve them.
	if (entryId.startsWith("history:") && !sourceId) return undefined;
	const candidates = sourceId ? entries.filter(entry => entry.sourceId === sourceId) : entries;
	const exact = candidates.find(entry => entry.id === normalized);
	if (exact) return exact;
	// Without a persisted message id a suffix is ambiguous; refuse instead of
	// returning a different message's text.
	if (!sourceId) return undefined;
	const suffix = entryIdSuffix(entryId);
	if (!suffix) return undefined;
	return candidates.find(entry => entryIdSuffix(entry.id) === suffix);
}

/**
 * Returns one bounded slice of an entry's complete text. The browser keeps the
 * first screen clipped and follows `nextOffset` only when the operator asks to
 * read or copy the rest.
 */
export async function readTranscriptEntry(request: TranscriptEntryRequest): Promise<TranscriptEntryText> {
	const file = await resolveSessionFile(request.root, request.key.sessionId);
	const revision = await sessionFileRevision(file);
	const entries = await readSearchEntries(file, revision);
	const entry = findFullEntry(entries, request.entryId, request.sourceId);
	if (!entry) throw new Error("找不到完整消息，请刷新后重试");
	const offset = request.offset ?? 0;
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("消息位置无效");
	if (offset > entry.text.length) throw new Error("消息位置已超出全文范围");
	const end = Math.max(offset, safeSliceEnd(entry.text, offset + MAX_ENTRY_CHARS));
	const text = entry.text.slice(offset, end);
	return {
		v: 1,
		session: request.key,
		entryId: request.entryId,
		revision,
		length: entry.text.length,
		offset,
		text,
		...(end < entry.text.length ? { nextOffset: end } : {}),
	};
}

interface ParsedCursor {
	revision: string;
	index: number;
	mode: "older" | "newer" | "full-older" | "full-newer";
}

function parseCursor(cursor: string | undefined): ParsedCursor | undefined {
	if (!cursor) return undefined;
	const [revision, raw, mode = "older", extra] = cursor.split("|");
	const index = Number(raw);
	if (
		!revision ||
		!raw ||
		!Number.isSafeInteger(index) ||
		index < 0 ||
		extra !== undefined ||
		(mode !== "older" && mode !== "newer" && mode !== "full-older" && mode !== "full-newer")
	)
		throw new Error("历史游标格式无效");
	return { revision, index, mode };
}

function pageLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_PAGE_SIZE;
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("分页大小必须是正整数");
	return Math.min(limit, MAX_PAGE_SIZE);
}

function insideDir(root: string, target: string): boolean {
	const normalizedRoot = process.platform === "win32" ? root.toLowerCase() : root;
	const normalizedTarget = process.platform === "win32" ? target.toLowerCase() : target;
	return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

/** Discover files once per root and keep both list and read inside the product workspace. */
export async function listSessionFiles(
	root: SessionRoot,
	presetId: string,
	activeSessionId?: string,
): Promise<{ summary: SessionSummary; file: string; empty: boolean }[]> {
	let directory: string;
	try {
		directory = await fs.realpath(root.sessionDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const scope = root.scope;
	if (scope && (scope.presetId !== presetId || !insideDir(await fs.realpath(scope.home), directory)))
		throw new Error("会话目录超出应用范围");
	const infos = await listSessionsReadOnly(directory, new FileSessionStorage());
	const results = await Promise.all(
		infos.map(async info => {
			try {
				const file = await fs.realpath(info.path);
				if (!insideDir(directory, file)) return;
				if (scope && (await fs.realpath(info.cwd)) !== scope.cwd) return;
				if (scope && info.id !== activeSessionId) {
					const manifest = record(
						await readJson(path.join(sessionStateDirectory(scope.home, info.id), "manifest.json")),
						"会话记录",
					);
					const preset = manifest.preset === undefined ? "legacy" : record(manifest.preset, "预设").id;
					if (manifest.sessionId !== info.id || manifest.cwd !== scope.cwd || preset !== presetId) return;
				}
				const history = scope ? await withReviewTitle(info, scope.home) : info;
				return {
					file,
					summary: sessionSummaries([history], presetId, activeSessionId)[0]!,
					empty: isUnusedSession(history),
				};
			} catch {
				return;
			}
		}),
	);
	return results.filter(item => item !== undefined);
}

export async function listSessions(
	root: SessionRoot,
	presetId: string,
	activeSessionId?: string,
	retained?: ReadonlySet<string>,
): Promise<SessionSummary[]> {
	const files = await listSessionFiles(root, presetId, activeSessionId);
	const agentDir = root.scope && sessionAgentDirectory(root.scope.home, presetId);
	const organization = agentDir && files.length ? await loadSessionOrganization(agentDir) : undefined;
	const visible: SessionSummary[] = [];
	for (const { summary, empty } of files) {
		const id = summary.key.sessionId;
		const isPinned = organization?.pinned.has(id) === true;
		const isArchived = organization?.archived.has(id) === true;
		if (empty && !isPinned && !isArchived && !retained?.has(id)) continue;
		visible.push({ ...summary, ...(isPinned && { pinned: true }), ...(isArchived && { archived: true }) });
	}
	// The browser keeps its archived/recent split and pins first; the server
	// supplies the same ordering the terminal list uses.
	const pinned = organization?.pinned ?? new Set<string>();
	visible.sort(
		(left, right) =>
			Number(pinned.has(right.key.sessionId)) - Number(pinned.has(left.key.sessionId)) ||
			right.updatedAt - left.updatedAt,
	);
	return visible;
}

/** Activation never trusts a browser path. */
export async function resolveSessionFile(root: SessionRoot, sessionId: string): Promise<string> {
	const found = (await listSessionFiles(root, root.scope?.presetId ?? "legacy")).find(
		item => item.summary.key.sessionId === sessionId,
	);
	if (!found) throw new Error("会话不存在或不属于当前预设");
	return found.file;
}

export async function sessionFileRevision(file: string): Promise<string> {
	const stat = await fs.stat(file);
	return digest(`${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`);
}

async function readHistoryEntries(file: string, full: boolean) {
	const sources = new Map<number, string>();
	const messages = await loadSessionMessagesReadOnly(file, {
		hydrateImages: false,
		collapseCompactedHistory: !full,
		onTranscriptSource: (index, id) => sources.set(index, id),
	});
	return transcriptEntriesFromMessages(messages, full, sources);
}

/**
 * Serves one persisted image block by its message id and image index. The
 * browser never supplies a blob reference: the session file must contain the
 * message and the block, so deleted sessions/projects and arbitrary blobs fail.
 */
export async function readSessionAttachment(
	root: SessionRoot,
	session: SessionKey,
	sourceId: string,
	imageIndex: number,
): Promise<{ image: { mimeType: string; dataUrl: string; bytes: number } }> {
	const file = await resolveSessionFile(root, session.sessionId);
	const sources = new Map<number, string>();
	let messages: AgentMessage[];
	try {
		// Do not hydrate every image in the session: read the target blob only.
		messages = await loadSessionMessagesReadOnly(file, {
			hydrateImages: false,
			collapseCompactedHistory: true,
			onTranscriptSource: (index, id) => sources.set(index, id),
		});
	} catch {
		throw new Error("图片文件缺失或会话已被删除，无法读取。");
	}
	const messageIndex = [...sources.entries()].find(([, id]) => id === sourceId)?.[0];
	if (messageIndex === undefined) throw new Error("找不到这条消息；会话可能已变化或已删除。");
	const content = (messages[messageIndex] as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) throw new Error("这条消息没有可读取的图片。");
	const images = content.filter(isStoredImageBlock);
	const block = images[imageIndex];
	if (!block) throw new Error("图片不存在或已从这条消息中移除。");
	const rawMimeType = block.mimeType.toLowerCase();
	if (!/^image\/(?:png|jpe?g|gif|webp)$/.test(rawMimeType))
		throw new Error("此图片格式不能在工作台查看。");
	const mimeType = rawMimeType === "image/jpg" ? "image/jpeg" : rawMimeType;
	let data = block.data;
	if (isBlobRef(data)) {
		const blobs = new BlobStore(getBlobsDir());
		const hash = parseBlobRef(data);
		if (!hash) throw new Error("图片引用无效，无法读取。");
		const storedBytes = blobs.sizeSync(hash);
		if (storedBytes === null) throw new Error("图片文件缺失，无法读取。");
		if (storedBytes > MAX_HISTORY_IMAGE_BYTES) throw new Error("图片超过工作台 8 MiB 的可查看上限。");
		data = await resolveImageData(blobs, data);
	}
	if (isBlobRef(data)) throw new Error("图片文件缺失，无法读取。");
	if (Math.floor((data.length * 3) / 4) > MAX_HISTORY_IMAGE_BYTES)
		throw new Error("图片超过工作台 8 MiB 的可查看上限。");
	const bytes = Buffer.from(data, "base64");
	if (!bytes.length) throw new Error("图片内容为空。");
	return { image: { mimeType, dataUrl: `data:${mimeType};base64,${data}`, bytes: bytes.length } };
}

export async function readSearchEntries(file: string, revision: string) {
	const entries = await readHistoryEntries(file, true);
	if ((await sessionFileRevision(file)) !== revision) throw new Error("会话已变化，请重新读取历史");
	return entries;
}

export async function readSourceForHandoff(root:SessionRoot,session:SessionKey,sourceId:string){
	const file=await resolveSessionFile(root,session.sessionId);
	const entries=await readSearchEntries(file,await sessionFileRevision(file));
	const rows=entries.filter(entry=>entry.sourceId===sourceId);
	const first=rows[0];
	if(!first || (first.role!=="user"&&first.role!=="assistant"))throw new Error("来源已删除");
	const text=rows.map(row=>row.text).join("\n");
	return {session,sourceId,role:first.role,at:first.at,available:true,text,
		revision:new Bun.CryptoHasher("sha256").update(text).digest("hex")};
}

export async function readTaskFragment(
	root: SessionRoot,
	session: SessionKey,
	sourceId: string,
): Promise<ProjectFragmentWire> {
	const file = await resolveSessionFile(root, session.sessionId);
	const entries = await readSearchEntries(file, await sessionFileRevision(file));
	const parts = entries.filter(entry => entry.sourceId === sourceId);
	const original = parts[0];
	if (original?.role !== "user" && original?.role !== "assistant") throw new Error("找不到片段原文");
	return {
		session,
		sourceId,
		role: original.role,
		at: original.at,
		snippet: parts
			.map(entry => entry.text)
			.join(" ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, MAX_TASK_FRAGMENT_SNIPPET),
	};
}

/**
 * Reads one page of a session transcript along the persisted leaf path.
 * The cursor binds to the file size and mtime: once the file changes any older
 * cursor is rejected so the browser cannot stitch two revisions together.
 */
export async function readTranscriptPage(request: TranscriptRequest): Promise<TranscriptPage> {
	const file = await resolveSessionFile(request.root, request.key.sessionId);
	const revision = await sessionFileRevision(file);
	const parsed = parseCursor(request.cursor);
	if (parsed && parsed.revision !== revision) throw new Error("会话已变化，请重新读取最新历史");
	const match = request.match;
	if (match && match.revision !== revision) throw new Error("会话已变化，请重新搜索");
	const full = !!request.sourceId || !!match?.entryId || parsed?.mode.startsWith("full-") === true;
	const entries = full ? await readSearchEntries(file, revision) : await readHistoryEntries(file, false);
	const limit = pageLimit(request.limit);
	const found = request.sourceId
		? entries.findIndex(entry => entry.sourceId === request.sourceId)
		: match
			? entries.findIndex(entry => entry.id === match.entryId)
			: -1;
	if (request.sourceId && found < 0) throw new Error("找不到片段原文，消息可能已删除或不在当前分支");
	const hit = match && found >= 0 ? matchOccurrence(entries[found]!.text, match.query, match.occurrence) : null;
	if (match?.entryId && !hit) throw new Error("命中消息已变化，请重新搜索");

	const forward = parsed?.mode.endsWith("newer");
	let end = parsed && !forward ? Math.min(parsed.index, entries.length) : entries.length;
	const start =
		found >= 0
			? Math.max(0, found - Math.floor(limit / 2))
			: forward && parsed
				? Math.min(parsed.index, entries.length)
				: Math.max(0, end - limit);
	if (found >= 0 || forward) end = Math.min(start + limit, entries.length);
	const focusStart =
		hit && entries[found]!.text.length > MAX_ENTRY_CHARS
			? safeSliceStart(entries[found]!.text, Math.max(0, hit.index - 500))
			: 0;
	const prefix = full ? "full-" : "";
	return {
		v: 1,
		session: request.key,
		cursor: start > 0 ? `${revision}|${start}|${prefix}older` : null,
		...(end < entries.length ? { newerCursor: `${revision}|${end}|${prefix}newer` } : {}),
		...(found >= 0
			? {
					focus: {
						entryId: entries[found]!.id,
						sourceId: request.sourceId,
						start: hit ? hit.index - focusStart : 0,
						end: hit ? hit.index - focusStart + hit[0].length : 0,
					},
				}
			: {}),
		entries: entries.slice(start, end).map((entry, index) => {
			if (!full || entry.text.length <= MAX_ENTRY_CHARS) return entry;
			const offset = start + index === found ? focusStart : 0;
			const sliceEnd = Math.max(offset, safeSliceEnd(entry.text, offset + MAX_ENTRY_CHARS));
			const text = entry.text.slice(offset, sliceEnd);
			return {
				...entry,
				text,
				truncated: true,
				totalLength: entry.text.length,
				shownOffset: offset,
				shownLength: text.length,
			};
		}),
	};
}
