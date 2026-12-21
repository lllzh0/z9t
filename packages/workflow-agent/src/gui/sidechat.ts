import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import { isChatSoul, type ChatSoul, type RuntimeScope, type SideChatReplyWire } from "@z9t/workflow-ui-protocol";
import { atomicJson, readJson } from "../storage";
import { ProjectCorruptFileError, readJsonDocument } from "../project/files";
import {
	ChatWorkQueue,
	chatGroupKey,
	sameChatScope,
	type ChatWorkAssignment,
	type ChatWorkDelivery,
	type ChatWorkInput,
	type ChatWorkOutcome,
} from "./chat-work";

export interface SideChatPersonaInput {
	scope: RuntimeScope;
	allowDispatch: boolean;
	text: string;
	history: readonly unknown[];
	signal: AbortSignal;
	soul: ChatSoul;
}

type ConfirmChatWork = (
	input: Pick<ChatWorkAssignment, "scope" | "channelId" | "task"> & { signal: AbortSignal },
) => Promise<Pick<ChatWorkAssignment, "mode" | "approvalMode"> | undefined>;

export interface SideChatPersonaReply {
	replyText: string;
	assistantMessage: unknown;
	task?: string;
}

export const SIDE_CHAT_FILE = "sidechats.json";
const SIDE_CHAT_SCHEMA_VERSION = 1;

/** Sidecar metadata that makes opaque group keys attributable to a session. */
interface ChatGroupMeta {
	version: 1;
	projectId: string;
	presetId: string;
	sessionId: string;
	channelId: string;
}

function groupMeta(scope: RuntimeScope, channelId: string): ChatGroupMeta {
	return {
		version: 1,
		projectId: scope.projectId,
		presetId: scope.presetId,
		sessionId: scope.sessionId,
		channelId,
	};
}

function recordIdentity(record: SideChatRecord): string {
	return JSON.stringify([
		record.channelId,
		record.scope.projectId,
		record.scope.presetId,
		record.scope.sessionId,
		record.scope.generation,
		record.at,
		record.prompt,
		record.replyText,
	]);
}

function addUniqueRecords(
	base: readonly SideChatRecord[],
	additions: readonly SideChatRecord[],
): SideChatRecord[] {
	const seen = new Set(base.map(recordIdentity));
	const merged = [...base];
	for (const record of additions) {
		const key = recordIdentity(record);
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(record);
	}
	return merged;
}

function isGroupMeta(value: unknown): value is ChatGroupMeta {
	if (typeof value !== "object" || value === null) return false;
	const meta = value as Partial<ChatGroupMeta>;
	return (
		meta.version === 1 &&
		typeof meta.projectId === "string" &&
		typeof meta.presetId === "string" &&
		typeof meta.sessionId === "string" &&
		typeof meta.channelId === "string"
	);
}

/** The worker only needs the ephemeral-turn capability of the live session. */
export interface SideChatSession {
	runEphemeralTurn(options: {
		promptText: string;
		tools?: false;
		history?: readonly unknown[];
		conversationKey?: string;
		signal?: AbortSignal;
	}): Promise<{ replyText: string; assistantMessage: unknown }>;
}

export interface SideChatRecord {
	channelId: string;
	scope: RuntimeScope;
	prompt: string;
	replyText: string;
	at: number;
	/** The real assistant message when the reply was recorded, replayed after a restart. */
	assistantMessage?: unknown;
}

/**
 * Persisted per-group context reset. `resetAfter` is the number of records
 * that existed when the user chose "start from a new context": those leading
 * records stay visible but are never replayed, while later turns accumulate
 * normally (including after a restart).
 */
interface ChatContextState {
	version: 2;
	resetAfter?: number;
}

export interface SideChatHistoryRecord {
	channelId: string;
	prompt: string;
	replyText: string;
	at: number;
}

export interface SideChatHistory {
	channelId: string;
	records: SideChatHistoryRecord[];
	groups: { channelId: string; records: number; lastAt: number }[];
	includeHistory: boolean;
	excludedRecords: number;
	warning?: string;
}

interface ChannelState {
	history: unknown[];
	conversationKey: string;
	turns: number;
	controller?: AbortController;
	/** True once the persisted group history was loaded or deliberately cleared. */
	loaded: boolean;
}

function scopeError(message: string): Error {
	return Object.assign(new Error(message), { code: "stale_scope" });
}

/**
 * Read-only side conversations bound to one runtime source. Every channel keeps
 * its own conversation key and detached history, so A's side chat can never
 * inherit B's context; cancellation/failure rotates the key before a retry so a
 * provider lineage is never resumed after it was aborted.
 */
export class SideChatService {
	readonly #session: SideChatSession;
	readonly #scope: () => RuntimeScope;
	readonly #dir: string;
	readonly #persona?: (input: SideChatPersonaInput) => Promise<SideChatPersonaReply>;
	readonly #confirmWork?: ConfirmChatWork;
	readonly #work: ChatWorkQueue;
	#channels = new Map<string, ChannelState>();
	#active?: { channelKey: string; scope: RuntimeScope; controller: AbortController; settled: Promise<void> };
	#records?: SideChatRecord[];
	#loadError?: string;
	/** Records whose disk write failed; only these may be retried by a later append. */
	#pendingWrites: SideChatRecord[] = [];

	constructor(options: {
		session: SideChatSession;
		scope: () => RuntimeScope;
		dir: string;
		persona?: (input: SideChatPersonaInput) => Promise<SideChatPersonaReply>;
		confirmWork?: ConfirmChatWork;
		runWork?: (input: ChatWorkInput) => Promise<ChatWorkOutcome>;
		formatWork?: (input: ChatWorkDelivery) => Promise<string>;
	}) {
		this.#session = options.session;
		this.#scope = options.scope;
		this.#dir = options.dir;
		this.#persona = options.persona;
		this.#confirmWork = options.confirmWork;
		this.#work = new ChatWorkQueue({
			dir: options.dir,
			scope: options.scope,
			run: options.runWork ?? (async () => ({ status: "interrupted" })),
			format: options.formatWork,
		});
	}

	get file(): string {
		return path.join(this.#dir, SIDE_CHAT_FILE);
	}

	get loadError(): string | undefined {
		return this.#loadError;
	}

	#channel(scope: RuntimeScope, channelId: string): ChannelState {
		// The scope is part of the key: A's side conversation can never be resumed
		// from B just because the browser reused the same channel label.
		const key = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		let channel = this.#channels.get(key);
		if (!channel) {
			channel = {
				history: [],
				conversationKey: `${key}:0`,
				turns: 0,
				loaded: false,
			};
			this.#channels.set(key, channel);
		}
		return channel;
	}

	#rotate(scope: RuntimeScope, channelId: string): void {
		const key = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		const channel = this.#channels.get(key);
		if (!channel) return;
		channel.turns++;
		channel.conversationKey = `${key}:${channel.turns}`;
	}

	async #loadRecords(): Promise<SideChatRecord[]> {
		if (this.#records) return this.#records;
		try {
			const read = await readJsonDocument(this.file);
			if (read.missing) this.#records = [];
			else {
				const data = read.value as { schemaVersion?: unknown; records?: unknown };
				if (data?.schemaVersion !== SIDE_CHAT_SCHEMA_VERSION || !Array.isArray(data.records))
					throw new Error("旁问记录结构无效");
				this.#records = data.records.filter(
					(record): record is SideChatRecord =>
						typeof record === "object" &&
						record !== null &&
						typeof (record as SideChatRecord).channelId === "string" &&
						typeof (record as SideChatRecord).replyText === "string" &&
						typeof (record as SideChatRecord).prompt === "string" &&
						typeof (record as SideChatRecord).at === "number" &&
						typeof (record as SideChatRecord).scope === "object" &&
						(record as SideChatRecord).scope !== null &&
						typeof (record as SideChatRecord).scope.projectId === "string" &&
						typeof (record as SideChatRecord).scope.presetId === "string" &&
						typeof (record as SideChatRecord).scope.sessionId === "string",
				);
			}
		} catch (error) {
			this.#records = [];
			this.#loadError = error instanceof ProjectCorruptFileError ? error.message : "旁问记录不可读，已跳过历史记录";
		}
		return this.#records;
	}

	async list(channelId?: string, scope?: RuntimeScope): Promise<SideChatRecord[]> {
		const records = await this.#loadRecords();
		const scoped = scope ? records.filter(record => sameChatScope(record.scope, scope)) : records;
		return channelId ? scoped.filter(record => record.channelId === channelId) : [...scoped];
	}

	last(channelId: string): SideChatRecord | undefined {
		return this.#records?.findLast(record => record.channelId === channelId);
	}

	#matchesProjectSession(
		recordScope: { projectId: string; presetId: string; sessionId: string },
		scope: RuntimeScope,
	): boolean {
		return (
			recordScope.projectId === scope.projectId &&
			recordScope.presetId === scope.presetId &&
			recordScope.sessionId === scope.sessionId
		);
	}

	/**
	 * Groups belong to one project/preset/session, independent of the worker
	 * activation generation. A restart or a switch away and back therefore sees
	 * the same groups, while another session never inherits them.
	 */
	async #scopedRecords(scope: RuntimeScope): Promise<SideChatRecord[]> {
		return (await this.#loadRecords()).filter(record => this.#matchesProjectSession(record.scope, scope));
	}

	#contextFile(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-context", `${chatGroupKey(scope, channelId)}.json`);
	}

	#contextMetaFile(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-context", `${chatGroupKey(scope, channelId)}.meta.json`);
	}

	async #writeContext(scope: RuntimeScope, channelId: string, state: ChatContextState): Promise<void> {
		await fs.mkdir(path.join(this.#dir, "chat-context"), { recursive: true, mode: 0o700 });
		await atomicJson(this.#contextFile(scope, channelId), state);
		// The sidecar has no records to enumerate from when a group is reset
		// before its first ask; it lets a permanent delete find this file.
		await atomicJson(this.#contextMetaFile(scope, channelId), groupMeta(scope, channelId));
	}

	async #resetAfter(
		scope: RuntimeScope,
		channelId: string,
		records: readonly SideChatRecord[],
	): Promise<{ resetAfter: number; migrated: boolean }> {
		const saved = (await readJson(this.#contextFile(scope, channelId)).catch(() => undefined)) as
			| Partial<ChatContextState>
			| { version?: unknown; includeHistory?: unknown }
			| undefined;
		if (saved?.version === 2) {
			const resetAfter = (saved as Partial<ChatContextState>).resetAfter;
			return {
				resetAfter:
					typeof resetAfter === "number" && Number.isSafeInteger(resetAfter) && resetAfter > 0
						? resetAfter
						: 0,
				migrated: false,
			};
		}
		if (saved?.version === 1) {
			// Freeze the old boolean as a watermark over the records that exist at
			// upgrade time. Only these become display-only; later turns are context.
			const resetAfter = saved.includeHistory === false ? records.length : 0;
			await this.#writeContext(scope, channelId, { version: 2, ...(resetAfter > 0 ? { resetAfter } : {}) });
			return { resetAfter, migrated: true };
		}
		return { resetAfter: 0, migrated: false };
	}

	/** Records after the reset watermark; only these are replayed. */
	#contextRecords(records: readonly SideChatRecord[], resetAfter: number): SideChatRecord[] {
		return records.slice(Math.min(resetAfter, records.length));
	}

	#assistantHistoryMessage(record: SideChatRecord): unknown {
		// Records written since the context fix carry the exact assistant message.
		const saved = record.assistantMessage as { role?: unknown; content?: unknown } | null | undefined;
		const hasContent =
			typeof saved?.content === "string" ||
			(Array.isArray(saved?.content) && saved.content.length > 0);
		if (saved?.role === "assistant" && hasContent) return saved;
		// Older records only kept the reply text; replay it as a plain assistant
		// turn so the persisted transcript still matches what the browser shows.
		return {
			role: "assistant",
			content: [{ type: "text", text: record.replyText }],
			stopReason: "stop",
			timestamp: record.at,
		};
	}

	/** Rebuilds the model-facing history from records after a reset watermark. */
	#hydrate(channel: ChannelState, records: readonly SideChatRecord[]): void {
		channel.history = records.flatMap(record => [
			{ role: "user", content: record.prompt, timestamp: record.at },
			this.#assistantHistoryMessage(record),
		]);
		channel.loaded = true;
	}

	/**
	 * Groups with local artifacts but no persisted turn (a saved soul, a reset
	 * marker or a work receipt) still belong in the group picker.
	 */
	async #artifactGroupIds(scope: RuntimeScope): Promise<Set<string>> {
		const ids = new Set<string>();
		const collect = async (directory: string, metaName: (entry: string) => string | undefined) => {
			for (const entry of await fs.readdir(directory).catch(() => [] as string[])) {
				const metaFile = metaName(entry);
				if (!metaFile) continue;
				const meta = await readJson(path.join(directory, metaFile)).catch(() => undefined);
				if (!isGroupMeta(meta) || !this.#matchesProjectSession(meta, scope)) continue;
				ids.add(meta.channelId);
			}
		};
		await Promise.all([
			collect(path.join(this.#dir, "chat-souls"), entry => (entry.endsWith(".meta.json") ? entry : undefined)),
			collect(path.join(this.#dir, "chat-context"), entry => (entry.endsWith(".meta.json") ? entry : undefined)),
			// Work groups are directories named by their hashed key with meta.json inside.
			(async () => {
				const directory = path.join(this.#dir, "chat-work");
				for (const entry of await fs
					.readdir(directory, { withFileTypes: true })
					.catch(() => [] as import("node:fs").Dirent[])) {
					if (!entry.isDirectory()) continue;
					const meta = await readJson(path.join(directory, entry.name, "meta.json")).catch(() => undefined);
					if (!isGroupMeta(meta) || !this.#matchesProjectSession(meta, scope)) continue;
					ids.add(meta.channelId);
				}
			})(),
		]);
		return ids;
	}

	/**
	 * The read path the browser uses whenever a group opens, the page reloads,
	 * the session changes or a worker restarts. It returns every visible record,
	 * says which leading ones a reset excluded, and loads the post-reset turns so
	 * screen and model history agree before the next submit.
	 */
	async history(scope: RuntimeScope, channelId: string): Promise<SideChatHistory> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		const scoped = await this.#scopedRecords(scope);
		const records = scoped
			.filter(record => record.channelId === channelId)
			.sort((left, right) => left.at - right.at);
		const { resetAfter, migrated } = await this.#resetAfter(scope, channelId, records);
		const excludedRecords = Math.min(resetAfter, records.length);
		const contextRecords = this.#contextRecords(records, resetAfter);
		const groups = new Map<string, { channelId: string; records: number; lastAt: number }>();
		for (const record of scoped) {
			const group = groups.get(record.channelId);
			if (group) {
				group.records++;
				group.lastAt = Math.max(group.lastAt, record.at);
			} else groups.set(record.channelId, { channelId: record.channelId, records: 1, lastAt: record.at });
		}
		for (const id of await this.#artifactGroupIds(scope)) {
			if (!groups.has(id)) groups.set(id, { channelId: id, records: 0, lastAt: 0 });
		}
		const channel = this.#channel(scope, channelId);
		// Hydrate while no request is running so the next submit sends the same
		// post-reset turns the browser now shows. A one-time v1 migration must
		// discard a history that was loaded before the watermark existed.
		if ((!channel.loaded || migrated) && !channel.controller) this.#hydrate(channel, contextRecords);
		else if (migrated) channel.loaded = false;
		return {
			channelId,
			records: records.map(record => ({
				channelId: record.channelId,
				prompt: record.prompt,
				replyText: record.replyText,
				at: record.at,
			})),
			groups: [...groups.values()].sort(
				(left, right) => right.lastAt - left.lastAt || left.channelId.localeCompare(right.channelId),
			),
			includeHistory: excludedRecords === 0,
			excludedRecords,
			...(this.#loadError ? { warning: this.#loadError } : {}),
		};
	}

	/**
	 * "Start from a new context" records a persistent watermark: every turn that
	 * exists now stays display-only, while later turns are sent normally (also
	 * after a restart). "Bring history back" removes the watermark.
	 */
	async setContext(scope: RuntimeScope, channelId: string, includeHistory: boolean): Promise<SideChatHistory> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		const channel = this.#channel(scope, channelId);
		if (channel.controller)
			throw Object.assign(new Error("等这条回复完成后再调整上下文"), { code: "invalid" });
		const records = (await this.#scopedRecords(scope))
			.filter(record => record.channelId === channelId)
			.sort((left, right) => left.at - right.at);
		const state: ChatContextState = includeHistory ? { version: 2 } : { version: 2, resetAfter: records.length };
		await this.#writeContext(scope, channelId, state);
		this.#hydrate(channel, includeHistory ? records : []);
		// Never resume the previous provider lineage after the visible context
		// was reset or replaced.
		this.#rotate(scope, channelId);
		return this.history(scope, channelId);
	}

	work(scope: RuntimeScope, channelId: string) {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		return this.#work.list(scope, channelId);
	}

	#soulFile(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-souls", `${chatGroupKey(scope, channelId)}.json`);
	}

	#soulMetaFile(scope: RuntimeScope, channelId: string): string {
		return path.join(this.#dir, "chat-souls", `${chatGroupKey(scope, channelId)}.meta.json`);
	}

	async soul(scope: RuntimeScope, channelId: string): Promise<ChatSoul> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		const saved = await readJson(this.#soulFile(scope, channelId)).catch(() => undefined);
		return isChatSoul(saved) ? saved : "default";
	}

	async setSoul(scope: RuntimeScope, channelId: string, soul: ChatSoul): Promise<ChatSoul> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
		await atomicJson(this.#soulFile(scope, channelId), soul);
		// The soul file itself has no scope fields; this sidecar lets a permanent
		// delete find custom channels that never produced a side-chat record.
		await atomicJson(this.#soulMetaFile(scope, channelId), groupMeta(scope, channelId));
		return soul;
	}

	/**
	 * Serialized append against the durable store. The process cache is never
	 * written back wholesale: another worker may have purged this session after
	 * this process last read the file. Only records whose own write failed are
	 * retried, together with the new record.
	 */
	async #appendRecord(record: SideChatRecord): Promise<void> {
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		await withFileLock(this.file, async () => {
			const failed = this.#pendingWrites;
			this.#records = undefined;
			this.#loadError = undefined;
			const onDisk = await this.#loadRecords();
			if (this.#loadError) {
				// Never overwrite a corrupt file; keep the new record in memory so the
				// current window can still show it.
				this.#pendingWrites = addUniqueRecords(failed, [record]);
				this.#records = addUniqueRecords(onDisk, this.#pendingWrites);
				return;
			}
			const merged = addUniqueRecords(onDisk, [...failed, record]);
			try {
				await atomicJson(this.file, { schemaVersion: SIDE_CHAT_SCHEMA_VERSION, records: merged });
				this.#pendingWrites = [];
				this.#records = merged;
			} catch {
				this.#pendingWrites = addUniqueRecords(failed, [record]);
				this.#records = addUniqueRecords(onDisk, this.#pendingWrites);
			}
		});
	}

	async submit(
		scope: RuntimeScope,
		channelId: string,
		prompt: string,
		signal?: AbortSignal,
		allowDispatch = false,
	): Promise<SideChatReplyWire> {
		if (!sameChatScope(scope, this.#scope())) throw scopeError("旁问来源已变化；请重新打开侧聊");
		const text = prompt.trim();
		if (!text) throw Object.assign(new Error("旁问内容不能为空"), { code: "invalid" });
		const channelKey = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		const channel = this.#channel(scope, channelId);
		if (this.#active) throw Object.assign(new Error("已有侧聊请求在进行中；先停止或等待完成"), { code: "invalid" });
		if (channel.controller) throw Object.assign(new Error("该侧聊已有进行中的请求"), { code: "invalid" });

		const controller = new AbortController();
		const onAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		channel.controller = controller;
		const { promise: settled, resolve } = Promise.withResolvers<void>();
		this.#active = { channelKey, scope, controller, settled };
		try {
			if (!channel.loaded) {
				const records = (await this.#scopedRecords(scope))
					.filter(record => record.channelId === channelId)
					.sort((left, right) => left.at - right.at);
				const { resetAfter } = await this.#resetAfter(scope, channelId, records);
				this.#hydrate(channel, this.#contextRecords(records, resetAfter));
			}
			const history = [...channel.history];
			const result: SideChatPersonaReply = this.#persona
				? await this.#persona({
						scope,
						allowDispatch,
						text,
						history,
						soul: await this.soul(scope, channelId),
						signal: controller.signal,
					})
				: await this.#session.runEphemeralTurn({
						promptText: text,
						tools: false,
						history,
						conversationKey: channel.conversationKey,
						signal: controller.signal,
					});
			controller.signal.throwIfAborted();
			if (!sameChatScope(scope, this.#scope())) throw scopeError("聊天来源已变化，请重新打开聊天窗。");
			// Opting in only allows a proposal. No model reply can authorize work.
			const task = result.task;
			const authorization =
				task && allowDispatch
					? await this.#confirmWork?.({ scope, channelId, task, signal: controller.signal })
					: undefined;
			controller.signal.throwIfAborted();
			const work =
				task && authorization ? await this.#work.enqueue({ scope, channelId, task, ...authorization }) : undefined;
			const replyText = task
				? work
					? "已交给工作区，进度见派单记录。"
					: "未派单，工作区没有收到这条任务。"
				: result.replyText;
			// Retain provider metadata for replay, but replace any premature model
			// claim that a proposed task was already started.
			const assistantMessage =
				task && result.assistantMessage && typeof result.assistantMessage === "object"
					? { ...result.assistantMessage, content: [{ type: "text", text: replyText }] }
					: result.assistantMessage;
			const record: SideChatRecord = {
				channelId,
				scope,
				prompt: text,
				replyText,
				at: Date.now(),
				assistantMessage,
			};
			channel.history.push({ role: "user", content: text, timestamp: record.at }, assistantMessage);
			await this.#appendRecord(record);
			return {
				channelId,
				conversationKey: channel.conversationKey,
				replyText,
				at: record.at,
				scope,
				...(work ? { work } : {}),
			};
		} catch (error) {
			// Never resume an aborted/failed provider lineage.
			this.#rotate(scope, channelId);
			throw error;
		} finally {
			channel.controller = undefined;
			this.#active = undefined;
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}
	}

	/**
	 * Removes every local side-chat copy of one deleted session: persisted
	 * prompt/reply records (all generations), per-channel soul choices, local
	 * chat-work receipts and in-memory conversation history. Other sessions keep
	 * their records and files. A corrupt record file is reported instead of
	 * being silently replaced.
	 */
	async purgeSession(target: {
		projectId: string;
		presetId: string;
		sessionId: string;
	}): Promise<{ records: number; groups: number }> {
		const presetId = target.presetId.trim();
		const sessionId = target.sessionId.trim();
		if (!presetId || !sessionId)
			throw Object.assign(new Error("会话标识不能为空，侧聊副本未清理"), { code: "invalid" });
		const matches = (scope: { projectId: string; presetId: string; sessionId: string }): boolean =>
			scope.projectId === target.projectId &&
			scope.presetId === presetId &&
			scope.sessionId === sessionId;
		if (this.#active && matches(this.#active.scope)) await this.cancelActive();
		// Serialize the read-modify-write with submits (this and other workers)
		// so deleting an inactive session cannot resurrect records written
		// between the read and the write.
		await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
		const matching = await withFileLock(this.file, async () => {
			const pending = this.#pendingWrites;
			this.#records = undefined;
			this.#loadError = undefined;
			const onDisk = await this.#loadRecords();
			if (this.#loadError)
				throw new Error(`侧聊记录不可读，无法确认已清理这个会话的副本：${this.#loadError}`);
			const matched = onDisk.filter(record => matches(record.scope));
			let kept = onDisk;
			if (matched.length) {
				kept = onDisk.filter(record => !matches(record.scope));
				await atomicJson(this.file, { schemaVersion: SIDE_CHAT_SCHEMA_VERSION, records: kept });
			}
			// Stale cache rows are never written back. Unsaved rows for other
			// sessions stay in memory so a later successful append can retry them.
			this.#pendingWrites = pending.filter(record => !matches(record.scope));
			this.#records = addUniqueRecords(kept, this.#pendingWrites);
			return matched;
		});
		const channels = new Set(matching.map(record => record.channelId));
		const prefix = `${presetId}:${sessionId}:`;
		for (const key of this.#channels.keys()) {
			if (!key.startsWith(prefix)) continue;
			const channelId = key.split(":").slice(3).join(":");
			if (channelId) channels.add(channelId);
		}
		// The UI's default channel may never have produced a record but can still
		// hold a saved soul choice and an empty chat-work directory.
		channels.add("main");
		const scope: RuntimeScope = {
			kind: "runtime",
			projectId: target.projectId,
			presetId,
			sessionId,
			generation: 0,
		};
		const soulGroups = new Set<string>();
		const workGroups = new Set<string>();
		const contextGroups = new Set<string>();
		for (const channelId of channels) {
			const group = chatGroupKey(scope, channelId);
			soulGroups.add(group);
			workGroups.add(group);
			contextGroups.add(group);
		}
		// Custom channel labels accepted by setSoul/enqueue have no record to
		// enumerate from; their sidecar metadata identifies the owning session.
		const soulsDirectory = path.join(this.#dir, "chat-souls");
		for (const name of await fs.readdir(soulsDirectory).catch(() => [] as string[])) {
			if (!name.endsWith(".meta.json")) continue;
			const meta = await readJson(path.join(soulsDirectory, name)).catch(() => undefined);
			if (!isGroupMeta(meta) || !matches(meta)) continue;
			soulGroups.add(name.slice(0, -".meta.json".length));
		}
		const workDirectory = path.join(this.#dir, "chat-work");
		for (const entry of await fs
			.readdir(workDirectory, { withFileTypes: true })
			.catch(() => [] as import("node:fs").Dirent[])) {
			if (!entry.isDirectory()) continue;
			const meta = await readJson(path.join(workDirectory, entry.name, "meta.json")).catch(() => undefined);
			if (!isGroupMeta(meta) || !matches(meta)) continue;
			workGroups.add(entry.name);
		}
		const contextDirectory = path.join(this.#dir, "chat-context");
		for (const name of await fs.readdir(contextDirectory).catch(() => [] as string[])) {
			if (!name.endsWith(".meta.json")) continue;
			const meta = await readJson(path.join(contextDirectory, name)).catch(() => undefined);
			if (!isGroupMeta(meta) || !matches(meta)) continue;
			contextGroups.add(name.slice(0, -".meta.json".length));
		}
		for (const group of soulGroups) {
			await fs.rm(path.join(soulsDirectory, `${group}.json`), { force: true });
			await fs.rm(path.join(soulsDirectory, `${group}.meta.json`), { force: true });
		}
		for (const group of workGroups)
			await fs.rm(path.join(workDirectory, group), { recursive: true, force: true });
		for (const group of contextGroups) {
			await fs.rm(path.join(contextDirectory, `${group}.json`), { force: true });
			await fs.rm(path.join(contextDirectory, `${group}.meta.json`), { force: true });
		}
		for (const key of [...this.#channels.keys()]) if (key.startsWith(prefix)) this.#channels.delete(key);
		return {
			records: matching.length,
			groups: new Set([...soulGroups, ...workGroups, ...contextGroups]).size,
		};
	}

	async stop(scope: RuntimeScope, channelId: string): Promise<void> {
		const channelKey = `${scope.presetId}:${scope.sessionId}:${scope.generation}:${channelId}`;
		if (this.#active?.channelKey === channelKey) await this.cancelActive();
	}

	async cancelActive(): Promise<void> {
		const active = this.#active;
		active?.controller.abort();
		await active?.settled;
	}
}
