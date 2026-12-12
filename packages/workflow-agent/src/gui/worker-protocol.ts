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

export interface InvalidInteractionRecovery {
	requestId: string;
	/** Present for a malformed interaction event; absent for a snapshot. */
	event?: { serverEpoch: string; seq: number; target: GuiTarget };
}

/**
 * Extracts request ids from a reply that failed protocol validation so the
 * parent can cancel the worker-side prompt and show a visible error. Without
 * this, a validator/producer mismatch would drop the event and leave the model
 * waiting on an approval forever.
 */
export function recoverInvalidInteractions(value: unknown): InvalidInteractionRecovery[] {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
	const record = value as Record<string, unknown>;
	if (record.type === "event") {
		const event = record.event;
		if (typeof event !== "object" || event === null || Array.isArray(event)) return [];
		const typed = event as Record<string, unknown>;
		if (typed.type !== "interaction") return [];
		const requestId = interactionRequestId(typed.payload);
		if (!requestId) return [];
		const envelope = interactionEnvelope(typed);
		return [{ requestId, ...(envelope ? { event: envelope } : {}) }];
	}
	if (record.type === "snapshot") {
		const snapshot = record.snapshot;
		if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return [];
		const pending = (snapshot as Record<string, unknown>).pending;
		if (!Array.isArray(pending)) return [];
		const ids = new Set<string>();
		for (const item of pending) {
			const requestId = interactionRequestId(item);
			if (!requestId) continue;
			try {
				parsePendingInteraction(item);
			} catch {
				// Only the entries that actually failed validation are cancelled;
				// a valid sibling prompt must keep waiting for its answer.
				ids.add(requestId);
			}
		}
		return [...ids].map(requestId => ({ requestId }));
	}
	return [];
}

function interactionRequestId(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const requestId = (value as Record<string, unknown>).requestId;
	return typeof requestId === "string" && requestId.length > 0 ? requestId : undefined;
}

function interactionEnvelope(event: Record<string, unknown>): InvalidInteractionRecovery["event"] {
	const target = event.target;
	if (
		typeof event.serverEpoch !== "string" ||
		typeof event.seq !== "number" ||
		!Number.isSafeInteger(event.seq) ||
		event.seq < 0 ||
		typeof target !== "object" ||
		target === null
	)
		return;
	const kind = (target as Record<string, unknown>).kind;
	const typedTarget = target as Record<string, unknown>;
	if (
		typeof typedTarget.projectId !== "string" ||
		(kind === "runtime" &&
			(typeof typedTarget.presetId !== "string" ||
				typeof typedTarget.sessionId !== "string" ||
				typeof typedTarget.generation !== "number"))
	)
		return;
	if (kind !== "workspace" && kind !== "runtime") return;
	return { serverEpoch: event.serverEpoch, seq: event.seq, target: typedTarget as unknown as GuiTarget };
}

/** Version of the GUI protocol mirrored here so worker/server cannot drift silently. */
export const WORKER_GUI_PROTOCOL_VERSION = GUI_PROTOCOL_VERSION;
