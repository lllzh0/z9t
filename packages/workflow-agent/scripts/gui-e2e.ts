#!/usr/bin/env bun
/**
 * Local GUI end-to-end check.
 *
 * Starts a fresh `--gui` instance with a local fixture model, then drives the
 * browser-facing protocol over the real WebSocket: snapshot, sessions, chat
 * roundtrip, stop, reconnect, project records, drafts, side chat, traces and
 * the control lease. When `MY_AGENT_TEST_BROWSER` points at a Chromium-based
 * browser, the built workbench is additionally driven through the DevTools
 * protocol (no reuse of an existing profile).
 *
 * Usage:
 *   bun packages/workflow-agent/scripts/gui-e2e.ts [--report <path>] [--keep] [--session-controls]
 * Environment:
 *   MY_AGENT_TEST_BROWSER  optional browser executable for the UI leg
 *   MY_AGENT_E2E_TIMEOUT   optional overall step timeout in ms (default 240000)
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	GUI_PROTOCOL_VERSION,
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiSnapshot,
	type RuntimeScope,
	type TranscriptEntry,
	type TranscriptPage,
} from "@z9t/workflow-ui-protocol";

import { saveConfig, type Config } from "../src/config/config";
import { fixture, type WireRequest } from "../test/helpers";
import { renderMarkdown } from "../../workflow-web/src/markdown";
import deepseekStreamShape from "../test/fixtures/deepseek-stream-shape.json";

const repo = path.resolve(import.meta.dir, "../../..");
const launcher = path.join(repo, "packages/workflow-agent/src/launcher.ts");
const stepTimeout = Number(process.env.MY_AGENT_E2E_TIMEOUT ?? 240_000);
const keep = process.argv.includes("--keep");
const sessionControlsOnly = process.argv.includes("--session-controls");
const reportIndex = process.argv.indexOf("--report");
const reportPath = reportIndex >= 0 ? nativePath(process.argv[reportIndex + 1] ?? "") : undefined;
const browserPath = process.env.MY_AGENT_TEST_BROWSER ? nativePath(process.env.MY_AGENT_TEST_BROWSER) : undefined;
const initialSessionPrompt = "初始会话保留正文 · INITIAL_SESSION_BODY";
const initialSessionReply = "INITIAL_SESSION_OK";
const longSearchNeedle = "长文搜索命中关键词";
const longSearchPrompt = `${"前".repeat(8_200)}${longSearchNeedle}${"后文".repeat(20)}`;
const searchPreviewQuery = "收到了这条消息";
const searchVisibleQuery = "确认收到";

interface StepResult {
	name: string;
	ok: boolean;
	detail?: string;
}

const results: StepResult[] = [];
const startedAt = Date.now();

function pass(name: string, detail?: string): void {
	results.push({ name, ok: true, ...(detail ? { detail } : {}) });
	console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
}

function fail(name: string, detail: string): void {
	results.push({ name, ok: false, detail });
	console.log(`FAIL  ${name} — ${detail}`);
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	const { promise, resolve } = Promise.withResolvers<T>();
	return { promise, resolve };
}

/** Accepts MSYS-style `/e/...` paths from Git Bash and returns a native path. */
function nativePath(value: string): string {
	const match = /^\/([a-zA-Z])\/(.*)$/.exec(value);
	return process.platform === "win32" && match ? `${match[1]!.toUpperCase()}:/${match[2]}` : value;
}

/** Windows signals do not reach grandchildren; the whole tree must be killed explicitly. */
function killTree(pid: number): void {
	if (process.platform !== "win32") return;
	Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" });
}

const toPosix = (value: string) => value.replaceAll("\\", "/");

class ProtoClient {
	readonly #socket: WebSocket;
	#events: GuiEvent[] = [];
	#frames: Record<string, unknown>[] = [];
	#results = new Map<string, CommandResult>();
	readonly #waiters = new Set<() => void>();
	readonly #token: string;
	readonly #url: string;
	private constructor(url: string, token: string) {
		this.#url = url;
		this.#token = token;
		this.#socket = new WebSocket(url, ["gui.v1", token]);
		this.#socket.onmessage = event => {
			const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
			this.#frames.push(frame);
			if (frame.type === "event") this.#events.push(frame.event as GuiEvent);
			else if (frame.type === "result") {
				const result = frame.result as CommandResult;
				this.#results.set(result.commandId, result);
			}
			for (const waiter of this.#waiters) waiter();
		};
	}

	static async connect(url: string, token: string, timeout = 15_000): Promise<ProtoClient> {
		const client = new ProtoClient(url, token);
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("WebSocket 连接超时")), timeout);
			client.#socket.onopen = () => {
				clearTimeout(timer);
				resolve();
			};
			client.#socket.onerror = () => {
				clearTimeout(timer);
				reject(new Error("WebSocket 连接失败"));
			};
		});
		return client;
	}

	get token(): string {
		return this.#token;
	}

	get url(): string {
		return this.#url;
	}

	get events(): readonly GuiEvent[] {
		return this.#events;
	}

	get frames(): readonly Record<string, unknown>[] {
		return this.#frames;
	}

	send(message: unknown): void {
		this.#socket.send(JSON.stringify(message));
	}

	async waitWhere<T>(read: () => T | undefined, timeout = stepTimeout, label = "等待协议事件"): Promise<T> {
		const deadline = Date.now() + timeout;
		for (;;) {
			const value = read();
			if (value !== undefined) return value;
			if (Date.now() > deadline) throw new Error(`${label} 超时（${timeout}ms）`);
			const signal = deferred<void>();
			this.#waiters.add(signal.resolve);
			try {
				await Promise.race([signal.promise, Bun.sleep(50).then(() => undefined)]);
			} finally {
				this.#waiters.delete(signal.resolve);
			}
		}
	}

	/** Boolean conditions must wait for true; `false` is not a completed value. */
	async waitTrue(predicate: () => boolean, timeout = stepTimeout, label = "等待条件满足"): Promise<void> {
		await this.waitWhere(() => (predicate() ? true : undefined), timeout, label);
	}

	waitEvent(predicate: (event: GuiEvent) => boolean, timeout = stepTimeout, label?: string): Promise<GuiEvent> {
		let cursor = 0;
		const read = (): GuiEvent | undefined => {
			for (; cursor < this.#events.length; cursor++) {
				const event = this.#events[cursor]!;
				if (predicate(event)) return event;
			}
			return undefined;
		};
		return this.waitWhere(read, timeout, label);
	}

	waitResult(commandId: string, timeout = stepTimeout): Promise<CommandResult> {
		return this.waitWhere(() => this.#results.get(commandId), timeout, `等待命令结果 ${commandId}`);
	}

	waitFrame(type: string, timeout = stepTimeout): Promise<Record<string, unknown>> {
		let cursor = 0;
		const read = (): Record<string, unknown> | undefined => {
			for (; cursor < this.#frames.length; cursor++) {
				const frame = this.#frames[cursor]!;
				if (frame.type === type) return frame;
			}
			return undefined;
		};
		return this.waitWhere(read, timeout, `等待帧 ${type}`);
	}

	close(): void {
		this.#socket.close();
	}
}

function command(body: Record<string, unknown>, controllerId = "e2e-controller"): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: `e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
		controllerId,
		...body,
	} as GuiCommand;
}

async function request(
	client: ProtoClient,
	body: Record<string, unknown>,
	timeout = stepTimeout,
	controllerId = "e2e-controller",
): Promise<CommandResult> {
	const built = command(body, controllerId);
	client.send({ type: "command", command: built });
	return client.waitResult(built.commandId, timeout);
}

function runtimeScopeOf(snapshot: GuiSnapshot) {
	const scope = snapshot.runtime?.scope;
	if (!scope) throw new Error("快照没有运行时作用域");
	return scope;
}

function observedPermissions(client: ProtoClient): string | undefined {
	const event = client.events.findLast(
		entry =>
			(entry.type === "runtime" && typeof (entry.payload as { permissions?: unknown }).permissions === "string") ||
			(entry.type === "snapshot" && typeof (entry.payload as GuiSnapshot).runtime?.permissions === "string"),
	);
	if (!event) return undefined;
	if (event.type === "runtime") return (event.payload as { permissions?: string }).permissions;
	return (event.payload as GuiSnapshot).runtime?.permissions;
}

/** Reads a fresh snapshot instead of trusting cached runtime events. */
async function snapshotPermissions(client: ProtoClient): Promise<string | undefined> {
	const observer = await ProtoClient.connect(client.url, client.token);
	try {
		const snapshot = await observer.waitEvent(event => event.type === "snapshot", 15_000, "读取权限快照");
		return snapshot.type === "snapshot" ? (snapshot.payload as GuiSnapshot).runtime?.permissions : undefined;
	} finally {
		observer.close();
	}
}

async function expectReadOnlyError(
	client: ProtoClient,
	body: Record<string, unknown>,
	controllerId: string,
	label: string,
	timeout = 15_000,
): Promise<void> {
	const built = command(body, controllerId);
	client.send({ type: "command", command: built });
	await client.waitTrue(
		() =>
			client.frames.some(
				frame => frame.type === "error" && frame.code === "read_only" && frame.commandId === built.commandId,
			),
		timeout,
		label,
	);
}

async function probeControllerWrite(
	client: ProtoClient,
	workspace: { kind: "workspace"; projectId: string },
	controllerId: string,
): Promise<CommandResult> {
	const read = await request(client, { type: "ui.read", target: workspace }, 15_000, controllerId);
	if (!read.ok) return read;
	const revision = (read.data as { ui?: { revision?: number } } | undefined)?.ui?.revision;
	if (typeof revision !== "number") throw new Error("ui.read 缺少 revision");
	return request(
		client,
		{ type: "ui.save", target: workspace, expectedRevision: revision, update: { drafts: [] } },
		15_000,
		controllerId,
	);
}

/** Merges late source-id updates into the same entry id instead of counting them as new messages. */
function mergedTranscriptEntries(events: readonly GuiEvent[], afterSeq: number): Map<string, TranscriptEntry> {
	const merged = new Map<string, TranscriptEntry>();
	for (const event of events) {
		if (event.seq <= afterSeq || event.type !== "transcript.append") continue;
		for (const entry of event.payload.entries) {
			const existing = merged.get(entry.id);
			merged.set(entry.id, existing ? { ...existing, ...entry } : entry);
		}
	}
	return merged;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part =>
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("");
}

function lastUserText(request: { messages: readonly { role: string; content: unknown }[] }): string {
	const message = request.messages.findLast(entry => entry.role === "user");
	return message ? contentText(message.content).trim() : "";
}
interface CdpResult<T> {
	result?: { value?: T };
	exceptionDetails?: { text: string; exception?: { description?: string } };
}

class CdpSession {
	readonly #socket: WebSocket;
	#id = 0;
	#pending = new Map<number, (message: Record<string, unknown>) => void>();
	#mouse: { x: number; y: number; button: "left" | "right" | "middle" } | undefined;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
		socket.onmessage = event => {
			const message = JSON.parse(String(event.data)) as Record<string, unknown>;
			const id = message.id;
			if (typeof id !== "number") return;
			this.#pending.get(id)?.(message);
			this.#pending.delete(id);
		};
	}

	static async connect(webSocketUrl: string): Promise<CdpSession> {
		const socket = new WebSocket(webSocketUrl);
		await new Promise<void>((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = () => reject(new Error("CDP 连接失败"));
		});
		return new CdpSession(socket);
	}

	async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
		const id = ++this.#id;
		const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				const detail = method === "Runtime.evaluate" && typeof params.expression === "string"
					? `：${params.expression.slice(0, 180)}`
					: "";
				reject(new Error(`CDP ${method} 超时${detail}`));
			}, 30_000);
			this.#pending.set(id, message => {
				clearTimeout(timer);
				resolve(message);
			});
			this.#socket.send(JSON.stringify({ id, method, params }));
		});
		if (response.error) throw new Error(`CDP ${method} 失败：${JSON.stringify(response.error)}`);
		return response.result as T;
	}

	async evaluate<T>(expression: string, awaitPromise = true): Promise<T | undefined> {
		const result = await this.call<CdpResult<T>>("Runtime.evaluate", {
			expression,
			returnByValue: true,
			awaitPromise,
		});
		if (result.exceptionDetails)
			throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
		return result.result?.value;
	}

	async waitFor<T>(expression: string, timeoutMs: number, label: string): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = await this.evaluate<T>(expression);
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`浏览器等待超时：${label}`);
			await Bun.sleep(250);
		}
	}

	async mouseDown(x: number, y: number, button: "left" | "right" | "middle" = "left"): Promise<void> {
		const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
		await this.call("Input.dispatchMouseEvent", {
			type: "mousePressed",
			x,
			y,
			button,
			buttons,
			clickCount: 1,
		});
		this.#mouse = { x, y, button };
	}

	async mouseMove(x: number, y: number): Promise<void> {
		const active = this.#mouse;
		const buttons = active ? (active.button === "left" ? 1 : active.button === "right" ? 2 : 4) : 0;
		await this.call("Input.dispatchMouseEvent", {
			type: "mouseMoved",
			x,
			y,
			button: active?.button ?? "none",
			buttons,
		});
		if (active) this.#mouse = { ...active, x, y };
	}

	async mouseUp(x?: number, y?: number): Promise<void> {
		const active = this.#mouse;
		if (!active) return;
		const px = x ?? active.x;
		const py = y ?? active.y;
		await this.call("Input.dispatchMouseEvent", {
			type: "mouseReleased",
			x: px,
			y: py,
			button: active.button,
			buttons: 0,
			clickCount: 1,
		});
		this.#mouse = undefined;
	}

	async mouseClick(x: number, y: number): Promise<void> {
		await this.mouseDown(x, y);
		await this.mouseUp(x, y);
	}

	async mouseDrag(start: { x: number; y: number }, end: { x: number; y: number }, steps = 6): Promise<void> {
		await this.mouseDown(start.x, start.y);
		for (let step = 1; step <= steps; step++) {
			await this.mouseMove(
				start.x + ((end.x - start.x) * step) / steps,
				start.y + ((end.y - start.y) * step) / steps,
			);
			await Bun.sleep(12);
		}
	}

	async releaseInput(): Promise<void> {
		if (!this.#mouse) return;
		try {
			await this.mouseUp();
		} catch {
			this.#mouse = undefined;
		}
	}

	close(): void {
		this.#socket.close();
	}
}

interface BrowserEvidence {
	steps: StepResult[];
	screenshot?: string;
	widths: Record<string, boolean>;
	darkMode: boolean;
	v02?: {
		checks: number;
		failures: number;
		screenshots: string[];
		measurements: Record<string, unknown>[];
	};
}

/** Drives the built workbench in a throwaway headless browser profile via CDP. */
async function browserLeg(url: string, outDir: string, workspace: string): Promise<BrowserEvidence> {
	if (!browserPath) throw new Error("MY_AGENT_TEST_BROWSER 未设置");
	const evidence: BrowserEvidence = { steps: [], widths: {}, darkMode: false };
	const profile = await fs.mkdtemp(path.join(os.tmpdir(), "gui-e2e-profile-"));
	const browser = Bun.spawn(
		[
			browserPath,
			"--headless=new",
			"--disable-gpu",
			"--disable-extensions",
			"--disable-component-extensions-with-background-pages",
			"--disable-sync",
			"--no-first-run",
			"--no-default-browser-check",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--window-size=1440,900",
			"--disable-features=WebContentsForceDark",
			"about:blank",
		],
		{ stdin: "ignore", stdout: "ignore", stderr: "ignore" },
	);
	let cdp: CdpSession | undefined;
	try {
		const deadline = Date.now() + 20_000;
		let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
		while (Date.now() < deadline) {
			const devToolsPort = await Bun.file(path.join(profile, "DevToolsActivePort"))
				.text()
				.catch(() => "");
			const port = Number(devToolsPort.split("\n", 1)[0]);
			if (port > 0) {
				const found = await fetch(`http://127.0.0.1:${port}/json/list`)
					.then(response => response.json() as Promise<typeof targets | null>)
					.catch(() => null);
				if (Array.isArray(found)) targets = found;
				if (targets.some(target => target.type === "page")) break;
			}
			await Bun.sleep(250);
		}
		const page = targets.find(target => target.type === "page");
		if (!page) throw new Error("浏览器没有可用的 page target");
		cdp = await CdpSession.connect(page.webSocketDebuggerUrl);
		await cdp.call("Page.enable");
		await cdp.call("Runtime.enable");
		// Headless Edge can start with a small 500x320 viewport; pin desktop metrics
		// before navigation so geometry lookups are deterministic.
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width: 1440,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false,
		});
		// Disable browser auto-dark color transformation so light/dark assertions
		// observe the product theme rather than an emulation artifact.
		await cdp.call("Emulation.setAutoDarkModeOverride", { enabled: false }).catch(() => undefined);
		await cdp.call("Page.addScriptToEvaluateOnNewDocument", {
			source: `(() => {
				const originalSend = WebSocket.prototype.send;
				window.e2eSent = [];
				window.e2eResults = [];
				window.e2eErrors = [];
				window.e2eEvents = [];
				window.e2eCommandTypes = {};
				const watched = new WeakSet();
				WebSocket.prototype.send = function(data) {
					let parsed;
					try { parsed = JSON.parse(data); } catch {}
					if (parsed?.type === "command" && parsed.command) {
						window.e2eCommandTypes[parsed.command.commandId] = parsed.command.type;
						window.e2eSent.push({ command: parsed.command, at: performance.now() });
					}
					if (!watched.has(this)) {
						watched.add(this);
						this.addEventListener("message", event => {
							try {
								const frame = JSON.parse(event.data);
								if (frame.type === "result") {
									const result = frame.result;
									const type = window.e2eCommandTypes[result.commandId];
									const keepData = type === "ui.save" || type === "ui.read" || type === "permissions.set";
									window.e2eResults.push({
										commandId: result.commandId,
										ok: result.ok,
										code: result.code,
										message: result.message,
										...(keepData ? { data: result.data } : {}),
									});
								} else if (frame.type === "error") {
									window.e2eErrors.push(frame);
								} else if (frame.type === "event" && frame.event) {
									window.e2eEvents.push(frame.event);
								}
							} catch {}
						});
					}
					return originalSend.call(this, data);
				};
			})()`,
		});
		await cdp.call("Page.navigate", { url });
		await cdp.waitFor(
			`document.querySelector(".status-open") !== null && location.href === ${JSON.stringify(url)}`,
			90_000,
			"从本地端口直接打开工作台并自动连接",
		);
		evidence.steps.push({ name: "浏览器: 直接访问本地端口", ok: true });
		pass("浏览器: 直接访问本地端口");
		if (sessionControlsOnly) {
			await verifySessionCommands(cdp);
			return evidence;
		}

		const activePage = cdp;
		const applyColorScheme = async (scheme: "light" | "dark"): Promise<string> => {
			await activePage.call("Emulation.setEmulatedMedia", {
				features: [{ name: "prefers-color-scheme", value: scheme }],
			});
			await activePage.waitFor(
				`matchMedia(${JSON.stringify(`(prefers-color-scheme: ${scheme})`)}).matches`,
				10_000,
				`浏览器应用${scheme}配色`,
			);
			return await activePage.waitFor(
				`getComputedStyle(document.documentElement).getPropertyValue("--md-sys-color-surface").trim()`,
				10_000,
				`等待${scheme}主题背景生效`,
			);
		};
		// Exercise the rendered code with the deployed stylesheet and actual layout.
		const sample = renderMarkdown('~~~ts\nconst demo = "' + "x".repeat(512) + '"; // a comment\n~~~');
		const inspectCode = async (session: CdpSession) =>
			session.evaluate<string>(`(() => {
			const host = document.createElement("div");
			host.style.cssText = "position:fixed;left:0;top:0;width:240px;opacity:0;pointer-events:none";
			host.innerHTML = ${JSON.stringify(sample)};
			document.body.appendChild(host);
			try {
				const pre = host.querySelector(".code-block pre");
				const code = pre.querySelector("code");
				if (pre.scrollWidth <= pre.clientWidth || !["auto", "scroll"].includes(getComputedStyle(pre).overflowX)
					|| getComputedStyle(code).whiteSpace !== "pre" || getComputedStyle(code).overflowWrap !== "normal")
					throw new Error("长代码没有在代码框内横向滚动");
				const colors = [".tok-keyword", ".tok-string", ".tok-comment"].map(selector =>
					getComputedStyle(code.querySelector(selector)).color);
				if (new Set(colors).size < 2) throw new Error("代码标记没有可区分的颜色：" + colors.join(" / "));
				return colors.join("|");
			} finally { host.remove(); }
		})()`);
		const lightBackground = await applyColorScheme("light");
		let lightCode: string | undefined;
		try {
			lightCode = await inspectCode(cdp);
		} catch (error) {
			fail("浏览器: 浅色代码高亮和横向滚动", String(error));
		}
		const darkBackground = await applyColorScheme("dark");
		try {
			const darkCode = await inspectCode(cdp);
			if (lightCode) {
				if (!darkCode || lightCode === darkCode) throw new Error("代码高亮颜色未随主题变化");
				pass("浏览器: 代码块在明暗主题下高亮且长行可滚动");
			}
		} catch (error) {
			fail("浏览器: 深色代码高亮和横向滚动", String(error));
		}
		evidence.darkMode = Boolean(lightBackground && darkBackground && lightBackground !== darkBackground);
		if (evidence.darkMode) pass("浏览器: 明暗模式切换", `${lightBackground} → ${darkBackground}`);
		else fail("浏览器: 明暗模式切换", `${lightBackground} 未变化`);
		await cdp.evaluate(`document.querySelector("#theme-toggle").shadowRoot.querySelector("button").click()`);
		await cdp.waitFor(
			`document.documentElement.dataset.theme === "light"
				&& document.querySelector("#theme-toggle").shadowRoot.querySelector("button").getAttribute("aria-pressed") === "false"
				&& getComputedStyle(document.documentElement).getPropertyValue("--md-sys-color-surface").trim() === ${JSON.stringify(lightBackground)}`,
			5_000,
			"手动主题覆盖系统主题",
		);
		pass("浏览器: 顶栏可手动切换浅色主题");

		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			const watched = new WeakSet();
			window.gapResumes = 0;
			WebSocket.prototype.send = function(data) {
				if (!watched.has(this)) {
					watched.add(this);
					const receive = this.onmessage;
					this.onmessage = function(event) {
						const frame = JSON.parse(event.data);
						if (!window.gapDropped && frame.event?.type === "transcript.append"
							&& frame.event.payload.entries.some(entry => entry.role === "user"
								&& entry.text === "请用一句话确认收到。")) {
							window.gapDropped = true;
							return;
						}
						return receive.call(this, event);
					};
				}
				if (JSON.parse(data).type === "resume") window.gapResumes++;
				return original.call(this, data);
			};
		})()`);
		const baseline =
			(await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant .entry-text").length`)) ?? 0;
		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			window.chatSubmits = 0;
			WebSocket.prototype.send = function(data) {
				if (JSON.parse(data).command?.type === "chat.submit") window.chatSubmits++;
				return original.call(this, data);
			};
			window.restoreChatSend = () => { WebSocket.prototype.send = original; };
			const draft = document.querySelector("#draft");
			draft.focus();
			draft.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			draft.value = "请用一句话确认收到。";
			draft.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
			draft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
			document.querySelector("#composer").requestSubmit();
		})()`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 0) throw new Error("输入法选词阶段发送了聊天命令");
		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
			const currentDraft = document.querySelector("#draft");
			currentDraft.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
		})()`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 0) throw new Error("Shift+Enter 发送了聊天命令");
		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
		if ((await cdp.evaluate<number>(`window.chatSubmits`)) !== 1)
			throw new Error("输入法确认后的 Enter 没有恰好发送一次");
		await cdp.evaluate(`window.restoreChatSend()`);
		pass("浏览器: 中文输入法合成、Shift+Enter 和确认后发送");
		await cdp.waitFor(
			`(() => {
				const entries = [...document.querySelectorAll(".entry.role-assistant .entry-text")];
				return entries.length > ${baseline} && entries.at(-1).textContent.trim() === "LOCAL_GUI_OK";
			})()`,
			180_000,
			"浏览器内收到助手回复",
		);
		evidence.steps.push({ name: "浏览器: 发送消息并收到回复", ok: true });
		pass("浏览器: 发送消息并收到回复", "LOCAL_GUI_OK");
		if (
			!(await cdp.evaluate(`window.gapDropped && window.gapResumes === 1
			&& [...document.querySelectorAll(".chat .role-user .entry-text")]
				.filter(entry => entry.textContent.trim() === "请用一句话确认收到。").length === 1`))
		)
			throw new Error("缺号后未通过服务端重放补齐用户消息，或发生重复");
		pass("浏览器: 丢弃一帧后主动重放，用户消息恢复且无重复");

		await cdp.waitFor(
			`document.querySelector(".session.active .session-badge.status-idle") !== null`,
			15_000,
			"活动会话状态徽标",
		);
		pass("浏览器: 会话状态徽标");

		await cdp.evaluate(`document.querySelector("[data-task-view='']")?.click()`);
		await cdp.evaluate(`document.querySelector('#task-group-done[aria-expanded="false"]')?.click()`);
		await cdp.waitFor(`document.querySelector("[data-action=link]") !== null`, 15_000, "打开关联任务面板");
		await cdp.evaluate(`document.querySelector("[data-action=link]")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".chat [data-task-view]")?.textContent.includes("T1")`,
			15_000,
			"聊天顶部显示关联任务 T1",
		);
		await cdp.evaluate(
			`document.querySelector("#close-panel")?.click(); document.querySelector(".chat [data-task-view]")?.click();`,
		);
		await cdp.waitFor(
			`document.querySelector(".project-panel [data-task-session]") !== null`,
			15_000,
			"打开关联任务",
		);
		await cdp.evaluate(`document.querySelector(".project-panel [data-task-session]")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".preview-overlay .session-tasks button")?.textContent.includes("T1")`,
			15_000,
			"从任务返回只读会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".project-panel [data-task-session]") !== null`,
			15_000,
			"关闭会话预览后返回原任务",
		);
		await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
		pass("浏览器: 任务与会话双向导航");

		await verifySearchHighlights(cdp);

		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			let release;
			window.navActivationSent = false;
			WebSocket.prototype.send = function(data) {
				const frame = JSON.parse(data);
				if (frame.command?.type === "sessions.activate") window.navActivationSent = true;
				if (frame.command?.type === "ui.save" && !release) {
					release = () => original.call(this, data);
					window.releaseNavDraft = release;
					return;
				}
				return original.call(this, data);
			};
			window.restoreNavSend = () => { WebSocket.prototype.send = original; };
			const draft = document.querySelector("#draft");
			draft.value = "搜索时保留这份草稿";
			draft.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector(".session:not(.active)")?.click();
		})()`);
		await cdp.waitFor(`document.querySelector("#preview-activate:not(:disabled)")`, 15_000, "查看目标会话");
		await cdp.evaluate(`document.querySelector("#preview-activate").click()`);
		await cdp.waitFor(`typeof window.releaseNavDraft === "function"`, 15_000, "暂缓会话切换前的草稿保存");
		await cdp.evaluate(`(() => {
			const search = document.querySelector("#session-search");
			search.value = "确认收到";
			search.dispatchEvent(new Event("input", { bubbles: true }));
			window.releaseNavDraft();
		})()`);
		await cdp.waitFor(
			`document.querySelector("[data-search-hit] mark")?.textContent === "确认收到"`,
			15_000,
			"新搜索没有被迟到的会话切换覆盖",
		);
		if (await cdp.evaluate<boolean>(`window.navActivationSent`)) throw new Error("旧会话切换仍被发送");
		await cdp.evaluate(`window.restoreNavSend(); document.querySelector("#close-search")?.click();
			document.querySelector("#close-preview")?.click()`);
		await cdp.waitFor(
			`!document.querySelector(".session-search-panel") && !document.querySelector(".preview-overlay")`,
			15_000,
			"取消会话切换后关闭搜索与预览",
		);
		pass("浏览器: 草稿保存期间的新搜索取消旧会话切换");

		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.focus();
			draft.value = "$bro";
			draft.setSelectionRange(4, 4);
			draft.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`(() => {
			const description = document.querySelector("#skill-list button > span");
			return description && getComputedStyle(description).webkitLineClamp === "2"
				&& description.scrollHeight > description.clientHeight;
		})()`,
			15_000,
			"技能简介两行截断",
		);
		await cdp.evaluate(`document.querySelector("#skill-summary")?.click()`);
		await cdp.waitFor(
			`document.querySelector("#skill-description[open] p")?.textContent.length >= 1000`,
			15_000,
			"完整技能说明",
		);
		const beforeSkill = await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant").length`);
		await cdp.evaluate(`document.querySelector("#draft")?.dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(
			`document.querySelector("#draft")?.value === "$browser-skill "
			&& document.querySelectorAll(".entry.role-assistant").length === ${beforeSkill}`,
			15_000,
			"Enter 只补全",
		);
		await cdp.evaluate(`document.querySelector("#composer")?.requestSubmit()`);
		await cdp.waitFor(
			`document.querySelectorAll(".entry.role-assistant").length > ${beforeSkill}`,
			15_000,
			"第二次提交执行技能",
		);
		pass("浏览器: 技能摘要、完整说明、键盘补全和实际调用");

		const beforeGated = await cdp.evaluate<number>(`document.querySelectorAll(".entry.role-assistant").length`);
		await cdp.evaluate(`(() => {
			const draft = document.querySelector("#draft");
			draft.value = "$browser-gated 审批用例";
			draft.setSelectionRange(draft.value.length, draft.value.length);
			draft.dispatchEvent(new Event("input", { bubbles: true }));
			document.querySelector("#composer")?.requestSubmit();
		})()`);
		const waitingSkill = `document.querySelector(".interaction h3")?.textContent.includes("browser-gated")
			&& document.querySelector(".session.active .status-approval") !== null && document.title.includes("1 等待处理")`;
		await cdp.waitFor(waitingSkill, 15_000, "技能临时审批、会话徽标和标签页计数");
		await cdp.waitFor(
			`document.querySelector("#reply-status")?.textContent === "等待你批准"
				&& document.querySelector("#reply-jump:not([hidden])") !== null`,
			15_000,
			"运行状态显示当前审批",
		);
		await cdp.evaluate(`document.querySelector("#reply-jump").click()`);
		await cdp.waitFor(
			`document.querySelector("#reply-status")?.textContent === "等待你批准" &&
				document.activeElement?.matches(".interaction") &&
				document.activeElement?.textContent.includes("browser-gated")`,
			15_000,
			"运行状态可定位到当前审批",
		);
		await cdp.evaluate(`document.querySelector(".interaction [data-decision=deny]")?.click()`);
		await cdp.waitFor(
			`!document.title.includes("等待处理") && document.querySelector(".notice-error") !== null
			&& document.querySelector("#draft")?.value === "$browser-gated 审批用例"
			&& document.querySelectorAll(".entry.role-assistant").length === ${beforeGated}`,
			15_000,
			"拒绝保留草稿",
		);
		await cdp.evaluate(`document.querySelector("#composer")?.requestSubmit()`);
		await cdp.waitFor(waitingSkill, 15_000, "重新请求一次性技能授权");
		await cdp.evaluate(`document.querySelector(".interaction [data-decision=once]")?.click()`);
		await cdp.waitFor(
			`!document.title.includes("等待处理")
			&& document.querySelectorAll(".entry.role-assistant").length > ${beforeGated}
			&& Array.from(document.querySelectorAll(".entry.role-user")).some(entry => entry.textContent.includes("$browser-gated 审批用例"))`,
			15_000,
			"单次授权后执行并显示用户调用文字",
		);
		pass("浏览器: 真实技能审批、运行状态定位、徽标和标签页计数");

		await cdp.waitFor(
			`document.querySelector(".session.active .status-idle") !== null && document.querySelector("#draft")?.value === ""`,
			15_000,
			"等待保存最后一条回复",
		);
		await cdp.evaluate(`window.fragmentSession = document.querySelector(".session.active").dataset.session;
			document.querySelector("#open-history")?.click()`);
		await cdp.waitFor(
			`document.querySelectorAll(".preview-transcript .role-user [data-attach-fragment]").length >= 3`,
			15_000,
			"历史显示不同轮次的已保存消息",
		);
		// Add in reverse order to test chronological grouping across intervening messages.
		for (const body of ["$browser-gated 审批用例", "请用一句话确认收到。"]) {
			const source = `Array.from(document.querySelectorAll(".preview-transcript .role-user"))
				.find(entry => entry.querySelector(".entry-text")?.textContent.trim() === ${JSON.stringify(body)})
				?.querySelector("[data-attach-fragment]:not(:disabled)")`;
			await cdp.waitFor(`Boolean(${source})`, 15_000, `片段原文可选择（${body}）`);
			await cdp.evaluate(`(${source})?.click()`);
			await cdp.waitFor(
				`document.querySelector("#fragment-task")?.selectedOptions[0]?.textContent.includes("T1")`,
				15_000,
				`选择任务 T1（${body}）`,
			);
			await cdp.evaluate(`document.querySelector("#fragment-form")?.requestSubmit()`);
			await cdp.waitFor(
				`!document.querySelector("#fragment-form") && document.querySelector(".preview-overlay [role=status]")?.textContent.includes("已添加到任务")`,
				15_000,
				"保存任务片段",
			);
		}
		await cdp.evaluate(
			`document.querySelector("#close-preview")?.click(); document.querySelector("#new-session")?.click()`,
		);
		await cdp.waitFor(
			`document.querySelector(".session.active")?.dataset.session !== undefined
				&& document.querySelector(".session.active")?.dataset.session !== window.fragmentSession`,
			15_000,
			"切到另一条执行会话",
		);
		await cdp.evaluate(`window.fragmentExecution = document.querySelector(".session.active").dataset.session;
			document.querySelector("[data-panel=project]")?.click()`);
		await cdp.waitFor(
			`(() => {
			const fragments = Array.from(document.querySelectorAll(".task-fragments .fragment-open span:last-child"));
			return fragments.length === 2 && fragments[0].textContent === "请用一句话确认收到。"
				&& fragments[1].textContent === "$browser-gated 审批用例";
		})()`,
			15_000,
			"任务卡只汇集两个选中的片段并按原文时间排序",
		);
		await cdp.evaluate(
			`document.querySelector(".task-fragments .fragment-open")?.closest(".panel-disclosure")?.setAttribute("open", "")`,
		);
		await cdp.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			WebSocket.prototype.send = function(data) {
				const command = JSON.parse(data).command;
				if (command?.type !== "sessions.read" || !command.sourceId) return original.call(this, data);
				WebSocket.prototype.send = original;
				const listener = event => {
					if (JSON.parse(event.data).result?.commandId !== command.commandId) return;
					window.fragmentReadFinished = true;
					this.removeEventListener("message", listener);
				};
				this.addEventListener("message", listener);
				window.releaseFragmentRead = () => original.call(this, data);
			};
			document.querySelector(".task-fragments .fragment-open")?.click();
			document.querySelector("#close-panel")?.click();
			window.releaseFragmentRead?.();
		})()`);
		await cdp.waitFor(
			`window.fragmentReadFinished && !document.querySelector(".preview-overlay")`,
			15_000,
			"关闭任务面板后迟到的原文读取不会抢回界面",
		);
		await cdp.evaluate(`document.querySelector("[data-panel=project]")?.click()`);
		await cdp.evaluate(
			`document.querySelector(".task-fragments .fragment-open")?.closest(".panel-disclosure")?.setAttribute("open", "")`,
		);
		await cdp.evaluate(`document.querySelector(".task-fragments .fragment-open")?.click()`);
		await cdp.waitFor(
			`document.querySelector(".preview-transcript .entry-focused .entry-text")?.textContent === "请用一句话确认收到。"
				&& document.querySelector(".session.active")?.dataset.session === window.fragmentExecution`,
			15_000,
			"从任务定位旧会话且保留执行会话",
		);
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
		await cdp.waitFor(
			`document.activeElement === document.querySelector(".task-fragments .fragment-open")`,
			15_000,
			"返回任务卡恢复阅读焦点",
		);
		await cdp.evaluate(`document.querySelector("[data-remove-fragment]")?.click()`);
		await cdp.waitFor(
			`document.querySelectorAll(".task-fragments .fragment-open").length === 1
				&& document.querySelector(".task-fragments .fragment-open")?.textContent.includes("$browser-gated 审批用例")`,
			15_000,
			"移除关联后保留另一条片段",
		);
		await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
		pass("浏览器: 添加非连续任务片段、跨会话跳转、返回及移除");

		await verifyDraftRecovery(cdp);
		await verifySideChat(cdp);
		await verifyTracePanel(cdp);
		await verifyCodeMode(cdp);
		await verifyInterruptedReply(cdp);
		await verifyProjectAcceptance(cdp, workspace);
		await verifySessionCommands(cdp);
		await verifyComposerSettings(cdp);
		await verifyFullAccessConfirmation(cdp);
		await verifyIntelligentUiCard(cdp);
		await verifyIntelligentUiTabs(cdp);
		await verifyIntelligentUiGrid(cdp);
		await verifyIntelligentUiToolInsertion(cdp);
		await verifyIntelligentUiToolFailureClaim(cdp);
		await verifyIntelligentUiMatrixAndA11y(cdp);
		await verifyIntelligentUiRealPointer(cdp);
		evidence.v02 = await verifyIntelligentUiNarrowChart(cdp, outDir);

		for (const width of [1440, 1024, 768, 390, 320]) {
			await cdp.call("Emulation.setDeviceMetricsOverride", {
				width,
				height: width === 320 ? 568 : 900,
				deviceScaleFactor: 1,
				mobile: width < 800,
			});
			await Bun.sleep(150);
			const overflow = await cdp.evaluate<string>(
				`document.documentElement.scrollWidth > window.innerWidth + 1 ? String(document.documentElement.scrollWidth) : ""`,
			);
			evidence.widths[String(width)] = !overflow;
			if (overflow) fail(`浏览器: ${width}px 无横向溢出`, `scrollWidth=${overflow}`);
			else pass(`浏览器: ${width}px 无横向溢出`);
		}
		await cdp.evaluate(
			`document.querySelector(".composer-send button.primary").scrollIntoView({ block: "nearest" })`,
		);
		await cdp.waitFor(
			`(() => {
				const send = document.querySelector(".composer-send button.primary");
				const rect = send.getBoundingClientRect();
				return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === send;
			})()`,
			5_000,
			"320px 窄屏的发送按钮可操作",
		);
		pass("浏览器: 320px 窄屏底部导航未挡住发送按钮");
		await cdp.evaluate(`document.querySelector("#toggle-sidebar").click()`);
		await cdp.waitFor(
			`document.querySelector(".sidebar.sidebar-open")?.contains(document.activeElement)
			&& document.querySelector(".chat").inert`,
			5_000,
			"窄窗打开会话抽屉后焦点移入",
		);
		await cdp.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {
			key: "Escape", bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(
			`document.activeElement?.id === "toggle-sidebar" && !document.querySelector(".chat").inert`,
			5_000,
			"Esc 关闭抽屉并把焦点还给会话按钮",
		);
		pass("浏览器: 窄窗会话抽屉键盘及焦点返回");
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width: 1440,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false,
		});

		await cdp.call("Emulation.setEmulatedMedia", { features: [] });
		await Bun.sleep(200);
		const screenshot = await cdp.call<{ data: string }>("Page.captureScreenshot", { format: "png" });
		const screenshotPath = path.join(outDir, `gui-e2e-${Date.now()}.png`);
		await Bun.write(screenshotPath, Buffer.from(screenshot.data, "base64"));
		evidence.screenshot = screenshotPath;
		pass("浏览器: 工作台截图", screenshotPath);
	} finally {
		if (cdp) {
			await cdp.releaseInput().catch(() => {});
			await cdp.call("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
			cdp.close();
		}
		killTree(browser.pid);
		browser.kill("SIGKILL");
		await browser.exited.catch(() => {});
		await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
	}
	return evidence;
}

async function verifyIntelligentUiCard(cdp: CdpSession): Promise<void> {
	await setDraftWithReceipt(cdp, intelligentUiPrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return !!card && card.querySelector(".zui-metric-number")?.textContent === "20";
		})()`,
		30_000,
		"浏览器挂载智能卡片",
	);
	pass("浏览器: 助手回复挂载 Material 3 交互卡片");

	const interaction = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		window.__zuiCard = card;
		window.__zuiChatSends = window.e2eSent.filter(item => item.command?.type === "chat.submit").length;
		card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		const metric = () => card.querySelector(".zui-metric-number").textContent;
		const slider = card.querySelector("md-slider");
		slider.value = 5000;
		slider.dispatchEvent(new Event("input", { bubbles: true }));
		const afterSlide = metric();
		const field = card.querySelector("md-outlined-text-field");
		field.value = "0.";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		const draftError = card.querySelector(".zui-control-error").textContent;
		const staleVisible = !card.querySelector(".zui-metric-stale").hasAttribute("hidden");
		const afterInvalid = metric();
		field.value = "0.03";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		const afterPrice = metric();
		const select = card.querySelector("md-outlined-select");
		const initialSelectText = select.displayText;
		select.value = "12";
		select.dispatchEvent(new Event("change", { bubbles: true }));
		const afterYear = metric();
		const styles = getComputedStyle(card);
		const beforeReset = metric();
		card.querySelector(".zui-reset").click();
		return {
			afterSlide,
			draftError,
			staleVisible,
			afterInvalid,
			afterPrice,
			afterYear,
			beforeReset,
			afterReset: metric(),
			sliderReset: slider.value,
			initialSelectText,
			resetSelectText: select.displayText,
			borderRadius: styles.borderRadius,
			background: styles.backgroundColor,
		};
	})()`)) ?? {};
	if (
		interaction.afterSlide !== "100" ||
		interaction.afterInvalid !== "100" ||
		interaction.afterPrice !== "150" ||
		interaction.afterYear !== "1,800" ||
		interaction.beforeReset !== "1,800" ||
		interaction.afterReset !== "20" ||
		Number(interaction.sliderReset) !== 1000
	)
		throw new Error(`卡片试算结果不符：${JSON.stringify(interaction)}`);
	if (!String(interaction.draftError ?? "").length || interaction.staleVisible !== true)
		throw new Error(`非法草稿没有保留旧值提示：${JSON.stringify(interaction)}`);
	pass("浏览器: 滑块、数字框、下拉联动、非法草稿提示和重置");
	if (!String(interaction.borderRadius ?? "").match(/[1-9]/) || interaction.background === "rgba(0, 0, 0, 0)")
		throw new Error(`卡片未应用 Material 3 主题：${JSON.stringify(interaction)}`);
	if (interaction.initialSelectText !== "每月" || interaction.resetSelectText !== "每月")
		throw new Error(`下拉框没有显示已选选项：${JSON.stringify(interaction)}`);

	await cdp.waitFor(
		`(() => {
			const entries = [...document.querySelectorAll(".chat .role-assistant .entry-text")];
			const hasTail = entries.some(entry => entry.textContent.includes("后续正文继续出现"));
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return hasTail && !!card && card === window.__zuiCard
				&& window.e2eSent.filter(item => item.command?.type === "chat.submit").length === window.__zuiChatSends;
		})()`,
		30_000,
		"卡片交互期间流式更新不替换卡片节点且不触发聊天发送",
	);
	pass("浏览器: 流式更新保留已挂载卡片节点，交互无新增请求");
	await cdp.evaluate(`window.__zuiCard.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
	await cdp.waitFor(
		`document.querySelector(".session.active .status-idle") !== null`,
		30_000,
		"释放交互后补做延迟刷新并回到空闲",
	);

	const menuResult = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		window.__zuiCard = card;
		card.querySelector('[data-zui-action="toggle-text"]').click();
		const bodyHidden = card.querySelector(".zui-card-body").hasAttribute("hidden");
		const textView = card.querySelector(".zui-text-output");
		const textShown = !textView.hasAttribute("hidden");
		const text = textView.textContent;
		card.querySelector('[data-zui-action="toggle-text"]').click();
		card.querySelector('[data-zui-action="toggle-raw"]').click();
		const raw = card.querySelector(".zui-raw-text");
		const rawShown = !raw.hasAttribute("hidden");
		const rawText = raw.textContent;
		card.querySelector('[data-zui-action="toggle-raw"]').click();
		return { bodyHidden, textShown, text, rawShown, rawText };
	})()`)) ?? {};
	if (
		menuResult.bodyHidden !== true ||
		menuResult.textShown !== true ||
		!String(menuResult.text ?? "").includes("预计费用：20 USD") ||
		menuResult.rawShown !== true ||
		!String(menuResult.rawText ?? "").includes('"type": "stack"')
	)
		throw new Error(`文字/原文切换异常：${JSON.stringify(menuResult)}`);
	pass("浏览器: 卡片可切换文字版和查看原文");

	// A full shell render (opening the project panel) restores card state from the store.
	const rebuild = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = window.__zuiCard;
		const slider = card.querySelector("md-slider");
		slider.value = 5000;
		slider.dispatchEvent(new Event("input", { bubbles: true }));
		const draft = document.querySelector("#draft");
		draft.value = "卡片重建时保留的草稿";
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		const sends = window.e2eSent.filter(item => item.command?.type === "chat.submit").length;
		document.querySelector("#project-capsule")?.click();
		return { sends, metric: card.querySelector(".zui-metric-number").textContent };
	})()`)) ?? {};
	await cdp.waitFor(
		`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return !!card && card !== window.__zuiCard
				&& card.querySelector(".zui-metric-number")?.textContent === "100"
				&& Number(card.querySelector("md-slider")?.value) === 5000
				&& document.querySelector("#draft")?.value === "卡片重建时保留的草稿";
		})()`,
		15_000,
		"整页重建后恢复卡片值、草稿和交互状态",
	);
	if ((await cdp.evaluate<number>(`window.e2eSent.filter(item => item.command?.type === "chat.submit").length`)) !== rebuild.sends)
		throw new Error("卡片重建触发了聊天发送");
	await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
	await cdp.waitFor(`!document.querySelector(".project-panel")`, 15_000, "关闭项目面板");
	pass("浏览器: 全量刷新后恢复卡片状态与未发送草稿");

	// Text contrast stays readable in both themes, including Material controls.
	const contrastScript = `(() => {
		const parse = value => {
			const match = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(value ?? "");
			return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
		};
		const luminance = rgb => {
			const [r, g, b] = rgb.map(channel => {
				const value = channel / 255;
				return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r + 0.7152 * g + 0.0722 * b;
		};
		const ratio = (foreground, background) => {
			const fg = parse(foreground);
			const bg = parse(background);
			if (!fg || !bg) return 0;
			const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
			return (light + 0.05) / (dark + 0.05);
		};
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		const cardBg = getComputedStyle(card).backgroundColor;
		const metric = card.querySelector(".zui-metric");
		const title = card.querySelector(".zui-card-title");
		const number = card.querySelector(".zui-metric-number");
		const field = card.querySelector("md-outlined-text-field");
		const input = field?.shadowRoot?.querySelector("input");
		const fieldColor = input ? getComputedStyle(input).color : getComputedStyle(field).color;
		const select = card.querySelector("md-outlined-select");
		const selectLabel = select?.shadowRoot?.querySelector("#label");
		const selectColor = selectLabel ? getComputedStyle(selectLabel).color : getComputedStyle(select).color;
		const controlValue = card.querySelector(".zui-control-value");
		return {
			theme: document.documentElement.dataset.theme ?? "system",
			cardBg,
			bodyBg: getComputedStyle(document.body).backgroundColor,
			cardColor: getComputedStyle(card).color,
			varLow: getComputedStyle(document.documentElement).getPropertyValue("--md-sys-color-surface-container-low").trim(),
			cardVar: getComputedStyle(card).getPropertyValue("--md-sys-color-surface-container-low").trim(),
			cardStyle: card.getAttribute("style"),
			cardParent: card.closest(".entry")?.className ?? "",
			cardTag: card.tagName,
			cardOpacity: getComputedStyle(card).opacity,
			htmlAttr: document.documentElement.getAttribute("data-theme"),
			title: ratio(getComputedStyle(title).color, cardBg),
			metric: ratio(getComputedStyle(number).color, getComputedStyle(metric).backgroundColor),
			field: ratio(fieldColor, cardBg),
			select: ratio(selectColor, cardBg),
			control: ratio(getComputedStyle(controlValue).color, cardBg),
		};
	})()`;
	await waitForCardTheme(cdp, "light", ".zui-card", false);
	const firstTheme = (await cdp.evaluate<Record<string, unknown>>(contrastScript)) ?? {};
	await cdp.evaluate(`document.querySelector("#theme-toggle")?.shadowRoot?.querySelector("button")?.click()`);
	await waitForCardTheme(cdp, "dark", ".zui-card", false);
	const secondTheme = (await cdp.evaluate<Record<string, unknown>>(contrastScript)) ?? {};
	await cdp.evaluate(`document.querySelector("#theme-toggle")?.shadowRoot?.querySelector("button")?.click()`);
	await waitForCardTheme(cdp, "light", ".zui-card", false);
	const contrastKeys = ["title", "metric", "field", "select", "control"] as const;
	for (const [label, sample] of [
		["first", firstTheme],
		["second", secondTheme],
	] as const) {
		for (const key of contrastKeys) {
			if (Number(sample[key]) < 4.5)
				throw new Error(`卡片文字对比度不足(${label}/${key})：${JSON.stringify({ firstTheme, secondTheme })}`);
		}
	}
	if (firstTheme.cardBg === secondTheme.cardBg) throw new Error("卡片没有随明暗主题切换背景");
	pass(
		"浏览器: 卡片与输入控件在明暗主题下的文字对比度",
		`输入框 ${Number(firstTheme.field).toFixed(1)}/${Number(secondTheme.field).toFixed(1)}，下拉 ${Number(firstTheme.select).toFixed(1)}/${Number(secondTheme.select).toFixed(1)}`,
	);

	// Return the last card to defaults and clear the composer draft for later steps.
	await cdp.evaluate(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		card?.querySelector(".zui-reset")?.click();
		const draft = document.querySelector("#draft");
		if (draft?.value === "卡片重建时保留的草稿") {
			draft.value = "";
			draft.dispatchEvent(new Event("input", { bubbles: true }));
		}
	})()`);
}

async function pressKey(cdp: CdpSession, key: string, code: string, keyCode: number): Promise<void> {
	const text = key === "Enter" ? "\r" : key === " " ? " " : undefined;
	await cdp.call("Input.dispatchKeyEvent", {
		type: text === undefined ? "rawKeyDown" : "keyDown",
		key,
		code,
		windowsVirtualKeyCode: keyCode,
		nativeVirtualKeyCode: keyCode,
		...(text === undefined ? {} : { text }),
	});
	try {
		await cdp.call("Input.dispatchKeyEvent", {
			type: "keyUp",
			key,
			code,
			windowsVirtualKeyCode: keyCode,
			nativeVirtualKeyCode: keyCode,
		});
	} catch {
		// Best effort; the browser profile and process are torn down by the caller.
	}
}

async function centerOf(cdp: CdpSession, expression: string, label: string): Promise<{ x: number; y: number }> {
	const point = await cdp.evaluate<{ x: number; y: number; hit: boolean } | undefined>(`(() => {
		const el = ${expression};
		if (!el) return undefined;
		el.scrollIntoView?.({ block: "center", inline: "nearest" });
		const rect = el.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return undefined;
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		const hit = document.elementFromPoint(x, y);
		return { x, y, hit: !!hit && (hit === el || el.contains(hit) || hit.contains(el)) };
	})()`);
	if (!point?.hit) throw new Error(`找不到可见元素坐标：${label}`);
	return { x: point.x, y: point.y };
}

interface CardPointerGeometry {
	titleStart: { x: number; y: number };
	titleOutside: { x: number; y: number };
	summary: { x: number; y: number };
	outside: { x: number; y: number };
	titleText: string;
}

async function cardPointerGeometry(cdp: CdpSession, cardExpression: string): Promise<CardPointerGeometry> {
	const geometry = await cdp.evaluate<CardPointerGeometry | undefined>(`(() => {
		const card = ${cardExpression};
		if (!card) return undefined;
		card.scrollIntoView({ block: "center", inline: "nearest" });
		const title = card.querySelector(".zui-card-title");
		const summary = card.querySelector(".zui-menu-summary");
		if (!title || !summary) return undefined;
		const cr = card.getBoundingClientRect();
		const range = document.createRange();
		range.selectNodeContents(title);
		const tr = range.getBoundingClientRect();
		const sr = summary.getBoundingClientRect();
		const titleStart = { x: tr.left + 2, y: tr.top + tr.height / 2 };
		const center = rect => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
		const valid = p => p.x > 8 && p.y > 8 && p.x < innerWidth - 8 && p.y < innerHeight - 8;
		const interactive = ".zui-card, button, a, input, textarea, select, summary, md-text-button, md-icon-button, .session, .sidebar, .topbar, #interactions, .composer, [data-panel]";
		const candidates = [
			{ x: cr.left - 28, y: cr.top + Math.min(80, cr.height / 2) },
			{ x: cr.right + 28, y: cr.top + Math.min(80, cr.height / 2) },
			{ x: cr.left + cr.width / 2, y: cr.bottom + 28 },
			{ x: cr.left + cr.width / 2, y: cr.top - 28 },
		];
		const inspected = candidates
			.filter(valid)
			.map(point => ({ ...point, hit: document.elementFromPoint(point.x, point.y) }))
			.filter(entry => !!entry.hit && !card.contains(entry.hit));
		const safe = inspected.find(entry => !entry.hit.closest(interactive));
		const outside = safe ?? inspected[0];
		if (!outside) return undefined;
		const right = cr.right + 20 < innerWidth - 8 ? { x: cr.right + 20, y: titleStart.y } : undefined;
		return {
			titleStart,
			titleOutside: right ?? { x: outside.x, y: outside.y },
			summary: center(sr),
			outside: { x: outside.x, y: outside.y },
			titleText: title.textContent ?? "",
		};
	})()`);
	if (!geometry) throw new Error("找不到样例 A 卡片的可见交互坐标");
	return geometry;
}

interface SliderDragGeometry {
	start: { x: number; y: number };
	target: { x: number; y: number };
	release: { x: number; y: number };
	value0: number;
	targetValue: number;
}

async function prepareSliderDrag(cdp: CdpSession, cardExpression: string): Promise<SliderDragGeometry> {
	const geometry = await cdp.evaluate<SliderDragGeometry | undefined>(`(() => {
		const card = ${cardExpression};
		if (!card) return undefined;
		card.scrollIntoView({ block: "center", inline: "nearest" });
		card.querySelector(".zui-reset")?.click();
		const slider = card.querySelector("md-slider");
		const input = slider?.shadowRoot?.querySelector("input.end") ?? slider?.shadowRoot?.querySelector("input");
		const nub = slider?.shadowRoot?.querySelector(".handle.end .handleNub") ?? slider?.shadowRoot?.querySelector(".handleNub");
		if (!slider || !input) return undefined;
		const inputRect = input.getBoundingClientRect();
		const nubRect = nub?.getBoundingClientRect();
		const min = Number(slider.min);
		const max = Number(slider.max);
		const value0 = Number(slider.value);
		const thumb = nubRect && nubRect.width > 0 ? nubRect.width : 20;
		const usable = Math.max(1, inputRect.width - thumb);
		const xFor = value => inputRect.left + thumb / 2 + ((value - min) / (max - min)) * usable;
		const startX = nubRect && nubRect.width > 0 ? nubRect.left + nubRect.width / 2 : xFor(value0);
		const start = { x: startX, y: inputRect.top + inputRect.height / 2 };
		const targetValue = 5000;
		const target = { x: xFor(targetValue), y: start.y };
		const cardRect = card.getBoundingClientRect();
		let releaseY = cardRect.bottom + 24;
		if (releaseY > innerHeight - 8) releaseY = cardRect.top - 24;
		if (releaseY < 8) releaseY = Math.min(innerHeight - 8, cardRect.bottom + 12);
		window.__zuiRealDrag = { card, slider, value0 };
		window.__zuiDragSubmitBaseline = window.e2eSent.filter(item => item.command?.type === "chat.submit").length;
		window.__zuiToolEventCursor = window.e2eEvents.at(-1)?.seq ?? 0;
		window.__zuiToolRowsBefore = document.querySelectorAll(".tool-row").length;
		return {
			start,
			target,
			release: { x: target.x, y: releaseY },
			value0,
			targetValue,
		};
	})()`);
	if (!geometry) throw new Error("找不到可拖动的样例 A 滑块");
	return geometry;
}

async function verifyIntelligentUiRealPointer(cdp: CdpSession): Promise<void> {
	const aSelector = await findSampleACardExpression();
	const submitCount = async () =>
		(await cdp.evaluate<number>(`window.e2eSent.filter(item => item.command?.type === "chat.submit").length`)) ?? 0;

	// 1. Real mouse selection drag on the card title, released outside the card,
	// followed by a normal host render that would stay deferred if the pointer flag stuck.
	const titleGeometry = await cardPointerGeometry(cdp, aSelector);
	const submitsBeforeTitle = await submitCount();
	await cdp.mouseDown(titleGeometry.titleStart.x, titleGeometry.titleStart.y);
	for (let step = 1; step <= 6; step++) {
		await cdp.mouseMove(
			titleGeometry.titleStart.x + ((titleGeometry.titleOutside.x - titleGeometry.titleStart.x) * step) / 6,
			titleGeometry.titleStart.y + ((titleGeometry.titleOutside.y - titleGeometry.titleStart.y) * step) / 6,
		);
		await Bun.sleep(12);
	}
	await cdp.mouseUp(titleGeometry.titleOutside.x, titleGeometry.titleOutside.y);
	const selected = (await cdp.evaluate<string>(`window.getSelection()?.toString() ?? ""`)) ?? "";
	if (!selected.trim()) throw new Error("标题拖选没有选中文字");
	const capsule = await centerOf(cdp, `document.querySelector("#project-capsule")`, "项目入口");
	await cdp.mouseClick(capsule.x, capsule.y);
	await cdp.waitFor(`document.querySelector(".project-panel") !== null`, 15_000, "标题拖出松手后普通操作可以刷新工作台");
	await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
	await cdp.waitFor(`document.querySelector(".project-panel") === null`, 15_000, "关闭项目面板");
	if ((await submitCount()) !== submitsBeforeTitle) throw new Error("标题拖选触发了聊天发送");
	pass("浏览器: 真实鼠标在卡片标题拖选并移出松手，交互恢复且后续刷新正常", selected.trim());

	// 2. Real mouse menu interactions: same-card title, blank workspace and a menu item.
	const menuOpen = `${aSelector}.querySelector("details.zui-menu")?.hasAttribute("open") === true`;
	const menuSummary = () => centerOf(cdp, `${aSelector}.querySelector(".zui-menu-summary")`, "更多菜单按钮");
	let menuGeometry = await cardPointerGeometry(cdp, aSelector);
	let summaryPoint = await menuSummary();
	await cdp.mouseClick(summaryPoint.x, summaryPoint.y);
	await cdp.waitFor(menuOpen, 5_000, "真实点击展开更多菜单");
	await cdp.mouseClick(menuGeometry.titleStart.x, menuGeometry.titleStart.y);
	await cdp.waitFor(`!(${menuOpen})`, 5_000, "点击同卡标题关闭菜单");
	summaryPoint = await menuSummary();
	await cdp.mouseClick(summaryPoint.x, summaryPoint.y);
	await cdp.waitFor(menuOpen, 5_000, "再次展开更多菜单");
	menuGeometry = await cardPointerGeometry(cdp, aSelector);
	await cdp.mouseClick(menuGeometry.outside.x, menuGeometry.outside.y);
	await cdp.waitFor(`!(${menuOpen})`, 5_000, "点击工作台空白处关闭菜单");
	summaryPoint = await menuSummary();
	await cdp.mouseClick(summaryPoint.x, summaryPoint.y);
	await cdp.waitFor(menuOpen, 5_000, "展开菜单以点击菜单项");
	const rawItem = await centerOf(cdp, `${aSelector}.querySelector('[data-zui-action="toggle-raw"]')`, "查看原文菜单项");
	await cdp.mouseClick(rawItem.x, rawItem.y);
	await cdp.waitFor(
		`!(${menuOpen}) && !${aSelector}.querySelector(".zui-raw-text").hasAttribute("hidden")`,
		5_000,
		"真实点击菜单项执行操作并关闭菜单",
	);
	summaryPoint = await menuSummary();
	await cdp.mouseClick(summaryPoint.x, summaryPoint.y);
	await cdp.waitFor(menuOpen, 5_000, "再次展开菜单以收起原文");
	const rawItemAgain = await centerOf(cdp, `${aSelector}.querySelector('[data-zui-action="toggle-raw"]')`, "查看原文菜单项");
	await cdp.mouseClick(rawItemAgain.x, rawItemAgain.y);
	await cdp.waitFor(
		`!(${menuOpen}) && ${aSelector}.querySelector(".zui-raw-text").hasAttribute("hidden")`,
		5_000,
		"再次点击菜单项收起原文",
	);
	if ((await submitCount()) !== submitsBeforeTitle) throw new Error("真实点击菜单触发误导的聊天发送");
	pass("浏览器: 真实鼠标菜单同卡/空白/菜单项关闭路径正常且无误发送");

	// 3. Real mouse slider drag; the tool-result protocol event must arrive in the
	// browser before release, while the card node and value remain untouched.
	const drag = await prepareSliderDrag(cdp, aSelector);
	const submitsBeforeDrag = await submitCount();
	await cdp.mouseDown(drag.start.x, drag.start.y);
	for (let step = 1; step <= 6; step++) {
		await cdp.mouseMove(
			drag.start.x + ((drag.target.x - drag.start.x) * step) / 6,
			drag.start.y + ((drag.target.y - drag.start.y) * step) / 6,
		);
		await Bun.sleep(15);
	}
	const duringExpr = `(() => {
		const card = ${aSelector};
		const slider = card?.querySelector("md-slider");
		const value = Number(slider?.value);
		const metricText = card?.querySelector(".zui-metric-number")?.textContent ?? "";
		const metricNumber = Number(metricText.replace(/,/g, ""));
		const expected = Math.round(value * 0.02 * 100) / 100;
		return {
			sameCard: card === window.__zuiRealDrag.card,
			sameSlider: slider === window.__zuiRealDrag.slider,
			connected: !!card?.isConnected && !!slider?.isConnected,
			value,
			value0: window.__zuiRealDrag.value0,
			metricText,
			metricNumber,
			expected,
			submits: window.e2eSent.filter(item => item.command?.type === "chat.submit").length,
			submittedBefore: window.__zuiDragSubmitBaseline,
			toolEventObserved: window.e2eEvents.some(event =>
				event.seq > window.__zuiToolEventCursor
				&& event.type === "transcript.append"
				&& event.payload?.entries?.some(entry => entry.role === "tool" && entry.tool?.status === "succeeded"),
			),
			toolRows: document.querySelectorAll(".tool-row").length,
			toolRowsBefore: window.__zuiToolRowsBefore,
		};
	})()`;
	const checkBeforeRelease = (
		state: Record<string, unknown> | undefined,
		label: string,
	): { value: number } => {
		if (!state) throw new Error(`${label}：无法读取拖动状态`);
		if (state.sameCard !== true || state.sameSlider !== true || state.connected !== true)
			throw new Error(`${label}：拖动期间卡片或滑块节点被替换：${JSON.stringify(state)}`);
		if (!(Number(state.value) > Number(state.value0)) || Number(state.value) % 100 !== 0)
			throw new Error(`${label}：真实拖动没有改变滑块值：${JSON.stringify(state)}`);
		if (Number(state.metricNumber) !== Number(state.expected))
			throw new Error(`${label}：试算值与滑块不一致：${JSON.stringify(state)}`);
		if (Number(state.submits) !== Number(state.submittedBefore) + 1)
			throw new Error(`${label}：拖动期间聊天请求数量不符：${JSON.stringify(state)}`);
		if (state.toolEventObserved !== true)
			throw new Error(`${label}：尚未收到本轮工具结果协议事件：${JSON.stringify(state)}`);
		if (Number(state.toolRows) !== Number(state.toolRowsBefore))
			throw new Error(`${label}：工具结果行不应当提前替换拖动中的卡片：${JSON.stringify(state)}`);
		return { value: Number(state.value) };
	};
	// Submit the tool turn while the pointer is still held; wait on the WebSocket
	// event observed in the page, not on a DOM row that the host defers.
	await cdp.evaluate(`(() => {
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(intelligentUiToolPrompt)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#composer").requestSubmit();
	})()`);
	await cdp.waitFor(
		`window.e2eSent.filter(item => item.command?.type === "chat.submit").length > window.__zuiDragSubmitBaseline`,
		10_000,
		"真实拖动期间发送工具结果测试消息",
	);
	await cdp.waitFor(
		`window.e2eEvents.some(event =>
			event.seq > window.__zuiToolEventCursor
			&& event.type === "transcript.append"
			&& event.payload?.entries?.some(entry => entry.role === "tool" && entry.tool?.status === "succeeded"),
		)`,
		30_000,
		"浏览器实际收到本轮工具结果协议事件",
	);
	checkBeforeRelease(await cdp.evaluate<Record<string, unknown>>(duringExpr), "拖动中");
	// Move outside the card while still pressed, then verify the same node/value
	// immediately before releasing outside the card.
	await cdp.mouseMove(drag.release.x, drag.release.y);
	await Bun.sleep(60);
	const beforeReleaseState = await cdp.evaluate<Record<string, unknown>>(duringExpr);
	const beforeRelease = checkBeforeRelease(beforeReleaseState, "卡外松手前");
	await cdp.mouseUp(drag.release.x, drag.release.y);
	await cdp.waitFor(
		`(() => {
			const entries = [...document.querySelectorAll(".chat .role-assistant .entry-text")];
			return document.querySelectorAll(".tool-row").length > window.__zuiToolRowsBefore
				&& entries.some(entry => entry.textContent.includes("TOOL_INSERTION_DONE"))
				&& document.querySelector(".session.active .status-idle") !== null
				&& window.e2eSent.filter(item => item.command?.type === "chat.submit").length === window.__zuiDragSubmitBaseline + 1;
		})()`,
		30_000,
		"卡外松手后显示工具结果、最终正文并回到空闲",
	);
	const afterRelease = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = ${aSelector};
		const value = Number(card?.querySelector("md-slider")?.value);
		const metricText = card?.querySelector(".zui-metric-number")?.textContent ?? "";
		return {
			value,
			metricNumber: Number(metricText.replace(/,/g, "")),
			expected: Math.round(value * 0.02 * 100) / 100,
			submits: window.e2eSent.filter(item => item.command?.type === "chat.submit").length,
			submittedBefore: window.__zuiDragSubmitBaseline,
			replacedNode: card !== window.__zuiRealDrag.card,
		};
	})()`)) ?? {};
	if (
		Number(afterRelease.value) !== beforeRelease.value ||
		Number(afterRelease.metricNumber) !== Number(afterRelease.expected) ||
		Number(afterRelease.submits) !== Number(afterRelease.submittedBefore) + 1
	)
		throw new Error(`松手刷新后卡片状态或请求数量异常：${JSON.stringify(afterRelease)}`);
	// A later ordinary action must still be able to force a host render.
	const capsuleAfter = await centerOf(cdp, `document.querySelector("#project-capsule")`, "项目入口");
	await cdp.mouseClick(capsuleAfter.x, capsuleAfter.y);
	await cdp.waitFor(`document.querySelector(".project-panel") !== null`, 15_000, "松手后普通操作可以刷新工作台");
	await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
	await cdp.waitFor(`document.querySelector(".project-panel") === null`, 15_000, "关闭项目面板");
	pass(
		"浏览器: 真实鼠标拖动滑块、工具事件到达后卡外松手，状态与刷新正常",
		`value=${beforeRelease.value}, metric=${String(afterRelease.metricNumber)}`,
	);

	// 4. An urgent approval request must render while a real pointer interaction is held.
	let approvalGeometry = await cardPointerGeometry(cdp, aSelector);
	const submitsBeforeApproval = await submitCount();
	await cdp.mouseDown(approvalGeometry.titleStart.x, approvalGeometry.titleStart.y);
	await cdp.mouseMove(approvalGeometry.titleStart.x + 8, approvalGeometry.titleStart.y);
	await cdp.evaluate(`(() => {
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(intelligentUiApprovalPrompt)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#composer").requestSubmit();
	})()`);
	await cdp.waitFor(
		`(() => {
			const card = document.querySelector("#interactions .file-approval");
			return !!card
				&& card.textContent.includes(${JSON.stringify(intelligentUiApprovalFile)})
				&& card.querySelector("[data-decision=deny]") !== null;
		})()`,
		30_000,
		"真实拖动交互期间审批请求即时显示",
	);
	await cdp.mouseUp(approvalGeometry.titleOutside.x, approvalGeometry.titleOutside.y);
	const deny = await centerOf(cdp, `document.querySelector("#interactions .file-approval [data-decision=deny]")`, "审批拒绝按钮");
	await cdp.mouseClick(deny.x, deny.y);
	await cdp.waitFor(
		`(() => {
			const entries = [...document.querySelectorAll(".chat .role-assistant .entry-text")];
			return !document.querySelector("#interactions .file-approval")
				&& entries.some(entry => entry.textContent.includes("UI_APPROVAL_DONE"))
				&& document.querySelector(".session.active .status-idle") !== null
				&& window.e2eSent.filter(item => item.command?.type === "chat.submit").length === ${submitsBeforeApproval + 1};
		})()`,
		30_000,
		"交互期间审批拒绝后回合结束",
	);
	pass("浏览器: 真实拖动交互期间紧急审批可达且不产生额外请求");

	// 5. An active stop must remain reachable and render its stopped state during interaction.
	await setDraftWithReceipt(cdp, `${stopPrompt} (real pointer)`);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector("#stop:not([disabled])") !== null
			&& document.querySelector("#reply-status")?.textContent === "正在输出正文"`,
		30_000,
		"长回答开始输出并显示停止操作",
	);
	approvalGeometry = await cardPointerGeometry(cdp, aSelector);
	await cdp.mouseDown(approvalGeometry.titleStart.x, approvalGeometry.titleStart.y);
	await cdp.mouseMove(approvalGeometry.titleStart.x + 8, approvalGeometry.titleStart.y);
	const stopMark = (await cdp.evaluate<number>(`window.e2eSent.filter(item => item.command?.type === "chat.stop").length`)) ?? 0;
	await cdp.evaluate(`document.querySelector("#stop")?.click()`);
	try {
		await cdp.waitFor(
			`window.e2eSent.filter(item => item.command?.type === "chat.stop").length === ${stopMark + 1}
				&& document.querySelector("#stop") === null
				&& [...document.querySelectorAll(".chat .role-notice .entry-text")].some(entry => entry.textContent === "回答已停止")
				&& document.querySelector(".session.active .status-stopped") !== null`,
			30_000,
			"真实拖动交互期间停止请求立即生效并显示停止状态",
		);
	} catch (error) {
		const debug = await cdp.evaluate(`(() => ({
			stopSent: window.e2eSent.filter(item => item.command?.type === "chat.stop").length,
			stopMark: ${stopMark},
			stopButton: !!document.querySelector("#stop"),
			stopDisabled: document.querySelector("#stop")?.disabled ?? null,
			sessionHtml: document.querySelector(".session.active")?.className ?? "",
			statusText: document.querySelector("#reply-status")?.textContent ?? "",
			notices: [...document.querySelectorAll(".chat .role-notice .entry-text")].map(entry => entry.textContent),
			running: window.e2eEvents.filter(event => event.type === "runtime").slice(-3).map(event => ({ status: event.payload?.status, outcome: event.payload?.outcome })),
		}))()`);
		throw new Error(`${error instanceof Error ? error.message : String(error)}：${JSON.stringify(debug)}`);
	}
	await cdp.mouseUp(approvalGeometry.titleOutside.x, approvalGeometry.titleOutside.y);
	pass("浏览器: 真实拖动交互期间停止操作可达且状态即时显示");
}

async function waitForCardTheme(
	cdp: CdpSession,
	theme: "light" | "dark",
	selector = ".zui-card",
	setTheme = true,
): Promise<void> {
	if (setTheme) await cdp.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
	try {
		await cdp.waitFor(
			`(() => {
				if (document.documentElement.dataset.theme !== ${JSON.stringify(theme)}) return false;
				const cards = [...document.querySelectorAll(${JSON.stringify(selector)})];
				if (!cards.length) return false;
				const hex = getComputedStyle(document.documentElement)
					.getPropertyValue("--md-sys-color-surface-container-low")
					.trim();
				const match = /^#([0-9a-f]{6})$/i.exec(hex);
				if (!match) return false;
				const value = match[1];
				const expected =
					"rgb(" +
					parseInt(value.slice(0, 2), 16) +
					"," +
					parseInt(value.slice(2, 4), 16) +
					"," +
					parseInt(value.slice(4, 6), 16) +
					")";
				const normalize = input => input.replace(/ /g, "");
				return cards.every(card => normalize(getComputedStyle(card).backgroundColor) === expected);
			})()`,
			5_000,
			`等待${theme === "light" ? "浅色" : "深色"}主题卡片样式生效`,
		);
	} catch (error) {
		const debug = await cdp.evaluate(`(() => {
			const cards = [...document.querySelectorAll(${JSON.stringify(selector)})];
			return {
				theme: document.documentElement.dataset.theme ?? null,
				varLow: getComputedStyle(document.documentElement).getPropertyValue("--md-sys-color-surface-container-low").trim(),
				cardCount: cards.length,
				backgrounds: cards.map(card => getComputedStyle(card).backgroundColor),
				body: getComputedStyle(document.body).backgroundColor,
			};
		})()`);
		throw new Error(`${error instanceof Error ? error.message : String(error)}：${JSON.stringify(debug)}`);
	}
}

async function verifyIntelligentUiNarrowChart(
	cdp: CdpSession,
	outDir: string,
): Promise<NonNullable<BrowserEvidence["v02"]>> {
	const previousTheme = await cdp.evaluate<string | null>(`document.documentElement.dataset.theme`);
	const summary: NonNullable<BrowserEvidence["v02"]> = {
		checks: 0,
		failures: 0,
		screenshots: [],
		measurements: [],
	};
	const screenshot = async (name: string): Promise<void> => {
		const image = await cdp.call<{ data: string }>("Page.captureScreenshot", { format: "png" });
		const file = path.join(outDir, `${name}-${Date.now()}.png`);
		await Bun.write(file, Buffer.from(image.data, "base64"));
		summary.screenshots.push(file);
	};
	const setMessageWidth = async (target: number): Promise<void> => {
		await cdp.evaluate(`(() => {
			let style = document.getElementById("e2e-v02-width");
			if (!style) {
				style = document.createElement("style");
				style.id = "e2e-v02-width";
				document.head.append(style);
			}
			window.__v02SetChatWidth = width => {
				style.dataset.width = String(width);
				style.textContent = ".chat{width:" + width + "px !important;max-width:" + width
					+ "px !important;flex:0 0 " + width + "px !important;margin-left:auto;margin-right:auto;}";
			};
			window.__v02ClearChatWidth = () => style.remove();
			window.__v02SetChatWidth(${target + 80});
		})()`);
		for (let attempt = 0; attempt < 4; attempt++) {
			const widths = await cdp.evaluate<{ content: number }>(`(() => {
				const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
				if (!card) return undefined;
				const style = getComputedStyle(card);
				return { content: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
			})()`);
			if (!widths) return;
			const diff = target - widths.content;
			if (Math.abs(diff) <= 1) return;
			await cdp.evaluate(`(() => {
				const style = document.getElementById("e2e-v02-width");
				window.__v02SetChatWidth(Number(style.dataset.width) + ${diff});
			})()`);
		}
	};
	const measure = () =>
		cdp.evaluate<Record<string, unknown>[]>(`(() => {
			const inspect = card => {
				const style = getComputedStyle(card);
				const padL = parseFloat(style.paddingLeft);
				const padR = parseFloat(style.paddingRight);
				const rect = card.getBoundingClientRect();
				const contentLeft = rect.left + parseFloat(style.borderLeftWidth) + padL;
				const contentRight = rect.right - parseFloat(style.borderRightWidth) - padR;
				const rows = [...card.querySelectorAll(".zui-bar-row")].map(row => {
					const rowRect = row.getBoundingClientRect();
					const label = row.querySelector(".zui-bar-label");
					const track = row.querySelector(".zui-bar-track");
					const value = row.querySelector(".zui-bar-value");
					const box = element => {
						const box = element.getBoundingClientRect();
						return {
							left: box.left,
							right: box.right,
							top: box.top,
							bottom: box.bottom,
							width: box.width,
							height: box.height,
							scrollWidth: element.scrollWidth,
							clientWidth: element.clientWidth,
						};
					};
					return {
						text: { label: label.textContent, value: value.textContent },
						row: { ...box(row), left: rowRect.left, right: rowRect.right, top: rowRect.top, bottom: rowRect.bottom },
						label: box(label),
						track: box(track),
						value: box(value),
					};
				});
				const unit = card.querySelector(".zui-chart-unit");
				const chart = card.querySelector(".zui-bar-chart");
				const transcript = document.querySelector(".chat > .transcript");
				const entry = card.closest(".entry");
				const chat = document.querySelector(".chat");
				return {
					title: card.querySelector(".zui-card-title")?.textContent ?? "",
					theme: document.documentElement.dataset.theme ?? "system",
					viewport: { width: innerWidth, height: innerHeight },
					page: {
						scrollWidth: document.documentElement.scrollWidth,
						clientWidth: document.documentElement.clientWidth,
					},
					chat: chat
						? {
								scrollWidth: chat.scrollWidth,
								clientWidth: chat.clientWidth,
								width: chat.getBoundingClientRect().width,
							}
						: null,
					transcript: transcript
						? { scrollWidth: transcript.scrollWidth, clientWidth: transcript.clientWidth }
						: null,
					entry: entry ? { scrollWidth: entry.scrollWidth, clientWidth: entry.clientWidth } : null,
					card: {
						left: rect.left,
						right: rect.right,
						width: rect.width,
						clientWidth: card.clientWidth,
						scrollWidth: card.scrollWidth,
						contentWidth: card.clientWidth - padL - padR,
						contentLeft,
						contentRight,
					},
					chart: chart ? { scrollWidth: chart.scrollWidth, clientWidth: chart.clientWidth } : null,
					rows,
					unit: unit
						? {
								text: unit.textContent,
								...(() => {
									const box = unit.getBoundingClientRect();
									return {
										left: box.left,
										right: box.right,
										width: box.width,
										height: box.height,
										scrollWidth: unit.scrollWidth,
										clientWidth: unit.clientWidth,
									};
								})(),
							}
						: null,
					menuSummary: card.querySelector(".zui-menu-summary")?.tagName ?? null,
				};
			};
			return [...document.querySelectorAll(".zui-card")]
				.filter(card => card.querySelector(".zui-bar-chart"))
				.map(inspect);
		})()`);
	const issuesFor = (measurements: Record<string, unknown>[], target: number, viewport: number): string[] => {
		const issues: string[] = [];
		const expected: Record<string, { labels: string[]; values: string[]; unit: string }> = {
			窄屏测试: {
				labels: ["长标签下的请求数量", "负数", "零"],
				values: [
					"1,000,000,000,000 requests per millisecond",
					"-123,456,789 requests per millisecond",
					"0 requests per millisecond",
				],
				unit: "单位：requests per millisecond",
			},
			连续英文: {
				labels: ["continuousEnglishLabelWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ"],
				values: ["-123,456,789 requests per millisecond"],
				unit: "单位：requests per millisecond",
			},
		};
		for (const raw of measurements) {
			const item = raw as {
				title: string;
				page: { scrollWidth: number; clientWidth: number };
				chat: { scrollWidth: number; clientWidth: number } | null;
				transcript: { scrollWidth: number; clientWidth: number } | null;
				entry: { scrollWidth: number; clientWidth: number } | null;
				card: { scrollWidth: number; clientWidth: number; contentWidth: number; contentLeft: number; contentRight: number };
				chart: { scrollWidth: number; clientWidth: number } | null;
				rows: {
					text: { label: string; value: string };
					row: { scrollWidth: number; clientWidth: number };
					label: { left: number; right: number; top: number; bottom: number; scrollWidth: number; clientWidth: number };
					track: { left: number; right: number; top: number; bottom: number; width: number; height: number; scrollWidth: number; clientWidth: number };
					value: { left: number; right: number; top: number; bottom: number; scrollWidth: number; clientWidth: number };
				}[];
				unit: { text: string; left: number; right: number; scrollWidth: number; clientWidth: number } | null;
			};
			const prefix = `${viewport}px 视口/${target}px 消息宽度/${item.title}`;
			if (item.page.scrollWidth > item.page.clientWidth + 1)
				issues.push(`${prefix}: 页面横向溢出 ${item.page.scrollWidth}>${item.page.clientWidth}`);
			if (item.chat && item.chat.scrollWidth > item.chat.clientWidth + 1)
				issues.push(`${prefix}: 会话区横向溢出 ${item.chat.scrollWidth}>${item.chat.clientWidth}`);
			if (item.transcript && item.transcript.scrollWidth > item.transcript.clientWidth + 1)
				issues.push(`${prefix}: 消息区横向溢出 ${item.transcript.scrollWidth}>${item.transcript.clientWidth}`);
			if (item.entry && item.entry.scrollWidth > item.entry.clientWidth + 1)
				issues.push(`${prefix}: 消息条目横向溢出 ${item.entry.scrollWidth}>${item.entry.clientWidth}`);
			if (item.card.scrollWidth > item.card.clientWidth + 1)
				issues.push(`${prefix}: 卡片横向溢出 ${item.card.scrollWidth}>${item.card.clientWidth}`);
			if (Math.abs(item.card.contentWidth - target) > 2)
				issues.push(`${prefix}: 实际消息内容宽度 ${Math.round(item.card.contentWidth)} 未达到 ${target}`);
			if (item.chart && item.chart.scrollWidth > item.chart.clientWidth + 1)
				issues.push(`${prefix}: 图表横向溢出 ${item.chart.scrollWidth}>${item.chart.clientWidth}`);
			const overlap = (
				a: { left: number; right: number; top: number; bottom: number },
				b: { left: number; right: number; top: number; bottom: number },
			) =>
				Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
				Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
			const expectedCard = expected[item.title];
			for (const [index, row] of item.rows.entries()) {
				const label = `行${index + 1}`;
				if (row.row.scrollWidth > row.row.clientWidth + 1)
					issues.push(`${prefix} ${label}: 行横向溢出 ${row.row.scrollWidth}>${row.row.clientWidth}`);
				for (const [name, box] of [
					["标签", row.label],
					["轨道", row.track],
					["数值", row.value],
				] as const) {
					if (box.left < item.card.contentLeft - 1 || box.right > item.card.contentRight + 1)
						issues.push(`${prefix} ${label}: ${name}超出卡片内容区`);
					if (box.scrollWidth > box.clientWidth + 1)
						issues.push(`${prefix} ${label}: ${name}被裁切 ${box.scrollWidth}>${box.clientWidth}`);
				}
				if (row.track.width <= 0 || row.track.height <= 0) issues.push(`${prefix} ${label}: 轨道不可见`);
				if (overlap(row.label, row.track)) issues.push(`${prefix} ${label}: 标签与轨道重叠`);
				if (overlap(row.track, row.value)) issues.push(`${prefix} ${label}: 轨道与数值重叠`);
				if (overlap(row.label, row.value)) issues.push(`${prefix} ${label}: 标签与数值重叠`);
				if (expectedCard) {
					if (row.text.label !== expectedCard.labels[index])
						issues.push(`${prefix} ${label}: 标签文本不完整 ${JSON.stringify(row.text.label)}`);
					if (row.text.value !== expectedCard.values[index])
						issues.push(`${prefix} ${label}: 数值文本不完整 ${JSON.stringify(row.text.value)}`);
				}
			}
			if (item.unit) {
				if (expectedCard && item.unit.text !== expectedCard.unit)
					issues.push(`${prefix}: 单位说明被改写 ${JSON.stringify(item.unit.text)}`);
				if (item.unit.left < item.card.contentLeft - 1 || item.unit.right > item.card.contentRight + 1)
					issues.push(`${prefix}: 单位说明超出卡片内容区`);
				if (item.unit.scrollWidth > item.unit.clientWidth + 1)
					issues.push(`${prefix}: 单位说明被裁切 ${item.unit.scrollWidth}>${item.unit.clientWidth}`);
			}
		}
		return issues;
	};

	try {
		await setDraftWithReceipt(cdp, intelligentUiNarrowChartPrompt);
		await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
		await cdp.waitFor(
			`(() => {
				const cards = [...document.querySelectorAll(".zui-card")];
				return cards.filter(card => card.querySelector(".zui-bar-chart")).length >= 2
					&& cards.some(card => card.textContent.includes("窄屏测试"));
			})()`,
			30_000,
			"浏览器挂载窄屏柱状图卡片",
		);
		await cdp.waitFor(
			`document.querySelector(".session.active .status-idle") !== null
				&& document.querySelectorAll(".zui-card .zui-bar-row").length >= 4`,
			30_000,
			"窄屏图表回合结束",
		);

		for (const viewport of [1440, 1024, 768]) {
			await cdp.call("Emulation.setDeviceMetricsOverride", {
				width: viewport,
				height: 900,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await cdp.waitFor(`innerWidth === ${viewport}`, 5_000, `设置 ${viewport}px 视口`);
			for (const target of [320, 480]) {
				await setMessageWidth(target);
				for (const theme of ["light", "dark"] as const) {
					await waitForCardTheme(cdp, theme);
					const measurements = (await measure()) ?? [];
					const key = `${viewport}-${target}-${theme}`;
					const issues = issuesFor(measurements, target, viewport);
					summary.checks++;
					summary.measurements.push({
						key,
						theme,
						viewport,
						target,
						messageWidth: (measurements[0] as { card?: { contentWidth?: number } } | undefined)?.card
							?.contentWidth,
						issues,
						cards: measurements.map(item => ({
							title: (item as { title?: string }).title,
							card: (item as { card?: unknown }).card,
							chart: (item as { chart?: unknown }).chart,
						})),
					});
					await cdp.evaluate(`(() => {
						const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
						card?.scrollIntoView({ block: "center" });
					})()`);
					await screenshot(`v02-${viewport}px-viewport-${target}px-message-${theme}`);
					if (issues.length) {
						summary.failures++;
						fail(`浏览器: V02 ${theme === "light" ? "浅色" : "深色"} ${viewport}px 视口 ${target}px 消息宽度柱状图`, issues.join("；"));
					} else
						pass(
							`浏览器: V02 ${theme === "light" ? "浅色" : "深色"} ${viewport}px 视口 ${target}px 消息宽度柱状图`,
							`卡片内容宽 ${Math.round((measurements[0] as { card?: { contentWidth?: number } } | undefined)?.card?.contentWidth ?? 0)}px，无溢出`,
						);
				}
			}
		}

		// Narrow menu must not be clipped and the keyboard reaches its summary with a visible focus ring.
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width: 768,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await setMessageWidth(320);
		await waitForCardTheme(cdp, "light");
		const menuCheck = (await cdp.evaluate<Record<string, unknown>>(`(() => {
			const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
			const summary = card?.querySelector(".zui-menu-summary");
			const entry = card?.closest(".entry");
			entry?.focus?.();
			return {
				focusable: summary ? summary.tabIndex >= 0 : false,
				tag: summary?.tagName ?? null,
			};
			})()`)) ?? {};
		if (menuCheck.focusable !== true) {
			summary.failures++;
			fail("浏览器: V02 窄屏图表菜单可聚焦", JSON.stringify(menuCheck));
		} else {
			await pressKey(cdp, "Tab", "Tab", 9);
			const focused = (await cdp.evaluate<Record<string, unknown>>(`(() => {
				const active = document.activeElement;
				const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
				const summary = card?.querySelector(".zui-menu-summary");
				const style = summary ? getComputedStyle(summary) : null;
				return {
					isSummary: active === summary,
					matchesFocusVisible: summary?.matches?.(":focus-visible") ?? false,
					outlineStyle: style?.outlineStyle ?? "",
					outlineWidth: style?.outlineWidth ?? "",
				};
			})()`)) ?? {};
			await cdp.evaluate(`(() => {
				const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
				card?.querySelector(".zui-menu-summary")?.click();
			})()`);
			await cdp.waitFor(
				`(() => {
					const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
					return card?.querySelector("details.zui-menu")?.hasAttribute("open") === true;
				})()`,
				5_000,
				"窄屏图表菜单展开",
			);
			const panel = (await cdp.evaluate<Record<string, unknown>>(`(() => {
				const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
				const panel = card?.querySelector(".zui-menu-panel");
				if (!panel) return { present: false };
				const rect = panel.getBoundingClientRect();
				return {
					present: true,
					left: rect.left,
					right: rect.right,
					top: rect.top,
					bottom: rect.bottom,
					viewportWidth: innerWidth,
					viewportHeight: innerHeight,
					visible: rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
				};
			})()`)) ?? {};
			await screenshot("v02-768px-viewport-320px-message-menu-light");
			await cdp.evaluate(`(() => {
				const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
				card?.querySelector(".zui-menu-summary")?.click();
			})()`);
			if (
				focused.isSummary !== true ||
				focused.matchesFocusVisible !== true ||
				focused.outlineStyle === "none" ||
				focused.outlineWidth === "0px" ||
				panel.present !== true ||
				panel.visible !== true
			) {
				summary.failures++;
				fail("浏览器: V02 窄屏图表菜单、焦点环与键盘顺序", JSON.stringify({ focused, panel }));
			} else pass("浏览器: V02 窄屏图表菜单不被裁切，焦点环可见且键盘可达");
		}

		// 200% zoom on a desktop viewport.
		await cdp.evaluate(`window.__v02ClearChatWidth?.()`);
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width: 1280,
			height: 800,
			deviceScaleFactor: 1,
			mobile: false,
		});
		await cdp.evaluate(`document.documentElement.style.zoom = "2"`);
		await cdp.waitFor(`innerWidth === 1280`, 5_000, "设置 200% 缩放视口");
		for (const theme of ["light", "dark"] as const) {
			await waitForCardTheme(cdp, theme);
			const measurements = (await measure()) ?? [];
			const issues = issuesFor(measurements, 640, 1280).filter(issue => !issue.includes("未达到"));
			summary.checks++;
			summary.measurements.push({ key: `zoom200-${theme}`, theme, viewport: 1280, zoom: 2, issues });
			for (let attempt = 0; attempt < 5; attempt++) {
				const positioned = await cdp.evaluate(`(() => {
					const card = [...document.querySelectorAll(".zui-card")].find(item => item.textContent.includes("窄屏测试"));
					const chart = card?.querySelector(".zui-bar-chart");
					const transcript = card?.closest(".transcript");
					if (!chart || !transcript) return false;
					const view = transcript.getBoundingClientRect();
					const target = chart.getBoundingClientRect();
					if (target.top >= view.top - 2 && target.top <= view.top + 40) return true;
					const zoom = Number(getComputedStyle(document.documentElement).zoom) || 1;
					transcript.scrollTop += (target.top - view.top - 8) / zoom;
					return false;
				})()`);
				if (positioned) break;
				await Bun.sleep(100);
			}
			await Bun.sleep(100);
			await screenshot(`v02-zoom200-${theme}`);
			if (issues.length) {
				summary.failures++;
				fail(`浏览器: V02 200% 缩放 ${theme === "light" ? "浅色" : "深色"} 柱状图`, issues.join("；"));
			} else pass(`浏览器: V02 200% 缩放 ${theme === "light" ? "浅色" : "深色"} 柱状图无溢出`);
		}
		await cdp.evaluate(`document.documentElement.style.zoom = ""`);
	} finally {
		await cdp.evaluate(`window.__v02ClearChatWidth?.()`).catch(() => undefined);
		await cdp.evaluate(`document.documentElement.style.zoom = ""`).catch(() => undefined);
		await cdp.call("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
		if (previousTheme) await cdp.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(previousTheme)}`).catch(() => undefined);
	}
	return summary;
}

async function verifyIntelligentUiTabs(cdp: CdpSession): Promise<void> {
	await setDraftWithReceipt(cdp, intelligentUiTabsPrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return !!card && !!card.querySelector(".zui-tabs")
				&& card.querySelectorAll(".zui-tabpanel").length === 2
				&& card.querySelectorAll(".zui-bar-row").length === 3
				&& card.querySelectorAll(".zui-sortable tbody tr").length === 3;
		})()`,
		30_000,
		"浏览器挂载样例 B 标签页卡片",
	);
	await cdp.waitFor(`document.querySelector(".session.active .status-idle") !== null`, 15_000, "标签页回合结束");
	pass("浏览器: 样例 B 标签页/柱状图/表格挂载");

	const switchTab = async (index: number): Promise<void> => {
		await cdp.evaluate(`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			const tab = card.querySelectorAll("md-secondary-tab")[${index}];
			const target = tab?.shadowRoot?.querySelector(".button") ?? tab;
			target?.click();
		})()`);
		await cdp.waitFor(
			`(() => {
				const card = [...document.querySelectorAll(".zui-card")].at(-1);
				const panels = [...card.querySelectorAll(".zui-tabpanel")];
				return !panels[${index}].hasAttribute("hidden")
					&& panels.every((panel, panelIndex) => panelIndex === ${index} || panel.hasAttribute("hidden"));
			})()`,
			5_000,
			`切换到第 ${index + 1} 个标签页`,
		);
	};
	await cdp.evaluate(`window.__zuiTabsCard = [...document.querySelectorAll(".zui-card")].at(-1)`);
	await switchTab(1);
	const firstData = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = window.__zuiTabsCard;
		const rows = [...card.querySelectorAll(".zui-sortable tbody tr")].map(row =>
			[...row.querySelectorAll("td")].map(cell => cell.textContent.trim()));
		const headers = [...card.querySelectorAll(".zui-sortable th")];
		const hiddenPanel = card.querySelectorAll(".zui-tabpanel")[0];
		const hiddenButton = hiddenPanel?.querySelector("button");
		return {
			rows,
			sort: headers.map(header => header.getAttribute("aria-sort")),
			hiddenFocusable: hiddenButton ? hiddenButton.getClientRects().length > 0 : false,
		};
	})()`)) ?? {};
	if (
		JSON.stringify(firstData.rows) !== JSON.stringify([["A", "120"], ["B", "95"], ["C", "80"]]) ||
		JSON.stringify(firstData.sort) !== JSON.stringify(["none", "none"]) ||
		firstData.hiddenFocusable !== false
	)
		throw new Error(`样例 B 数据页初始状态异常：${JSON.stringify(firstData)}`);

	// Table header sorting: ascending, descending, original; state survives tab switches.
	const sortState = async (): Promise<Record<string, unknown>> =>
		(await cdp.evaluate<Record<string, unknown>>(`(() => {
			const card = window.__zuiTabsCard;
			return {
				rows: [...card.querySelectorAll(".zui-sortable tbody tr")].map(row =>
					[...row.querySelectorAll("td")].map(cell => cell.textContent.trim())),
				sort: [...card.querySelectorAll(".zui-sortable th")].map(header => header.getAttribute("aria-sort")),
				icons: [...card.querySelectorAll(".zui-sort-icon")].map(icon => icon.textContent),
			};
		})()`)) ?? {};
	await cdp.evaluate(`window.__zuiTabsCard.querySelectorAll(".zui-sort-button")[1].click()`);
	const ascending = await sortState();
	expectRowOrder(ascending.rows, ["C", "80", "B", "95", "A", "120"], "表格升序");
	if (JSON.stringify(ascending.sort) !== JSON.stringify(["none", "ascending"]))
		throw new Error(`表格升序 aria-sort 异常：${JSON.stringify(ascending)}`);
	await switchTab(0);
	await switchTab(1);
	const afterSwitch = await sortState();
	if (JSON.stringify(afterSwitch.rows) !== JSON.stringify(ascending.rows) || JSON.stringify(afterSwitch.sort) !== JSON.stringify(ascending.sort))
		throw new Error("切换标签页后表格排序状态丢失");
	// Keyboard sorting on the focused header button.
	await cdp.evaluate(`window.__zuiTabsCard.querySelectorAll(".zui-sort-button")[1].focus()`);
	await pressKey(cdp, "Enter", "Enter", 13);
	const descending = await cdp.waitFor(
		`(() => {
			const card = window.__zuiTabsCard;
			const sort = [...card.querySelectorAll(".zui-sortable th")].map(header => header.getAttribute("aria-sort"));
			if (sort[1] !== "descending") return null;
			return { rows: [...card.querySelectorAll(".zui-sortable tbody tr")].map(row =>
				[...row.querySelectorAll("td")].map(cell => cell.textContent.trim())), sort };
		})()`,
		5_000,
		"键盘 Enter 切换表格降序",
	) as Record<string, unknown>;
	expectRowOrder(descending.rows, ["A", "120", "B", "95", "C", "80"], "表格降序");
	await cdp.evaluate(`window.__zuiTabsCard.querySelectorAll(".zui-sort-button")[1].focus()`);
	await pressKey(cdp, " ", "Space", 32);
	const original = await cdp.waitFor(
		`(() => {
			const card = window.__zuiTabsCard;
			const sort = [...card.querySelectorAll(".zui-sortable th")].map(header => header.getAttribute("aria-sort"));
			if (sort[1] !== "none") return null;
			return { rows: [...card.querySelectorAll(".zui-sortable tbody tr")].map(row =>
				[...row.querySelectorAll("td")].map(cell => cell.textContent.trim())), sort };
		})()`,
		5_000,
		"键盘 Space 恢复表格原序",
	) as Record<string, unknown>;
	expectRowOrder(original.rows, ["A", "120", "B", "95", "C", "80"], "表格原序");

	// Tabs keyboard: focus the active tab and move with ArrowLeft/ArrowRight.
	await cdp.evaluate(`(() => {
		const tab = window.__zuiTabsCard.querySelectorAll("md-secondary-tab")[1];
		(tab?.shadowRoot?.querySelector("[tabindex]") ?? tab)?.focus();
	})()`);
	await pressKey(cdp, "ArrowLeft", "ArrowLeft", 37);
	const keyboardTab = await cdp.waitFor(
		`(() => {
			const card = window.__zuiTabsCard;
			const tabs = card.querySelector("md-tabs");
			const panels = [...card.querySelectorAll(".zui-tabpanel")];
			return !panels[0].hasAttribute("hidden") && panels[1].hasAttribute("hidden") && tabs.activeTabIndex === 0
				? true
				: null;
		})()`,
		5_000,
		"键盘方向键切换标签页",
	);
	if (keyboardTab !== true) throw new Error("方向键没有切回第一个标签页");

	// Reset restores initial tab and original table order.
	await switchTab(1);
	await cdp.evaluate(`window.__zuiTabsCard.querySelectorAll(".zui-sort-button")[1].click()`);
	await cdp.evaluate(`window.__zuiTabsCard.querySelector(".zui-reset").click()`);
	const resetState = await cdp.waitFor(
		`(() => {
			const card = window.__zuiTabsCard;
			const panels = [...card.querySelectorAll(".zui-tabpanel")];
			const sort = [...card.querySelectorAll(".zui-sortable th")].map(header => header.getAttribute("aria-sort"));
			if (panels[0].hasAttribute("hidden") || !panels[1].hasAttribute("hidden") || sort[1] !== "none") return null;
			return { rows: [...card.querySelectorAll(".zui-sortable tbody tr")].map(row =>
				[...row.querySelectorAll("td")].map(cell => cell.textContent.trim())) };
		})()`,
		5_000,
		"重置恢复初始标签页和表格原序",
	) as Record<string, unknown>;
	expectRowOrder(resetState.rows, ["A", "120", "B", "95", "C", "80"], "重置后表格原序");
	pass("浏览器: 样例 B 标签页、柱状图、表格三次排序/键盘操作与重置");
}

function expectRowOrder(rows: unknown, expected: string[], label: string): void {
	const flattened = Array.isArray(rows) ? rows.flat().map(value => String(value)) : [];
	if (JSON.stringify(flattened) !== JSON.stringify(expected))
		throw new Error(`${label}异常：${JSON.stringify(rows)}`);
}

async function verifyIntelligentUiGrid(cdp: CdpSession): Promise<void> {
	await setDraftWithReceipt(cdp, intelligentUiGridPrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return !!card && !!card.querySelector(".zui-grid")
				&& card.querySelectorAll(".zui-line-point").length === 4
				&& card.querySelectorAll(".zui-legend-item").length === 2
				&& !!card.querySelector(".zui-collapse");
		})()`,
		30_000,
		"浏览器挂载样例 C 网格卡片",
	);
	await cdp.waitFor(`document.querySelector(".session.active .status-idle") !== null`, 15_000, "网格回合结束");
	const grid = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		window.__zuiGridCard = card;
		const metric = card.querySelector(".zui-metric");
		const legend = [...card.querySelectorAll(".zui-legend-item")].map(item => item.textContent.trim());
		const lineLabels = [...card.querySelectorAll(".zui-line-label")].map(item => item.textContent.trim());
		const details = card.querySelector(".zui-collapse");
		const text = details.querySelector(".zui-text");
		return {
			metric: metric.querySelector(".zui-metric-number")?.textContent,
			unit: metric.querySelector(".zui-metric-unit")?.textContent,
			legend,
			total: card.querySelector(".zui-chart-total")?.textContent,
			lineLabels,
			linePoints: [...card.querySelectorAll(".zui-line-point")].map(point => point.getAttribute("data-label")),
			gridColsAttribute: card.querySelector(".zui-grid")?.getAttribute("data-cols"),
			collapsed: !details.hasAttribute("open"),
			hiddenTextVisible: text ? text.getClientRects().length > 0 : false,
			detailsTitle: details.querySelector("summary")?.textContent,
		};
	})()`)) ?? {};
	if (
		grid.metric !== "75" ||
		grid.unit !== "%" ||
		grid.total !== "合计：40" ||
		!Array.isArray(grid.legend) ||
		!String(grid.legend[0]).includes("已完成") ||
		!String(grid.legend[0]).includes("30") ||
		!String(grid.legend[0]).includes("75%") ||
		!String(grid.legend[1]).includes("待处理") ||
		!String(grid.legend[1]).includes("10") ||
		!String(grid.legend[1]).includes("25%") ||
		JSON.stringify(grid.lineLabels) !== JSON.stringify(["第 1 周", "第 2 周", "第 3 周", "第 4 周"]) ||
		JSON.stringify(grid.linePoints) !== JSON.stringify(["第 1 周", "第 2 周", "第 3 周", "第 4 周"]) ||
		grid.gridColsAttribute !== "3" ||
		grid.collapsed !== true ||
		grid.detailsTitle !== "统计口径"
	)
		throw new Error(`样例 C 网格/环形图/折线图初始状态异常：${JSON.stringify(grid)}`);

	// Expand with mouse, then toggle with keyboard and keep focus on the summary.
	await cdp.evaluate(`window.__zuiGridCard.querySelector(".zui-collapse summary").click()`);
	await cdp.waitFor(
		`(() => {
			const details = window.__zuiGridCard.querySelector(".zui-collapse");
			const text = details.querySelector(".zui-text");
			return details.hasAttribute("open") && text && text.getClientRects().length > 0
				&& text.textContent.includes("按本月首次登记的 40 项任务计算");
		})()`,
		5_000,
		"展开统计口径",
	);
	await cdp.evaluate(`window.__zuiGridCard.querySelector(".zui-collapse summary").focus()`);
	await pressKey(cdp, " ", "Space", 32);
	await cdp.waitFor(
		`!window.__zuiGridCard.querySelector(".zui-collapse").hasAttribute("open")
			&& document.activeElement === window.__zuiGridCard.querySelector(".zui-collapse summary")`,
		5_000,
		"键盘 Space 折叠并保留标题焦点",
	);
	await pressKey(cdp, "Enter", "Enter", 13);
	await cdp.waitFor(
		`window.__zuiGridCard.querySelector(".zui-collapse").hasAttribute("open")
			&& document.activeElement === window.__zuiGridCard.querySelector(".zui-collapse summary")`,
		5_000,
		"键盘 Enter 展开并保留标题焦点",
	);
	await cdp.evaluate(`window.__zuiGridCard.querySelector(".zui-reset").click()`);
	await cdp.waitFor(
		`!window.__zuiGridCard.querySelector(".zui-collapse").hasAttribute("open")`,
		5_000,
		"重置折叠状态",
	);
	pass("浏览器: 样例 C 网格/环形图/折线图/折叠键盘与重置");
}

async function findSampleACardExpression(): Promise<string> {
	return `[...document.querySelectorAll(".zui-card")].findLast(card => card.querySelector("md-slider") && card.querySelector("md-outlined-text-field"))`;
}

async function verifyIntelligentUiToolInsertion(cdp: CdpSession): Promise<void> {
	const aCard = await findSampleACardExpression();
	await cdp.evaluate(`(() => {
		const card = ${aCard};
		window.__zuiToolCard = card;
		card.querySelector(".zui-reset").click();
		const slider = card.querySelector("md-slider");
		slider.value = 5000;
		slider.dispatchEvent(new Event("input", { bubbles: true }));
		window.__zuiToolRowsBefore = document.querySelectorAll(".tool-row").length;
		card.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(intelligentUiToolPrompt)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		window.__zuiToolSubmitsBefore = window.e2eSent.filter(item => item.command?.type === "chat.submit").length;
		document.querySelector("#composer").requestSubmit();
	})()`);
	await cdp.waitFor(
		`window.e2eSent.filter(item => item.command?.type === "chat.submit").length > window.__zuiToolSubmitsBefore`,
		10_000,
		"拖动期间发送工具结果测试消息",
	);
	await Bun.sleep(1_800);
	const duringDrag = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = window.__zuiToolCard;
		const current = ${aCard};
		return {
			sameNode: current === card && card.isConnected,
			metric: card.querySelector(".zui-metric-number")?.textContent,
			sliderValue: card.querySelector("md-slider")?.value,
			toolRows: document.querySelectorAll(".tool-row").length,
			rowsBefore: window.__zuiToolRowsBefore,
		};
	})()`)) ?? {};
	if (
		duringDrag.sameNode !== true ||
		duringDrag.metric !== "100" ||
		Number(duringDrag.sliderValue) !== 5000
	)
		throw new Error(`拖动期间卡片节点或状态被替换：${JSON.stringify(duringDrag)}`);
	await cdp.evaluate(`window.__zuiToolCard.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
	await cdp.waitFor(
		`(() => {
			const entries = [...document.querySelectorAll(".chat .role-assistant .entry-text")];
			return document.querySelectorAll(".tool-row").length > window.__zuiToolRowsBefore
				&& entries.some(entry => entry.textContent.includes("TOOL_INSERTION_DONE"))
				&& document.querySelector(".session.active .status-idle") !== null;
		})()`,
		30_000,
		"释放拖动后显示被延后的工具结果与整段刷新",
	);
	const afterFlush = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = ${aCard};
		return {
			metric: card.querySelector(".zui-metric-number")?.textContent,
			sliderValue: card.querySelector("md-slider")?.value,
			replacedNode: card !== window.__zuiToolCard,
		};
	})()`)) ?? {};
	if (afterFlush.metric !== "100" || Number(afterFlush.sliderValue) !== 5000)
		throw new Error(`工具结果整段刷新后卡片状态丢失：${JSON.stringify(afterFlush)}`);
	pass("浏览器: 拖动期间插入工具结果触发整段刷新，延后且保留卡片状态");

	// A non-deferred tool result refresh also restores state from the store.
	await cdp.evaluate(`(() => {
		const card = ${aCard};
		card.querySelector(".zui-reset").click();
		const slider = card.querySelector("md-slider");
		slider.value = 3000;
		slider.dispatchEvent(new Event("input", { bubbles: true }));
		window.__zuiToolRowsBefore = document.querySelectorAll(".tool-row").length;
		window.__zuiToolDoneBefore = [...document.querySelectorAll(".chat .role-assistant .entry-text")]
			.filter(entry => entry.textContent.includes("TOOL_INSERTION_DONE")).length;
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(intelligentUiToolPrompt)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#composer").requestSubmit();
	})()`);
	await cdp.waitFor(
		`(() => {
			const entries = [...document.querySelectorAll(".chat .role-assistant .entry-text")];
			const done = entries.filter(entry => entry.textContent.includes("TOOL_INSERTION_DONE")).length;
			return document.querySelectorAll(".tool-row").length > window.__zuiToolRowsBefore
				&& done > window.__zuiToolDoneBefore
				&& document.querySelector(".session.active .status-idle") !== null;
		})()`,
		30_000,
		"非拖动时工具结果即时整段刷新",
	);
	const afterToolRefresh = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = ${aCard};
		return { metric: card.querySelector(".zui-metric-number")?.textContent, sliderValue: card.querySelector("md-slider")?.value };
	})()`)) ?? {};
	if (afterToolRefresh.metric !== "60" || Number(afterToolRefresh.sliderValue) !== 3000)
		throw new Error(`非拖动工具结果刷新后卡片状态丢失：${JSON.stringify(afterToolRefresh)}`);
	await cdp.evaluate(`${aCard}.querySelector(".zui-reset").click()`);
	pass("浏览器: 非拖动工具结果整段刷新后卡片状态保持默认值可恢复");
}

async function verifyIntelligentUiToolFailureClaim(cdp: CdpSession): Promise<void> {
	const before = (await cdp.evaluate<Record<string, number>>(`(() => ({
		cardCount: document.querySelectorAll(".zui-card").length,
		failedRows: document.querySelectorAll(".tool-row-error").length,
	}))()`)) ?? { cardCount: 0, failedRows: 0 };
	await setDraftWithReceipt(cdp, intelligentUiFailurePrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
			const card = [...document.querySelectorAll(".zui-card")].at(-1);
			return document.querySelectorAll(".zui-card").length > ${before.cardCount}
				&& !!card && card.textContent.includes("已通过全部检查");
		})()`,
		30_000,
		"模型声称成功的卡片出现",
	);
	await cdp.waitFor(`document.querySelector(".session.active .status-idle") !== null`, 15_000, "失败工具回合结束");
	const result = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		const failedRows = [...document.querySelectorAll(".tool-row-error")];
		const lastFailed = failedRows.at(-1);
		return {
			failedRows: failedRows.length,
			failedInsideCard: lastFailed ? card.contains(lastFailed) : null,
			failedText: lastFailed?.textContent ?? "",
			cardText: card.textContent,
			systemMarkers: card.querySelectorAll(".badge, .approval-card, .approval-details, .tool-row, .tool-row-error, [data-approval-expand], [data-recovery-retry], [data-recovery-confirm]").length,
			actionLabels: [...card.querySelectorAll("button, md-text-button, md-icon-button")].map(node => (node.textContent ?? "").trim()),
		};
	})()`)) ?? {};
	if (
		Number(result.failedRows) <= before.failedRows ||
		result.failedInsideCard !== false ||
		result.systemMarkers !== 0 ||
		!Array.isArray(result.actionLabels) ||
		result.actionLabels.some(label => /批准|允许执行|恢复|重试|执行命令/.test(String(label)))
	)
		throw new Error(`模型成功声明与失败工具记录混淆：${JSON.stringify(result)}`);
	pass("浏览器: 真实失败工具记录可辨识，模型卡片无系统成功标记或执行权限");
}

async function verifyIntelligentUiMatrixAndA11y(cdp: CdpSession): Promise<void> {
	// Widths and themes required by UI-18, plus container-query column checks across all three samples.
	const previousTheme = await cdp.evaluate<string | null>(`document.documentElement.dataset.theme`);
	const matrixScript = `(() => {
		const transcript = document.querySelector(".chat > .transcript");
		const view = transcript.getBoundingClientRect();
		const cards = [...document.querySelectorAll(".zui-card")];
		const overflowCards = cards.filter(card => {
			const rect = card.getBoundingClientRect();
			return rect.width <= 0 || rect.height <= 0 || rect.right > view.right + 1 || rect.left < view.left - 1;
		}).length;
		const grid = [...document.querySelectorAll(".zui-card .zui-grid")].at(-1);
		let gridCols = 0;
		let containerWidth = 0;
		let expectedCols = 0;
		if (grid) {
			const card = grid.closest(".zui-card");
			const style = getComputedStyle(card);
			containerWidth = card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
			gridCols = getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
			expectedCols = containerWidth < 480 ? 1 : containerWidth < 720 ? 2 : 3;
		}
		return {
			theme: document.documentElement.dataset.theme ?? "system",
			scrollWidth: document.documentElement.scrollWidth,
			innerWidth,
			cards: cards.length,
			overflowCards,
			gridCols,
			expectedCols,
			containerWidth,
		};
	})()`;
	for (const width of [1440, 1024, 768, 480, 320]) {
		await cdp.call("Emulation.setDeviceMetricsOverride", {
			width,
			height: width <= 320 ? 568 : 900,
			deviceScaleFactor: 1,
			mobile: width < 800,
		});
		await Bun.sleep(120);
		for (const theme of ["light", "dark"] as const) {
			await waitForCardTheme(cdp, theme);
			const matrix = (await cdp.evaluate<Record<string, unknown>>(matrixScript)) ?? {};
			const label = `${theme === "light" ? "浅色" : "深色"} ${width}px 智能卡片矩阵`;
			if (
				matrix.theme !== theme ||
				matrix.cards !== 4 ||
				Number(matrix.scrollWidth) > Number(matrix.innerWidth) + 1 ||
				matrix.overflowCards !== 0 ||
				matrix.gridCols !== matrix.expectedCols
			)
				fail(`浏览器: ${label}`, JSON.stringify(matrix));
			else
				pass(
					`浏览器: ${label}`,
					`卡片 ${matrix.cards} 张，网格 ${matrix.gridCols} 列（容器 ${Math.round(Number(matrix.containerWidth))}px）`,
				);
		}
		await cdp.call("Emulation.clearDeviceMetricsOverride");
	}
	if (previousTheme) await cdp.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(previousTheme)}`);

	// 200% zoom on a desktop window.
	await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
	await cdp.evaluate(`document.documentElement.style.zoom = "2"`);
	await Bun.sleep(150);
	const zoomMatrix = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const transcript = document.querySelector(".chat > .transcript");
		const view = transcript.getBoundingClientRect();
		const cards = [...document.querySelectorAll(".zui-card")];
		const overflow = cards.filter(card => {
			const rect = card.getBoundingClientRect();
			return rect.width <= 0 || rect.right > view.right + 1 || rect.left < view.left - 1;
		}).length;
		return { scrollWidth: document.documentElement.scrollWidth, innerWidth, overflow, cards: cards.length };
	})()`)) ?? {};
	await cdp.evaluate(`document.documentElement.style.zoom = ""`);
	await cdp.call("Emulation.clearDeviceMetricsOverride");
	if (Number(zoomMatrix.scrollWidth) > Number(zoomMatrix.innerWidth) + 1 || zoomMatrix.overflow !== 0)
		fail("浏览器: 200% 缩放智能卡片矩阵", JSON.stringify(zoomMatrix));
	else pass("浏览器: 200% 缩放智能卡片矩阵", `${zoomMatrix.cards} 张卡片在会话区域内`);

	// Reduced motion: the shared duration variable is zero and card transitions are disabled.
	await cdp.call("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-reduced-motion", value: "reduce" }],
	});
	await Bun.sleep(120);
	const reduced = (await cdp.evaluate<Record<string, unknown>>(`(() => {
		const card = [...document.querySelectorAll(".zui-card")].at(-1);
		const summary = card.querySelector(".zui-menu-summary");
		return {
			duration: getComputedStyle(document.documentElement).getPropertyValue("--md-sys-motion-duration-short").trim(),
			cardTransition: getComputedStyle(card).transitionDuration,
			summaryAnimation: getComputedStyle(summary).animationDuration,
		};
	})()`)) ?? {};
	await cdp.call("Emulation.setEmulatedMedia", { features: [] });
	const reducedDuration = parseFloat(String(reduced.duration ?? "NaN"));
	if (!(reducedDuration === 0) || reduced.cardTransition !== "0s" || reduced.summaryAnimation !== "0s")
		fail("浏览器: 减少动态效果", JSON.stringify(reduced));
	else pass("浏览器: 减少动态效果生效");

	// Keyboard traversal (UI-17): Tab through the calculation card without hidden panels or traps,
	// adjust the slider with arrows, and reset with the keyboard.
	const aSelector = await findSampleACardExpression();
	await cdp.evaluate(`(() => {
		const card = ${aSelector};
		window.__zuiKeyboardCard = card;
		card.querySelector(".zui-reset").click();
		const slider = card.querySelector("md-slider");
		const input = slider?.shadowRoot?.querySelector("input");
		(input ?? slider)?.focus();
	})()`);
	const visited: string[] = [];
	let hiddenFocus = false;
	for (let step = 0; step < 16; step++) {
		const state = (await cdp.evaluate<Record<string, unknown>>(`(() => {
			const active = document.activeElement;
			if (!active) return { label: "none", insideCard: false, hiddenPanel: false };
			const card = window.__zuiKeyboardCard;
			const insideCard = card.contains(active) || active === card;
			const hiddenPanel = !!active.closest?.(".zui-tabpanel[hidden]");
			return {
				label: active.tagName + (active.className ? "." + String(active.className).split(" ")[0] : ""),
				insideCard,
				hiddenPanel,
			};
		})()`)) ?? {};
		if (state.hiddenPanel === true) hiddenFocus = true;
		if (state.insideCard === true && state.label && visited.at(-1) !== state.label) visited.push(String(state.label));
		await pressKey(cdp, "Tab", "Tab", 9);
	}
	const visitedSet = new Set(visited);
	const controlKinds = ["MD-SLIDER", "MD-OUTLINED-TEXT-FIELD", "MD-OUTLINED-SELECT", "MD-TEXT-BUTTON", "BUTTON"];
	const visitedKinds = [...visitedSet].filter(label => controlKinds.some(kind => String(label).startsWith(kind)));
	if (hiddenFocus || visitedKinds.length < 3)
		fail("浏览器: 卡片键盘遍历", `visited=${JSON.stringify(visited)} hidden=${hiddenFocus}`);
	else pass("浏览器: 卡片键盘遍历无隐藏页与焦点陷阱", `visited=${visitedKinds.length} 类控件`);

	const sliderBefore = (await cdp.evaluate<number>(`Number(${aSelector}.querySelector("md-slider").value)`)) ?? 0;
	await cdp.evaluate(`(() => {
		const slider = ${aSelector}.querySelector("md-slider");
		(slider?.shadowRoot?.querySelector("input") ?? slider)?.focus();
	})()`);
	await pressKey(cdp, "ArrowRight", "ArrowRight", 39);
	await cdp.waitFor(
		`Number(${aSelector}.querySelector("md-slider").value) === ${sliderBefore + 100}
			&& ${aSelector}.querySelector(".zui-metric-number")?.textContent === "22"`,
		5_000,
		"键盘方向键调整滑块",
	);
	await cdp.evaluate(`(() => {
		const reset = ${aSelector}.querySelector(".zui-reset");
		reset.focus();
	})()`);
	await pressKey(cdp, "Enter", "Enter", 13);
	await cdp.waitFor(
		`${aSelector}.querySelector(".zui-metric-number")?.textContent === "20"
			&& Number(${aSelector}.querySelector("md-slider").value) === 1000`,
		5_000,
		"键盘 Enter 重置卡片",
	);
	pass("浏览器: 键盘调整滑块与重置卡片");
}

async function setDraftWithReceipt(cdp: CdpSession, text: string): Promise<{ commandId: string; revision: number }> {
	const target = await cdp.evaluate<{ preset: string; session: string }>(`(() => {
		const active = document.querySelector(".session.active");
		if (!active?.dataset.session) throw new Error("没有活动会话");
		window.e2eDraftMark = window.e2eSent.length;
		return { preset: active.dataset.preset ?? "", session: active.dataset.session };
	})()`);
	if (!target) throw new Error("无法读取目标会话");
	await cdp.evaluate(`(() => {
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(text)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
	await cdp.waitFor(
		`(() => {
			const expectedPreset = ${JSON.stringify(target.preset)};
			const expectedSession = ${JSON.stringify(target.session)};
			const expectedText = ${JSON.stringify(text)};
			for (const sent of window.e2eSent.slice(window.e2eDraftMark)) {
				const command = sent.command;
				if (command?.type !== "ui.save") continue;
				const entry = command.update?.drafts?.find(item =>
					item.key?.presetId === expectedPreset && item.key?.sessionId === expectedSession
					&& item.key?.channelId === "main" && item.text === expectedText);
				if (!entry) continue;
				const result = window.e2eResults.find(item => item.commandId === command.commandId);
				if (!result) continue;
				if (!result.ok) throw new Error("草稿保存被拒绝：" + (result.message ?? result.code ?? "未知错误"));
				const saved = result.data?.ui?.drafts?.find(item =>
					item.key?.presetId === expectedPreset && item.key?.sessionId === expectedSession
					&& item.key?.channelId === "main");
				if (saved?.text === expectedText) {
					window.e2eDraftReceipt = { commandId: command.commandId, revision: result.data.ui.revision };
					return true;
				}
			}
			return false;
		})()`,
		15_000,
		"等待本次草稿保存成功回执",
	);
	await cdp.waitFor(
		`document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(target.session)}
			&& document.querySelector("#draft")?.value === ${JSON.stringify(text)}`,
		5_000,
		"保存后保持目标会话与草稿正文",
	);
	const receipt = await cdp.evaluate<{ commandId: string; revision: number } | undefined>(`window.e2eDraftReceipt`);
	if (!receipt) throw new Error("缺少草稿保存回执记录");
	return receipt;
}

async function verifyDraftSavedNotice(
	cdp: CdpSession,
	text: string,
): Promise<{ commandId: string; revision: number; elapsedMs: number }> {
	const receipt = await setDraftWithReceipt(cdp, text);
	await cdp.waitFor(
		`document.querySelector(".draft-status")?.textContent === "草稿已保存"`,
		5_000,
		"等待草稿保存提示出现",
	);
	const shownAt = await cdp.evaluate<number>(`performance.now()`);
	await cdp.waitFor(`document.querySelector(".draft-status")?.textContent === ""`, 10_000, "等待草稿保存提示自动消失");
	const hiddenAt = await cdp.evaluate<number>(`performance.now()`);
	if (shownAt === undefined || hiddenAt === undefined) throw new Error("无法测量草稿保存提示时长");
	const elapsedMs = hiddenAt - shownAt;
	if (elapsedMs < 1_500 || elapsedMs > 4_500)
		throw new Error(`草稿保存提示应短暂出现后自动消失，实测约 ${Math.round(elapsedMs)}ms`);
	return { ...receipt, elapsedMs };
}

async function verifySearchHighlights(cdp: CdpSession): Promise<void> {
	const activeNow = `document.querySelector(".session.active")?.dataset.session`;
	const draftNow = `document.querySelector("#draft")?.value`;
	const searchDraft = "搜索定位时保留的草稿";
	await setDraftWithReceipt(cdp, searchDraft);
	const openConversation = async () => {
		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "f", metaKey: true, bubbles: true, cancelable: true,
		}))`);
		await cdp.waitFor(`document.activeElement?.id === "conversation-search"`, 15_000, "Cmd+F 聚焦本会话查找");
	};
	const setSearch = (selector: string, query: string) =>
		cdp.evaluate(`(() => {
			const search = document.querySelector(${JSON.stringify(selector)});
			search.focus();
			search.value = ${JSON.stringify(query)};
			search.dispatchEvent(new Event("input", { bubbles: true }));
		})()`);
	const closeSearch = async () => {
		await cdp.evaluate(`document.querySelector("#close-search")?.click()`);
		await cdp.waitFor(`!document.querySelector(".session-search-panel")`, 15_000, "关闭查找面板");
	};

	// Unloaded session hit: global search opens the read-only preview.
	await setSearch("#session-search", searchPreviewQuery);
	await cdp.waitFor(
		`document.querySelector("[data-search-hit] mark")?.textContent === ${JSON.stringify(searchPreviewQuery)}`,
		15_000,
		"全局搜索命中其他会话正文",
	);
	await cdp.evaluate(`window.searchActiveBefore = ${activeNow};
		window.searchDraftBefore = ${draftNow};
		document.querySelector("[data-search-hit]")?.click()`);
	await cdp.waitFor(
		`(() => {
			const mark = document.querySelector(".preview-transcript mark");
			const view = document.querySelector(".preview-transcript")?.getBoundingClientRect();
			const rect = mark?.getBoundingClientRect();
			return mark?.textContent === ${JSON.stringify(searchPreviewQuery)} && view && rect
				&& rect.top >= view.top && rect.bottom <= view.bottom
				&& document.querySelector(".preview-overlay") !== null
				&& !document.querySelector(".chat > .transcript mark")
				&& window.searchActiveBefore === ${activeNow}
				&& window.searchDraftBefore === ${draftNow};
		})()`,
		15_000,
		"未加载会话在预览中高亮并保留活动会话与草稿",
	);
	await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
	await closeSearch();
	pass("浏览器: 未加载会话搜索命中在预览高亮且保留活动会话和草稿");

	const pressEnter = async () => {
		await cdp.call("Input.dispatchKeyEvent", {
			type: "rawKeyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
		await cdp.call("Input.dispatchKeyEvent", {
			type: "keyUp",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
		});
	};
	// Current-session long hit beyond the loaded slice: preview centers the occurrence.
	await openConversation();
	await setSearch("#conversation-search", longSearchNeedle);
	await cdp.waitFor(
		`document.querySelector(".conversation-search-panel [data-search-hit] mark")?.textContent === ${JSON.stringify(longSearchNeedle)}`,
		15_000,
		"本会话查找命中超长消息",
	);
	await cdp.evaluate(`window.searchActiveBefore = ${activeNow};
		window.searchDraftBefore = ${draftNow};`);
	await pressEnter();
	await cdp.waitFor(
		`(() => {
			const mark = document.querySelector(".preview-transcript mark");
			return mark?.textContent === ${JSON.stringify(longSearchNeedle)}
				&& document.activeElement?.id === "preview-search-next"
				&& !document.querySelector(".chat > .transcript mark")
				&& window.searchActiveBefore === ${activeNow}
				&& window.searchDraftBefore === ${draftNow};
		})()`,
		15_000,
		"超长命中在预览中高亮并保留活动会话与草稿",
	);
	await pressEnter();
	await cdp.waitFor(
		`document.activeElement?.id === "preview-search-next" && document.querySelector(".preview-transcript mark")`,
		5_000,
		"预览中连续按回车不会关闭预览",
	);
	await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
	await closeSearch();
	pass("浏览器: 超长消息命中在预览高亮且保留活动会话和草稿");

	// Visible loaded hit: highlighted in place in the main transcript, no preview.
	await openConversation();
	await setSearch("#conversation-search", searchVisibleQuery);
	await cdp.waitFor(
		`document.querySelector(".conversation-search-panel [data-search-hit] mark")?.textContent === ${JSON.stringify(searchVisibleQuery)}`,
		15_000,
		"本会话查找显示可见命中",
	);
	await pressEnter();
	await pressEnter();
	await cdp.waitFor(
		`document.activeElement?.id === "conversation-search" && document.querySelector(".chat > .transcript mark")`,
		5_000,
		"连续按回车后仍可从查找框继续定位",
	);
	await cdp.evaluate(`window.searchActiveBefore = ${activeNow};
		window.searchDraftBefore = ${draftNow};
		document.querySelector(".conversation-search-panel [data-search-hit]").click()`);
	await cdp.waitFor(
		`(() => {
			const mark = document.querySelector(".chat > .transcript mark");
			const article = mark?.closest("[data-entry-id]");
			return mark?.textContent === ${JSON.stringify(searchVisibleQuery)}
				&& !!article && document.activeElement === article
				&& !document.querySelector(".preview-overlay")
				&& window.searchActiveBefore === ${activeNow}
				&& window.searchDraftBefore === ${draftNow};
		})()`,
		15_000,
		"当前会话可见命中在原位高亮并保留活动会话与草稿",
	);
	await closeSearch();
	await cdp.waitFor(`!document.querySelector(".chat > .transcript mark")`, 15_000, "关闭查找后清除原位高亮");
	pass("浏览器: 当前会话可见命中原位高亮且保留活动会话和草稿");
}

async function verifyComposerSettings(cdp: CdpSession): Promise<void> {
	const slider = '.composer input[type="range"]#thinking-level';
	await cdp.waitFor(`document.querySelector(${JSON.stringify(`${slider}:enabled`)})`, 15_000, "可调整思考强度");
	const step = await cdp.evaluate<{ key: string; code: number; value: number }>(`(() => {
		const effort = document.querySelector(${JSON.stringify(slider)});
		window.composerMark = window.e2eSent.length;
		effort.focus();
		return Number(effort.value) < Number(effort.max)
			? { key: "ArrowRight", code: 39, value: Number(effort.value) + 1 }
			: { key: "ArrowLeft", code: 37, value: Number(effort.value) - 1 };
	})()`);
	if (!step) throw new Error("无法读取思考强度滑块的当前档位");
	for (const type of ["rawKeyDown", "keyUp"])
		await cdp.call("Input.dispatchKeyEvent", {
			type,
			key: step.key,
			code: step.key,
			windowsVirtualKeyCode: step.code,
		});
	await cdp.waitFor(
		`(() => {
			const sent = window.e2eSent.slice(window.composerMark).filter(entry => entry.command.type === "model.select");
			const effort = document.querySelector(${JSON.stringify(slider)});
			return sent.length === 1 && !effort?.disabled && Number(effort?.value) === ${step.value}
				&& window.e2eResults.some(result => result.commandId === sent[0].command.commandId && result.ok);
		})()`,
		15_000,
		"方向键切换到相邻的思考档位并收到回执",
	);
	pass("浏览器: 用方向键调节思考强度，已保存到会话");

	for (const mode of ["auto", "manual"] as const) {
		await cdp.evaluate(`(() => {
			window.composerMark = window.e2eSent.length;
			const select = document.querySelector(".composer #permissions");
			select.value = ${JSON.stringify(mode)};
			select.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`(() => {
				const sent = window.e2eSent.slice(window.composerMark).filter(entry => entry.command.type === "permissions.set");
				const select = document.querySelector(".composer #permissions");
				return sent.length === 1 && !select?.disabled && select?.value === ${JSON.stringify(mode)}
					&& window.e2eResults.some(result => result.commandId === sent[0].command.commandId && result.ok);
			})()`,
			15_000,
			`授权切换回执 ${mode}`,
		);
	}
	pass("浏览器: 手动、自动授权可来回切换，每次只提交一次");
}

async function verifyFullAccessConfirmation(cdp: CdpSession): Promise<void> {
	const selectValue = `document.querySelector("#permissions")?.value`;
	const initial = await cdp.evaluate<string>(selectValue);
	if (initial !== "manual") throw new Error(`完全访问验收需要从手动授权开始，当前为 ${initial}`);
	await cdp.evaluate(`(() => {
		window.permissionMark = window.e2eSent.length;
		const select = document.querySelector("#permissions");
		select.value = "full";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	const dialogReady = `(() => {
		const dialog = document.querySelector(".permission-confirm");
		const body = dialog?.querySelector("#permission-confirm-body")?.textContent ?? "";
		return !!dialog
			&& dialog.querySelector("#permission-confirm-title")?.textContent.includes("切换到完整授权")
			&& body.includes("不再逐项批准")
			&& body.includes("工作区之外的文件")
			&& body.includes("命令不再使用沙箱隔离")
			&& dialog.querySelector("#permission-confirm-cancel") !== null
			&& dialog.querySelector("#permission-confirm-yes") !== null;
	})()`;
	await cdp.waitFor(dialogReady, 15_000, "完全访问影响范围确认框");
	const permissionSends = `window.e2eSent.slice(window.permissionMark).filter(entry => entry.command.type === "permissions.set").length`;
	if ((await cdp.evaluate<number>(permissionSends)) !== 0) throw new Error("确认完全访问前不应发送权限切换请求");
	await cdp.evaluate(`document.querySelector("#permission-confirm-cancel").click()`);
	await cdp.waitFor(
		`!document.querySelector(".permission-confirm")
			&& document.querySelector("#permissions")?.value === "manual"
			&& document.querySelector("#full-access-badge") === null`,
		15_000,
		"取消后保持手动授权",
	);
	if ((await cdp.evaluate<number>(permissionSends)) !== 0) throw new Error("取消后仍发送了权限切换请求");
	await cdp.evaluate(`(() => {
		const select = document.querySelector("#permissions");
		select.value = "full";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await cdp.waitFor(dialogReady, 15_000, "再次打开完全访问确认框");
	await cdp.evaluate(`document.querySelector("#permission-confirm-yes").click()`);
	await cdp.waitFor(
		`(() => {
			const sent = window.e2eSent.slice(window.permissionMark).filter(entry => entry.command.type === "permissions.set");
			const last = sent.at(-1)?.command;
			if (!last || last.mode !== "full" || last.confirmed !== true) return false;
			const result = window.e2eResults.find(item => item.commandId === last.commandId);
			return result?.ok === true
				&& typeof result.data?.approvalModeNotice === "string"
				&& result.data.approvalModeNotice.includes("完整授权");
		})()`,
		15_000,
		"正式确认完全访问并收到成功回执",
	);
	await cdp.waitFor(
		`document.querySelector("#permissions")?.value === "full"
			&& document.querySelector("#full-access-badge") !== null
			&& !document.querySelector(".permission-confirm")`,
		15_000,
		"顶栏显示完整授权徽标",
	);
	await cdp.evaluate(`(() => {
		const select = document.querySelector("#permissions");
		select.value = "manual";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await cdp.waitFor(
		`(() => {
			const sent = window.e2eSent.slice(window.permissionMark).filter(entry => entry.command.type === "permissions.set");
			const last = sent.at(-1)?.command;
			if (!last || last.mode !== "manual") return false;
			const result = window.e2eResults.find(item => item.commandId === last.commandId);
			return result?.ok === true;
		})()`,
		15_000,
		"恢复手动授权回执",
	);
	await cdp.waitFor(
		`document.querySelector("#permissions")?.value === "manual"
			&& document.querySelector("#full-access-badge") === null`,
		15_000,
		"恢复手动授权显示",
	);
	pass("浏览器: 完全访问确认取消保持授权、正式确认与恢复原授权");
}

async function verifySessionCommands(cdp: CdpSession): Promise<void> {
	await cdp.evaluate(
		`document.querySelector("#close-panel")?.click(); document.querySelector("#close-preview")?.click()`,
	);
	const active = 'document.querySelector(".session.active")?.dataset.session';
	const submit = async (text: string) => {
		await setDraftWithReceipt(cdp, text);
		await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Enter", bubbles: true, cancelable: true,
		}))`);
	};
	const original = await cdp.evaluate<string>(active);
	await setDraftWithReceipt(cdp, "/");
	await cdp.waitFor(`document.querySelector('#slash-list [data-slash="new"]')`, 5_000, "斜杠命令菜单");
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "ArrowDown", bubbles: true, cancelable: true,
	}))`);
	await cdp.waitFor(
		`document.querySelector('#slash-list [aria-selected="true"] [data-slash="new"]')`,
		5_000,
		"方向键切换命令",
	);
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "Enter", bubbles: true, cancelable: true,
	}))`);
	await cdp.waitFor(`${active} && ${active} !== ${JSON.stringify(original)}`, 30_000, "从命令菜单新建会话");
	await submit("/plan on");
	await cdp.waitFor('document.querySelector("#plan-toggle").checked', 15_000, "斜杠命令设置计划模式");
	await submit("/plan off");
	await cdp.waitFor('!document.querySelector("#plan-toggle").checked', 15_000, "退出计划模式");
	const session = await cdp.evaluate<string>(active);
	const row = `document.querySelector('.session[data-session="${session}"]')`;
	const menu = `document.querySelector('[data-manage-session="${session}"]')`;
	await submit("/rename GUI 会话管理验收");
	await cdp.waitFor(`${row}?.textContent.includes("GUI 会话管理验收")`, 15_000, "斜杠命令重命名当前会话");
	await cdp.waitFor(
		'!document.querySelector(".transcript .role-user") && document.querySelector("#draft")?.value === ""',
		10_000,
		"斜杠命令未进入聊天记录",
	);
	pass("浏览器: 斜杠菜单、键盘导航与命令派发");

	const action = async (name: string) => {
		await cdp.evaluate(`${menu}.click(); document.querySelector('[data-session-action="${name}"]').click()`);
	};
	await action("pin");
	await cdp.waitFor(`${row}?.textContent.includes("已置顶")`, 15_000, "置顶状态");
	await action("archive");
	await cdp.waitFor(`!${row}`, 15_000, "归档项移出未归档列表");
	await cdp.evaluate('document.querySelector("#show-archived-sessions").click()');
	await cdp.waitFor(row, 5_000, "归档列表仍包含会话");
	await action("archive");
	await cdp.waitFor(`!${row}`, 15_000, "会话移出归档列表");
	await cdp.evaluate('document.querySelector("#show-recent-sessions").click()');
	await cdp.waitFor(row, 5_000, "恢复到未归档列表");
	await action("delete");
	await cdp.evaluate(`document.querySelector('[data-session-action="cancel"]').click()`);
	await cdp.waitFor(row, 5_000, "取消删除保留会话");
	await cdp.evaluate(`document.querySelector('[data-session-action="delete"]').click();
		document.querySelector('[data-session-action="confirm-delete"]').click()`);
	await cdp.waitFor(
		`!${row} && ${active} && ${active} !== ${JSON.stringify(session)}`,
		30_000,
		"删除当前会话并切到新会话",
	);
	pass("浏览器: 会话置顶、归档、恢复、取消与永久删除");
}

async function verifyDraftRecovery(cdp: CdpSession): Promise<void> {
	const active = `document.querySelector(".session.active")?.dataset.session`;
	const current = await cdp.evaluate<string>(active);
	const previous = await cdp.evaluate<string>(`window.fragmentSession`);
	if (!current || !previous || current === previous) throw new Error("草稿验收需要两个不同会话");
	const originalDraft = "GUI 验收：旧会话未发送草稿";
	const currentDraft = "GUI 验收：当前会话待发送草稿";
	const activate = async (session: string, text: string): Promise<void> => {
		await cdp.evaluate(`Array.from(document.querySelectorAll(".session"))
			.find(button => button.dataset.session === ${JSON.stringify(session)}).click()`);
		await cdp.waitFor(`document.querySelector("#preview-activate:not(:disabled)")`, 15_000, "等待只读预览");
		await cdp.evaluate(`document.querySelector("#preview-activate").click()`);
		await cdp.waitFor(
			`${active} === ${JSON.stringify(session)} && document.querySelector("#draft")?.value === ${JSON.stringify(text)}`,
			15_000,
			"等待目标会话恢复自己的草稿",
		);
	};
	const reload = async (expectedDraft: string, submittedCount: number): Promise<void> => {
		await cdp.evaluate(`window.beforeDraftReload = true`);
		await cdp.call("Page.reload");
		await cdp.waitFor(
			`!window.beforeDraftReload && document.querySelector(".status-open")
			&& ${active} === ${JSON.stringify(current)} && document.querySelector("#draft")?.value === ${JSON.stringify(expectedDraft)}
			&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).filter(entry => entry.textContent === ${JSON.stringify(currentDraft)}).length === ${submittedCount}`,
			20_000,
			"刷新后检查会话、草稿和已发送消息数",
		);
	};

	const currentDraftReceipt = await setDraftWithReceipt(cdp, currentDraft);
	await activate(previous, "");
	await setDraftWithReceipt(cdp, originalDraft);
	await activate(current, currentDraft);
	await reload(currentDraft, 0);
	await cdp.evaluate(`document.querySelector("[data-panel=project]").click();
		document.querySelector('#task-group-done[aria-expanded="false"]')?.click();`);
	await cdp.waitFor(
		`document.querySelector(".project-panel .task-fragments .fragment-open")?.textContent.includes("$browser-gated 审批用例")`,
		15_000,
		"刷新后任务片段仍在任务卡上",
	);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 刷新恢复任务卡与已保存片段");
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector("#draft")?.value === ""
		&& document.querySelector(".session.active .status-idle")
		&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).some(entry => entry.textContent === ${JSON.stringify(currentDraft)})`,
		20_000,
		"发送成功后清空当前草稿",
	);
	await reload("", 1);
	await activate(previous, originalDraft);
	pass(
		"浏览器: 草稿保存成功回执与刷新后正文核对",
		`revision=${currentDraftReceipt.revision} · 刷新后恢复目标会话草稿且发送计数唯一`,
	);
	const notice = await verifyDraftSavedNotice(cdp, `${originalDraft} · 提示时长`);
	await setDraftWithReceipt(cdp, originalDraft);
	pass(
		"浏览器: 草稿保存提示短暂显示后自动消失",
		`revision=${notice.revision} · 显示约 ${Math.round(notice.elapsedMs)}ms`,
	);
	pass("浏览器: 两个会话的草稿隔离、刷新恢复及已发消息去重");
}

async function verifySideChatHistoryLoading(cdp: CdpSession): Promise<void> {
	const draft = "历史读取期间保留的侧聊草稿";
	const mark = await cdp.evaluate<number>(`window.e2eSent.length`);
	await cdp.evaluate(`(() => {
		const original = WebSocket.prototype.send;
		window.sideHistoryHeld = false;
		window.sideHistoryRestore = () => { WebSocket.prototype.send = original; };
		WebSocket.prototype.send = function(data) {
			let frame;
			try { frame = JSON.parse(data); } catch { return original.call(this, data); }
			if (!window.sideHistoryHeld && frame.command?.type === "sidechat.history") {
				window.sideHistoryHeld = true;
				window.sideHistoryRelease = () => {
					window.sideHistoryRestore();
					return original.call(this, data);
				};
				return;
			}
			return original.call(this, data);
		};
		document.querySelector("[data-panel=sidechat]").click();
	})()`);
	await cdp.waitFor(
		`window.sideHistoryHeld
		&& document.querySelector("#side-form button[type=submit]")?.disabled === true
		&& document.querySelector("#side-form button[type=submit]")?.textContent.trim() === "读取历史…"
		&& document.querySelector(".side-context")?.textContent.includes("正在读取本组本地历史")`,
		15_000,
		"侧聊历史读取期间禁用发送",
	);
	await cdp.evaluate(`(() => {
		const side = document.querySelector("#side-input");
		side.value = ${JSON.stringify(draft)};
		side.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#side-form").requestSubmit();
	})()`);
	// sendSideChat rejects the submit synchronously while historyState is loading.
	const loading = await cdp.evaluate<{ value: string; label: string; submitted: number }>(`(() => ({
		value: document.querySelector("#side-input")?.value ?? "",
		label: document.querySelector("#side-form button[type=submit]")?.textContent.trim() ?? "",
		submitted: window.e2eSent.slice(${mark}).filter(entry => entry.command.type === "sidechat.submit").length,
	}))()`);
	if (!loading || loading.value !== draft || loading.label !== "读取历史…" || loading.submitted !== 0)
		throw new Error("历史读取期间提交被错误接纳或草稿丢失");
	await cdp.evaluate(`window.sideHistoryRelease()`);
	await cdp.waitFor(
		`document.querySelector("#side-form button[type=submit]:not(:disabled)")?.textContent.trim() === "发送"
		&& !document.querySelector(".side-context")?.textContent.includes("正在读取本组本地历史")`,
		15_000,
		"侧聊历史读取完成且发送可用",
	);
	const restored = await cdp.evaluate<string>(`document.querySelector("#side-input")?.value ?? ""`);
	if (restored !== draft) throw new Error("侧聊历史读取完成后草稿未保留");
	pass("浏览器: 侧聊历史读取期间草稿保留且提交被拦截", draft);
}

async function verifySideChat(cdp: CdpSession): Promise<void> {
	await verifySideChatHistoryLoading(cdp);
	const prompt = "GUI fixture: side chat only";
	const before = (await cdp.evaluate<string>(`document.querySelector("#draft").value`)) ?? "";
	const combined = [before, "LOCAL_GUI_SIDE_REPLY"].filter(Boolean).join("\n\n");
	await cdp.evaluate(`(() => {
		const side = document.querySelector("#side-input");
		side.value = ${JSON.stringify(prompt)};
		side.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
	await cdp.waitFor(
		`document.querySelector("#side-form button[type=submit]:not(:disabled)")?.textContent.trim() === "发送"`,
		15_000,
		"旁问发送按钮可用",
	);
	await cdp.evaluate(`document.querySelector("#side-form").requestSubmit()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".side-user")].some(node => node.textContent === ${JSON.stringify(prompt)})
		&& document.querySelector(".side-assistant")?.textContent === "LOCAL_GUI_SIDE_REPLY"`,
		15_000,
		"旁问显示本次消息和回复",
	);
	await cdp.evaluate(`document.querySelector("#side-insert").click()`);
	await cdp.waitFor(
		`document.querySelector("#draft")?.value === ${JSON.stringify(combined)}
		&& !Array.from(document.querySelectorAll(".chat .entry-text")).some(entry =>
			entry.textContent === ${JSON.stringify(prompt)} || entry.textContent.trim() === "LOCAL_GUI_SIDE_REPLY")`,
		15_000,
		"插入侧聊回复后只更新草稿",
	);
	pass("浏览器: 旁问隔离，插入回复只更新主草稿");

	await cdp.evaluate(`(() => {
		document.querySelector("[data-panel=sidechat]").click();
		document.querySelector("#side-discussion:checked")?.click();
		const side = document.querySelector("#side-input");
		side.value = "GUI fixture: dispatch from chat";
		side.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
	await cdp.waitFor(
		`document.querySelector("#side-form button[type=submit]:not(:disabled)")?.textContent.trim() === "发送"`,
		15_000,
		"聊天派单发送按钮可用",
	);
	await cdp.evaluate(`document.querySelector("#side-form").requestSubmit()`);
	const dispatchSelector = '.project-panel .interaction [data-value="sidechat-dispatch"]';
	await cdp.waitFor(
		`(() => {
			const text = document.querySelector(${JSON.stringify(dispatchSelector)})?.closest(".interaction")?.innerText;
			return text?.includes("Write dual-window-fixture.txt") && text.includes("workspace") && text.includes("手动授权");
		})()`,
		15_000,
		"派单前可核对任务、目录和授权",
	);
	await cdp.evaluate(`document.querySelector(${JSON.stringify(dispatchSelector)}).click()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".project-panel .file-approval")].some(node =>
			node.querySelector(".approval-target")?.textContent.includes("dual-window-fixture.txt") &&
			node.querySelector(".approval-diff")?.textContent.includes("+approved")
		)`,
		15_000,
		"聊天窗显示自己派出的文件审批",
	);
	await cdp.evaluate(`(() => {
		const side = document.querySelector("#side-input");
		side.value = "GUI fixture: continue chat while waiting";
		side.dispatchEvent(new Event("input", { bubbles: true }));
	})()`);
	await cdp.waitFor(
		`document.querySelector("#side-form button[type=submit]:not(:disabled)")?.textContent.trim() === "发送"`,
		15_000,
		"等待期间继续聊天发送按钮可用",
	);
	await cdp.evaluate(`document.querySelector("#side-form").requestSubmit()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".side-assistant")].some(node => node.textContent === "CHAT_DURING_WORK")`,
		15_000,
		"后台等待期间可以继续聊天",
	);
	await cdp.evaluate(`document.querySelector(".project-panel .interaction [data-decision=once]").click()`);
	await cdp.waitFor(
		`[...document.querySelectorAll(".side-work")].some(node => node.textContent.includes("CHAT_WORK_DELIVERED"))`,
		15_000,
		"批准后在聊天窗收到简短回执",
	);
	pass("浏览器: 聊天派单、同窗审批、继续聊天和回执");

	const switchGroup = async (group: string) =>
		cdp.evaluate(`(() => {
			const channel = document.querySelector("#side-channel");
			channel.value = ${JSON.stringify(group)};
			channel.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
	const expectStyle = (style: string, label: string) =>
		cdp.waitFor(
			`document.querySelector("#side-soul:not(:disabled)")?.value === ${JSON.stringify(style)}`,
			15_000,
			label,
		);
	const soulGroup = "e2e";
	await switchGroup(soulGroup);
	await cdp.evaluate(`document.querySelector("#side-group-settings:not([open]) summary")?.click()`);
	await expectStyle("default", "另一聊天分组使用默认风格");
	await cdp.evaluate(`(() => {
		const style = document.querySelector("#side-soul");
		style.value = "radio";
		style.dispatchEvent(new Event("change", { bubbles: true }));
	})()`);
	await expectStyle("radio", "切换为电台口语");
	await switchGroup("main");
	await expectStyle("default", "原聊天分组继续使用默认风格");
	await switchGroup(soulGroup);
	await expectStyle("radio", "重开分组后恢复电台口语");
	await cdp.evaluate(`document.querySelector("#close-panel")?.click()`);
	pass("浏览器: Soul 可手动切换，聊天分组分别保留选择");
}

async function verifyTracePanel(cdp: CdpSession): Promise<void> {
	const first = "GUI fixture: trace first";
	const second = "GUI fixture: trace second";
	const traceSessionBefore = await cdp.evaluate<string>(`document.querySelector(".session.active")?.dataset.session`);
	await cdp.evaluate(`document.querySelector("#new-session").click()`);
	await cdp.waitFor(
		`document.querySelector(".session.active")?.dataset.session !== ${JSON.stringify(traceSessionBefore)}
			&& document.querySelector(".session.active .status-idle") !== null`,
		30_000,
		"轨迹验收使用新的独立会话",
	);
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await cdp.evaluate(`document.querySelector("#runtime-current:not([open]) summary")?.click()`);
	await cdp.waitFor(`document.querySelector("#traces-toggle:not(:disabled)")`, 15_000, "轨迹开关可用");
	if ((await cdp.evaluate<boolean>(`document.querySelector("#traces-toggle").checked`)) !== false)
		throw new Error("新实例默认开启了轨迹记录");
	await cdp.evaluate(`document.querySelector("#traces-toggle").click()`);
	await cdp.waitFor(
		`document.querySelector(".trace-consent") !== null
			&& document.querySelector("#trace-enable-confirm:not(:disabled)") !== null`,
		15_000,
		"开启轨迹记录前确认隐私范围",
	);
	await cdp.evaluate(`document.querySelector("#trace-enable-confirm").click()`);
	await cdp.waitFor(
		`document.querySelector("#traces-toggle")?.checked === true
			&& document.querySelector(".trace-consent") === null`,
		15_000,
		"开启轨迹记录",
	);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	for (const prompt of [first, second]) {
		await setDraftWithReceipt(cdp, prompt);
		await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
		await cdp.waitFor(
			`document.querySelector("#draft")?.value === ""
			&& document.querySelector(".session.active .status-idle")
			&& Array.from(document.querySelectorAll(".entry.role-user .entry-text")).at(-1)?.textContent === ${JSON.stringify(prompt)}`,
			15_000,
			"等待待对比的对话结束",
		);
	}
	await cdp.evaluate(`document.querySelector("[data-panel=trace]").click()`);
	await cdp.evaluate(`document.querySelector("#panel-more").click()`);
	await cdp.evaluate(`document.querySelector("#load-traces").click()`);
	await cdp.waitFor(`document.querySelectorAll("[data-trace]").length === 2`, 15_000, "读取两次请求轨迹");
	const list = await cdp.evaluate<string>(`document.querySelector(".trace-list").textContent`);
	if (list?.includes(first) || list?.includes(second)) throw new Error("轨迹列表显示了请求正文");
	await cdp.evaluate(`document.querySelector("[data-trace]").click()`);
	await cdp.waitFor(
		`document.querySelector(".trace-detail")?.textContent.includes(${JSON.stringify(second)})`,
		15_000,
		"点开较新的轨迹后显示请求正文",
	);
	await cdp.evaluate(`document.querySelector("#panel-back").click()`);
	for (const index of [0, 1]) {
		await cdp.evaluate(`document.querySelectorAll("[data-compare]")[${index}].click()`);
	}
	await cdp.evaluate(`document.querySelector("#compare-traces").click()`);
	await cdp.waitFor(
		`Array.from(document.querySelectorAll(".trace-detail")).some(entry =>
			entry.textContent.includes("request-A") && entry.textContent.includes("request-B")
			&& entry.textContent.includes(${JSON.stringify(second)}))`,
		15_000,
		"对比两次请求并显示差异",
	);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 轨迹默认关闭、列表无正文、详情和两条请求对比");
}

const codePrompt = "GUI fixture: combine selected files";

async function verifyCodeMode(cdp: CdpSession): Promise<void> {
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await cdp.evaluate(`document.querySelector("#runtime-current:not([open]) summary")?.click()`);
	await cdp.waitFor(`document.querySelector("#code-mode-select")?.value === "off"`, 15_000, "Code Mode 默认关闭");
	const setMode = async (mode: "auto" | "off") => {
		await cdp.evaluate(`(() => {
			const input = document.querySelector("#code-mode-select");
			input.value = ${JSON.stringify(mode)};
			input.dispatchEvent(new Event("change", { bubbles: true }));
		})()`);
		await cdp.waitFor(
			`document.querySelector("#code-mode-select")?.value === ${JSON.stringify(mode)}`,
			15_000,
			"会话 Code Mode 开关已同步",
		);
	};
	await setMode("auto");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	await setDraftWithReceipt(cdp, codePrompt);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`(() => {
		const card = [...document.querySelectorAll(".tool-row > details")].find(item => item.querySelector("summary")?.textContent.includes("2 次调用"));
		if (!card || card.open || !document.querySelector(".session.active .status-idle")) return false;
		card.querySelector("summary").click();
		return card.open && card.innerText.includes("find · 完成") && card.innerText.includes("read · 完成")
			&& card.innerText.includes("GUI_CODE_FIXTURE");
	})()`,
		20_000,
		"Code Mode 卡片有调用明细和实际文件结果",
	);
	await cdp.evaluate(`document.querySelector("[data-panel=runtime]").click()`);
	await setMode("off");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: Code Mode 默认关闭、按会话打开和展示实际子调用");
}

async function verifyRunViewport(cdp: CdpSession, stage: "回答" | "审批" | "覆盖"): Promise<void> {
	try {
		for (const [width, height] of [
			[390, 844],
			[1024, 600],
			[1280, 720],
			[844, 390],
		] as const) {
			await cdp.call("Emulation.setDeviceMetricsOverride", {
				width,
				height,
				deviceScaleFactor: 1,
				mobile: width < 800,
			});
			await Bun.sleep(120);
			const failures = await cdp.evaluate<string[]>(`(() => {
				const errors = [];
				function visible(node) {
					const rect = node.getBoundingClientRect();
					return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight
						&& node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
				}
				const stop = document.querySelector("#stop:enabled");
				if (!stop || !visible(stop)) errors.push("停止按钮不可点");
				const transcript = document.querySelector(".chat > .transcript");
				if (transcript.clientHeight < 80 || !visible(transcript)) errors.push("无法回看对话");
				if (${stage === "回答"}) return errors;
				const card = document.querySelector("#interactions .file-approval");
				const body = card.querySelector(".interaction-body");
				if (card.querySelectorAll(".approval-target").length !== 1) errors.push("审批目标重复");
				const more = card.querySelector(".approval-diff + details");
				if (more) more.open = true;
				for (const text of ${JSON.stringify(
					stage === "覆盖" ? [`-${taskApproval.content}`, "+修改 1", "+修改 50"] : [`+${taskApproval.content}`],
				)}) {
					const line = [...card.querySelectorAll(".approval-diff span")].find(node => node.textContent === text);
					if (line) body.scrollTop += line.getBoundingClientRect().top - body.getBoundingClientRect().top;
					if (!line || !visible(line)) errors.push("差异不可读 " + text);
				}
				return errors;
			})()`);
			if (failures?.length) fail(`浏览器: ${width}×${height} ${stage}`, failures.join("、"));
			else pass(`浏览器: ${width}×${height} ${stage}时能读到内容和点击停止`);
		}
		if (stage === "覆盖") {
			const center = await cdp.evaluate<{ x: number; y: number }>(`(() => {
				const rect = document.querySelector("#stop:enabled").getBoundingClientRect();
				return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
			})()`);
			if (!center) throw new Error("找不到停止按钮");
			const prior = await cdp.evaluate<number>(
				`window.e2eSent.filter(item => item.command.type === "chat.stop").length`,
			);
			for (const type of ["mousePressed", "mouseReleased"])
				await cdp.call("Input.dispatchMouseEvent", { type, ...center, button: "left", clickCount: 1 });
			await cdp.waitFor(
				`window.e2eSent.filter(item => item.command.type === "chat.stop").length === ${(prior ?? 0) + 1}
					&& !document.querySelector("#interactions, #stop") && !!document.querySelector(".session.active :is(.status-stopped,.status-idle)")`,
				15_000,
				"横屏点击停止后结束审批",
			);
		}
	} finally {
		await cdp.call("Emulation.clearDeviceMetricsOverride");
	}
}

async function verifyInterruptedReply(cdp: CdpSession): Promise<void> {
	const bodyCount = `Array.from(document.querySelectorAll(".chat .role-assistant .entry-text"))
		.filter(entry => entry.textContent.trim() === ${JSON.stringify(stoppedText)}).length`;
	const stoppedCount = `Array.from(document.querySelectorAll(".chat .role-notice .entry-text"))
		.filter(entry => entry.textContent === "回答已停止").length`;
	const initialBodyCount = (await cdp.evaluate<number>(bodyCount)) ?? 0;
	const initialStoppedCount = (await cdp.evaluate<number>(stoppedCount)) ?? 0;
	await setDraftWithReceipt(cdp, `${stopPrompt} (browser)`);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector("#stop:not([disabled])") && ${bodyCount} === ${initialBodyCount + 1}
			&& document.querySelector("#reply-status")?.textContent === "正在输出正文"
			&& document.querySelector("#reply-jump:not([hidden])") !== null
			&& document.querySelector("#draft")?.value === ""`,
		15_000,
		"长回答输出时已清除发送草稿，正文可见且可以停止",
	);
	await verifyRunViewport(cdp, "回答");
	await cdp.evaluate(`document.querySelector("#reply-jump").click()`);
	await cdp.waitFor(
		`document.activeElement?.matches(".chat > .transcript > .role-assistant")
			&& document.activeElement.querySelector(".entry-text")?.textContent.trim() === ${JSON.stringify(stoppedText)}`,
		15_000,
		"从运行状态跳到正在输出的回复",
	);
	await setDraftWithReceipt(cdp, "浏览器待撤回的消息");
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(
		`document.querySelector(".message-queue")?.textContent.includes("浏览器待撤回的消息")
			&& document.querySelector("#draft")?.value === ""`,
		15_000,
		"消息收到服务端入队确认后清空草稿",
	);
	await cdp.evaluate(`document.querySelector("[data-remove-queued]").click()`);
	await cdp.waitFor(`!document.querySelector(".message-queue")`, 15_000, "撤回后从服务端列表消失");
	pass("浏览器: 运行中排队，收到回执后清空草稿并可撤回");
	await cdp.evaluate(`document.querySelector("[data-panel=sidechat]").click();
		document.querySelector("#side-input").dispatchEvent(new KeyboardEvent("keydown", {
			key: "Escape", bubbles: true, cancelable: true,
		}))`);
	await cdp.waitFor(
		`!document.querySelector(".project-panel") && document.querySelector("#stop:not([disabled])")`,
		15_000,
		"Esc 关闭旁问面板，主回答继续",
	);
	await cdp.evaluate(`document.querySelector("#draft").dispatchEvent(new KeyboardEvent("keydown", {
		key: "Escape", bubbles: true, cancelable: true,
	}))`);
	const expected = `${bodyCount} === ${initialBodyCount + 1} && ${stoppedCount} === ${initialStoppedCount + 1}`;
	await cdp.waitFor(
		`document.querySelector("#stop:not([disabled])") === null
			&& document.querySelector(".session.active .status-stopped") !== null
			&& ${expected}`,
		15_000,
		"停止后保留正文并显示中文提示",
	);
	await cdp.evaluate(`window.beforeStopReload = true`);
	await cdp.call("Page.reload");
	await cdp.waitFor(
		`!window.beforeStopReload && document.querySelector(".status-open") && ${expected}`,
		15_000,
		"刷新后恢复已停止的正文和提示",
	);
	pass("浏览器: 正文开始后停止，刷新后仍保留正文和中文提示");
	pass("浏览器: Esc 优先关闭面板，并在聊天中停止回答");
}

const taskApproval = {
	prompt: "GUI fixture: write from a project task",
	overwrite: "GUI fixture: overwrite the task output",
	file: "需要在批准之前核对完整路径和写入内容的项目验收记录-workbench-output.txt",
	content: "verified task output",
};

async function verifyProjectAcceptance(cdp: CdpSession, workspace: string): Promise<void> {
	const title = "验收 GUI 任务回路";
	const criterion = "确认返回任务后可以验收";
	const setField = (name: string, value: string) =>
		`const field = document.querySelector('#task-form [name="${name}"]');
		field.value = ${JSON.stringify(value)};
		field.dispatchEvent(new Event("input", { bubbles: true }));`;
	const submit = `document.querySelector("#task-form").requestSubmit();`;
	await cdp.evaluate(`document.querySelector("#project-capsule").click()`);
	await cdp.waitFor(`document.querySelector("#create-task:not(:disabled)")`, 15_000, "项目任务可编辑");
	await cdp.evaluate(`document.querySelector("#create-task").click()`);
	await cdp.evaluate(`(() => { ${setField("title", title)} })()`);
	await cdp.evaluate(`(() => { ${setField("acceptance", criterion)} ${submit} })()`);
	const card = `Array.from(document.querySelectorAll(".project-task")).find(task => task.textContent.includes(${JSON.stringify(title)}))`;
	await cdp.waitFor(
		`(${card})?.textContent.includes(${JSON.stringify(criterion)}) && !document.querySelector("#task-form")`,
		15_000,
		"保存验收条件",
	);
	const active = 'document.querySelector(".session.active")?.dataset.session';
	const original = await cdp.evaluate<string>(active);
	const taskId = await cdp.evaluate<string>(`(${card})?.dataset.projectTask`);
	const taskLink = `document.querySelector('.chat [data-task-view="${taskId}"]')`;
	const taskPrimary = `(${card})?.querySelector("[data-task-primary]")`;
	const expandCard = `(${card})?.querySelector(".panel-disclosure:not([open]) summary")?.click()`;
	await cdp.evaluate(expandCard);
	await cdp.evaluate(`${taskPrimary}.click()`);
	await cdp.waitFor(
		`${active} && ${active} !== ${JSON.stringify(original)} && ${taskLink}
			&& !document.querySelector(".project-panel")
			&& document.querySelector("#draft")?.value.includes(${JSON.stringify(title)})
			&& document.querySelector("#draft")?.value.includes(${JSON.stringify(criterion)})
			&& document.querySelector("#task-start-hint:not([hidden])")
			&& !document.querySelector(".chat .role-user")`,
		30_000,
		"开始任务创建并关联空白会话",
	);
	const taskSession = await cdp.evaluate<string>(active);
	const taskBrief = (await cdp.evaluate<string>(`document.querySelector("#draft")?.value ?? ""`)) ?? "";
	if (!taskBrief.includes(title) || !taskBrief.includes(criterion))
		throw new Error("任务会话没有预填可编辑的任务说明");
	await setDraftWithReceipt(cdp, `${taskBrief}\n\n${taskApproval.prompt}`);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	const preview = `document.querySelector("#interactions .file-approval")`;
	await cdp.waitFor(
		`${preview}?.querySelector(".approval-target")?.textContent.includes(${JSON.stringify(taskApproval.file)})
			&& ${preview}?.querySelector(".approval-diff")?.textContent.includes(${JSON.stringify(`+${taskApproval.content}`)})`,
		15_000,
		"任务会话显示待批准的文件和实际差异",
	);
	await verifyRunViewport(cdp, "审批");
	const output = path.join(workspace, taskApproval.file);
	if (await Bun.file(output).exists()) throw new Error("批准前已经写入任务文件");
	await cdp.evaluate(`${preview}.querySelector("[data-decision=once]").click()`);
	const taskReply = `Array.from(document.querySelectorAll(".chat .role-assistant .entry-text"))
		.some(entry => entry.textContent.trim() === "TASK_CLOSEOUT_OK")`;
	await cdp.waitFor(
		`document.querySelector(".session.active .status-idle") && ${taskReply}`,
		15_000,
		"批准后任务会话完成写入",
	);
	if ((await fs.readFile(output, "utf8")) !== taskApproval.content) throw new Error("任务写入内容与审批差异不一致");
	await cdp.evaluate(`document.querySelector("#open-panel-changes").click()`);
	await cdp.waitFor(
		`document.querySelector(".change-turn .change-action")?.textContent === "新增"
			&& document.querySelector(".change-turn code")?.textContent.includes(${JSON.stringify(taskApproval.file)})`,
		15_000,
		"任务刚写入的文件标为新增",
	);
	await cdp.evaluate(`document.querySelector(".change-turn header [data-changes-preview-turn]").click()`);
	await cdp.waitFor(
		`document.querySelector(".change-preview details[open] pre")?.innerText.includes(${JSON.stringify(`+${taskApproval.content}`)})
			&& !document.querySelector("[data-changes-restore-turn]")`,
		15_000,
		"本轮只读差异直接展示新增内容且没有恢复按钮",
	);
	await cdp.evaluate(`document.querySelector("[data-changes-preview-cancel]").click()`);
	await cdp.evaluate(`document.querySelector(".change-turn header [data-changes-turn]").click()`);
	await cdp.waitFor(
		`document.querySelector(".change-preview .change-action")?.textContent.includes("将删除新建文件")
			&& document.querySelector("[data-changes-restore-turn]:enabled")`,
		15_000,
		"恢复预览明确告知将删除新建文件",
	);
	await cdp.evaluate(`document.querySelector("[data-changes-preview-cancel]").click()`);
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	if ((await Bun.file(output).text()) !== taskApproval.content) throw new Error("取消恢复后任务文件发生变化");
	pass("浏览器: 区分本轮新增与恢复删除，只读预览并取消恢复不改文件");
	await cdp.evaluate(`document.querySelector("#new-session").click()`);
	await cdp.waitFor(`${active} && ${active} !== ${JSON.stringify(taskSession)}`, 15_000, "离开任务会话");
	await cdp.evaluate(`document.querySelector("#project-capsule").click()`);
	await cdp.waitFor(`${taskPrimary}?.textContent.includes("打开关联会话")`, 15_000, "任务卡保留已关联会话");
	await cdp.evaluate(expandCard);
	await cdp.evaluate(`${taskPrimary}.click()`);
	await cdp.waitFor(
		`${active} === ${JSON.stringify(taskSession)} && ${taskLink} && !document.querySelector(".project-panel")
			&& ${taskReply}`,
		30_000,
		"从任务卡恢复原会话和审批后的历史",
	);
	pass("浏览器: 从任务卡开会话、审批文件差异并恢复原会话");
	await cdp.evaluate(`${taskLink}.click()`);
	await cdp.evaluate(`document.querySelector("#all-tasks").click()`);
	await cdp.evaluate(expandCard);
	const review = `(${card})?.querySelector('[data-action="review"]:not(:disabled)')`;
	await cdp.waitFor(review, 15_000, "任务可以送审");
	await cdp.evaluate(`${review}.click()`);
	await cdp.waitFor(
		`document.querySelector('[data-task-group="waiting"] .project-task')?.textContent.includes(${JSON.stringify(title)})
		&& document.querySelector("#project-capsule")?.textContent.includes("等你 1")`,
		15_000,
		"任务送审后进入待我处理",
	);
	await cdp.evaluate(`(${card})?.querySelector('[data-action="accept"]')?.click()`);
	await cdp.evaluate(`(() => { ${setField("summary", "回归用例通过")} ${submit} })()`);
	await cdp.waitFor(
		`!document.querySelector("#task-form") && document.querySelector("#project-capsule")?.textContent.includes("等你 0")
		&& document.querySelector("#task-group-done")?.getAttribute("aria-expanded") === "false"`,
		15_000,
		"人工验收后收起完成项",
	);
	await cdp.evaluate(`document.querySelector("#task-group-done").click()`);
	await cdp.waitFor(`(${card})?.textContent.includes("回归用例通过")`, 15_000, "已保存人工验收依据");
	await cdp.evaluate(`document.querySelector("#close-panel").click()`);
	pass("浏览器: 保存验收条件、送审、人工验收并回看证据");
	await setDraftWithReceipt(cdp, taskApproval.overwrite);
	await cdp.evaluate(`document.querySelector("#composer").requestSubmit()`);
	await cdp.waitFor(`${preview}?.querySelector(".approval-diff-remove")`, 15_000, "显示覆盖文件的删除行");
	await verifyRunViewport(cdp, "覆盖");
	if ((await Bun.file(output).text()) !== taskApproval.content) throw new Error("停止审批后仍覆盖了任务文件");
	pass("浏览器: 横屏点击停止取消覆盖并保留原文");
}

interface WorkbenchInstance {
	url: string;
	base: string;
	home: string;
	workspace: string;
	log: string;
	stop: () => Promise<void>;
}

async function startInstance(modelConfig: Config): Promise<WorkbenchInstance> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-e2e-"));
	const home = path.join(root, "home");
	const workspace = path.join(root, "workspace");
	const log = path.join(root, "gui.log");
	await fs.mkdir(workspace, { recursive: true });
	const skill = path.join(workspace, "browser-skill", "SKILL.md");
	await Bun.write(
		skill,
		`---\nname: browser-skill\ndescription: "${"ThisSkillDescriptionMustWrapInTheBrowser".repeat(30)}"\n---\nConfirm the request in one sentence.\n`,
	);
	const gated = path.join(workspace, "browser-gated", "SKILL.md");
	await Bun.write(gated, "---\nname: browser-gated\ndescription: Requires approval.\n---\nConfirm the request.\n");
	await Bun.write(path.join(workspace, "code-mode-fixture.txt"), "GUI_CODE_FIXTURE");
	const config = modelConfig;
	config.resources.skills = [skill, gated];
	config.resources.disabled = ["skill:browser-gated"];
	await saveConfig(home, config);
	await Bun.write(log, "");
	const bun = toPosix(process.execPath);
	const script = `exec '${bun}' --no-env-file '${toPosix(launcher)}' --gui --gui-port 0 --home '${toPosix(home)}' --cwd '${toPosix(workspace)}' > '${toPosix(log)}' 2>&1`;
	const env = { ...process.env, PRODUCT_TEST_KEY: "local-fixture-key" };
	const child =
		process.platform === "win32"
			? Bun.spawn(["C:/Program Files/Git/bin/bash.exe", "-c", script], {
					cwd: repo,
					env,
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
				})
			: Bun.spawn(["bash", "-c", script], { cwd: repo, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	const stop = async (): Promise<void> => {
		if (child.exitCode === null) {
			// Windows needs taskkill for grandchildren. On Unix the launcher forwards SIGTERM.
			if (process.platform === "win32") killTree(child.pid);
			else child.kill("SIGTERM");
			await Promise.race([child.exited, Bun.sleep(3_000)]);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
		await child.exited.catch(() => {});
		if (!keep) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
	};
	const deadline = Date.now() + stepTimeout;
	let url = "";
	try {
		while (Date.now() < deadline) {
			const text = await Bun.file(log)
				.text()
				.catch(() => "");
			const match = text.match(/^http:\/\/127\.0\.0\.1:\d+\/\r?$/m);
			if (match) {
				url = match[0].trim();
				break;
			}
			if (child.exitCode !== null) throw new Error(`launcher 提前退出：${text.slice(-800)}`);
			await Bun.sleep(250);
		}
		if (!url) throw new Error(`等待 GUI URL 超时：${(await Bun.file(log).text()).slice(-800)}`);
	} catch (error) {
		await stop();
		throw error;
	}
	const base = new URL(url).origin;
	return {
		url,
		base,
		home,
		workspace,
		log,
		stop,
	};
}

const approvedFileContent = "gui fixture output\n";
const stopPrompt = "GUI fixture: stop a pending reply";
const stoppedText = "已经显示的正文。第二段也应保留。";
const replayPrompt = "GUI fixture: replay observed OpenCode Go stream";
// Keep observed timing and fragment lengths, but substitute synthetic text and omit provider metadata.
function replayParts(entries: number[][], start: number): { delayMs: number; text: string }[] {
	let offset = start;
	return entries.map(([delayMs = 0, size = 0]) => ({
		delayMs,
		text: Array.from({ length: size }, () => String.fromCharCode(0x4e00 + offset++)).join(""),
	}));
}
const replayReasoningParts = replayParts(deepseekStreamShape.reasoning, 0);
const replayTextParts = replayParts(deepseekStreamShape.text, 1_000);
const replayText = replayTextParts.map(part => part.text).join("");

const intelligentUiPrompt = "GUI fixture: intelligent ui card";
const intelligentUiCardJson = `{
  "v": 1,
  "type": "stack",
  "title": "月费用试算",
  "state": { "requests": 1000, "price": 0.02, "months": 1 },
  "children": [
    { "type": "slider", "label": "每月请求次数", "bind": "requests", "min": 100, "max": 10000, "step": 100 },
    { "type": "row", "children": [
      { "type": "numberInput", "label": "单价（美元）", "bind": "price", "min": 0, "max": 10, "step": 0.01 },
      { "type": "select", "label": "周期", "bind": "months", "options": [
        { "label": "每月", "value": 1 }, { "label": "每年", "value": 12 }
      ] }
    ] },
    { "type": "metric", "label": "预计费用", "unit": "USD", "value": { "expr": "round(requests * price * months, 2)" } }
  ]
}`;
const intelligentUiIntro = "按每次 0.02 美元计算，每月 1,000 次约为 20 美元。拖动滑块可试算其他用量。\n\n";
const intelligentUiCore = `\`\`\`z9t-ui\n${intelligentUiCardJson}\n\`\`\``;
const intelligentUiTail = ["\n\n这里按固定单价估算，", "未计入阶梯优惠。", "后续正文继续出现。"];
const intelligentUiAnswer = `${intelligentUiIntro}${intelligentUiCore}${intelligentUiTail.join("")}`;
const intelligentUiStreamParts: { delayMs: number; delta: { content: string } }[] = [
	{ delayMs: 80, delta: { content: intelligentUiIntro } },
	...Array.from({ length: Math.ceil(intelligentUiCore.length / 64) }, (_, index) => ({
		delayMs: 12,
		delta: { content: intelligentUiCore.slice(index * 64, (index + 1) * 64) },
	})),
	...intelligentUiTail.map((content, index) => ({
		delayMs: index === 0 ? 120 : 450,
		delta: { content },
	})),
];

const intelligentUiTabsPrompt = "GUI fixture: intelligent ui tabs";
const intelligentUiTabsAnswer = `在这组模拟数据里，方案 A 用时最长，方案 C 用时最短。

\`\`\`z9t-ui
{
  "v": 1,
  "type": "tabs",
  "title": "三种方案耗时",
  "tabs": [
    { "label": "对比", "children": [
      { "type": "barChart", "unit": "ms", "data": [["方案 A", 120], ["方案 B", 95], ["方案 C", 80]] }
    ] },
    { "label": "数据", "children": [
      { "type": "table", "columns": ["方案", "耗时（ms）"], "rows": [["A", 120], ["B", 95], ["C", 80]] }
    ] }
  ]
}
\`\`\`

这里展示标签页、柱状图和数据表排序。`;

const intelligentUiGridPrompt = "GUI fixture: intelligent ui grid";
const intelligentUiGridAnswer = `示例项目本月完成 30 项，仍有 10 项待处理。

\`\`\`z9t-ui
{
  "v": 1, "type": "grid", "title": "项目进度示例",
  "children": [
    { "type": "metric", "label": "完成率", "value": 75, "unit": "%" },
    { "type": "pieChart", "title": "任务构成", "data": [["已完成", 30], ["待处理", 10]] },
    { "type": "lineChart", "title": "累计完成", "unit": "项", "data": [["第 1 周", 3], ["第 2 周", 12], ["第 3 周", 20], ["第 4 周", 30]] },
    { "type": "collapse", "title": "统计口径", "children": [
      { "type": "text", "text": "按本月首次登记的 40 项任务计算，数据仅用于演示。" }
    ] }
  ]
}
\`\`\`

这里展示网格、环形图、折线图和折叠内容。`;

const intelligentUiNarrowChartPrompt = "GUI fixture: intelligent ui narrow chart";
const intelligentUiNarrowChartJson =
	'{"v":1,"type":"barChart","title":"窄屏测试","unit":"requests per millisecond","data":[["长标签下的请求数量",1000000000000],["负数",-123456789],["零",0]]}';
const intelligentUiEnglishChartJson =
	'{"v":1,"type":"barChart","title":"连续英文","unit":"requests per millisecond","data":[["continuousEnglishLabelWithoutSpaces_ABCDEFGHIJKLMNOPQRSTUVWXYZ",-123456789]]}';
const intelligentUiNarrowChartAnswer = `下面比较不同请求速率。\n\n\`\`\`z9t-ui\n${intelligentUiNarrowChartJson}\n\`\`\`\n\n\`\`\`z9t-ui\n${intelligentUiEnglishChartJson}\n\`\`\`\n\n长标签、连续英文、负号和长单位都应完整显示。`;

const intelligentUiToolPrompt = "GUI fixture: intelligent ui tool insertion";
const intelligentUiApprovalPrompt = "GUI fixture: intelligent ui approval during interaction";
const intelligentUiApprovalFile = "intelligent-ui-approval.txt";
const intelligentUiFailurePrompt = "GUI fixture: intelligent ui tool failure claim";
const intelligentUiClaimAnswer = `模型声称全部通过。

\`\`\`z9t-ui
{
  "v": 1, "type": "stack", "title": "模型结论",
  "children": [
    { "type": "metric", "label": "验证状态", "value": "已通过" },
    { "type": "text", "text": "已通过全部检查，可以执行。" }
  ]
}
\`\`\`
`;

async function verifyStreamReplay(client: ProtoClient, runtime: RuntimeScope): Promise<void> {
	const cursor = client.events.at(-1)?.seq ?? 0;
	const submitted = await request(client, { type: "chat.submit", target: runtime, text: replayPrompt });
	if (!submitted.ok) throw new Error(submitted.message ?? "流式回放请求未接纳");
	const partial = await client.waitEvent(
		event =>
			event.seq > cursor &&
			event.type === "transcript.delta" &&
			event.payload.entries.some(
				entry =>
					entry.role === "assistant" &&
					entry.text.length > 0 &&
					entry.text.length < replayText.length &&
					replayText.startsWith(entry.text),
			),
		10_000,
		"等待回放中的部分正文",
	);
	const final = await client.waitEvent(
		event =>
			event.seq > partial.seq &&
			event.type === "transcript.append" &&
			event.payload.entries.some(entry => entry.role === "assistant" && entry.text === replayText),
		10_000,
		"等待回放结束后的完整正文",
	);
	await client.waitEvent(
		event => event.seq > final.seq && event.type === "runtime" && event.payload.status === "idle",
	);
	const stages = client.events.flatMap(event =>
		event.seq > cursor && event.type === "runtime" && event.payload.activity ? [event.payload.activity.kind] : [],
	);
	let stageIndex = -1;
	for (const stage of ["model", "thinking", "reply"] as const) {
		stageIndex = stages.indexOf(stage, stageIndex + 1);
		if (stageIndex === -1) throw new Error(`流式回放缺少按顺序到达的运行阶段：${stage}`);
	}
	pass("按真实响应间隔回放思考、正文和结束事件");
}
const jobCases = [
	{ prompt: "GUI fixture: finish background job", marker: "GUI_JOB_DONE", seconds: 1, status: "succeeded" },
	{ prompt: "GUI fixture: stop background job", marker: "GUI_JOB_STOP", seconds: 30, status: "cancelled" },
] as const;
const jobCommand = (example: (typeof jobCases)[number]) =>
	process.platform === "win32"
		? `Write-Output '${example.marker}'; Start-Sleep -Seconds ${example.seconds}`
		: `echo ${example.marker}; exec sleep ${example.seconds}`;
const approvalCases = [
	{ prompt: "GUI fixture: approve one write", file: "approved.txt", decision: "once" },
	{ prompt: "GUI fixture: deny one write", file: "denied.txt", decision: "deny" },
] as const;

async function verifyIntelligentUiContract(
	client: ProtoClient,
	runtime: RuntimeScope,
	model: { requests: readonly WireRequest[] },
): Promise<void> {
	// The actual workbench request carries the card capability; the user message stays verbatim.
	const initialRequest = model.requests.find(request =>
		JSON.stringify(request.messages).includes(initialSessionPrompt),
	);
	if (!initialRequest) throw new Error("模型请求中找不到初始用户消息");
	const systemText = JSON.stringify(initialRequest.messages[0]);
	if (!systemText.includes("z9t-ui") || !systemText.includes("智能回答卡片"))
		throw new Error("主工作台模型请求缺少智能卡片能力说明");
	const initialUser = initialRequest.messages.findLast(message => message.role === "user");
	const initialUserText = contentText(initialUser?.content);
	if (initialUserText.includes("z9t-ui") || initialUserText.includes("智能回答卡片"))
		throw new Error("协议说明出现在了用户原文里");
	pass("模型请求包含卡片能力，用户原文保持原样");

	const cursor = client.events.at(-1)?.seq ?? 0;
	const submitted = await request(client, { type: "chat.submit", target: runtime, text: intelligentUiPrompt });
	if (!submitted.ok) throw new Error(submitted.message ?? "智能卡片请求未接纳");
	const final = await client.waitEvent(
		event =>
			event.seq > cursor &&
			event.type === "transcript.append" &&
			event.payload.entries.some(
				entry => entry.role === "assistant" && entry.text.includes("```z9t-ui") && entry.text.includes("月费用试算"),
			),
		60_000,
		"等待智能卡片回复保存",
	);
	await client.waitEvent(event => event.seq > final.seq && event.type === "runtime" && event.payload.status === "idle");
	pass("智能卡片回复完整写入会话");

	// Settings: answerUi rides the revision, old/stale saves conflict, running mode stays frozen.
	const workspaceTarget = { kind: "workspace" as const, projectId: runtime.projectId };
	const firstRead = await request(client, { type: "settings.read", target: workspaceTarget });
	const firstSettings = (firstRead.data as { settings?: { approval: string; searchLimit: number; answerUi?: string; revision: string } } | undefined)?.settings;
	if (!firstRead.ok || !firstSettings || firstSettings.answerUi !== "auto")
		throw new Error(`settings.read 缺少 answerUi=auto：${JSON.stringify(firstRead)}`);
	const saved = await request(client, {
		type: "settings.save",
		target: workspaceTarget,
		revision: firstSettings.revision,
		values: { approval: firstSettings.approval, searchLimit: firstSettings.searchLimit, answerUi: "rich" },
	});
	const savedSettings = (saved.data as { settings?: { answerUi?: string; revision: string } } | undefined)?.settings;
	if (!saved.ok || savedSettings?.answerUi !== "rich")
		throw new Error(`settings.save answerUi 失败：${JSON.stringify(saved)}`);
	const conflict = await request(client, {
		type: "settings.save",
		target: workspaceTarget,
		revision: firstSettings.revision,
		values: { approval: firstSettings.approval, searchLimit: firstSettings.searchLimit, answerUi: "plain" },
	});
	if (conflict.ok || conflict.code !== "conflict") throw new Error("旧 revision 的 answerUi 保存没有冲突拒绝");
	const runtimeAfterSave = await client.waitEvent(
		event =>
			event.type === "runtime" &&
			typeof (event.payload as { answerUi?: unknown }).answerUi === "string" &&
			(event.payload as { answerUi: string }).answerUi === "auto",
		5_000,
		"运行中模式保持冻结",
	).catch(() => undefined);
	const replay = await request(client, { type: "settings.read", target: workspaceTarget });
	const replaySettings = (replay.data as { settings?: { answerUi?: string; revision: string } } | undefined)?.settings;
	if (replaySettings?.answerUi !== "rich") throw new Error("设置未持久化 answerUi=rich");
	// Restore auto for any later restart in this run.
	const restored = await request(client, {
		type: "settings.save",
		target: workspaceTarget,
		revision: replaySettings.revision,
		values: { approval: firstSettings.approval, searchLimit: firstSettings.searchLimit, answerUi: "auto" },
	});
	if (!restored.ok) throw new Error(`恢复 answerUi=auto 失败：${JSON.stringify(restored)}`);
	pass("回答展示设置写入、revision 冲突与运行中冻结", runtimeAfterSave ? "runtime 仍为 auto" : "未发生重启");
}

async function verifyToolApprovals(
	client: ProtoClient,
	runtime: RuntimeScope,
	workspace: string,
	model: { requests: readonly WireRequest[] },
): Promise<void> {
	for (const example of approvalCases) {
		const cursor = client.events.at(-1)?.seq ?? 0;
		const submission = command({ type: "chat.submit", target: runtime, text: example.prompt });
		client.send({ type: "command", command: submission });
		const event = await client.waitEvent(
			entry => entry.seq > cursor && entry.type === "interaction" && entry.payload.kind === "approval",
			stepTimeout,
			"等待本地文件工具审批",
		);
		if (event.type !== "interaction") throw new Error("未收到审批请求");
		const preview = event.payload.filePreview;
		if (
			!preview ||
			preview.operation !== "create" ||
			!preview.target.endsWith(example.file) ||
			!preview.diff.includes("+gui fixture output") ||
			preview.addedLines !== 1 ||
			preview.removedLines !== 0 ||
			preview.truncated
		)
			throw new Error("新建文件的审批没有携带可核对的差异");
		// The repeated text is a distinct message with its own entry id: it must be
		// counted twice, while a late source-id update for one message stays one.
		const followUps = example.decision === "once" ? ["排队第一条", "排队第二条", "排队第一条"] : [];
		for (const text of followUps) {
			const queued = await request(client, { type: "chat.submit", target: runtime, text });
			if (!queued.ok) throw new Error(queued.message ?? "运行中无法接纳后续消息");
			// Distinct submissions need distinct timestamps; same-millisecond process
			// calls otherwise collide in persistence keys for identical text.
			await Bun.sleep(10);
		}
		const output = path.join(workspace, example.file);
		const readOutput = () =>
			fs.readFile(output, "utf8").catch(error => {
				if (error.code === "ENOENT") return null;
				throw error;
			});
		if ((await readOutput()) !== null) throw new Error("文件在审批前已被写入");
		const modelRequestMark = model.requests.length;
		client.send({
			type: "answer",
			requestId: event.payload.requestId,
			scope: event.payload.scope,
			answer: { kind: "approval", decision: example.decision },
		});
		const submitted = await client.waitResult(submission.commandId);
		if (!submitted.ok) throw new Error(submitted.message ?? "审批用例未接纳");
		const result = await client.waitEvent(
			entry =>
				entry.seq > event.seq &&
				entry.type === "transcript.append" &&
				entry.payload.entries.some(
					item =>
						item.tool?.name === "write" &&
						item.tool.status === (example.decision === "once" ? "succeeded" : "failed"),
				),
			stepTimeout,
			"等待文件工具结果",
		);
		if (
			example.decision === "deny" &&
			(result.type !== "transcript.append" ||
				!result.payload.entries.some(item => item.tool?.name === "write" && item.tool.deniedBeforeExecution))
		)
			throw new Error("明确拒绝写入后，工具结果没有标明未执行");
		await client.waitEvent(
			entry => entry.seq > result.seq && entry.type === "runtime" && entry.payload.status === "idle",
		);
		if (followUps.length) {
			const deadline = Date.now() + 15_000;
			let userEntries: TranscriptEntry[] = [];
			for (;;) {
				const merged = [...mergedTranscriptEntries(client.events, result.seq).values()];
				userEntries = merged.filter(entry => entry.role === "user" && followUps.includes(entry.text));
				if (userEntries.length === followUps.length) break;
				if (Date.now() > deadline)
					throw new Error(
						`排队消息数量不符：${userEntries.map(entry => `${entry.id}:${entry.sourceId ?? "无"}`).join(",")}`,
					);
				await Bun.sleep(20);
			}
			const posted = userEntries.map(entry => entry.text);
			if (posted.join("\n") !== followUps.join("\n"))
				throw new Error(`排队消息未在原回合后按顺序发送一次：${posted.join(" | ")}`);
			if (new Set(userEntries.map(entry => entry.id)).size !== followUps.length)
				throw new Error("不同编号的同文排队消息被错误合并");
			const modelOrder = model.requests
				.slice(modelRequestMark)
				.map(request => lastUserText(request))
				.filter(text => followUps.includes(text));
			if (modelOrder.join("\n") !== followUps.join("\n"))
				throw new Error(`实际模型输入顺序不符：${modelOrder.join(" | ")}`);
			const finalRequest = model.requests.at(-1);
			const finalContext = (finalRequest?.messages ?? [])
				.filter(message => message.role === "user")
				.map(message => contentText(message.content).trim())
				.filter(text => followUps.includes(text));
			if (finalContext.join("\n") !== followUps.join("\n"))
				throw new Error(`最终模型上下文中的排队消息顺序不符：${finalContext.join(" | ")}`);
			const persistDeadline = Date.now() + 15_000;
			let persisted: string[] = [];
			let historyError: string | undefined;
			for (;;) {
				const history = await request(client, {
					type: "sessions.read",
					target: { kind: "workspace", projectId: runtime.projectId },
					session: { presetId: runtime.presetId, sessionId: runtime.sessionId },
				});
				const page = (history.data as { page?: TranscriptPage } | undefined)?.page;
				historyError = history.ok ? undefined : history.message;
				persisted =
					page?.entries
						.filter(entry => entry.role === "user" && followUps.includes(entry.text))
						.map(entry => entry.text) ?? [];
				if (persisted.join("\n") === followUps.join("\n")) break;
				if (Date.now() > persistDeadline)
					throw new Error(
						`持久化排队消息条数或顺序不符：${historyError ?? (persisted.join(" | ") || "缺少历史页")}`,
					);
				await Bun.sleep(50);
			}
			pass("后续消息按编号合并、模型输入顺序与持久化条数一致", `${followUps.length} 条（含同文不同编号，各一次）`);
		}
		const actual = await readOutput();
		const expected = example.decision === "once" ? approvedFileContent : null;
		if (actual !== expected)
			throw new Error(`${example.file}: 审批决定 ${example.decision} 后的文件内容为 ${JSON.stringify(actual)}`);
		pass(example.decision === "once" ? "文件工具仅本次审批后写入" : "拒绝文件工具后保持未写入");
	}
}

async function verifyBackgroundJobs(
	client: ProtoClient,
	runtime: RuntimeScope,
	originalPermissions: "manual" | "auto" | "full",
): Promise<void> {
	const target = { kind: "workspace", projectId: runtime.projectId };
	// Exercise job management with fixed local commands in the disposable fixture.
	// Isolation and tool approvals have their own checks and may be unavailable on the test host.
	const before = (await snapshotPermissions(client)) ?? observedPermissions(client) ?? originalPermissions;
	const runtimeEventsBefore = client.events.filter(event => event.type === "runtime").length;
	const refused = await request(client, { type: "permissions.set", target: runtime, mode: "full" });
	if (refused.ok) throw new Error("未确认的完整授权请求不应通过");
	if (!refused.message?.includes("确认")) throw new Error(`未确认的完整授权拒绝信息不明确：${refused.message}`);
	const runtimeEventsAfter = client.events.filter(event => event.type === "runtime").length;
	if (runtimeEventsAfter !== runtimeEventsBefore) throw new Error("未确认的完整授权请求发布了 runtime 权限变更事件");
	const afterRefusal = await snapshotPermissions(client);
	if (afterRefusal !== before) throw new Error(`未确认的完整授权改变了权限：${afterRefusal ?? "未知"}`);
	const fullCursor = client.events.at(-1)?.seq ?? 0;
	let fullSucceeded = false;
	try {
		const full = await request(client, {
			type: "permissions.set",
			target: runtime,
			mode: "full",
			confirmed: true,
		});
		if (!full.ok) throw new Error(full.message ?? "无法准备后台任务测试");
		fullSucceeded = true;
		const notice = (full.data as { approvalModeNotice?: unknown } | undefined)?.approvalModeNotice;
		if (typeof notice !== "string" || !notice.includes("完整授权"))
			throw new Error("正式确认完整授权后没有返回影响范围回执");
		await client.waitEvent(
			event => event.seq > fullCursor && event.type === "runtime" && event.payload.permissions === "full",
			stepTimeout,
			"等待完整授权生效",
		);
		for (const example of jobCases) {
			const cursor = client.events.at(-1)?.seq ?? 0;
			const submitted = await request(client, { type: "chat.submit", target: runtime, text: example.prompt });
			if (!submitted.ok) throw new Error(submitted.message ?? "后台命令请求未接纳");
			const started = await client.waitEvent(
				event =>
					event.seq > cursor &&
					event.type === "jobs" &&
					event.payload.jobs.some(job => job.command.includes(example.marker) && job.status === "running"),
				stepTimeout,
				"等待后台任务启动",
			);
			const job = started.type === "jobs" && started.payload.jobs.find(job => job.command.includes(example.marker));
			if (!job) throw new Error("未收到后台任务");
			const output = { type: "jobs.output", target, jobId: job.id };
			if (example.status === "cancelled") {
				await client.waitEvent(
					event => event.seq > started.seq && event.type === "runtime" && event.payload.status === "idle",
				);
				const liveLog = await request(client, output);
				if (!liveLog.ok || !String(liveLog.data?.text).includes(example.marker))
					throw new Error(liveLog.message ?? "后台任务日志缺少运行中的输出");
				const stopped = await request(client, { type: "jobs.stop", target, jobId: job.id });
				if (!stopped.ok) throw new Error(stopped.message ?? "停止后台任务失败");
			}
			await client.waitEvent(
				event =>
					event.seq > started.seq &&
					event.type === "jobs" &&
					event.payload.jobs.some(entry => entry.id === job.id && entry.status !== "running"),
				stepTimeout,
				"等待后台任务结束状态",
			);
			await client.waitEvent(
				event => event.seq > started.seq && event.type === "runtime" && event.payload.status === "idle",
			);
			const log = await request(client, output);
			const lastJobs = client.events.findLast(event => event.type === "jobs");
			const status = lastJobs?.payload.jobs.find(entry => entry.id === job.id)?.status;
			if (status !== example.status)
				throw new Error(
					`后台任务状态为 ${status}，预期 ${example.status}。日志：${String(log.data?.text ?? log.message)}`,
				);
			if (!log.ok || !String(log.data?.text).includes(example.marker))
				throw new Error(log.message ?? "后台任务结束后无法读取日志");
			pass(example.status === "succeeded" ? "后台任务自然完成并推送状态" : "主回复结束后读取并停止后台任务");
		}
	} finally {
		const restoreCursor = client.events.at(-1)?.seq ?? 0;
		const restored = await request(client, { type: "permissions.set", target: runtime, mode: before });
		if (!restored.ok) throw new Error(restored.message ?? "后台任务测试后未恢复原授权");
		if (fullSucceeded && before !== "full")
			await client.waitEvent(
				event => event.seq > restoreCursor && event.type === "runtime" && event.payload.permissions === before,
				stepTimeout,
				"等待恢复原授权",
			);
	}
	pass("完全访问正式确认与恢复原授权", `原授权 ${before}`);
}

async function runWorkbench(modelConfig: Config, model: { requests: readonly WireRequest[] }): Promise<void> {
	let instance: WorkbenchInstance | undefined;
	let client: ProtoClient | undefined;
	try {
		instance = await startInstance(modelConfig);
		pass("启动 --gui 实例", instance.url);

		const page = await (await fetch(`${instance.base}/`)).text();
		const script = page.match(/<script\b[^>]*\bsrc="([^"]+\.js)"/)?.[1];
		if (!script) throw new Error("工作台页面没有引用打包后的脚本");
		const asset = await fetch(new URL(script, instance.url));
		if (!asset.ok || !asset.headers.get("content-type")?.includes("javascript"))
			throw new Error(`工作台脚本无法加载（HTTP ${asset.status}）`);
		pass("托管构建后的工作台页面");

		const exchange = await fetch(`${instance.base}/api/session`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: instance.base },
			body: JSON.stringify({ mode: "local" }),
		});
		if (exchange.status !== 200) throw new Error(`本地连接失败（${exchange.status}）`);
		const { token } = (await exchange.json()) as { token: string };
		pass("同源页面可直接建立本地会话");
		if (sessionControlsOnly) {
			const browser = await browserLeg(instance.url, os.tmpdir(), instance.workspace);
			const report = { ok: results.every(result => result.ok), results, browser };
			console.log(JSON.stringify(report, null, 2));
			if (reportPath) await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`);
			if (!report.ok) process.exitCode = 1;
			return;
		}

		const socketUrl = `ws://127.0.0.1:${new URL(instance.base).port}/ws`;
		client = await ProtoClient.connect(socketUrl, token);
		const snapshotEvent = await client.waitEvent(event => event.type === "snapshot");
		const snapshot = snapshotEvent.payload as GuiSnapshot;
		if (!snapshot.workspace.projectId || !snapshot.runtime?.session.sessionId)
			throw new Error("snapshot 缺少工作区/运行时身份");
		pass(
			"WebSocket 快照",
			`epoch=${snapshot.serverEpoch.slice(0, 8)} cursor=${snapshot.cursor} project=${snapshot.workspace.projectId} models=${snapshot.workspace.models?.length ?? 0}`,
		);
		if (snapshot.runtime?.answerUi !== "auto")
			throw new Error(`运行态快照缺少生效的回答展示模式：${String(snapshot.runtime?.answerUi)}`);
		pass("运行态快照包含生效的回答展示模式", snapshot.runtime.answerUi);

		let runtime = runtimeScopeOf(snapshot);

		const initialSubmitted = await request(client, {
			type: "chat.submit",
			target: runtime,
			text: initialSessionPrompt,
		});
		if (!initialSubmitted.ok) throw new Error(initialSubmitted.message ?? "初始会话消息未被接纳");
		const initialReply = await client.waitEvent(
			event =>
				event.seq > snapshot.cursor &&
				event.type === "transcript.append" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === initialSessionReply),
			240_000,
			"等待初始会话回复",
		);
		await client.waitEvent(
			event => event.seq > initialReply.seq && event.type === "runtime" && event.payload.status === "idle",
		);
		pass("初始会话保存可识别正文", initialSessionReply);

		const created = await request(client, {
			type: "sessions.new",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		if (!created.ok) throw new Error(created.message ?? "sessions.new 失败");
		const newRuntime = await client.waitEvent(
			event =>
				event.type === "runtime" &&
				(event.payload as { scope: { sessionId: string } }).scope.sessionId !== runtime.sessionId,
			stepTimeout,
			"等待新会话运行时",
		);
		runtime = (newRuntime.payload as { scope: typeof runtime }).scope;
		pass("新建会话", runtime.sessionId);

		const submitted = await request(client, {
			type: "chat.submit",
			target: runtime,
			text: "用一句话确认你收到了这条消息。",
		});
		if (!submitted.ok) throw new Error(submitted.message ?? "chat.submit 被拒绝");
		const reply = await client.waitEvent(
			event =>
				event.type === "transcript.append" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === "LOCAL_GUI_OK"),
			240_000,
			"等待助手回复",
		);
		pass("本地模拟模型对话回合", "LOCAL_GUI_OK");
		await client.waitEvent(
			event => event.seq > reply.seq && event.type === "runtime" && event.payload.status === "idle",
		);

		const beforeStop = client.events.at(-1)?.seq ?? 0;
		const stopSubmit = command({
			type: "chat.submit",
			target: runtime,
			text: stopPrompt,
		});
		client.send({ type: "command", command: stopSubmit });
		const running = await client.waitEvent(
			event => event.seq > beforeStop && event.type === "runtime" && event.payload.status === "running",
			stepTimeout,
			"等待进入运行中再停止",
		);
		const visible = await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "transcript.delta" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === stoppedText),
			stepTimeout,
			"等待思考结束、正文已流出再停止",
		);
		if (visible.type !== "transcript.delta") throw new Error("缺少流式正文");
		const stopSubmission = await client.waitResult(stopSubmit.commandId, 5_000);
		if (!stopSubmission.ok) throw new Error(stopSubmission.message ?? "长回答提交失败");
		pass("长回答仍在输出时已确认发送");
		const visibleId = visible.payload.entries.find(entry => entry.text === stoppedText)?.id;
		const reconnect = await ProtoClient.connect(socketUrl, token);
		const partialSnapshot = await reconnect
			.waitEvent(event => event.type === "snapshot")
			.finally(() => reconnect.close());
		if (
			partialSnapshot.type !== "snapshot" ||
			!partialSnapshot.payload.transcript?.some(
				entry => entry.id === visibleId && entry.text === stoppedText && entry.streaming,
			)
		)
			throw new Error(
				`重连快照没有恢复正在输出的正文（${partialSnapshot.type === "snapshot" ? JSON.stringify({ status: partialSnapshot.payload.runtime?.status, expectedId: visibleId, entries: partialSnapshot.payload.transcript?.map(entry => [entry.id, entry.role, entry.streaming, entry.text.length]) }) : partialSnapshot.type}）`,
			);
		pass("重连快照保留正在输出的正文");
		const queuedText = "这条排队消息将被撤回";
		const queued = await request(client, { type: "chat.submit", target: runtime, text: queuedText });
		if (!queued.ok) throw new Error(queued.message ?? "运行中无法排队");
		const queueEvent = await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "runtime" &&
				event.payload.queuedMessages?.some(item => item.text === queuedText) === true,
			5_000,
			"等待服务端队列状态",
		);
		if (queueEvent.type !== "runtime") throw new Error("缺少队列状态");
		const queueId = queueEvent.payload.queuedMessages?.find(item => item.text === queuedText)?.id;
		const queueObserver = await ProtoClient.connect(socketUrl, token);
		const queuedSnapshot = await queueObserver
			.waitEvent(event => event.type === "snapshot")
			.finally(() => queueObserver.close());
		if (
			queuedSnapshot.type !== "snapshot" ||
			!queuedSnapshot.payload.runtime?.queuedMessages?.some(item => item.id === queueId)
		)
			throw new Error("重连快照未保留待发送消息");
		const removed = await request(client, { type: "chat.queue.remove", target: runtime, queueId });
		if (!removed.ok) throw new Error(removed.message ?? "撤回排队消息失败");
		await client.waitEvent(
			event => event.seq > queueEvent.seq && event.type === "runtime" && event.payload.queuedMessages?.length === 0,
			5_000,
			"等待排队消息撤回",
		);
		const stopping = await request(client, { type: "chat.stop", target: runtime });
		if (!stopping.ok) throw new Error(stopping.message ?? "chat.stop 失败");
		await client.waitEvent(
			event =>
				event.seq > running.seq &&
				event.type === "runtime" &&
				event.payload.status === "idle" &&
				event.payload.outcome === "aborted",
			stepTimeout,
			"等待停止后空闲",
		);
		const afterReplay = await ProtoClient.connect(
			`${socketUrl}?epoch=${encodeURIComponent(partialSnapshot.serverEpoch)}&cursor=${reply.seq - 1}`,
			token,
		);
		try {
			const replayed = await afterReplay.waitEvent(event => event.seq === reply.seq);
			if (replayed.type !== reply.type || afterReplay.events.some(event => event.type === "snapshot"))
				throw new Error("有效游标重连没有优先使用事件重放");
		} finally {
			afterReplay.close();
		}
		const stoppedEntries = [...mergedTranscriptEntries(client.events, visible.seq).values()];
		if (!stoppedEntries.some(entry => entry.id === visibleId && entry.text === stoppedText))
			throw new Error("停止事件没有保留已流出的正文");
		if (stoppedEntries.some(entry => entry.role === "user" && entry.text === queuedText))
			throw new Error("已撤回的消息进入了会话");
		pass("服务端接收并撤回排队消息");
		pass("停止主回答后保留已流出的正文");
		await verifyStreamReplay(client, runtime);
		await verifyIntelligentUiContract(client, runtime, model);

		client.close();
		client = await ProtoClient.connect(socketUrl, token);
		const replaySnapshot = await client.waitEvent(event => event.type === "snapshot");
		pass("重连获取新快照", `cursor=${(replaySnapshot.payload as GuiSnapshot).cursor}`);
		runtime = runtimeScopeOf(replaySnapshot.payload as GuiSnapshot);
		client.send({ type: "resume", cursor: reply.seq - 1 });
		await client.waitEvent(
			event => event.type === reply.type && event.seq === reply.seq && event.serverEpoch === reply.serverEpoch,
			stepTimeout,
			"按游标重放上一轮回复",
		);
		const history = await request(client, {
			type: "sessions.read",
			target: { kind: "workspace", projectId: runtime.projectId },
			session: { presetId: runtime.presetId, sessionId: runtime.sessionId },
		});
		const pageAfterReplay = (history.data as { page?: TranscriptPage } | undefined)?.page;
		if (
			!history.ok ||
			pageAfterReplay?.entries.filter(
				entry => entry.role === "user" && entry.text === "用一句话确认你收到了这条消息。",
			).length !== 1
		)
			throw new Error("重连重放后原消息缺失或重复写入");
		if (
			pageAfterReplay.entries.filter(entry => entry.role === "assistant" && entry.text === stoppedText).length !== 1
		)
			throw new Error("停止的正文没有恰好保存一次");
		if (!pageAfterReplay.entries.some(entry => entry.role === "notice" && entry.text === "回答已停止"))
			throw new Error("历史记录中缺少中文停止提示");
		pass("重连按游标重放并保留唯一已发消息");

		const sessions = await request(client, {
			type: "sessions.list",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const sessionList = (sessions.data as { sessions: { key: { sessionId: string } }[] }).sessions;
		if (!sessions.ok || !Array.isArray(sessionList)) throw new Error(sessions.message ?? "sessions.list 失败");
		pass("会话列表", `${sessionList.length} 个`);

		const other = sessionList.find(session => session.key.sessionId !== runtime.sessionId);
		if (!other) throw new Error("会话列表缺少切换前的会话");
		const switchCursor = client.events.at(-1)?.seq ?? 0;
		const activated = await request(client, {
			type: "sessions.activate",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			session: other.key,
		});
		if (!activated.ok) throw new Error(activated.message ?? "sessions.activate 失败");
		const switched = await client.waitEvent(
			event =>
				event.seq > switchCursor &&
				event.type === "runtime" &&
				event.payload.scope.sessionId === other.key.sessionId,
			stepTimeout,
			"等待会话切换",
		);
		runtime = (switched.payload as { scope: typeof runtime }).scope;
		pass("切换会话", other.key.sessionId);
		const switchedHistory = await request(client, {
			type: "sessions.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			session: { presetId: runtime.presetId, sessionId: runtime.sessionId },
		});
		const switchedPage = (switchedHistory.data as { page?: TranscriptPage } | undefined)?.page;
		if (
			!switchedHistory.ok ||
			switchedPage?.entries.filter(entry => entry.role === "user" && entry.text === initialSessionPrompt).length !==
				1 ||
			switchedPage.entries.filter(entry => entry.role === "assistant" && entry.text === initialSessionReply)
				.length !== 1
		)
			throw new Error(switchedHistory.message ?? "切回初始会话后正文缺失、重复或与切换前不同");
		pass("切回初始会话后正文相同", initialSessionPrompt);

		const longCursor = client.events.at(-1)?.seq ?? 0;
		const longSubmitted = await request(client, {
			type: "chat.submit",
			target: runtime,
			text: longSearchPrompt,
		});
		if (!longSubmitted.ok) throw new Error(longSubmitted.message ?? "超长消息未被接纳");
		const longReply = await client.waitEvent(
			event =>
				event.seq > longCursor &&
				event.type === "transcript.append" &&
				event.payload.entries.some(entry => entry.role === "assistant" && entry.text === "LOCAL_GUI_OK"),
			240_000,
			"等待超长消息回复",
		);
		await client.waitEvent(
			event => event.seq > longReply.seq && event.type === "runtime" && event.payload.status === "idle",
		);

		const projectRead = await request(client, {
			type: "project.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const project = (projectRead.data as { project?: { revision: number } }).project;
		if (!projectRead.ok || !project) throw new Error(projectRead.message ?? "project.read 失败");
		const createdTask = await request(client, {
			type: "project.apply",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: project.revision,
			command: { type: "create", title: "E2E 任务" },
		});
		const afterCreate = (createdTask.data as { project?: { revision: number; tasks: { id: string }[] } }).project;
		if (!createdTask.ok || !afterCreate?.tasks[0])
			throw new Error(createdTask.message ?? "project.apply create 失败");
		const accepted = await request(client, {
			type: "project.apply",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: afterCreate.revision,
			command: {
				type: "accept",
				taskId: afterCreate.tasks[0].id,
				evidence: { kind: "user", summary: "E2E 人工验收" },
			},
		});
		const doneProject = (accepted.data as { project?: { tasks: { stage: string; evidence: unknown[] }[] } }).project;
		if (!accepted.ok || doneProject?.tasks[0]?.stage !== "done")
			throw new Error(accepted.message ?? "project accept 未完成任务");
		pass("项目任务创建与人工验收", "revision +2");

		const uiState = await request(client, {
			type: "ui.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const uiRevision = (uiState.data as { ui?: { revision: number } }).ui?.revision ?? 0;
		const draftKey = { presetId: runtime.presetId, sessionId: runtime.sessionId, channelId: "main" };
		const savedDraft = await request(client, {
			type: "ui.save",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: uiRevision,
			update: { drafts: [{ key: draftKey, text: "E2E 草稿" }] },
		});
		const savedRevision = (savedDraft.data as { ui?: { revision: number } }).ui?.revision ?? -1;
		if (!savedDraft.ok) throw new Error(savedDraft.message ?? "ui.save 失败");
		const readBack = await request(client, {
			type: "ui.read",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		const drafts =
			(readBack.data as { ui?: { drafts: { key: { channelId: string }; text: string }[] } }).ui?.drafts ?? [];
		if (drafts.find(entry => entry.key.channelId === "main")?.text !== "E2E 草稿") throw new Error("草稿没有读回");
		await request(client, {
			type: "ui.save",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
			expectedRevision: savedRevision,
			update: { drafts: [{ key: draftKey, text: null }] },
		});
		pass("草稿保存与删除", `revision=${savedRevision}`);

		const traces = await request(client, {
			type: "traces.list",
			target: { kind: "workspace", projectId: snapshot.workspace.projectId },
		});
		if (!traces.ok || (traces.data as { traces?: unknown[] } | undefined)?.traces?.length !== 0)
			throw new Error(traces.message ?? "默认关闭时不应有请求轨迹");
		pass("默认关闭时轨迹列表为空");

		const sidechat = await request(client, {
			type: "sidechat.submit",
			target: runtime,
			channelId: "e2e",
			prompt: "用一句话回答：你好",
		});
		const sideReply = (sidechat.data as { sidechat?: { replyText: string } } | undefined)?.sidechat?.replyText;
		if (!sidechat.ok || sideReply !== "LOCAL_GUI_OK") throw new Error(sidechat.message ?? "侧聊回复不符合预期");
		pass("侧聊回合", sideReply);

		await verifyToolApprovals(client, runtime, instance.workspace, model);
		await verifyBackgroundJobs(client, runtime, snapshot.runtime.permissions ?? "manual");

		const second = await ProtoClient.connect(socketUrl, token);
		try {
			const workspaceTarget = { kind: "workspace" as const, projectId: snapshot.workspace.projectId };
			const secondHello = await second.waitFrame("hello");
			if (secondHello.control !== false) throw new Error("第二个连接不应直接获得控制权");
			const secondList = await request(
				second,
				{ type: "sessions.list", target: workspaceTarget },
				15_000,
				"e2e-second",
			);
			const secondSessions = (
				secondList.data as { sessions?: { key: { presetId: string; sessionId: string } }[] } | undefined
			)?.sessions;
			if (!secondList.ok || !Array.isArray(secondSessions))
				throw new Error(secondList.message ?? "只读页无法列出会话");
			if (!secondSessions.some(entry => entry.key.sessionId === runtime.sessionId))
				throw new Error("只读页会话列表缺少当前会话");
			await expectReadOnlyError(
				second,
				{
					type: "sessions.activate",
					target: workspaceTarget,
					session: secondSessions[0]!.key,
				},
				"e2e-second",
				"只读页应拒绝切换会话",
			);
			await expectReadOnlyError(
				second,
				{ type: "chat.submit", target: runtime, text: "只读页不应发送消息" },
				"e2e-second",
				"只读页应拒绝发送消息",
			);
			const firstList = await request(
				client,
				{ type: "sessions.list", target: workspaceTarget },
				15_000,
				"e2e-controller",
			);
			if (!firstList.ok) throw new Error(firstList.message ?? "控制页无法列出会话");
			const firstProbe = await probeControllerWrite(client, workspaceTarget, "e2e-controller");
			if (!firstProbe.ok) throw new Error(firstProbe.message ?? "接管前控制页应能写入界面状态");
			const takeoverMark = second.frames.length;
			second.send({ type: "takeControl" });
			await second.waitTrue(
				() => second.frames.slice(takeoverMark).some(frame => frame.type === "hello" && frame.control === true),
				15_000,
				"等待接管确认",
			);
			const secondAfterList = await request(
				second,
				{ type: "sessions.list", target: workspaceTarget },
				15_000,
				"e2e-second",
			);
			if (!secondAfterList.ok) throw new Error(secondAfterList.message ?? "接管后第二页无法列出会话");
			const secondProbe = await probeControllerWrite(second, workspaceTarget, "e2e-second");
			if (!secondProbe.ok) throw new Error(secondProbe.message ?? "接管后第二页应能写入界面状态");
			const firstAfterList = await request(
				client,
				{ type: "sessions.list", target: workspaceTarget },
				15_000,
				"e2e-controller",
			);
			if (!firstAfterList.ok) throw new Error(firstAfterList.message ?? "失去控制后仍应可列出会话");
			await expectReadOnlyError(
				client,
				{
					type: "sessions.activate",
					target: workspaceTarget,
					session: secondSessions[0]!.key,
				},
				"e2e-controller",
				"接管后原控制页应拒绝切换会话",
			);
			await expectReadOnlyError(
				client,
				{ type: "chat.submit", target: runtime, text: "旧控制页不应发送消息" },
				"e2e-controller",
				"接管后原控制页应拒绝发送消息",
			);
			pass("控制租约", "两页接管前只读可读不可写、控制页可写；接管后权限互换并实际验证");
		} finally {
			second.close();
		}

		let browserEvidence: BrowserEvidence | undefined;
		if (browserPath) {
			// The browser must be the only control window; release the protocol socket first.
			client.close();
			client = undefined;
			await Bun.sleep(300);
			const outDir = reportPath ? path.dirname(reportPath) : os.tmpdir();
			try {
				browserEvidence = await browserLeg(instance.url, outDir, instance.workspace);
			} catch (error) {
				fail("浏览器: 走查", error instanceof Error ? error.message : String(error));
			}
		}
		const report = {
			ok: results.every(result => result.ok) && (!browserPath || Boolean(browserEvidence)),
			startedAt: new Date(startedAt).toISOString(),
			durationMs: Date.now() - startedAt,
			platform: process.platform,
			results,
			browser: browserEvidence ?? (browserPath ? "failed" : "not-configured"),
		};
		console.log(JSON.stringify(report, null, 2));
		if (reportPath) await Bun.write(reportPath, `${JSON.stringify(report, null, 2)}\n`);
		if (!report.ok) process.exitCode = 1;
	} catch (error) {
		fail("E2E", error instanceof Error ? error.message : String(error));
		console.log(JSON.stringify({ ok: false, results }, null, 2));
		if (reportPath) await Bun.write(reportPath, `${JSON.stringify({ ok: false, results }, null, 2)}\n`);
		process.exitCode = 1;
	} finally {
		client?.close();
		await instance?.stop();
	}
}

const model = await fixture();
try {
	model.respond(request => {
		const text = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content);
		if (text?.includes("INITIAL_SESSION_BODY")) return { text: initialSessionReply };
		if (text?.includes(intelligentUiToolPrompt)) {
			return request.messages.at(-1)?.role === "tool"
				? { text: "TOOL_INSERTION_DONE" }
				: { call: { name: "read", arguments: { path: "code-mode-fixture.txt" } } };
		}
		if (text?.includes(intelligentUiApprovalPrompt)) {
			return request.messages.at(-1)?.role === "tool"
				? { text: "UI_APPROVAL_DONE" }
				: { call: { name: "write", arguments: { path: intelligentUiApprovalFile, content: "approved" } } };
		}
		if (text?.includes(intelligentUiFailurePrompt)) {
			return request.messages.at(-1)?.role === "tool"
				? { text: intelligentUiClaimAnswer }
				: { call: { name: "read", arguments: { path: "missing-ui-fixture.txt" } } };
		}
		if (text?.includes(intelligentUiTabsPrompt)) return { text: intelligentUiTabsAnswer };
		if (text?.includes(intelligentUiGridPrompt)) return { text: intelligentUiGridAnswer };
		if (text?.includes(intelligentUiNarrowChartPrompt)) return { text: intelligentUiNarrowChartAnswer };
		if (text?.includes(intelligentUiPrompt)) return { timedStream: intelligentUiStreamParts };
		if (text?.includes(stopPrompt))
			return {
				pendingStream: [
					{ reasoning_content: "先整理一段思考，再开始输出正文。" },
					{ content: "已经显示的正文。" },
					{ content: "第二段也应保留。" },
				],
			};
		if (text?.includes(replayPrompt))
			return {
				timedStream: [
					...replayReasoningParts.map(({ delayMs, text }) => ({
						delayMs,
						delta: { reasoning_content: text },
					})),
					...replayTextParts.map(({ delayMs, text }) => ({
						delayMs,
						delta: { content: text },
					})),
				],
				finishDelayMs: deepseekStreamShape.finishDelayMs,
			};
		if (
			text?.includes(codePrompt) &&
			request.tools?.some(tool => tool.function.name === "code_run") &&
			request.messages.at(-1)?.role !== "tool"
		)
			return {
				call: {
					name: "code_run",
					arguments: {
						script: `const p = await tool.find({pattern: "code-mode-fixture.txt"}); return tool.read({path: p.matches[0].path});`,
					},
				},
			};
		if (text?.includes("GUI fixture: side chat only")) return { text: "LOCAL_GUI_SIDE_REPLY" };
		if (text?.includes("GUI fixture: continue chat while waiting")) return { text: "CHAT_DURING_WORK" };
		if (text?.includes(taskApproval.overwrite)) {
			const content = Array.from({ length: 50 }, (_, index) => `修改 ${index + 1}`).join("\n");
			return request.messages.at(-1)?.role === "tool"
				? { text: "TOOL_RETURNED" }
				: { call: { name: "write", arguments: { path: taskApproval.file, content } } };
		}
		if (text?.includes(taskApproval.prompt))
			return request.messages.at(-1)?.role === "tool"
				? { text: "TASK_CLOSEOUT_OK" }
				: { call: { name: "write", arguments: { path: taskApproval.file, content: taskApproval.content } } };
		if (text?.includes("GUI fixture: dispatch from chat"))
			return { call: { name: "dispatch_to_main", arguments: { task: "Write dual-window-fixture.txt" } } };
		if (text?.includes("Write dual-window-fixture.txt"))
			return request.messages.at(-1)?.role === "tool"
				? { text: "聊天回执：文件已写入。\n工作记录只留在工作区。" }
				: { call: { name: "write", arguments: { path: "dual-window-fixture.txt", content: "approved" } } };
		if (text?.includes("这是一条已完成的后台任务回执")) return { text: "CHAT_WORK_DELIVERED" };
		const job = jobCases.find(item => text?.includes(item.prompt));
		if (job && request.tools?.some(tool => tool.function.name === "bash") && request.messages.at(-1)?.role !== "tool")
			return { call: { name: "bash", arguments: { command: jobCommand(job), background: true } } };
		const example = approvalCases.find(item => text?.includes(item.prompt));
		if (
			!example ||
			!request.tools?.some(tool => tool.function.name === "write") ||
			request.messages.at(-1)?.role === "tool"
		)
			return { text: "LOCAL_GUI_OK" };
		return { call: { name: "write", arguments: { path: example.file, content: approvedFileContent } } };
	});
	await runWorkbench(model.config, model);
} finally {
	await model.close();
}
