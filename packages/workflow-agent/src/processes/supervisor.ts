import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as path from "node:path";
const { join } = path;
import * as fs from "node:fs/promises";
const { mkdir } = fs;
import { atomicJson, readJson, redact } from "../storage.ts";
import { Policy } from "../policy/policy.ts";
import { executionEnvironment } from "./environment";
import { looksLikeGitWrite } from "../policy/risk";
import { Process } from "@oh-my-pi/pi-natives";
import { commandInvocation, type CommandInvocation } from "./shell";

export interface ExecutionScope {
	gitWrite?: boolean;
	env?: Record<string, string>;
}

export interface ExecutionBackend {
	wrap(command: string, signal?: AbortSignal, scope?: ExecutionScope): Promise<string>;
	prepare?(command: string, signal?: AbortSignal, scope?: ExecutionScope): Promise<CommandInvocation>;
	close(): Promise<void>;
}
export interface Job {
	interactive?: boolean;
	inputState?: "ready" | "paused" | "confirm" | "revoked" | "closed";
	id: string;
	command: string;
	cwd: string;
	pid?: number;
	status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted";
	exitCode?: number | null;
	startedAt: string;
	endedAt?: string;
	log: string;
	dropped: number;
}
interface Running {
	inputRevision?: number;
	child: ChildProcess;
	finished: Promise<void>;
	finish: () => void;
	windowsProcess?: Process;
	timer?: NodeJS.Timeout;
	drainTimer?: NodeJS.Timeout;
}
export class Supervisor {
	readonly home: string;
	readonly cwd: string;
	readonly policy: Policy;
	readonly backend: ExecutionBackend;
	readonly envNames: string[];
	#jobs: Job[] = [];
	#running = new Map<string, Running>();
	#starting = 0;
	#closed = false;
	onJobsChanged?: () => void;
	constructor(
		home: string,
		cwd: string,
		policy: Policy,
		backend: ExecutionBackend,
		envNames: string[] = [],
		private readonly assertExecutionAllowed?: () => void,
	) {
		this.home = home;
		this.cwd = cwd;
		this.policy = policy;
		this.backend = backend;
		this.envNames = envNames;
	}
	async load(): Promise<void> {
		const value = await readJson(join(this.home, "jobs.json"));
		if (Array.isArray(value))
			this.#jobs = (value as Job[]).map(job =>
				job.status === "running" ? { ...job, status: "interrupted", pid: undefined } : job,
			);
	}
	list(): Job[] {
		return this.#jobs.map(({ log: _log, ...job }) => {
			if (!job.interactive || job.status !== "running") return { ...job, log: "" };
			const active = this.#running.get(job.id);
			const inputState =
				active?.inputRevision === undefined || !active.child.stdin?.writable
					? "closed"
					: this.policy.terminalInputState(active.inputRevision);
			return { ...job, log: "", inputState };
		});
	}
	get hasActiveJobs(): boolean {
		return this.#starting > 0 || this.#running.size > 0;
	}
	async #persist(): Promise<void> {
		await atomicJson(join(this.home, "jobs.json"), this.#jobs);
	}
	#signalGroup(active: Running, signal: NodeJS.Signals): void {
		if (process.platform === "win32") {
			active.windowsProcess?.killTree(signal === "SIGKILL" ? 9 : 15);
			return;
		}
		try {
			if (active.child.pid) process.kill(-active.child.pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	output(id: string, cursor = 0): { text: string; cursor: number; status: Job["status"]; truncated: boolean } {
		const job = this.#jobs.find(job => job.id === id);
		if (!job) throw new Error("后台任务不存在");
		const start = Math.max(0, cursor - job.dropped);
		return {
			text: job.log.slice(start),
			cursor: job.dropped + job.log.length,
			status: job.status,
			truncated: cursor < job.dropped,
		};
	}
	async start(
		command: string,
		options: {
			timeoutMs?: number;
			signal?: AbortSignal;
			startSignal?: AbortSignal;
			gitWrite?: boolean;
			interactive?: boolean;
		} = {},
	): Promise<Job> {
		if (this.#closed) throw new Error("命令管理器已关闭");
		if (!command.trim() || command.length > 16_000) throw new Error("命令为空或过长");
		if (this.#running.size + this.#starting >= 4) throw new Error("同时最多运行 4 个后台任务");
		this.#starting++;
		try {
			return await this.#start(command, options);
		} finally {
			this.#starting--;
		}
	}
	async #start(
		command: string,
		options: {
			timeoutMs?: number;
			signal?: AbortSignal;
			startSignal?: AbortSignal;
			gitWrite?: boolean;
			interactive?: boolean;
		},
	): Promise<Job> {
		const startSignal = options.startSignal ?? options.signal;
		this.assertExecutionAllowed?.();
		if (options.gitWrite && !looksLikeGitWrite(command))
			throw new Error("Git 写权限只接受单条 git 命令，不接受 shell 组合、重定向或替换");
		// A fractional model-supplied timeout must not reach the approval card,
		// which displays an integer millisecond budget.
		const timeoutMs = Math.round(Math.min(Math.max(options.timeoutMs ?? 120_000, 10), 1_200_000));
		const revision = this.policy.revision;
		await this.policy.authorize(
			{
				tool: "bash",
				kind: "execute",
				target: command,
				parameters: {
					timeoutMs,
					...(options.interactive ? { interactive: true } : {}),
					...(options.gitWrite ? { gitWrite: true } : {}),
				},
			},
			startSignal,
		);
		this.policy.assertCurrent(revision);
		startSignal?.throwIfAborted();
		const scratch = join(this.home, "scratch");
		await mkdir(scratch, { recursive: true });
		if (this.#closed) throw new Error("命令管理器已关闭");
		const fullAccess = this.policy.approvalMode === "full";
		const env = executionEnvironment(this.home, this.envNames, fullAccess);
		const scope = { gitWrite: options.gitWrite, env };
		const prepared = fullAccess
			? commandInvocation(command)
			: this.backend.prepare
				? await this.backend.prepare(command, startSignal, scope)
				: commandInvocation(await this.backend.wrap(command, startSignal, scope));
		if (this.#closed) {
			// Preparation may have allocated backend resources after close() ran.
			await this.backend.close();
			throw new Error("命令管理器已关闭");
		}
		startSignal?.throwIfAborted();
		this.policy.checkMode({ tool: "bash", kind: "execute", target: command });
		this.policy.assertCurrent(revision);
		this.assertExecutionAllowed?.();
		const child = spawn(prepared.argv[0]!, prepared.argv.slice(1), {
			cwd: this.cwd,
			env: { ...env, ...prepared.env },
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: [options.interactive ? "pipe" : "ignore", "pipe", "pipe"],
		});
		// A process may close its input early. Writes also report errors via their callback.
		child.stdin?.on("error", () => child.stdin?.destroy());
		const job: Job = {
			...(options.interactive ? { interactive: true } : {}),
			id: randomUUID(),
			command: String(redact(command)),
			cwd: this.cwd,
			pid: child.pid,
			status: "running",
			startedAt: new Date().toISOString(),
			log: "",
			dropped: 0,
		};
		const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
		const running: Running = {
			inputRevision: options.interactive ? this.policy.terminalRevision : undefined,
			child,
			finished,
			finish,
			windowsProcess:
				process.platform === "win32" && child.pid ? (Process.fromPid(child.pid) ?? undefined) : undefined,
		};
		this.#jobs.push(job);
		this.#running.set(job.id, running);
		const append = (bytes: Buffer) => {
			job.log += String(redact(bytes.toString("utf8")));
			if (job.log.length > 256_000) {
				const excess = job.log.length - 256_000;
				job.log = job.log.slice(excess);
				job.dropped += excess;
			}
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		child.on("error", error => {
			append(Buffer.from(error.message));
			job.status = "failed";
		});
		const complete = (code: number | null) => {
			if (!this.#running.has(job.id)) return;
			if (running.timer) clearTimeout(running.timer);
			if (running.drainTimer) clearTimeout(running.drainTimer);
			options.signal?.removeEventListener("abort", abort);
			job.exitCode = code;
			if (job.status === "running") job.status = code === 0 ? "succeeded" : "failed";
			job.endedAt = new Date().toISOString();
			this.#running.delete(job.id);
			void this.#persist()
				.catch(() => undefined)
				.finally(finish);
			this.onJobsChanged?.();
		};
		child.once("exit", () => {
			// A completed shell no longer owns a running job. Stop its descendants
			// before stdio closes and the active process group leaves our registry.
			try {
				this.#signalGroup(running, "SIGKILL");
			} catch (error) {
				job.status = "failed";
				append(Buffer.from(`后台子进程清理失败：${error instanceof Error ? error.message : String(error)}`));
			}
			// A descendant can leave our process group while retaining the pipes.
			// Bound waiting for those pipes; their owner is outside our group.
			running.drainTimer = setTimeout(() => {
				if (job.status === "running") job.status = "failed";
				append(Buffer.from("命令输出管道未关闭，已停止等待；主动脱离进程组的程序需另行检查。"));
				child.stdout?.destroy();
				child.stderr?.destroy();
				child.unref();
				complete(child.exitCode);
			}, 1000);
		});
		child.on("close", complete);
		const abort = () => {
			void this.stop(job.id).catch(() => undefined);
		};
		options.signal?.addEventListener("abort", abort, { once: true });
		running.timer = setTimeout(
			() => {
				void this.stop(job.id, "timed_out").catch(() => undefined);
			},
			timeoutMs,
		);
		if (options.signal?.aborted) abort();
		this.onJobsChanged?.();
		await this.#persist();
		return { ...job };
	}
	#interactive(id: string) {
		const active = this.#running.get(id);
		const job = this.#jobs.find(item => item.id === id);
		const pipe = active?.child.stdin;
		if (
			!active ||
			active.inputRevision === undefined ||
			!job?.interactive ||
			job.status !== "running" ||
			!pipe?.writable
		)
			throw new Error("此命令已结束或不接受终端输入。");
		this.assertExecutionAllowed?.();
		this.policy.checkMode({ tool: "bash", kind: "execute", target: job.command });
		const state = this.policy.terminalInputState(active.inputRevision);
		if (state === "revoked") throw new Error("命令启动后授权已变化，原进程输入权限已失效。请核对日志并按需停止。");
		return { active, pipe, state };
	}

	/** Renew this process's stdin only. Never spawn or transmit a pending line. */
	resumeInput(id: string, revision: number): void {
		if (revision !== this.policy.terminalRevision) throw new Error("授权状态已变化，请重新核对进程。");
		const { active, state } = this.#interactive(id);
		if (state !== "confirm") throw new Error("当前进程无需恢复输入，请刷新状态。");
		active.inputRevision = revision;
		this.onJobsChanged?.();
	}

	async input(id: string, line: string): Promise<void> {
		const { pipe, state } = this.#interactive(id);
		if (state !== "ready") throw new Error("请先核对这条正在运行的命令并确认恢复输入。");
		if (line.length > 4096 || /[\r\n\0]/.test(line) || pipe.writableNeedDrain)
			throw new Error("请等待程序接收输入，每次最多一行 4096 字。");
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		pipe.write(line + "\n", err => (err ? reject(new Error("命令未接收输入，请核实运行状态。")) : resolve()));
		await promise;
	}

	async wait(id: string): Promise<Job> {
		await this.#running.get(id)?.finished;
		const job = this.#jobs.find(job => job.id === id);
		if (!job) throw new Error("后台任务不存在");
		return { ...job };
	}
	async stop(id: string, reason: "cancelled" | "timed_out" = "cancelled"): Promise<void> {
		const job = this.#jobs.find(job => job.id === id);
		const active = this.#running.get(id);
		if (!job || !active) return;
		job.status = reason;
		this.#signalGroup(active, "SIGTERM");
		const force = setTimeout(() => this.#signalGroup(active, "SIGKILL"), 500);
		await active.finished;
		clearTimeout(force);
		// A shell can exit before a child. Kill any remaining member of the original process group.
		this.#signalGroup(active, "SIGKILL");
	}
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.all([...this.#running.keys()].map(id => this.stop(id)));
		await this.backend.close();
	}
}
