import type {
	RuntimeActivity,
	RuntimeCompactionSnapshot,
	RuntimeRetrySnapshot,
	RuntimeStatus,
} from "@z9t/workflow-ui-protocol";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

type ToolActivity = Extract<RuntimeActivity, { kind: "tool" }>;

/**
 * A session that is compacting or auto-retrying is not idle: send/switch must
 * be queued or refused with the same status the runtime actually enforces.
 */
export function runtimeStatus(input: {
	chatWorkRunning?: boolean;
	streaming?: boolean;
	compacting?: boolean;
	retrying?: boolean;
}): RuntimeStatus {
	return input.chatWorkRunning || input.streaming || input.compacting || input.retrying ? "running" : "idle";
}

/** Distinguishes a user-cancelled and a no-op manual compaction from a failure. */
export function classifyCompactionFailure(error: unknown): {
	ok: false;
	aborted?: true;
	skipped?: true;
	message: string;
} {
	const message = error instanceof Error ? error.message : String(error);
	if (error instanceof CompactionCancelledError) return { ok: false, aborted: true, message };
	if ((error as { name?: unknown } | null)?.name === "ManualCompactionNoOpError")
		return { ok: false, skipped: true, message };
	return { ok: false, message };
}

/**
 * Tracks observed SDK events for the current GUI runtime only.
 *
 * Compaction and auto-retry are first-class states: the browser must not show
 * "idle" (and re-enable send/switch) while either one is running. Manual
 * compaction emits no SDK event, so the worker marks its start/end explicitly.
 */
export class RuntimeActivityTracker {
	#generation?: number;
	#current?: RuntimeActivity;
	readonly #tools = new Map<string, ToolActivity>();
	#compaction?: RuntimeCompactionSnapshot;

	get(generation: number): RuntimeActivity | undefined {
		return this.#generation === generation ? this.#current : undefined;
	}

	/** Compaction state for the snapshot; `active` includes the SDK's live flag. */
	compactionState(generation: number, active: boolean, now = Date.now()): RuntimeCompactionSnapshot | undefined {
		if (this.#generation === undefined) this.#generation = generation;
		if (this.#generation !== generation) return undefined;
		// The SDK can report `isCompacting` for a tick after `auto_compaction_end`.
		// Keep that pass's result instead of recreating a running state without it.
		if (active && !this.#compaction?.running && !this.#compaction?.result)
			this.#compaction = { running: true, since: now };
		else if (!active && this.#compaction?.running && !this.#manualRunning())
			this.#compaction = { ...this.#compaction, running: false };
		return this.#compaction;
	}

	retryState(generation: number): RuntimeRetrySnapshot | undefined {
		if (this.#generation !== generation) return undefined;
		const activity = this.#current;
		if (activity?.kind !== "retry") return undefined;
		return {
			since: activity.since,
			attempt: activity.attempt ?? 1,
			maxAttempts: activity.maxAttempts ?? 1,
			...(activity.retryAt === undefined ? {} : { retryAt: activity.retryAt }),
			...(activity.errorMessage ? { errorMessage: activity.errorMessage } : {}),
		};
	}

	markManualCompactionStart(now: number, generation?: number): void {
		if (generation !== undefined) this.#generation = generation;
		this.#compaction = { running: true, since: now, reason: "manual" };
		this.#current = { kind: "compacting", since: now, reason: "manual" };
	}

	markManualCompactionEnd(
		result: { ok: boolean; aborted?: boolean; skipped?: boolean; message?: string },
		now: number,
		generation?: number,
	): void {
		if (generation !== undefined) this.#generation = generation;
		const since = this.#compaction?.since ?? now;
		this.#compaction = {
			running: false,
			since,
			reason: "manual",
			result: {
				at: now,
				ok: result.ok,
				...(result.aborted ? { aborted: true } : {}),
				...(result.skipped ? { skipped: true } : {}),
				...(result.message ? { message: result.message } : {}),
			},
		};
		if (this.#current?.kind === "compacting") this.#current = { kind: "preparing", since: now };
	}

	#manualRunning(): boolean {
		return this.#compaction?.running === true && this.#compaction.reason === "manual";
	}

	observe(event: AgentSessionEvent, generation: number, now: number): boolean {
		if (this.#generation !== generation) {
			this.#generation = generation;
			this.#current = undefined;
			this.#tools.clear();
			this.#compaction = undefined;
		}
		const previous = this.#current;
		switch (event.type) {
			case "agent_start":
				this.#tools.clear();
				this.#current = { kind: "preparing", since: now };
				break;
			case "turn_start":
				if (!this.#tools.size && previous?.kind !== "model") {
					this.#current = {
						kind: "model",
						since: now,
						...(previous?.kind === "preparing" && previous.lastTool ? { lastTool: previous.lastTool } : {}),
					};
				}
				break;
			case "agent_end":
				this.#tools.clear();
				if (event.isTerminal !== false || previous?.kind !== "retry") this.#current = undefined;
				break;
			case "auto_compaction_start":
				this.#current = {
					kind: "compacting",
					since: now,
					reason: event.reason,
					action: event.action,
				};
				this.#compaction = {
					running: true,
					since: now,
					reason: event.reason,
					action: event.action,
				};
				break;
			case "auto_compaction_end": {
				const since = this.#compaction?.running ? this.#compaction.since : now;
				const ok =
					event.result !== undefined && !event.aborted && !event.errorMessage && event.skipped !== true;
				this.#compaction = {
					running: false,
					since,
					reason: this.#compaction?.reason,
					action: event.action,
					result: {
						at: now,
						ok,
						...(event.aborted ? { aborted: true } : {}),
						...(event.skipped ? { skipped: true } : {}),
						...(event.willRetry ? { willRetry: true } : {}),
						...(event.errorMessage ? { message: event.errorMessage } : {}),
					},
				};
				if (previous?.kind === "compacting") this.#current = { kind: "preparing", since: now };
				break;
			}
			case "auto_retry_start":
				this.#current = {
					kind: "retry",
					since: now,
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					retryAt: now + Math.max(0, event.delayMs),
					...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
				};
				break;
			case "auto_retry_end":
				if (previous?.kind === "retry")
					this.#current = event.success ? { kind: "preparing", since: now } : undefined;
				break;
			case "tool_execution_start":
				this.#tools.set(event.toolCallId, {
					kind: "tool",
					since: now,
					toolName: event.toolName,
					toolCallId: event.toolCallId,
				});
				this.#current = this.#tools.values().next().value;
				break;
			case "tool_execution_end":
				if (!this.#tools.delete(event.toolCallId)) break;
				this.#current = this.#tools.values().next().value ?? {
					kind: "preparing",
					since: now,
					lastTool: { name: event.toolName, failed: event.isError === true },
				};
				break;
			case "message_update": {
				if (!previous || this.#tools.size) break;
				const delta = event.assistantMessageEvent;
				if (delta.type === "thinking_delta" && delta.delta && previous.kind !== "thinking")
					this.#current = { kind: "thinking", since: now };
				if (delta.type === "text_delta" && delta.delta && previous.kind !== "reply")
					this.#current = { kind: "reply", since: now };
				break;
			}
			case "message_end":
				if (event.message.role === "assistant" && (previous?.kind === "reply" || previous?.kind === "thinking"))
					this.#current = { kind: "preparing", since: now };
				break;
		}
		return this.#current !== previous;
	}
}
