import type { Subprocess } from "bun";
import * as os from "node:os";
import * as path from "node:path";
import {
	GUI_PROTOCOL_VERSION,
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiInteractionAnswer,
	type GuiSnapshot,
	type ModelLogoutResultWire,
	type RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import {
	GUI_WORKER_TOKEN_ENV,
	parseWorkerReply,
	recoverRejectedWorkerReply,
	type WorkerReply,
	type WorkerScopeInfo,
} from "./worker-protocol";
import { productPathEnv } from "../config/paths";
import { MODEL_LOGIN_REQUIRED_EXIT, ModelLoginRequiredError } from "../models/login-required";

/** The worker imports the SDK, so its cold start is the dominant cost (about 46s on Windows). */
export const GUI_WORKER_DEFAULT_READY_TIMEOUT = process.platform === "win32" ? 240_000 : 60_000;
const DEFAULT_REQUEST_TIMEOUT = 120_000;

export interface WorkerSpawnOptions {
	home: string;
	cwd: string;
	preset?: string;
	resume?: string;
	resumeSessionId?: string;
	light?: boolean;
	demo?: boolean;
	permissions?: "manual" | "auto" | "full";
	plan?: boolean;
	readyTimeoutMs?: number;
	requestTimeoutMs?: number;
}

/**
 * Environment for the worker child. The worker must see preset-scoped config
 * directories, never the server's own defaults, so a preset handoff can reuse
 * the same mapping.
 */
export function guiWorkerEnvironment(options: WorkerSpawnOptions, token: string): Record<string, string> {
	const configRoot =
		options.preset && options.preset !== "legacy"
			? path.join(options.home, "omp", "presets", options.preset)
			: path.join(options.home, "omp");
	const passthrough = Object.fromEntries(
		Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	delete passthrough.MY_AGENT_GUI_RESUME;
	delete passthrough.MY_AGENT_GUI_RESUME_SESSION_ID;
	delete passthrough.MY_AGENT_GUI_PERMISSIONS;
	delete passthrough.MY_AGENT_GUI_PRESET;
	return {
		...passthrough,
		...productPathEnv(options.home, options.cwd),
		MY_AGENT_GUI_TOKEN: token,
		...(options.preset ? { MY_AGENT_GUI_PRESET: options.preset } : {}),
		...(options.resume ? { MY_AGENT_GUI_RESUME: options.resume } : {}),
		...(options.resumeSessionId ? { MY_AGENT_GUI_RESUME_SESSION_ID: options.resumeSessionId } : {}),
		MY_AGENT_GUI_LIGHT: options.light ? "1" : "0",
		MY_AGENT_GUI_DEMO: options.demo ? "1" : "0",
		MY_AGENT_GUI_PLAN: options.plan ? "1" : "0",
		...(options.permissions ? { MY_AGENT_GUI_PERMISSIONS: options.permissions } : {}),
		PI_CONFIG_DIR: path.relative(os.homedir(), configRoot),
		PI_CONFIG_FILES: "",
		PI_CODING_AGENT_DIR: path.join(configRoot, "agent"),
		PI_NATIVES_DIR: path.join(options.home, "natives"),
		OMP_PROFILE: "",
		PI_PROFILE: "",
		OMP_APP_NAME: "z9t",
	};
}

interface Pending {
	resolve: (value: WorkerReply) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

export interface RejectedReplyHost {
	scope?: WorkerScopeInfo;
	pending: Map<number, Pick<Pending, "reject" | "timer">>;
	cancel(requestId: string): void;
	emit(event: GuiEvent): void;
}

const REJECTED_REPLY_NOTICE =
	"交互请求包含无效或过长的信息，已取消；模型会收到拒绝结果。请重试或缩小请求内容。";

/**
 * Settles a reply that failed protocol validation: the matching snapshot/result
 * request is rejected immediately, invalid worker interactions are cancelled,
 * and a visible notice explains the drop. Without the explicit rejection the
 * caller would wait for the 120s request timeout.
 */
export function settleRejectedWorkerReply(value: unknown, error: Error, host: RejectedReplyHost): void {
	const recovery = recoverRejectedWorkerReply(value, host.scope, error.message);
	if (recovery.rejectRequestId !== undefined) {
		const pending = host.pending.get(recovery.rejectRequestId);
		if (pending) {
			host.pending.delete(recovery.rejectRequestId);
			clearTimeout(pending.timer);
			pending.reject(new Error(`GUI worker 协议校验失败：${recovery.error}`));
		}
	}
	for (const requestId of recovery.cancelRequestIds) host.cancel(requestId);
	for (const notice of recovery.notices) {
		if (!notice.target) continue;
		host.emit({
			v: GUI_PROTOCOL_VERSION,
			serverEpoch: notice.serverEpoch,
			seq: notice.seq,
			target: notice.target,
			type: "notice",
			payload: { level: "error", message: REJECTED_REPLY_NOTICE },
		} as GuiEvent);
	}
}

/**
 * Parent-side handle for one GUI worker. It validates every frame (version and
 * one-shot token), correlates request ids and keeps a bounded stderr tail for
 * diagnostics without leaking it into browser payloads.
 */
export class GuiWorkerClient {
	readonly #child: Subprocess<"ignore", "pipe", "pipe">;
	readonly #token: string;
	readonly #readyTimeoutMs: number;
	readonly #requestTimeoutMs: number;
	readonly #emit: (event: GuiEvent) => void;
	readonly #listeners = new Set<(event: GuiEvent) => void>();
	readonly #exitListeners = new Set<(code: number) => void>();
	#scope?: WorkerScopeInfo;
	#readyResolve?: (scope: WorkerScopeInfo) => void;
	#readyReject?: (error: Error) => void;
	#readyTimer?: NodeJS.Timeout;
	#ready?: Promise<WorkerScopeInfo>;
	#nextId = 0;
	#pending = new Map<number, Pending>();
	#stderrTail = "";
	#closed = false;
	#exitError?: Error;

	private constructor(options: WorkerSpawnOptions, emit: (event: GuiEvent) => void) {
		this.#token = Bun.randomUUIDv7();
		this.#readyTimeoutMs = options.readyTimeoutMs ?? GUI_WORKER_DEFAULT_READY_TIMEOUT;
		this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT;
		this.#emit = event => {
			emit(event);
			for (const listener of this.#listeners) {
				try {
					listener(event);
				} catch {
					// A bad subscriber must not break the IPC reader.
				}
			}
		};
		this.#child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "worker.ts")], {
			cwd: options.cwd,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: guiWorkerEnvironment(options, this.#token),
			ipc: message => this.#receive(message),
		});
		const child = this.#child;
		void (async () => {
			const reader = (child.stderr as ReadableStream<Uint8Array>).getReader();
			const decoder = new TextDecoder();
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (value) this.#stderrTail = (this.#stderrTail + decoder.decode(value)).slice(-4_000);
				}
			} catch {
				// The pipe closes with the worker; the tail is best effort diagnostics.
			}
		})();
		void new Response(child.stdout as ReadableStream<Uint8Array>).text().catch(() => {});
		void child.exited.then(code => {
			this.#closed = true;
			// The tail stays local: the browser receives a stable message without
			// paths, credentials or model errors that stdout/stderr may carry.
			this.#exitError =
				code === MODEL_LOGIN_REQUIRED_EXIT
					? new ModelLoginRequiredError()
					: new Error(`GUI worker 已退出（${code}）`);
			this.#failAll(this.#exitError);
			for (const listener of this.#exitListeners) listener(code);
		});
	}

	static spawn(options: WorkerSpawnOptions, emit: (event: GuiEvent) => void = () => {}): GuiWorkerClient {
		return new GuiWorkerClient(options, emit);
	}

	get readyTimeoutMs(): number {
		return this.#readyTimeoutMs;
	}

	get scope(): WorkerScopeInfo | undefined {
		return this.#scope;
	}

	get stderrTail(): string {
		return this.#stderrTail;
	}

	#receive(value: unknown): void {
		let reply: WorkerReply;
		try {
			reply = parseWorkerReply(value, this.#token);
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error));
			this.#stderrTail += `\n[protocol] ${failure.message}`;
			settleRejectedWorkerReply(value, failure, {
				scope: this.#scope,
				pending: this.#pending,
				cancel: requestId => {
					try {
						this.#child.send({ v: 1, token: this.#token, type: "interaction.cancel", requestId });
					} catch {
						// The worker may already be gone; the error notice still explains it.
					}
				},
				emit: event => this.#emit(event),
			});
			return;
		}
		switch (reply.type) {
			case "ready":
				this.#scope = reply.scope;
				if (this.#readyTimer) clearTimeout(this.#readyTimer);
				this.#readyResolve?.(reply.scope);
				break;
			case "event":
				this.#emit(reply.event);
				break;
			case "interaction":
				break;
			case "fatal":
				this.#stderrTail += `\n[fatal] ${reply.message}`;
				this.#failAll(new Error(reply.message));
				break;
			case "result":
			case "snapshot": {
				const pending = this.#pending.get(reply.id);
				if (!pending) return;
				this.#pending.delete(reply.id);
				clearTimeout(pending.timer);
				pending.resolve(reply);
				break;
			}
		}
	}

	#failAll(error: Error): void {
		if (this.#readyTimer) clearTimeout(this.#readyTimer);
		this.#readyReject?.(error);
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	waitReady(): Promise<WorkerScopeInfo> {
		if (this.#exitError) return Promise.reject(this.#exitError);
		if (this.#scope) return Promise.resolve(this.#scope);
		this.#ready ??= new Promise<WorkerScopeInfo>((resolve, reject) => {
			this.#readyResolve = resolve;
			this.#readyReject = reject;
			this.#readyTimer = setTimeout(() => {
				reject(new Error(`GUI worker 启动超时（${this.#readyTimeoutMs}ms）`));
			}, this.#readyTimeoutMs);
		});
		return this.#ready;
	}

	#request(message: Record<string, unknown>): Promise<WorkerReply> {
		if (this.#closed) return Promise.reject(new Error("GUI worker 已关闭"));
		const id = ++this.#nextId;
		return new Promise<WorkerReply>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`GUI worker 请求超时（${this.#requestTimeoutMs}ms）`));
			}, this.#requestTimeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			this.#child.send({ ...message, v: 1, token: this.#token, id });
		});
	}

	async snapshot(): Promise<GuiSnapshot> {
		const reply = await this.#request({ type: "snapshot" });
		if (reply.type !== "snapshot") throw new Error("GUI worker 返回了错误的消息类型");
		return reply.snapshot;
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		const reply = await this.#request({ type: "command", command });
		if (reply.type !== "result") throw new Error("GUI worker 返回了错误的消息类型");
		return reply.result;
	}

	async refreshModels(provider?: string): Promise<void> {
		const reply = await this.#request({ type: "models.refresh", ...(provider ? { provider } : {}) });
		if (reply.type !== "result") throw new Error("GUI worker 返回了错误的消息类型");
		if (!reply.result.ok) throw new Error(reply.result.message ?? "模型列表刷新失败。");
	}

	async logoutProvider(provider: string): Promise<ModelLogoutResultWire> {
		const reply = await this.#request({ type: "models.logout", provider });
		if (reply.type !== "result") throw new Error("GUI worker 返回了错误的消息类型");
		if (!reply.result.ok) throw new Error(reply.result.message ?? "退出供应商账号失败。");
		return reply.result.data as unknown as ModelLogoutResultWire;
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.#child.send({ v: 1, token: this.#token, type: "interaction.answer", requestId, scope, answer });
	}

	cancelInteraction(requestId: string): void {
		this.#child.send({ v: 1, token: this.#token, type: "interaction.cancel", requestId });
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	onExit(listener: (code: number) => void): () => void {
		this.#exitListeners.add(listener);
		return () => this.#exitListeners.delete(listener);
	}

	async close(graceMs = 5_000): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		try {
			this.#child.send({ v: 1, token: this.#token, type: "shutdown" });
		} catch {
			// The channel may already be gone; killing below is enough.
		}
		const exited = await Promise.race([this.#child.exited.then(() => true), Bun.sleep(graceMs).then(() => false)]);
		if (!exited) this.#child.kill("SIGTERM");
		await this.#child.exited.catch(() => {});
	}
}

export { GUI_WORKER_TOKEN_ENV };
