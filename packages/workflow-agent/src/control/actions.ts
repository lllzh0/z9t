import { type AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { RunState } from "../runtime/state";
import { redact } from "../storage";

/** Where a submission came from; only a real user/模型 surface may set the user task. */
export type SubmissionSource = "user" | "gui" | "extension";

export interface ProductSubmission {
	text: string;
	source: SubmissionSource;
	/** Persisted image blocks; the browser sends base64 only after server checks. */
	images?: ImageContent[];
	isSteerTargetCurrent?: () => boolean;
	onQueued?: (messages: readonly AgentMessage[]) => void;
}

/**
 * Receipts make admission explicit: `admitted` is false when the prompt never
 * reached the agent, so the surface can keep the draft instead of pretending
 * the message was sent.
 */
export interface SubmissionReceipt {
	admitted: boolean;
	text: string;
	error?: string;
}

export interface RunStopResult {
	mainStopped: boolean;
	goalPaused: boolean;
	/** Background jobs that are still running; stopping the main turn must not report them as stopped. */
	remainingJobs: { id: string; status: string }[];
	/** Why the abort failed; `mainStopped` is false when set. */
	error?: string;
	/** The caller cancelled the abort because its target session was already gone. */
	skipped?: boolean;
}

/**
 * Product-level actions that every surface shares: submit a chat message and
 * stop the main turn without touching background jobs. Business rules stay in
 * the session submission guard and the product policy; this class only maps
 * their outcomes onto receipts.
 */
export class ProductActions {
	#state: RunState;
	#session: AgentSession;

	constructor(state: RunState, session: AgentSession) {
		this.#state = state;
		this.#session = session;
	}

	async submit(input: ProductSubmission): Promise<SubmissionReceipt> {
		return this.submitPrompt(input.text, onPromptDispatched => {
			const prompt = this.#session.prompt(input.text, {
				userInitiated: input.source !== "extension",
				throwOnDrop: true,
				...(input.images?.length ? { images: input.images } : {}),
				streamingBehavior: input.isSteerTargetCurrent ? "steer" : input.onQueued ? "followUp" : undefined,
				isSteerTargetCurrent: input.isSteerTargetCurrent,
				runCommands: input.isSteerTargetCurrent ? false : undefined,
				onPromptQueued: input.onQueued,
				onPromptDispatched,
			});
			if (!input.isSteerTargetCurrent) return prompt;
			return prompt.catch(error => {
				if (error instanceof PromptDroppedError)
					throw new Error("这一轮任务已结束或停止，草稿已保留。", { cause: error });
				throw error;
			});
		});
	}

	/** Acknowledge when the session starts the turn. Keep any earlier failure in the receipt. */
	async submitPrompt(text: string, start: (onDispatched: () => void) => Promise<boolean>): Promise<SubmissionReceipt> {
		if (!text.trim()) return { admitted: false, text, error: "消息为空" };
		const dispatched = Promise.withResolvers<SubmissionReceipt>();
		let started = false;
		const completion = (async (): Promise<SubmissionReceipt> => {
			try {
				const admitted = await start(() => {
					started = true;
					dispatched.resolve({ admitted: true, text });
				});
				return { admitted, text };
			} catch (cause) {
				const error = String(redact(messageOf(cause)));
				if (started) this.#state.ui?.notify({ level: "error", message: error });
				return { admitted: false, text, error };
			}
		})();
		return Promise.race([dispatched.promise, completion]);
	}

	async stop(beforeAbort?: () => boolean | void): Promise<RunStopResult> {
		let goalPaused = false;
		const goal = this.#session.getGoalModeState();
		if (goal?.enabled && goal.mode === "active") {
			try {
				goalPaused = (await this.#session.goalRuntime.pauseGoal()) !== undefined;
			} catch {
				goalPaused = false;
			}
		}
		const remainingJobs = () =>
			this.#state.jobs
				.list()
				.filter(job => job.status === "running")
				.map(job => ({ id: job.id, status: job.status }));
		// Runs after the goal pause and synchronously before abort: callers use it
		// to withdraw queued input at the last moment and to cancel an abort whose
		// target session was switched away while the pause awaited.
		if (beforeAbort?.() === false) {
			return { mainStopped: true, goalPaused, remainingJobs: remainingJobs(), skipped: true };
		}
		let mainStopped = false;
		let error: string | undefined;
		try {
			await this.#session.abort({ reason: USER_INTERRUPT_LABEL });
			mainStopped = !this.#session.isStreaming && !this.#session.hasAdmittedSubmission;
		} catch (cause) {
			mainStopped = false;
			error = String(redact(messageOf(cause)));
		}
		return { mainStopped, goalPaused, remainingJobs: remainingJobs(), ...(error ? { error } : {}) };
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
