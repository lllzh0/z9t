import {
	GUI_PROTOCOL_VERSION,
	parseGuiAnswerFrame,
	parseGuiCommand,
	parsePendingInteraction,
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiInteractionAnswer,
	type GuiSnapshot,
	type GuiTarget,
	type PendingInteraction,
	type RuntimeScope,
} from "@z9t/workflow-ui-protocol";

export const GUI_WORKER_PROTOCOL_VERSION = 1 as const;
export const GUI_WORKER_TOKEN_ENV = "MY_AGENT_GUI_TOKEN";

export interface WorkerScopeInfo {
	workspace: { kind: "workspace"; projectId: string };
	runtime: { kind: "runtime"; projectId: string; presetId: string; sessionId: string; generation: number };
}

/** Parent (server/supervisor) → worker. */
export type WorkerMessage =
	| { v: 1; token: string; type: "command"; id: number; command: GuiCommand }
	| { v: 1; token: string; type: "snapshot"; id: number }
	| { v: 1; token: string; type: "models.refresh"; id: number; provider?: string }
	| { v: 1; token: string; type: "models.logout"; id: number; provider: string }
	| {
			v: 1;
			token: string;
			type: "interaction.answer";
			requestId: string;
			scope: RuntimeScope;
			answer: GuiInteractionAnswer;
	  }
	| { v: 1; token: string; type: "interaction.cancel"; requestId: string }
	| { v: 1; token: string; type: "shutdown" };

/** Worker → parent. */
export type WorkerReply =
	| { v: 1; token: string; type: "ready"; scope: WorkerScopeInfo }
	| { v: 1; token: string; type: "result"; id: number; result: CommandResult }
	| { v: 1; token: string; type: "snapshot"; id: number; snapshot: GuiSnapshot }
	| { v: 1; token: string; type: "event"; event: GuiEvent }
	| { v: 1; token: string; type: "interaction"; requestId: string }
	| { v: 1; token: string; type: "fatal"; message: string };

/** A reply before the worker channel stamps the shared envelope fields. */
type OmitEnvelope<T> = T extends WorkerReply ? Omit<T, "v" | "token"> : never;
export type WorkerReplyPayload = OmitEnvelope<WorkerReply>;

export class WorkerProtocolError extends Error {
	readonly code: "not_object" | "bad_version" | "bad_token" | "bad_message";

	constructor(code: WorkerProtocolError["code"], message: string) {
		super(message);
		this.name = "WorkerProtocolError";
		this.code = code;
	}
}

function fail(code: WorkerProtocolError["code"], message: string): never {
	throw new WorkerProtocolError(code, message);
}

function base(value: unknown, token: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) fail("not_object", "worker 消息必须是对象");
	const record = value as Record<string, unknown>;
	if (record.v !== GUI_WORKER_PROTOCOL_VERSION) fail("bad_version", "worker 消息版本不匹配");
	if (record.token !== token) fail("bad_token", "worker 消息令牌不匹配");
	if (typeof record.type !== "string") fail("bad_message", "worker 消息缺少类型");
	return record;
}

function positiveId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) fail("bad_message", "消息 id 非法");
	return value;
}

/** Parent-side validation of a worker message. */
export function parseWorkerReply(value: unknown, token: string): WorkerReply {
	const record = base(value, token);
	switch (record.type) {
		case "ready":
			if (typeof record.scope !== "object" || record.scope === null) fail("bad_message", "ready 缺少作用域");
			return { v: 1, token, type: "ready", scope: record.scope as WorkerScopeInfo };
		case "result":
			positiveId(record.id);
			if (typeof record.result !== "object" || record.result === null) fail("bad_message", "result 缺少结果");
			return { v: 1, token, type: "result", id: record.id as number, result: record.result as CommandResult };
		case "snapshot": {
			positiveId(record.id);
			if (typeof record.snapshot !== "object" || record.snapshot === null) fail("bad_message", "snapshot 缺少快照");
			const snapshot = record.snapshot as Record<string, unknown>;
			// Older workers may omit pending; when supplied, every entry must be renderable.
			if (snapshot.pending !== undefined) {
				if (!Array.isArray(snapshot.pending)) fail("bad_message", "snapshot.pending 必须是数组");
				for (const interaction of snapshot.pending) parseInteraction(interaction);
			}
			return { v: 1, token, type: "snapshot", id: record.id as number, snapshot: record.snapshot as GuiSnapshot };
		}
		case "event": {
			if (typeof record.event !== "object" || record.event === null) fail("bad_message", "event 缺少事件");
			const event = record.event as Record<string, unknown>;
			if (event.type === "interaction")
				return {
					v: 1,
					token,
					type: "event",
					event: { ...event, payload: parseInteraction(event.payload) } as unknown as GuiEvent,
				};
			return { v: 1, token, type: "event", event: record.event as GuiEvent };
		}
		case "interaction":
			if (typeof record.requestId !== "string" || !record.requestId) fail("bad_message", "interaction 缺少请求 ID");
			return { v: 1, token, type: "interaction", requestId: record.requestId };
		case "fatal":
			if (typeof record.message !== "string") fail("bad_message", "fatal 缺少消息");
			return { v: 1, token, type: "fatal", message: record.message };
		default:
			fail("bad_message", `未知的 worker 消息类型：${record.type}`);
	}
}

/** Worker-side validation of a parent message; commands go through the GUI protocol parser. */
export function parseWorkerMessage(value: unknown, token: string): WorkerMessage {
	const record = base(value, token);
	switch (record.type) {
		case "command":
			return { v: 1, token, type: "command", id: positiveId(record.id), command: parseCommand(record.command) };
		case "snapshot":
			return { v: 1, token, type: "snapshot", id: positiveId(record.id) };
		case "models.refresh": {
			const provider = record.provider === undefined ? undefined : record.provider;
			if (provider !== undefined && (typeof provider !== "string" || !provider.trim()))
				fail("bad_message", "models.refresh 的 provider 非法");
			return { v: 1, token, type: "models.refresh", id: positiveId(record.id), ...(provider ? { provider } : {}) };
		}
		case "models.logout":
			if (typeof record.provider !== "string" || !record.provider.trim())
				fail("bad_message", "models.logout 缺少 provider");
			return { v: 1, token, type: "models.logout", id: positiveId(record.id), provider: record.provider };
		case "interaction.answer": {
			if (typeof record.requestId !== "string" || !record.requestId) fail("bad_message", "缺少交互请求 ID");
			try {
				const parsed = parseGuiAnswerFrame({
					type: "answer",
					requestId: record.requestId,
					scope: record.scope,
					answer: record.answer,
				});
				return {
					v: 1,
					token,
					type: "interaction.answer",
					requestId: parsed.requestId,
					scope: parsed.scope,
					answer: parsed.answer,
				};
			} catch (error) {
				fail("bad_message", error instanceof Error ? error.message : "交互答复校验失败");
			}
		}
		case "interaction.cancel": {
			if (typeof record.requestId !== "string" || !record.requestId) fail("bad_message", "缺少交互请求 ID");
			return { v: 1, token, type: "interaction.cancel", requestId: record.requestId };
		}
		case "shutdown":
			return { v: 1, token, type: "shutdown" };
		default:
			fail("bad_message", `未知的父进程消息类型：${record.type}`);
	}
}

function parseCommand(value: unknown): GuiCommand {
	try {
		return parseGuiCommand(value);
	} catch (error) {
		fail("bad_message", error instanceof Error ? error.message : "命令校验失败");
	}
}

function parseInteraction(value: unknown): PendingInteraction {
	try {
		return parsePendingInteraction(value);
	} catch (error) {
		fail("bad_message", error instanceof Error ? error.message : "交互请求校验失败");
	}
}

export interface RejectedReplyRecovery {
	cancelRequestIds: string[];
	notices: { serverEpoch: string; seq: number; target?: GuiTarget }[];
	/** Set when a snapshot/result request was rejected before it reached the caller. */
	rejectRequestId?: number;
	error: string;
}

/** Notice routing fallback when the worker has not reported its scope yet. */
const UNKNOWN_NOTICE_TARGET: GuiTarget = { kind: "workspace", projectId: "" };

/**
 * Works out how to recover a reply that failed protocol validation. Interaction
 * payloads yield request ids to cancel and an envelope for a visible notice;
 * a rejected snapshot also yields the pending request id so its promise can be
 * rejected immediately instead of waiting for the request timeout.
 */
export function recoverRejectedWorkerReply(
	value: unknown,
	scope: WorkerScopeInfo | undefined,
	error: string,
): RejectedReplyRecovery {
	const recovery: RejectedReplyRecovery = { cancelRequestIds: [], notices: [], error };
	if (typeof value !== "object" || value === null || Array.isArray(value)) return recovery;
	const record = value as Record<string, unknown>;
	const fallbackTarget = scope?.runtime ?? scope?.workspace;
	if (record.type === "event") {
		const event = record.event;
		if (typeof event !== "object" || event === null || Array.isArray(event)) return recovery;
		const typed = event as Record<string, unknown>;
		if (typed.type !== "interaction") return recovery;
		const requestId = interactionRequestId(typed.payload);
		if (requestId) addCancel(recovery, requestId);
		const envelope = interactionEnvelope(typed);
		recovery.notices.push({
			serverEpoch: envelope?.serverEpoch ?? "",
			seq: envelope?.seq ?? 0,
			target: envelope?.target ?? fallbackTarget ?? UNKNOWN_NOTICE_TARGET,
		});
		return recovery;
	}
	if (record.type === "snapshot") {
		const id = requestIdNumber(record.id);
		if (id !== undefined) recovery.rejectRequestId = id;
		const snapshot = record.snapshot;
		if (typeof snapshot === "object" && snapshot !== null && !Array.isArray(snapshot)) {
			const typed = snapshot as Record<string, unknown>;
			const pending = typed.pending;
			if (Array.isArray(pending)) {
				for (const item of pending) {
					const requestId = interactionRequestId(item);
					if (!requestId) continue;
					try {
						parsePendingInteraction(item);
					} catch {
						// Only the entries that actually failed validation are cancelled;
						// a valid sibling prompt must keep waiting for its answer.
						addCancel(recovery, requestId);
					}
				}
			}
			recovery.notices.push({
				serverEpoch: typeof typed.serverEpoch === "string" ? typed.serverEpoch : "",
				seq: 0,
				target: snapshotTarget(typed) ?? fallbackTarget ?? UNKNOWN_NOTICE_TARGET,
			});
		} else {
			recovery.notices.push({ serverEpoch: "", seq: 0, target: fallbackTarget ?? UNKNOWN_NOTICE_TARGET });
		}
		return recovery;
	}
	if (record.type === "result") {
		const id = requestIdNumber(record.id);
		if (id !== undefined) recovery.rejectRequestId = id;
	}
	return recovery;
}

function addCancel(recovery: RejectedReplyRecovery, requestId: string): void {
	if (!recovery.cancelRequestIds.includes(requestId)) recovery.cancelRequestIds.push(requestId);
}

function requestIdNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	// A numeric string still identifies the in-flight request; do not strand it.
	if (typeof value === "string" && /^\d+$/.test(value)) {
		const id = Number(value);
		return Number.isSafeInteger(id) && id > 0 ? id : undefined;
	}
	return undefined;
}

function interactionRequestId(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const requestId = (value as Record<string, unknown>).requestId;
	return typeof requestId === "string" && requestId.length > 0 ? requestId : undefined;
}

function validTarget(value: unknown): GuiTarget | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const target = value as Record<string, unknown>;
	if (target.kind !== "workspace" && target.kind !== "runtime") return;
	if (typeof target.projectId !== "string") return;
	if (
		target.kind === "runtime" &&
		(typeof target.presetId !== "string" ||
			typeof target.sessionId !== "string" ||
			typeof target.generation !== "number")
	)
		return;
	return target as unknown as GuiTarget;
}

function interactionEnvelope(event: Record<string, unknown>): RejectedReplyRecovery["notices"][number] | undefined {
	const target = validTarget(event.target);
	if (
		typeof event.serverEpoch !== "string" ||
		typeof event.seq !== "number" ||
		!Number.isSafeInteger(event.seq) ||
		event.seq < 0 ||
		!target
	)
		return;
	return { serverEpoch: event.serverEpoch, seq: event.seq, target };
}

function snapshotTarget(snapshot: Record<string, unknown>): GuiTarget | undefined {
	const runtime = snapshot.runtime;
	if (typeof runtime === "object" && runtime !== null && !Array.isArray(runtime)) {
		const target = validTarget((runtime as Record<string, unknown>).scope);
		if (target) return target;
	}
	const workspace = snapshot.workspace;
	if (typeof workspace === "object" && workspace !== null && !Array.isArray(workspace)) {
		const projectId = (workspace as Record<string, unknown>).projectId;
		if (typeof projectId === "string") return { kind: "workspace", projectId };
	}
	return;
}

/** Version of the GUI protocol mirrored here so worker/server cannot drift silently. */
export const WORKER_GUI_PROTOCOL_VERSION = GUI_PROTOCOL_VERSION;
