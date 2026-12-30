import type { ServerWebSocket } from "bun";
import * as path from "node:path";
import type {
	CommandResult,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	ModelLogoutResultWire,
	RuntimeScope,
} from "@z9t/workflow-ui-protocol";
import { parseGuiAnswerFrame, parseGuiCommand } from "@z9t/workflow-ui-protocol";
import { GuiAuth, tokenFromProtocols } from "./auth";
import { GuiEventStream, type StreamedEvent } from "./event-stream";
import type { WorkerScopeInfo } from "./worker-protocol";
import { GuiModelLogin, type GuiModelLoginOptions } from "./model-login";
import { isReadOnlyCommand } from "./read-policy";

/** The transport-facing subset of the worker; the real client and tests both implement it. */
export interface GuiWorkerHandle {
	snapshot(): Promise<GuiSnapshot>;
	execute(command: GuiCommand): Promise<CommandResult>;
	/** Re-read externally written credentials and rebuild the model list. */
	refreshModels?(provider?: string): Promise<void>;
	/** Remove stored credentials for one provider, switching away when needed. */
	logoutProvider?(provider: string): Promise<ModelLogoutResultWire>;
	answerInteraction(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): void;
	cancelInteraction(requestId: string): void;
	onEvent(listener: (event: GuiEvent) => void): () => void;
	close(): Promise<void>;
	/** A supervising worker reports a replacement child here for epoch resets and re-snapshots. */
	onRecovered?(listener: (scope: WorkerScopeInfo) => void): () => void;
}

export interface GuiServerOptions {
	worker?: GuiWorkerHandle;
	connections?(request: unknown): Promise<unknown>;
	modelLogin?: GuiModelLoginOptions & { startWorker(): Promise<GuiWorkerHandle> };
	port?: number;
	ticketTtlMs?: number;
	title?: string;
	/** Prebuilt workbench directory, used when no in-memory assets are supplied. */
	webRoot?: string;
	webAssets?: ReadonlyMap<string, Blob>;
}

export interface GuiServer {
	url: string;
	port: number;
	ticket: string;
	auth: GuiAuth;
	events: GuiEventStream;
	stop(): Promise<void>;
}

type ClientMessage =
	| { type: "command"; command: unknown; controlToken?: string }
	| { type: "resume"; cursor: unknown; epoch?: unknown }
	| { type: "answer"; requestId: unknown; answer: unknown; scope?: unknown }
	| { type: "takeControl" };

interface SocketData {
	token: string;
	control: boolean;
	resume?: { epoch: string; cursor: number };
}

function missingBuildPage(title: string): string {
	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, "Segoe UI", sans-serif; }
body { margin: 0; padding: 2rem; max-width: 46rem; }
h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
p { color: #666; line-height: 1.5; }
</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>工作台前端尚未构建。请在源码目录运行 <code>bun run z9t:prepare</code>，然后重启工作台。</p>
</body>
</html>
`;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			default:
				return character === '"' ? "&quot;" : "&#39;";
		}
	});
}

function bearer(req: Request): string | undefined {
	const header = req.headers.get("authorization");
	return header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
}

/** Large binary/text payloads stay out of the result cache to bound server memory. */
const UNCACHED_RESULT_COMMANDS = new Set([
	"attachments.read",
	"files.preview",
	"chat.paused.read",
	"plan.read",
	"project.review.history",
	"jobs.output",
]);

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".ico": "image/x-icon",
	".map": "application/json; charset=utf-8",
	".woff2": "font/woff2",
};

/**
 * Defence in depth for a page that renders server strings as HTML: scripts and
 * connections stay same-origin (plus the loopback WebSocket), and the shell may
 * never be framed by another site.
 */
const SECURITY_HEADERS: Record<string, string> = {
	// Bun inlines the bundled Material Symbols font into the local CSS.
	"content-security-policy":
		"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; frame-src http://127.0.0.1:* http://localhost:* https://localhost:* https://127.0.0.1:*; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
};

export async function startGuiServer(options: GuiServerOptions): Promise<GuiServer> {
	const webRoot = path.resolve(options.webRoot ?? path.join(import.meta.dir, "../../../workflow-web/dist"));
	const webIndex = path.join(webRoot, "index.html");
	const webAssets = options.webAssets;
	const hasWeb = webAssets?.has("index.html") ?? (await Bun.file(webIndex).exists());

	const auth = new GuiAuth();
	const ticket = auth.issueTicket(options.ticketTtlMs);
	const events = new GuiEventStream(Bun.randomUUIDv7());
	const title = options.title ?? "z9t";
	const pendingInteractions = new Set<string>();
	let worker: GuiWorkerHandle | undefined;
	let unsubscribeWorker: (() => void) | undefined;
	let unsubscribeRecovered: (() => void) | undefined;
	let stopping = false;
	function attachWorker(next: GuiWorkerHandle): void {
		worker = next;
		unsubscribeWorker = next.onEvent(event => {
			if (event.type === "interaction") pendingInteractions.add(event.payload.requestId);
			else if (event.type === "interaction.settled") pendingInteractions.delete(event.payload.requestId);
			events.publish(event);
		});
		// A worker replacement resets the event cursor and pending interactions.
		unsubscribeRecovered = next.onRecovered?.(scope => {
			pendingInteractions.clear();
			events.reset(Bun.randomUUIDv7());
			events.publish({
				v: 1,
				serverEpoch: "worker",
				seq: 0,
				target: scope.workspace,
				type: "notice",
				payload: { level: "info", message: "GUI worker 已重新启动，会话状态已重建。" },
			});
			for (const socket of sockets) void sendSnapshot(socket);
		});
	}
	function sessionWorker(): GuiWorkerHandle {
		if (!worker) throw new Error("请先登录模型供应商。");
		return worker;
	}
	const loginOptions = options.modelLogin;
	const modelLogin =
		loginOptions &&
		new GuiModelLogin(
			{
				initialNotice: loginOptions.initialNotice,
				get providers() {
					return loginOptions.providers;
				},
				signIn: (provider, flow) => loginOptions.signIn(provider, flow),
				...(loginOptions.reloadProviders
					? { reloadProviders: () => loginOptions.reloadProviders!() }
					: {}),
				running: () => worker !== undefined,
				async refresh() {
					if (!worker?.refreshModels)
						throw new Error("当前工作进程不支持重新读取模型；请重启工作台后再试。");
					await worker.refreshModels();
					await resnapshot();
				},
				async signOut(provider) {
					if (!worker?.logoutProvider)
						throw new Error("当前工作进程不支持在工作台退出账号；请在终端运行 /logout，然后重启工作台。");
					const result = await worker.logoutProvider(provider);
					await resnapshot();
					return result;
				},
			},
			async () => {
				if (worker) {
					if (!worker.refreshModels)
						throw new Error("当前工作进程不支持刷新模型列表；请重启工作台后再试。");
					await worker.refreshModels();
					await resnapshot();
					return;
				}
				const next = await loginOptions.startWorker();
				if (stopping) {
					await next.close();
					throw new Error("工作台正在关闭。");
				}
				attachWorker(next);
			},
		);
	const json = (body: unknown, status = 200): Response =>
		Response.json(body, { status, headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });

	const staticFile = async (urlPath: string): Promise<Response> => {
		const relative = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath.replace(/^\/+/, ""));
		const candidate = path.resolve(webRoot, relative);
		if (candidate !== webRoot && !candidate.startsWith(webRoot + path.sep))
			return new Response("forbidden", { status: 403 });
		const diskFile = webAssets ? undefined : Bun.file(candidate);
		const file =
			webAssets?.get(path.normalize(relative)) ?? (diskFile && (await diskFile.exists()) ? diskFile : undefined);
		if (!file) return new Response("not found", { status: 404 });
		const type = webAssets ? file.type : CONTENT_TYPES[path.extname(candidate).toLowerCase()];
		return new Response(file, {
			headers: {
				"content-type": type || "application/octet-stream",
				"cache-control": "no-store",
				...SECURITY_HEADERS,
			},
		});
	};
	const pageResponse = (): Promise<Response> | Response =>
		hasWeb
			? staticFile("/")
			: new Response(missingBuildPage(title), {
					headers: {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store",
						...SECURITY_HEADERS,
					},
				});

	const sockets = new Set<ServerWebSocket<SocketData>>();
	let controller: ServerWebSocket<SocketData> | undefined;
	/** Rotated on every control transfer; HTTP account mutations must present it. */
	let controlToken: string | undefined;
	const commandResults = new Map<string, CommandResult>();
	const inFlightCommands = new Map<string, Promise<CommandResult>>();
	const snapshotSockets = new Set<ServerWebSocket<SocketData>>();
	const sendHello = (socket: ServerWebSocket<SocketData>): void => {
		sendFrame(
			socket,
			JSON.stringify({
				type: "hello",
				epoch: events.epoch,
				cursor: events.cursor,
				control: socket.data.control,
				...(socket.data.control && controlToken ? { controlToken } : {}),
			}),
		);
	};
	const takeControl = (socket: ServerWebSocket<SocketData>): void => {
		const previous = controller;
		if (previous && previous !== socket) modelLogin?.cancelWaitingManagement();
		for (const other of sockets) other.data.control = other === socket;
		controller = socket;
		controlToken = Bun.randomUUIDv7();
		if (previous && previous !== socket) sendHello(previous);
	};
	const wsError = (socket: ServerWebSocket<SocketData>, code: string, message: string, commandId?: string): void => {
		socket.send(JSON.stringify({ type: "error", code, message, commandId }));
	};
	/** Remove a dead socket without waiting for the close callback, including its lease. */
	const dropSocket = (socket: ServerWebSocket<SocketData>): void => {
		sockets.delete(socket);
		const wasController = controller === socket;
		socket.data.control = false;
		if (!wasController) return;
		modelLogin?.cancelWaitingManagement();
		controller = undefined;
		controlToken = undefined;
		// Mirror close(): a vanished controller must not leave approvals actionable.
		for (const requestId of pendingInteractions) {
			try {
				sessionWorker().cancelInteraction(requestId);
			} catch {
				// Already settled; cancellation is best effort.
			}
		}
		pendingInteractions.clear();
	};
	const broadcast = (entry: StreamedEvent): void => {
		const frame = JSON.stringify({ type: "event", event: entry.event });
		for (const socket of sockets) {
			if (snapshotSockets.has(socket)) continue;
			try {
				sendFrame(socket, frame);
			} catch {
				dropSocket(socket);
			}
		}
	};
	const unsubscribeStream = events.subscribe(broadcast);

	/**
	 * Captures a snapshot and the event window it covers. Events published while
	 * the worker builds the snapshot are buffered and replayed after the snapshot
	 * frame; the cursor points at the last event before capture so the client
	 * applies that replay instead of silently dropping it.
	 */
	const sendSnapshot = async (socket: ServerWebSocket<SocketData>): Promise<void> => {
		if (snapshotSockets.has(socket)) return;
		snapshotSockets.add(socket);
		let recovered = false;
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				const cursor = events.cursor;
				const epoch = events.epoch;
				let snapshot: GuiSnapshot;
				try {
					snapshot = await sessionWorker().snapshot();
				} catch (error) {
					// A validation failure has already cancelled the invalid prompt;
					// retry once instead of tearing down the browser connection.
					if (attempt === 0) {
						recovered = true;
						continue;
					}
					throw error;
				}
				if (!sockets.has(socket)) return;
				if (epoch !== events.epoch) {
					recovered = true;
					continue;
				}
				const replay = events.resume(cursor);
				if (replay.kind !== "events") {
					recovered = true;
					continue;
				}
				if (sendEvent(socket, events.snapshotEvent(snapshot, cursor)))
					for (const item of replay.events) if (!sendEvent(socket, item)) break;
				if (recovered)
					wsError(
						socket,
						"snapshot_retry",
						"快照校验失败，已自动重试；请核对当前审批与界面状态。",
					);
				return;
			}
			throw new Error("快照期间事件过多，请重新连接");
		} finally {
			snapshotSockets.delete(socket);
		}
	};
	/** Re-send snapshots after an account change so every open page sees the new model list. */
	const resnapshot = async (): Promise<void> => {
		await Promise.all([...sockets].map(socket => sendSnapshot(socket).catch(() => {})));
	};
	function sendFrame(socket: ServerWebSocket<SocketData>, frame: string): boolean {
		if (socket.send(frame) !== 0 && (socket.getBufferedAmount?.() ?? 0) <= 4_000_000) return true;
		socket.close(1013, "客户端处理过慢");
		return false;
	}
	function sendEvent(socket: ServerWebSocket<SocketData>, entry: StreamedEvent): boolean {
		return sendFrame(socket, JSON.stringify({ type: "event", event: entry.event }));
	}

	const openSession = async (req: Request, origin: string | null, host: string): Promise<Response> => {
		if (!auth.originAllowed(origin, actualPortNow())) return new Response("forbidden", { status: 403 });
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return json({ error: "bad_json" }, 400);
		}
		const record = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
		const direct = record.ticket === undefined && record.mode === "local";
		if (direct) {
			if (origin !== `http://${host.toLowerCase()}`) return new Response("forbidden", { status: 403 });
			const mediaType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
			if (mediaType !== "application/json") return json({ error: "unsupported_media_type" }, 415);
		}
		const credential = direct ? auth.issueCredential() : auth.redeemTicket(record.ticket);
		if (!credential) return json({ error: "invalid_ticket" }, 401);
		// A refresh/reconnect is the moment an external `z9t login`/`logout` can
		// become visible. Re-read connected/account labels before the new page
		// renders; the explicit refresh action separately reloads worker models.
		await modelLogin?.reloadCatalog();
		return json({
			token: credential.token,
			expiresAt: credential.expiresAt,
			epoch: events.epoch,
			cursor: events.cursor,
			...(!worker && modelLogin ? { modelLoginRequired: true } : {}),
		});
	};
	const handleModelLogin = async (
		req: Request,
		origin: string | null,
		host: string,
		connections = false,
	): Promise<Response> => {
		if (origin !== `http://${host.toLowerCase()}`) return new Response("forbidden", { status: 403 });
		const token = bearer(req);
		if (!token || !auth.authorize(token)) return json({ error: "页面连接已过期，请刷新。" }, 401);
		if (req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
			return json({ error: "需要 JSON 登录请求。" }, 415);
		const raw = await req.text();
		if (raw.length > 32_768) return json({ error: "登录输入过长。" }, 413);
		let body: unknown;
		try {
			body = JSON.parse(raw);
		} catch {
			return json({ error: "无效的登录请求。" }, 400);
		}
		if (connections) {
			if (!options.connections) return json({ error: "当前服务不支持管理连接。" }, 404);
			if (worker && (!controlToken || req.headers.get("x-z9t-control") !== controlToken))
				return json({ error: "请先接管工作台，再管理连接。" }, 403);
			try {
				return json(await options.connections(body));
			} catch (error) {
				return json({ error: error instanceof Error ? error.message : "操作未完成，请重新读取连接。" }, 400);
			}
		}
		if (!modelLogin) return json({ error: "无需首次登录。" }, 404);
		const request = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
		// First-login read/start/answer stay available before any control lease
		// exists. Manage-mode login, refresh and logout mutate the shared
		// credential store, so they require the current controller's token —
		// the same ownership rule `model.select` gets from the websocket lease.
		if (request.manage === true || request.action === "refresh" || request.action === "logout") {
			const presented = req.headers.get("x-z9t-control");
			if (!controlToken || presented !== controlToken)
				return json({ error: "需要先接管控制，才能在工作台管理供应商账号。" }, 403);
		}
		const result = await modelLogin.request(token, body);
		return json(result.body, result.status);
	};
	if (options.worker) attachWorker(options.worker);

	const port = options.port ?? 0;
	const actualPortNow = (): number => server.port ?? port;
	const server = Bun.serve<SocketData, never>({
		hostname: "127.0.0.1",
		port,
		fetch(req, bunServer) {
			const url = new URL(req.url);
			const host = req.headers.get("host");
			const origin = req.headers.get("origin");
			if (!host || !auth.hostAllowed(host, actualPortNow())) return new Response("forbidden", { status: 403 });
			if (url.pathname === "/ws") {
				if (origin && !auth.originAllowed(origin, actualPortNow()))
					return new Response("forbidden", { status: 403 });
				const token = tokenFromProtocols(req.headers.get("sec-websocket-protocol"));
				if (!auth.authorize(token)) return new Response("unauthorized", { status: 401 });
				if (!worker) return json({ error: "请先登录模型供应商。" }, 503);
				const epoch = url.searchParams.get("epoch");
				const cursor = url.searchParams.get("cursor");
				const upgraded = bunServer.upgrade(req, {
					data: {
						token: token!,
						control: false,
						...(epoch && cursor !== null ? { resume: { epoch, cursor: Number(cursor) } } : {}),
					},
					headers: { "sec-websocket-protocol": "gui.v1" },
				});
				return upgraded ? undefined : new Response("upgrade failed", { status: 500 });
			}
			if (url.pathname === "/healthz") return new Response("ok");
			if (url.pathname === "/api/session" && req.method === "POST") return openSession(req, origin, host);
			if (url.pathname === "/api/connections" && req.method === "POST")
				return handleModelLogin(req, origin, host, true);
			if (url.pathname === "/api/model-login" && req.method === "POST") return handleModelLogin(req, origin, host);
			if (url.pathname === "/api/ticket" && req.method === "POST") {
				if (!auth.authorize(bearer(req))) return json({ error: "unauthorized" }, 401);
				if (!auth.originAllowed(origin, actualPortNow())) return new Response("forbidden", { status: 403 });
				return json({ ticket: auth.issueTicket(options.ticketTtlMs) });
			}
			if (url.pathname === "/api/me" && req.method === "GET") {
				if (!auth.authorize(bearer(req))) return json({ error: "unauthorized" }, 401);
				return json({ epoch: events.epoch, cursor: events.cursor });
			}
			if (url.pathname === "/") return pageResponse();
			if (req.method === "GET" && hasWeb) return staticFile(url.pathname);
			return new Response("not found", { status: 404 });
		},
		websocket: {
			async open(socket) {
				sockets.add(socket);
				if (!controller) takeControl(socket);
				try {
					const resume = socket.data.resume;
					const replay = resume?.epoch === events.epoch ? events.resume(resume.cursor) : undefined;
					if (replay?.kind === "events") {
						for (const entry of replay.events) if (!sendEvent(socket, entry)) return;
					} else await sendSnapshot(socket);
				} catch {
					// Keep the browser connected: a failed snapshot can be retried by the
					// page instead of forcing a reconnect loop.
					wsError(socket, "snapshot_failed", "快照读取失败；连接保持，请重试或刷新页面。");
					return;
				}
				sendHello(socket);
			},
			message(socket, raw) {
				void (async () => {
					if (!auth.authorize(socket.data.token)) {
						socket.close(4401, "credential expired");
						return;
					}
					let message: ClientMessage;
					try {
						message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientMessage;
					} catch {
						socket.send(JSON.stringify({ type: "error", code: "bad_json", message: "消息不是 JSON" }));
						return;
					}
					if (message.type === "resume") {
						const correctEpoch = message.epoch === undefined || message.epoch === events.epoch;
						const cursor = correctEpoch && typeof message.cursor === "number" ? message.cursor : -1;
						const replay = events.resume(cursor);
						if (replay.kind === "snapshot") {
							try {
								await sendSnapshot(socket);
							} catch {
								wsError(socket, "snapshot_failed", "快照读取失败；连接保持，请重试或刷新页面。");
							}
						} else for (const entry of replay.events) if (!sendEvent(socket, entry)) break;
						return;
					}
					if (message.type === "takeControl") {
						takeControl(socket);
						sendHello(socket);
						return;
					}
					if (message.type === "answer") {
						if (!socket.data.control) {
							wsError(socket, "read_only", "另一窗口持有控制权；请先接管控制");
							return;
						}
						try {
							const parsed = parseGuiAnswerFrame(message);
							sessionWorker().answerInteraction(parsed.requestId, parsed.scope, parsed.answer);
						} catch (error) {
							socket.send(
								JSON.stringify({
									type: "error",
									code: "bad_answer",
									message: error instanceof Error ? error.message : String(error),
								}),
							);
						}
						return;
					}
					if (message.type === "command") {
						const rawCommandId = (message.command as { commandId?: unknown } | null)?.commandId;
						const commandId = typeof rawCommandId === "string" ? rawCommandId.slice(0, 200) : undefined;
						// Parse before the lease gate: a non-controller window may issue the
						// closed set of workspace reads, and malformed commands must fail as
						// bad_command instead of masquerading as a control denial. The
						// controller keeps its target/revision checks after this point.
						let command: GuiCommand;
						try {
							command = parseGuiCommand(message.command);
						} catch (error) {
							wsError(socket, "bad_command", error instanceof Error ? error.message : String(error), commandId);
							return;
						}
						if (command.type === "interaction.answer") {
							socket.send(JSON.stringify({ type: "error", code: "unsupported", message: "请使用 answer 消息" }));
							return;
						}
						if (!socket.data.control && !isReadOnlyCommand(command)) {
							wsError(socket, "read_only", "另一窗口持有控制权；请先接管控制", commandId);
							return;
						}
						// A previous controller's review must expire even when the
						// same window regains control. Keep lease tokens out of IPC.
						if (
							(command.type === "terminal.run" ||
								command.type === "terminal.input" ||
								command.type === "terminal.resumeInput") &&
							(!controlToken || message.controlToken !== controlToken)
						) {
							wsError(socket, "stale_control", "终端控制权已变化，请重新核对。", commandId);
							return;
						}
						// The type is part of the key so a read-only window that
						// happens to reuse an id cannot receive another command's
						// cached result.
						const cacheKey = `${command.controllerId}:${command.type}:${command.commandId}`;
						const cached = commandResults.get(cacheKey);
						if (cached) {
							socket.send(JSON.stringify({ type: "result", result: cached }));
							return;
						}
						const running = inFlightCommands.get(cacheKey);
						if (running) {
							const result = await running;
							socket.send(JSON.stringify({ type: "result", result }));
							return;
						}
						const pending = sessionWorker()
							.execute(command)
							.catch((error): CommandResult => ({
								commandId: command.commandId,
								ok: false,
								code: "unconfirmed",
								message: error instanceof Error ? error.message : String(error),
							}));
						inFlightCommands.set(cacheKey, pending);
						try {
							const result = await pending;
							if (!UNCACHED_RESULT_COMMANDS.has(command.type)) {
								commandResults.set(cacheKey, result);
								if (commandResults.size > 128) {
									const oldest = commandResults.keys().next().value;
									if (oldest !== undefined) commandResults.delete(oldest);
								}
							}
							socket.send(JSON.stringify({ type: "result", result }));
						} finally {
							inFlightCommands.delete(cacheKey);
						}
					}
				})().catch(error => {
					socket.send(
						JSON.stringify({
							type: "error",
							code: "internal",
							message: error instanceof Error ? error.message : String(error),
						}),
					);
				});
			},
			close(socket) {
				dropSocket(socket);
			},
		},
	});
	const actualPort = actualPortNow();
	const url = `http://127.0.0.1:${actualPort}/`;
	return {
		url,
		port: actualPort,
		ticket,
		auth,
		events,
		async stop() {
			stopping = true;
			const loginClosed = modelLogin?.close();
			unsubscribeStream();
			unsubscribeWorker?.();
			unsubscribeRecovered?.();
			controller = undefined;
			controlToken = undefined;
			pendingInteractions.clear();
			commandResults.clear();
			for (const socket of sockets) socket.terminate();
			sockets.clear();
			// Bun's forced stop can wait on an in-flight WebSocket close handshake;
			// terminated sockets are already dead, so cap the wait and continue.
			await Bun.sleep(20);
			await Promise.race([server.stop(true).then(() => undefined), Bun.sleep(500)]);
			await worker?.close();
			await loginClosed;
		},
	};
}
