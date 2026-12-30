import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type {
	CommandResult,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	ModelLogoutResultWire,
	ModelProviderWire,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import { startGuiServer, type GuiServer, type GuiWorkerHandle } from "../src/gui/server";
import { GuiModelLogin } from "../src/gui/model-login";
import type { WorkerScopeInfo } from "../src/gui/worker-protocol";
import { applyEvent, initialState } from "../../workflow-web/src/state";

const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "worker-epoch",
	cursor: 7,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	pending: [],
};

class HostGate {
	readonly #entered = Promise.withResolvers<void>();
	readonly #released = Promise.withResolvers<void>();

	readonly entered = this.#entered.promise;

	enter(): void {
		this.#entered.resolve();
	}

	async wait(): Promise<void> {
		await this.#released.promise;
	}

	release(): void {
		this.#released.resolve();
	}
}

class FakeWorker implements GuiWorkerHandle {
	readonly #listeners = new Set<(event: GuiEvent) => void>();
	commands: GuiCommand[] = [];
	answers: { requestId: string; scope: RuntimeScope; answer: GuiInteractionAnswer }[] = [];
	cancelled: string[] = [];
	closed = false;
	/** Lets tests keep a command in flight long enough to observe duplicate frames. */
	delayMs = 0;
	/** Lets tests keep a snapshot in flight long enough to overlap concurrent clients. */
	snapshotDelayMs = 0;
	snapshotHook?: () => void;
	refreshCalls: (string | undefined)[] = [];
	logoutCalls: string[] = [];
	logoutGate?: HostGate;
	refreshGate?: HostGate;

	async refreshModels(provider?: string): Promise<void> {
		this.refreshCalls.push(provider);
		if (this.refreshGate) {
			this.refreshGate.enter();
			await this.refreshGate.wait();
		}
	}

	async logoutProvider(provider: string): Promise<ModelLogoutResultWire> {
		this.logoutCalls.push(provider);
		if (this.logoutGate) {
			this.logoutGate.enter();
			await this.logoutGate.wait();
		}
		return { provider, removed: 1, currentAvailable: false };
	}

	async snapshot(): Promise<GuiSnapshot> {
		this.snapshotHook?.();
		if (this.snapshotDelayMs) await Bun.sleep(this.snapshotDelayMs);
		return snapshot;
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		this.commands.push(command);
		if (this.delayMs) await Bun.sleep(this.delayMs);
		return { commandId: command.commandId, ok: true, data: { echoed: command.type } };
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.answers.push({ requestId, scope, answer });
	}

	cancelInteraction(requestId: string): void {
		this.cancelled.push(requestId);
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: GuiEvent): void {
		for (const listener of this.#listeners) listener(event);
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}

interface Frame {
	type: string;
	[key: string]: unknown;
}

interface SocketClient {
	socket: WebSocket;
	frames: Frame[];
	next(match?: (frame: Frame) => boolean, timeoutMs?: number): Promise<Frame>;
	close(): void;
}

async function connect(url: string, protocols: string[]): Promise<SocketClient> {
	const socket = new WebSocket(url, protocols);
	const frames: Frame[] = [];
	const waiting: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];
	const push = (frame: Frame) => {
		const index = waiting.findIndex(entry => entry.match(frame));
		if (index >= 0) {
			const [entry] = waiting.splice(index, 1);
			entry!.resolve(frame);
		} else frames.push(frame);
	};
	socket.onmessage = event => push(JSON.parse(String(event.data)) as Frame);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("websocket connect timeout")), 5_000);
		socket.onopen = () => {
			clearTimeout(timer);
			resolve();
		};
		socket.onerror = () => {
			clearTimeout(timer);
			reject(new Error("websocket error"));
		};
		socket.onclose = () => {
			clearTimeout(timer);
			reject(new Error("websocket closed before open"));
		};
	});
	const client: SocketClient = {
		socket,
		frames,
		next(match = () => true, timeoutMs = 5_000) {
			const existing = frames.findIndex(match);
			if (existing >= 0) return Promise.resolve(frames.splice(existing, 1)[0]!);
			return new Promise<Frame>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("等待 WebSocket 帧超时")), timeoutMs);
				waiting.push({
					match,
					resolve: frame => {
						clearTimeout(timer);
						resolve(frame);
					},
				});
			});
		},
		close() {
			socket.close();
		},
	};
	return client;
}

async function redeem(server: GuiServer, origin: string, ticket = server.ticket): Promise<Response> {
	return fetch(`http://127.0.0.1:${server.port}/api/session`, {
		method: "POST",
		headers: { "content-type": "application/json", origin },
		body: JSON.stringify({ ticket }),
	});
}

const originOf = (server: GuiServer) => `http://127.0.0.1:${server.port}`;

const noticeEvent = (message: string): GuiEvent => ({
	v: 1,
	serverEpoch: "worker-epoch",
	seq: 0,
	target: { kind: "workspace", projectId: "project-1" },
	type: "notice",
	payload: { level: "info", message },
});

async function withServer(run: (server: GuiServer, worker: FakeWorker) => Promise<void>): Promise<void> {
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker });
	try {
		await run(server, worker);
	} finally {
		await server.stop();
	}
}

/** Wraps a FakeWorker with the supervisor's recovery surface for server-side tests. */
class RecoverableWorker {
	readonly #inner: FakeWorker;
	readonly #recovered = new Set<(scope: WorkerScopeInfo) => void>();

	constructor(inner: FakeWorker) {
		this.#inner = inner;
	}

	snapshot(): Promise<GuiSnapshot> {
		return this.#inner.snapshot();
	}

	execute(command: GuiCommand): Promise<CommandResult> {
		return this.#inner.execute(command);
	}

	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void {
		this.#inner.answerInteraction(requestId, scope, answer);
	}

	cancelInteraction(requestId: string): void {
		this.#inner.cancelInteraction(requestId);
	}

	onEvent(listener: (event: GuiEvent) => void): () => void {
		return this.#inner.onEvent(listener);
	}

	close(): Promise<void> {
		return this.#inner.close();
	}

	onRecovered(listener: (scope: WorkerScopeInfo) => void): () => void {
		this.#recovered.add(listener);
		return () => this.#recovered.delete(listener);
	}

	recover(scope: WorkerScopeInfo): void {
		for (const listener of this.#recovered) listener(scope);
	}
}

test("ticket exchange requires a loopback Origin and is single-use", async () => {
	await withServer(async (server, worker) => {
		expect(worker.closed).toBe(false);
		const badOrigin = await redeem(server, "https://evil.example");
		expect(badOrigin.status).toBe(403);
		const noTicket = await redeem(server, originOf(server), "wrong");
		expect(noTicket.status).toBe(401);
		const response = await redeem(server, originOf(server));
		expect(response.status).toBe(200);
		const session = (await response.json()) as { token: string; epoch: string; cursor: number };
		expect(session.token.length).toBeGreaterThan(20);
		expect(session.epoch).toBe(server.events.epoch);
		const replay = await redeem(server, originOf(server));
		expect(replay.status).toBe(401);
	});
});

test("a plain workbench URL can connect from its own browser origin", async () => {
	await withServer(async server => {
		const url = new URL(server.url);
		expect(url.hash).toBe("");
		const response = await fetch(new URL("/api/session", url), {
			method: "POST",
			headers: { origin: url.origin, "content-type": "application/json" },
			body: JSON.stringify({ mode: "local" }),
		});
		expect(response.status).toBe(200);
		const { token } = (await response.json()) as { token: string };
		const client = await connect(`ws://${url.host}/ws`, ["gui.v1", token]);
		try {
			const frame = await client.next(frame => frame.type === "event");
			expect(frame.event).toMatchObject({ type: "snapshot", payload: { workspace: { projectId: "project-1" } } });
		} finally {
			client.close();
		}
	});
});

test("direct local login refuses foreign or missing browser origins and non-JSON submissions", async () => {
	await withServer(async server => {
		const url = new URL("/api/session", server.url);
		for (const [origin, status] of [
			["https://other.example", 403],
			[`http://localhost:${server.port}`, 403],
			[undefined, 403],
		] as const) {
			const headers = new Headers({ "content-type": "application/json" });
			if (origin) headers.set("origin", origin);
			expect((await fetch(url, { method: "POST", headers, body: '{"mode":"local"}' })).status).toBe(status);
		}
		const form = await fetch(url, {
			method: "POST",
			headers: { origin: url.origin, "content-type": "text/plain" },
			body: '{"mode":"local"}',
		});
		expect(form.status).toBe(415);
	});
});

test("a websocket connection receives the snapshot and executes commands", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			const hello = await client.next(frame => frame.type === "hello");
			expect(hello.epoch).toBe(server.events.epoch);
			const initial = await client.next(frame => frame.type === "event");
			expect((initial.event as GuiEvent).type).toBe("snapshot");
			const command: GuiCommand = {
				v: 1,
				commandId: "command-1",
				controllerId: "controller-1",
				type: "sessions.list",
				target: { kind: "workspace", projectId: "project-1" },
			};
			client.socket.send(JSON.stringify({ type: "command", command }));
			const result = await client.next(frame => frame.type === "result");
			expect(result.result).toMatchObject({ commandId: "command-1", ok: true });
			expect(worker.commands).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("worker events are broadcast with the server epoch and monotonic seq", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			worker.emit({
				v: 1,
				serverEpoch: "worker-epoch",
				seq: 999,
				target: { kind: "workspace", projectId: "project-1" },
				type: "notice",
				payload: { message: "hi", level: "info" },
			});
			const frame = await client.next(
				entry => entry.type === "event" && (entry.event as GuiEvent).type === "notice",
			);
			const event = frame.event as GuiEvent;
			expect(event.serverEpoch).toBe(server.events.epoch);
			expect(event.seq).toBeGreaterThan(0);
			expect(event.payload).toEqual({ message: "hi", level: "info" });
		} finally {
			client.close();
		}
	});
});

test("a rejected opening snapshot retries without closing the browser socket", async () => {
	await withServer(async (server, worker) => {
		let calls = 0;
		worker.snapshotHook = () => {
			if (++calls === 1) throw new Error("交互请求包含无效字段");
		};
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		let closeCode: number | undefined;
		client.socket.onclose = event => {
			closeCode = event.code as number;
		};
		const retry = await client.next(frame => frame.type === "error" && frame.code === "snapshot_retry");
		expect(String(retry.message)).toContain("快照");
		const snapshotFrame = await client.next(
			frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot",
		);
		expect((snapshotFrame.event as GuiEvent).type).toBe("snapshot");
		expect(closeCode).toBeUndefined();
		expect(client.socket.readyState).toBe(1);
		client.close();
	});
});

test("an always-rejected snapshot keeps the socket open and reports the failure", async () => {
	await withServer(async (server, worker) => {
		worker.snapshotHook = () => {
			throw new Error("交互请求包含无效字段");
		};
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		let closeCode: number | undefined;
		client.socket.onclose = event => {
			closeCode = event.code as number;
		};
		const failure = await client.next(frame => frame.type === "error" && frame.code === "snapshot_failed");
		expect(String(failure.message)).toContain("快照读取失败");
		await Bun.sleep(30);
		expect(closeCode).toBeUndefined();
		expect(client.socket.readyState).toBe(1);
		client.close();
	});
});

test("a client applies events produced while its opening snapshot is captured", async () => {
	await withServer(async (server, worker) => {
		worker.snapshotHook = () =>
			worker.emit({
				v: 1,
				serverEpoch: "worker-epoch",
				seq: 1,
				target: { kind: "workspace", projectId: "project-1" },
				type: "notice",
				payload: { level: "info", message: "during snapshot" },
			});
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const first = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			const second = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(first.type).toBe("snapshot");
			const state = applyEvent(applyEvent(initialState(), first), second);
			expect(state.notices.map(notice => notice.message)).toEqual(["during snapshot"]);
		} finally {
			client.close();
		}
	});
});

test("resume from another epoch or an expired cursor returns a fresh snapshot", async () => {
	await withServer(async server => {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			await client.next(frame => frame.type === "event");
			client.socket.send(JSON.stringify({ type: "resume", epoch: "previous", cursor: server.events.cursor }));
			const wrongEpoch = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(wrongEpoch.type).toBe("snapshot");
			expect(wrongEpoch.serverEpoch).toBe(server.events.epoch);

			for (let i = 0; i < 513; i++)
				server.events.publish({
					v: 1,
					serverEpoch: "worker",
					seq: i + 1,
					target: { kind: "workspace", projectId: "project-1" },
					type: "notice",
					payload: { message: "buffer window", level: "info" },
				});
			client.socket.send(JSON.stringify({ type: "resume", epoch: server.events.epoch, cursor: 0 }));
			const expired = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(expired.seq).toBe(server.events.cursor);
		} finally {
			client.close();
		}
	});
});

test("an unauthenticated websocket is refused", async () => {
	await withServer(async server => {
		await expect(connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1"])).rejects.toThrow();
	});
});

test("answers are forwarded to the worker, not executed as commands", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			const scope: RuntimeScope = {
				kind: "runtime",
				projectId: "project-1",
				presetId: "legacy",
				sessionId: "s1",
				generation: 0,
			};
			client.socket.send(
				JSON.stringify({
					type: "answer",
					requestId: "interaction-1",
					scope,
					answer: { kind: "approval", decision: "deny" },
				}),
			);
			await Bun.sleep(20);
			expect(worker.answers).toEqual([
				{ requestId: "interaction-1", scope, answer: { kind: "approval", decision: "deny" } },
			]);
			expect(worker.commands).toHaveLength(0);
		} finally {
			client.close();
		}
	});
});

test("a duplicate command id is executed once even while the first copy is in flight", async () => {
	await withServer(async (server, worker) => {
		worker.delayMs = 80;
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			const command = {
				v: 1,
				commandId: "duplicate-1",
				controllerId: "controller-1",
				type: "jobs.list",
				target: { kind: "workspace", projectId: "project-1" },
			};
			client.socket.send(JSON.stringify({ type: "command", command }));
			client.socket.send(JSON.stringify({ type: "command", command }));
			const first = await client.next(frame => frame.type === "result");
			const second = await client.next(frame => frame.type === "result");
			expect((first.result as CommandResult).commandId).toBe("duplicate-1");
			expect((second.result as CommandResult).commandId).toBe("duplicate-1");
			expect((first.result as CommandResult).ok).toBe(true);
			expect(worker.commands.filter(item => item.commandId === "duplicate-1")).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("an answer without its runtime scope is rejected instead of approving anything", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		try {
			await client.next(frame => frame.type === "event");
			client.socket.send(
				JSON.stringify({
					type: "answer",
					requestId: "interaction-1",
					answer: { kind: "approval", decision: "deny" },
				}),
			);
			const error = await client.next(frame => frame.type === "error");
			expect(error.code).toBe("bad_answer");
			expect(worker.answers).toHaveLength(0);
		} finally {
			client.close();
		}
	});
});

test("healthz is served without credentials but unknown paths are not", async () => {
	await withServer(async server => {
		expect(await (await fetch(`http://127.0.0.1:${server.port}/healthz`)).text()).toBe("ok");
		expect((await fetch(`http://127.0.0.1:${server.port}/nope`)).status).toBe(404);
		expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(200);
	});
});

test("a read-only window may load sidechat history but not change its context", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const first = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const second = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const target: RuntimeScope = {
			kind: "runtime",
			projectId: "project-1",
			presetId: "default",
			sessionId: "session-1",
			generation: 1,
		};
		const history: GuiCommand = {
			v: 1,
			commandId: "side-history",
			controllerId: "controller-read",
			type: "sidechat.history",
			target,
			channelId: "main",
		};
		const reset: GuiCommand = {
			v: 1,
			commandId: "side-reset",
			controllerId: "controller-read",
			type: "sidechat.context",
			target,
			channelId: "main",
			includeHistory: false,
		};
		try {
			expect((await first.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await second.next(frame => frame.type === "hello")).control).toBe(false);
			second.socket.send(JSON.stringify({ type: "command", command: history }));
			expect((await second.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			expect(worker.commands.map(command => command.type)).toEqual(["sidechat.history"]);
			second.socket.send(JSON.stringify({ type: "command", command: reset }));
			expect(await second.next(frame => frame.type === "error")).toMatchObject({
				code: "read_only",
				commandId: reset.commandId,
			});
			expect(worker.commands.map(command => command.type)).toEqual(["sidechat.history"]);
		} finally {
			first.close();
			second.close();
		}
	});
});

test("read-only windows may issue workspace reads but no mutation; takeover restores control", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const first = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const second = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const read: GuiCommand = {
			v: 1,
			commandId: "command-read",
			controllerId: "controller-read",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		};
		const mutation: GuiCommand = {
			v: 1,
			commandId: "command-mutation",
			controllerId: "controller-mutation",
			type: "sessions.new",
			target: { kind: "workspace", projectId: "project-1" },
		};
		try {
			expect((await first.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await second.next(frame => frame.type === "hello")).control).toBe(false);

			// A project read is allowed from the read-only window and still runs
			// through the worker's normal target/scope checks.
			second.socket.send(JSON.stringify({ type: "command", command: read }));
			expect((await second.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			expect(worker.commands).toHaveLength(1);

			second.socket.send(JSON.stringify({ type: "command", command: mutation }));
			expect(await second.next(frame => frame.type === "error")).toMatchObject({
				code: "read_only",
				commandId: mutation.commandId,
			});
			expect(worker.commands).toHaveLength(1);

			second.socket.send(JSON.stringify({ type: "takeControl" }));
			const controller = await second.next(frame => frame.type === "hello" && frame.control === true);
			expect((await first.next(frame => frame.type === "hello")).control).toBe(false);

			// Losing the lease does not revoke workspace reads, but it revokes
			// every mutation on the former controller.
			first.socket.send(JSON.stringify({ type: "command", command: { ...read, commandId: "command-read-2" } }));
			expect((await first.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			first.socket.send(JSON.stringify({ type: "command", command: { ...mutation, commandId: "mutation-2" } }));
			expect((await first.next(frame => frame.type === "error")).code).toBe("read_only");

			second.socket.send(JSON.stringify({ type: "command", command: { ...mutation, commandId: "mutation-3" } }));
			expect((await second.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			expect(worker.commands.map(command => command.type)).toEqual(["sessions.list", "sessions.list", "sessions.new"]);

			const terminal = {
				v: 1,
				type: "terminal.run",
				commandId: "stale-review",
				controllerId: "controller-mutation",
				target: {
					kind: "runtime",
					projectId: "project-1",
					presetId: "default",
					sessionId: "session-1",
					generation: 1,
				},
				command: "echo test",
				permissions: "manual",
				terminalRevision: 1,
				cwd: "/fixture",
				confirmed: true,
			} as const;
			second.socket.send(JSON.stringify({ type: "command", command: terminal, controlToken: "previous-lease" }));
			expect(await second.next(frame => frame.type === "error" || frame.type === "result")).toMatchObject({
				type: "error",
				code: "stale_control",
				commandId: terminal.commandId,
			});
			expect(worker.commands.some(item => item.type === "terminal.run")).toBe(false);
			second.socket.send(
				JSON.stringify({ type: "command", command: terminal, controlToken: controller.controlToken }),
			);
			expect((await second.next(frame => frame.type === "result")).result).toMatchObject({ ok: true });
			expect(worker.commands.at(-1)).toEqual(terminal);

			second.socket.send(JSON.stringify({ type: "command", command: { ...read, type: "unknown" } }));
			expect(await second.next(frame => frame.type === "error")).toMatchObject({
				code: "bad_command",
				commandId: read.commandId,
			});
		} finally {
			first.close();
			second.close();
		}
	});
});

test("every mutation and runtime command from a non-controller is rejected before execution", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const controller = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const readOnly = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const workspace = { kind: "workspace", projectId: "project-1" } as const;
		const runtime = {
			kind: "runtime",
			projectId: "project-1",
			presetId: "default",
			sessionId: "session-1",
			generation: 0,
		} as const;
		const rejected: GuiCommand[] = [
			{ v: 1, commandId: "m-1", controllerId: "c", type: "sessions.new", target: workspace },
			{
				v: 1,
				commandId: "m-2",
				controllerId: "c",
				type: "sessions.activate",
				target: workspace,
				session: { presetId: "default", sessionId: "session-1" },
			},
			{
				v: 1,
				commandId: "m-3",
				controllerId: "c",
				type: "sessions.organize",
				target: workspace,
				session: { presetId: "default", sessionId: "session-1" },
				action: { kind: "pin", pinned: true },
			},
			{ v: 1, commandId: "m-4", controllerId: "c", type: "resources.revoke", target: workspace, kind: "tool", key: "bash" },
			{
				v: 1,
				commandId: "m-5",
				controllerId: "c",
				type: "project.apply",
				target: workspace,
				expectedRevision: 0,
				command: { type: "create", title: "任务" },
			},
			{
				v: 1,
				commandId: "m-6",
				controllerId: "c",
				type: "ui.save",
				target: workspace,
				expectedRevision: 0,
				update: { drafts: [] },
			},
			{ v: 1, commandId: "m-7", controllerId: "c", type: "settings.read", target: workspace },
			{ v: 1, commandId: "m-8", controllerId: "c", type: "traces.list", target: workspace },
			{ v: 1, commandId: "m-9", controllerId: "c", type: "jobs.list", target: workspace },
			{ v: 1, commandId: "m-10", controllerId: "c", type: "workspaces.browse", target: workspace },
			{ v: 1, commandId: "m-11", controllerId: "c", type: "files.open", target: workspace, path: "a.txt" },
			{ v: 1, commandId: "m-12", controllerId: "c", type: "chat.submit", target: runtime, text: "hello" },
			{ v: 1, commandId: "m-13", controllerId: "c", type: "chat.stop", target: runtime },
			{ v: 1, commandId: "m-14", controllerId: "c", type: "permissions.set", target: runtime, mode: "full", confirmed: true },
			{ v: 1, commandId: "m-15", controllerId: "c", type: "goal.read", target: runtime },
			{ v: 1, commandId: "m-16", controllerId: "c", type: "personal.read", target: runtime },
			{ v: 1, commandId: "m-17", controllerId: "c", type: "presets.select", target: workspace, presetId: "default" },
		];
		try {
			expect((await controller.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await readOnly.next(frame => frame.type === "hello")).control).toBe(false);
			for (const command of rejected) {
				readOnly.socket.send(JSON.stringify({ type: "command", command }));
				expect(await readOnly.next(frame => frame.type === "error")).toMatchObject({
					code: "read_only",
					commandId: command.commandId,
				});
			}
			expect(worker.commands).toHaveLength(0);
		} finally {
			controller.close();
			readOnly.close();
		}
	});
});

test("only the whitelisted workspace reads pass the lease without changing the target project", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const controller = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const readOnly = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const target = { kind: "workspace", projectId: "project-1" } as const;
		const reads: GuiCommand[] = [
			{ v: 1, commandId: "r-1", controllerId: "c", type: "sessions.list", target },
			{
				v: 1,
				commandId: "r-2",
				controllerId: "c",
				type: "sessions.read",
				target,
				session: { presetId: "default", sessionId: "session-1" },
			},
			{ v: 1, commandId: "r-3", controllerId: "c", type: "sessions.search", target, query: "fixture" },
			{
				v: 1,
				commandId: "r-3b",
				controllerId: "c",
				type: "sessions.entry",
				target,
				session: { presetId: "default", sessionId: "session-1" },
				entryId: "12:text:0",
			},
			{ v: 1, commandId: "r-4", controllerId: "c", type: "resources.read", target },
			{ v: 1, commandId: "r-5", controllerId: "c", type: "project.read", target },
			{ v: 1, commandId: "r-6", controllerId: "c", type: "memory.read", target },
			{ v: 1, commandId: "r-7", controllerId: "c", type: "ui.read", target },
			{ v: 1, commandId: "r-8", controllerId: "c", type: "files.list", target },
			{ v: 1, commandId: "r-9", controllerId: "c", type: "files.preview", target, path: "a.txt" },
		];
		try {
			expect((await controller.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await readOnly.next(frame => frame.type === "hello")).control).toBe(false);
			for (const command of reads) {
				readOnly.socket.send(JSON.stringify({ type: "command", command }));
				expect((await readOnly.next(frame => frame.type === "result")).result).toMatchObject({
					commandId: command.commandId,
					ok: true,
				});
			}
			// The lease gate only checks the command type; the parsed target is
			// forwarded unchanged so the controller's own project/revision check
			// can reject a cross-project read with stale_scope (covered in
			// gui-controller.test.ts). The server must never rewrite the scope.
			readOnly.socket.send(
				JSON.stringify({
					type: "command",
					command: {
						v: 1,
						commandId: "r-other-project",
						controllerId: "c",
						type: "sessions.list",
						target: { kind: "workspace", projectId: "other-project" },
					},
				}),
			);
			expect((await readOnly.next(frame => frame.type === "result")).result).toMatchObject({
				commandId: "r-other-project",
				ok: true,
			});
			expect(worker.commands).toHaveLength(11);
			expect(worker.commands.at(-1)?.target).toEqual({ kind: "workspace", projectId: "other-project" });
		} finally {
			controller.close();
			readOnly.close();
		}
	});
});

test("answer frames from a non-controller window are still rejected", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const controller = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const readOnly = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const scope = {
			kind: "runtime" as const,
			projectId: "project-1",
			presetId: "default",
			sessionId: "session-1",
			generation: 0,
		};
		try {
			expect((await controller.next(frame => frame.type === "hello")).control).toBe(true);
			expect((await readOnly.next(frame => frame.type === "hello")).control).toBe(false);
			readOnly.socket.send(
				JSON.stringify({
					type: "answer",
					requestId: "interaction-1",
					scope,
					answer: { kind: "approval", decision: "deny" },
				}),
			);
			expect(await readOnly.next(frame => frame.type === "error")).toMatchObject({ code: "read_only" });
			expect(worker.answers).toHaveLength(0);
		} finally {
			controller.close();
			readOnly.close();
		}
	});
});

test("duplicate command ids execute once and replay the cached result", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command: GuiCommand = {
			v: 1,
			commandId: "command-dedupe",
			controllerId: "controller-dedupe",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		};
		try {
			await client.next(frame => frame.type === "hello");
			client.socket.send(JSON.stringify({ type: "command", command }));
			client.socket.send(JSON.stringify({ type: "command", command }));
			const first = await client.next(frame => frame.type === "result");
			const second = await client.next(frame => frame.type === "result");
			expect(first.result).toMatchObject({ commandId: "command-dedupe", ok: true });
			expect(second.result).toEqual(first.result);
			expect(worker.commands).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("large attachment reads are re-executed instead of cached server-side", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command: GuiCommand = {
			v: 1,
			commandId: "command-attachment",
			controllerId: "controller-attachment",
			type: "attachments.read",
			target: { kind: "workspace", projectId: "project-1" },
			session: { presetId: "legacy", sessionId: "session-1" },
			sourceId: "message-1",
			imageIndex: 0,
		};
		try {
			await client.next(frame => frame.type === "hello");
			client.socket.send(JSON.stringify({ type: "command", command }));
			client.socket.send(JSON.stringify({ type: "command", command }));
			const first = await client.next(frame => frame.type === "result");
			const second = await client.next(frame => frame.type === "result");
			expect((first.result as CommandResult).ok).toBe(true);
			expect((second.result as CommandResult).ok).toBe(true);
			expect(worker.commands).toHaveLength(2);
		} finally {
			client.close();
		}
	});
});

test("losing the control window cancels pending interactions", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const scope = {
			kind: "runtime" as const,
			projectId: "project-1",
			presetId: "legacy",
			sessionId: "session-1",
			generation: 0,
		};
		await client.next(frame => frame.type === "hello");
		worker.emit({
			v: 1,
			serverEpoch: "worker-epoch",
			seq: 1,
			target: scope,
			type: "interaction",
			payload: { requestId: "interaction-9", scope, kind: "approval", title: "允许？", createdAt: 1 },
		});
		await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "interaction");
		client.close();
		await Bun.sleep(200);
		expect(worker.cancelled).toContain("interaction-9");
	});
});

test("an authenticated window can mint a fresh one-shot ticket", async () => {
	await withServer(async server => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const unauthorized = await fetch(`http://127.0.0.1:${server.port}/api/ticket`, {
			method: "POST",
			headers: { origin: originOf(server) },
		});
		expect(unauthorized.status).toBe(401);
		const minted = await fetch(`http://127.0.0.1:${server.port}/api/ticket`, {
			method: "POST",
			headers: { authorization: `Bearer ${session.token}`, origin: originOf(server) },
		});
		expect(minted.status).toBe(200);
		const { ticket } = (await minted.json()) as { ticket: string };
		expect((await redeem(server, originOf(server), ticket)).status).toBe(200);
	});
});

test("the built workbench is served from the configured web root", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-web-"));
	await Bun.write(path.join(dir, "index.html"), "<html><body>workbench-shell</body></html>");
	await Bun.write(path.join(dir, "app-abc123.js"), "console.log('ok')");
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker, webRoot: dir });
	try {
		const page = await fetch(`http://127.0.0.1:${server.port}/`);
		expect(await page.text()).toContain("workbench-shell");
		const asset = await fetch(`http://127.0.0.1:${server.port}/app-abc123.js`);
		expect(asset.headers.get("content-type")).toContain("javascript");
		expect((await fetch(`http://127.0.0.1:${server.port}/missing.js`)).status).toBe(404);
	} finally {
		await server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("serves the in-memory workbench even when an older build exists on disk", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-stale-web-"));
	await Bun.write(path.join(dir, "index.html"), "old page");
	await Bun.write(path.join(dir, "old.js"), "old script");
	const index = '<script type="module" src="./fresh.js"></script>';
	const script = 'console.log("fresh script")';
	const webAssets = new Map([
		["index.html", new Blob([index], { type: "text/html" })],
		["fresh.js", new Blob([script], { type: "text/javascript" })],
	]);
	const server = await startGuiServer({ worker: new FakeWorker(), webRoot: dir, webAssets });
	try {
		const page = await fetch(server.url);
		expect(await page.text()).toBe(index);
		expect(page.headers.get("cache-control")).toBe("no-store");
		const asset = await fetch(new URL("fresh.js", server.url));
		expect(await asset.text()).toBe(script);
		expect(asset.headers.get("content-type")).toContain("text/javascript");
		expect((await fetch(new URL("old.js", server.url))).status).toBe(404);
	} finally {
		await server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("first login is available before the worker and resumes the same workbench after authorization", async () => {
	const worker = new FakeWorker();
	let authorizations = 0;
	let startups = 0;
	const server = await startGuiServer({
		modelLogin: {
			initialNotice: "请核对自定义模型服务中的凭据。",
			providers: [
				{
					id: "fixture",
					name: "Fixture Subscription",
					group: "subscription",
					description: "测试订阅",
					credential: "测试账号",
					enables: "测试模型",
				},
			],
			async signIn(provider, flow) {
				authorizations++;
				expect(provider).toBe("fixture");
				flow.onAuth({ url: "https://example.test/authorize" });
				expect(await flow.onPrompt({ message: "Authorization code", secret: true })).toBe("local-fixture-code");
				flow.onStored?.();
			},
			async startWorker() {
				if (++startups === 1) throw new Error("fixture worker boot failure");
				return worker;
			},
		},
	});
	const signIn = async () => {
		const response = await fetch(new URL("api/session", server.url), {
			method: "POST",
			headers: { "content-type": "application/json", origin: originOf(server) },
			body: JSON.stringify({ mode: "local" }),
		});
		return (await response.json()) as { token: string; modelLoginRequired?: boolean };
	};
	const request = (token: string, body: object, origin = originOf(server)) =>
		fetch(new URL("api/model-login", server.url), {
			method: "POST",
			headers: { "content-type": "application/json", origin, authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
		});
	try {
		const first = await signIn();
		const second = await signIn();
		expect(first.modelLoginRequired).toBe(true);
		expect(await (await request(first.token, { action: "read" })).json()).toMatchObject({
			message: "请核对自定义模型服务中的凭据。",
		});
		const start = { action: "start", provider: "fixture" };
		expect((await request(first.token, start, "https://foreign.test")).status).toBe(403);
		expect((await request("invalid", start)).status).toBe(401);
		const response = await request(first.token, start);
		expect(response.status).toBe(200);
		const login = (await response.json()) as { url: string; prompt: { id: string; secret: boolean } };
		expect(login.url).toBe("https://example.test/authorize");
		expect(login.prompt.secret).toBe(true);
		const answer = { action: "answer", id: login.prompt.id, value: "local-fixture-code" };
		expect((await request(second.token, answer)).status).toBe(409);
		const progress = await request(second.token, { action: "read" });
		expect(await progress.text()).not.toContain("example.test");
		expect((await request(first.token, answer)).status).toBe(200);
		const retryView = (await (await request(first.token, { action: "read" })).json()) as { canRetry: boolean };
		expect(retryView.canRetry).toBe(true);
		expect((await request(first.token, { action: "retry" })).status).toBe(200);
		const connected = await signIn();
		expect(connected.modelLoginRequired).toBeFalsy();
		expect(authorizations).toBe(1);
		expect(startups).toBe(2);
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", connected.token]);
		client.close();
	} finally {
		await server.stop();
	}
});

test("a running workbench adds a provider, logs out with confirmation and keeps state after a cancel", async () => {
	const worker = new FakeWorker();
	const providers = [
		{
			id: "fixture-a",
			name: "Fixture 订阅",
			group: "subscription" as const,
			description: "测试订阅",
			credential: "测试账号",
			enables: "测试模型",
			connected: true,
			account: "fixture@example.test",
		},
		{
			id: "fixture-b",
			name: "Fixture API",
			group: "api-key" as const,
			description: "测试 API",
			credential: "测试密钥",
			enables: "测试模型",
		},
	];
	let signIns = 0;
	let providerReloads = 0;
	let blockLogin = false;
	let failNext = false;
	const server = await startGuiServer({
		worker,
		modelLogin: {
			providers,
			async signIn(provider, flow) {
				signIns++;
				expect(provider).toBe("fixture-b");
				if (failNext) {
					failNext = false;
					throw new Error("fixture provider rejected the authorization");
				}
				if (blockLogin) await flow.onPrompt({ message: "Fixture code", secret: true });
				flow.onStored?.();
			},
			async startWorker() {
				throw new Error("the worker is already running");
			},
			async reloadProviders() {
				providerReloads++;
				return providers;
			},
		},
	});
	const signIn = async () => {
		const response = await fetch(new URL("api/session", server.url), {
			method: "POST",
			headers: { "content-type": "application/json", origin: originOf(server) },
			body: JSON.stringify({ mode: "local" }),
		});
		return (await response.json()) as { token: string; modelLoginRequired?: boolean };
	};
	const request = (token: string, body: object, control?: string) =>
		fetch(new URL("api/model-login", server.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: originOf(server),
				authorization: `Bearer ${token}`,
				...(control ? { "x-z9t-control": control } : {}),
			},
			body: JSON.stringify(body),
		});
	let client: SocketClient | undefined;
	try {
		const { token } = await signIn();
		client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		const hello = await client.next(frame => frame.type === "hello");
		expect(typeof hello.controlToken).toBe("string");
		const controlToken = hello.controlToken as string;
		expect(controlToken.length).toBeGreaterThan(0);

		// A second authenticated page is not the controller: every manage
		// mutation and the refresh path are rejected until it takes over.
		const second = await signIn();
		expect((await request(second.token, { action: "read", manage: true })).status).toBe(403);
		expect((await request(second.token, { action: "start", provider: "fixture-b", manage: true })).status).toBe(403);
		expect((await request(second.token, { action: "logout", provider: "fixture-b" })).status).toBe(403);
		expect((await request(second.token, { action: "refresh" })).status).toBe(403);
		// Each browser session/reconnect re-reads connected/account labels.
		expect(providerReloads).toBeGreaterThanOrEqual(2);

		const choose = await request(token, { action: "read", manage: true }, controlToken);
		const chooseBody = (await choose.json()) as {
			status: string;
			providers: { id: string; group: string; account?: string; description: string; credential: string }[];
		};
		expect(chooseBody.status).toBe("choose");
		expect(chooseBody.providers.map(provider => provider.group)).toEqual(["subscription", "api-key"]);
		expect(chooseBody.providers[0]?.description).toContain("测试");
		expect(chooseBody.providers[0]?.credential).toContain("测试");
		expect(JSON.stringify(chooseBody)).not.toContain("token");
		expect(JSON.stringify(chooseBody)).not.toContain("secret");

		// A failed login keeps the chosen provider visible and can be retried.
		failNext = true;
		expect(
			(await request(token, { action: "start", provider: "fixture-b", manage: true }, controlToken)).status,
		).toBe(200);
		await Bun.sleep(20);
		const failed = (await (await request(token, { action: "read", manage: true }, controlToken)).json()) as {
			status: string;
			provider?: string;
			message?: string;
		};
		expect(failed.status).toBe("choose");
		expect(failed.provider).toBe("fixture-b");
		expect(failed.message).toContain("fixture provider rejected");

		// Add a second provider: the running worker refreshes instead of restarting.
		const started = (await (
			await request(token, { action: "start", provider: "fixture-b", manage: true }, controlToken)
		).json()) as {
			completed?: boolean;
		};
		const completed = started.completed
			? started
			: ((await (await request(token, { action: "read", manage: true }, controlToken)).json()) as {
					completed?: boolean;
					status: string;
				});
		expect(completed.completed).toBe(true);
		expect(worker.refreshCalls).toEqual([undefined]);
		expect(signIns).toBe(2);

		// Log out the current provider after confirmation, and serialize a
		// concurrent login until the destructive operation settles.
		const logoutGate = new HostGate();
		worker.logoutGate = logoutGate;
		try {
			const logoutPending = request(token, { action: "logout", provider: "fixture-b" }, controlToken).then(
				response => response.json(),
			);
			await logoutGate.entered;
			expect(
				(await request(token, { action: "start", provider: "fixture-b", manage: true }, controlToken)).status,
			).toBe(409);
			expect(signIns).toBe(2);
			logoutGate.release();
			const logout = (await logoutPending) as { message: string };
			expect(logout.message).toContain("已退出");
		} finally {
			logoutGate.release();
			worker.logoutGate = undefined;
		}
		expect(worker.logoutCalls).toEqual(["fixture-b"]);
		expect(signIns).toBe(2);
		// Account changes never issue draft, preset or session mutations.
		expect(worker.commands).toEqual([]);

		// The explicit refresh action re-reads worker models after external CLI changes.
		const beforeRefresh = providerReloads;
		const refreshed = (await (await request(token, { action: "refresh" }, controlToken)).json()) as {
			message: string;
		};
		expect(refreshed.message).toContain("已重新读取");
		expect(worker.refreshCalls).toEqual([undefined, undefined]);
		expect(providerReloads).toBe(beforeRefresh + 1);

		// Cancelling a login leaves the previous account state intact.
		blockLogin = true;
		const cancelStart = (
			await (await request(token, { action: "start", provider: "fixture-b", manage: true }, controlToken)).json()
		) as {
			status: string;
			prompt: { id: string };
		};
		expect(cancelStart.status).toBe("waiting");
		expect(cancelStart.prompt.id.length).toBeGreaterThan(0);
		expect((await request(token, { action: "cancel" })).status).toBe(200);
		await Bun.sleep(20);
		const afterCancel = (await (await request(token, { action: "read", manage: true }, controlToken)).json()) as {
			completed?: boolean;
			status: string;
		};
		expect(afterCancel.completed).toBeUndefined();
		expect(afterCancel.status).toBe("choose");
		expect(worker.refreshCalls).toEqual([undefined, undefined]);
	} finally {
		client?.close();
		await server.stop();
	}
});

test("closing an add-provider dialog consumes a completed login before the next dialog opens", async () => {
	const providers: ModelProviderWire[] = [
		{
			id: "fixture-a",
			name: "Fixture 订阅",
			group: "subscription",
			description: "测试订阅",
			credential: "测试账号",
			enables: "测试模型",
		},
	];
	const login = new GuiModelLogin(
		{
			providers,
			async signIn(_provider, flow) {
				flow.onStored?.();
			},
			async reloadProviders() {
				return providers;
			},
			running: () => true,
		},
		async () => {},
	);
	await login.request("owner", { action: "start", provider: "fixture-a", manage: true });
	await Bun.sleep(20);
	// The dialog closes before polling the one-shot `completed` marker.
	expect((await login.request("owner", { action: "cancel" })).status).toBe(200);
	const next = await login.request("owner", { action: "read", manage: true });
	expect(next.status).toBe(200);
	expect((next.body as { completed?: boolean }).completed).toBeUndefined();

	// A later real login still reports completion normally.
	await login.request("owner", { action: "start", provider: "fixture-a", manage: true });
	await Bun.sleep(20);
	const completed = await login.request("owner", { action: "read", manage: true });
	expect((completed.body as { completed?: boolean }).completed).toBe(true);
});

test("a reconnect and the explicit refresh action pick up external CLI credential changes", async () => {
	const worker = new FakeWorker();
	let externalConnected = false;
	let reloads = 0;
	const providers: ModelProviderWire[] = [
		{
			id: "fixture-a",
			name: "Fixture 订阅",
			group: "subscription" as const,
			description: "测试订阅",
			credential: "测试账号",
			enables: "测试模型",
		},
		{
			id: "fixture-b",
			name: "Fixture API",
			group: "api-key" as const,
			description: "测试 API",
			credential: "测试密钥",
			enables: "测试模型",
		},
	];
	const server = await startGuiServer({
		worker,
		modelLogin: {
			providers,
			async signIn() {},
			async startWorker() {
				throw new Error("the worker is already running");
			},
			async reloadProviders() {
				reloads++;
				const target = providers[1]!;
				if (externalConnected) {
					target.connected = true;
					target.account = "cli@example.test";
				}
				return providers;
			},
		},
	});
	const signIn = async () => {
		const response = await fetch(new URL("api/session", server.url), {
			method: "POST",
			headers: { "content-type": "application/json", origin: originOf(server) },
			body: JSON.stringify({ mode: "local" }),
		});
		return (await response.json()) as { token: string };
	};
	const request = (token: string, body: object, control: string) =>
		fetch(new URL("api/model-login", server.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: originOf(server),
				authorization: `Bearer ${token}`,
				"x-z9t-control": control,
			},
			body: JSON.stringify(body),
		});
	let client: SocketClient | undefined;
	try {
		const { token } = await signIn();
		client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		const hello = await client.next(frame => frame.type === "hello");
		const controlToken = hello.controlToken as string;
		expect(reloads).toBe(1);

		externalConnected = true;
		await signIn();
		expect(reloads).toBe(2);
		const view = (await (await request(token, { action: "read", manage: true }, controlToken)).json()) as {
			providers: { id: string; connected?: boolean; account?: string }[];
		};
		const external = view.providers.find(provider => provider.id === "fixture-b");
		expect(external?.connected).toBe(true);
		expect(external?.account).toBe("cli@example.test");

		const beforeRefresh = reloads;
		expect((await request(token, { action: "refresh" }, controlToken)).status).toBe(200);
		expect(worker.refreshCalls).toEqual([undefined]);
		expect(reloads).toBe(beforeRefresh + 1);

		// A refresh in flight blocks logout until it settles.
		const refreshGate = new HostGate();
		worker.refreshGate = refreshGate;
		try {
			const pendingRefresh = request(token, { action: "refresh" }, controlToken).then(
				response => response.status,
			);
			await refreshGate.entered;
			expect((await request(token, { action: "logout", provider: "fixture-b" }, controlToken)).status).toBe(409);
			expect(worker.logoutCalls).toEqual([]);
			refreshGate.release();
			expect(await pendingRefresh).toBe(200);
		} finally {
			refreshGate.release();
			worker.refreshGate = undefined;
		}
		expect(worker.refreshCalls).toEqual([undefined, undefined]);
		expect(worker.logoutCalls).toEqual([]);
	} finally {
		client?.close();
		await server.stop();
	}
});

test("the control nonce rotates on takeover and is cleared when the controller closes", async () => {
	const worker = new FakeWorker();
	const providers: ModelProviderWire[] = [
		{
			id: "fixture-a",
			name: "Fixture 订阅",
			group: "subscription",
			description: "测试订阅",
			credential: "测试账号",
			enables: "测试模型",
		},
	];
	const server = await startGuiServer({
		worker,
		modelLogin: {
			providers,
			async signIn(_provider, flow) {
				await flow.onPrompt({ message: "second step", secret: true });
			},
			async startWorker() {
				throw new Error("the worker is already running");
			},
			async reloadProviders() {
				return providers;
			},
		},
	});
	const signIn = async () => {
		const response = await fetch(new URL("api/session", server.url), {
			method: "POST",
			headers: { "content-type": "application/json", origin: originOf(server) },
			body: JSON.stringify({ mode: "local" }),
		});
		return (await response.json()) as { token: string };
	};
	const manage = (token: string, control: string, action = "read") =>
		fetch(new URL("api/model-login", server.url), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				origin: originOf(server),
				authorization: `Bearer ${token}`,
				"x-z9t-control": control,
			},
			body: JSON.stringify({ action, manage: true, provider: "fixture-a" }),
		});
	let first: SocketClient | undefined;
	let second: SocketClient | undefined;
	let third: SocketClient | undefined;
	try {
		const one = await signIn();
		first = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", one.token]);
		const firstHello = await first.next(frame => frame.type === "hello");
		const firstToken = firstHello.controlToken as string;
		expect((await manage(one.token, firstToken)).status).toBe(200);

		expect((await manage(one.token, firstToken, "start")).status).toBe(200);
		const two = await signIn();
		second = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", two.token]);
		second.socket.send(JSON.stringify({ type: "takeControl" }));
		const secondHello = await second.next(frame => frame.type === "hello" && frame.control === true);
		const secondToken = secondHello.controlToken as string;
		expect(secondToken).not.toBe(firstToken);
		expect((await manage(one.token, firstToken)).status).toBe(403);
		expect((await manage(one.token, secondToken)).status).toBe(200);

		expect((await manage(two.token, secondToken, "start")).status).toBe(200);
		expect((await manage(one.token, firstToken, "cancel")).status).toBe(403);
		expect(await (await manage(two.token, secondToken)).json()).toMatchObject({ status: "waiting" });
		second.close();
		await Bun.sleep(50);
		// The closed controller leaves no nonce behind.
		expect((await manage(one.token, secondToken)).status).toBe(403);

		// A new controller gets a fresh nonce; the old one stays invalid.
		third = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", one.token]);
		const thirdHello = await third.next(frame => frame.type === "hello" && frame.control === true);
		const thirdToken = thirdHello.controlToken as string;
		expect(thirdToken).not.toBe(secondToken);
		expect((await manage(one.token, secondToken)).status).toBe(403);
		expect(await (await manage(one.token, thirdToken)).json()).toMatchObject({ status: "choose" });
		expect((await manage(one.token, thirdToken, "start")).status).toBe(200);
	} finally {
		first?.close();
		second?.close();
		third?.close();
		await server.stop();
	}
});

test("an unbuilt workbench gives the user the command to prepare the frontend", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-empty-"));
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker, webRoot: dir });
	try {
		const page = await (await fetch(`http://127.0.0.1:${server.port}/`)).text();
		expect(page).toContain("bun run z9t:prepare");
	} finally {
		await server.stop();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("concurrent re-snapshots deliver a flooding event log without gaps or duplicates", async () => {
	await withServer(async (server, worker) => {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const clients: SocketClient[] = [];
		try {
			for (let i = 0; i < 3; i++) {
				const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
				await client.next(frame => frame.type === "event");
				clients.push(client);
			}
			// Every socket is connected and past its opening snapshot. The three
			// re-snapshots now overlap: each one's hook publishes an event while
			// later sockets have not entered their own snapshot window yet, so the
			// flood must reach each client exactly once through broadcast + replay.
			worker.snapshotDelayMs = 60;
			let flood = 0;
			worker.snapshotHook = () => worker.emit(noticeEvent(`during-${++flood}`));
			for (const client of clients) client.socket.send(JSON.stringify({ type: "resume", cursor: 999_999 }));
			for (const client of clients) {
				const events: GuiEvent[] = [];
				for (let i = 0; i < 4; i++)
					events.push((await client.next(frame => frame.type === "event")).event as GuiEvent);
				const snapshots = events.filter(event => event.type === "snapshot");
				expect(snapshots).toHaveLength(1);
				expect(
					events
						.filter(event => event.type === "notice")
						.map(event => event.payload.message)
						.sort(),
				).toEqual(["during-1", "during-2", "during-3"]);
			}
		} finally {
			for (const client of clients) client.close();
		}
	});
});

test("a resume that would need its own snapshot defers to the opening snapshot in flight", async () => {
	await withServer(async (server, worker) => {
		worker.snapshotDelayMs = 50;
		let snapshots = 0;
		worker.snapshotHook = () => snapshots++;
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			// The opening snapshot is still being built. Both resumes arrive while
			// this socket is inside snapshotSockets: one that would itself need a
			// snapshot must not build a second one, and a replayable one must not
			// emit anything ahead of the opening snapshot frame.
			client.socket.send(JSON.stringify({ type: "resume", cursor: 999_999 }));
			client.socket.send(JSON.stringify({ type: "resume", cursor: 0 }));
			const first = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(first.type).toBe("snapshot");
			worker.emit(noticeEvent("after"));
			const second = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(second.type).toBe("notice");
			expect(second.payload).toEqual({ level: "info", message: "after" });
			expect(snapshots).toBe(1);
		} finally {
			client.close();
		}
	});
});

test("an epoch reset during the opening snapshot retries once under the new epoch", async () => {
	await withServer(async (server, worker) => {
		let snapshots = 0;
		worker.snapshotHook = () => {
			snapshots++;
			if (snapshots === 1) server.events.reset("epoch-2");
		};
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const snapshotFrame = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(snapshots).toBe(2);
			expect(snapshotFrame.serverEpoch).toBe("epoch-2");
			expect(snapshotFrame.seq).toBe(0);
			worker.emit(noticeEvent("after-reset"));
			const next = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			expect(next.serverEpoch).toBe("epoch-2");
			expect(next.seq).toBe(1);
		} finally {
			client.close();
		}
	});
});

test("the command result cache evicts the oldest entry beyond 128 and re-executes it", async () => {
	await withServer(async (server, worker) => {
		const session = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", session.token]);
		const command = (id: string): GuiCommand => ({
			v: 1,
			commandId: id,
			controllerId: "cache-window",
			type: "sessions.list",
			target: { kind: "workspace", projectId: "project-1" },
		});
		try {
			await client.next(frame => frame.type === "event");
			for (let i = 0; i < 129; i++)
				client.socket.send(JSON.stringify({ type: "command", command: command(`cache-${i}`) }));
			for (let i = 0; i < 129; i++)
				await client.next(
					frame => frame.type === "result" && (frame.result as CommandResult).commandId === `cache-${i}`,
				);
			expect(worker.commands).toHaveLength(129);

			client.socket.send(JSON.stringify({ type: "command", command: command("cache-0") }));
			await client.next(frame => frame.type === "result" && (frame.result as CommandResult).commandId === "cache-0");
			expect(worker.commands.filter(item => item.commandId === "cache-0")).toHaveLength(2);

			client.socket.send(JSON.stringify({ type: "command", command: command("cache-128") }));
			await client.next(
				frame => frame.type === "result" && (frame.result as CommandResult).commandId === "cache-128",
			);
			expect(worker.commands.filter(item => item.commandId === "cache-128")).toHaveLength(1);
		} finally {
			client.close();
		}
	});
});

test("a supervising worker's recovery resets the epoch and re-snapshots connected sockets", async () => {
	const inner = new FakeWorker();
	const worker = new RecoverableWorker(inner);
	const server = await startGuiServer({ worker });
	try {
		const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
		const client = await connect(`ws://127.0.0.1:${server.port}/ws`, ["gui.v1", token]);
		try {
			const initial = (await client.next(frame => frame.type === "event")).event as GuiEvent;
			expect(initial.type).toBe("snapshot");
			const firstEpoch = initial.serverEpoch;
			worker.recover({
				workspace: { kind: "workspace", projectId: "project-1" },
				runtime: { kind: "runtime", projectId: "project-1", presetId: "legacy", sessionId: "s9", generation: 4 },
			});
			const notice = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			const fresh = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "snapshot")
			).event as GuiEvent;
			expect(notice.serverEpoch).not.toBe(firstEpoch);
			expect(notice.seq).toBe(1);
			expect((notice.payload as { message: string }).message).toContain("已重新启动");
			expect(fresh.serverEpoch).toBe(notice.serverEpoch);
			// A subsequent broadcast rides the new epoch with a continuing cursor.
			inner.emit(noticeEvent("after-recovery"));
			const after = (
				await client.next(frame => frame.type === "event" && (frame.event as GuiEvent).type === "notice")
			).event as GuiEvent;
			expect(after.serverEpoch).toBe(notice.serverEpoch);
			expect(after.seq).toBe(2);
		} finally {
			client.close();
		}
	} finally {
		await server.stop();
	}
});

test("custom connections reject forged leases and can be listed only by the controlling workbench", async () => {
	const worker = new FakeWorker();
	const server = await startGuiServer({ worker, connections: async () => ({ mode: "native" }) });
	const { token } = (await (await redeem(server, originOf(server))).json()) as { token: string };
	const client = await connect("ws://127.0.0.1:" + server.port + "/ws", ["gui.v1", token]);
	try {
		const hello = await client.next(frame => frame.type === "hello");
		const call = (control: string, origin = originOf(server)) =>
			fetch(new URL("/api/connections", server.url), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					origin,
					authorization: "Bearer " + token,
					"x-z9t-control": control,
				},
				body: JSON.stringify({ action: "read" }),
			});
		expect((await call("fake")).status).toBe(403);
		expect((await call(String(hello.controlToken), "https://foreign.test")).status).toBe(403);
		expect(await (await call(String(hello.controlToken))).json()).toEqual({ mode: "native" });
	} finally {
		client.close();
		await server.stop();
	}
});
