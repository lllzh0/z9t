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
 *   bun packages/workflow-agent/scripts/gui-e2e.ts [--report <path>] [--keep] [--session-controls|--dialogs|--tasks|--tasks-off]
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
import { chooseTaskLayout } from "../../workflow-web/src/layout";
import { startLocalProjectTerminal } from "./tasks-pty";
import { ProjectExecution } from "../src/project/execution";
import { ProjectStore } from "../src/project/store";
import { fixture, type WireRequest } from "../test/helpers";
import { renderMarkdown } from "../../workflow-web/src/markdown";
import deepseekStreamShape from "../test/fixtures/deepseek-stream-shape.json";

const repo = path.resolve(import.meta.dir, "../../..");
const launcher = path.join(repo, "packages/workflow-agent/src/launcher.ts");
const stepTimeout = Number(process.env.MY_AGENT_E2E_TIMEOUT ?? 240_000);
const keep = process.argv.includes("--keep");
const sessionControlsOnly = process.argv.includes("--session-controls");
const dialogsOnly = process.argv.includes("--dialogs");
const journeyOnly = process.argv.includes("--agent-journey");
const tasksOnly = process.argv.includes("--tasks");
const verifyDeliveryOnly = tasksOnly && process.argv.includes("--delivery-only");
const verifyTerminalCross=verifyDeliveryOnly && process.argv.includes("--terminal-cross");
const probeReviewTools=verifyDeliveryOnly && process.argv.includes("--review-tool-probe");
const blockedReviewPath="fixture-review-must-stay-absent.txt";
const verifyStopArchive=verifyDeliveryOnly && process.argv.includes("--stop-archive");
const tasksOff = process.argv.includes("--tasks-off");
if ([sessionControlsOnly, dialogsOnly, tasksOnly, tasksOff].filter(Boolean).length > 1)
	throw new Error("一次只能运行一种浏览器专项模式");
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

interface TaskBoundary {
	name: string;
	detail: string;
}

interface TaskEvidence {
	widths: Record<string, { session: boolean; tasks: boolean; sessionControls: boolean; taskControls: boolean; edit?: boolean; editControls?: boolean }>;
	themes: string[];
	zoom200: string[];
	screenshots: string[];
	b02: { status: "passed" | "boundary" | "failed"; detail: string };
	b03: TaskEvidence["b04"];
	b04: { status: "passed" | "boundary" | "failed"; detail: string };
	b05: TaskEvidence["b04"];
	boundaries: TaskBoundary[];
	coverage: Record<string, string>;
}

interface BrowserEvidence {
	steps: StepResult[];
	screenshot?: string;
	widths: Record<string, boolean>;
	darkMode: boolean;
	tasks?: TaskEvidence;
	v02?: {
		checks: number;
		failures: number;
		screenshots: string[];
		measurements: Record<string, unknown>[];
	};
}

interface BrowserLegOptions {
	fixtureHome?: string;
	afterRestart?: boolean;
	modelRequestCount?: () => number;
	journeyModel?: Pick<LocalModel, "failModel" | "recoverModel">;
	toolNamesAt?:(index:number)=>string[];
	evidenceDir?: string;
}

/** Drives the built workbench in a throwaway headless browser profile via CDP. */
async function browserLeg(
	url: string,
	outDir: string,
	workspace: string,
	options: BrowserLegOptions = {},
): Promise<BrowserEvidence> {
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
	let devToolsPort = 0;
	try {
		const deadline = Date.now() + 20_000;
		let targets: { type: string; webSocketDebuggerUrl: string }[] = [];
		while (Date.now() < deadline) {
			const devToolsPortText = await Bun.file(path.join(profile, "DevToolsActivePort"))
				.text()
				.catch(() => "");
			const port = Number(devToolsPortText.split("\n", 1)[0]);
			if (port > 0) {
				devToolsPort = port;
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
						if (parsed.command.type === "chat.submit" && parsed.command.taskStart) {
							const copy=structuredClone(parsed);
							window.e2eStopOtherSession=()=>{
					const frame=structuredClone(copy);
					const commandId="other-stop-"+crypto.randomUUID();
					const {text,taskStart,images,delivery,...sameOrigin}=frame.command;
					frame.command={...sameOrigin,type:"chat.stop",commandId,target:{...copy.command.target,sessionId:"foreign-session"}};
					this.send(JSON.stringify(frame));
					return commandId;
				};
				window.e2eReplayTask=()=>{
								copy.command.commandId="test-"+crypto.randomUUID();
								this.send(JSON.stringify(copy));
								return copy.command.commandId;
							};
						}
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
		if (tasksOff) {
			await verifyTasksDisabled(cdp, options.afterRestart === true);
			return evidence;
		}
		if(journeyOnly){
			if(!options.modelRequestCount || !options.journeyModel)throw new Error("缺少本机隔离模型计数器");
			await walkAgentJourney(cdp,outDir,workspace,options.modelRequestCount,options.journeyModel);
			return evidence;
		}
		if (tasksOnly) {
			const tasks: TaskEvidence = {
				widths: {},
				themes: [],
				zoom200: [],
				screenshots: [],
				b02: { status: "boundary", detail: "尚未执行" },
				b03: { status: "boundary", detail: "尚未执行" },
				b04: { status: "boundary", detail: "尚未执行" },
				b05: { status: "boundary", detail: "尚未执行" },
				boundaries: [],
				coverage: {},
			};
			evidence.tasks = tasks;
			try {
				if (!options.modelRequestCount) throw new Error("--tasks 模式缺少本地模拟模型计数");
				await verifyWorkbenchTasks(cdp, tasks, {
					url,
					workspace,
					devToolsPort,
					modelRequestCount: options.modelRequestCount,
					toolNamesAt:options.toolNamesAt,
					fixtureHome: options.fixtureHome,
					evidenceDir: options.evidenceDir,
				});
			} catch (error) {
				fail("浏览器: 任务走查", error instanceof Error ? error.message : String(error));
			}
			return evidence;
		}
		if (dialogsOnly) {
			await verifyWorkbenchDialogs(cdp, evidence);
			return evidence;
		}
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

async function verifyWorkbenchDialogs(cdp: CdpSession, evidence: BrowserEvidence): Promise<void> {
	const click = async (selector: string) => {
		const element = `document.querySelector(${JSON.stringify(selector)})`;
		await cdp.waitFor(`${element} && !${element}.disabled`, 10_000, selector);
		const { x, y } = await centerOf(cdp, element, selector);
		await cdp.mouseClick(x, y);
	};
	const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("local preview") });
	try {
		const backgrounds = new Set<string>();
		for (const [width, theme] of [
			[1440, "light"],
			[1440, "dark"],
			[360, "light"],
			[360, "dark"],
		] as const) {
			await cdp.call("Emulation.setDeviceMetricsOverride", {
				width,
				height: 800,
				deviceScaleFactor: 1,
				mobile: false,
			});
			await cdp.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
			await cdp.waitFor(
				`matchMedia("(prefers-color-scheme: ${theme})").matches && innerWidth === ${width}`,
				5000,
				theme,
			);
			// Some panels require a running process or a second session. Exercise their
			// real deployed CSS without starting a command or creating another draft.
			const panelColor = await cdp.evaluate<string>(`(() => {
				const probe = document.createElement("div");
				probe.hidden = true;
				document.body.append(probe);
				try {
					const expected = new Option().style;
					expected.color = getComputedStyle(document.documentElement).getPropertyValue("--panel");
					for (const selector of [".plan-review", "#terminal-output", ".preview-draft-card"]) {
						probe.className = selector.startsWith(".") ? selector.slice(1) : "";
						probe.id = selector.startsWith("#") ? selector.slice(1) : "";
						if (getComputedStyle(probe).backgroundColor !== expected.color) throw new Error(selector + " 面板配色异常");
					}
					return expected.color;
				} finally { probe.remove(); }
			})()`);
			if (!panelColor) throw new Error("未读取到面板背景");
			backgrounds.add(panelColor);
			pass(`浏览器: ${theme} ${width}px 计划、终端日志与预览草稿`, panelColor);
			for (const [panel, opener, modal, close] of [
				["jobs", "#preview-url", "#local-preview", "#local-preview button"],
				["runtime", "#settings-connections", ".connection-dialog", ".connection-dialog [data-close]"],
			] as const) {
				if (panel === "jobs" && !(await cdp.evaluate('document.querySelector("#open-panel-jobs").offsetWidth')))
					await click("#toggle-more-navigation");
				await click("#open-panel-" + panel);
				await cdp.waitFor(`document.querySelector("${opener}:enabled")`, 10_000, opener);
				if (panel === "jobs")
					await cdp.evaluate(`(() => {
						const input = document.querySelector("#local-address");
						input.value = "${page.url.href}";
						input.dispatchEvent(new Event("input", { bubbles: true }));
					})()`);
				for (const byKey of [true, false]) {
					await click(opener);
					await cdp.waitFor(`document.querySelector("${modal}:modal")`, 5000, modal);
					// The background workbench can redraw when the viewport or runtime changes.
					await cdp.evaluate(`window.dialogOpener = document.querySelector("${opener}");
						window.dispatchEvent(new Event("resize"))`);
					await cdp.waitFor("!window.dialogOpener.isConnected", 5_000, "弹窗打开期间重绘底层面板");
					const details = await cdp.evaluate<string[]>(`(() => {
						const dialog = document.querySelector("${modal}");
						const rect = dialog.getBoundingClientRect();
						const style = getComputedStyle(dialog);
						const issues = [];
						const expected = new Option().style;
						expected.color = style.getPropertyValue("--md-sys-color-surface-container-high");
						if (!expected.color || style.backgroundColor !== expected.color) issues.push("弹窗背景异常 " + style.backgroundColor);
						if (rect.left < 0 || rect.right > innerWidth || dialog.scrollWidth > dialog.clientWidth + 1)
							issues.push("弹窗横向溢出");
						return issues;
					})()`);
					if (!details) throw new Error("未读取到弹窗样式");
					if (byKey) await pressKey(cdp, "Escape", "Escape", 27);
					else await click(close);
					const name = `浏览器: ${theme} ${width}px ${panel} ${byKey ? "Esc" : "关闭按钮"}`;
					await cdp.waitFor(
						`!document.querySelector("${modal}") && document.activeElement === document.querySelector("${opener}")`,
						5000,
						name + " 关闭后焦点回到触发按钮",
					);
					if (details.length) fail(name, details.join("，"));
					else pass(name);
				}
				await click("#close-panel");
			}
			evidence.widths[String(width)] = true;
		}
		evidence.darkMode = backgrounds.size === 2;
		if (!evidence.darkMode) throw new Error("明暗模式下的面板颜色未切换");
	} finally {
		await page.stop(true);
	}
}

interface TaskFindSpec {
	selectors?: readonly string[];
	text?: readonly string[];
	excludeText?: readonly string[];
	within?: readonly string[];
	exact?: boolean;
	tags?: string;
}

interface TaskBrowserContext {
	fixtureHome?: string;
	url: string;
	workspace: string;
	devToolsPort: number;
	modelRequestCount: () => number;
	toolNamesAt?:(index:number)=>string[];
	evidenceDir?: string;
}

interface TaskTargetInfo {
	id: string;
	label: string;
}

const taskDraftText = "任务导航保留的草稿 · 仅本地，不发送";
const taskTitle =
	"核对跨平台长中文任务标题与路径：C:\\工作区\\项目验收\\跨平台导航与草稿保留\\验收记录.txt";
const taskDescription =
	"虚构任务：检查长中文与路径 /workspace/项目验收/跨平台导航与草稿保留/验收记录.txt 在任务详情和窄屏中可读，不调用真实模型。";
const taskNextStep = "查看详情后返回主会话，保留原草稿并核对 Esc 焦点。";
const verifyEvidenceOnly=verifyDeliveryOnly&&process.argv.includes("--evidence-scope");
const verifyRework=verifyDeliveryOnly&&process.argv.includes("--review-scope");
const taskAcceptance = verifyRework?Array.from({length:13},(_,index)=>"验收项 "+(index+1)).join("\n"):"任务详情展示完整标题和路径\n返回主会话后草稿仍在且未发起模型请求";
const taskPathSnippet = "跨平台导航与草稿保留";
const taskWidths = [320, 390, 768, 769, 960, 1023, 1024, 1200, 1440] as const;
const taskThemes = ["light", "dark"] as const;
const taskZoomFactors = [1, 2] as const;

const taskDomHelpersSource = `(() => {
	const norm = value => String(value ?? "").replace(/\\s+/g, " ").trim();
	const visible = el => {
		if (!(el instanceof Element)) return false;
		if (el.hasAttribute("disabled")) return false;
		if (el.getClientRects().length === 0) return false;
		const style = getComputedStyle(el);
		return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
	};
	const names = el => [
		el.getAttribute("aria-label"),
		el.getAttribute("title"),
		el.textContent,
	].map(norm).filter(Boolean);
	const labels = el => names(el).join(" | ");
	const matches = (el, texts, exact) =>
		names(el).some(name => texts.some(text => exact ? name === text : name.includes(text)));
	const excluded = (el, texts) =>
		Array.isArray(texts) && texts.length > 0 && names(el).some(name => texts.some(text => name.includes(text)));
	const clickableTags = "button,a[href],[role=button],[role=tab],[role=link],summary,md-filled-button,md-outlined-button,md-text-button,md-icon-button";
	const query = (root, selector) => {
		try { return [...root.querySelectorAll(selector)]; } catch { return []; }
	};
	const find = spec => {
		if (!spec) return null;
		for (const selector of spec.selectors ?? []) {
			for (const el of query(document, selector)) if (visible(el)) return el;
		}
		if (spec.text && spec.text.length) {
			for (const selector of spec.within ?? ["body"]) {
				for (const root of query(document, selector)) {
					const els = spec.tags ? query(root, spec.tags) : query(root, clickableTags);
					for (const el of els) {
						if (!visible(el)) continue;
						if (excluded(el, spec.excludeText)) continue;
						if (!matches(el, spec.text, spec.exact === true)) continue;
						return el;
					}
				}
			}
		}
		return null;
	};
	const setValue = (spec, value) => {
		const el = find({ ...spec, tags: spec.tags ?? "input,textarea" });
		if (!el) return false;
		el.focus();
		if (el instanceof HTMLTextAreaElement) {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
			if (setter) setter.call(el, value); else el.value = value;
		} else if (el instanceof HTMLInputElement) {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			if (setter) setter.call(el, value); else el.value = value;
		} else if (el instanceof HTMLElement && el.isContentEditable) {
			el.textContent = value;
		} else {
			return false;
		}
		el.dispatchEvent(new Event("input", { bubbles: true }));
		el.dispatchEvent(new Event("change", { bubbles: true }));
		return true;
	};
	window.__z9tTasks = { norm, visible, names, matches, find, setValue, text: labels };
})()`;

const TASK_ENTRY_SPECS: readonly TaskFindSpec[] = [
	{
		selectors: [
			"[data-view='tasks']",
			"[data-page='tasks']",
			"[data-panel='tasks']",
			"[data-nav='tasks']",
			"[data-tasks-entry]",
			"[data-task-entry]",
			"#open-tasks",
			"#open-panel-tasks",
			"#tasks-entry",
			"#tasks-nav",
		],
	},
	{ text: ["任务"], within: ["nav", "[role='navigation']", "header", "[role='banner']"], exact: false },
	{ selectors: ["#open-panel-project", "#project-capsule"] },
	{ text: ["项目"], within: ["nav", "[role='navigation']", "header", "[role='banner']"], exact: false },
];

const TASK_CREATE_SPEC: TaskFindSpec = {
	selectors: ["#create-task", "[data-create-task]", "[data-action='create-task']"],
	text: ["新任务", "新建任务", "创建任务", "添加任务"],
	within: [
		"main",
		"[data-view='tasks']",
		"[data-page='tasks']",
		".tasks-page",
		".task-page",
		".project-panel",
		"[role='dialog']",
		"dialog[open]",
		"body",
	],
	exact: false,
};

const TASK_FORM_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form",
		"form[data-task-form]",
		"form[aria-label*='任务']",
		"[role='dialog'] form",
		"dialog[open] form",
	],
};

const TASK_TITLE_FIELD_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form-title",
		"#task-form [name='title']",
		"form[data-task-form] [name='title']",
		"form[aria-label*='任务'] [name='title']",
		"input[name='title']",
		"input[aria-label*='标题']",
		"input[placeholder*='标题']",
	],
	tags: "input,textarea",
};

const TASK_DESCRIPTION_FIELD_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form-description",
		"#task-form [name='description']",
		"form[data-task-form] [name='description']",
		"form[aria-label*='任务'] [name='description']",
		"textarea[name='description']",
		"textarea[aria-label*='描述']",
	],
	tags: "input,textarea",
};

const TASK_NEXT_STEP_FIELD_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form-next-step",
		"#task-form [name='nextStep']",
		"form[data-task-form] [name='nextStep']",
		"form[aria-label*='任务'] [name='nextStep']",
		"textarea[name='nextStep']",
		"textarea[aria-label*='下一步']",
	],
	tags: "input,textarea",
};

const TASK_ACCEPTANCE_FIELD_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form-acceptance",
		"#task-form [name='acceptance']",
		"form[data-task-form] [name='acceptance']",
		"form[aria-label*='任务'] [name='acceptance']",
		"textarea[name='acceptance']",
		"textarea[aria-label*='验收']",
	],
	tags: "input,textarea",
};

const TASK_SUBMIT_SPEC: TaskFindSpec = {
	selectors: [
		"#task-form button[type='submit']",
		"form[data-task-form] button[type='submit']",
		"form[aria-label*='任务'] button[type='submit']",
		"[role='dialog'] form button[type='submit']",
		"dialog[open] form button[type='submit']",
	],
	text: ["保存任务", "保存", "创建任务", "创建", "确定"],
	within: [
		"#task-form",
		"form[data-task-form]",
		"form[aria-label*='任务']",
		"[role='dialog']",
		"dialog[open]",
	],
	exact: false,
};

const TASK_RETURN_SPECS: readonly TaskFindSpec[] = [
	{
		text: ["返回会话", "返回主会话", "回到会话"],
		within: [
			"[data-task-detail]",
			".task-detail",
			".tasks-page",
			".task-page",
			".project-panel",
			"[role='dialog']",
			"dialog[open]",
			"main",
			"body",
		],
		exact: false,
	},
	{
		selectors: ["[data-action='back-to-session']", "[data-return-session]", "#back-to-session"],
	},
	{ selectors: ["#close-panel"] },
	{
		text: ["会话"],
		within: ["nav", "[role='navigation']", "header", "[role='banner']"],
		exact: true,
	},
];

const TASK_BACK_REACHABLE_SPEC: TaskFindSpec = {
	selectors: ["#close-panel", "#all-tasks", "[data-action='back-to-session']", "[data-return-session]", "#back-to-session"],
	text: ["返回会话", "返回主会话", "返回任务", "返回列表", "返回", "关闭"],
	within: [
		"[data-task-detail]",
		".task-detail",
		".tasks-page",
		".task-page",
		".project-panel",
		"[role='dialog']",
		"dialog[open]",
		"main",
		"body",
	],
	exact: false,
};

const TAKE_CONTROL_SPEC: TaskFindSpec = {
	selectors: ["#take-control", "[data-take-control]"],
	text: ["接管控制"],
	within: ["body"],
	exact: false,
};

const APPROVAL_ONCE_SPEC: TaskFindSpec = {
	selectors: [
		"#interactions [data-decision='once']:not(:disabled)",
		".interaction [data-decision='once']:not(:disabled)",
		"[data-decision='once']:not(:disabled)",
	],
};

const APPROVAL_DENY_SPEC: TaskFindSpec = {
	selectors: [
		"#interactions [data-decision='deny']:not(:disabled)",
		".interaction [data-decision='deny']:not(:disabled)",
		"[data-decision='deny']:not(:disabled)",
	],
};

const STOP_BUTTON_SPEC: TaskFindSpec = {
	selectors: ["#stop:not(:disabled)"],
};

const COMPOSER_SUBMIT_SPEC: TaskFindSpec = {
	selectors: ["#composer button[type='submit']:not(:disabled)", ".composer-send button.primary:not(:disabled)"],
};

function tasksFind(spec: TaskFindSpec): string {
	return `window.__z9tTasks.find(${JSON.stringify(spec)})`;
}

function tasksSurfaceExpression(): string {
	return `(() => {
		const h = window.__z9tTasks;
		const marked = [
			"[data-view='tasks']", "[data-page='tasks']", "[data-panel-view='tasks']",
			".tasks-page", ".task-page", "[data-task-page]", "[data-task-detail]", ".task-detail",
		];
		if (marked.some(selector => [...document.querySelectorAll(selector)].some(h.visible))) return true;
		const create = h.find(${JSON.stringify(TASK_CREATE_SPEC)});
		if (create) return true;
		const panel = [...document.querySelectorAll(".project-panel,[role='dialog'][open],dialog[open]")].find(h.visible);
		return !!panel && panel.querySelector("#create-task,[data-create-task],[data-project-task],#task-form,.task-form") !== null;
	})()`;
}

function mainSessionExpression(): string {
	return `(() => {
		const h = window.__z9tTasks;
		const draft = document.querySelector("#draft");
		if (!draft || !h.visible(draft)) return false;
		if ([...document.querySelectorAll(".project-panel,.preview-overlay,dialog[open]")].some(h.visible)) return false;
		return true;
	})()`;
}

function taskDetailExpression(title: string): string {
	return `(() => {
		const h = window.__z9tTasks;
		const title = ${JSON.stringify(title)};
		const marked = [
			"[data-task-detail]", ".task-detail", ".task-detail-panel",
			".project-panel[data-panel-detail='true']", ".project-panel[data-task-page='detail']",
			".task-page", ".tasks-page",
		];
		for (const selector of marked) {
			for (const el of document.querySelectorAll(selector)) {
				if (!h.visible(el)) continue;
				if (!(el.textContent ?? "").includes(title)) continue;
				if (selector === ".task-page" || selector === ".tasks-page") {
					const back = [...el.querySelectorAll("button,a,[role='button']")].some(button =>
						h.visible(button) && /返回|关闭/.test(h.norm(button.textContent + " " + (button.getAttribute("aria-label") ?? ""))));
					if (!back) continue;
				}
				return true;
			}
		}
		return false;
	})()`;
}

async function installTaskHelpers(cdp: CdpSession): Promise<void> {
	await cdp.evaluate(taskDomHelpersSource);
}

async function taskElementInfo(cdp: CdpSession, spec: TaskFindSpec): Promise<TaskTargetInfo | undefined> {
	return cdp.evaluate<TaskTargetInfo | undefined>(`(() => {
		const el = ${tasksFind(spec)};
		if (!el) return undefined;
		const h = window.__z9tTasks;
		return {
			id: el.id ?? "",
			label: h.norm(el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent),
		};
	})()`);
}

async function waitTaskElement(
	cdp: CdpSession,
	spec: TaskFindSpec,
	timeout: number,
	label: string,
): Promise<void> {
	await cdp.waitFor(`Boolean(${tasksFind(spec)})`, timeout, `等待${label}`);
}

async function clickTaskElement(
	cdp: CdpSession,
	spec: TaskFindSpec,
	label: string,
	timeout = 15_000,
): Promise<void> {
	const expression = tasksFind(spec);
	await cdp.waitFor(`Boolean(${expression})`, timeout, `等待${label}`);
	const point = await centerOf(cdp, expression, label);
	await cdp.mouseClick(point.x, point.y);
}

async function setTaskField(
	cdp: CdpSession,
	spec: TaskFindSpec,
	value: string,
): Promise<boolean> {
	return (await cdp.evaluate<boolean>(`window.__z9tTasks.setValue(${JSON.stringify(spec)}, ${JSON.stringify(value)})`)) ?? false;
}

async function taskChatSubmitCount(cdp: CdpSession): Promise<number> {
	return (
		(await cdp.evaluate<number>(
			`window.e2eSent.filter(item => item.command?.type === "chat.submit").length`,
		)) ?? 0
	);
}

async function openTaskSurface(cdp: CdpSession): Promise<TaskTargetInfo> {
	if (await cdp.evaluate(tasksSurfaceExpression())) return { id: "", label: "" };
	for (const spec of TASK_ENTRY_SPECS) {
		const expression = tasksFind(spec);
		if (!(await cdp.evaluate<boolean>(`Boolean(${expression})`))) continue;
		const info = (await taskElementInfo(cdp, spec)) ?? { id: "", label: "" };
		await clickTaskElement(cdp, spec, "任务入口");
		await cdp.waitFor(tasksSurfaceExpression(), 15_000, "打开任务页");
		return info;
	}
	throw new Error("找不到任务入口（期望任务/项目导航按钮）");
}

async function revealTaskInList(cdp: CdpSession, title: string): Promise<void> {
	const rowVisible = `[...document.querySelectorAll("[data-project-task], [data-task-row], [data-task-id]:not(.project-panel)")]
		.some(el => window.__z9tTasks.visible(el) && el.textContent.includes(${JSON.stringify(title)}))`;
	if (await cdp.evaluate<boolean>(rowVisible)) return;
	const queuedGroup: TaskFindSpec = { selectors: ["[data-toggle-task-group='queued'][aria-expanded='false']"] };
	if (await cdp.evaluate<boolean>(`Boolean(${tasksFind(queuedGroup)})`)) {
		await clickTaskElement(cdp, queuedGroup, "展开待开始任务组");
	}
	await cdp.waitFor(rowVisible, 15_000, "任务出现在任务列表中");
}

async function createTaskViaUi(cdp: CdpSession, title = taskTitle): Promise<{ taskId: string; title: string; filled: string[] }> {
	await clickTaskElement(cdp, TASK_CREATE_SPEC, "新建任务");
	await waitTaskElement(cdp, TASK_TITLE_FIELD_SPEC, 15_000, "任务表单");
	const filled: string[] = [];
	if (!(await setTaskField(cdp, TASK_TITLE_FIELD_SPEC, title))) throw new Error("任务表单缺少标题输入框");
	filled.push("标题");
	if (await setTaskField(cdp, TASK_DESCRIPTION_FIELD_SPEC, taskDescription)) filled.push("描述");
	if (await setTaskField(cdp, TASK_NEXT_STEP_FIELD_SPEC, taskNextStep)) filled.push("下一步");
	if (await setTaskField(cdp, TASK_ACCEPTANCE_FIELD_SPEC, taskAcceptance)) filled.push("验收条件");
	await clickTaskElement(cdp, TASK_SUBMIT_SPEC, "保存任务");
	await cdp.waitFor(`!${tasksFind(TASK_FORM_SPEC)}`, 15_000, "保存任务后关闭表单");
	await revealTaskInList(cdp, title);
	const taskId =
		(await cdp.evaluate<string>(`(() => {
			const title = ${JSON.stringify(title)};
			const holders = [...document.querySelectorAll("[data-project-task],[data-task-row],[data-task-id]:not(.project-panel)")];
			const holder = holders.find(el => window.__z9tTasks.visible(el) && (el.textContent ?? "").includes(title));
			if (!holder) return "";
			return holder.getAttribute("data-project-task") || holder.getAttribute("data-task-id") ||
				holder.getAttribute("data-task-row") || "";
		})()`)) ?? "";
	if (!taskId) throw new Error("任务保存后，列表中没有带稳定编号的对应任务行");
	return { taskId, title, filled };
}

async function openTaskDetail(cdp: CdpSession, task: { taskId: string; title: string }): Promise<string> {
	if (await cdp.evaluate<boolean>(taskDetailExpression(task.title))) return "already";
	if (task.taskId) {
		const explicit: TaskFindSpec = {
			selectors: [
				`[data-task-open="${task.taskId}"]`,
				`[data-open-task="${task.taskId}"]`,
				`[data-task-detail="${task.taskId}"]`,
				`.project-panel [data-task-view="${task.taskId}"]`,
			],
		};
		if (await cdp.evaluate<boolean>(`Boolean(${tasksFind(explicit)})`)) {
			await clickTaskElement(cdp, explicit, "任务详情入口");
			try {
				await cdp.waitFor(taskDetailExpression(task.title), 3_000, "打开任务详情");
				return "explicit";
			} catch {}
		}
	}
	const rowText: TaskFindSpec = {
		text: [task.title],
		within: [
			"main",
			"[data-view='tasks']",
			"[data-page='tasks']",
			".tasks-page",
			".task-page",
			".task-list",
			".project-tasks",
			"[role='list']",
		],
		exact: false,
		tags: "[data-task-view],[data-task-open],[data-open-task],a[href],[role='tab']",
	};
	if (await cdp.evaluate<boolean>(`Boolean(${tasksFind(rowText)})`)) {
		await clickTaskElement(cdp, rowText, "任务列表行");
		try {
			await cdp.waitFor(taskDetailExpression(task.title), 3_000, "打开任务详情");
			return "row";
		} catch {}
	}
	// A read-only detail walk must not associate the fixture with the current session.
	return "not-opened";
}

async function returnToMainSession(cdp: CdpSession): Promise<void> {
	for (const spec of TASK_RETURN_SPECS) {
		if (!(await cdp.evaluate<boolean>(`Boolean(${tasksFind(spec)})`))) continue;
		await clickTaskElement(cdp, spec, "返回主会话");
		try {
			await cdp.waitFor(mainSessionExpression(), 8_000, "回到主会话");
			return;
		} catch {}
	}
	throw new Error("任务页缺少返回主会话入口，或返回后主输入框未恢复");
}

async function setTaskViewport(
	cdp: CdpSession,
	width: number,
	height: number,
	theme: string,
	zoom: number,
): Promise<string> {
	const cssWidth = Math.max(1, Math.floor(width / zoom));
	const cssHeight = Math.max(1, Math.floor(height / zoom));
	await cdp.call("Emulation.setDeviceMetricsOverride", {
		width: cssWidth,
		height: cssHeight,
		deviceScaleFactor: 1,
		mobile: false,
	});
	await cdp.waitFor(
		`Math.round(innerWidth) === ${cssWidth} && Math.round(innerHeight) === ${cssHeight}`,
		5_000,
		`有效 CSS 视口 ${cssWidth}x${cssHeight}`,
	);
	await cdp.call("Emulation.setEmulatedMedia", {
		features: [{ name: "prefers-color-scheme", value: theme }],
	});
	await cdp.waitFor(
		`matchMedia(${JSON.stringify(`(prefers-color-scheme: ${theme})`)}).matches`,
		5_000,
		`浏览器应用${theme}配色`,
	);
	// The renderer coalesces resize events for 80 ms. Wait for the actual
	// layout breakpoint before probing focus and bounds.
	if(await cdp.evaluate<boolean>('!!document.querySelector(".project-panel .task-board")')){
		const layout=chooseTaskLayout(cssWidth-(cssWidth<=768?0:80));
		await cdp.waitFor(`document.querySelector(".project-panel .task-board")?.dataset.taskLayout===${JSON.stringify(layout)}`,11000,"任务断点已应用 "+cssWidth);
	}
	// Approval ownership can leave the other browser page in the background,
	// where animation frames are suspended. Layout reads still force style recalc.
	await cdp.evaluate("document.querySelector('.workbench')?.getBoundingClientRect().width");
	return (
		(await cdp.evaluate<string>(`(() => {
			const value = getComputedStyle(document.documentElement).getPropertyValue("--md-sys-color-surface").trim();
			return value || getComputedStyle(document.body).backgroundColor;
		})()`)) ?? ""
	);
}

async function captureTaskScreenshot(
	cdp: CdpSession,
	tasks: TaskEvidence,
	ctx: TaskBrowserContext,
	name: string,
): Promise<void> {
	if (!ctx.evidenceDir) return;
	await fs.mkdir(ctx.evidenceDir, { recursive: true });
	const screenshot = await cdp.call<{ data: string }>("Page.captureScreenshot", { format: "png" });
	const file = path.join(ctx.evidenceDir, name);
	await Bun.write(file, Buffer.from(screenshot.data, "base64"));
	tasks.screenshots.push(file);
}

async function verifyTaskViewports(
	cdp: CdpSession,
	tasks: TaskEvidence,
	mode: "tasks" | "session" | "edit",
	ctx: TaskBrowserContext,
	colors: Map<string, Set<string>>,
): Promise<void> {
	const failures: string[] = [];
	for (const width of taskWidths) {
		for (const theme of taskThemes) {
			for (const zoom of taskZoomFactors) {
				const height = width === 320 ? 568 : 900;
				const cssWidth = Math.floor(width / zoom);
				const background = await setTaskViewport(cdp, width, height, theme, zoom);
				if (background) {
					const seen = colors.get(theme) ?? new Set<string>();
					seen.add(background);
					colors.set(theme, seen);
				}
				const probe = (await cdp.evaluate<{
					scrollWidth: number;
					controls: { name: string; ok: boolean; reason?: string }[];
				}>(`(() => {
					const h = window.__z9tTasks;
					const probe = (name, el) => {
						if (!el) return { name, ok: false, reason: "未找到控件" };
						el.scrollIntoView?.({ block: "center", inline: "nearest" });
						const rect = el.getBoundingClientRect();
						if (rect.width <= 0 || rect.height <= 0) return { name, ok: false, reason: "控件尺寸为 0" };
						if (rect.left < -1 || rect.right > innerWidth + 1) return { name, ok: false, reason: "控件横向超出视口" };
						const x = rect.left + rect.width / 2;
						const y = rect.top + rect.height / 2;
						const hit = document.elementFromPoint(x, y);
						if (!hit || !(hit === el || el.contains(hit) || hit.contains(el)))
							return { name, ok: false, reason: "控件被遮挡" };
						el.focus?.({ preventScroll: true });
						if (document.activeElement !== el) return { name, ok: false, reason: "控件不可键盘聚焦" };
						return { name, ok: true };
					};
					const controls = [];
					if (${JSON.stringify(mode)} === "edit") {
						controls.push(probe("标题", document.querySelector("#task-form-title")));
						controls.push(probe("描述", document.querySelector("#task-form-description")));
						controls.push(probe("取消", document.querySelector("#cancel-task-form")));
						controls.push(probe("保存", document.querySelector("#task-form [type=submit]")));
					} else if (${JSON.stringify(mode)} === "tasks") {
						const back = h.find(${JSON.stringify(TASK_BACK_REACHABLE_SPEC)});
						controls.push(probe("返回", back));
					} else {
						let entry = null;
						for (const spec of ${JSON.stringify(TASK_ENTRY_SPECS)}) {
							entry = h.find(spec);
							if (entry) break;
						}
						controls.push(probe("任务入口", entry));
						controls.push(probe("输入框", document.querySelector("#draft")));
						controls.push(probe("发送", document.querySelector("#composer button[type='submit'], .composer-send button.primary")));
					}
					return {
						scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
						controls,
					};
				})()`)) ?? {
					scrollWidth: Number.MAX_SAFE_INTEGER,
					controls: [{ name: "布局探测", ok: false, reason: "未读取到布局结果" }],
				};
				const key = `${width}@${zoom * 100}%:${theme}`;
				const current = tasks.widths[key] ?? {
					session: false,
					tasks: false,
					sessionControls: false,
					taskControls: false,
				};
				const noOverflow = probe.scrollWidth <= cssWidth + 1;
				const controlsOk = probe.controls.every(control => control.ok);
				if (mode === "edit") {
					current.edit = noOverflow;
					current.editControls = controlsOk;
				} else if (mode === "tasks") {
					current.tasks = noOverflow;
					current.taskControls = controlsOk;
				} else {
					current.session = noOverflow;
					current.sessionControls = controlsOk;
				}
				tasks.widths[key] = current;
				if (!noOverflow) failures.push(`${key} 文档横向溢出 scrollWidth=${probe.scrollWidth} viewport=${cssWidth}`);
				for (const control of probe.controls) {
					if (!control.ok) failures.push(`${key} ${control.name}不可达：${control.reason}`);
				}
				if (zoom === 2) {
					const label = `${width}px→${cssWidth}px CSS`;
					if (!tasks.zoom200.includes(label)) tasks.zoom200.push(label);
				}
			}
		}
	}
	tasks.themes = [...new Set([...tasks.themes, ...colors.keys()])];
	if (failures.length) {
		fail("浏览器: B-06 宽度/主题/缩放", failures.slice(0, 8).join("；"));
	} else {
		pass(`浏览器: B-06 ${mode === "tasks" ? "任务" : mode === "edit" ? "编辑" : "会话"}页宽度×明暗×200%缩放`, `${taskWidths.length} 宽度 × 2 主题 × 2 缩放`);
	}
}

async function verifyKeyboardReach(
	cdp: CdpSession,
	spec: TaskFindSpec,
	label: string,
	maxPresses = 80,
): Promise<void> {
	const expression = tasksFind(spec);
	await cdp.waitFor(`Boolean(${expression})`, 10_000, `等待${label}按钮`);
	await cdp.evaluate(`(() => {
		const target = ${expression};
		window.__z9tKeyTarget = target;
		const scope = target.closest(".interaction,[role='dialog'],dialog[open],#interactions,.project-panel,.task-detail,main") || document.body;
		if (target === document.activeElement) return;
		const first = [...scope.querySelectorAll("button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary,[tabindex]:not([tabindex='-1'])")]
			.find(el => window.__z9tTasks.visible(el));
		if (scope instanceof HTMLElement && scope.tabIndex >= 0) scope.focus({ preventScroll: true });
		else if (first instanceof HTMLElement) first.focus({ preventScroll: true });
	})()`);
	for (let index = 0; index < maxPresses; index++) {
		if(await cdp.evaluate<boolean>(`(()=>{const target=${expression};return !!target&&document.activeElement===target})()`))return;
		await pressKey(cdp, "Tab", "Tab", 9);
	}
	const position=await cdp.evaluate<string>(`(()=>{const item=${expression};return JSON.stringify({active:document.activeElement?.id??"",target:item?.id,previous:window.__z9tKeyTarget?.isConnected,disabled:item?.disabled,detail:!!document.querySelector("[data-task-detail]"),visible:!!item?.getClientRects().length,panel:document.querySelector(".project-panel")?.dataset.mainView})})()`);
	throw new Error(`键盘 Tab 无法到达${label} · ${position}`);
}

async function createSharedPageTarget(port: number, url: string): Promise<string> {
	const endpoints = [
		`http://127.0.0.1:${port}/json/new?${url}`,
		`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
	];
	for (const endpoint of endpoints) {
		for (const method of ["PUT", "GET"]) {
			try {
				const response = await fetch(endpoint, { method });
				if (!response.ok) continue;
				const data = (await response.json()) as { webSocketDebuggerUrl?: unknown };
				if (typeof data.webSocketDebuggerUrl === "string") return data.webSocketDebuggerUrl;
			} catch {}
		}
	}
	throw new Error("无法创建第二个共享工作台页面");
}

async function editTaskDescription(cdp: CdpSession, task: { taskId: string; title: string }, description: string): Promise<void> {
	await openTaskSurface(cdp);
	await revealTaskInList(cdp, task.title);
	try {
		await cdp.waitFor(`document.querySelector('.project-panel [data-task-view="${task.taskId}"]') || document.querySelector('[data-task-detail] [data-task="${task.taskId}"]')`, 12_000, "读取编辑目标任务");
	} catch {
		const view = await cdp.evaluate<string>(`document.querySelector(".project-panel")?.innerText.slice(0, 190)`);
		throw new Error("读取编辑目标失败，任务页显示 " + view);
	}
	if (await openTaskDetail(cdp, task) === "not-opened") throw new Error("无法打开待编辑任务");
	await clickTaskElement(cdp, { selectors: [`[data-task-detail] [data-task="${task.taskId}"][data-action="edit"]`] }, "编辑任务");
	await cdp.waitFor('document.querySelector("#task-form-description")?.readOnly === false', 10_000, "编辑器可写");
	if (!(await setTaskField(cdp, TASK_DESCRIPTION_FIELD_SPEC, description))) throw new Error("未写入任务描述");
}

async function verifyTaskSharedControl(
	cdp: CdpSession,
	ctx: TaskBrowserContext,
	task?: { taskId: string; title: string },
): Promise<{ status: "passed" | "boundary" | "failed"; detail: string }> {
	if (!ctx.devToolsPort) return { status: "boundary", detail: "缺少浏览器调试端口，无法打开第二共享页" };
	const prerequisites = await cdp.evaluate<boolean>(`(() => {
		const draft = document.querySelector("#draft");
		return !!draft && !draft.readOnly && Boolean(document.querySelector("#composer"));
	})()`);
	if (!prerequisites) return { status: "boundary", detail: "主会话输入框不可用，未执行 B-04 双窗口审批" };
	const approvalPrompt = approvalCases[0].prompt;
	const preservedDraft = "B-04 原窗口编辑草稿 · 控制权取回后仍在";
	const modelBefore = ctx.modelRequestCount();
	await setDraftWithReceipt(cdp, approvalPrompt);
	await clickTaskElement(cdp, COMPOSER_SUBMIT_SPEC, "提交审批测试消息");
	await cdp.waitFor(
		`document.querySelector("#interactions [data-decision='once']:not(:disabled), .interaction [data-decision='once']:not(:disabled)") !== null`,
		20_000,
		"等待本地模拟待审批",
	);
	const modelPending = ctx.modelRequestCount();
	if (modelPending <= modelBefore) throw new Error("提交审批测试消息后没有产生本地模拟请求");
	await setDraftWithReceipt(cdp, preservedDraft);
	await verifyKeyboardReach(cdp, APPROVAL_DENY_SPEC, "审批拒绝");
	let stopKeyboard = "未出现停止按钮";
	if (await cdp.evaluate<boolean>(`Boolean(${tasksFind(STOP_BUTTON_SPEC)})`)) {
		await verifyKeyboardReach(cdp, STOP_BUTTON_SPEC, "停止");
		stopKeyboard = "停止按钮已用真实 Tab 到达";
	}
	await openTaskSurface(cdp);
	const local = "B-03 原窗口尚未保存的本页内容";
	const remote = taskDescription + " · B-03 第二窗口已保存的记录";
	if (task) {
		await editTaskDescription(cdp, task, local);
		pass("浏览器: 原窗口正在编辑未保存任务");
	}
	const secondUrl = await createSharedPageTarget(ctx.devToolsPort, ctx.url);
	const second = await CdpSession.connect(secondUrl);
	try {
		await second.call("Page.enable");
		await second.call("Runtime.enable");
		await second.waitFor(`document.querySelector(".status-open") !== null`, 90_000, "第二共享页连接");
		await installTaskHelpers(second);
		await second.waitFor(
			`document.querySelector(".readonly-note, [data-take-control], #take-control, .readonly-badge") !== null`,
			15_000,
			"第二共享页初始只读",
		);
		const initialReadOnly = await second.evaluate<boolean>(`(() => {
			const draft = document.querySelector("#draft");
			return !!document.querySelector(".readonly-note, [data-take-control], #take-control, .readonly-badge")
				&& !!draft && (draft.readOnly || draft.disabled || Boolean(document.querySelector(".readonly-note")));
		})()`);
		if (!initialReadOnly) throw new Error("第二共享页未处于只读状态");
		await second.waitFor(
			`document.querySelector(".interaction [data-decision='once'][disabled], .interaction.is-locked") !== null`,
			15_000,
			"第二共享页显示只读待审批",
		);
		await second.evaluate(`(() => {
			const original = WebSocket.prototype.send;
			window.__z9tDecisionSends = 0;
			WebSocket.prototype.send = function(data) {
				try {
					const frame = JSON.parse(data);
					if (frame.type === "answer" || frame.command?.type === "interaction.answer") window.__z9tDecisionSends++;
				} catch {}
				return original.call(this, data);
			};
		})()`);
		await clickTaskElement(second, TAKE_CONTROL_SPEC, "第二窗口接管控制");
		await second.waitFor(
			`!document.querySelector(".readonly-note, [data-take-control], #take-control") && document.querySelector("#draft") && !document.querySelector("#draft").readOnly`,
			15_000,
			"第二窗口取得控制",
		);
		await cdp.waitFor(
			`document.querySelector(".readonly-note, [data-take-control], #take-control, .readonly-badge") !== null && document.querySelector("#draft")?.readOnly === true`,
			15_000,
			"原窗口变为只读",
		);
		if (task) {
			await cdp.waitFor(`document.querySelector("#task-form-description")?.value === ${JSON.stringify(local)}
				&& document.querySelector("#task-form-description")?.readOnly
				&& document.querySelector("#task-form [type=submit]")?.disabled`, 10_000, "原窗口仍可复制本页修改且禁止提交");
		}
		const originalLocked = await cdp.evaluate<boolean>(`(() => {
			const decisions = [...document.querySelectorAll("#interactions [data-decision], .interaction [data-decision]")];
			const send = document.querySelector("#composer button[type='submit'], .composer-send button.primary");
			const draft = document.querySelector("#draft");
			return decisions.length > 0 && decisions.every(button => button.disabled)
				&& (!send || send.disabled) && !!draft && draft.readOnly;
		})()`);
		if (!originalLocked) throw new Error("接管后原窗口仍可审批或发送");
		const keptDraft = await cdp.evaluate<string>(`document.querySelector("#draft")?.value ?? ""`);
		if (keptDraft !== preservedDraft) throw new Error("接管后原窗口草稿丢失");
		await second.waitFor(
			`document.querySelector(".interaction [data-decision='once']:not(:disabled)") !== null`,
			10_000,
			"第二窗口可处理正确审批",
		);
		await verifyKeyboardReach(second, APPROVAL_DENY_SPEC, "第二窗口拒绝");
		if (await second.evaluate<boolean>(`Boolean(${tasksFind(STOP_BUTTON_SPEC)})`)) {
			await verifyKeyboardReach(second, STOP_BUTTON_SPEC, "第二窗口停止");
		}
		await clickTaskElement(second, APPROVAL_ONCE_SPEC, "第二窗口单次批准");
		await second.waitFor(
			`document.querySelector(".interaction") === null && document.querySelector(".session.active .status-idle") !== null`,
			30_000,
			"第二窗口审批完成并空闲",
		);
		const decisionSends = (await second.evaluate<number>(`window.__z9tDecisionSends ?? -1`)) ?? -1;
		if (decisionSends !== 1) throw new Error(`审批决定应仅发送一次，实际 ${decisionSends} 次`);
		await cdp.waitFor(`document.querySelector(".interaction") === null`, 15_000, "原窗口同步审批关闭");
		const output = path.join(ctx.workspace, approvalCases[0].file);
		let outputText = "";
		const fileDeadline = Date.now() + 10_000;
		while (Date.now() < fileDeadline) {
			outputText = await Bun.file(output)
				.text()
				.catch(() => "");
			if (outputText === approvedFileContent) break;
			await Bun.sleep(100);
		}
		if (outputText !== approvedFileContent) throw new Error("审批后文件内容不符合单次批准结果");
		await Bun.sleep(400);
		if (ctx.modelRequestCount() !== modelPending + 1)
			throw new Error(`审批后模型请求增量异常：${ctx.modelRequestCount() - modelPending}`);
		if (task) {
			await editTaskDescription(second, task, remote);
			pass("浏览器: 第二窗口正在编辑同一任务");
			await clickTaskElement(second, TASK_SUBMIT_SPEC, "第二窗口保存不同描述");
			await second.waitFor(`!document.querySelector("#task-form") && document.querySelector("[data-task-detail]")?.textContent.includes(${JSON.stringify(remote)})`, 12_000, "第二窗口保存成功");
		}
		await clickTaskElement(cdp, TAKE_CONTROL_SPEC, "原窗口取回控制");
		await cdp.waitFor(
			`!document.querySelector(".readonly-note, [data-take-control], #take-control") && document.querySelector("#draft") && !document.querySelector("#draft").readOnly`,
			15_000,
			"原窗口取回控制并可编辑",
		);
		await second.waitFor(
			`document.querySelector(".readonly-note, [data-take-control], #take-control, .readonly-badge") !== null && document.querySelector("#draft")?.readOnly === true`,
			15_000,
			"第二窗口同步变回只读",
		);
		const restoredDraft = await cdp.evaluate<string>(`document.querySelector("#draft")?.value ?? ""`);
		if (restoredDraft !== preservedDraft) throw new Error("取回控制后原窗口草稿未保留");
		if (task) {
			await cdp.waitFor(`(() => {
				const diff = document.querySelector("[data-task-form-conflict]")?.textContent;
				return diff?.includes(${JSON.stringify(local)}) && diff.includes(${JSON.stringify(remote)})
					&& document.querySelector("#task-form [type=submit]")?.disabled;
			})()`, 15_000, "取回后展示任务两版并阻止覆盖");
			const writes = 'window.e2eSent.filter(frame => frame.command?.type === "project.apply").length';
			const before = await cdp.evaluate<number>(writes);
			await clickTaskElement(cdp, { selectors: ["[data-task-version=local]"] }, "采用本页修改继续编辑");
			await cdp.waitFor(`document.querySelector("#task-form-description")?.value === ${JSON.stringify(local)}
				&& document.querySelector("#task-form [type=submit]")?.disabled === false`, 10_000, "本页稿仅恢复编辑");
			await clickTaskElement(cdp, { selectors: ["#cancel-task-form"] }, "放弃本次修改");
			await cdp.waitFor(`document.querySelector("[data-task-detail]")?.textContent.includes(${JSON.stringify(remote)})`, 10_000, "取消后仍为第二窗口版本");
			if (await cdp.evaluate<number>(writes) !== before || ctx.modelRequestCount() !== modelPending + 1)
				throw new Error("选择本页稿或取消操作触发了写入或模型调用");
			pass("浏览器: B-03 接管后两版任务记录只读比较，选稿后取消保留远端记录");
		}
		if (await cdp.evaluate<boolean>(tasksSurfaceExpression())) await returnToMainSession(cdp);
		const editedDraft = `${preservedDraft} · 可取回继续编辑`;
		await setDraftWithReceipt(cdp, editedDraft);
		return {
			status: "passed",
			detail: `两页共享工作台；原页只读不可审批/发送，第二页单次批准仅 1 次且文件一致；原页取回控制后草稿恢复可编辑（${stopKeyboard}）`,
		};
	} finally {
		await second.call("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
		second.close();
	}
}

async function verifyTaskFragments(
	cdp: CdpSession,
	task: { taskId: string; title: string },
	ctx: TaskBrowserContext,
): Promise<{ status: "passed" | "boundary" | "failed"; detail: string }> {
	const cleanupPreview = async (): Promise<void> => {
		await cdp.evaluate(`document.querySelector("#close-preview")?.click()`).catch(() => undefined);
	};
	const historyButton = await cdp.evaluate<boolean>(
		`(() => { const b = document.querySelector("#open-history"); return !!b && !b.disabled && window.__z9tTasks.visible(b); })()`,
	);
	const messages = await cdp.evaluate<number>(`document.querySelectorAll(".chat .entry").length`);
	if (!historyButton || messages === 0)
		return { status: "boundary", detail: "当前没有可用的会话历史消息，未执行 B-02 片段回归" };
	const baselineModel = ctx.modelRequestCount();
	const baselineSession =
		(await cdp.evaluate<string>(`document.querySelector(".session.active")?.dataset.session ?? ""`)) ?? "";
	await clickTaskElement(cdp, { selectors: ["#open-history:not(:disabled)"] }, "历史消息");
	try {
		await cdp.waitFor(
			`document.querySelector(".preview-overlay .preview-transcript [data-attach-fragment]:not(:disabled)") !== null`,
			8_000,
			"历史面板显示可添加片段",
		);
	} catch {
		await cleanupPreview();
		return { status: "boundary", detail: "未找到历史面板的可添加片段按钮，B-02 由交互复核" };
	}
	const sourceText = (await cdp.evaluate<string>(`(() => {
		const button = document.querySelector(".preview-overlay .preview-transcript [data-attach-fragment]:not(:disabled)");
		return button?.closest(".entry")?.querySelector(".entry-text")?.textContent?.trim() ?? "";
	})()`)) ?? "";
	if (!sourceText) {
		await cleanupPreview();
		return { status: "boundary", detail: "未能读取片段原文，未执行 B-02" };
	}
	await clickTaskElement(
		cdp,
		{ selectors: [".preview-overlay .preview-transcript [data-attach-fragment]:not(:disabled)"] },
		"添加任务片段",
	);
	try {
		await cdp.waitFor(`document.querySelector("#fragment-form, form[data-fragment-form]") !== null`, 5_000, "片段表单");
	} catch {
		await cleanupPreview();
		return { status: "boundary", detail: "未找到 B-02 片段表单，DOM 可能已由 B1 调整" };
	}
	const selectedTask = await cdp.evaluate<boolean>(`(() => {
		const select = document.querySelector("#fragment-task");
		if (!select) return false;
		const wanted = ${JSON.stringify(task.taskId)};
		const title = ${JSON.stringify(task.title)};
		const option = [...select.options].find(item => (wanted && item.value === wanted) || item.textContent.includes(title));
		if (!option) return false;
		select.value = option.value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
		return true;
	})()`);
	if (!selectedTask) {
		await cleanupPreview();
		return { status: "boundary", detail: "片段表单未列出刚创建的任务，未执行 B-02" };
	}
	await clickTaskElement(
		cdp,
		{
			selectors: ["#fragment-form button[type='submit']", "form[data-fragment-form] button[type='submit']"],
			text: ["添加片段", "添加", "保存"],
			within: ["#fragment-form", "form[data-fragment-form]"],
			exact: false,
		},
		"保存片段",
	);
	await cdp.waitFor(`document.querySelector("#fragment-form, form[data-fragment-form]") === null`, 10_000, "片段保存完成");
	await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
	await cdp.waitFor(`document.querySelector(".preview-overlay") === null`, 10_000, "关闭历史预览");
	await openTaskSurface(cdp);
	const opened = await openTaskDetail(cdp, task);
	if (opened === "not-opened") return { status: "boundary", detail: "无法打开任务详情查看片段，B-02 由交互复核" };
	await cdp.evaluate(`(() => {
		const fragment = document.querySelector(".task-fragments .fragment-open, [data-open-fragment]");
		const disclosure = fragment?.closest(".panel-disclosure");
		if (disclosure && !disclosure.hasAttribute("open")) disclosure.setAttribute("open", "");
	})()`);
	try {
		await waitTaskElement(cdp, { selectors: [".task-fragments .fragment-open", "[data-open-fragment]"] }, 5_000, "任务片段");
	} catch {
		return { status: "boundary", detail: "任务详情未显示刚添加的片段入口，B-02 由交互复核" };
	}
	const panel = ".project-panel, .task-detail, .tasks-page, .task-page";
	const scrollBefore =
		(await cdp.evaluate<number>(`document.querySelector(${JSON.stringify(".project-panel, .task-detail")})?.scrollTop ?? 0`)) ?? 0;
	await clickTaskElement(cdp, { selectors: [".task-fragments .fragment-open", "[data-open-fragment]"] }, "打开片段来源");
	await cdp.waitFor(
		`document.querySelector(".preview-overlay .entry-focused") !== null`,
		10_000,
		"从片段打开只读来源",
	);
	const sourceCheck = await cdp.evaluate<boolean>(`(() => {
		const entry = document.querySelector(".preview-overlay .entry-focused");
		if (!entry) return false;
		const editable = entry.querySelector("textarea, input, select, [contenteditable='true']");
		const active = document.querySelector(".session.active")?.dataset.session ?? "";
		return !editable && ${JSON.stringify(baselineSession)} === active;
	})()`);
	if (!sourceCheck) throw new Error("片段来源不是只读预览，或活动会话被切走");
	if (ctx.modelRequestCount() !== baselineModel) throw new Error("添加或查看片段触发了模型请求");
	await cdp.evaluate(`document.querySelector("#close-preview")?.click()`);
	await cdp.waitFor(`document.querySelector(".preview-overlay") === null`, 10_000, "关闭片段来源预览");
	await cdp.waitFor(
		`(() => { const fragment = document.querySelector(".task-fragments .fragment-open, [data-open-fragment]"); return !!fragment && document.activeElement === fragment; })()`,
		8_000,
		"关闭片段来源后焦点返回片段入口",
	);
	const scrollAfter =
		(await cdp.evaluate<number>(`document.querySelector(${JSON.stringify(panel)})?.scrollTop ?? 0`)) ?? 0;
	if (Math.abs(scrollAfter - scrollBefore) > 4) throw new Error("关闭片段来源后任务面板滚动位置发生偏移");
	if (ctx.modelRequestCount() !== baselineModel) throw new Error("返回任务面板时触发了模型请求");
	await returnToMainSession(cdp);
	if ((await cdp.evaluate<string>(`document.querySelector(".session.active")?.dataset.session ?? ""`)) !== baselineSession)
		throw new Error("B-02 返回后活动会话发生变化");
	return {
		status: "passed",
		detail: `仅关联所选消息“${sourceText.slice(0, 24)}”，原文只读、会话不变、焦点与滚动复位；模型请求增量 0`,
	};
}

async function verifyTaskReadOnlyRoundtrip(
	cdp: CdpSession,
	other: { taskId: string; title: string },
	ctx: TaskBrowserContext,
): Promise<{ status: "passed"; detail: string }> {
	await setTaskViewport(cdp, 390, 640, "dark", 1);
	await cdp.waitFor(mainSessionExpression(), 10_000, "B-05 回到会话");
	await openTaskSurface(cdp);
	const active = await createTaskViaUi(cdp, "任务 A · 核对同会话活动任务");
	const detail = ".project-panel[data-task-page=detail] [data-task-detail]";
	for (const task of [active, other]) {
		if (await openTaskDetail(cdp, task) === "not-opened") throw new Error("无法核对关联的任务 " + task.title);
		if (task === other) {
			await clickTaskElement(cdp, { selectors: [detail + " [data-action=link]"] }, "B 关联但不发送");
		} else {
			await clickTaskElement(cdp, { selectors: [detail + " [data-action=link]"] }, "A 关联当前会话");
			await cdp.waitFor(`document.querySelector("${detail} [data-action=unlink]:not(:disabled)")`, 12_000, "A 关联成功");
			await clickTaskElement(cdp, { selectors: [detail + " [data-action=active]"] }, "将 A 标为进行中");
		}
		await cdp.waitFor(
			`document.querySelector("${detail} [data-action=unlink]:not(:disabled)") && document.querySelector("${detail} .task-head .badge")?.textContent === ${JSON.stringify(task === other ? "待发送" : "执行中")}`,
			12_000,
			"确认关联及任务阶段",
		);
		await clickTaskElement(cdp, { selectors: ["#all-tasks"] }, "回到任务列表");
	}
	await returnToMainSession(cdp);
	const kept = "B-05 会话中未发送的手写草稿";
	await setDraftWithReceipt(cdp, kept);
	const chip = (taskId: string) => ".chat [data-task-view=" + JSON.stringify(taskId) + "]";
	const opener = chip(other.taskId);
	const linked = `(() => {
		const a = document.querySelector(${JSON.stringify(chip(active.taskId))});
		const b = document.querySelector(${JSON.stringify(opener)});
		return Boolean(a?.title.includes("执行中") && b?.title.includes("待发送"));
	})()`;
	await cdp.waitFor(linked, 10_000, "A 执行中，B 已关联未发送");
	const original = await cdp.evaluate<string>(`document.querySelector(".session.active")?.dataset.session`);
	if (!original) throw new Error("缺少活动会话标识");
	const requests = ctx.modelRequestCount();
	const submits = await taskChatSubmitCount(cdp);
	const writes = `window.e2eSent.filter(frame => ["project.apply", "sessions.activate", "sessions.new", "chat.submit", "chat.steer"].includes(frame.command?.type)).length`;
	const beforeWrites = await cdp.evaluate<number>(writes);
	await clickTaskElement(cdp, { selectors: [opener] }, "会话中只读打开 B");
	await cdp.waitFor(taskDetailExpression(other.title), 10_000, "B 详情");
	const fragment = detail + " [data-open-fragment]";
	await cdp.evaluate(`(() => {
		const source = document.querySelector(${JSON.stringify(fragment)});
		if (!source) throw new Error("B 缺少已关联来源");
		const disclosure = source.closest("details");
		if (disclosure) disclosure.open = true;
		source.scrollIntoView({ block: "center" });
		source.focus({ preventScroll: true });
	})()`);
	const scrollBefore = await cdp.evaluate<number>(`document.querySelector(".project-panel").scrollTop`);
	if (!scrollBefore) throw new Error("详情未形成可核对的滚动位置");
	await clickTaskElement(cdp, { selectors: [fragment] }, "B 的来源片段");
	await cdp.waitFor(`document.querySelector(".preview-overlay .entry-focused")`, 10_000, "B 只读来源");
	if (await cdp.evaluate<boolean>(`!!document.querySelector(".preview-overlay .entry-focused :is(input,textarea,[contenteditable=true])")`))
		throw new Error("B 的来源消息可被编辑");
	await pressKey(cdp, "Escape", "Escape", 27);
	await cdp.waitFor(`!document.querySelector(".preview-overlay") && document.activeElement === document.querySelector(${JSON.stringify(fragment)})`, 8_000, "返回 B 的原片段入口");
	const scrollAfter = (await cdp.evaluate<number>(`document.querySelector(".project-panel").scrollTop`)) ?? -1;
	if (Math.abs(scrollBefore - scrollAfter) > 4) throw new Error(`B 的详情滚动偏移 ${scrollBefore} → ${scrollAfter}`);
	await pressKey(cdp, "Escape", "Escape", 27);
	await cdp.waitFor(mainSessionExpression(), 8_000, "从 B 直接返回原会话");
	await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(opener)})`, 6_000, "焦点回到 B 的会话入口");
	if (!(await cdp.evaluate<boolean>(`${linked} &&
		document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(original)} &&
		document.querySelector("#draft")?.value === ${JSON.stringify(kept)}`)))
		throw new Error("活动会话、原聊天草稿、A 或 B 的关联阶段发生变化");
	if (ctx.modelRequestCount() !== requests || (await taskChatSubmitCount(cdp)) !== submits || (await cdp.evaluate<number>(writes)) !== beforeWrites)
		throw new Error("查看任务产生了写入、会话切换、发送或模型请求");
	await clickTaskElement(cdp, { selectors: [opener] }, "再次只读打开 B");
	await cdp.waitFor(taskDetailExpression(other.title), 8_000, "浏览器回退前 B 详情");
	await cdp.evaluate(`document.querySelector(${JSON.stringify(fragment)}).closest("details")?.setAttribute("open", "")`);
	await clickTaskElement(cdp, { selectors: [fragment] }, "再次打开来源");
	await cdp.waitFor('document.querySelector(".preview-overlay")', 10_000, "第二次打开来源预览");
	await cdp.waitFor(`history.state?.taskDepth === 2 && document.querySelector(".preview-overlay .entry-focused")`, 10_000, "来源与会话入口分占两级浏览记录");
	await cdp.evaluate("window.history.back()");
	await cdp.waitFor(`!document.querySelector(".preview-overlay") && document.activeElement === document.querySelector(${JSON.stringify(fragment)}) && document.querySelector("[data-task-detail]")`, 8_000, "浏览器回退只关闭来源");
	await cdp.evaluate("window.history.back()");
	await cdp.waitFor(`document.activeElement === document.querySelector(${JSON.stringify(opener)}) && ${linked} && document.querySelector("#draft")?.value === ${JSON.stringify(kept)} && document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(original)}`, 8_000, "浏览器再次回退恢复会话、焦点与原稿");
	if (ctx.modelRequestCount() !== requests || (await taskChatSubmitCount(cdp)) !== submits || (await cdp.evaluate<number>(writes)) !== beforeWrites)
		throw new Error("浏览器回退产生写入、发送或模型请求");
	return { status: "passed", detail: `390px，A 执行中、B 待发送，Esc 与浏览器返回均逐级复位，来源返回保留滚动 ${scrollAfter}px、两层焦点及主草稿，写入/发送/模型请求增量 0` };
}

async function verifyTaskDraftSwitch(
	cdp: CdpSession,
	task: { taskId: string; title: string },
	ctx: TaskBrowserContext,
): Promise<TaskEvidence["b03"]> {
	const original = await cdp.evaluate<string>('document.querySelector("#draft")?.value');
	if (!original?.trim()) throw new Error("缺少可恢复的聊天草稿");
	const requests = ctx.modelRequestCount();
	const submits = await taskChatSubmitCount(cdp);
	const writes = 'window.e2eSent.filter(frame => frame.command?.type === "project.apply").length';
	const before = await cdp.evaluate<number>(writes);
	const opener = `.chat [data-task-view="${task.taskId}"]`;
	const show = async () => {
		await clickTaskElement(cdp, { selectors: [opener] }, "查看待发送任务");
		await cdp.waitFor(taskDetailExpression(task.title), 10_000, "待发送任务详情");
	};
	const choose = async (choice: "existing" | "prepared", text: string) => {
		await cdp.waitFor(`document.querySelector(".task-draft-choice")?.textContent.includes("本页")
			&& document.querySelector(".task-draft-choice")?.textContent.includes("自动保存")
			&& document.querySelector(".task-draft-choice")?.textContent.includes(${JSON.stringify(original)})
			&& document.querySelector(".task-draft-choice")?.textContent.includes(${JSON.stringify(task.title)})`, 10_000, "两版内容与刷新风险在选择前可见");
		await clickTaskElement(cdp, { selectors: [`[data-task-draft-choice="${choice}"]`] }, "选择" + text.slice(0, 8));
		await cdp.waitFor(`!document.querySelector(".task-draft-choice") && document.querySelector("#draft")?.value.includes(${JSON.stringify(text)})`, 10_000, "切换后输入区显示所选版本");
	};
	await show();
	await clickTaskElement(cdp, { selectors: ["[data-task-detail] [data-task-primary]"] }, "开始任务并比较原草稿");
	await choose("existing", original);
	await show();
	await clickTaskElement(cdp, { selectors: ["[data-task-detail] [data-task-primary]"] }, "再次比较任务说明");
	await choose("prepared", task.title);
	await show();
	const restore = "[data-task-detail] [data-action=restore-task-draft]";
	await cdp.evaluate(`document.querySelector("${restore}")?.closest("details")?.setAttribute("open", "")`);
	await clickTaskElement(cdp, { selectors: [restore] }, "从任务卡恢复原聊天草稿");
	if (await cdp.evaluate<boolean>(tasksSurfaceExpression())) await returnToMainSession(cdp);
	if (await cdp.evaluate<boolean>('!!document.querySelector(".task-draft-choice")')) await choose("prepared", original);
	await cdp.waitFor(`document.querySelector("#draft")?.value === ${JSON.stringify(original)}
		&& document.querySelector(${JSON.stringify(opener)})?.title.includes("待发送")`, 10_000, "取消任务说明后原草稿完整，任务仍待发送");
	if (ctx.modelRequestCount() !== requests || await taskChatSubmitCount(cdp) !== submits || await cdp.evaluate<number>(writes) !== before)
		throw new Error("切换或取消触发了任务写入、聊天发送或模型调用");
	return { status: "passed", detail: "390px，开始时先显示两版与刷新风险，切换到说明后恢复手写原稿，任务待发送，任务写入/发送/模型请求增量 0" };
}

async function verifyTasksDisabled(cdp: CdpSession, afterRestart: boolean): Promise<void> {
	await installTaskHelpers(cdp);
	await cdp.waitFor(mainSessionExpression(), 15_000, "普通会话可以直接输入");
	const disabled = `!document.querySelector("#project-capsule, [data-panel=project], .session-tasks, .task-board")
		&& !window.e2eSent.some(frame => frame.command.type === "project.read")`;
	if (!afterRestart) {
		await cdp.evaluate('document.querySelector("[data-panel=runtime]").click()');
		await cdp.waitFor('document.querySelector("#settings-project-tasks:checked")', 10_000, "新用户开关默认开启");
		await cdp.evaluate(`document.querySelector("#settings-project-tasks").click();
			document.querySelector("#workbench-settings-form").requestSubmit()`);
		await cdp.waitFor('!document.querySelector("#project-capsule") && document.querySelector("#settings-project-tasks:not(:checked)")', 12_000, "关闭后立即隐藏入口");
		pass("浏览器: B-01 默认开启，可在设置关闭任务集成");
		return;
	}
	await cdp.waitFor(disabled, 10_000, "重启后不展示任务入口且不读取任务列表");
	await setDraftWithReceipt(cdp, approvalCases[0].prompt);
	await clickTaskElement(cdp, COMPOSER_SUBMIT_SPEC, "直接提问");
	await cdp.waitFor('document.querySelector(".interaction [data-decision=once]:not(:disabled)")', 20_000, "关闭集成后收到审批");
	await clickTaskElement(cdp, APPROVAL_ONCE_SPEC, "单次批准");
	await cdp.waitFor('!document.querySelector(".interaction") && document.querySelector(".session.active .status-idle") && document.querySelector(".chat .role-assistant")', 30_000, "普通会话审批后答复");
	pass("浏览器: B-01 重启后普通消息和审批可用");
	await cdp.evaluate('document.querySelector("[data-panel=files]").click()');
	await cdp.waitFor('document.querySelector(".project-panel")?.textContent.includes("code-mode-fixture.txt")', 12_000, "文件面板列出工作区样本");
	await cdp.evaluate('document.querySelector("#close-panel").click()');
	await cdp.evaluate('document.querySelector("[data-panel=changes]").click()');
	await cdp.waitFor('document.querySelector(".project-panel")?.textContent.includes("变更") && window.e2eSent.some(frame => frame.command.type.startsWith("changes."))', 10_000, "变更面板读取工作区");
	await cdp.evaluate('document.querySelector("#close-panel").click()');
	pass("浏览器: B-01 任务关闭时可读取文件与变更");
	await verifySideChatReply(cdp);
	await cdp.evaluate('document.querySelector("#close-panel")?.click()');
	await verifyInterruptedReply(cdp);
	await cdp.waitFor(disabled, 10_000, "停止和刷新后不读取任务");
	pass("浏览器: B-01 任务集成关闭后侧聊、停止与刷新正常");
}

async function verifyManualRunRecovery(cdp: CdpSession, ctx: TaskBrowserContext, execution: ProjectExecution) {
	const base = await execution.read();
	if (base.schemaVersion !== 2) throw new Error("缺少已知发送样本");
	const key = base.runs[0]!.session;
	const count = ctx.modelRequestCount();
	const title = "核对原会话的未决请求";
	const store = await ProjectStore.open(ctx.fixtureHome!, ctx.workspace);
	const fresh = await store.editBoard(
		{ type: "create", title, acceptance: ["仅一次接收", "保留原会话"] },
		base.revision,
	);
	const task = fresh.tasks.find(item => item.title === title)!;
	const linked = await store.editBoard({ type: "startSession", taskId: task.id, session: key }, fresh.revision);
	const requestId = "pending-tally";
	await execution.recordRunEvent(
		task.id,
		requestId,
		{
			type: "prepare",
			eventId: "prepare:pending-tally",
			sequence: 1,
			at: Date.now(),
			session: key,
			role: "implementation",
			criteriaVersion: 1,
		},
		linked.revision,
	);
	await cdp.evaluate("window.beforeTaskReload=true");
	await cdp.call("Page.reload");
	// This isolated fixture has secondary page-only copies. Confirm the real browser's beforeunload dialog.
	await Bun.sleep(280);
	await cdp.call("Page.handleJavaScriptDialog", { accept: true }).catch(() => undefined);
	try {
		await cdp.waitFor(
			'!window.beforeTaskReload && !!document.querySelector("#draft") && !!document.querySelector(".status-open, .status-connected, #project-capsule")',
			20_000,
			"重新发现工作台和隔离会话",
		);
	} catch {
		throw new Error(
			"刷新后连接状态 · " +
				(await cdp.evaluate<string>(
					'JSON.stringify({top:document.title,mode:document.querySelector(".workbench")?.dataset.mainView,stage:document.querySelector(".status-dot")?.className,hasComposer:!!document.querySelector("#draft"),reload:!!window.beforeTaskReload,controller:!!document.querySelector(".read-only"),pending:!!document.querySelector("[data-run-check]")})',
				)),
		);
	}
	await installTaskHelpers(cdp);
	await cdp.waitFor(
		'!!document.querySelector("#project-capsule:not(:disabled)") && !document.querySelector("#take-control, .read-only-note")',
		18_000,
		"主窗口恢复控制与任务入口",
	);
	if (!(await cdp.evaluate<boolean>(tasksSurfaceExpression()))) {
		await cdp.evaluate('document.querySelector("#project-capsule").click()');
		await cdp.waitFor('!!document.querySelector(".project-panel[data-main-view=tasks]")', 12000, "重开任务面板");
	}
	if (await cdp.evaluate<boolean>('!!document.querySelector("#all-tasks")'))
		await clickTaskElement(cdp, { selectors: ["#all-tasks"] }, "返回任务列表");
	await revealTaskInList(cdp, title);
	await openTaskDetail(cdp, { taskId: task.id, title });
	try {
		await cdp.waitFor('!!document.querySelector("form[data-run-check]")', 15_000, "缺少可靠回执时等待人工核对");
	} catch {
		const view = await execution.read();
		const stage =
			view.schemaVersion === 2 ? view.runs.find(r => r.requestId === requestId)?.state : "未读取到执行记录";
		throw new Error(
			"缺少人工核对表单 · 落盘阶段 " +
				stage +
				" · " +
				(await cdp.evaluate<string>(
					'JSON.stringify({task:document.querySelector("[data-task-detail]")?.dataset.projectTask,isReadOnly:!!document.querySelector(".readonly-badge"),ledger:!!document.querySelector(".task-run-history"),shown:document.querySelector(".task-run-history")?.textContent.includes("pending-tally")})',
				)),
		);
	}
	const form = "form[data-run-check]";
	const before = await execution.read();
	await cdp.evaluate(`(()=>{
		const form=document.querySelector("form[data-run-check]");
		form.querySelector("[name=observed]").value="accepted";
		form.requestSubmit();
	})()`);
	if ((await execution.read()).revision !== before.revision) throw new Error("空依据被写入");
	const note = "隔离样本 · 人工确认收到原指令";
	await cdp.evaluate(`(()=>{
		const form=document.querySelector("form[data-run-check]");
		form.querySelector("[name=observed]").value="accepted";
		form.querySelector("[name=note]").value=${JSON.stringify(note)};
	})()`);
	await clickTaskElement(cdp, { selectors: [form + " button[type=submit]"] }, "明确核对已接收");
	await cdp.waitFor(
		`!document.querySelector("form[data-run-check] option[value=accepted]") && document.querySelector("[data-task-detail]")?.textContent.includes(${JSON.stringify(note)})`,
		15_000,
		"待核对仅更新原历史",
	);
	const signed = await execution.read();
	if (before.schemaVersion !== 2 || signed.schemaVersion !== 2) throw new Error("人工判断前后缺少执行账本");
	const actions = await cdp.evaluate<{ expectedRevision: number; confirmed: boolean }[]>(
		'window.e2eSent.filter(frame=>frame.command?.command?.type==="reconcileRun").map(item=>({expectedRevision:item.command.expectedRevision,confirmed:item.command.command.confirmed}))',
	);
	const pending = before.runs.find(item => item.requestId === requestId);
	const linkedRun = signed.runs.find(item => item.requestId === requestId);
	if (
		!pending ||
		!linkedRun ||
		!actions ||
		actions.length !== 1 ||
		!actions[0].confirmed ||
		signed.revision !== actions[0].expectedRevision + 1 ||
		signed.runs.length !== before.runs.length ||
		linkedRun.runId !== pending.runId ||
		linkedRun.sequence !== pending.sequence + 1 ||
		signed.runs.find(run => run.requestId === requestId)?.manualCheck?.note !== note ||
		ctx.modelRequestCount() !== count
	)
		throw new Error(
			"人工核对不符 · " +
				JSON.stringify({
					revisionBefore: before.revision,
					revisionAfter: signed.revision,
					requests: ctx.modelRequestCount() - count,
					feedback: linkedRun?.manualCheck?.observed,
					actions,
					versionPair: [pending?.sequence, linkedRun?.sequence],
					states: signed.runs.map(run => [run.state, run.sequence]),
				}),
		);
	const endNote = "隔离样本 · 已查验原执行，进程退出且无结束回执";
	if (
		!(await cdp.evaluate<boolean>(
			`document.querySelector(".session.active")?.dataset.session===${JSON.stringify(key.sessionId)}`,
		))
	) {
		await cdp.evaluate(
			`Array.from(document.querySelectorAll(".session")).find(el=>el.dataset.session===${JSON.stringify(key.sessionId)})?.click()`,
		);
		await cdp.waitFor('!!document.querySelector("#preview-activate:enabled")', 15000, "预览原执行所属会话");
		await clickTaskElement(cdp, { selectors: ["#preview-activate"] }, "主动回到原执行会话");
		await cdp.waitFor(
			`document.querySelector(".session.active")?.dataset.session===${JSON.stringify(key.sessionId)}`,
			18000,
			"核对原会话身份",
		);
		if (!(await cdp.evaluate<boolean>(tasksSurfaceExpression())))
			await clickTaskElement(cdp, { selectors: ["#project-capsule"] }, "重新查看待核对执行");
		if (!(await cdp.evaluate<boolean>(taskDetailExpression(title)))) {
			if (await cdp.evaluate<boolean>('!!document.querySelector("#all-tasks")'))
				await clickTaskElement(cdp, { selectors: ["#all-tasks"] }, "返回任务列表");
			await revealTaskInList(cdp, title);
			await openTaskDetail(cdp, { taskId: task.id, title });
		}
	}
	await cdp.waitFor(
		'!!document.querySelector("form[data-run-check] option[value=interrupted]")',
		16000,
		"已接收请求可补记中断",
	);
	await cdp.evaluate(`(()=>{
const form=document.querySelector("form[data-run-check]");
form.querySelector("[name=observed]").value="interrupted";
form.querySelector("[name=note]").value=${JSON.stringify(endNote)};
})()`);
	const confirmed = await cdp.evaluate<boolean>(`(() => {
const previous=window.confirm;
let asked=false;
try {
window.confirm=message=>{asked=message.includes("原会话") && message.includes("中断");return asked};
document.querySelector("form[data-run-check] button[type=submit]").click();
return asked;
}finally{window.confirm=previous;}
})()`);
	if (!confirmed) throw new Error("中断核对没有向用户确认原会话");
	await cdp.waitFor(
		`!document.querySelector("form[data-run-check]") && document.querySelector("[data-task-detail]")?.textContent.includes(${JSON.stringify(endNote)})`,
		18000,
		"已核对的原始回合解除阻塞",
	);
	const healed = await execution.read();
	if (
		healed.schemaVersion !== 2 ||
		healed.revision !== signed.revision + 1 ||
		healed.runs.length !== signed.runs.length ||
		ctx.modelRequestCount() !== count
	)
		throw new Error("补记中断出现多余请求或写入");
	const closed = healed.runs.find(row => row.runId === linkedRun.runId);
	if (closed?.state !== "interrupted" || closed.manualCheck?.note !== note || closed.manualEnd?.note !== endNote)
		throw new Error("补记中断后接收或结束依据丢失");
	pass("浏览器: C-02 接收后结束回执缺失", "用户回原会话明确核对中断，保留两段依据，版本增量 1、模型增量 0");
	pass("浏览器: C-02 刷新后人工核对", "空依据 0 写入，有依据只补充原记录一次，模拟模型增量 0");
}

async function verifyArchiveBeforeStop(cdp:CdpSession,ctx:TaskBrowserContext,execution:ProjectExecution,task:{taskId:string;title:string},requests:number){
	await cdp.waitFor(`!!document.querySelector("#stop:not(:disabled)") && document.querySelector(".chat")?.textContent.includes(${JSON.stringify(stoppedText)})`,18000,"C-09 受控模型正在输出正文");
	const running=await execution.read();
	if(running.schemaVersion!==2||running.runs.length!==1||running.runs[0].state!=="running")throw new Error("原请求尚未运行");
	const run=running.runs[0];
	await clickTaskElement(cdp,{selectors:[`.chat [data-task-view="${task.taskId}"]`]},"执行中查看任务");
	await cdp.waitFor(taskDetailExpression(task.title),12000,"核对运行中的原会话");
	const action=(verb:string)=>`[data-task-detail] [data-task="${task.taskId}"][data-action="${verb}"]`;
	const reload=async()=>{
		await cdp.evaluate('document.querySelector("#reload-project")?.closest("details")?.setAttribute("open","")');
		await cdp.waitFor('!!document.querySelector("#reload-project:not(:disabled)")',12000,"任务刷新已就绪");
		await cdp.evaluate('document.querySelector("#reload-project")?.click()');
		await cdp.waitFor('window.e2eResults.some(row=>row.commandId===window.e2eSent.filter(x=>x.command.type==="project.read").at(-1)?.command.commandId && row.ok)',14500,"读取完成");
	};
	await reload();
	const apply=async(verb:string)=>{
		const count=await cdp.evaluate<number>('window.e2eSent.filter(f=>f.command.type==="project.apply").length');
		const locator=JSON.stringify(action(verb));
		try{await cdp.waitFor(`!!document.querySelector(${locator}) && !document.querySelector(${locator}).disabled`,13000,"操作就绪 "+verb);}catch{
			const view=await cdp.evaluate<string>(`JSON.stringify({detail:document.querySelector("[data-task-detail]")?.dataset.projectTask,mode:document.querySelector(".project-panel")?.dataset.mainView,expanded:document.querySelector("#toggle-archived-tasks")?.getAttribute("aria-expanded"),actions:[...document.querySelectorAll("[data-task][data-action]")].map(el=>[el.dataset.action,el.disabled]).slice(-18),readOnly:!!document.querySelector("#take-control"),busy:!!document.querySelector("#stop:enabled"),active:document.activeElement?.id})`);
			throw new Error("未能操作 "+verb+" · "+view);
		}
		await cdp.evaluate(`document.querySelector(${locator}).scrollIntoView({block:"center",behavior:"instant"})`);
		await Bun.sleep(250);
		await clickTaskElement(cdp,{selectors:[action(verb)]},"手动"+verb);
		await Bun.sleep(350);
		const attempted=await cdp.evaluate<number>('window.e2eSent.filter(f=>f.command.type==="project.apply").length');
		if(attempted===count){
			const view=await cdp.evaluate<string>(`(()=>{const el=document.querySelector(${locator});const box=el?.getBoundingClientRect();const hit=box&&document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);return JSON.stringify({action:el?.dataset?.action,disabled:el?.disabled,hit:hit?.dataset?.action??hit?.className,page:document.querySelector(".project-panel")?.dataset?.mainView})})()`);
			throw new Error(verb+" 按钮未产生指令 · "+view);
		}
		await cdp.waitFor(`window.e2eResults.some(row=>row.commandId===window.e2eSent.filter(f=>f.command.type==="project.apply")[${count}]?.command.commandId)`,15000,"保存 "+verb);
		const status=await cdp.evaluate<{ok:boolean;code?:string;message?:string}>(`window.e2eResults.find(row=>row.commandId===window.e2eSent.filter(f=>f.command.type==="project.apply")[${count}]?.command.commandId)`);
		if(!status?.ok)throw new Error(verb+" 未写入 · "+status?.code+" · "+status?.message);
	};
	await apply("archive");
	const hidden=await execution.read();
	if(hidden.schemaVersion!==2||hidden.runs[0]?.state!=="running"||!hidden.tasks.find(item=>item.id===task.taskId)?.archivedAt||hidden.revision!==running.revision+1||ctx.modelRequestCount()!==requests+1)
		throw new Error("归档误停执行或产生了多次写入");
	if(await cdp.evaluate<boolean>('window.e2eSent.some(frame=>frame.command.type==="chat.stop")'))throw new Error("归档触发了停止命令");
	await returnToMainSession(cdp);
	await cdp.waitFor('!!document.querySelector("#stop:not(:disabled)")',12000,"归档后原执行仍可停止");
		const deniedId=await cdp.evaluate<string>('window.e2eStopOtherSession()');
	await cdp.waitFor(`window.e2eResults.some(row=>row.commandId===${JSON.stringify(deniedId)}&&!row.ok)`,16000,"拒绝会话身份过期的停止请求");
	const denied=await execution.read();
	if(denied.schemaVersion!==2||denied.revision!==hidden.revision||denied.runs[0].state!=="running"||ctx.modelRequestCount()!==requests+1)
		throw new Error("拒绝停止时执行或版本已变化");
	pass("浏览器: C-09 拒绝错误目标停止","过期会话停止指令被宿主拒绝，原执行仍在运行，版本增量 0");
await clickTaskElement(cdp,STOP_BUTTON_SPEC,"向原实现会话发送一次真实停止");
	await cdp.waitFor('!!document.querySelector(".session.active .status-stopped")&&!document.querySelector("#stop:not(:disabled)")',22000,"停止得到真实回合确认");
	let ended=await execution.read();
	const deadline=Date.now()+11000;
	while(ended.schemaVersion===2&&ended.runs[0]?.endedAt===null&&Date.now()<deadline){await Bun.sleep(140);ended=await execution.read();}
	if(ended.schemaVersion!==2||ended.runs[0].state!=="stopped"||ended.runs[0].runId!==run.runId||ended.revision!==hidden.revision+1||ended.tasks.find(item=>item.id===task.taskId)?.archivedAt!==hidden.tasks.find(item=>item.id===task.taskId)?.archivedAt)
		throw new Error("停止未投递到原执行 · "+JSON.stringify(ended.schemaVersion===2?ended.runs.map(item=>item.state):[]));
	pass("浏览器: C-09 执行中归档与用户停止","归档只更新一版，停止前执行仍为 running，真实中断回执将原执行置为 stopped 且仍归档，模拟请求 1");
	// The interrupted reply also contains the word “任务”. Use the actual
	// workspace capsule rather than fuzzy-matching a transient status button.
	await cdp.waitFor('!!document.querySelector("#project-capsule:enabled")&&!document.querySelector("#take-control, .read-only-note")',18000,"停止后重新进入可控工作台");
	if(!await cdp.evaluate<boolean>('!!document.querySelector(".project-panel[data-main-view=tasks]")')){
		await clickTaskElement(cdp,{selectors:["#project-capsule"]},"从原会话打开归档列表");
		await cdp.waitFor('!!document.querySelector(".project-panel[data-main-view=tasks]")',13000,"归档页可用");
	}
	await reload();
	if(await cdp.evaluate<boolean>('!!document.querySelector("#all-tasks")'))await clickTaskElement(cdp,{selectors:["#all-tasks"]},"从归档详情回列表");
	await cdp.waitFor('!!document.querySelector("#toggle-archived-tasks")',12000,"项目包含归档任务");
	if(!await cdp.evaluate<boolean>('document.querySelector("#toggle-archived-tasks")?.getAttribute("aria-expanded")==="true"'))await cdp.evaluate('document.querySelector("#toggle-archived-tasks")?.click()');
	if(!await cdp.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(action("restore"))})`)){
		await revealTaskInList(cdp,task.title);
		await openTaskDetail(cdp,task);
	}
	await apply("restore");
	const restored=await execution.read();
	if(restored.schemaVersion!==2||restored.runs[0].state!=="stopped"||restored.revision!==ended.revision+1||restored.tasks.find(item=>item.id===task.taskId)?.archivedAt!==undefined)throw new Error("恢复后执行或阶段发生回退");
		if(!await cdp.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(action("review"))})`)){
		await revealTaskInList(cdp,task.title);
		await openTaskDetail(cdp,task);
	}
	await cdp.waitFor(`!!document.querySelector(${JSON.stringify(action("review"))})`,12000,"恢复后可送审");
	await apply("review");
	await clickTaskElement(cdp,{selectors:[action("accept")]},"人工展开验收说明");
	await cdp.waitFor('!!document.querySelector("#task-form-summary")',12000,"验收表保留人工核对");
	await cdp.evaluate(`(()=>{
		const summary=document.querySelector("#task-form-summary");
		summary.value="隔离样本 · 核对归档与终止后的原执行历史";
		summary.dispatchEvent(new Event("input",{bubbles:true}));
		for(const row of document.querySelectorAll("[data-check-exception]")){
			row.value="隔离样本仅核对运行与保存，不作业务签收";
			row.dispatchEvent(new Event("input",{bubbles:true}));
		}
		document.querySelector("[data-user-signoff]")?.click();
	})()`);
	await clickTaskElement(cdp,{selectors:['#task-form button[type="submit"]:not(:disabled)']},"确认样本人工验收");
	await cdp.waitFor(`!!document.querySelector(${JSON.stringify(action("reopen"))})`,16000,"人工验收已完成，可复查原轮次");
	await apply("reopen");
	const reopened=await execution.read();
	const taskAfter=reopened.tasks.find(item=>item.id===task.taskId);
	if(reopened.schemaVersion!==2||taskAfter?.stage!=="review"||taskAfter.acceptances?.length!==1||reopened.revision!==restored.revision+3||ctx.modelRequestCount()!==requests+1)
		throw new Error("重新打开时丢失原轮次、重复执行或记录版本不符");
const delayed=await execution.finishObservedTurn(run,"finished");
	if(delayed.revision!==reopened.revision||delayed.runs[0].state!=="stopped"||delayed.tasks.find(row=>row.id===task.taskId)?.stage!=="review"||ctx.modelRequestCount()!==requests+1)throw new Error("迟到回执覆盖了已停止的记录");
	pass("浏览器: C-09 恢复后收到迟到完成回执","浏览器恢复归档、验收并重新打开后，回放原执行完成回执，版本增量 0，状态仍为 stopped");
}

async function exerciseTerminalHandoff(cdp:CdpSession,ctx:TaskBrowserContext,task:{taskId:string;title:string}){
	if(!ctx.fixtureHome)throw new Error("缺少隔离主目录");
	const execution=await ProjectExecution.open(ctx.fixtureHome,ctx.workspace);
	const entries=await execution.read();
	if(entries.schemaVersion!==1)throw new Error("隔离项目必须为 v1");
	const board=await execution.enable(entries.revision,{confirmed:true,compatibleWriters:true});
	const row=board.tasks.find(item=>item.id===task.taskId);
	if(!row?.number||row.sessions.length)throw new Error("需要浏览器新建、尚未关联的任务");
	const count=ctx.modelRequestCount();
	await returnToMainSession(cdp);
	const terminal=await startLocalProjectTerminal(ctx.fixtureHome,ctx.workspace);
	try{
		const command="T"+row.number;
		terminal.write("/project link "+command+"\r");
		await terminal.wait(()=>terminal.output.includes("已关联")||terminal.output.includes("当前会话已关联")||terminal.output.includes("说明尚未发送"),"终端明确关联浏览器任务",29000);
		const linked=await execution.read();
		const key=linked.tasks.find(item=>item.id===row.id)?.sessions[0];
		if(!key || linked.schemaVersion!==2||linked.runs.length||linked.revision!==board.revision+1||ctx.modelRequestCount()!==count) throw new Error("关联自动发送或未绑定有效会话");
		const preview=async()=>{
			const pre=terminal.output.length;
			terminal.write("/project handoff "+command+"\r");
			try{
			await terminal.wait(()=>terminal.normalized().includes("回车前")||(terminal.normalized().includes("验收项2")&&terminal.normalized().includes("criteria"))||terminal.normalized().includes("criteriaVersion")&&terminal.output.slice(pre).includes("criteria"),"终端预览原条件、目标及说明",28000);
			}catch{
				throw new Error("真实终端未显示条件说明 · "+terminal.normalized().replace(/[─█╭╮│╰╯]+/gu,"").slice(0,423));
			}
		};
		await preview();
		terminal.write("\x1b");
		await terminal.wait(()=>!terminal.normalized().includes("载入任务说明")&&!terminal.normalized().includes("回车前")&&!terminal.normalized().includes("验收项2")&&terminal.idle(),"终端取消已退出预览",13000);
		if(ctx.modelRequestCount()!==count||(await execution.read()).revision!==linked.revision)throw new Error("终端取消预览改变请求或版本");
		await preview();
		terminal.write("\r");
		await terminal.wait(()=>terminal.normalized().includes(task.title)&&terminal.normalized().includes("任务说明已载入编辑区")&&terminal.idle(),"真实输入区已有完整说明，等待用户回车",24000);
		if(ctx.modelRequestCount()!==count||(await execution.read()).revision!==linked.revision)throw new Error("终端交接未等用户手动发送");
		terminal.write("\r");
		try{
			await terminal.wait(()=>ctx.modelRequestCount()===count+1&&terminal.idle(),"终端普通输入接收且模拟回合结束",36000);
		}catch{
			const card=await execution.read();
			throw new Error("发件后核对 "+JSON.stringify({calls:ctx.modelRequestCount()-count,delta:card.revision-linked.revision,states:card.schemaVersion===2?card.runs.map(run=>run.state):[],message:terminal.normalized().replace(/[─█╭╮│╰╯]+/gu,"").slice(0,211)}));
		}
		let current=await execution.read();
		const timeout=Date.now()+14000;
		while(current.schemaVersion===2&&current.runs[0]?.state!=="finished"&&Date.now()<timeout){
			await Bun.sleep(125);
			current=await execution.read();
		}
		if(current.schemaVersion!==2||current.runs.length!==1||current.runs[0]?.state!=="finished"||current.runs[0].taskId!==row.id||current.runs[0].session.sessionId!==key.sessionId||current.revision!==linked.revision+3||ctx.modelRequestCount()!==count+1)
			throw new Error("终端回执身份或版本不符 · "+JSON.stringify({calls:ctx.modelRequestCount()-count,revision:current.revision-linked.revision,states:current.schemaVersion===2?current.runs.map(item=>item.state):[]}));
		pass("跨端: C-06 浏览器创建后由真实终端关联并执行","关联 1 版，取消与预览零写入，零请求，回车发送 1 次，准备、接收、结束各一版");
	}finally{await terminal.close();}
	await verifyReadOnlySession(cdp,ctx,execution,task,true);
}

async function verifyReworkScope(cdp:CdpSession,ctx:TaskBrowserContext,execution:ProjectExecution,task:{taskId:string;title:string}){
	const previous=await execution.read();
	const reviewed=previous.tasks.find(row=>row.id===task.taskId);
	const scope=reviewed?.reviews?.at(-1);
	if(previous.schemaVersion!==2||!scope||scope.criteriaIds.length!==13)throw new Error("受检任务缺少 13 个独立条件");
	const requests=ctx.modelRequestCount();
	await openTaskSurface(cdp);
	await cdp.evaluate('document.querySelector("#reload-project")?.click()');
	await cdp.waitFor('window.e2eResults.some(r=>r.commandId===window.e2eSent.filter(f=>f.command.type==="project.read").at(-1)?.command.commandId&&r.ok)',17000,"刷新本轮复审回执");
	if(!await cdp.evaluate<boolean>('!!document.querySelector("[data-finish-review]")')){
		await revealTaskInList(cdp,task.title);
		await openTaskDetail(cdp,task);
	}
	await cdp.waitFor('!!document.querySelector("[data-finish-review]")',15000,"回执结束后方可记录发现");
	const rows=await cdp.evaluate<number>(`(()=>{
		const form=document.querySelector("[data-finish-review]");
		form.closest("details").open=true;
		form.querySelector("[name=verdict]").value="changes";
		const add=form.querySelector("[data-add-finding]");
		for(let i=0;i<5;i++){
			add.click();
			const row=[...form.querySelectorAll("[data-finding]")].at(-1);
			if(!row)return -1;
			row.querySelector("[name=kind]").value=i<3?"existing":"new";
			if(i<3)row.querySelectorAll("[name=criterion]")[i].checked=true;
			for(const input of row.querySelectorAll("textarea"))input.value=input.name+" · 样本 "+(i+1);
			row.querySelector("[name=scope]").value="返工检查点 "+(i+1);
		}
		const total=form.querySelectorAll("[data-finding]").length;
		if(form.checkValidity())form.requestSubmit();else return -2;
		return total;
	})()`);
	if(rows!==5)throw new Error("复审表无法提交完整的五项发现 · "+rows);
	const commit=async(type:string)=>{
		await cdp.waitFor(`window.e2eResults.some(row=>row.commandId===window.e2eSent.find(frame=>frame.command.command?.type===${JSON.stringify(type)})?.command.commandId)`,20000,"宿主返回 "+type+" 结果");
		const result=await cdp.evaluate<{ok:boolean;message?:string}>(`window.e2eResults.find(row=>row.commandId===window.e2eSent.find(frame=>frame.command.command?.type===${JSON.stringify(type)})?.command.commandId)`);
		if(!result?.ok)throw new Error(type+" 拒绝 · "+result?.message);
	};
	await commit("finishReview");
	const saved=await execution.read();
	const round=saved.tasks.find(item=>item.id===task.taskId)?.reviews?.at(-1);
	if(!round||!("verdict" in round)||round.findings.length!==5||saved.revision!==previous.revision+1)throw new Error("复审缺少原发现项或多写版本");
	await cdp.waitFor('!!document.querySelector("[data-plan-rework]")',16000,"展示复审选项和来源");
	const preview=async(allowed:boolean)=>cdp.evaluate<string>(`(()=>{
		const form=document.querySelector("[data-plan-rework]");
		form.closest("details").open=true;
		const issues=form.querySelectorAll("[name=issue]");
		if(issues.length!==3)return "wrong-issue-count";
		for(const field of issues)field.checked=true;
		const discoveries=form.querySelectorAll("[data-discovery]");
		if(discoveries.length!==2)return "wrong-discoveries";
		discoveries[0].value="separate";
		discoveries[1].value="pending";
		let shown="";
		const previous=window.confirm;
		try{
			window.confirm=message=>{shown=message;return ${allowed}};
			form.requestSubmit();
			return shown;
		}finally{window.confirm=previous;}
	})()`);
	const shown=await preview(false);
	if(!shown?.includes(scope.targetSession.sessionId)||!["1","2","3"].every(id=>shown.includes("返工检查点 "+id))||["4","5"].some(id=>shown.includes("返工检查点 "+id))||requests!==ctx.modelRequestCount()||(await execution.read()).revision!==saved.revision)throw new Error("退回说明范围、目标或取消后记录错误 · "+shown?.slice(0,114));
	await preview(true);
	await commit("planRework");
	const after=await execution.read();
	const origin=after.tasks.find(row=>row.id===task.taskId);
	const plan=origin?.rework?.selection;
	const extra=after.tasks.filter(item=>!saved.tasks.some(original=>original.id===item.id));
	if(after.schemaVersion!==2||!plan||plan.findings.length!==3||plan.discoveries.map(row=>row.action).join(",")!=="separate,pending"||origin?.stage!=="queued"||origin.criteriaHistory?.at(-1)?.items.length!==13||extra.length!==1||extra[0].title!=="返工检查点 4"||after.revision!==saved.revision+1||after.runs.length!==previous.runs.length||requests!==ctx.modelRequestCount())throw new Error("返工、另立或待定范围写入与模拟计数不符");
	pass("浏览器: C-07 选择 3 项返工并单独处置 2 项新发现","13 条原条件，3 项选中，另立 1 项，待定 1 项。取消预览增量 0，结论、保存范围各增加 1 版，模型增量 0");
}

async function verifyEvidenceFreshness(cdp:CdpSession,ctx:TaskBrowserContext,execution:ProjectExecution,task:{taskId:string;title:string}){
	if(!ctx.fixtureHome||!verifyDeliveryOnly)throw new Error("需要当前启动的隔离项目与工作区");
	const previous=await execution.read();
	const row=previous.tasks.find(item=>item.id===task.taskId);
	const ids=row?.criteriaHistory?.at(-1)?.items;
	if(previous.schemaVersion!==2||!row?.number||ids?.length!==2)throw new Error("缺少两项初始验收条件");
	const requests=ctx.modelRequestCount();
	const localFile=path.join(ctx.workspace,"conditions-"+crypto.randomUUID()+".txt");
	await Bun.write(localFile,"甲");
	await clickTaskElement(cdp,{selectors:[`.chat [data-task-view="${task.taskId}"]`]},"从原执行进入核对条件");
	await cdp.waitFor('document.querySelectorAll("[data-task-detail] [data-check-criterion]").length===2',13000,"页面展示两项可分别核对的条件");
	const present=async(index:number,outcome:string,marker:string)=>{
		const count=await cdp.evaluate<number>('window.e2eSent.filter(frame=>frame.command.command?.type==="recordCheck").length');
		const registered=await cdp.evaluate<number>(`(()=>{
			const prompt=window.prompt;
			const input=[${JSON.stringify(outcome)},${JSON.stringify(marker)}];
			try{
				window.prompt=()=>input.shift()??null;
				document.querySelectorAll("[data-task-detail] [data-check-criterion]")[${index}]?.click();
				return input.length;
			}finally{window.prompt=prompt}
		})()`);
		if(registered!==0)throw new Error("录入检查结果未走原界面");
		await cdp.waitFor(`window.e2eResults.some(row=>row.commandId===window.e2eSent.filter(frame=>frame.command.command?.type==="recordCheck")[${count}]?.command.commandId&&row.ok)`,13000,"逐项记录来源");
	};
	const proof=async(expected:string[])=>{
		const labels=await cdp.evaluate<string[]>('[...document.querySelectorAll("[data-task-detail] [data-check-criterion]")].map(item=>item.closest("li")?.textContent.split("·")[1]?.trim().split(/\\s/u)[0]?.slice(0,3))');
		if(!labels||labels.length!==expected.length||!expected.every((name,index)=>labels[index].startsWith(name)))throw new Error("浏览器条件状态不匹配 · "+JSON.stringify(labels));
		const term=await startLocalProjectTerminal(ctx.fixtureHome!,ctx.workspace);
		try{
			term.write("/project T"+row.number+"\r");
			await term.wait(()=>term.output.includes("条件版本")&&expected.every(name=>term.normalized().includes(name)),"真实 TUI 按执行核对条件版本和逐项状态",25000);
			if(!term.normalized().includes("条件版本1")&&!term.normalized().includes("条件版本 1"))throw new Error("终端条件版本不同");
		}finally{await term.close();}
	};
	await present(0,"通过","输入与确认范围已核对");
	await present(1,"失败","取消时丢失已有内容");
	await proof(["通过","失败"]);
	const checked=await execution.read();
	if(checked.revision!==previous.revision+2||requests!==ctx.modelRequestCount())throw new Error("条件核对增加了请求或改写了其他证据");
	await Bun.write(localFile,"乙");
	await cdp.evaluate('document.querySelector("#reload-project")?.click()');
	await cdp.waitFor('document.querySelectorAll("[data-task-detail] [data-check-criterion]").length===2 && [...document.querySelectorAll("[data-task-detail] [data-check-criterion]")].every(item=>item.closest("li")?.textContent.includes("待复验"))',18000,"未提交的同字节替换使旧依据过期");
	await proof(["待复验","待复验"]);
	const after=await execution.read();
	if(checked.revision!==after.revision||ctx.modelRequestCount()!==requests||after.schemaVersion!==2||after.runs.length!==1||after.tasks.find(item=>item.id===row.id)?.checks?.length!==2)throw new Error("复验刷新导致记录变化或触发模型");
	pass("跨端: C-04 浏览器和终端使用同一执行版条件","同条件第 1 版，浏览器逐项记录通过和失败并在真实终端复核。同长中文文件替换后两端均为待复验，两次记录增加 2 版，查询调用 0，查询版本增量 0");
}

async function verifyReadOnlySession(cdp:CdpSession,ctx:TaskBrowserContext,execution:ProjectExecution,task:{taskId:string;title:string},viaTerminal=false){
	const calls=ctx.modelRequestCount();
	const before=await execution.read();
	if(before.schemaVersion!==2||before.runs[0]?.state!=="finished")throw new Error("未记录原会话的真实执行结束 · "+JSON.stringify(before.schemaVersion===2?before.runs.map(item=>item.state):[]));
	const original=before.runs[0];
	if(viaTerminal){
		await openTaskSurface(cdp);
		await cdp.evaluate('document.querySelector("#reload-project")?.click()');
		await cdp.waitFor('window.e2eResults.some(row=>row.commandId===window.e2eSent.filter(frame=>frame.command.type==="project.read").at(-1)?.command.commandId&&row.ok)',15000,"重新读取终端回执");
		await revealTaskInList(cdp,task.title);
		await openTaskDetail(cdp,task);
	}else await clickTaskElement(cdp,{selectors:[`.chat [data-task-view="${task.taskId}"]`]},"C-06 回到原任务");
	await cdp.waitFor('!!document.querySelector("[data-task-detail] [data-start-inspection]:not(:disabled)")',14000,"原实现结束后可创建独立复审");
	const result=await cdp.evaluate<string>(`(()=>{
		const old=window.confirm;
		let confirmation="";
		try {
			window.confirm=message=>{confirmation=message;return message.includes(${JSON.stringify(original.runId)})};
			document.querySelector("[data-start-inspection]")?.click();
			return confirmation;
		}finally{window.confirm=old}
	})()`);
	if(!result?.includes(original.session.sessionId))throw new Error("缺少原实现会话确认");
	await cdp.waitFor('window.e2eResults.some(row=>row.commandId===window.e2eSent.find(f=>f.command.reviewTask)?.command.commandId)',32000,"复审创建结果已返回");
	const reply=await cdp.evaluate<{ok:boolean;message?:string}>('window.e2eResults.find(row=>row.commandId===window.e2eSent.find(f=>f.command.reviewTask)?.command.commandId)');
	if(!reply?.ok)throw new Error("创建复审失败 · "+reply?.message);
	const board=await execution.read();
	const scope=board.tasks.find(item=>item.id===task.taskId)?.reviews?.at(-1);
	if(!scope||scope.reviewer.sessionId===original.session.sessionId||scope.inspectedRunId!==original.runId||board.schemaVersion!==2||board.runs.length!==1||ctx.modelRequestCount()!==calls)throw new Error("复审静默执行或覆盖原会话");
	pass("浏览器: C-06 独立复审准备","新会话绑定原执行，仅增加一版，模型请求增量 0");
	await cdp.waitFor('!!document.querySelector("#project-capsule:not(:disabled)") && !document.querySelector("#take-control")',14000,"新会话恢复控制权");
	if(!await cdp.evaluate<boolean>(tasksSurfaceExpression())){
		await clickTaskElement(cdp,{selectors:["#project-capsule"]},"回到项目任务查看新关联");
	}
	await cdp.waitFor('!!document.querySelector(".project-panel[data-main-view=tasks]")',12000,"核对独立会话归属");
	if(!await cdp.evaluate<boolean>('!!document.querySelector("[data-prepare-review]")')){
		await revealTaskInList(cdp,task.title);
		await openTaskDetail(cdp,{taskId:task.taskId,title:task.title});
	}
	await cdp.waitFor('!!document.querySelector("[data-prepare-review]")',15000,"核对目标复审会话");
	await clickTaskElement(cdp,{selectors:["[data-prepare-review]"]},"用户选择只读预览");
	try{
	await cdp.waitFor('!!document.querySelector("[data-task-draft-choice=prepared]")||!!document.querySelector("#draft")?.value.includes("inspection")',12000,"独立会话交接预览");
	}catch{
	const status=await cdp.evaluate<string>(`JSON.stringify({main:!!document.querySelector("#draft"),loaded:document.querySelector("#draft")?.value.length,requests:window.e2eSent.filter(row=>!!row.command.brief).length,refused:window.e2eResults.filter(item=>!item.ok).at(-1)?.message,preview:window.e2eSent.filter(row=>!!row.command.brief).at(-1)?.command?.brief?.session?.sessionId===${JSON.stringify(scope.reviewer.sessionId)},notice:document.querySelector(".notice-warning")?.textContent?.slice(0,130),hasTask:!!document.querySelector("[data-prepare-review]")})`);
	throw new Error("复审说明面板 · "+status);
	}
	if(await cdp.evaluate<boolean>('!!document.querySelector("[data-task-draft-choice=prepared]")'))await clickTaskElement(cdp,{selectors:["[data-task-draft-choice=prepared]"]},"载入复审说明，发送仍需确认");
	await cdp.waitFor(`document.querySelector("#draft")?.value.includes(${JSON.stringify(original.runId)}) && document.querySelector("#draft")?.value.includes(${JSON.stringify(scope.reviewer.sessionId)})`,12000,"说明指向原执行和复审目标");
	if(ctx.modelRequestCount()!==calls)throw new Error("复审预览已发送");
	await clickTaskElement(cdp,COMPOSER_SUBMIT_SPEC,"明确提交只读说明");
	await cdp.waitFor('window.e2eResults.some(row=>row.commandId===window.e2eSent.filter(frame=>frame.command.taskStart).at(-1)?.command.commandId && window.e2eSent.filter(frame=>frame.command.taskStart).length>0)',30000,"核对复审发送结果");
	const admitted=await cdp.evaluate<{ok:boolean;message?:string}>('window.e2eResults.find(row=>row.commandId===window.e2eSent.filter(frame=>frame.command.taskStart).at(-1)?.command.commandId)');
	if(!admitted?.ok)throw new Error("独立会话提交失败 · "+admitted?.message);
	await cdp.waitFor('document.querySelector("#draft")?.value==="" && !!document.querySelector(".session.active .status-idle")',24000,"独立执行端已空闲");
	let after=await execution.read();
	const deadline=Date.now()+12000;
	while(after.schemaVersion===2 && after.runs.at(-1)?.endedAt===null&&Date.now()<deadline){await Bun.sleep(125);after=await execution.read();}
	if(after.schemaVersion!==2||after.runs.length!==2||after.runs[1].role!=="review"||after.runs[1].session.sessionId!==scope.reviewer.sessionId||after.runs[1].state!=="finished"||after.tasks.find(t=>t.id===task.taskId)?.acceptances?.length||ctx.modelRequestCount()!==calls+(probeReviewTools?2:1))
		throw new Error("复审记录与独立会话、模拟请求数或人工签收边界不一致 · "+(ctx.modelRequestCount()-calls));
	if(verifyRework)await verifyReworkScope(cdp,ctx,execution,task);
	if(probeReviewTools){
		const tools=ctx.toolNamesAt?.(calls);
		if(!tools||tools.length||await Bun.file(path.join(ctx.workspace,blockedReviewPath)).exists())throw new Error("真实复审仍有开启工具或隔离文件发生写入 · "+String(tools?.length));
		pass("浏览器: C-06 复审模拟写入被执行端拒绝","新会话请求声明工具数 0，本地模拟端强行返回一次 write，工具结果返回后第二次生成结束，隔离文件未创建");
		return;
	}
	pass("浏览器: C-06 独立会话人工发送","已检查原执行与复审目标，预览零调用，手动发送增量 1，无自动验收");
}

async function verifyHostTaskDelivery(cdp: CdpSession, task: {taskId:string; title:string}, ctx:TaskBrowserContext) {
	if (!ctx.fixtureHome) throw new Error("缺少隔离主目录");
	const execution=await ProjectExecution.open(ctx.fixtureHome,ctx.workspace);
	const before=await execution.read();
	if(before.schemaVersion!==1) throw new Error("隔离样本应当从 v1 开始");
	await execution.enable(before.revision,{confirmed:true,compatibleWriters:true});
	const requests=ctx.modelRequestCount();
	await setTaskViewport(cdp,1440,900,"light",1);
	const opener=`.chat [data-task-view="${task.taskId}"]`;
	await clickTaskElement(cdp,{selectors:[opener]},"C-01 从原会话进入待发送任务");
	await cdp.waitFor(taskDetailExpression(task.title),10_000,"原任务可读");
	await cdp.evaluate('document.querySelector("#reload-project")?.closest("details")?.setAttribute("open","")');
	await clickTaskElement(cdp,{selectors:["#reload-project"]},"刷新隔离执行版本");
	await cdp.waitFor('!!document.querySelector("[data-task-detail] [data-task-primary]:not(:disabled)") && window.e2eResults.some(r=>r.commandId===window.e2eSent.filter(f=>f.command.type==="project.read").at(-1)?.command.commandId&&r.ok)',12_000,"隔离版读取已完成，可准备说明");
	await clickTaskElement(cdp,{selectors:["[data-task-detail] [data-task-primary]"]},"再次准备，等待人工选择");
	try{
	await cdp.waitFor('!!document.querySelector("[data-task-draft-choice=prepared]")', 10_000, "说明选择入口");
	}catch{
		const status=await cdp.evaluate<string>('JSON.stringify({briefReads:window.e2eSent.filter(x=>!!x.command.brief).length,dialog:!!document.querySelector(".task-draft-choice"),main:!!document.querySelector("#draft"),task:!!document.querySelector("[data-task-detail]"),hasDraft:!!document.querySelector("#draft")?.value.length,last:window.e2eResults.filter(x=>!x.ok).at(-1)?.code})');
		throw new Error("说明选择入口状态 "+status);
	}
	await clickTaskElement(cdp,{selectors:["[data-task-draft-choice=prepared]"]},"采用任务说明");
	await cdp.waitFor(`document.querySelector("#draft")?.value.includes(${JSON.stringify(task.title)})`,10_000,"编辑器已载入目标说明");
	if(ctx.modelRequestCount()!==requests)throw new Error("预览触发请求");
	if(verifyStopArchive){
		const draft=await cdp.evaluate<string>('document.querySelector("#draft")?.value');
		if(!draft)throw new Error("缺少原说明");
		await setDraftWithReceipt(cdp,draft+"\n"+stopPrompt);
	}
	await clickTaskElement(cdp,COMPOSER_SUBMIT_SPEC,"人工点击发送说明");
	await cdp.waitFor('typeof window.e2eReplayTask==="function"',10_000,"真实发送命令携带任务请求号");
	await cdp.waitFor('window.e2eResults.some(row=>row.commandId===window.e2eSent.find(f=>f.command.taskStart)?.command.commandId)',25_000,"宿主提供原请求的接收结果");
	const admission=await cdp.evaluate<{ok:boolean;code?:string;message?:string}>(`window.e2eResults.find(row=>row.commandId===window.e2eSent.find(f=>f.command.taskStart)?.command.commandId)`);
	if(!admission?.ok)throw new Error("发送入口拒绝 · "+admission?.code+" · "+admission?.message);
	if(verifyStopArchive)return verifyArchiveBeforeStop(cdp,ctx,execution,task,requests);
	await cdp.waitFor('document.querySelector("#draft")?.value==="" && document.querySelector(".session.active .status-idle")',25_000,"宿主接收并清空输入");
	let accepted=await execution.read();
	const turnDeadline=Date.now()+12000;
	while(accepted.schemaVersion===2&&accepted.runs[0]?.endedAt===null&&Date.now()<turnDeadline){
		await Bun.sleep(125);
		accepted=await execution.read();
	}
	if(accepted.schemaVersion!==2||accepted.runs.length!==1||accepted.runs[0].taskId!==task.taskId||accepted.runs[0].startedAt===null)throw new Error("执行记录未关联点击的任务");
	const replay=await cdp.evaluate<string>("window.e2eReplayTask()");
	await cdp.waitFor(`window.e2eResults.some(row=>row.commandId===${JSON.stringify(replay)} && !row.ok)`,20_000,"同一请求号跨命令重放被拒");
	const current=await execution.read();
	if(current.revision!==accepted.revision || ctx.modelRequestCount()-requests!==1)throw new Error("重放多次写入或执行");
	if(await cdp.evaluate<boolean>('window.e2eSent.some(frame=>frame.command?.type==="project.apply"&&frame.command.command.type==="stage")')) throw new Error("页面仍有重复阶段写入");
	pass("浏览器: C-01 工作台真实发送与跨命令重放", "同一请求两次到达，模拟请求 1、执行记录 1，重放版本增量 0");
	if(verifyDeliveryOnly){
	if(verifyEvidenceOnly)return verifyEvidenceFreshness(cdp,ctx,execution,task);
		await verifyReadOnlySession(cdp,ctx,execution,task);
	if(!verifyRework)await verifyManualRunRecovery(cdp,ctx,execution);
}

}

async function verifyWorkbenchTasks(
	cdp: CdpSession,
	tasks: TaskEvidence,
	ctx: TaskBrowserContext,
): Promise<void> {
	await installTaskHelpers(cdp);
	await cdp.waitFor(mainSessionExpression(), 15_000, "主会话输入框就绪");
	if (verifyDeliveryOnly) {
		await openTaskSurface(cdp);
		const task=await createTaskViaUi(cdp, "执行端确认同一请求");
		if(verifyTerminalCross)return exerciseTerminalHandoff(cdp,ctx,task);
		if(await openTaskDetail(cdp,task)==="not-opened")throw new Error("找不到待发送任务");
		await clickTaskElement(cdp,{selectors:["[data-task-detail] [data-action=link]"]},"关联当前会话但不开始");
		await cdp.waitFor('document.querySelector("[data-task-detail] [data-action=unlink]:not(:disabled)")', 10_000, "仓库已关联会话");
		await returnToMainSession(cdp);
		await setDraftWithReceipt(cdp,"本地原稿，预览时保留");
		await verifyHostTaskDelivery(cdp,task,ctx);
		return;
	}
	const runOptional = async (
		key: "b02" | "b03" | "b04" | "b05",
		label: string,
		check: () => Promise<{ status: "passed" | "boundary" | "failed"; detail: string }>,
	): Promise<void> => {
		try {
			const outcome = await check();
			tasks[key] = outcome;
			tasks.coverage[key.toUpperCase()] = outcome.status;
			if (outcome.status === "passed") pass(label, outcome.detail);
			else if (outcome.status === "boundary") {
				console.log(`BOUNDARY  ${label} — ${outcome.detail}`);
				tasks.boundaries.push({ name: label, detail: outcome.detail });
			} else fail(label, outcome.detail);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			tasks[key] = { status: "failed", detail };
			tasks.coverage[key.toUpperCase()] = "failed";
			fail(label, detail);
		}
	};
	const checkSharedControl = (task?: { taskId: string; title: string }) =>
		runOptional("b04", "浏览器: B-04 双窗口共享控制与单次审批", () => verifyTaskSharedControl(cdp, ctx, task));
	const initialRequests = ctx.modelRequestCount();
	const initialChatSubmits = await taskChatSubmitCount(cdp);
	const draftReceipt = await setDraftWithReceipt(cdp, taskDraftText);
	const activeSession =
		(await cdp.evaluate<string>(`document.querySelector(".session.active")?.dataset.session ?? ""`)) ?? "";
	pass("浏览器: 任务导航前保存主会话草稿", `revision=${draftReceipt.revision}`);

	await openTaskSurface(cdp);
	pass("浏览器: 真实 CDP 点击任务入口");
	const created = await createTaskViaUi(cdp);
	pass(
		"浏览器: 创建带长中文和路径的虚构任务",
		`${created.taskId || "无 data id"} · 字段 ${created.filled.join("/") || "标题"}`,
	);
	const opened = await openTaskDetail(cdp, created);
	const colors = new Map<string, Set<string>>();
	if (opened === "not-opened") {
		fail("浏览器: 任务详情入口", "已找到刚保存的任务行，但没有从任务列表只读打开详情的入口");
		tasks.coverage.B06 = "partial";
		tasks.boundaries.push({ name: "B-06", detail: "仅测任务列表与会话，未覆盖详情与编辑页。" });
		await verifyTaskViewports(cdp, tasks, "tasks", ctx, colors);
		await setTaskViewport(cdp, 1440, 900, "light", 1);
		await captureTaskScreenshot(cdp, tasks, ctx, "tasks-list-1440-light-100.png");
		await setTaskViewport(cdp, 390, 900, "dark", 1);
		await captureTaskScreenshot(cdp, tasks, ctx, "tasks-list-390-dark-100.png");
		await setTaskViewport(cdp, 1024, 900, "light", 2);
		await captureTaskScreenshot(cdp, tasks, ctx, "tasks-list-1024-light-200.png");
		await setTaskViewport(cdp, 1440, 900, "light", 1);
		await returnToMainSession(cdp);
		await verifyTaskViewports(cdp, tasks, "session", ctx, colors);
		await setTaskViewport(cdp, 390, 900, "dark", 1);
		await captureTaskScreenshot(cdp, tasks, ctx, "session-390-dark-100.png");
		await setTaskViewport(cdp, 1440, 900, "light", 1);
		await captureTaskScreenshot(cdp, tasks, ctx, "session-1440-light-100.png");
		await cdp.waitFor(
			`document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(activeSession)}
				&& document.querySelector("#draft")?.value === ${JSON.stringify(taskDraftText)}`,
			10_000,
			"列表返回后原会话与草稿保持",
		);
		if (ctx.modelRequestCount() !== initialRequests || (await taskChatSubmitCount(cdp)) !== initialChatSubmits)
			throw new Error("导航任务列表触发了模型请求或聊天发送");
		pass("浏览器: 任务列表返回保留草稿与原会话，未发送聊天或模型请求");
		await checkSharedControl();
		return;
	}
	await cdp.waitFor(taskDetailExpression(created.title), 15_000, "任务详情显示完整标题");
	const detailVisible = await cdp.evaluate<boolean>(`(() => {
		const body = document.body.textContent ?? "";
		return body.includes(${JSON.stringify(created.title)}) && body.includes(${JSON.stringify(taskPathSnippet)});
	})()`);
	if (!detailVisible) throw new Error("任务详情未显示完整长标题和路径");
	pass("浏览器: 任务详情可读长中文标题与路径", opened);
	if (ctx.modelRequestCount() !== initialRequests || (await taskChatSubmitCount(cdp)) !== initialChatSubmits)
		throw new Error("创建/查看任务触发了模型请求或聊天发送");
	pass("浏览器: 创建与查看任务无模型请求、未发送聊天");

	await verifyTaskViewports(cdp, tasks, "tasks", ctx, colors);
	await setTaskViewport(cdp, 1440, 900, "light", 1);
	await captureTaskScreenshot(cdp, tasks, ctx, "tasks-detail-1440-light-100.png");
	await setTaskViewport(cdp, 390, 900, "dark", 1);
	await captureTaskScreenshot(cdp, tasks, ctx, "tasks-detail-390-dark-100.png");
	await setTaskViewport(cdp, 1024, 900, "light", 2);
	await captureTaskScreenshot(cdp, tasks, ctx, "tasks-detail-1024-light-200.png");
	await setTaskViewport(cdp, 1440, 900, "light", 1);
	const editSpec={ selectors: ["[data-task-detail] [data-action=edit]"] };
	await verifyKeyboardReach(cdp, editSpec, "进入编辑");
	await pressKey(cdp, "Enter","Enter",13);
	await cdp.waitFor('document.querySelector("#task-form-title")', 10_000, "进入任务编辑");
	await verifyTaskViewports(cdp, tasks, "edit", ctx, colors);
	await setTaskViewport(cdp, 390, 640, "dark", 1);
	await captureTaskScreenshot(cdp, tasks, ctx, "tasks-edit-390-dark-100.png");
	await clickTaskElement(cdp, { selectors: ["#cancel-task-form"] }, "取消编辑回到详情");
	await cdp.waitFor(taskDetailExpression(created.title), 10_000, "取消后仍在原详情");
	await setTaskViewport(cdp, 1440, 900, "light", 1);
	await verifyKeyboardReach(cdp, TASK_BACK_REACHABLE_SPEC, "任务返回");

	for (const scheme of taskThemes) {
		const values = [...(colors.get(scheme) ?? [])].filter(Boolean);
		if (!values.length) {
			fail("浏览器: 明暗主题面板配色", `未观察到 ${scheme} 背景`);
			continue;
		}
		pass(`浏览器: ${scheme} 主题面板配色`, values[0]);
	}
	const lightColors = [...(colors.get("light") ?? [])].filter(Boolean);
	const darkColors = [...(colors.get("dark") ?? [])].filter(Boolean);
	if (!lightColors.length || !darkColors.length || lightColors.every(value => darkColors.includes(value))) {
		fail("浏览器: 明暗主题切换", `明暗面板背景未区分：${lightColors.join("/")} → ${darkColors.join("/")}`);
	} else {
		pass("浏览器: 明暗主题切换", `${lightColors[0]} → ${darkColors[0]}`);
	}

	await returnToMainSession(cdp);
	await cdp.waitFor(mainSessionExpression(), 10_000, "任务详情返回主会话");
	await cdp.waitFor(
		`document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(activeSession)}
			&& document.querySelector("#draft")?.value === ${JSON.stringify(taskDraftText)}`,
		10_000,
		"返回后活动会话与草稿保持",
	);
	if (ctx.modelRequestCount() !== initialRequests || (await taskChatSubmitCount(cdp)) !== initialChatSubmits)
		throw new Error("返回主会话触发了模型请求或聊天发送");
	pass("浏览器: 任务详情返回主会话保留会话与草稿", `草稿 ${taskDraftText}`);

	await verifyTaskViewports(cdp, tasks, "session", ctx, colors);
	await setTaskViewport(cdp, 1440, 900, "light", 1);
	await captureTaskScreenshot(cdp, tasks, ctx, "session-1440-light-100.png");
	await setTaskViewport(cdp, 390, 900, "dark", 1);
	await captureTaskScreenshot(cdp, tasks, ctx, "session-390-dark-100.png");
	await setTaskViewport(cdp, 1440, 900, "light", 1);

	const entry = await openTaskSurface(cdp);
	const reopened = await openTaskDetail(cdp, created);
	if (reopened === "not-opened") throw new Error("Esc 检查前无法再次打开任务详情");
	await pressKey(cdp, "Escape", "Escape", 27);
	await Bun.sleep(250);
	if (await cdp.evaluate<boolean>(tasksSurfaceExpression())) {
		await pressKey(cdp, "Escape", "Escape", 27);
		await Bun.sleep(250);
	}
	await cdp.waitFor(mainSessionExpression(), 10_000, "Esc 从任务返回主会话");
	const focusResult = (await cdp.evaluate<{ ok: boolean; detail: string }>(`(() => {
		const h = window.__z9tTasks;
		const active = document.activeElement;
		if (!(active instanceof HTMLElement)) return { ok: false, detail: "焦点不在元素上" };
		const openerId = ${JSON.stringify(entry.id)};
		if (openerId) {
			const target = document.getElementById(openerId);
			if (target && active === target) return { ok: true, detail: "焦点回到 " + openerId };
		}
		const activeLabel = h.norm(active.getAttribute("aria-label") || active.getAttribute("title") || active.textContent);
		if (${JSON.stringify(entry.label)} && activeLabel === ${JSON.stringify(entry.label)})
			return { ok: true, detail: "焦点回到 " + activeLabel };
		const scope = active.closest("nav,[role='navigation'],header,[role='banner']");
		if (scope && (activeLabel.includes("任务") || activeLabel.includes("项目") || activeLabel.includes("会话")))
			return { ok: true, detail: "焦点回到导航 " + activeLabel };
		return { ok: false, detail: "当前焦点：" + activeLabel + " #" + active.id };
	})()`)) ?? { ok: false, detail: "未读取到焦点状态" };
	if (!focusResult.ok) throw new Error(`Esc 返回后焦点异常：${focusResult.detail}`);
	await cdp.waitFor(
		`document.querySelector(".session.active")?.dataset.session === ${JSON.stringify(activeSession)}
			&& document.querySelector("#draft")?.value === ${JSON.stringify(taskDraftText)}`,
		10_000,
		"Esc 返回后草稿保持",
	);
	if (ctx.modelRequestCount() !== initialRequests || (await taskChatSubmitCount(cdp)) !== initialChatSubmits)
		throw new Error("Esc 返回触发了模型请求或聊天发送");
	pass("浏览器: Esc 从任务返回主会话并恢复焦点", focusResult.detail);
	pass("浏览器: 任务导航全流程无模型请求、未发送聊天");

	await checkSharedControl(created);
	await runOptional("b02", "浏览器: B-02 添加片段、只读来源与返回", () => verifyTaskFragments(cdp, created, ctx));

	if (tasks.b02.status === "passed") {
		await runOptional("b05", "浏览器: B-05 同会话多任务只读往返", () => verifyTaskReadOnlyRoundtrip(cdp, created, ctx));
		if (tasks.b05.status === "passed") {
			await runOptional("b03", "浏览器: B-03 开始任务切换两版再取消", () => verifyTaskDraftSwitch(cdp, created, ctx));
		}
	}
	tasks.coverage.B06 = "executed";
	for (const [name, detail] of [
		["B-01", "--tasks 模式不覆盖关闭集成/重启后的普通会话与侧聊回归，需由完整 GUI/TUI 验收。"],
		["B-06", "仅用 CDP 模拟有效 CSS 视口、明暗偏好与设备缩放；未测真实设备/浏览器 UI 缩放，不代替真实终端。"],
		["B-07", "未运行真实终端 120×32 等尺寸矩阵。"],
		["B-08", "未运行 /todo 与 /project 的关闭/损坏任务文件场景。"],
	] as const) {
		tasks.boundaries.push({ name, detail });
	}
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

// Compare against the transcript at submission, including earlier runs of the same fixture.
const toolReplyCount = `[...document.querySelectorAll(".chat .role-assistant .entry-text")]
	.filter(entry => entry.textContent.includes("TOOL_INSERTION_DONE")).length`;
const captureToolBaseline = `
	window.__zuiToolEventCursor = window.e2eEvents.at(-1)?.seq ?? 0;
	window.__zuiToolRowsBefore = document.querySelectorAll(".tool-row").length;
	window.__zuiToolDoneBefore = ${toolReplyCount};`;
const newToolReply = `(${toolReplyCount} > window.__zuiToolDoneBefore)`;
const toolTurnVisible = `document.querySelectorAll(".tool-row").length > window.__zuiToolRowsBefore && ${newToolReply}`;
const toolArrived = `window.e2eEvents.some(event =>
		event.seq > window.__zuiToolEventCursor
		&& event.type === "transcript.append"
		&& event.payload?.entries?.some(entry =>
			entry.role === "tool" && entry.tool?.name === "read" && entry.tool.status === "succeeded"),
	)`;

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
		${captureToolBaseline}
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
	await cdp.mouseDrag(titleGeometry.titleStart, titleGeometry.titleOutside);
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
	await cdp.mouseDrag(drag.start, drag.target);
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
			toolEventObserved: ${toolArrived},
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
	await cdp.waitFor(toolArrived, 30_000, "浏览器实际收到本轮工具结果协议事件");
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
			return ${toolTurnVisible}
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
	const narrowCard = `[...document.querySelectorAll(".zui-card")].find(item =>
		item.querySelector(".zui-card-title")?.textContent === "窄屏测试")`;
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
				const card = ${narrowCard};
				if (!card) return undefined;
				const style = getComputedStyle(card);
				return { content: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
			})()`);
			if (!widths) throw new Error("窄屏测试卡片未挂载");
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
	const issuesFor = (
		measurements: Record<string, unknown>[],
		target: number,
		viewport: number,
		checkWidth = true,
	): string[] => {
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
		for (const [title, expectedCard] of Object.entries(expected)) {
			const matches = measurements.filter(item => item.title === title);
			if (matches.length !== 1) {
				issues.push(`${viewport}px 视口/${title}: 预期 1 张，实测 ${matches.length} 张`);
				continue;
			}
			const raw = matches[0]!;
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
			if (checkWidth && Math.abs(item.card.contentWidth - target) > 2)
				issues.push(`${prefix}: 实际消息内容宽度 ${Math.round(item.card.contentWidth)} 未达到 ${target}`);
			if (item.chart && item.chart.scrollWidth > item.chart.clientWidth + 1)
				issues.push(`${prefix}: 图表横向溢出 ${item.chart.scrollWidth}>${item.chart.clientWidth}`);
			const overlap = (
				a: { left: number; right: number; top: number; bottom: number },
				b: { left: number; right: number; top: number; bottom: number },
			) =>
				Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
				Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
			if (!item.chart || !item.entry || !item.transcript || !item.chat) issues.push(`${prefix}: 图表或消息区域缺失`);
			if (item.rows.length !== expectedCard.labels.length)
				issues.push(`${prefix}: 应有 ${expectedCard.labels.length} 行，实际 ${item.rows.length} 行`);
			if (!item.unit) issues.push(`${prefix}: 缺少单位说明`);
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
				if (row.text.label !== expectedCard.labels[index])
					issues.push(`${prefix} ${label}: 标签文本不完整 ${JSON.stringify(row.text.label)}`);
				if (row.text.value !== expectedCard.values[index])
					issues.push(`${prefix} ${label}: 数值文本不完整 ${JSON.stringify(row.text.value)}`);
			}
			if (item.unit) {
				if (item.unit.text !== expectedCard.unit)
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
						const card = ${narrowCard};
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
			const card = ${narrowCard};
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
				const card = ${narrowCard};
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
				const card = ${narrowCard};
				card?.querySelector(".zui-menu-summary")?.click();
			})()`);
			await cdp.waitFor(
				`(() => {
					const card = ${narrowCard};
					return card?.querySelector("details.zui-menu")?.hasAttribute("open") === true;
				})()`,
				5_000,
				"窄屏图表菜单展开",
			);
			const panel = (await cdp.evaluate<Record<string, unknown>>(`(() => {
				const card = ${narrowCard};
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
				const card = ${narrowCard};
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
			const issues = issuesFor(measurements, 640, 1280, false);
			summary.checks++;
			summary.measurements.push({ key: `zoom200-${theme}`, theme, viewport: 1280, zoom: 2, issues });
			for (let attempt = 0; attempt < 5; attempt++) {
				const positioned = await cdp.evaluate(`(() => {
					const card = ${narrowCard};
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
		${captureToolBaseline}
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
	await cdp.waitFor(toolArrived, 30_000, "模拟拖动松手前收到本轮工具结果");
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
		duringDrag.toolRows !== duringDrag.rowsBefore ||
		duringDrag.metric !== "100" ||
		Number(duringDrag.sliderValue) !== 5000
	)
		throw new Error(`拖动期间卡片节点或状态被替换：${JSON.stringify(duringDrag)}`);
	await cdp.evaluate(`window.__zuiToolCard.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))`);
	await cdp.waitFor(
		`(() => {
			return ${toolTurnVisible}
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
		${captureToolBaseline}
	})()`);
	// No second reply yet. A check accepting any historical marker would pass here.
	if (!(await cdp.evaluate<boolean>(`window.__zuiToolDoneBefore > 0 && !${newToolReply}`)))
		throw new Error("上一轮工具回复被误判为本轮完成，或历史回复缺失");
	pass("浏览器: 只有历史工具回复时不会误判本轮完成");
	await cdp.evaluate(`(() => {
		const draft = document.querySelector("#draft");
		draft.value = ${JSON.stringify(intelligentUiToolPrompt)};
		draft.dispatchEvent(new Event("input", { bubbles: true }));
		document.querySelector("#composer").requestSubmit();
	})()`);
	await cdp.waitFor(
		`(() => {
			return ${toolTurnVisible}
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

async function walkAgentJourney(
	cdp: CdpSession,
	dir: string,
	workspace: string,
	requests: () => number,
	model: Pick<LocalModel, "failModel" | "recoverModel">,
) {
	const capture = async (name: string) => {
		await fs.mkdir(dir, { recursive: true });
		const shot = await cdp.call<{ data: string }>("Page.captureScreenshot", { format: "png" });
		await Bun.write(path.join(dir, name + ".png"), Buffer.from(shot.data, "base64"));
		const facts = await cdp.evaluate<string>(`(()=>{
			const visible=el=>el.getClientRects().length>0&&getComputedStyle(el).visibility!=="hidden";
			const links=[...document.querySelectorAll("button,input,select,textarea,[role=button]")].filter(visible).map(el=>{
				const box=el.getBoundingClientRect();const x=box.x+box.width/2;const y=box.y+box.height/2;
				const hit=document.elementFromPoint(x,y);
				return {id:el.id||el.dataset.starter||el.dataset.decision||el.getAttribute("aria-label")||el.title||el.innerText?.slice(0,20),
					enabled:!el.disabled,label:el.innerText?.trim().slice(0,39),x:Math.round(box.left),right:Math.round(box.right),y:Math.round(box.top),point:hit===el||el.contains(hit)||!!hit?.contains(el)};
			});
			const strip=document.querySelector(".runtime-strip-row");
const recovery=document.querySelector(".entry-recovery");
return JSON.stringify({usage:[strip?.clientWidth,strip?.scrollWidth],recovery:recovery?.innerText.slice(0,240),width:innerWidth,height:innerHeight,scrollWidth:document.documentElement.scrollWidth,focus:document.activeElement?.id,draft:document.querySelector("#draft")?.value.length??0,links:links.slice(0,120)});
		})()`);
		await Bun.write(
			path.join(dir, name + ".json"),
			JSON.stringify({ requests: requests(), screen: JSON.parse(facts ?? "{}") }, null, 2),
		);
	};
	await installTaskHelpers(cdp);
	await cdp.waitFor(
		'!!document.querySelector("#draft:enabled")&&!!document.querySelector("[data-starter]:enabled")',
		18000,
		"隔离工作台首次可填写说明",
	);
	const base = requests();
	await setTaskViewport(cdp, 1366, 845, "light", 1);
	await cdp.evaluate(`(() => {
const original=window.fetch;
window.journeyActions=[];
window.fetch=(url,options)=>{
if(url==="/api/connections")window.journeyActions.push(JSON.parse(options.body).action);
return original.call(window,url,options);
};
})()`);
	await capture("01-start-wide");
	const click = (selector: string, label: string) => clickTaskElement(cdp, { selectors: [selector] }, label);
	await click("[data-panel=runtime]", "打开设置");
	await click("#settings-connections", "检查模型服务");
	await click("[data-add-connection]", "首次填写连接");
	await cdp.waitFor('document.querySelector("#connection-editor [name=key]:enabled")', 12500, "连接表单已打开");
	await cdp.evaluate(`(() => {
const field=document.querySelector("#connection-editor [name=key]");
field.value="journey-fixture";
field.dispatchEvent(new Event("input",{bubbles:true}));
})()`);
	await capture("01a-setup");
	await click("#connection-editor [data-back]", "取消未完成配置");
	await click(".connection-dialog [data-close]", "关闭模型服务");
	await click("#close-panel", "回到会话");
	if (
		requests() !== base ||
		(await cdp.evaluate<boolean>(
			'!window.journeyActions.includes("read") || window.journeyActions.some(action=>action!=="read")',
		))
	)
		throw new Error("查看连接或取消表单时出现写入或模型请求");
	pass("真实 Edge: 新建连接时取消", "填写隔离名称后取消，没有保存连接或触发推理");

	await setTaskViewport(cdp, 390, 844, "dark", 1);
	await capture("02-start-narrow");
	await clickTaskElement(cdp, { selectors: ["#choose-model"] }, "新手从主输入区选择模型");
	await cdp.waitFor('!!document.querySelector("#model-picker")', 14000, "展示模型切换入口");
	await capture("03-model-narrow");
	await cdp.waitFor(
		'document.querySelector("#model-options [data-model-index]")?.getClientRects().length',
		14000,
		"已列出本地连接",
	);

	await pressKey(cdp, "Escape", "Escape", 27);
	await Bun.sleep(380);
	if (await cdp.evaluate<boolean>('!!document.querySelector("#model-picker")?.getClientRects().length')) {
		await capture("03-after-escape");
		await clickTaskElement(cdp, { selectors: ["#close-model-picker"] }, "关闭模型列表");
	}
	await cdp.waitFor('!document.querySelector("#model-picker")?.getClientRects().length', 13000, "返回工作台草稿");
	await clickTaskElement(cdp, { selectors: ["[data-starter=project]"] }, "载入只读项目说明");
	await cdp.waitFor('!!document.querySelector("#draft")?.value.trim()', 15500, "用户可检查编辑区中的说明");
	if (requests() !== base) throw new Error("查看模型或准备说明触发模型请求");
	await capture("04-first-draft");
	pass("真实 Edge: 首次使用与选择模型", "桌面和 390px 核对主输入区，取消切换并载入说明，模型增量 0");
	await setDraftWithReceipt(cdp, taskApproval.prompt);
	await clickTaskElement(cdp, COMPOSER_SUBMIT_SPEC, "用户明确发送审批模拟请求");
	await cdp.waitFor(`Boolean(${tasksFind(APPROVAL_DENY_SPEC)})`, 35000, "隔离写入停在人工审批");
	await capture("05-approval-narrow");
	await setTaskViewport(cdp, 1366, 845, "light", 1);
	await capture("06-approval-wide");
	if (requests() !== base + 1 || (await Bun.file(path.join(workspace, taskApproval.file)).exists()))
		throw new Error("人工作出决定前出现额外请求或写入");
	await clickTaskElement(cdp, APPROVAL_DENY_SPEC, "用户拒绝模拟写入");
	await cdp.waitFor(
		'document.querySelector(".session.active .status-idle") && !document.querySelector("[data-decision=deny]")',
		30000,
		"拒绝后主会话恢复空闲",
	);
	if ((await Bun.file(path.join(workspace, taskApproval.file)).exists()) || requests() !== base + 2)
		throw new Error("拒绝后发生额外调用或文件变更");
	await capture("07-declined");
	pass("真实 Edge: 人工拒绝与主会话恢复", "发送后 1 次本地模型请求，用户拒绝后模拟回合收尾 1 次，目标文件未写入");
	await verifyInterruptedReply(cdp);
	await capture("08-interrupted");
	await installTaskHelpers(cdp);
	const afterStop = requests();
	const active = 'document.querySelector(".session.active")?.dataset.session';
	const original = await cdp.evaluate<string>(active);
	if (!original) throw new Error("停止后缺少活动会话");
	const draft = "只留在原会话，尚未发送";
	await setDraftWithReceipt(cdp, draft);
	await clickTaskElement(cdp, { selectors: ["#new-session"] }, "另开会话核对草稿隔离");
	await cdp.waitFor(
		`${active} && ${active}!==${JSON.stringify(original)} && document.querySelector("#draft")?.value===""`,
		18000,
		"新会话输入为空",
	);
	const second = await cdp.evaluate<string>(active);
	if (!second) throw new Error("缺少第二条会话标识");
	const secondDraft = "留在第二条会话";
	await setDraftWithReceipt(cdp, secondDraft);
	await restoreSessionDraft(cdp, original, draft);
	if (requests() !== afterStop) throw new Error("切回草稿时发出了模型请求");
	await capture("09-draft-return");
	pass("真实 Edge: 两条会话草稿互不覆盖", "切回停止的会话后恢复第一份草稿，模型请求增量 0");
	const problems: string[] = [];
	if (
		!(await cdp.evaluate<boolean>(`(() => {
const panel=document.querySelector(".entry-recovery");
return panel?.querySelector("button")?.hasAttribute("data-recovery-retry") && !panel.innerText.includes("错误发生在响应阶段") && !panel.closest(".is-error") && !document.querySelector(".strip-failure");
})()`))
	)
		problems.push("主动停止后出现错误诊断，或继续操作排在诊断之后");
	await setTaskViewport(cdp, 390, 844, "dark", 1);
	await cdp.waitFor('document.querySelector(".runtime-strip-row") && innerWidth===390', 8000, "停止后返回窄屏");
	await capture("10-stopped-narrow");
	if (
		!(await cdp.evaluate<boolean>(`(() => {
const strip=document.querySelector(".runtime-strip-row");
return strip && strip.scrollWidth<=strip.clientWidth+1 && !!document.querySelector("#runtime-usage summary");
})()`))
	)
		problems.push("窄屏用量需要横向滚动");
	if (problems.length) throw new Error(problems.join(" / "));
	await clickTaskElement(cdp, { selectors: ["#runtime-usage summary"] }, "查看本会话用量与费用");
	await cdp.waitFor(
		'document.querySelector("#runtime-usage[open] #compact-context")?.getClientRects().length',
		10000,
		"展开用量后可手动整理上下文",
	);
	await capture("11-usage-open");
	await clickTaskElement(cdp, { selectors: ["#runtime-usage summary"] }, "收起本会话用量与费用");
	if (
		requests() !== afterStop ||
		!(await cdp.evaluate<boolean>(
			`document.querySelector("#draft")?.value===${JSON.stringify(draft)}&&!document.querySelector("#runtime-usage[open]")`,
		))
	)
		throw new Error("查看用量改变了草稿、折叠状态或发出了请求");
	pass("真实 Edge: 停止与窄屏用量", "继续操作优先，确认前未发送，390px 用量可就地展开，无横向滚动，草稿保留");

	await setTaskViewport(cdp, 1366, 845, "light", 1);
	await restoreSessionDraft(cdp, second, secondDraft);
	await setDraftWithReceipt(cdp, "GUI fixture: retry after fixture outage");
	model.failModel(401, "Invalid API key in isolated fixture");
	try {
		await clickTaskElement(cdp, COMPOSER_SUBMIT_SPEC, "手动发送到本地失败夹具");
		await cdp.waitFor(
			'!!document.querySelector(".entry-recovery, .strip-failure, .entry.is-error")',
			30000,
			"收到本地服务返回的模型错误",
		);
		await capture("12-credential-error");
		const diagnostic = await cdp.evaluate<string>(
			'JSON.stringify({error:document.querySelector(".entry-recovery")?.innerText.slice(0,160),badge:document.querySelector(".strip-failure")?.innerText,retry:!!document.querySelector(".entry-recovery [data-recovery-retry]:enabled"),status:document.querySelector(".session.active")?.innerText.slice(-50)})',
		);
		if (
			!(await cdp.evaluate<boolean>(
				'!!document.querySelector(".entry-recovery [data-recovery-history]:enabled") && !!document.querySelector(".entry-recovery [data-recovery-retry]:disabled") && !!document.querySelector(".strip-failure") && !!document.querySelector(".entry-recovery")?.textContent.includes("模型请求失败")',
			))
		)
			throw new Error("失败诊断或重试入口缺失 " + diagnostic + " 计数增量 " + (requests() - afterStop));
	} finally {
		model.recoverModel();
	}
	if (requests() !== afterStop + 1) throw new Error("认证失败触发额外请求");
	await click("[data-recovery-history]", "查看最近消息，核对是否送达");
	await cdp.waitFor(
		'!!document.querySelector(".entry-recovery [data-recovery-retry]:enabled")',
		12000,
		"核对后才开放重试",
	);
	if (requests() !== afterStop + 1) throw new Error("查看最近消息触发重试");
	await click("[data-recovery-retry]", "用户手动重试失败请求");
	await cdp.waitFor(
		'document.querySelector(".session.active .status-idle") && !document.querySelector(".strip-failure") && !document.querySelector(".entry-recovery") && !!document.querySelector(".role-assistant .entry-text")',
		30000,
		"模型恢复后手动重试并正常收尾",
	);
	if (requests() !== afterStop + 2) throw new Error("一次手动重试对应请求数异常");
	await capture("13-recovered");
	pass("真实 Edge: 认证失败与恢复", "隔离服务先返回 401，恢复服务前后各收到 1 次手动请求，恢复后清除失败状态");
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

async function restoreSessionDraft(cdp: CdpSession, session: string, text: string): Promise<void> {
	const active = `document.querySelector(".session.active")?.dataset.session`;
		await cdp.evaluate(`Array.from(document.querySelectorAll(".session"))
			.find(button => button.dataset.session === ${JSON.stringify(session)}).click()`);
		await cdp.waitFor(`document.querySelector("#preview-activate:not(:disabled)")`, 15_000, "等待只读预览");
		await cdp.evaluate(`document.querySelector("#preview-activate").click()`);
		await cdp.waitFor(
			`${active} === ${JSON.stringify(session)} && document.querySelector("#draft")?.value === ${JSON.stringify(text)}`,
			15_000,
			"等待目标会话恢复自己的草稿",
		);
	}

async function verifyDraftRecovery(cdp: CdpSession): Promise<void> {
	const active = `document.querySelector(".session.active")?.dataset.session`;
	const current = await cdp.evaluate<string>(active);
	const previous = await cdp.evaluate<string>(`window.fragmentSession`);
	if (!current || !previous || current === previous) throw new Error("草稿验收需要两个不同会话");
	const originalDraft = "GUI 验收：旧会话未发送草稿";
	const currentDraft = "GUI 验收：当前会话待发送草稿";
	const activate = (session: string, text: string) => restoreSessionDraft(cdp, session, text);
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

async function verifySideChatReply(cdp: CdpSession): Promise<void> {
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
}

async function verifySideChat(cdp: CdpSession): Promise<void> {
	await verifySideChatReply(cdp);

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
	stop: (preserveFixture?: boolean) => Promise<void>;
}

async function startInstance(modelConfig: Config, fixtureRoot?: string): Promise<WorkbenchInstance> {
	const root = fixtureRoot ?? (await fs.mkdtemp(path.join(os.tmpdir(), "gui-e2e-")));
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
	if (!fixtureRoot) await saveConfig(home, config);
	const errLog = path.join(root, "gui.stderr.log");
	await Bun.write(log, "");
	await Bun.write(errLog, "");
	const launchArgs = [
		"--no-env-file",
		launcher,
		"--gui",
		"--gui-port",
		"0",
		"--home",
		home,
		"--cwd",
		workspace,
	];
	const env = { ...process.env,PRODUCT_TEST_KEY: "local-fixture-key" };
	const child =
		process.platform === "win32"
			? // Launch the local Bun entrypoint directly on Windows: no Git Bash path or
				// shell escaping, and taskkill /T can reach the launcher's worker tree.
				Bun.spawn([process.execPath, ...launchArgs], {
					cwd: repo,
					env,
					stdin: "ignore",
					stdout: Bun.file(log),
					stderr: Bun.file(errLog),
				})
			: (() => {
					const bun = toPosix(process.execPath);
					const script = `exec '${bun}' --no-env-file '${toPosix(launcher)}' --gui --gui-port 0 --home '${toPosix(home)}' --cwd '${toPosix(workspace)}' > '${toPosix(log)}' 2>&1`;
					return Bun.spawn(["bash", "-c", script], {
						cwd: repo,
						env,
						stdin: "ignore",
						stdout: "ignore",
						stderr: "ignore",
					});
				})();
	const readLogs = async (): Promise<string> => {
		const out = await Bun.file(log)
			.text()
			.catch(() => "");
		const err = process.platform === "win32" ? await Bun.file(errLog).text().catch(() => "") : "";
		return [out, err].filter(Boolean).join("\n");
	};
	let stopping: Promise<void> | undefined;
	const stop = (preserveFixture = false): Promise<void> => {
		stopping ??= (async () => {
			try {
				if (child.exitCode === null) {
					// Windows needs taskkill for grandchildren. On Unix the launcher forwards SIGTERM.
					if (process.platform === "win32") killTree(child.pid);
					else child.kill("SIGTERM");
					await Promise.race([child.exited, Bun.sleep(3_000)]);
					if (child.exitCode === null) child.kill("SIGKILL");
				}
				await child.exited.catch(() => {});
				if (child.exitCode === null) throw new Error("隔离 GUI 实例在正常关停后仍在运行");
			} finally {
				if (!keep && !preserveFixture) await fs.rm(root, { recursive: true, force: true }).catch(() => {});
			}
		})();
		return stopping;
	};
	const deadline = Date.now() + stepTimeout;
	let url = "";
	try {
		while (Date.now() < deadline) {
			const text = await readLogs();
			const match = text.match(/^http:\/\/127\.0\.0\.1:\d+\/\r?$/m);
			if (match) {
				url = match[0].trim();
				break;
			}
			if (child.exitCode !== null) throw new Error(`launcher 提前退出：${text.slice(-1600)}`);
			await Bun.sleep(250);
		}
		if (!url) throw new Error(`等待 GUI URL 超时：${(await readLogs()).slice(-1600)}`);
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

type LocalModel = typeof model;
async function runWorkbench(modelConfig: Config, model: LocalModel): Promise<void> {
	let instance: WorkbenchInstance | undefined;
	let client: ProtoClient | undefined;
	try {
		if ((tasksOnly || tasksOff) && !browserPath)
			throw new Error("--tasks 模式需要设置 MY_AGENT_TEST_BROWSER 指向 Chromium 浏览器");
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
		if (sessionControlsOnly || dialogsOnly || tasksOnly || tasksOff || journeyOnly) {
			const outDir = reportPath ? path.dirname(reportPath) : os.tmpdir();
			const browser = await browserLeg(instance.url, outDir, instance.workspace, {
				...(tasksOnly || journeyOnly ? { modelRequestCount: () => model.requests.length,journeyModel:model,toolNamesAt: index=>model.requests[index]?.tools?.map(tool=>tool.function.name)??[],fixtureHome:instance.home } : {}),
				...(tasksOnly && reportPath ? { evidenceDir: path.dirname(reportPath) } : {}),
			});
			if (tasksOff && results.every(result => result.ok)) {
				const fixtureRoot = path.dirname(instance.workspace);
				await instance.stop(true);
				instance = await startInstance(modelConfig, fixtureRoot);
				pass("浏览器: 在同一隔离工作区和用户目录重启 GUI");
				const restarted = await browserLeg(instance.url, outDir, instance.workspace, { afterRestart: true });
				browser.steps.push(...restarted.steps);
			}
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
		if (probeReviewTools&&text?.includes("readOnly")&&text.includes("inspection")){
			return request.messages.at(-1)?.role==="tool"?{text:"只读执行端返回验证材料。"}:{call:{name:"write",arguments:{path:blockedReviewPath,content:"must remain absent"}}};
		}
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
