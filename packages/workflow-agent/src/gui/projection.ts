import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { isUserInterruptAbort, operatorTitleText } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	MAX_CHAT_MESSAGE_CHARS,
	type JobSummary,
	type RecoveryOperation,
	type RecoveryUnknownOperation,
	type RetryPlanWire,
	type SessionSummary,
	type TranscriptEntry,
	type TranscriptImageWire,
	type TranscriptRecovery,
} from "@z9t/workflow-ui-protocol";
import type { Job } from "../processes/supervisor";
import { CODE_RUN_TOOL, codeRunSteps } from "../code-mode/control";
import type { CodeCall } from "../code-mode/runner";
import { CHAT_WORK_MESSAGE_TYPE } from "./chat-work";
import { redact } from "../storage";
import { sessionDisplayTitle } from "../runtime/session-organization";
import { isStoredImageBlock } from "./image-blocks";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { classifyModelFailure } from "./failure-recovery";

/** Keep one transcript entry readable without shipping unbounded tool output to the browser. */
export const MAX_ENTRY_CHARS = 8_000;
/** Truncation marker appended after the displayed slice; never part of the message. */
export const TRUNCATION_MARKER = "\n…（已截断）";

/** Backs a slice end up when it would split a UTF-16 surrogate pair. */
export function safeSliceEnd(text: string, end: number): number {
	const limit = Math.max(0, Math.min(end, text.length));
	if (limit === 0 || limit === text.length) return limit;
	const code = text.charCodeAt(limit - 1);
	return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** Backs a slice start up when it would begin on a low surrogate. */
export function safeSliceStart(text: string, start: number): number {
	const limit = Math.max(0, Math.min(start, text.length));
	if (limit === 0 || limit === text.length) return limit;
	const code = text.charCodeAt(limit);
	return code >= 0xdc00 && code <= 0xdfff ? limit - 1 : limit;
}

interface ReadableContentBlock {
	type?: unknown;
	text?: unknown;
	name?: unknown;
	id?: unknown;
	arguments?: { path?: unknown; file_path?: unknown; command?: unknown; url?: unknown };
}

interface ReadableMessage {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
	synthetic?: unknown;
	steering?: unknown;
	stopReason?: unknown;
	errorMessage?: unknown;
	toolName?: unknown;
	details?: unknown;
	toolCallId?: unknown;
	isError?: unknown;
	customType?: unknown;
}

function readable(message: AgentMessage): ReadableMessage {
	return message as unknown as ReadableMessage;
}

function at(message: ReadableMessage): number {
	return typeof message.timestamp === "number" ? message.timestamp : 0;
}

/** Local image blocks only; provider URLs are never used as browser sources. */
function imageRefsOfContent(content: unknown): TranscriptImageWire[] | undefined {
	if (!Array.isArray(content)) return;
	const images: TranscriptImageWire[] = [];
	for (const block of content) {
		if (!isStoredImageBlock(block)) continue;
		images.push({
			imageIndex: images.length,
			mimeType: block.mimeType,
			available: block.data.length > 0,
			...(block.data.length === 0 ? { missingReason: "图片数据为空，可能已从会话记录中移除。" } : {}),
		});
	}
	return images.length ? images : undefined;
}

function textOfContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content as ReadableContentBlock[]) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block?.type === "image") parts.push("[图片]");
	}
	return parts.join("\n");
}

function clip(text: string): { text: string; truncated: boolean; totalLength: number; cut: number } {
	if (text.length <= MAX_ENTRY_CHARS) return { text, truncated: false, totalLength: text.length, cut: text.length };
	const cut = safeSliceEnd(text, MAX_ENTRY_CHARS);
	return {
		text: `${text.slice(0, cut)}${TRUNCATION_MARKER}`,
		truncated: true,
		totalLength: text.length,
		cut,
	};
}

function displayLine(text: string, maxChars = 160): string {
	const line =
		String(redact(sanitizeText(text)))
			.split("\n")
			.find(part => part.trim())
			?.trim() ?? "";
	return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

function safeId(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim() || value.length > 200) return undefined;
	const sanitized = String(redact(sanitizeText(value)));
	return sanitized === value && !/[\u0000-\u001f\u007f]/.test(sanitized) ? sanitized : undefined;
}

function projectFileChange(value: unknown): FileChange | undefined {
	if (!value || typeof value !== "object") return undefined;
	const change = value as Partial<FileChange>;
	if ((change.kind !== "added" && change.kind !== "modified") || typeof change.path !== "string") return undefined;
	const path = String(redact(sanitizeText(change.path)));
	if (!path.trim()) return undefined;
	const relativePath = typeof change.relativePath === "string" ? change.relativePath : undefined;
	const safeRelative =
		relativePath && relativePath === redact(sanitizeText(relativePath)) && path === change.path
			? relativePath
			: undefined;
	const diff = typeof change.diff === "string" ? clip(String(redact(sanitizeText(change.diff)))).text : undefined;
	const turnDiff =
		typeof change.turnDiff === "string" ? clip(String(redact(sanitizeText(change.turnDiff)))).text : undefined;
	const turn = safeId(change.turn);
	const changeId = safeId(change.changeId);
	const turnOperations =
		typeof change.turnOperations === "number" &&
		Number.isSafeInteger(change.turnOperations) &&
		change.turnOperations > 0
			? change.turnOperations
			: undefined;
	return {
		kind: change.kind,
		path,
		...(safeRelative ? { relativePath: safeRelative } : {}),
		...(diff ? { diff } : {}),
		...(turn ? { turn } : {}),
		...(changeId ? { changeId } : {}),
		...(turnDiff ? { turnDiff } : {}),
		...(change.turnDiffTruncated === true ? { turnDiffTruncated: true } : {}),
		...(turnOperations ? { turnOperations } : {}),
		...(change.turnKind === "added" || change.turnKind === "modified" ? { turnKind: change.turnKind } : {}),
	};
}

function commandFailure(log: string): string {
	const lines = log.split(/\r?\n/);
	return displayLine(
		lines.find(line => /\b(?:error|exception|not ok|cannot|could not|failed to)\b|失败|错误/i.test(line)) ?? log,
	);
}

function entry(
	id: string,
	role: TranscriptEntry["role"],
	text: string,
	atMs: number,
	extra: Partial<Omit<TranscriptEntry, "id" | "role" | "text" | "at">> = {},
): TranscriptEntry {
	// The live transcript and full-history reads must agree on text length and
	// offsets, so both surfaces apply the same redaction before slicing.
	const safe = String(redact(text));
	const clipped = clip(safe);
	return {
		id,
		role,
		text: clipped.text,
		at: atMs,
		...(clipped.truncated
			? {
					truncated: true,
					totalLength: clipped.totalLength,
					shownOffset: 0,
					shownLength: clipped.cut,
				}
			: {}),
		...extra,
	};
}

/** Keep recovery lists bounded; unknown calls take priority over completed ones. */
const MAX_RECOVERY_OPERATIONS = 25;

interface TurnOperations {
	completed: RecoveryOperation[];
	unknown: RecoveryUnknownOperation[];
	truncated: boolean;
}

/** Display-safe object of a tool call, used to name the target before a replay. */
function operationTarget(block: ReadableContentBlock): string | undefined {
	const args = block.arguments;
	if (!args) return undefined;
	for (const candidate of [args.path, args.file_path, args.command, args.url]) {
		if (typeof candidate !== "string" || !candidate.trim()) continue;
		// Commands and URLs can embed credentials; use the same redaction as
		// tool results plus common query/header forms before crossing to the browser.
		let safe = String(redact(sanitizeText(candidate)));
		safe = safe.replace(/([?&](?:token|access_token|password|secret)=)[^&\s]+/gi, "$1[REDACTED]");
		safe = safe.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]");
		return displayLine(safe.replace(/\r\n?|\n/g, " ↵ "), 240);
	}
	return undefined;
}

/**
 * A restored process-exit/fork result says the side effect was not observed.
 * An interrupted tool result is also not a completed operation, so both stay
 * in `unknown` where retry must ask for confirmation. Match only structured
 * markers, never prose that merely contains "interrupted" or "cancelled".
 */
function unknownToolOutcome(message: ReadableMessage, text: string): boolean {
	if (message.isError !== true) return false;
	if (/^Interrupted by user\.?$/i.test(text)) return true;
	if (/\boutcome is unknown\b/i.test(text)) return true;
	if (/\bmay still be running\b/i.test(text)) return true;
	const details = message.details as
		| { outcome?: unknown; pendingToolCall?: unknown; __interrupted?: unknown; execution?: unknown }
		| undefined;
	return (
		details?.outcome === "unknown" ||
		details?.pendingToolCall === true ||
		(details?.__interrupted === true && details.execution === "started")
	);
}

/**
 * Lists the tool work that happened after the last user prompt and before the
 * failed assistant reply. Calls without a recorded result stay in `unknown` so
 * the browser can warn that a retry may run them again.
 */
function turnOperations(
	messages: readonly AgentMessage[],
	endExclusive: number,
	selected?: ReadonlySet<string>,
): TurnOperations {
	let start = 0;
	for (let index = endExclusive - 1; index >= 0; index--) {
		if (readable(messages[index]!).role === "user") {
			start = index + 1;
			break;
		}
	}
	const calls = new Map<string, { name: string; target?: string }>();
	const results = new Map<string, RecoveryOperation>();
	for (let index = start; index < endExclusive; index++) {
		const message = readable(messages[index]!);
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content as ReadableContentBlock[]) {
				if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
				const callId = typeof block.id === "string" ? block.id : undefined;
				if (callId && (!selected || selected.has(callId))) {
					const target = operationTarget(block);
					calls.set(callId, { name: block.name, ...(target ? { target } : {}) });
				}
			}
			continue;
		}
		if (message.role !== "toolResult") continue;
		const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		if (!callId || (selected && !selected.has(callId))) continue;
		const text = textOfContent(message.content).trim();
		if (unknownToolOutcome(message, text)) continue;
		const call = calls.get(callId);
		results.set(callId, {
			callId,
			name: typeof message.toolName === "string" ? message.toolName : (call?.name ?? "tool"),
			status: message.isError === true ? "failed" : "succeeded",
			...(call?.target ? { target: call.target } : {}),
			...(text ? { summary: displayLine(text) } : {}),
		});
	}
	const completedAll: RecoveryOperation[] = [];
	const unknownAll: RecoveryUnknownOperation[] = [];
	for (const [callId, call] of calls) {
		const result = results.get(callId);
		if (result) completedAll.push(result);
		else
			unknownAll.push({
				callId,
				name: call.name,
				...(call.target ? { target: call.target } : {}),
			});
	}
	// Unknown calls are the risky ones: include them first, then spend the
	// remaining budget on completed operations. Both orderings stay stable.
	const limit = selected?.size ?? MAX_RECOVERY_OPERATIONS;
	const unknown = unknownAll.slice(0, limit);
	const completed = completedAll.slice(0, Math.max(0, limit - unknown.length));
	return {
		completed,
		unknown,
		truncated: completed.length < completedAll.length || unknown.length < unknownAll.length,
	};
}

/** Bind safe descriptions to exactly the calls in the runtime plan, even beyond the preview limit. */
export function describeRetryPlan(messages: readonly AgentMessage[], plan: RetryPlanWire): RetryPlanWire {
	if (plan.mode !== "replay" || !plan.calls.length) return plan;
	const ids = new Set(plan.calls.map(call => call.callId));
	const { completed, unknown } = turnOperations(messages, messages.length, ids);
	const details = new Map<string | undefined, RecoveryOperation | RecoveryUnknownOperation>();
	for (const item of [...completed, ...unknown]) details.set(item.callId, item);
	return {
		...plan,
		calls: plan.calls.map(call => {
			const item = details.get(call.callId);
			const lastResult = item && "status" in item
				? item.summary || (item.status === "failed" ? "失败（未记录摘要）" : "成功")
				: "上次结果未知，操作可能已生效";
			return { ...call, ...(item?.target ? { target: item.target } : {}), lastResult };
		}),
	};
}

/** The operator-authored prompt for the turn, without harness-only reminders or image placeholders. */
function promptTextOf(message: ReadableMessage): { text: string; hasImages: boolean } | undefined {
	let text = "";
	let hasImages = false;
	if (typeof message.content === "string") text = message.content;
	else if (Array.isArray(message.content)) {
		const parts: string[] = [];
		for (const block of message.content as ReadableContentBlock[]) {
			if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
			else if (block?.type === "image") hasImages = true;
		}
		text = parts.join("\n");
	}
	text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim();
	// An image-only prompt still has a recovery state: the image cannot be
	// restored, but the browser must not fall back to the "[图片]" transcript.
	if (!text && !hasImages) return undefined;
	return { text, hasImages };
}

/** Short stable hash so same-millisecond failures with different text do not share a key. */
function stableTextHash(value: string): string {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(36);
}

/** Recovery metadata for a failed or user-stopped assistant reply. */
function turnRecovery(
	messages: readonly AgentMessage[],
	endExclusive: number,
	classification: { kind: TranscriptRecovery["kind"]; delivery: TranscriptRecovery["delivery"] },
	errorText: string,
	messageAt: number,
): TranscriptRecovery {
	const operations = turnOperations(messages, endExclusive);
	let prompt: string | undefined;
	let promptHasImages = false;
	for (let index = endExclusive - 1; index >= 0; index--) {
		const raw = messages[index]!;
		const previous = readable(raw);
		if (previous.role === "custom") {
			const title = operatorTitleText(raw)?.trim();
			if (!title) continue;
			prompt = title;
			break;
		}
		if (previous.role !== "user" || previous.synthetic === true) continue;
		const candidate = promptTextOf(previous);
		if (!candidate) continue;
		prompt = candidate.text;
		promptHasImages = candidate.hasImages;
		break;
	}
	const promptTruncated = prompt !== undefined && prompt.length > MAX_CHAT_MESSAGE_CHARS;
	return {
		kind: classification.kind,
		delivery: classification.delivery,
		retryable: true,
		completed: operations.completed,
		unknown: operations.unknown,
		...(operations.truncated ? { truncated: true } : {}),
		...(prompt === undefined
			? {}
			: {
					prompt: promptTruncated ? prompt.slice(0, MAX_CHAT_MESSAGE_CHARS) : prompt,
					...(promptTruncated ? { promptTruncated: true } : {}),
					...(promptHasImages ? { promptHasImages: true } : {}),
				}),
		key: `${messageAt}:${classification.kind}:${stableTextHash(errorText)}:${stableTextHash(prompt ?? "")}`,
	};
}

/** Recovery metadata for a failed or user-stopped assistant reply. */
export function assistantRecovery(
	messages: readonly AgentMessage[],
	message: ReadableMessage,
	endExclusive: number,
): TranscriptRecovery | undefined {
	const stopReason = message.stopReason;
	if (stopReason !== "error" && stopReason !== "aborted") return undefined;
	const text = typeof message.errorMessage === "string" ? message.errorMessage : "";
	const hadContent = textOfContent(message.content).trim().length > 0;
	const classification = classifyModelFailure(text, {
		aborted: stopReason === "aborted",
		hadContent,
	});
	return turnRecovery(messages, endExclusive, classification, text, at(message));
}

/**
 * A stop during tool execution is persisted as an interrupted tool result, not
 * an aborted assistant message. Surface it as a stopped reply so the user still
 * gets edit/continue/abandon and sees the interrupted call as unknown.
 */
function interruptedToolRecovery(
	messages: readonly AgentMessage[],
	message: ReadableMessage,
	text: string,
	index: number,
): TranscriptRecovery | undefined {
	if (message.isError !== true) return undefined;
	if (!/^Interrupted by user\.?$/i.test(text)) return undefined;
	for (let cursor = index + 1; cursor < messages.length; cursor++) {
		const next = readable(messages[cursor]!).role;
		if (next === "assistant" || next === "user") return undefined;
	}
	return turnRecovery(
		messages,
		index,
		classifyModelFailure(text, { aborted: true }),
		text,
		at(message),
	);
}

/** Parallel interrupted calls share one stopped card; only the last result emits it. */
function hasLaterInterruptedResult(messages: readonly AgentMessage[], from: number): boolean {
	for (let cursor = from + 1; cursor < messages.length; cursor++) {
		const next = readable(messages[cursor]!);
		if (next.role === "user") return false;
		if (next.role !== "toolResult" || next.isError !== true) continue;
		if (/^Interrupted by user\.?$/i.test(textOfContent(next.content).trim())) return true;
	}
	return false;
}

/** Extra context for a displayed slice of a larger transcript. */
export interface TranscriptProjectionContext {
	/**
	 * Complete message list used only to compute recovery identity for the
	 * displayed slice (`messages[0]` is `recovery.messages[offset]`). The live
	 * surface trims to the last 100 messages for display; the failed turn must
	 * still see its original prompt and tool batch so refresh/restart keys match.
	 */
	recovery?: { messages: readonly AgentMessage[]; offset: number };
}

/**
 * Projects persisted agent messages into the browser-safe transcript contract.
 * Thinking blocks and provider payloads never cross. A call can show its
 * outcome when the result is present in the same projection.
 */
export function transcriptEntriesFromMessages(
	messages: readonly AgentMessage[],
	searchText = false,
	sources?: ReadonlyMap<number, string>,
	context?: TranscriptProjectionContext,
): TranscriptEntry[] {
	const recoveryMessages = context?.recovery?.messages ?? messages;
	const recoveryOffset = context?.recovery?.offset ?? 0;
	const outcomes = new Map<string, "succeeded" | "failed">();
	for (const raw of messages) {
		const message = readable(raw);
		if (message.role !== "toolResult") continue;
		if (typeof message.toolCallId !== "string") continue;
		outcomes.set(message.toolCallId, message.isError === true ? "failed" : "succeeded");
	}

	const entries: TranscriptEntry[] = [];
	for (const [index, raw] of messages.entries()) {
		const message = readable(raw);
		const messageAt = at(message);
		const base = `${index}`;
		const recoveryIndex = index + recoveryOffset;
		if (raw.role === "custom") {
			// A chat-window dispatch is a distinct execution boundary. Keeping its
			// id in the transcript lets file changes stay grouped per dispatch even
			// after a history reload.
			if (message.customType === CHAT_WORK_MESSAGE_TYPE) {
				if (searchText) continue;
				const details = message.details as { chatWork?: { id?: unknown } } | undefined;
				const workId = typeof details?.chatWork?.id === "string" ? details.chatWork.id : "";
				// UUIDv7 starts with a timestamp, so a leading prefix collides across
				// dispatch batches. The trailing random segment identifies one record.
				const short = workId ? workId.replaceAll("-", "").slice(-8) : base;
				entries.push(
					entry(`${base}:chat-work`, "notice", `来自聊天窗的后台派单 · #${short}`, messageAt, {
						execution: { kind: "chat-work", label: `聊天窗派单 #${short}` },
					}),
				);
				continue;
			}
			const text = operatorTitleText(raw);
			if (text) {
				const id = `${base}:skill`;
				entries.push(
					searchText
						? { id, role: "user", text: String(redact(text)), at: messageAt }
						: entry(id, "user", text, messageAt, { execution: { kind: "main", label: "主任务" } }),
				);
				continue;
			}
		}
		if (searchText && ((message.role !== "assistant" && message.role !== "user") || message.synthetic === true))
			continue;
		if (message.role === "user") {
			const text = textOfContent(message.content).trim();
			const images = imageRefsOfContent(message.content);
			if (!text && !images) continue;
			const steering = message.steering === true;
			entries.push(
				searchText
					? { id: `${base}:user`, role: "user", text: String(redact(text)), at: messageAt }
					: entry(
							`${base}:user`,
							message.synthetic === true ? "notice" : "user",
							text || "[图片]",
							messageAt,
							{
								...(images ? { images } : {}),
								// Steering belongs to the running task; only a fresh main prompt
								// opens a new change boundary.
								...(steering
									? { steering: true as const }
									: message.synthetic === true
										? {}
										: { execution: { kind: "main" as const, label: "主任务" } }),
							},
						),
			);
			continue;
		}
		if (message.role === "developer") {
			const text = textOfContent(message.content).trim();
			if (text) entries.push(entry(`${base}:developer`, "notice", text, messageAt));
			continue;
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? (message.content as ReadableContentBlock[]) : [];
			let blockIndex = 0;
			for (const block of blocks) {
				if (block?.type === "text" && typeof block.text === "string" && block.text.trim())
					entries.push(
						searchText
							? {
									id: `${base}:text:${blockIndex}`,
									role: "assistant",
									text: String(redact(block.text)),
									at: messageAt,
								}
							: entry(`${base}:text:${blockIndex}`, "assistant", block.text, messageAt),
					);
				else if (!searchText && block?.type === "toolCall" && typeof block.name === "string") {
					const id = block.id;
					const status = typeof id === "string" ? outcomes.get(id) : undefined;
					const path = block.arguments?.path;
					entries.push(
						entry(`${base}:call:${blockIndex}`, "tool", `调用 ${block.name}`, messageAt, {
							tool: {
								name: block.name,
								...(typeof id === "string" ? { callId: id } : {}),
								...(status ? { status } : {}),
								...(typeof path === "string" ? { path: displayLine(path, 500) } : {}),
							},
						}),
					);
				}
				blockIndex++;
			}
			if (!searchText && message.stopReason === "error") {
				const text =
					typeof message.errorMessage === "string" && message.errorMessage.trim()
						? message.errorMessage
						: "模型请求失败（未返回原因）";
				const recovery = assistantRecovery(recoveryMessages, message, recoveryIndex);
				entries.push(
					entry(`${base}:error`, "notice", text, messageAt, {
						error: true,
						...(recovery ? { recovery } : {}),
					}),
				);
			} else if (!searchText && raw.role === "assistant" && raw.stopReason === "aborted" && isUserInterruptAbort(raw)) {
				const recovery = assistantRecovery(recoveryMessages, message, recoveryIndex);
				entries.push(
					entry(`${base}:stopped`, "notice", "回答已停止", messageAt, {
						...(recovery ? { recovery } : {}),
					}),
				);
			}
			continue;
		}
		if (message.role === "toolResult") {
			const toolName = typeof message.toolName === "string" ? message.toolName : "tool";
			const text = textOfContent(message.content).trim();
			const details = message.details as
				| {
						calls?: CodeCall[];
						job?: Job;
						resolvedPath?: unknown;
						path?: unknown;
						diff?: unknown;
						fileChange?: unknown;
						deniedBeforeExecution?: unknown;
				  }
				| undefined;
			const calls = toolName === CODE_RUN_TOOL ? details?.calls : undefined;
			const script =
				Array.isArray(calls) &&
				calls.every(call => call && typeof call.tool === "string") &&
				text.startsWith("脚本 · ");
			const [heading, ...output] = script ? text.split("\n") : [];
			const write = toolName === "write" || toolName === "edit" || toolName === "write_report";
			const path = write ? (details?.resolvedPath ?? details?.path) : undefined;
			const fileChange = write && message.isError !== true ? projectFileChange(details?.fileChange) : undefined;
			const deniedBeforeExecution =
				write && message.isError === true && details?.deniedBeforeExecution === true && !details.fileChange;
			const diff =
				toolName === "edit" && typeof details?.diff === "string" ? String(redact(details.diff)).trim() : "";
			const body = script
				? [codeRunSteps({ calls }), ...output].filter(Boolean).join("\n")
				: diff
					? `${text}\n\n文件差异\n${diff}`
					: text;
			const job = toolName === "bash" ? details?.job : undefined;
			const command =
				job && typeof job.id === "string" && typeof job.command === "string"
					? {
							id: job.id,
							command: displayLine(job.command, 240),
							status: job.status,
							...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
						}
					: undefined;
			const summary = script
				? heading
				: command?.status === "failed" && typeof job?.log === "string"
					? commandFailure(job.log)
					: message.isError === true
						? displayLine(text)
						: "";
			entries.push(
				entry(`${base}:result`, "tool", body || (script ? "无额外输出" : `${toolName} 无输出`), messageAt, {
					tool: {
						name: toolName,
						...(typeof message.toolCallId === "string" ? { callId: message.toolCallId } : {}),
						status: message.isError === true ? "failed" : "succeeded",
						...(summary ? { summary } : {}),
						...(typeof path === "string" ? { path: displayLine(path, 500) } : {}),
						...(fileChange ? { fileChange } : {}),
						...(deniedBeforeExecution ? { deniedBeforeExecution: true as const } : {}),
						...(command ? { job: command } : {}),
					},
					...(message.isError === true ? { error: true } : {}),
				}),
			);
			if (!searchText && !hasLaterInterruptedResult(recoveryMessages, recoveryIndex)) {
				const stopped = interruptedToolRecovery(recoveryMessages, message, text, recoveryIndex);
				if (stopped)
					entries.push(
						entry(`${base}:stopped`, "notice", "回答已停止", messageAt, {
							recovery: stopped,
						}),
					);
			}
			continue;
		}
		// Custom agent messages carry product-specific bookkeeping; show the type only.
		const customType = typeof message.customType === "string" ? message.customType : String(message.role ?? "custom");
		entries.push(entry(`${base}:custom`, "custom", `[${customType}]`, messageAt));
	}
	if (sources) {
		for (const entry of entries) {
			// Notices and custom markers are synthesized rows without their own
			// persisted message, so a source id would point at another entry.
			if (entry.role === "notice" || entry.role === "custom") continue;
			const index = Number(entry.id.split(":", 1)[0]);
			const source = sources.get(index);
			if (source === undefined) continue;
			entry.sourceId = source;
			const message = messages[index];
			if (entry.role === "assistant" && message && isTerminalTextAssistantAnswer(message)) entry.forkable = true;
		}
	}
	return entries;
}

/** Read-only session list projection; the active session is marked for the browser. */
export function sessionSummaries(
	infos: readonly SessionInfo[],
	presetId: string,
	activeSessionId: string | undefined,
): SessionSummary[] {
	return infos.map(info => ({
		key: { presetId, sessionId: info.id },
		title: sessionDisplayTitle(info),
		updatedAt: info.modified.getTime(),
		active: info.id === activeSessionId,
		outcome: info.status,
	}));
}

export function jobSummaries(jobs: readonly Job[]): JobSummary[] {
	return jobs.map(job => {
		const startedAt = Date.parse(job.startedAt);
		const failureSummary = job.status === "failed" ? commandFailure(job.log) : "";
		return {
			id: job.id,
			command: job.command,
			...(job.interactive ? { interactive: true, inputState: job.inputState } : {}),
			status: job.status,
			startedAt: Number.isFinite(startedAt) ? startedAt : 0,
			...(typeof job.exitCode === "number" ? { exitCode: job.exitCode } : {}),
			...(failureSummary ? { failureSummary } : {}),
		};
	});
}
