import { beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { browserScript } from "./gui-browser-bundle";
import { runInNewContext } from "node:vm";
import {
	type CommandResult,
	type GuiCommand,
	type GuiEvent,
	type GuiSnapshot,
	type JobSummary,
	type ProjectSnapshotWire,
	type TranscriptEntry,
	type WorkspaceUiStateWire,
	parseGuiCommand,
} from "@z9t/workflow-ui-protocol";
import {
	parseHTML,
	type HTMLButtonElement,
	type HTMLElement,
	type HTMLInputElement,
	type HTMLSelectElement,
	type HTMLTextAreaElement,
} from "linkedom";

const session = { presetId: "fixture", sessionId: "session" };
type TestKey = {
	key: string;
	ctrlKey?: boolean;
	metaKey?: boolean;
	shiftKey?: boolean;
	isComposing?: boolean;
	repeat?: boolean;
	keyCode?: number;
};
const scope = { kind: "runtime", projectId: "project", generation: 1, ...session } as const;
const job: JobSummary = { id: "job", command: "fixture job", status: "running", startedAt: 1 };
const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "epoch",
	cursor: 1,
	workspace: {
		projectId: scope.projectId,
		cwd: "/fixture",
		sessions: [],
		presets: [],
		resources: [],
		tracesEnabled: false,
	},
	runtime: { scope, session, status: "running", permissions: "manual", plan: false, jobs: [job] },
	pending: [{ requestId: "question", kind: "question", title: "问题", scope, createdAt: 1 }],
};

let script: string;
let html: string;
const imageModel = {
	key: "fixture/vision",
	provider: "fixture",
	id: "vision",
	label: "Vision",
	configured: true,
	supportsImages: true,
};
const imageSnapshot: GuiSnapshot = {
	...snapshot,
	workspace: { ...snapshot.workspace, models: [imageModel] },
	runtime: { ...snapshot.runtime!, model: { key: imageModel.key, provider: "fixture", id: "vision" }, status: "idle", jobs: [] },
};
beforeAll(async () => {
	html = await Bun.file(resolve(import.meta.dir, "../../workflow-web/index.html")).text();
	script = await browserScript("main");
});

async function workbench(
	storage = new Map<string, string>(),
	initial: GuiSnapshot = snapshot,
	options: { narrow?: boolean; trackFocus?: boolean } = {},
) {
	const { window, document } = parseHTML(html);
	const matchMedia = (query: string) => ({
		matches: options.narrow === true,
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	});
	(window as unknown as { matchMedia: typeof matchMedia }).matchMedia = matchMedia;
	const commands: GuiCommand[] = [];
	const answers: unknown[] = [];
	const resumes: { cursor: number; epoch?: string }[] = [];
	const timers = new Map<() => void, number>();
	let socket: TestSocket;
	let connected = Promise.withResolvers<void>();
	let seq = 0;
	class TestSocket {
		static OPEN = 1;
		readyState = 1;
		onclose?: (event: { code: number }) => void;
		onmessage?: (event: { data: string }) => void;

		constructor() {
			socket = this;
			connected.resolve();
		}

		send(data: string) {
			const frame = JSON.parse(data) as { command?: GuiCommand; type?: string; cursor: number; epoch?: string };
			if (frame.command) commands.push(frame.command);
			if (frame.type === "answer") answers.push(frame);
			if (frame.type === "resume") resumes.push({ cursor: frame.cursor, epoch: frame.epoch });
		}

		receive(frame: unknown) {
			this.onmessage?.({ data: JSON.stringify(frame) });
		}
	}

	// linkedom implements no focus manager, so record focus targets explicitly.
	// This lets the question card's "focus the input when it appears" behavior
	// stay covered by a DOM-level regression test.
	const focused: string[] = [];
	let active: HTMLElement | undefined;
	if (options.trackFocus)
		Object.defineProperty(document, "activeElement", {
			get: () => (active?.isConnected ? active : document.body),
		});
	const clipboard: string[] = [];
	const copied: string[] = [];
	const blobs: Blob[] = [];
	class FixtureURL extends URL {
		static override createObjectURL(blob: Blob): `blob:${string}` {
			blobs.push(blob);
			return "blob:fixture";
		}
		static override revokeObjectURL(): void {}
	}
	const htmlPrototype = window.HTMLElement?.prototype as { focus?: (this: HTMLElement) => void } | undefined;
	if (htmlPrototype)
		htmlPrototype.focus = function (this: HTMLElement) {
			active = this;
			focused.push(this.id);
		};
	// Linkedom has no text selection API for the composer textarea.
	Object.defineProperty(window.HTMLTextAreaElement.prototype, "setSelectionRange", {
		value: () => {},
		configurable: true,
	});

	runInNewContext(script, {
		module: { exports: {} },
		window,
		document,
		Element: window.Element,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		WebSocket: TestSocket,
		location: { host: "127.0.0.1" },
		navigator: {
			clipboard: {
				writeText: (text: string) => {
					copied.push(text);
					clipboard.push(text);
					return Promise.resolve();
				},
			},
		},
		fetch: (url: string) => {
			if (url !== "/api/session") throw new Error(`Unexpected test request: ${url}`);
			return Promise.resolve(Response.json({ token: "fixture-token" }));
		},
		sessionStorage: {
			get length() {
				return storage.size;
			},
			key: (index: number) => [...storage.keys()][index] ?? null,
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
			removeItem: (key: string) => storage.delete(key),
		},
		Blob,
		crypto,
		btoa: (value: string) => Buffer.from(value, "binary").toString("base64"),
		atob: (value: string) => Buffer.from(value, "base64").toString("binary"),
		URL: FixtureURL,
		CSS: { escape: (value: string) => value },
		setTimeout: (callback: () => void, delay: number) => {
			timers.set(callback, delay);
			return callback;
		},
		clearTimeout: (callback: () => void) => timers.delete(callback),
	});

	function emit<T extends GuiEvent["type"]>(
		type: T,
		payload: Extract<GuiEvent, { type: T }>["payload"],
		cursor = ++seq,
	) {
		socket.receive({
			type: "event",
			event: { v: 1, serverEpoch: "epoch", seq: cursor, target: scope, type, payload },
		});
	}

	function select<T = HTMLElement>(selector: string): T {
		const element = document.querySelector(selector) as T | null;
		if (!element) throw new Error(`找不到 ${selector}`);
		return element;
	}

	await connected.promise;
	emit("snapshot", initial);
	return {
		commands,
		answers,
		resumes,
		focused,
		clipboard,
		copied,
		blobs,
		document,
		window,
		emit,
		select,
		control: (control: boolean) => socket.receive({ type: "hello", control }),
		reply: (result: CommandResult) => socket.receive({ type: "result", result }),
		reject: (commandId: string) =>
			socket.receive({ type: "error", commandId, code: "read_only", message: "只读窗口" }),
		error: (code: string, message: string) => socket.receive({ type: "error", code, message }),
		runTimer: (delay: number) => {
			const timer = [...timers].find(([, scheduled]) => scheduled === delay)?.[0];
			if (!timer) throw new Error(`找不到计时器 ${delay}`);
			timers.delete(timer);
			timer();
		},
		disconnect: () => {
			socket.readyState = 3;
			socket.onclose?.({ code: 1006 });
		},
		reconnect: async () => {
			const timer = [...timers].find(([, delay]) => delay === 800)?.[0];
			if (!timer) throw new Error("找不到重连计时器");
			timers.delete(timer);
			connected = Promise.withResolvers<void>();
			timer();
			await connected.promise;
			emit("snapshot", { ...initial, cursor: seq + 1 });
		},
		dispatch: (element: HTMLElement, event: string) =>
			element.dispatchEvent(new window.Event(event, { bubbles: true, cancelable: true })),
		keydown: (element: HTMLElement, options: TestKey) => {
			const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), options);
			element.dispatchEvent(event);
			return event;
		},
		windowKeydown: (options: TestKey) => {
			const event = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), options);
			window.dispatchEvent(event);
			return event;
		},
	};
}

/** A PNG-looking File whose bytes resolve only when the test says so. */
function deferredImageFile(name: string, byte: number, size = 68) {
	const bytes = Promise.withResolvers<ArrayBuffer>();
	return {
		file: {
			name,
			type: "image/png",
			size,
			arrayBuffer: () => bytes.promise,
		} as unknown as File,
		resolve: () => bytes.resolve(Uint8Array.from([byte, byte, byte]).buffer),
		reject: (message = "读取图片失败，请重试。") => bytes.reject(new Error(message)),
	};
}

interface Workbench {
	commands: GuiCommand[];
	document: Pick<HTMLElement, "querySelector" | "querySelectorAll">;
	window: { Event: typeof Event };
	select<T = HTMLElement>(selector: string): T;
	dispatch(element: HTMLElement, event: string): boolean;
	reply(result: CommandResult): void;
}

function pasteComposerFiles(gui: Workbench, files: File[]): void {
	const event = new gui.window.Event("paste", { bubbles: true, cancelable: true });
	Object.assign(event, { clipboardData: { files, getData: () => "" } });
	gui.select("#composer").dispatchEvent(event);
}

function sentImageNames(gui: Workbench): string[] {
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	return (submit.images ?? []).map((image: { name?: string }) => image.name ?? "");
}

function openProjectPanel(gui: Workbench): void {
	if (!gui.document.querySelector(".project-panel")) gui.select("#project-capsule").click();
}

function replaceDraft(gui: Workbench, text: string): void {
	const textarea = gui.select<HTMLTextAreaElement>("#draft");
	textarea.value = text;
	gui.dispatch(textarea, "input");
}

test("project panel keeps only its own title, primary action and more actions", async () => {
	const gui = await workbench(new Map(), snapshot, { narrow: true, trackFocus: true });
	gui.control(true);
	gui.select("#project-capsule").click();
	const panel = gui.select(".project-panel");
	expect(panel.getAttribute("aria-modal")).toBe("true");
	expect(gui.select("#panel-title").textContent).toBe("任务");
	expect(panel.querySelector("[data-panel]")).toBeNull();
	expect(panel.querySelector("header #create-task")).toBeTruthy();
	expect(panel.querySelector(".panel-overflow #reload-project")).toBeTruthy();
	expect(panel.textContent).not.toContain("已完成 0/0");
	gui.select("#close-panel").click();
	expect(gui.focused.at(-1)).toBe("project-capsule");
});

test("the memory panel changes the project mode and reviews pending entries by id", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-memory").click();
	const load = gui.commands.findLast(command => command.type === "memory.read")!;
	expect(load.target).toEqual({ kind: "workspace", projectId: scope.projectId });
	const note = { id: "candidate", text: "Use the sample before validating an upgrade.", createdAt: 1 };
	gui.reply({
		commandId: load.commandId,
		ok: true,
		data: { memory: { mode: "review", revision: 2, entries: [], pending: [note] } },
	});
	await Bun.sleep(0);
	expect(Boolean(gui.document.querySelector("#memory-form"))).toBe(false);
	gui.select("#add-project-memory").click();
	const draft = gui.select<HTMLTextAreaElement>("#memory-draft");
	gui.dispatch(draft, "compositionstart");
	draft.value = "本机项目记忆草稿";
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(gui.select("#memory-draft") === draft).toBe(true);
	gui.dispatch(draft, "compositionend");
	expect(gui.select<HTMLTextAreaElement>("#memory-draft").value).toBe("本机项目记忆草稿");
	const refresh = gui.commands.findLast(command => command.type === "memory.read")!;
	gui.reply({
		commandId: refresh.commandId,
		ok: true,
		data: {
			memory: { mode: "review", revision: 2, entries: [], pending: [note] },
		},
	});
	await Bun.sleep(0);
	const mode = gui.select<HTMLSelectElement>("#memory-mode");
	mode.querySelector('[value="review"]')!.removeAttribute("selected");
	mode.querySelector('[value="auto"]')!.setAttribute("selected", "");
	gui.dispatch(mode, "change");
	const change = gui.commands.at(-1)!;
	expect(change).toMatchObject({
		type: "memory.apply",
		expectedRevision: 2,
		command: { type: "setMode", mode: "auto" },
	});
	gui.reply({
		commandId: change.commandId,
		ok: true,
		data: { memory: { mode: "auto", revision: 3, entries: [], pending: [note] } },
	});
	await Bun.sleep(0);
	gui.select('[data-memory-action="approve"]').click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "memory.apply",
		expectedRevision: 3,
		command: { type: "approve", id: "candidate" },
	});
});

test("personal memory requires a separate confirmation for the exact displayed model service", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-memory").click();
	gui.select('[data-memory-view="personal"]').click();
	const read = gui.commands.findLast(command => command.type === "personal.read")!;
	const revision = "a".repeat(64);
	const id = "b".repeat(64);
	const personal = {
		user: { text: "中文回答", revision },
		soul: { text: "", revision },
		destination: { id, label: "Fixture", modelId: "fixture", endpoint: "https://model.example/v1", allowed: false },
	};
	gui.reply({ commandId: read.commandId, ok: true, data: { personal } });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#personal-user").value).toBe("中文回答");
	expect(gui.select(".project-panel").textContent).toContain("https://model.example");
	gui.select("#personal-confirm").click();
	expect(gui.commands.some(command => command.type === "personal.access")).toBe(false);
	gui.select("#personal-enable").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "personal.access",
		target: scope,
		destinationId: id,
		allow: true,
	});
});

async function emptySessionWithHistory(control: boolean) {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		ui: { v: 1, revision: 1, view: {}, drafts: [], updatedAt: 1 },
	});
	gui.control(control);
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	gui.reply({ commandId: read.commandId, ok: true, data: { page: { session, entries: [] } } });
	return gui;
}

test("an empty session shows its directory and permissions and starts with an editable unsent draft", async () => {
	const gui = await emptySessionWithHistory(true);
	const intro = gui.select(".chat > .transcript .session-start");
	expect(intro.textContent).toContain("/fixture");
	expect(intro.textContent).toContain("手动授权");
	gui.select('[data-starter="project"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("项目");
	expect(gui.focused.at(-1)).toBe("draft");
	expect(gui.commands.some(c => c.type === "chat.submit" || c.type === "mode.setPlan")).toBe(false);
	replaceDraft(gui, "我自己的内容");
	gui.dispatch(gui.select('[data-starter="changes"]'), "click");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("我自己的内容");
	replaceDraft(gui, "");
	gui.select('[data-starter="changes"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("改动");
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	gui.emit("transcript.append", { session, entries: [{ id: "first", role: "assistant", at: 1, text: "回复" }] });
	expect(gui.document.querySelector(".session-start")).toBeNull();
	expect(gui.select(".topbar .brand").textContent).toBe("terminalz9t");
	expect(gui.select(".topbar .status-open").hasAttribute("hidden")).toBe(true);
	expect(gui.document.querySelector(".model-image-support, #open-commands, .composer #add-image")).toBeNull();
	replaceDraft(gui, "/mo");
	expect(gui.select('[data-slash="model"]')).toBeTruthy();
});

test("an empty read-only session and a draft with attachments reject starter actions", async () => {
	const gui = await emptySessionWithHistory(false);
	expect(gui.select<HTMLButtonElement>('[data-starter="project"]').disabled).toBe(true);
	gui.dispatch(gui.select('[data-starter="project"]'), "click");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
	gui.control(true);
	const file = deferredImageFile("keep.png", 3);
	pasteComposerFiles(gui, [file.file]);
	expect(gui.document.querySelector("[data-starter]:not([disabled])")).toBeNull();
	file.resolve();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
});

test("the demo badge marks the simulated model as local", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		workspace: { ...imageSnapshot.workspace, demo: true },
	});
	expect(gui.select("#demo-badge").textContent).toContain("离线演示");
	expect(gui.select("#demo-badge").getAttribute("title")).toContain("不调用真实模型");
});

test("short live answers copy the visible source locally and fork at exactly the chosen turn", async () => {
	const answer = {
		role: "assistant" as const,
		at: 123,
		id: "m2:text:0",
		sourceId: "persisted",
		text: "**已处理**",
		forkable: true as const,
	};
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [], transcript: [answer] });
	gui.control(true);
	gui.select('[data-entry-action="copy"]').click();
	await Bun.sleep(0);
	expect(gui.clipboard).toEqual([answer.text]);
	expect(gui.commands.some(c => c.type === "sessions.entry")).toBe(false);
	gui.select("[data-fork-source]").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({ type: "sessions.fork", session, sourceId: "persisted" });
});

test("sent prompt editing keeps the unsent draft and resends only explicitly chosen images", async () => {
	const request = {
		role: "user" as const,
		id: "m2:user",
		at: 1,
		sourceId: "request",
		text: "修改所有页面",
		images: [{ imageIndex: 0, mimeType: "image/png", available: true }],
	};
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		transcript: [
			{ ...request, id: "m1:user", sourceId: "old" },
			request,
			{ role: "assistant", at: 2, id: "m3:text:0", sourceId: "response", forkable: true, text: "完成" },
		],
	});
	gui.control(true);
	replaceDraft(gui, "主草稿");
	const open = async () => {
		expect(gui.document.querySelectorAll('[data-entry-action="edit"]')).toHaveLength(1);
		gui.select('[data-entry-action="edit"]').click();
		const read = gui.commands.at(-1)!;
		expect(read).toMatchObject({ type: "attachments.read", sourceId: "request", imageIndex: 0, session });
		gui.reply({
			commandId: read.commandId,
			ok: true,
			data: { attachment: { image: { mimeType: "image/png", bytes: 3, dataUrl: "data:image/png;base64,AQID" } } },
		});
		await Bun.sleep(0);
		const editing = gui.select<HTMLTextAreaElement>("#edited-request");
		expect(editing.value).toBe(request.text);
		editing.value = "只修改设置";
		gui.dispatch(editing, "input");
	};
	await open();
	gui.select("[data-editor-cancel]").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("主草稿");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	await open();
	gui.control(false);
	expect(gui.select("#edited-request").hasAttribute("readonly")).toBe(true);
	gui.control(true);
	expect(gui.select<HTMLTextAreaElement>("#edited-request").value).toBe("只修改设置");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	gui.select("[data-editor-send]").click();
	const submission = gui.commands.at(-1)!;
	expect(submission).toMatchObject({ type: "chat.submit", text: "只修改设置", images: [{ data: "AQID" }] });
	gui.reply({ commandId: submission.commandId, ok: true, data: { admitted: true } });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("主草稿");
	expect(gui.document.querySelector("#edited-request")).toBeNull();
});

test("a changed sent prompt after a lease transfer permits only local recovery", async () => {
	const request = { role: "user" as const, at: 1, id: "r", sourceId: "msg", text: "旧请求" };
	const initial = { ...imageSnapshot, pending: [], transcript: [request] };
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	gui.select('[data-entry-action="edit"]').click();
	const text = gui.select<HTMLTextAreaElement>("#edited-request");
	text.value = "本页修改";
	gui.dispatch(text, "input");
	gui.control(false);
	gui.emit("snapshot", { ...initial, cursor: 2, transcript: [{ ...request, text: "其他窗口替换" }] });
	gui.control(true);
	expect(gui.select<HTMLTextAreaElement>("#edited-request").value).toBe("本页修改");
	expect(gui.select("#edited-request").hasAttribute("readonly")).toBe(true);
	expect(gui.document.querySelector("[data-editor-send]")).toBeNull();
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("sent prompt edits follow a fork only after the correct session appears, without automatically sending", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		transcript: [
			{ role: "user", at: 1, id: "m1:user", sourceId: "prompt", text: "请修复" },
			{ role: "assistant", at: 2, id: "m2:text:0", sourceId: "answer", text: "已修复", forkable: true },
		],
	});
	gui.control(true);
	gui.select('[data-entry-action="edit"]').click();
	const field = gui.select<HTMLTextAreaElement>("#edited-request");
	field.value = "再跑一次";
	gui.dispatch(field, "input");
	gui.select("[data-editor-fork]").click();
	await Bun.sleep(0);
	const fork = gui.commands.at(-1)!;
	expect(fork).toMatchObject({ type: "sessions.fork", session, sourceId: "answer" });
	const destination = { ...session, sessionId: "fork" };
	gui.reply({ commandId: fork.commandId, ok: true, data: { session: destination } });
	await Bun.sleep(0);
	expect(gui.document.querySelector("#edited-request")).toBeNull();
	gui.emit("runtime", {
		...imageSnapshot.runtime!,
		scope: { ...scope, ...destination, generation: 2 },
		session: destination,
	});
	expect(gui.select<HTMLTextAreaElement>("#edited-request").value).toBe("再跑一次");
	expect(gui.select<HTMLButtonElement>("[data-editor-send]").disabled).toBe(false);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("composer references preserve a failed draft and remove only the chosen safe literal", async () => {
	const other = { ...session, sessionId: "other" };
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		transcript: [{ role: "assistant", id: "m2:text:0", at: 1, sourceId: "answer", text: "重要 @private" }],
	});
	gui.control(true);
	gui.emit("sessions", { sessions: [{ key: other, title: "讨论", updatedAt: 1, active: false }] });
	replaceDraft(gui, "比较 @");
	gui.select('[data-reference-session="other"]').click();
	const text = () => gui.select<HTMLTextAreaElement>("#draft").value;
	expect(text()).toContain("讨论");
	expect(text()).not.toContain("@");
	gui.select('[data-entry-action="quote"]').click();
	expect(text()).toContain("重要");
	expect(text()).not.toContain("@private");
	gui.select("#insert-file").click();
	const list = gui.commands.findLast(c => c.type === "files.list")!;
	gui.reply({
		commandId: list.commandId,
		ok: true,
		data: { listing: { path: "", entries: [{ kind: "directory", path: "docs", name: "docs" }], truncated: false } },
	});
	await Bun.sleep(0);
	gui.select('[data-file-reference="docs/"]').click();
	expect(text()).toContain('"docs/"');
	expect(gui.document.querySelectorAll("[data-remove-reference]")).toHaveLength(3);
	gui.select('[data-remove-reference="0"]').click();
	expect(text()).not.toContain("讨论");
	expect(text()).toContain("重要");
	const saved = text();
	gui.dispatch(gui.select("#composer"), "submit");
	const send = gui.commands.at(-1)!;
	expect(send).toMatchObject({ type: "chat.submit", text: saved });
	gui.reply({ commandId: send.commandId, ok: false, message: "未能送达" });
	expect(text()).toBe(saved);
	expect(gui.document.querySelectorAll("[data-remove-reference]")).toHaveLength(2);
});

test("quoted file selection is explicit and changed files cannot silently submit stale excerpts", async () => {
	const storage = new Map<string, string>();
	const gui = await workbench(storage, { ...imageSnapshot, pending: [] });
	gui.control(true);
	replaceDraft(gui, "帮我核对");
	gui.select("#insert-file").click();
	const listing = gui.commands.findLast(c => c.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: {
			listing: { path: "", entries: [{ path: "notes.ts", name: "notes.ts", kind: "file" }], truncated: false },
		},
	});
	await Bun.sleep(0);
	gui.select('[data-files-preview="notes.ts"]').click();
	const file = gui.commands.findLast(c => c.type === "files.preview")!;
	const preview = { path: "notes.ts", size: 14, modifiedAt: 10, content: "before ok after", truncated: false };
	gui.reply({ commandId: file.commandId, ok: true, data: { preview } });
	await Bun.sleep(0);
	const code = gui.select(".files-preview code");
	Object.defineProperty(gui.window, "getSelection", {
		value: () => ({ anchorNode: code, focusNode: code, toString: () => "ok", isCollapsed: false }),
		configurable: true,
	});
	gui.select("[data-quote-file]").click();
	const saved = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(saved).toContain("notes.ts");
	expect(saved).toContain("ok");
	expect(saved).not.toContain("before");
	gui.dispatch(gui.select("#composer"), "submit");
	const equalMetadata = gui.commands.at(-1)!;
	gui.reply({
		commandId: equalMetadata.commandId,
		ok: true,
		data: { preview: { ...preview, content: "before NO after" } },
	});
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(saved);
	expect(gui.select(".composer-references").textContent).toContain("NO");
	gui.select("[data-update-reference]").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("NO");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	gui.dispatch(gui.select("#composer"), "submit");
	const check = gui.commands.at(-1)!;
	expect(check).toMatchObject({ type: "files.preview", path: "notes.ts" });
	gui.reply({ commandId: check.commandId, ok: true, data: { preview: { ...preview, modifiedAt: 11 } } });
	await Bun.sleep(0);
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	const updatedDraft = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(updatedDraft).toContain("NO");
	expect(gui.select(".notices").textContent).toContain("notes.ts");
	const refreshed = await workbench(storage, { ...imageSnapshot, pending: [] });
	refreshed.control(true);
	expect(refreshed.select<HTMLTextAreaElement>("#draft").value).toBe(updatedDraft);
	expect(refreshed.document.querySelectorAll("[data-remove-reference]")).toHaveLength(1);
	refreshed.dispatch(refreshed.select("#composer"), "submit");
	expect(refreshed.commands.at(-1)).toMatchObject({ type: "files.preview", path: "notes.ts" });
	refreshed.reply({ commandId: refreshed.commands.at(-1)!.commandId, ok: true, data: { preview } });
	await Bun.sleep(0);
	refreshed.select("[data-keep-reference]").click();
	expect(refreshed.commands.some(command => command.type === "chat.submit")).toBe(false);
	refreshed.dispatch(refreshed.select("#composer"), "submit");
	const sent = refreshed.commands.at(-1)!;
	expect(sent.type).toBe("chat.submit");
	if (sent.type !== "chat.submit") throw new Error("没有发送核对后的草稿");
	expect(sent.text).toContain("历史摘录");
	expect(sent.text).toContain("NO");
	expect(sent.text).toContain("帮我核对");
});

test("an excerpt in a later UTF-8 preview page is checked before sending", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	replaceDraft(gui, "继续核对");
	gui.select("#insert-file").click();
	const listing = gui.commands.findLast(c => c.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: { listing: { path: "", entries: [{ path: "n.ts", name: "n.ts", kind: "file" }], truncated: false } },
	});
	await Bun.sleep(0);
	const first = {
		path: "n.ts",
		size: 13,
		modifiedAt: 10,
		content: "甲\r\n",
		offset: 0,
		endOffset: 5,
		nextOffset: 5,
		truncated: true,
	};
	const last = { ...first, content: "乙ok尾", offset: 5, endOffset: 13, nextOffset: undefined, truncated: false };
	const reply = async (preview: typeof first | typeof last) => {
		gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: true, data: { preview } });
		await Bun.sleep(0);
	};
	gui.select('[data-files-preview="n.ts"]').click();
	await reply(first);
	gui.select("[data-preview-more]").click();
	await reply(last);
	const code = gui.select(".files-preview code");
	Object.defineProperty(gui.window, "getSelection", {
		value: () => ({
			anchorNode: code,
			focusNode: code,
			toString: () => "乙ok",
			isCollapsed: false,
			rangeCount: 1,
			getRangeAt: () => ({
				startContainer: code.firstChild,
				startOffset: 2,
				cloneRange: () => ({ selectNodeContents() {}, setEnd() {}, toString: () => "甲\n" }),
			}),
		}),
		configurable: true,
	});
	gui.select("[data-quote-file]").click();
	const draft = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(draft).toContain("乙ok");
	gui.dispatch(gui.select("#composer"), "submit");
	await reply(first);
	expect(gui.commands.at(-1)).toMatchObject({ type: "files.preview", path: "n.ts", offset: 5 });
	await reply({ ...last, content: "乙NO尾" });
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	expect(gui.select(".composer-references").textContent).toContain("乙NO");
	gui.dispatch(gui.select("#composer"), "submit");
	await reply(first);
	await reply(last);
	expect(gui.commands.at(-1)).toMatchObject({ type: "chat.submit", text: draft });
});

test("Insert File opens one picker for workspace references and local images", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] }, { narrow: true });
	gui.control(true);
	const open = () => gui.select(".composer #insert-file");
	expect(open().textContent?.trim()).toBe("插入文件");
	open().click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: {
			listing: { path: "", entries: [{ path: "notes.md", name: "notes.md", kind: "file" }], truncated: false },
		},
	});
	await Bun.sleep(0);
	gui.select('[data-file-reference="notes.md"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe('"notes.md" ');
	expect(gui.document.querySelector(".project-panel")).toBeNull();

	open().click();
	const image = deferredImageFile("diagram.png", 1);
	const input = gui.select<HTMLInputElement>(".project-panel #image-attach");
	expect(gui.select<HTMLButtonElement>(".project-panel #add-image").disabled).toBe(false);
	Object.defineProperty(input, "files", { value: [image.file] });
	gui.dispatch(input, "change");
	image.resolve();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	expect(gui.select(".composer-attachments img").getAttribute("alt")).toBe("diagram.png");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe('"notes.md" ');
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("notice dismiss ids survive HTML parsing and remove the row", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("error", { code: "internal", message: "第一条错误" });
	const notice = gui.select(".notices .notice");
	const id = notice.querySelector("[data-dismiss-notice]")?.getAttribute("data-dismiss-notice") ?? "";
	expect(id).not.toContain("\u0000");
	expect(id).toMatch(/^[a-z0-9-]+$/i);
	const parsed = parseHTML(`<button data-dismiss-notice="${id}"></button>`).document;
	expect(parsed.querySelector("[data-dismiss-notice]")?.getAttribute("data-dismiss-notice")).toBe(id);
	gui.select(`[data-dismiss-notice="${id}"]`).click();
	expect(gui.document.querySelector(".notices .notice")).toBeNull();
});

test("five unresolved warnings stay visible instead of being trimmed", async () => {
	const gui = await workbench();
	gui.control(true);
	for (let index = 1; index <= 5; index++) gui.emit("notice", { level: "warning", message: `警告 ${index}` });
	expect(gui.document.querySelectorAll(".notices > .notice")).toHaveLength(5);
});

test("a panel requested over a preview closes the preview and owns the drawer", async () => {
	const gui = await workbench();
	gui.control(true);
	const otherSession = { presetId: "fixture", sessionId: "preview-session" };
	gui.emit("sessions", {
		sessions: [
			{ key: session, title: "当前会话", updatedAt: 1, active: true },
			{ key: otherSession, title: "预览会话", updatedAt: 2, active: false },
		],
	});
	gui.select('[data-session="preview-session"]').click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { v: 1, session: otherSession, cursor: null, entries: [] } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preview-overlay")).toBeTruthy();

	gui.select("[data-panel=runtime]").click();
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	const panel = gui.select<HTMLElement & { inert: boolean }>(".project-panel");
	expect(panel.dataset.panelView).toBe("runtime");
	expect(panel.inert).toBe(false);
	expect(gui.select<HTMLElement & { inert: boolean }>(".chat").inert).toBe(true);
	gui.keydown(gui.select("#close-panel"), { key: "Escape" });
	expect(gui.document.querySelector(".project-panel")).toBeNull();
});

test("a panel requested during a pending preview read stays the owning surface", async () => {
	const gui = await workbench();
	gui.control(true);
	const otherSession = { presetId: "fixture", sessionId: "preview-session" };
	gui.emit("sessions", {
		sessions: [
			{ key: session, title: "当前会话", updatedAt: 1, active: true },
			{ key: otherSession, title: "预览会话", updatedAt: 2, active: false },
		],
	});
	gui.select('[data-session="preview-session"]').click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	// The panel request wins before the preview read comes back.
	gui.select("[data-panel=runtime]").click();
	expect(gui.select<HTMLElement>(".project-panel").dataset.panelView).toBe("runtime");
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { v: 1, session: otherSession, cursor: null, entries: [] } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	const panel = gui.select<HTMLElement & { inert: boolean }>(".project-panel");
	expect(panel.dataset.panelView).toBe("runtime");
	expect(panel.inert).toBe(false);
});

test("a task chip inside a preview closes it and shows the project panel", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", { ...snapshot, cursor: 2, pending: [], project: projectFixture });
	gui.select("#project-capsule").click();
	gui.select('[data-task-session="old-session"]').click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	gui.reply({ commandId: read.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preview-overlay")).toBeTruthy();

	gui.select('[data-task-view="task-1"]').click();
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	const panel = gui.select<HTMLElement & { inert: boolean }>(".project-panel");
	expect(panel.dataset.panelView).toBe("project");
	expect(panel.inert).toBe(false);
	expect(panel.textContent).toContain("联调验收");
});

test("the backdrop closes a preview through the history path and restores its opener", async () => {
	const gui = await workbench();
	gui.control(true);
	const otherSession = { presetId: "fixture", sessionId: "preview-session" };
	gui.emit("sessions", {
		sessions: [
			{ key: session, title: "当前会话", updatedAt: 1, active: true },
			{ key: otherSession, title: "预览会话", updatedAt: 2, active: false },
		],
	});
	const opener = gui.select<HTMLButtonElement>('[data-session="preview-session"]');
	opener.click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { v: 1, session: otherSession, cursor: null, entries: [] } },
	});
	await Bun.sleep(0);
	gui.select<HTMLElement>(".drawer-backdrop").click();
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	expect(gui.focused.at(-1)).toBe(opener.id);
});

test("no open surface reports no dock layout", async () => {
	const gui = await workbench();
	gui.control(true);
	expect(gui.select<HTMLElement>(".workbench").dataset.panelLayout).toBe("none");
	gui.select("#project-capsule").click();
	expect(gui.select<HTMLElement>(".workbench").dataset.panelLayout).toBe("drawer");
	gui.select("#close-panel").click();
	expect(gui.select<HTMLElement>(".workbench").dataset.panelLayout).toBe("none");
});

test("a narrow sidebar remains a modal drawer over an inert background", async () => {
	const gui = await workbench(new Map(), snapshot, { narrow: true });
	gui.control(true);
	gui.select("#toggle-sidebar").click();
	const sidebar = gui.select<HTMLElement & { inert: boolean }>(".sidebar");
	expect(sidebar.getAttribute("role")).toBe("dialog");
	expect(sidebar.getAttribute("aria-modal")).toBe("true");
	expect(sidebar.inert).toBe(false);
	expect(gui.select<HTMLElement & { inert: boolean }>(".chat").inert).toBe(true);
	expect(gui.select<HTMLElement & { inert: boolean }>(".topbar").inert).toBe(true);
	expect(gui.focused.at(-1)).toBe("close-sidebar");
	expect(gui.document.querySelector(".drawer-backdrop")).toBeTruthy();
	// Ctrl/Cmd+F must not open a search over the modal sidebar.
	gui.keydown(gui.select("#draft"), { key: "f", ctrlKey: true });
	expect(gui.document.querySelector("#conversation-search")).toBeNull();
	gui.keydown(gui.select("#close-sidebar"), { key: "Escape" });
	expect(gui.document.querySelector(".sidebar.sidebar-open")).toBeNull();
});

test("a drawer backdrop closes ordinary panels, keeps the draft and never answers a decision", async () => {
	const gui = await workbench();
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "未发送草稿";
	gui.dispatch(draft, "input");
	gui.select<HTMLButtonElement>("#project-capsule").click();
	expect(gui.document.querySelector(".project-panel")).toBeTruthy();
	expect(gui.select<HTMLElement & { inert: boolean }>(".chat").inert).toBe(true);
	gui.dispatch(gui.select(".drawer-backdrop"), "click");
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("未发送草稿");
	expect(gui.select<HTMLElement & { inert: boolean }>(".chat").inert).toBe(false);
	// The open question is untouched: a backdrop is never an approval answer.
	expect(gui.answers).toHaveLength(0);
	expect(gui.document.querySelector(".interaction")).toBeTruthy();
});

test("Escape closes overlays and leaves composition and approvals alone before stopping the active chat", async () => {
	const gui = await workbench();
	gui.control(true);
	const escape = (selector: string, options: Omit<TestKey, "key"> = {}) =>
		gui.keydown(gui.select(selector), { key: "Escape", ...options });
	const stops = () => gui.commands.filter(command => command.type === "chat.stop");
	gui.select("[data-panel=sidechat]").click();
	escape("#side-input");
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	escape("#draft", { isComposing: true });
	escape(".interaction input.free-answer");
	expect(stops()).toHaveLength(0);
	escape("#draft", { repeat: true });
	expect(stops()).toHaveLength(0);
	escape("#draft");
	expect(stops()).toHaveLength(1);
});

const pausedMessages = [
	{ id: "pause-1", text: "排队 B", queue: "followUp" as const, pausedAt: 10 },
	{ id: "pause-2", text: "引导 S", queue: "steer" as const, pausedAt: 11 },
];
const pausedSnapshot: GuiSnapshot = {
	...snapshot,
	runtime: { ...snapshot.runtime!, status: "idle", pausedMessages },
};

const draftedUi = {
	v: 1 as const,
	revision: 1,
	view: {},
	updatedAt: 1,
	drafts: [{ key: { ...session, channelId: "main" }, text: "引导 S", updatedAt: 1 }],
};

test("editing a paused image replaces only the selected attachment and never overwrites the main draft", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		runtime: { ...imageSnapshot.runtime!, pausedMessages: [{ ...pausedMessages[0]!, imageCount: 2 }] },
	});
	gui.control(true);
	replaceDraft(gui, "独立草稿");
	const original = [
		{ mimeType: "image/png", data: "AQEB" },
		{ mimeType: "image/png", data: "AgIC" },
	];
	const open = async () => {
		gui.select("[data-edit-paused]").click();
		const read = gui.commands.findLast(command => command.type === "chat.paused.read")!;
		expect(read).toMatchObject({ target: scope, pauseId: "pause-1" });
		gui.reply({ commandId: read.commandId, ok: true, data: { images: original } });
		await Bun.sleep(0);
		expect(gui.document.querySelectorAll(".paused-editor img")).toHaveLength(2);
	};
	await open();
	gui.select("[data-paused-remove='0']").click();
	gui.select("[data-paused-cancel]").click();
	expect(gui.commands.filter(command => command.type === "chat.paused.edit")).toHaveLength(0);
	await open();
	const image = deferredImageFile("replacement.png", 3);
	const input = gui.select<HTMLInputElement>("[data-paused-replace='1']");
	Object.defineProperty(input, "files", { value: [image.file] });
	gui.dispatch(input, "change");
	expect(gui.select<HTMLButtonElement>("[data-paused-save]").disabled).toBe(true);
	image.resolve();
	await Bun.sleep(0);
	const text = gui.select<HTMLTextAreaElement>("#paused-text");
	text.value = "已换图";
	gui.dispatch(text, "input");
	gui.control(false);
	expect(gui.select("#paused-text").hasAttribute("readonly")).toBe(true);
	expect(gui.select<HTMLButtonElement>("[data-paused-save]").disabled).toBe(true);
	gui.control(true);
	expect(gui.select<HTMLTextAreaElement>("#paused-text").value).toBe("已换图");
	expect(gui.commands.some(command => command.type === "chat.paused.edit")).toBe(false);
	gui.select("[data-paused-save]").click();
	expect(gui.commands.findLast(command => command.type === "chat.paused.edit")).toMatchObject({
		target: scope,
		pauseId: "pause-1",
		text: "已换图",
		images: [original[0], { data: "AwMD" }],
	});
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("独立草稿");
	expect(gui.commands.some(command => command.type === "chat.paused.resume" || command.type === "chat.submit")).toBe(
		false,
	);
});

test("a replaced pause leaves a copyable local edit after takeover and cannot overwrite the newer item", async () => {
	const initial = { ...pausedSnapshot, pending: [], runtime: { ...pausedSnapshot.runtime!, jobs: [] } };
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	gui.select("[data-edit-paused]").click();
	const text = gui.select<HTMLTextAreaElement>("#paused-text");
	text.value = "仅本页修改";
	gui.dispatch(text, "input");
	gui.control(false);
	gui.emit("snapshot", {
		...initial,
		cursor: 2,
		runtime: {
			...initial.runtime,
			pausedMessages: [{ ...pausedMessages[0]!, id: "new-pause", text: "另一窗口的修改" }],
		},
	});
	gui.control(true);
	expect(gui.select("#paused-text").hasAttribute("readonly")).toBe(true);
	expect(gui.select(".paused-content").textContent).toContain("另一窗口的修改");
	expect(gui.document.querySelector("[data-paused-save]")).toBeNull();
	gui.select("[data-editor-copy]").click();
	expect(gui.clipboard).toContain("仅本页修改");
	gui.select("[data-editor-cancel]").click();
	expect(gui.document.querySelector("#paused-text")).toBeNull();
	expect(gui.commands.some(command => command.type.startsWith("chat.paused."))).toBe(false);
});

test("a tab keeps its edit private when another controller changes sessions and returns", async () => {
	const initial = { ...pausedSnapshot, pending: [], runtime: { ...pausedSnapshot.runtime!, jobs: [] } };
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	gui.select("[data-edit-paused]").click();
	const text = gui.select<HTMLTextAreaElement>("#paused-text");
	text.value = "切换前的文字";
	gui.dispatch(text, "input");
	gui.control(false);
	const other = { ...session, sessionId: "elsewhere" };
	gui.emit("snapshot", {
		...initial,
		cursor: 2,
		runtime: { ...initial.runtime, session: other, scope: { ...scope, ...other, generation: 2 } },
	});
	expect(gui.document.querySelector("#paused-text")).toBeNull();
	gui.emit("snapshot", {
		...initial,
		cursor: 3,
		runtime: { ...initial.runtime, scope: { ...scope, generation: 3 } },
	});
	gui.control(true);
	expect(gui.select<HTMLTextAreaElement>("#paused-text").value).toBe("切换前的文字");
	expect(gui.select<HTMLButtonElement>("[data-paused-save]").disabled).toBe(false);
	expect(gui.commands.some(c => c.type === "chat.paused.edit")).toBe(false);
});

test("editing a persisted pause never strands the original and switching is allowed after cancel", async () => {
	const gui = await workbench(new Map(), {
		...pausedSnapshot,
		pending: [],
		runtime: { ...pausedSnapshot.runtime!, jobs: [] },
	});
	gui.control(true);
	gui.select("[data-edit-paused]").click();
	gui.select("#new-session").click();
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "sessions.new")).toBe(false);
	gui.select("[data-paused-cancel]").click();
	gui.select("#new-session").click();
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "sessions.new")).toBe(true);
	expect(gui.commands.some(command => command.type.startsWith("chat.paused."))).toBe(false);
});

test("image reads keep their attachment order and a removed slow read never reappears", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const slow = deferredImageFile("a.png", 1);
	const fast = deferredImageFile("b.png", 2);
	pasteComposerFiles(gui, [slow.file]);
	await Bun.sleep(0);
	pasteComposerFiles(gui, [fast.file]);
	await Bun.sleep(0);
	expect(gui.select(".composer-attachments").textContent).toContain("2 张仍在读取");
	let rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("a.png");
	expect(rows[1]?.textContent).toContain("b.png");

	// The faster second file finishes first but keeps its paste position after
	// the still-loading first row.
	fast.resolve();
	await Bun.sleep(0);
	rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("a.png");
	expect(rows[0]?.classList.contains("is-loading")).toBe(true);
	expect(rows[1]?.textContent).toContain("b.png");
	expect(rows[1]?.querySelector("img")).not.toBeNull();

	// Removing the loading row invalidates its read; the late result must not
	// add the image back to the composer.
	rows[0]!.querySelector<HTMLButtonElement>("[data-remove-image]")!.click();
	slow.resolve();
	await Bun.sleep(0);
	rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(1);
	expect(rows[0]?.textContent).toContain("b.png");
	expect(gui.select(".composer-attachments").textContent).not.toContain("a.png");

	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(sentImageNames(gui)).toEqual(["b.png"]);
});

test("sending waits for pending image reads so an earlier image cannot be sent twice", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const first = deferredImageFile("first.png", 3);
	const second = deferredImageFile("second.png", 4);
	pasteComposerFiles(gui, [first.file]);
	waitForAttachment(gui, 1);
	first.resolve();
	await Bun.sleep(0);
	pasteComposerFiles(gui, [second.file]);
	await Bun.sleep(0);

	// A send now would omit the loading image and let its late result attach to
	// the next message. It must wait instead.
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select(".notices").textContent).toContain("还有 1 张图片正在读取");

	second.resolve();
	await Bun.sleep(0);
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	const submits = gui.commands.filter(command => command.type === "chat.submit");
	expect(submits).toHaveLength(1);
	expect(sentImageNames(gui)).toEqual(["first.png", "second.png"]);
	const submit = submits[0]!;
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();

	// The sent images are gone; the next message starts without them.
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.filter(command => command.type === "chat.submit")).toHaveLength(1);
});

test("a failed image read removes only its placeholder and a session switch discards late results", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const broken = deferredImageFile("broken.png", 5);
	const good = deferredImageFile("good.png", 6);
	pasteComposerFiles(gui, [broken.file, good.file]);
	await Bun.sleep(0);
	broken.reject("这张图片无法读取");
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("读取图片失败");
	expect(gui.document.querySelector(".composer-attachments")?.textContent).toContain("good.png");
	expect(gui.document.querySelector(".composer-attachments")?.textContent).not.toContain("broken.png");

	// Switching sessions drops the placeholder; the old read is not attached to
	// the new session.
	const nextScope = { ...scope, sessionId: "session-b", generation: 2 };
	gui.emit("runtime", {
		scope: nextScope,
		session: { presetId: nextScope.presetId, sessionId: nextScope.sessionId },
		status: "idle",
		permissions: "manual",
		plan: false,
		model: { key: imageModel.key, provider: "fixture", id: "vision" },
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	good.resolve();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("a project switch invalidates pending image placeholders instead of leaving them loading", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const pending = deferredImageFile("project.png", 7);
	pasteComposerFiles(gui, [pending.file]);
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(1);
	gui.emit("snapshot", {
		...imageSnapshot,
		cursor: 2,
		workspace: { ...imageSnapshot.workspace, projectId: "project-b" },
		runtime: {
			...imageSnapshot.runtime!,
			scope: { ...imageSnapshot.runtime!.scope, projectId: "project-b", generation: 2 },
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	pending.resolve();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	// The abandoned read must not leave a permanent "reading" counter that
	// blocks the next send.
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select(".notices").textContent).not.toContain("正在读取");
});

test("an image-only session remains reachable from the sidebar after the server filters it out", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const image = deferredImageFile("仅本页.png", 1);
	pasteComposerFiles(gui, [image.file]);
	image.resolve();
	await Bun.sleep(0);

	const other = { ...session, sessionId: "other" };
	const switchTo = async (target: typeof session, generation: number) => {
		gui.select(`[data-continue-session="${target.sessionId}"]`).click();
		await Bun.sleep(0);
		const activation = gui.commands.at(-1)!;
		expect(activation).toMatchObject({ type: "sessions.activate", session: target });
		gui.emit("runtime", {
			...imageSnapshot.runtime!,
			scope: { ...scope, ...target, generation },
			session: target,
		});
		gui.reply({ commandId: activation.commandId, ok: true });
		await Bun.sleep(0);
	};
	gui.emit("sessions", { sessions: [{ key: other, title: "另一会话", updatedAt: 2, active: false }] });
	await switchTo(other, 2);
	gui.emit("sessions", { sessions: [{ key: other, title: "另一会话", updatedAt: 2, active: true }] });
	expect(gui.document.querySelector(".composer-image")).toBeNull();
	expect(gui.select('[data-session="session"]').textContent).toContain("本页");
	await switchTo(session, 3);
	expect(gui.select(".composer-image").textContent).toContain("仅本页.png");
	gui.select("[data-remove-image]").click();
	await switchTo(other, 4);
	expect(gui.document.querySelector('[data-session="session"]')).toBeNull();
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("attachment drafts survive session round-trips and only the sent or deleted session is cleared", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const emitSession = (sessionId: string, generation: number) => {
		gui.emit("runtime", {
			scope: { ...scope, sessionId, generation },
			session: { presetId: "fixture", sessionId },
			status: "idle",
			permissions: "manual",
			plan: false,
			model: { key: imageModel.key, provider: "fixture", id: "vision" },
			jobs: [],
		});
	};
	const addImage = async (name: string, byte: number) => {
		const image = deferredImageFile(name, byte);
		pasteComposerFiles(gui, [image.file]);
		await Bun.sleep(0);
		image.resolve();
		await Bun.sleep(0);
	};

	await addImage("a1.png", 1);
	await addImage("a2.png", 2);
	expect(gui.document.querySelector(".composer-draft-note")?.textContent).toContain("刷新或关闭页面后不保留");
	expect(gui.document.querySelector(".composer-draft-note")?.textContent).toContain("最多 4 张");
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(2);

	// B starts with its own empty draft and one image.
	emitSession("session-b", 2);
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	await addImage("b1.png", 3);
	expect([...gui.document.querySelectorAll(".composer-image")].map(row => row.textContent)).toHaveLength(1);
	expect(gui.select(".composer-attachments").textContent).toContain("b1.png");

	// Returning to A restores both thumbnails, not B's image.
	emitSession("session", 3);
	await Bun.sleep(0);
	const rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("a1.png");
	expect(rows[1]?.textContent).toContain("a2.png");
	expect(rows[0]?.querySelector("img")).not.toBeNull();
	expect(rows[1]?.querySelector("img")).not.toBeNull();

	// Sending A carries both A images and clears only A's draft.
	replaceDraft(gui, "发送给 A 的两张图");
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit).toBeDefined();
	expect(sentImageNames(gui)).toEqual(["a1.png", "a2.png"]);
	gui.reply({ commandId: submit.commandId, ok: true });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();

	// B's unsent image survived A's send.
	emitSession("session-b", 4);
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(1);
	expect(gui.select(".composer-attachments").textContent).toContain("b1.png");

	// Deleting A from B cleans A's stored draft without touching B.
	gui.emit("sessions", {
		sessions: [
			{ key: { presetId: "fixture", sessionId: "session" }, title: "会话 A", updatedAt: 1, active: false },
			{ key: { presetId: "fixture", sessionId: "session-b" }, title: "会话 B", updatedAt: 2, active: true },
		],
	});
	await Bun.sleep(0);
	gui.select('[data-manage-session="session"]').click();
	gui.select('[data-session-action="delete"]').click();
	gui.select('[data-session-action="confirm-delete"]').click();
	const deletion = gui.commands.findLast(command => command.type === "sessions.organize")!;
	expect(deletion).toMatchObject({
		type: "sessions.organize",
		session: { presetId: "fixture", sessionId: "session" },
		action: { kind: "delete", confirmed: true },
	});
	gui.reply({ commandId: deletion.commandId, ok: true });
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(1);
	expect(gui.select(".composer-attachments").textContent).toContain("b1.png");

	// Returning to the still-extant A draft (only its stored copy was cleared)
	// does not resurrect its images from elsewhere.
	emitSession("session", 5);
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
});

test("attachment drafts survive project switches and late reads update the original project", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const ready = deferredImageFile("project-a.png", 11);
	pasteComposerFiles(gui, [ready.file]);
	await Bun.sleep(0);
	ready.resolve();
	await Bun.sleep(0);
	const slow = deferredImageFile("late-a.png", 12);
	pasteComposerFiles(gui, [slow.file]);
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(2);

	const emitProject = (projectId: string, generation: number) => {
		gui.emit("snapshot", {
			...imageSnapshot,
			cursor: generation,
			workspace: { ...imageSnapshot.workspace, projectId },
			runtime: {
				...imageSnapshot.runtime!,
				scope: { ...imageSnapshot.runtime!.scope, projectId, generation },
			},
		});
	};
	emitProject("project-b", 2);
	await Bun.sleep(0);
	expect(gui.document.querySelector(".composer-attachments")).toBeNull();
	const bImage = deferredImageFile("project-b.png", 13);
	pasteComposerFiles(gui, [bImage.file]);
	await Bun.sleep(0);
	bImage.resolve();
	await Bun.sleep(0);
	expect(gui.select(".composer-attachments").textContent).toContain("project-b.png");
	expect(gui.select(".composer-attachments").textContent).not.toContain("late-a.png");

	// The late read belongs to project A's stored placeholder and fills it
	// without leaking into project B.
	slow.resolve();
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(1);
	expect(gui.select(".composer-attachments").textContent).toContain("project-b.png");

	emitProject("project", 3);
	await Bun.sleep(0);
	const rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("project-a.png");
	expect(rows[1]?.textContent).toContain("late-a.png");
	expect(rows[1]?.querySelector("img")).not.toBeNull();
});

test("a pending image read fills its original session draft while another session is on screen", async () => {
	const gui = await workbench(new Map(), imageSnapshot);
	gui.control(true);
	const emitSession = (sessionId: string, generation: number) => {
		gui.emit("runtime", {
			scope: { ...scope, sessionId, generation },
			session: { presetId: "fixture", sessionId },
			status: "idle",
			permissions: "manual",
			plan: false,
			model: { key: imageModel.key, provider: "fixture", id: "vision" },
			jobs: [],
		});
	};
	const first = deferredImageFile("first.png", 8);
	const slow = deferredImageFile("slow.png", 9);
	pasteComposerFiles(gui, [first.file]);
	await Bun.sleep(0);
	first.resolve();
	await Bun.sleep(0);
	pasteComposerFiles(gui, [slow.file]);
	await Bun.sleep(0);
	expect(gui.select(".composer-attachments").textContent).toContain("slow.png");

	emitSession("session-b", 2);
	await Bun.sleep(0);
	const bOnly = deferredImageFile("b.png", 10);
	pasteComposerFiles(gui, [bOnly.file]);
	await Bun.sleep(0);
	bOnly.resolve();
	await Bun.sleep(0);
	expect(gui.select(".composer-attachments").textContent).toContain("b.png");
	expect(gui.select(".composer-attachments").textContent).not.toContain("slow.png");

	// The late read belongs to A's stored placeholder; B stays unchanged.
	slow.resolve();
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".composer-image")).toHaveLength(1);
	expect(gui.select(".composer-attachments").textContent).toContain("b.png");
	expect(gui.select(".composer-attachments").textContent).not.toContain("slow.png");

	emitSession("session", 3);
	await Bun.sleep(0);
	const rows = [...gui.document.querySelectorAll(".composer-image")];
	expect(rows).toHaveLength(2);
	expect(rows[0]?.textContent).toContain("first.png");
	expect(rows[1]?.textContent).toContain("slow.png");
	expect(rows[1]?.querySelector("img")).not.toBeNull();
	expect(gui.select(".composer-attachments").textContent).not.toContain("读取中");
});

function waitForAttachment(gui: Workbench, count: number): void {
	const attachments = gui.document.querySelectorAll(".composer-image");
	expect(attachments).toHaveLength(count);
}

test("stopped messages render a paused section with explicit continue, draft and discard actions", async () => {
	const gui = await workbench(new Map(), pausedSnapshot);
	gui.control(true);
	const section = gui.select(".paused-queue");
	expect(section.textContent).toContain("已暂停 · 待你决定 · 2");
	expect(section.textContent).toContain("后续已暂停");
	expect(section.textContent).toContain("引导未送达");
	// Background jobs stay in their own list, never in the paused list.
	expect(section.textContent).not.toContain(job.command);
	expect(gui.select("[data-resume-all-paused]")).toBeTruthy();
	expect(gui.select("[data-discard-all-paused]")).toBeTruthy();

	gui.select('[data-resume-paused="pause-1"]').click();
	const resume = gui.commands.at(-1)!;
	expect(resume).toMatchObject({ type: "chat.paused.resume", target: scope, pauseId: "pause-1" });
	gui.reply({ commandId: resume.commandId, ok: true, data: { status: "resumed" } });
	await Bun.sleep(0);
	gui.emit("runtime", { ...pausedSnapshot.runtime!, pausedMessages: [pausedMessages[1]!] });
	expect(gui.document.querySelector('[data-resume-paused="pause-1"]')).toBeNull();

	gui.select('[data-draft-paused="pause-2"]').click();
	const transfer = gui.commands.at(-1)!;
	expect(transfer).toMatchObject({ type: "chat.paused.draft", target: scope, pauseId: "pause-2" });
	gui.reply({ commandId: transfer.commandId, ok: true, data: { status: "drafted", ui: draftedUi } });
	await Bun.sleep(0);
	// To-draft puts the exact text back in the composer without submitting anything.
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("引导 S");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	gui.emit("runtime", { ...pausedSnapshot.runtime!, pausedMessages: [] });
	expect(gui.document.querySelector(".paused-queue")).toBeNull();
});

test("a reconnect snapshot keeps paused messages and never auto-resumes them", async () => {
	const gui = await workbench(new Map(), pausedSnapshot);
	gui.control(true);
	expect(gui.select(".paused-queue").textContent).toContain("排队 B");
	gui.disconnect();
	await gui.reconnect();
	expect(gui.select(".paused-queue").textContent).toContain("排队 B");
	expect(gui.commands.filter(command => command.type.startsWith("chat.paused."))).toHaveLength(0);
});

test("memory-only paused messages block switches until the user can recover them", async () => {
	const gui = await workbench(new Map(), {
		...pausedSnapshot,
		runtime: {
			...pausedSnapshot.runtime!,
			pausedMessages: pausedMessages.map(item => ({ ...item, memoryOnly: true })),
		},
	});
	gui.control(true);
	gui.select("#new-session").click();
	expect(gui.commands.some(command => command.type === "sessions.new")).toBe(false);
	const notices = gui.select(".notices").textContent;
	expect(notices).toContain("还有 2 条已暂停消息");
	expect(notices).toContain("「继续」");
	expect(notices).toContain("「丢弃」");

	// The preset hint names paused messages instead of claiming a busy session.
	gui.select("[data-panel=runtime]").click();
	expect(gui.select(".project-panel").textContent).toContain("还有 2 条已暂停消息尚未保存");

	// A workspace switch gets the same paused-specific copy and never reaches the server.
	gui.select("#choose-workspace").click();
	const browse = gui.commands.findLast(command => command.type === "workspaces.browse")!;
	gui.reply({
		commandId: browse.commandId,
		ok: true,
		data: { directory: { path: "/fixture", directories: [], truncated: false } },
	});
	await Bun.sleep(0);
	const path = gui.select<HTMLInputElement>("#workspace-path");
	path.value = "/other-workspace";
	gui.dispatch(path, "input");
	gui.dispatch(gui.select("#workspace-form"), "submit");
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "workspaces.select")).toBe(false);
	expect(gui.select(".notices").textContent).toContain("还有 2 条已暂停消息");
});

test("double-clicking to-draft adopts the paused text at most once", async () => {
	const gui = await workbench(new Map(), pausedSnapshot);
	gui.control(true);
	const button = gui.select<HTMLButtonElement>('[data-draft-paused="pause-2"]');
	button.click();
	button.click();
	let transfers = gui.commands.filter(command => command.type === "chat.paused.draft");
	expect(transfers).toHaveLength(1);
	gui.reply({ commandId: transfers[0]!.commandId, ok: true, data: { status: "drafted", ui: draftedUi } });
	await Bun.sleep(0);
	const adopted = () => gui.select<HTMLTextAreaElement>("#draft").value.split("引导 S").length - 1;
	expect(adopted()).toBe(1);

	// A stale second click may still reach the server, but a "missing" reply must
	// not append the same text again.
	gui.select<HTMLButtonElement>('[data-draft-paused="pause-2"]').click();
	transfers = gui.commands.filter(command => command.type === "chat.paused.draft");
	expect(transfers).toHaveLength(2);
	gui.reply({ commandId: transfers[1]!.commandId, ok: true, data: { status: "missing" } });
	await Bun.sleep(0);
	expect(adopted()).toBe(1);
	expect(gui.select(".notices").textContent).toContain("已经处理过");
});

test("read-only compositionend and to-draft actions cannot mutate the formal draft", async () => {
	const gui = await workbench(new Map(), pausedSnapshot);
	gui.control(true);
	replaceDraft(gui, "原有主稿");
	const input = gui.select<HTMLTextAreaElement>("#draft");
	gui.dispatch(input, "compositionstart");
	input.value = "越权输入法";
	gui.control(false);
	gui.dispatch(input, "compositionend");
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("原有主稿");
	expect(gui.select(".notices").textContent).toContain("只读窗口的输入法内容未写入主草稿");
	expect(gui.commands.some(command => command.type === "ui.save")).toBe(false);

	const pausedButton = gui.select<HTMLButtonElement>('[data-draft-paused="pause-2"]');
	expect(pausedButton.disabled).toBe(true);
	gui.dispatch(pausedButton, "click");
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.paused.draft")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("原有主稿");
	expect(gui.select(".notices").textContent).toContain("只读窗口不能把暂停消息转为草稿");
});

test("the unconfirmed-stop banner follows the last stop outcome, not the running state", async () => {
	const gui = await workbench(new Map(), pausedSnapshot);
	gui.control(true);
	expect(gui.select(".paused-queue").textContent).not.toContain("停止未确认");
	// Resuming one paused message makes the runtime run again, but does not make
	// an already-confirmed stop unconfirmed.
	gui.emit("runtime", { ...pausedSnapshot.runtime!, status: "running" });
	expect(gui.select(".paused-queue").textContent).not.toContain("停止未确认");
	gui.emit("runtime", { ...pausedSnapshot.runtime!, status: "running", stopUnconfirmed: true });
	expect(gui.select(".paused-queue").textContent).toContain("停止未确认");
	gui.emit("runtime", { ...pausedSnapshot.runtime!, status: "running", stopUnconfirmed: false });
	expect(gui.select(".paused-queue").textContent).not.toContain("停止未确认");
});

test("file approval shows readable changes, labels incomplete previews, and keeps expanded details open", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction", {
		requestId: "edit-approval",
		scope,
		kind: "approval",
		title: "允许 edit？",
		createdAt: 2,
		filePreview: {
			target: "/fixture/hello.ts",
			operation: "replace",
			diff: [
				"--- 修改前",
				"+++ 修改后",
				"@@ -1,9 +1,9 @@",
				"-const oldValue = 1;",
				"+const newValue = '<b>原样显示</b>';",
				...Array.from({ length: 8 }, (_, index) => ` unchanged ${index}`),
				"+最后可见的一行",
			].join("\n"),
			addedLines: 2,
			removedLines: 1,
			replaceAll: true,
			truncated: true,
			hiddenControls: true,
		},
	});
	const card = gui.select(".file-approval");
	expect(card.textContent).toContain("/fixture/hello.ts");
	expect(card.textContent).toContain("每个匹配片段");
	expect(card.textContent).toContain("新增 2 行");
	expect(card.textContent).toContain("行号相对于匹配片段");
	expect(card.textContent).toContain("未展示");
	expect(card.textContent).toContain("不可见字符");
	expect(card.querySelector('[data-decision="session"]')?.textContent).toContain("完全相同");
	expect(card.textContent).toContain("下一条消息");
	expect(card.querySelector(".approval-diff-remove")?.textContent).toBe("-const oldValue = 1;");
	expect(card.querySelector(".approval-diff-add")?.textContent).toBe("+const newValue = '<b>原样显示</b>';");
	expect(card.querySelector("b")).toBeNull();
	const details = gui.select(".approval-details:not(.approval-target)");
	expect(details.hasAttribute("open")).toBe(false);
	expect(details.textContent).toContain("最后可见的一行");
	details.setAttribute("open", "");
	const scrollable = (selector: string) => gui.select<HTMLElement & { scrollTop: number }>(selector);
	scrollable(".approval-details .approval-diff").scrollTop = 72;
	scrollable(".interactions").scrollTop = 48;
	gui.emit("notice", { level: "info", message: "后台任务继续" });
	expect(gui.select(".approval-details:not(.approval-target)").hasAttribute("open")).toBe(true);
	expect(scrollable(".approval-details .approval-diff").scrollTop).toBe(72);
	expect(scrollable(".interactions").scrollTop).toBe(48);
});

test("the run status separates the model from live commands and links to the current decision", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		runtime: { ...snapshot.runtime!, activity: { kind: "model", since: Date.now() - 5_000 } },
	});
	expect(gui.select("#reply-status").textContent).toBe("等待模型响应");
	expect(gui.select("#reply-elapsed").textContent).toContain("5 秒");
	expect(gui.select("#running-jobs").textContent).toContain("1 条命令运行中");
	gui.select("#running-jobs").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });
	gui.select("#close-panel").click();

	gui.emit("interaction", { requestId: "ask", scope, kind: "question", title: "请选择目标", createdAt: 2 });
	gui.emit("interaction", { requestId: "allow", scope, kind: "approval", title: "允许修改？", createdAt: 3 });
	expect(gui.select("#reply-status").textContent).toBe("等待你批准");
	const approval = [...gui.document.querySelectorAll(".interaction")].find(item =>
		item.textContent?.includes("允许修改？"),
	)!;
	let reachedApproval = false;
	Object.assign(approval, { scrollIntoView: () => (reachedApproval = true) });
	gui.select("#reply-jump").click();
	expect(reachedApproval).toBe(true);
	gui.emit("interaction.settled", { requestId: "allow" });
	expect(gui.select("#reply-status").textContent).toBe("等待你回答");
	gui.emit("interaction.settled", { requestId: "ask" });
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(gui.select("#reply-status").textContent).toBe("");
	expect(gui.select("#running-jobs").textContent).toContain("1 条命令运行中");
	expect(gui.select("#reply-elapsed").textContent).toContain("命令已运行");
});

test("Ctrl or Cmd+F searches only the active session and locates saved matches", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.keydown(gui.select("#draft"), { key: "f", ctrlKey: true });
	const input = gui.select<HTMLInputElement>("#conversation-search");
	input.value = "旧正文";
	gui.dispatch(input, "input");
	gui.keydown(gui.select("#conversation-search"), { key: "Enter" });
	const command = gui.commands.findLast(command => command.type === "sessions.search")!;
	expect(command).toMatchObject({ type: "sessions.search", query: "旧正文", session });
	const hit = {
		session,
		title: "旧会话",
		entryId: "e",
		role: "assistant",
		revision: "revision",
		snippet: "旧正文",
		matchStart: 0,
		matchEnd: 3,
	};
	gui.reply({ commandId: command.commandId, ok: true, data: { search: { hits: [hit], unreadable: 0 } } });
	gui.select("[data-search-hit]").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "sessions.read",
		session,
		match: { entryId: "e", query: "旧正文" },
	});
	expect(gui.commands.some(command => command.type === "sessions.activate")).toBe(false);
});

test("a clipped message loads its remainder, copies and exports the complete text", async () => {
	const full = `${"a".repeat(8_000)}${"b".repeat(204)}`;
	const entry: TranscriptEntry = {
		id: "history:0:text:0",
		role: "user",
		text: `${"a".repeat(8_000)}\n…（已截断）`,
		at: 1,
		truncated: true,
		totalLength: full.length,
		shownOffset: 0,
		shownLength: 8_000,
		sourceId: "src-long",
	};
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	expect(gui.select("[data-entry-truncated]")).toBeDefined();
	expect(gui.select(".entry-range").textContent).toContain("8,000");
	expect(gui.select(".entry-range").textContent).toContain("8,204");

	const replySlice = async (offset: number) => {
		const command = gui.commands.findLast(command => command.type === "sessions.entry")!;
		expect(command).toMatchObject({
			type: "sessions.entry",
			session,
			entryId: entry.id,
			sourceId: "src-long",
			offset,
			target: { kind: "workspace", projectId: scope.projectId },
		});
		gui.reply({
			commandId: command.commandId,
			ok: true,
			data: {
				entry: {
					v: 1,
					session,
					entryId: entry.id,
					revision: "revision",
					length: full.length,
					offset,
					text: full.slice(offset, offset + 8_000),
					...(offset + 8_000 < full.length ? { nextOffset: offset + 8_000 } : {}),
				},
			},
		});
		await Bun.sleep(0);
	};

	// Copy full walks every slice and never copies the truncation marker.
	gui.select<HTMLButtonElement>('[data-entry-action="copy"]').click();
	await replySlice(0);
	await replySlice(8_000);
	expect(gui.clipboard).toEqual([full]);

	// Export uses the same complete text; the downloaded Blob carries no marker.
	gui.select<HTMLButtonElement>('[data-entry-action="export"]').click();
	await replySlice(0);
	await replySlice(8_000);
	expect(gui.clipboard).toEqual([full]);
	expect(gui.blobs).toHaveLength(1);
	expect(await gui.blobs[0]!.text()).toBe(full);

	// Loading the remainder replaces the clipped slice with the full message.
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	await replySlice(8_000);
	const article = gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	expect(article.querySelector(".entry-text")?.textContent).toBe(full);
	expect(article.hasAttribute("data-entry-truncated")).toBe(false);
	expect(article.querySelector('[data-entry-action="more"]')).toBeNull();

	// Copy/export stay available after the full text was loaded.
	gui.select<HTMLButtonElement>('[data-entry-action="copy"]').click();
	await replySlice(0);
	await replySlice(8_000);
	expect(gui.clipboard).toEqual([full, full]);

	// Closing search drops the cached expansion and restores the clipped row.
	gui.keydown(gui.select("#draft"), { key: "f", ctrlKey: true });
	gui.select("#close-search").click();
	const reverted = gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	expect(reverted.hasAttribute("data-entry-truncated")).toBe(true);
	expect(reverted.querySelector(".entry-text")?.textContent).toContain("已截断");
});

test("a truncated preview slice never treats its display hint as a closing newline", async () => {
	const fence = "```";
	const card = [fence + "z9t-ui", '{"v":1,"type":"text","text":"测试"}', fence].join("\n");
	const full = "a".repeat(7999 - card.length) + "\n" + card + "x";
	const entry: TranscriptEntry = {
		id: "history:0:text:0",
		role: "assistant",
		text: `${full.slice(0, 8_000)}\n…（已截断）`,
		at: 1,
		truncated: true,
		totalLength: full.length,
		shownOffset: 0,
		shownLength: 8_000,
		sourceId: "src-boundary",
	};
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const article = () => gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	expect(gui.document.querySelector(".zui-card")).toBeNull();
	expect(article().querySelector('[data-zui-mount="pending"]')).toBeTruthy();
	expect(article().querySelector(".entry-truncation-hint")?.textContent).toContain("已截断");

	// Loading the real remainder ("x") makes the fence line invalid; it must not mount a card.
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	const more = gui.commands.findLast(command => command.type === "sessions.entry")!;
	expect(more).toMatchObject({ type: "sessions.entry", offset: 8_000, entryId: entry.id, session });
	gui.reply({
		commandId: more.commandId,
		ok: true,
		data: {
			entry: {
				v: 1,
				session,
				entryId: entry.id,
				revision: "rev-boundary",
				length: full.length,
				offset: 8_000,
				text: "x",
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".zui-card")).toBeNull();
	expect(article().querySelector('[data-zui-mount="invalid"]')).toBeTruthy();
	expect(article().querySelector(".entry-truncation-hint")).toBeNull();

	// Replacing x with a real newline and completing the text mounts exactly once.
	const valid = `${full.slice(0, -1)}\n后续正文`;
	const validEntry: TranscriptEntry = {
		...entry,
		id: "history:1:text:0",
		text: `${valid.slice(0, 8_000)}\n…（已截断）`,
		totalLength: valid.length,
	};
	const second = await workbench(new Map(), { ...snapshot, transcript: [validEntry] });
	second.control(true);
	expect(second.document.querySelector(".zui-card")).toBeNull();
	second.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	const load = second.commands.findLast(command => command.type === "sessions.entry")!;
	second.reply({
		commandId: load.commandId,
		ok: true,
		data: {
			entry: {
				v: 1,
				session,
				entryId: validEntry.id,
				revision: "rev-valid",
				length: valid.length,
				offset: 8_000,
				text: valid.slice(8_000),
			},
		},
	});
	await Bun.sleep(0);
	expect(second.document.querySelectorAll(".zui-card")).toHaveLength(1);
	expect(second.document.querySelectorAll('[data-zui-mount="card"]')).toHaveLength(1);
	expect(second.document.querySelector(".zui-mount-pending")).toBeNull();
	expect(second.select('[data-entry-id="history:1:text:0"]').textContent).toContain("后续正文");
	expect(second.document.querySelector('[data-entry-id="history:1:text:0"] .entry-truncation-hint')).toBeNull();

	// A complete, untruncated block without a trailing newline still mounts.
	const complete = await workbench(new Map(), {
		...snapshot,
		transcript: [
			{
				id: "complete-no-newline",
				role: "assistant",
				text: [fence + "z9t-ui", '{"v":1,"type":"text","text":"完整"}', fence].join("\n"),
				at: 1,
			},
		],
	});
	complete.control(true);
	expect(complete.document.querySelectorAll(".zui-card")).toHaveLength(1);
});

function clippedAssistantEntry(sourceId: string): TranscriptEntry {
	return {
		id: "history:0:text:0",
		role: "assistant",
		text: `${"a".repeat(8_000)}\n…（已截断）`,
		at: 1,
		truncated: true,
		totalLength: 12_000,
		shownOffset: 0,
		shownLength: 8_000,
		sourceId,
	};
}

function entrySliceReply(commandId: string, entry: TranscriptEntry, overrides: Record<string, unknown>): CommandResult {
	return {
		commandId,
		ok: true,
		data: {
			entry: {
				v: 1,
				session,
				entryId: entry.id,
				revision: "rev-1",
				length: entry.totalLength,
				offset: 8_000,
				text: "b".repeat(4_000),
				...overrides,
			},
		},
	};
}

for (const action of ["more", "copy", "export"] as const) {
	test(`replaying an identical transcript keeps a pending ${action} request alive`, async () => {
		const entry = clippedAssistantEntry("src-replay");
		const initial = { ...snapshot, transcript: [entry] };
		const gui = await workbench(new Map(), initial);
		gui.control(true);
		gui.select(`[data-entry-action="${action}"]`).click();
		const command = gui.commands.findLast(item => item.type === "sessions.entry")!;
		gui.emit("snapshot", { ...initial, cursor: 2 });
		gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry }] });
		const full = "a".repeat(8_000) + "b".repeat(4_000);
		const offset = action === "more" ? 8_000 : 0;
		gui.reply(entrySliceReply(command.commandId, entry, { offset, text: full.slice(offset) }));
		await Bun.sleep(0);
		if (action === "copy") expect(gui.clipboard).toEqual([full]);
		else if (action === "export") expect(await gui.blobs[0]?.text()).toBe(full);
		else expect(gui.select(".chat .entry-text").textContent?.trim()).toBe(full);
	});
}

test("a withdrawn copy cannot write the clipboard after the identical row returns", async () => {
	const entry = clippedAssistantEntry("src-withdrawn");
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	gui.select('[data-entry-action="copy"]').click();
	const command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	gui.emit("transcript.remove", { session, entryIds: [entry.id] });
	gui.emit("transcript.append", { session, entries: [entry] });
	gui.reply(entrySliceReply(command.commandId, entry, { offset: 0, text: "a".repeat(12_000) }));
	await Bun.sleep(0);
	expect(gui.clipboard).toEqual([]);
});

for (const phase of ["loading", "complete", "removed"] as const) {
	test(`expanded text is invalidated when a live entry changes while ${phase}`, async () => {
		const entry = clippedAssistantEntry("src-changed");
		const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
		gui.control(true);
		const more = () => gui.select<HTMLButtonElement>('[data-entry-action="more"]');
		more().click();
		const previous = gui.commands.findLast(item => item.type === "sessions.entry")!;
		const finish = async () => {
			gui.reply(entrySliceReply(previous.commandId, entry, { text: "d".repeat(4_000) }));
			await Bun.sleep(0);
		};
		const text = () => gui.select(".chat .role-assistant .entry-text").textContent?.trim() ?? "";
		if (phase !== "loading") {
			await finish();
			expect(text().endsWith("dddd")).toBe(true);
		}
		if (phase === "removed") gui.emit("transcript.remove", { session, entryIds: [entry.id] });
		const prefix = phase === "removed" ? "a" : "b";
		gui.emit("transcript.append", {
			session,
			entries: [phase === "removed" ? entry : { ...entry, text: prefix.repeat(8_000) }],
		});
		expect(text().startsWith(prefix.repeat(100))).toBe(true);
		expect(text().includes("dddd")).toBe(false);
		expect(more().disabled).toBe(false);
		if (phase === "loading") {
			more().click();
			await finish();
			expect(more().disabled).toBe(true);
			expect(text().startsWith("bbbb")).toBe(true);
		}
	});
}

for (const lateResult of ["success", "failure"] as const) {
	test(`reopened preview ignores a late ${lateResult} after a newer expansion`, async () => {
		const gui = await workbench();
		gui.control(true);
		const other = { ...session, sessionId: "preview-session" };
		const entry = clippedAssistantEntry("src-reopened");
		gui.emit("sessions", {
			sessions: [
				{ key: session, title: "当前会话", updatedAt: 1, active: true },
				{ key: other, title: "预览会话", updatedAt: 2, active: false },
			],
		});
		const expand = async (prefix: string) => {
			gui.select('[data-session="preview-session"]').click();
			const read = gui.commands.findLast(item => item.type === "sessions.read")!;
			const entries = [{ ...entry, text: prefix.repeat(8_000) }];
			gui.reply({
				commandId: read.commandId,
				ok: true,
				data: { page: { v: 1, session: other, cursor: null, entries } },
			});
			await Bun.sleep(0);
			gui.select<HTMLButtonElement>('.preview-overlay [data-entry-action="more"]').click();
			return gui.commands.findLast(item => item.type === "sessions.entry")!.commandId;
		};
		const finish = (commandId: string, suffix: string) =>
			gui.reply(entrySliceReply(commandId, entry, { session: other, revision: suffix, text: suffix.repeat(4_000) }));
		const late = await expand("a");
		gui.select("#close-preview").click();
		const current = await expand("b");
		finish(current, "c");
		await Bun.sleep(0);
		const text = () => gui.select(".preview-overlay .entry-text").textContent?.trim();
		const expected = "b".repeat(8_000) + "c".repeat(4_000);
		expect(text() === expected).toBe(true);
		const notices = gui.document.querySelectorAll(".notices .notice").length;
		if (lateResult === "success") finish(late, "d");
		else gui.reply({ commandId: late, ok: false, message: "stale" });
		await Bun.sleep(0);
		expect(text() === expected).toBe(true);
		expect(gui.document.querySelectorAll(".notices .notice")).toHaveLength(notices);
	});
}

test("entry slice loads reject stale session, entry, revision and scope responses", async () => {
	const entry = clippedAssistantEntry("src-stale");
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const article = () => gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	const replySlice = (commandId: string, overrides: Record<string, unknown>) => {
		gui.reply(entrySliceReply(commandId, entry, overrides));
	};

	// Wrong session in the response payload.
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	let command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	replySlice(command.commandId, { session: { ...session, sessionId: "other-session" } });
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("消息内容已变化");
	expect(article().querySelector(".entry-text")?.textContent).toContain("a".repeat(20));
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");

	// Wrong entry id.
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	replySlice(command.commandId, { entryId: "history:1:text:0" });
	await Bun.sleep(0);
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");

	// Only the revision differs: both slices are individually contiguous and in bounds.
	while (gui.document.querySelector("[data-dismiss-notice]"))
		gui.select<HTMLButtonElement>("[data-dismiss-notice]").click();
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	replySlice(command.commandId, { nextOffset: 11_996, text: "b".repeat(3_996) });
	await Bun.sleep(0);
	const next = gui.commands.findLast(item => item.type === "sessions.entry")!;
	expect(next).toMatchObject({ type: "sessions.entry", offset: 11_996 });
	replySlice(next.commandId, { revision: "rev-2", offset: 11_996, text: "cccc", nextOffset: undefined });
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("消息内容已变化");
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");

	// A late slice after leaving the preview scope is ignored.
	const other = { ...session, sessionId: "preview-session" };
	const previewEntry: TranscriptEntry = {
		...entry,
		id: "history:2:text:0",
		sourceId: "src-preview",
	};
	gui.emit("sessions", {
		sessions: [
			{ key: session, title: "当前会话", updatedAt: 1, active: true },
			{ key: other, title: "预览会话", updatedAt: 2, active: false },
		],
	});
	gui.select('[data-session="preview-session"]').click();
	const previewRead = gui.commands.findLast(item => item.type === "sessions.read")!;
	gui.reply({
		commandId: previewRead.commandId,
		ok: true,
		data: { page: { v: 1, session: other, cursor: null, entries: [previewEntry] } },
	});
	await Bun.sleep(0);
	gui.select<HTMLButtonElement>('.preview-overlay [data-entry-action="more"]').click();
	const late = gui.commands.findLast(item => item.type === "sessions.entry")!;
	expect(late).toMatchObject({ type: "sessions.entry", session: other, offset: 8_000 });
	gui.select("#close-preview").click();
	const noticesBefore = gui.document.querySelectorAll(".notices .notice").length;
	gui.reply({
		commandId: late.commandId,
		ok: true,
		data: {
			entry: {
				v: 1,
				session: other,
				entryId: previewEntry.id,
				revision: "rev-preview",
				length: 12_000,
				offset: 8_000,
				text: "dddd",
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelectorAll(".notices .notice").length).toBe(noticesBefore);
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	// Reopening the preview shows the original clipped row, not stuck loading or replaced text.
	gui.select('[data-session="preview-session"]').click();
	const reopen = gui.commands.findLast(item => item.type === "sessions.read")!;
	gui.reply({
		commandId: reopen.commandId,
		ok: true,
		data: { page: { v: 1, session: other, cursor: null, entries: [previewEntry] } },
	});
	await Bun.sleep(0);
	const previewArticle = gui.select<HTMLElement>('.preview-overlay [data-entry-id="history:2:text:0"]');
	expect(previewArticle.querySelector(".entry-text")?.textContent).not.toContain("dddd");
	expect(gui.select<HTMLButtonElement>('.preview-overlay [data-entry-id="history:2:text:0"] [data-entry-action="more"]').disabled).toBe(false);
});

test("entry slice loads validate length, terminal endpoint and response fields", async () => {
	const entry = clippedAssistantEntry("src-validate");
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const article = () => gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	const noticeCount = () => gui.document.querySelectorAll(".notices .notice").length;
	const clickMore = () => {
		gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
		return gui.commands.findLast(item => item.type === "sessions.entry")!;
	};
	const reply = (commandId: string, overrides: Record<string, unknown>) => {
		gui.reply(entrySliceReply(commandId, entry, overrides));
	};
	const clearNotices = () => {
		while (gui.document.querySelector("[data-dismiss-notice]"))
			gui.select<HTMLButtonElement>("[data-dismiss-notice]").click();
	};
	const expectRejected = async (overrides: Record<string, unknown>) => {
		clearNotices();
		expect(noticeCount()).toBe(0);
		const command = clickMore();
		expect(command).toMatchObject({ type: "sessions.entry", offset: 8_000 });
		reply(command.commandId, overrides);
		await Bun.sleep(0);
		expect(noticeCount()).toBe(1);
		expect(gui.select(".notices").textContent).toContain("消息内容已变化");
		expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");
	};

	// First-slice length mismatch against entry.totalLength is rejected even when
	// the terminal endpoint itself would match the shorter slice.
	await expectRejected({ length: 11_999, text: "b".repeat(3_999) });
	// A terminal slice must reach the declared total length.
	await expectRejected({ length: 12_000, text: "b".repeat(3_999) });
	// Response version and text type are validated before applying.
	await expectRejected({ v: 2 });
	await expectRejected({ text: 123 });
	// Consecutive slices cannot change the declared length with the same revision.
	const first = clickMore();
	reply(first.commandId, { nextOffset: 12_000 });
	await Bun.sleep(0);
	const second = gui.commands.findLast(item => item.type === "sessions.entry")!;
	expect(second).toMatchObject({ type: "sessions.entry", offset: 12_000 });
	clearNotices();
	reply(second.commandId, { length: 12_001, offset: 12_000, text: "c", nextOffset: undefined });
	await Bun.sleep(0);
	expect(noticeCount()).toBe(1);
	expect(gui.select(".notices").textContent).toContain("消息内容已变化");
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");
});

test("entry slice loads reject non-terminal gaps and overlaps and allow retry", async () => {
	const entry = clippedAssistantEntry("src-contiguous");
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const article = () => gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	const noticeCount = () => gui.document.querySelectorAll(".notices .notice").length;
	const clearNotices = () => {
		while (gui.document.querySelector("[data-dismiss-notice]"))
			gui.select<HTMLButtonElement>("[data-dismiss-notice]").click();
	};
	const clickMore = () => {
		gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
		return gui.commands.findLast(item => item.type === "sessions.entry")!;
	};
	const reply = (commandId: string, overrides: Record<string, unknown>) => {
		gui.reply(entrySliceReply(commandId, entry, { revision: "rev-contiguous", ...overrides }));
	};

	// A gap: only 100 chars are returned but nextOffset jumps to the end.
	let command = clickMore();
	reply(command.commandId, { text: "b".repeat(100), nextOffset: 12_000 });
	await Bun.sleep(0);
	expect(noticeCount()).toBe(1);
	expect(gui.select(".notices").textContent).toContain("消息内容已变化");
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");
	// The next slice would repeat the last character of this in-bounds slice.
	clearNotices();
	command = clickMore();
	expect(command).toMatchObject({ type: "sessions.entry", offset: 8_000 });
	reply(command.commandId, { text: "b".repeat(4_000), nextOffset: 11_999 });
	await Bun.sleep(0);
	expect(noticeCount()).toBe(1);
	expect(gui.select(".notices").textContent).toContain("消息内容已变化");
	expect(article().querySelector(".entry-text")?.textContent).not.toContain("bbbb");
	// A valid contiguous retry completes the text without truncation or duplication.
	clearNotices();
	command = clickMore();
	reply(command.commandId, { text: "b".repeat(4_000) });
	await Bun.sleep(0);
	const expected = `${"a".repeat(8_000)}${"b".repeat(4_000)}`;
	const rendered = article().querySelector(".entry-text")?.textContent?.trim() ?? "";
	expect(rendered).toBe(expected);
	expect(article().querySelector(".entry-truncation-hint")).toBeNull();
});

test("a failed load keeps the slice already on screen", async () => {
	const shown = "m".repeat(3_000);
	const entry: TranscriptEntry = {
		id: "history:0:text:0",
		role: "user",
		text: shown,
		at: 1,
		truncated: true,
		totalLength: 12_000,
		shownOffset: 5_000,
		shownLength: 3_000,
		sourceId: "src-mid",
	};
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const article = () => gui.select<HTMLElement>('[data-entry-id="history:0:text:0"]');
	expect(article().querySelector(".entry-text")?.textContent).toBe(shown);

	// "Load from start" must not blank the row while the read is failing.
	gui.select<HTMLButtonElement>('[data-entry-action="all"]').click();
	const all = gui.commands.findLast(command => command.type === "sessions.entry")!;
	gui.reply({ commandId: all.commandId, ok: false, code: "internal", message: "读取失败" });
	await Bun.sleep(0);
	expect(article().querySelector(".entry-text")?.textContent).toBe(shown);
	expect(article().querySelector('[data-entry-action="all"]')).not.toBeNull();

	// A failed continued load keeps the same slice too.
	gui.select<HTMLButtonElement>('[data-entry-action="more"]').click();
	const more = gui.commands.findLast(command => command.type === "sessions.entry")!;
	gui.reply({ commandId: more.commandId, ok: false, code: "internal", message: "读取失败" });
	await Bun.sleep(0);
	expect(article().querySelector(".entry-text")?.textContent).toBe(shown);
});

test("current-session search navigates every occurrence, preserves the query and restores the reading position", async () => {
	const longText = `${"x".repeat(8_000)}命中 末尾`;
	const aText = "重复 命中 第一处，命中 第二处，命中 第三处";
	const bText = "命中 只有一次";
	const entries: TranscriptEntry[] = [
		{
			id: "history:0:text:0",
			role: "assistant",
			text: longText.slice(0, 8_000),
			at: 1,
			truncated: true,
			totalLength: longText.length,
			shownOffset: 0,
			shownLength: 8_000,
			sourceId: "src-long",
		},
		{ id: "history:1:text:0", role: "assistant", text: aText, at: 2, sourceId: "src-a" },
		{ id: "history:2:user", role: "user", text: bText, at: 3, sourceId: "src-b" },
	];
	const gui = await workbench(new Map(), { ...snapshot, transcript: entries });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "尚未发送的草稿";
	gui.dispatch(draft, "input");
	const transcript = gui.select<HTMLElement & { scrollTop: number }>(".transcript");
	Object.defineProperty(transcript, "scrollHeight", { value: 1_000, configurable: true });
	Object.defineProperty(transcript, "clientHeight", { value: 100, configurable: true });
	transcript.scrollTop = 321;

	const hit = (
		entryId: string,
		role: "user" | "assistant",
		text: string,
		offset: number,
		occurrence: number,
		occurrences: number,
		sourceId?: string,
	) => {
		const start = Math.max(0, offset - 55);
		return {
			session,
			title: "fixture",
			entryId,
			role,
			revision: "revision",
			snippet: text.slice(start, offset + 2 + 90),
			matchStart: offset - start,
			matchEnd: offset - start + 2,
			entryOffset: offset,
			entryEnd: offset + 2,
			occurrence,
			occurrences,
			...(sourceId ? { sourceId } : {}),
		};
	};
	const aFirst = aText.indexOf("命中");
	const aSecond = aText.indexOf("命中", aFirst + 1);
	const aThird = aText.indexOf("命中", aSecond + 1);
	const hits = [
		hit("0:text:0", "assistant", longText, 8_001, 1, 1, "src-long"),
		// A live `m#`/history row is found through its persisted source id even
		// when the transient entry id differs from the searched history index.
		hit("99:user", "user", bText, 0, 1, 1, "src-b"),
		hit("1:text:0", "assistant", aText, aFirst, 1, 3, "src-a"),
		hit("1:text:0", "assistant", aText, aSecond, 2, 3, "src-a"),
		hit("1:text:0", "assistant", aText, aThird, 3, 3, "src-a"),
	];
	const searchCommands = () => gui.commands.filter(command => command.type === "sessions.search");
	const previewPage = {
		v: 1,
		session,
		cursor: null,
		entries: [
			{
				id: "0:text:0",
				role: "assistant",
				text: longText.slice(7_501, 8_005),
				at: 1,
				truncated: true,
				totalLength: longText.length,
				shownOffset: 7_501,
				shownLength: 504,
				sourceId: "src-long",
			},
		],
		focus: { entryId: "0:text:0", start: 499, end: 501 },
	};

	gui.keydown(draft, { key: "f", ctrlKey: true });
	const input = gui.select<HTMLInputElement>("#conversation-search");
	input.value = "命中";
	gui.dispatch(input, "input");
	gui.runTimer(250);
	expect(searchCommands()).toHaveLength(1);
	gui.reply({
		commandId: searchCommands()[0]!.commandId,
		ok: true,
		data: { search: { hits, unreadable: 0, messageCount: 3, matchCount: 5 } },
	});
	await Bun.sleep(0);
	expect(gui.select("#search-counts").textContent).toContain("3 条消息");
	expect(gui.select("#search-counts").textContent).toContain("5 处");
	expect(gui.select("#search-position").textContent).toContain("尚未定位");

	// First hit lies beyond the clipped 8,000 characters: the preview centers it.
	gui.select("#search-next").click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	expect(read).toMatchObject({
		type: "sessions.read",
		session,
		match: { entryId: "0:text:0", query: "命中", occurrence: 1 },
	});
	gui.reply({ commandId: read.commandId, ok: true, data: { page: previewPage } });
	await Bun.sleep(0);
	expect(gui.select(".preview-transcript mark").textContent).toBe("命中");
	expect(gui.select("#search-position").textContent).toContain("第 1 处");
	expect(gui.select<HTMLInputElement>("#conversation-search").value).toBe("命中");
	// Escape closes the preview layer first and leaves the search panel open.
	gui.windowKeydown({ key: "Escape" });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preview-transcript")).toBeNull();
	expect(gui.select<HTMLInputElement>("#conversation-search").value).toBe("命中");

	// Two live messages are highlighted in place, one occurrence at a time.
	const readsBefore = () => gui.commands.filter(command => command.type === "sessions.read").length;
	const readsAt = readsBefore();
	const expectInPlace = (entryId: string, occurrence: number) => {
		gui.select("#search-next").click();
		const mark = gui.select<HTMLElement>(`.transcript [data-entry-id="${entryId}"] mark`);
		expect(mark.textContent).toBe("命中");
		expect(gui.select("#search-position").textContent).toContain(`第 ${occurrence + 1} 处`);
	};
	expectInPlace("history:2:user", 1);
	expect(readsBefore()).toBe(readsAt);
	expectInPlace("history:1:text:0", 2);
	expectInPlace("history:1:text:0", 3);
	expectInPlace("history:1:text:0", 4);
	// The next occurrence wraps to the long message again.
	gui.select("#search-next").click();
	const reads = gui.commands.filter(command => command.type === "sessions.read");
	expect(reads).toHaveLength(2);
	expect(gui.select("#search-position").textContent).toContain("第 1 处");
	gui.reply({ commandId: reads[1]!.commandId, ok: true, data: { page: previewPage } });
	await Bun.sleep(0);
	gui.windowKeydown({ key: "Escape" });
	await Bun.sleep(0);

	// Closing search restores the original scroll position and keeps the draft.
	gui.select("#close-search").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("尚未发送的草稿");
	expect(gui.select<HTMLElement & { scrollTop: number }>(".transcript").scrollTop).toBe(321);

	// Reopening keeps the query and searches again.
	gui.select("#find-in-session").click();
	expect(gui.select<HTMLInputElement>("#conversation-search").value).toBe("命中");
	expect(gui.commands.filter(command => command.type === "sessions.search")).toHaveLength(2);
});

test("Enter and Shift+Enter navigate loaded hits in both directions without re-querying", async () => {
	const longText = `${"x".repeat(8_000)}命中 末尾`;
	const otherText = "开头 命中 一 命中 二 命中 三";
	const entries: TranscriptEntry[] = [
		{
			id: "history:0:text:0",
			role: "assistant",
			text: longText.slice(0, 8_000),
			at: 1,
			truncated: true,
			totalLength: longText.length,
			shownOffset: 0,
			shownLength: 8_000,
			sourceId: "src-long",
		},
		{ id: "history:1:text:0", role: "assistant", text: otherText, at: 2, sourceId: "src-other" },
	];
	const gui = await workbench(new Map(), { ...snapshot, transcript: entries }, { trackFocus: true, narrow: true });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "尚未发送的草稿";
	gui.dispatch(draft, "input");
	const hit = (
		entryId: string,
		text: string,
		offset: number,
		occurrence: number,
		occurrences: number,
		sourceId: string,
	) => {
		const start = Math.max(0, offset - 55);
		return {
			session,
			title: "fixture",
			entryId,
			role: "assistant" as const,
			revision: "revision",
			snippet: text.slice(start, offset + 2 + 90),
			matchStart: offset - start,
			matchEnd: offset - start + 2,
			entryOffset: offset,
			entryEnd: offset + 2,
			occurrence,
			occurrences,
			sourceId,
		};
	};
	const first = otherText.indexOf("命中");
	const second = otherText.indexOf("命中", first + 1);
	const third = otherText.indexOf("命中", second + 1);
	const hits = [
		hit("0:text:0", longText, 8_001, 1, 1, "src-long"),
		hit("1:text:0", otherText, first, 1, 3, "src-other"),
		hit("1:text:0", otherText, second, 2, 3, "src-other"),
		hit("1:text:0", otherText, third, 3, 3, "src-other"),
	];
	const previewPage = {
		v: 1,
		session,
		cursor: null,
		entries: [
			{
				id: "0:text:0",
				role: "assistant",
				text: longText.slice(7_501, 8_005),
				at: 1,
				truncated: true,
				totalLength: longText.length,
				shownOffset: 7_501,
				shownLength: 504,
				sourceId: "src-long",
			},
		],
		focus: { entryId: "0:text:0", start: 499, end: 501 },
	};
	const searches = () => gui.commands.filter(command => command.type === "sessions.search");
	const reads = () => gui.commands.filter(command => command.type === "sessions.read");
	const searchBox = () => gui.select<HTMLInputElement>("#conversation-search");
	const position = () => gui.select("#search-position").textContent ?? "";

	gui.keydown(draft, { key: "f", ctrlKey: true });
	searchBox().value = "命中";
	gui.dispatch(searchBox(), "input");
	gui.runTimer(250);
	expect(searches()).toHaveLength(1);
	gui.reply({
		commandId: searches()[0]!.commandId,
		ok: true,
		data: { search: { hits, unreadable: 0, messageCount: 2, matchCount: 4 } },
	});
	await Bun.sleep(0);
	expect(gui.select("#search-position").textContent).toContain("尚未定位");

	const pressEnter = async (shift = false) => {
		const readsBefore = reads().length;
		expect(gui.document.activeElement?.id).toBe(gui.document.querySelector(".preview-overlay") ? "preview-search-next" : "conversation-search");
		gui.keydown(gui.document.activeElement, { key: "Enter", shiftKey: shift });
		const allReads = reads();
		if (allReads.length > readsBefore) {
			gui.reply({ commandId: allReads.at(-1)!.commandId, ok: true, data: { page: previewPage } });
			await Bun.sleep(0);
		}
	};

	// Forward Enter visits the beyond-8,000-char hit and all three hits in the
	// other live message, then wraps back to the first hit.
	await pressEnter();
	expect(position()).toContain("第 1 处");
	expect(gui.select(".preview-transcript mark").textContent).toBe("命中");
	await pressEnter();
	expect(position()).toContain("第 2 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter();
	expect(position()).toContain("第 3 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter();
	expect(position()).toContain("第 4 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter();
	expect(position()).toContain("第 1 处");
	expect(gui.select(".preview-transcript mark").textContent).toBe("命中");
	expect(searches()).toHaveLength(1);

	// Backward Shift+Enter also reaches all four hits.
	await pressEnter(true);
	expect(position()).toContain("第 4 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter(true);
	expect(position()).toContain("第 3 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter(true);
	expect(position()).toContain("第 2 处");
	expect(gui.select('.transcript [data-entry-id="history:1:text:0"] mark').textContent).toBe("命中");
	await pressEnter(true);
	expect(position()).toContain("第 1 处");
	expect(gui.select(".preview-transcript mark").textContent).toBe("命中");
	expect(searches()).toHaveLength(1);

	// IME candidate confirmation never jumps away from the current hit.
	const readsBeforeIme = reads().length;
	expect(gui.document.activeElement?.id).toBe(gui.document.querySelector(".preview-overlay") ? "preview-search-next" : "conversation-search");
	gui.keydown(gui.document.activeElement, { key: "Enter", isComposing: true });
	gui.keydown(gui.document.activeElement, { key: "Enter", keyCode: 229 });
	expect(position()).toContain("第 1 处");
	expect(reads()).toHaveLength(readsBeforeIme);
	expect(searches()).toHaveLength(1);

	gui.select("#close-preview").click();
	expect(gui.document.activeElement?.id).toBe("conversation-search");
	// Clicking a result still transfers focus to the matching article.
	const result = gui.select('[data-search-hit="1"]');
	// A scripted or touch click can leave focus on the search field.
	result.click();
	expect(gui.document.activeElement?.dataset.entryId).toBe("history:1:text:0");
	searchBox().focus();

	// A changed keyword does trigger a fresh search.
	searchBox().value = "新词";
	gui.dispatch(searchBox(), "input");
	gui.keydown(searchBox(), { key: "Enter" });
	expect(searches()).toHaveLength(2);
	expect(searches().at(-1)).toMatchObject({ query: "新词" });
	gui.reply({
		commandId: searches().at(-1)!.commandId,
		ok: true,
		data: { search: { hits: [], unreadable: 0, messageCount: 0, matchCount: 0 } },
	});
	await Bun.sleep(0);

	// Closing search leaves the draft untouched.
	gui.select("#close-search").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("尚未发送的草稿");
});

test("Enter during an in-flight search keeps loading and does not send duplicates", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.keydown(gui.select("#draft"), { key: "f", ctrlKey: true });
	const searchBox = () => gui.select<HTMLInputElement>("#conversation-search");
	const searches = () => gui.commands.filter(command => command.type === "sessions.search");
	searchBox().value = "命中";
	gui.dispatch(searchBox(), "input");
	// The debounce timer is pending; Enter starts exactly one search immediately.
	gui.keydown(searchBox(), { key: "Enter" });
	expect(searches()).toHaveLength(1);
	expect(gui.select("#search-position").textContent).toContain("搜索中");
	// Repeated Enter / Shift+Enter while the first request is in flight are ignored.
	gui.keydown(searchBox(), { key: "Enter" });
	gui.keydown(searchBox(), { key: "Enter", shiftKey: true });
	expect(searches()).toHaveLength(1);
	expect(gui.select("#search-position").textContent).toContain("搜索中");

	// Loading more with Enter is also deduplicated while the request is in flight.
	gui.reply({
		commandId: searches()[0]!.commandId,
		ok: true,
		data: { search: { hits: [], cursor: "next-page", unreadable: 0, messageCount: 0, matchCount: 0 } },
	});
	await Bun.sleep(0);
	gui.keydown(searchBox(), { key: "Enter" });
	expect(searches()).toHaveLength(2);
	expect(searches().at(-1)).toMatchObject({ cursor: "next-page" });
	expect(gui.select("#search-position").textContent).toContain("搜索中");
	gui.keydown(searchBox(), { key: "Enter" });
	expect(searches()).toHaveLength(2);
	expect(gui.select("#search-position").textContent).toContain("搜索中");
	gui.reply({
		commandId: searches()[1]!.commandId,
		ok: true,
		data: { search: { hits: [], unreadable: 0, messageCount: 0, matchCount: 0 } },
	});
	await Bun.sleep(0);
});

test("IME enter in the conversation search never starts the search or navigation", async () => {
	const gui = await workbench();
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	gui.keydown(draft, { key: "f", ctrlKey: true });
	const input = gui.select<HTMLInputElement>("#conversation-search");
	const searches = () => gui.commands.filter(command => command.type === "sessions.search").length;
	gui.dispatch(input, "compositionstart");
	input.value = "长";
	gui.dispatch(input, "input");
	gui.keydown(input, { key: "Enter", isComposing: true });
	gui.keydown(input, { key: "Enter", keyCode: 229 });
	gui.keydown(input, { key: "Enter" });
	expect(searches()).toBe(0);
	gui.dispatch(input, "compositionend");
	gui.runTimer(250);
	expect(searches()).toBe(1);
	// Candidate confirmation after composition end triggers search again only
	// through the explicit guard-free Enter, not through another IME Enter.
	gui.reply({
		commandId: gui.commands.findLast(command => command.type === "sessions.search")!.commandId,
		ok: true,
		data: { search: { hits: [], unreadable: 0, messageCount: 0, matchCount: 0 } },
	});
	await Bun.sleep(0);
	gui.keydown(input, { key: "Enter", isComposing: true });
	expect(searches()).toBe(1);
});

test("a gap requests replay from the last applied event and waits for the missing frame", async () => {
	const gui = await workbench();
	gui.control(true);
	const frame = (id: string) => ({ session, entries: [{ id, role: "assistant" as const, at: 1, text: id }] });
	gui.emit("transcript.append", frame("six"), 3);
	gui.emit("transcript.append", frame("six"), 3);
	expect(gui.resumes).toEqual([{ epoch: "epoch", cursor: 1 }]);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(0);
	gui.emit("transcript.append", frame("five"), 2);
	gui.emit("transcript.append", frame("six"), 3);
	gui.emit("transcript.append", frame("five"), 2);
	expect(
		[...gui.document.querySelectorAll(".transcript .entry-text")].map(entry => entry.textContent?.trim()),
	).toEqual(["five", "six"]);
	gui.emit("transcript.append", frame("gap again"), 5);
	expect(gui.resumes).toEqual([
		{ epoch: "epoch", cursor: 1 },
		{ epoch: "epoch", cursor: 3 },
	]);
	gui.emit("snapshot", { ...snapshot, cursor: 5, transcript: frame("snapshot").entries }, 5);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("snapshot");
});

test("streaming updates leave input elements intact and full renders retain unsent drafts", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("[data-panel=sidechat]").click();
	const side = gui.select<HTMLTextAreaElement>("#side-input");
	const answer = gui.select<HTMLInputElement>(".interaction input.free-answer");
	side.value = "\n未发送的旁问";
	answer.value = "未发送的回答";
	gui.dispatch(side, "input");
	gui.dispatch(answer, "input");
	const entry = { id: "message", role: "assistant", at: 1, text: "第一段" } as const;
	gui.emit("transcript.delta", { session, entries: [entry] });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "完整回复" }] });
	expect(gui.select<HTMLTextAreaElement>("#side-input")).toBe(side);
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer")).toBe(answer);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("完整回复");

	gui.dispatch(answer, "compositionstart");
	gui.emit("notice", { level: "info", message: "其他状态更新" });
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer")).toBe(answer);
	gui.dispatch(answer, "compositionend");
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("\n未发送的旁问");
	expect(gui.select<HTMLInputElement>(".interaction input.free-answer").value).toBe("未发送的回答");
});

test("failed draft save keeps the draft and prevents creating another session", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "还没有保存";
	gui.dispatch(draft, "input");
	gui.select("#new-session").click();
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	gui.reply({ commandId: save.commandId, ok: false, code: "conflict", message: "草稿版本已变化" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "sessions.new")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("还没有保存");
});

test("refreshing before the draft reaches the server restores local text for the same session", async () => {
	const storage = new Map([["my-agent-gui-token", "fixture-token"]]);
	const gui = await workbench(storage);
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "尚未发到服务端";
	gui.dispatch(draft, "input");
	expect(gui.commands.some(command => command.type === "ui.save")).toBe(false);
	const reloaded = await workbench(storage);
	reloaded.control(true);
	expect(reloaded.select<HTMLTextAreaElement>("#draft").value).toBe("尚未发到服务端");
});

test("an idle session list selection reads history before activation", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const other = { ...session, sessionId: "other" };
	gui.emit("sessions", { sessions: [{ key: other, title: "另一个会话", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	const read = gui.commands.at(-1)!;
	expect(read).toMatchObject({ type: "sessions.read", session: other });
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	expect(gui.commands.some(command => command.type === "sessions.activate")).toBe(false);
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({ type: "sessions.activate", session: other });
});

test("a failed session activation surfaces the server message", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const other = { ...session, sessionId: "other" };
	gui.emit("sessions", { sessions: [{ key: other, title: "另一个会话", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	const read = gui.commands.at(-1)!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	const activate = gui.commands.at(-1)!;
	expect(activate).toMatchObject({ type: "sessions.activate", session: other });
	gui.reply({ commandId: activate.commandId, ok: false, message: "目标会话已变化，仍在原会话" });
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("目标会话已变化，仍在原会话");
});

test("a failed side question can be retried and a successful reply preserves the main draft", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("[data-panel=sidechat]").click();
	replySideHistory(gui);
	await Bun.sleep(0);
	const side = gui.select<HTMLTextAreaElement>("#side-input");
	side.value = "保留这个问题";
	gui.dispatch(side, "input");
	const submit = () => gui.dispatch(gui.select("#side-form"), "submit");
	submit();
	expect(gui.commands.at(-1)).toMatchObject({ type: "sidechat.submit", allowDispatch: false });
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: false, message: "模型暂时不可用" });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("保留这个问题");
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "原有内容";
	gui.dispatch(draft, "input");
	submit();
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { sidechat: { replyText: "旁问回复", at: 1 } },
	});
	await Bun.sleep(0);
	gui.select("#side-insert").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("原有内容\n\n旁问回复");
});

test("a read-only tab cannot insert a side reply into the main draft until it takes control", async () => {
	const gui = await workbench();
	gui.control(true);
	replaceDraft(gui, "主草稿原文");
	gui.select("[data-panel=sidechat]").click();
	replySideHistory(gui);
	await Bun.sleep(0);
	const side = gui.select<HTMLTextAreaElement>("#side-input");
	side.value = "只读旁问";
	gui.dispatch(side, "input");
	gui.dispatch(gui.select("#side-form"), "submit");
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { sidechat: { replyText: "独立旁问回复", at: 1 } },
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>("#side-insert").disabled).toBe(false);

	// Another window takes over: the button locks and a forced click cannot
	// mutate the formal draft or save/submit it.
	gui.control(false);
	const locked = gui.select<HTMLButtonElement>("#side-insert");
	expect(locked.disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>("#insert-file").disabled).toBe(true);
	gui.dispatch(locked, "click");
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("主草稿原文");
	expect(gui.select(".notices").textContent).toContain("只读窗口不能把侧聊回复插入主草稿");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// A forced input event is also ignored while read-only.
	const textarea = gui.select<HTMLTextAreaElement>("#draft");
	textarea.value = "越权写入";
	gui.dispatch(textarea, "input");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("主草稿原文");

	// Taking control enables the same action; insertion is local and never
	// submits or auto-saves the local copy.
	const savesBefore = gui.commands.filter(command => command.type === "ui.save").length;
	gui.control(true);
	expect(gui.select<HTMLButtonElement>("#side-insert").disabled).toBe(false);
	gui.select("#side-insert").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("主草稿原文\n\n独立旁问回复");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.commands.filter(command => command.type === "ui.save")).toHaveLength(savesBefore);
});

test("side dispatch review can be cancelled and viewing active work only focuses the main stop control", async () => {
	const gui = await workbench(new Map(), snapshot, { narrow: true });
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	gui.emit("interaction", {
		requestId: "proposal",
		scope,
		kind: "question",
		sideChannelId: "main",
		title: "派单",
		detail: "写入 <b>文件</b>",
		options: [{ value: "sidechat-dispatch", label: "确认派单" }],
		createdAt: 2,
	});
	const card = gui.select(".project-panel #interaction-proposal");
	expect(card.textContent).toContain("<b>文件</b>");
	expect(card.querySelector(".free-answer")).toBeNull();
	gui.select(".project-panel [data-answer=cancel]").click();
	expect(gui.answers[0]).toMatchObject({ requestId: "proposal", answer: { kind: "question", status: "cancelled" } });
	gui.emit("interaction.settled", { requestId: "proposal" });
	gui.emit("runtime", { ...snapshot.runtime!, chatWorkRunning: true });
	gui.select("#side-view-work").click();
	expect(gui.document.querySelector("#side-form")).toBeNull();
	expect(gui.focused.at(-1)).toBe("stop");
	expect(gui.commands.some(command => command.type === "sidechat.stop" || command.type === "chat.stop")).toBe(false);
});

test("chat window keeps accepting messages during work and reconciles one escaped result in its own channel", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	replySideHistory(gui);
	await Bun.sleep(0);
	const work = { id: "work-1", channelId: "main", status: "queued", at: 1 } as const;
	const sendSide = (text: string) => {
		const input = gui.select<HTMLTextAreaElement>("#side-input");
		input.value = text;
		gui.dispatch(input, "input");
		gui.dispatch(gui.select("#side-form"), "submit");
		return gui.commands.findLast(command => command.type === "sidechat.submit")!.commandId;
	};
	const reply = (commandId: string, replyText: string, submitted?: typeof work) =>
		gui.reply({
			commandId,
			ok: true,
			data: { sidechat: { channelId: "main", replyText, at: 1, scope, work: submitted } },
		});
	const discussion = gui.select<HTMLInputElement & { checked: boolean }>("#side-discussion");
	discussion.checked = false;
	gui.dispatch(discussion, "change");
	const dispatch = sendSide("请整理计划");
	expect(gui.commands.find(command => command.commandId === dispatch)).toMatchObject({ allowDispatch: true });
	reply(dispatch, "这件事交给工作区。", work);
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("排队中");
	expect(gui.select(".side-messages").textContent).toContain("派单 #work1");
	expect(gui.select(".side-work-id").getAttribute("title")).toContain("work-1");
	const followup = sendSide("另外想聊聊");
	expect(gui.commands.find(command => command.commandId === followup)).toMatchObject({ allowDispatch: false });
	reply(followup, "可以继续聊。");
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("可以继续聊。");

	gui.runTimer(0);
	let poll = gui.commands.at(-1);
	expect(poll).toMatchObject({ type: "sidechat.work", target: scope, channelId: "main" });
	gui.reply({ commandId: poll!.commandId, ok: true, data: { sidechatWork: [{ ...work, status: "running" }] } });
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("进行中");

	gui.runTimer(1_200);
	poll = gui.commands.at(-1);
	expect(poll).toMatchObject({ target: scope, channelId: "main" });
	const final = { ...work, status: "completed", replyText: "<b>工作结果</b>" };
	gui.reply({
		commandId: poll!.commandId,
		ok: true,
		data: { sidechatWork: [final, final, { ...final, channelId: "other", id: "work-2", replyText: "别组结果" }] },
	});
	await Bun.sleep(0);
	const log = gui.select(".side-messages");
	expect(log.textContent?.match(/工作结果/g)).toHaveLength(1);
	expect(log.textContent).toContain("<b>工作结果</b>");
	expect(log.textContent).not.toContain("别组结果");
	expect(log.querySelector("b")).toBeNull();

	// A new group is created through the explicit entry, not a free-text label.
	gui.select("#side-new-group").click();
	const newChannel = gui.select<HTMLInputElement>("#side-new-channel");
	newChannel.value = "independent";
	gui.dispatch(newChannel, "input");
	gui.dispatch(gui.select("#side-new-group-form"), "submit");
	await Bun.sleep(0);
	expect(gui.select<HTMLSelectElement>("#side-channel").value).toBe("independent");
	expect(gui.select(".side-messages").textContent).not.toContain("工作结果");
});

test("the Soul selector saves changes in the active group and restores each group's server value", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	const answeredHistory = new Set<string>();
	const replyHistory = async () => {
		for (const command of gui.commands) {
			if (command.type !== "sidechat.history" || answeredHistory.has(command.commandId)) continue;
			answeredHistory.add(command.commandId);
			gui.reply({
				commandId: command.commandId,
				ok: true,
				data: {
					sidechatHistory: {
						channelId: command.channelId,
						records: [],
						groups: ["main", "other"].map(channelId => ({ channelId, records: 0, lastAt: 0 })),
						includeHistory: true,
					},
				},
			});
		}
		await Bun.sleep(0);
	};
	const readSoul = async (channelId: string, sidechatSoul: string) => {
		gui.runTimer(0);
		const poll = gui.commands.at(-1)!;
		expect(poll).toMatchObject({ type: "sidechat.work", channelId });
		gui.reply({ commandId: poll.commandId, ok: true, data: { sidechatWork: [], sidechatSoul } });
		await Bun.sleep(0);
		await replyHistory();
	};
	const switchGroup = async (channelId: string) => {
		const channel = gui.select<HTMLSelectElement>("#side-channel");
		for (const option of [...channel.querySelectorAll("option")])
			option.toggleAttribute("selected", option.getAttribute("value") === channelId);
		gui.dispatch(channel, "change");
		await Bun.sleep(0);
		await replyHistory();
	};
	await replyHistory();
	await readSoul("main", "default");
	const select = gui.select<HTMLSelectElement>("#side-soul");
	expect(select.value).toBe("default");
	select.querySelector("option[selected]")?.removeAttribute("selected");
	select.querySelector('option[value="dry-humor"]')?.setAttribute("selected", "");
	gui.dispatch(select, "change");
	const save = gui.commands.at(-1)!;
	expect(save).toMatchObject({ type: "sidechat.soul.set", target: scope, channelId: "main", soul: "dry-humor" });
	await switchGroup("other");
	await readSoul("other", "radio");
	gui.reply({ commandId: save.commandId, ok: true, data: { sidechatSoul: "dry-humor" } });
	await Bun.sleep(0);
	expect(gui.select<HTMLSelectElement>("#side-soul").value).toBe("radio");
	await switchGroup("main");
	await readSoul("main", "dry-humor");
	expect(gui.select<HTMLSelectElement>("#side-soul").value).toBe("dry-humor");
});

test("a chat window reloads the visible channel after reconnect and can jump to work approvals", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	gui.runTimer(0);
	const originalPoll = gui.commands.at(-1)!;
	gui.disconnect();
	await gui.reconnect();
	gui.control(true);
	gui.runTimer(0);
	const reconnectPoll = gui.commands.at(-1)!;
	expect(reconnectPoll.commandId).not.toBe(originalPoll.commandId);
	expect(reconnectPoll).toMatchObject({ type: "sidechat.work", target: scope, channelId: "main" });
	gui.reply({
		commandId: reconnectPoll.commandId,
		ok: true,
		data: {
			sidechatWork: [{ id: "work-1", channelId: "main", status: "completed", replyText: "恢复的结果", at: 1 }],
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("恢复的结果");
	const input = gui.select<HTMLTextAreaElement>("#side-input");
	input.value = "稍后继续";
	gui.dispatch(input, "input");
	gui.emit("interaction.settled", { requestId: "question" });
	gui.emit("interaction", { requestId: "approval", scope, kind: "approval", title: "允许修改？", createdAt: 3 });
	gui.select("#side-check-interactions").click();
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	gui.select("#interaction-approval [data-decision=once]").click();
	expect(gui.answers).toEqual([
		{ type: "answer", requestId: "approval", scope, answer: { kind: "approval", decision: "once" } },
	]);
	gui.select("#open-panel-sidechat").click();
	expect(gui.select<HTMLTextAreaElement>("#side-input").value).toBe("稍后继续");
});

test("history-only styling targets the message class itself", async () => {
	const css = await Bun.file(resolve(import.meta.dir, "../../workflow-web/src/styles.css")).text();
	expect(css).toContain(".side-msg.side-history-only");
	expect(css).toContain(".side-msg.side-history-only.side-user");
	expect(css).not.toContain(".side-history-only .side-msg");
});

test("the chat window loads persisted group history and makes the next context explicit", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	const history = gui.commands.findLast(command => command.type === "sidechat.history")!;
	expect(history).toMatchObject({ type: "sidechat.history", target: scope, channelId: "main" });
	const groups = [
		{ channelId: "main", records: 1, lastAt: 1 },
		{ channelId: "other", records: 0, lastAt: 0 },
	];
	const replyHistory = (includeHistory: boolean, records: unknown[], channelId = "main") =>
		gui.reply({
			commandId: gui.commands.findLast(command => command.type === "sidechat.history")!.commandId,
			ok: true,
			data: { sidechatHistory: { channelId, records, groups, includeHistory, excludedRecords: 0 } },
		});
	const replyContext = (includeHistory: boolean, records: unknown[], excludedRecords: number) =>
		gui.reply({
			commandId: gui.commands.findLast(command => command.type === "sidechat.context")!.commandId,
			ok: true,
			data: { sidechatHistory: { channelId: "main", records, groups, includeHistory, excludedRecords } },
		});
	const records = [{ channelId: "main", prompt: "之前的问题", replyText: "之前的回答", at: 1 }];
	// The composer waits for the group read, so a stale history response can
	// never land after a new turn was sent.
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>('#side-form button[type="submit"]').disabled).toBe(true);
	replyHistory(true, records);
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>('#side-form button[type="submit"]').disabled).toBe(false);
	expect(gui.select(".side-messages").textContent).toContain("之前的问题");
	expect(gui.select(".side-messages").textContent).toContain("之前的回答");
	expect(gui.select(".side-context").textContent).toContain("1 条历史会带入下一次提问");
	expect([...gui.select("#side-channel").querySelectorAll("option")].map(option => option.getAttribute("value"))).toEqual([
		"main",
		"other",
	]);

	gui.select("#side-context-reset").click();
	const reset = gui.commands.findLast(command => command.type === "sidechat.context")!;
	expect(reset).toMatchObject({ target: scope, channelId: "main", includeHistory: false });
	replyContext(false, records, 1);
	await Bun.sleep(0);
	expect(gui.select(".side-context").textContent).toContain("重置前的 1 条仅作本机历史");
	expect(gui.select(".side-context").textContent).toContain("之后 0 条会带入");
	expect(gui.select(".side-messages .side-history-only").textContent).toContain("之前的问题");
	expect(gui.select(".side-messages").className).not.toContain("side-history-only");

	gui.select("#side-context-include").click();
	const include = gui.commands.findLast(command => command.type === "sidechat.context")!;
	expect(include).toMatchObject({ includeHistory: true });
	replyContext(true, records, 0);
	await Bun.sleep(0);
	expect(gui.select(".side-context").textContent).toContain("1 条历史会带入下一次提问");
	expect(gui.document.querySelector(".side-messages .side-history-only")).toBeNull();

	const select = gui.select<HTMLSelectElement>("#side-channel");
	for (const option of [...select.querySelectorAll("option")])
		option.toggleAttribute("selected", option.getAttribute("value") === "other");
	gui.dispatch(select, "change");
	await Bun.sleep(0);
	const otherRead = gui.commands.findLast(command => command.type === "sidechat.history")!;
	expect(otherRead).toMatchObject({ channelId: "other" });
	replyHistory(true, [], "other");
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).not.toContain("之前的问题");
	expect(gui.select(".side-context").textContent).toContain("新分组");
});

test("switching sessions reads that session's own group records before the next ask", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-sidechat").click();
	gui.reply({
		commandId: gui.commands.findLast(command => command.type === "sidechat.history")!.commandId,
		ok: true,
		data: {
			sidechatHistory: {
				channelId: "main",
				records: [{ channelId: "main", prompt: "A 会话的问题", replyText: "A 会话的回答", at: 1 }],
				groups: [{ channelId: "main", records: 1, lastAt: 1 }],
				includeHistory: true,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("A 会话的问题");
	const nextScope = { ...scope, sessionId: "session-b", generation: 2 };
	gui.emit("runtime", {
		scope: nextScope,
		session: { presetId: nextScope.presetId, sessionId: nextScope.sessionId },
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	const read = gui.commands.findLast(command => command.type === "sidechat.history")!;
	expect(read).toMatchObject({ target: nextScope, channelId: "main" });
	expect(gui.select(".side-messages").textContent).not.toContain("A 会话的问题");
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: {
			sidechatHistory: {
				channelId: "main",
				records: [{ channelId: "main", prompt: "B 会话自己的问题", replyText: "B 会话的回答", at: 2 }],
				groups: [{ channelId: "main", records: 1, lastAt: 2 }],
				includeHistory: true,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".side-messages").textContent).toContain("B 会话自己的问题");
	expect(gui.select(".side-messages").textContent).not.toContain("A 会话的问题");
});

test("an inactive session exposes a visible continue action and saves the draft first", async () => {
	const other = { presetId: "fixture", sessionId: "session-b" };
	const gui = await workbench(new Map(), {
		...snapshot,
		workspace: {
			...snapshot.workspace,
			sessions: [{ key: other, title: "旧会话", updatedAt: 2, active: false }],
		},
		runtime: { ...snapshot.runtime!, status: "idle", permissions: "manual", jobs: [] },
		pending: [],
	});
	gui.control(true);
	// No ⋯ menu is open; the row itself offers the documented continue path.
	const continueButton = gui.select<HTMLButtonElement>("[data-continue-session]");
	expect(continueButton.textContent).toBe("继续");
	expect(continueButton.disabled).toBe(false);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "切换前未发送的草稿";
	gui.dispatch(draft, "input");
	continueButton.click();
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(JSON.stringify(save)).toContain("切换前未发送的草稿");
	gui.reply({
		commandId: save.commandId,
		ok: true,
		data: {
			ui: {
				v: 1,
				revision: 1,
				view: {},
				drafts: [{ key: { ...other, channelId: "main" }, text: "切换前未发送的草稿", updatedAt: 1 }],
				updatedAt: 1,
			},
		},
	});
	await Bun.sleep(0);
	const activate = gui.commands.findLast(command => command.type === "sessions.activate")!;
	expect(activate).toMatchObject({ session: other });
	// A refused switch leaves the unsent text in the composer.
	gui.reply({ commandId: activate.commandId, ok: false, message: "会话被占用" });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("切换前未发送的草稿");
	expect(gui.select(".notices").textContent).toContain("会话被占用");
});

test("a running session disables the continue button but the title still opens the preview", async () => {
	const other = { presetId: "fixture", sessionId: "session-running" };
	const gui = await workbench(new Map(), {
		...snapshot,
		workspace: { ...snapshot.workspace, sessions: [{ key: other, title: "运行中的旧会话", updatedAt: 2, active: false }] },
	});
	gui.control(true);
	expect(gui.select<HTMLButtonElement>("[data-continue-session]").disabled).toBe(true);
	gui.select('[data-preset="fixture"][data-session="session-running"]').click();
	await Bun.sleep(0);
	expect(gui.commands.findLast(command => command.type === "sessions.read")).toMatchObject({
		type: "sessions.read",
		session: other,
	});
});

test("related reads collapse into one line and keep expansion across live updates", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction.settled", { requestId: "question" });
	const tool = (id: string, name: string, callId: string, outcome?: string): TranscriptEntry => ({
		id,
		role: "tool",
		text: outcome ?? `调用 ${name}`,
		at: 1,
		tool: { name, callId, ...(outcome ? { status: "succeeded" } : {}) },
	});
	const append = (...entries: TranscriptEntry[]) => gui.emit("transcript.append", { session, entries });
	append(tool("m1:call:0", "read", "one"), tool("m1:call:1", "grep", "two"));
	const groups = () => [...gui.document.querySelectorAll(".chat .tool-row > details")];
	expect(groups()).toHaveLength(1);
	expect(groups()[0]?.hasAttribute("open")).toBe(false);
	expect(groups()[0]?.querySelector("summary")?.textContent).toContain("读取 1 次 · 搜索 1 次");
	gui.emit("runtime", {
		...snapshot.runtime!,
		activity: { kind: "tool", toolName: "grep", toolCallId: "two", since: 1 },
	});
	let reachedTool = false;
	Object.assign(gui.select('[data-entry-id="m1:call:1"]'), { scrollIntoView: () => (reachedTool = true) });
	gui.select("#reply-jump").click();
	expect(reachedTool).toBe(true);
	expect(groups()[0]?.hasAttribute("open")).toBe(true);
	append(tool("m2:result", "grep", "two", "搜索结果"), tool("m3:result", "read", "one", "文件内容"));
	const matchingItems = groups()[0]?.querySelectorAll(".tool-item");
	expect(matchingItems).toHaveLength(2);
	expect(matchingItems?.[0]?.textContent).toContain("文件内容");
	expect(matchingItems?.[1]?.textContent).toContain("搜索结果");
	expect(groups()[0]?.hasAttribute("open")).toBe(true);
	append({ id: "reply", role: "assistant", text: "继续查看另一个位置。", at: 2 }, tool("m4:call:0", "read", "three"));
	gui.emit("notice", { level: "info", message: "刷新工作台" });
	expect(groups().map(group => group.hasAttribute("open"))).toEqual([true, false]);
});

test("a background command shows its exit code and reason after it fails and links to its log", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [
			{ id: "m1:call:0", at: 1, role: "tool", text: "调用 bash", tool: { name: "bash", callId: "run" } },
			{
				id: "m2:result",
				at: 2,
				role: "tool",
				text: "原始命令输出",
				tool: { name: "bash", callId: "run", status: "succeeded", job },
			},
		],
	});
	expect(gui.select(".chat .tool-row summary").textContent).toContain("运行中");
	gui.emit("jobs", { jobs: [{ ...job, status: "failed", exitCode: 1, failureSummary: "断言失败" }] });
	const row = gui.select(".chat .tool-row");
	expect(row.querySelector("details")?.hasAttribute("open")).toBe(false);
	expect(row.querySelector("summary")?.textContent).toContain("失败 · 退出码 1 · 断言失败");
	gui.select(".chat .tool-row button").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });
});

const testFence = "```";
const trialCard = [
	testFence + "z9t-ui",
	'{"v":1,"type":"numberInput","label":"数量","bind":"n","state":{"n":1000}}',
	testFence,
	"",
].join("\n");

test("expanded trials survive identical snapshots and source ID enrichment but not a new source", async () => {
	const entry = {
		...clippedAssistantEntry(""),
		sourceId: undefined,
		text: trialCard.padEnd(7_999, "a") + "\n\n…（已截断）",
	};
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	gui.select('[data-entry-action="more"]').click();
	const command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	gui.reply(entrySliceReply(command.commandId, entry, { text: trialCard.padEnd(4_000, "d") }));
	await Bun.sleep(0);
	const fields = () => [...gui.document.querySelectorAll<HTMLInputElement>(".zui-number-field")];
	for (const sourceId of [undefined, "persisted"]) {
		const second = fields()[1]!;
		gui.dispatch(second, "focus");
		second.value = "42";
		gui.dispatch(second, "input");
		gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry, sourceId }] });
		gui.dispatch(second, "blur");
		gui.control(false);
		expect(fields().map(field => field.value)).toEqual(["1000", "42"]);
	}
	gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry, sourceId: "other" }] });
	expect(fields()).toHaveLength(1);
});

test("replacing a persisted message resets a trial even when the new card has the same text and position", async () => {
	const entry = { id: "reused", sourceId: "first", role: "assistant", text: trialCard, at: 1 } as const;
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	const field = () => gui.select<HTMLInputElement>(".zui-number-field");
	field().value = "42";
	gui.dispatch(field(), "input");
	gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry, sourceId: "second" }] });
	expect(field().value).toBe("1000");
});

test("removing an expanded-only card while editing discards its trial before the full entry returns", async () => {
	const entry = clippedAssistantEntry("expanded-only");
	const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
	gui.control(true);
	gui.select('[data-entry-action="more"]').click();
	const command = gui.commands.findLast(item => item.type === "sessions.entry")!;
	const tail = "\n" + trialCard.padEnd(3_999, "x");
	gui.reply(entrySliceReply(command.commandId, entry, { text: tail }));
	await Bun.sleep(0);
	const old = gui.select<HTMLInputElement>(".zui-number-field");
	gui.dispatch(old, "focus");
	old.value = "42";
	gui.dispatch(old, "input");
	gui.emit("transcript.remove", { session, entryIds: [entry.id] });
	gui.emit("transcript.append", {
		session,
		entries: [{ id: entry.id, role: "assistant", at: entry.at, text: "a".repeat(8_000) + tail }],
	});
	gui.dispatch(old, "blur");
	gui.control(false);
	expect(gui.select<HTMLInputElement>(".zui-number-field").value).toBe("1000");
});

for (const operation of ["remove", "rollback", "rewrite", "append"] as const) {
	test(`composer IME preserves only continuous trials during ${operation}`, async () => {
		const entry = { id: "ime-card", role: "assistant", text: trialCard, at: 1 } as const;
		const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
		gui.control(true);
		const field = () => gui.select<HTMLInputElement>(".zui-number-field");
		field().value = "42";
		gui.dispatch(field(), "input");
		const draft = gui.select("#draft");
		gui.dispatch(draft, "compositionstart");
		if (operation === "remove") gui.emit("transcript.remove", { session, entryIds: [entry.id] });
		else {
			const text =
				operation === "rollback"
					? trialCard.slice(0, -4)
					: operation === "rewrite"
						? trialCard.replace("1000", "2000")
						: trialCard + "正文";
			gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry, text }] });
		}
		if (operation !== "append") gui.emit("transcript.append", { session, entries: [entry] });
		expect(gui.select("#draft") === draft).toBe(true);
		gui.dispatch(draft, "compositionend");
		gui.control(false);
		expect(field().value).toBe(operation === "append" ? "42" : "1000");
	});
}

for (const operation of ["remove", "rollback", "append"] as const) {
	test(`deferred ${operation} clears only a withdrawn trial while an editor is active`, async () => {
		const entry = { id: "trial", role: "assistant", text: trialCard.repeat(2), at: 1 } as const;
		const gui = await workbench(new Map(), { ...snapshot, transcript: [entry] });
		gui.control(true);
		const fields = () => [...gui.document.querySelectorAll<HTMLInputElement>(".zui-number-field")];
		const [first, second] = fields();
		first!.value = "21";
		gui.dispatch(first!, "input");
		gui.dispatch(second!, "focus");
		second!.value = "42";
		gui.dispatch(second!, "input");
		if (operation === "remove") gui.emit("transcript.remove", { session, entryIds: [entry.id] });
		else {
			const text = operation === "rollback" ? entry.text.slice(0, -4) : entry.text + "正文";
			gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [{ ...entry, text }] });
		}
		gui.emit("transcript.append", { session, entries: [entry] });
		gui.dispatch(second!, "blur");
		gui.control(false);
		expect(fields().map(field => field.value)).toEqual([
			operation === "remove" ? "1000" : "21",
			operation === "append" ? "42" : "1000",
		]);
	});
}

test("each mounted card stays readable when a transcript grows beyond 512 cards", async () => {
	const label = (index: number) => `标记${index}号`;
	const card = (index: number) =>
		[
			testFence + "z9t-ui",
			JSON.stringify({ v: 1, type: "metric", label: label(index), value: index }),
			testFence,
			"",
		].join("\n");
	const message = (at: number, count: number): TranscriptEntry => ({
		id: "cards-" + at,
		role: "assistant",
		at,
		text: Array.from({ length: count }, (_, index) => card(4 * at + index)).join(""),
	});
	const transcript = Array.from({ length: 128 }, (_, i) => message(i, 4));
	const gui = await workbench(new Map(), { ...snapshot, transcript });
	const cards = () => [...gui.document.querySelectorAll<HTMLElement>(".zui-card")];
	let buttons: HTMLElement[] = [];
	for (const count of [0, 1, 4]) {
		if (count)
			gui.emit("transcript.replace", { v: 1, session, cursor: null, entries: [...transcript, message(128, count)] });
		const visible = cards();
		expect(visible).toHaveLength(512 + count);
		const start = gui.clipboard.length;
		buttons = visible.map((node, index) => {
			expect(node.textContent).toContain(label(index));
			return node.querySelector<HTMLElement>('[data-zui-action="copy"]')!;
		});
		for (const button of buttons) button.click();
		await Bun.sleep(0);
		expect(gui.clipboard.slice(start)).toEqual(visible.map((_, index) => `${label(index)}：${index}`));
	}
	const other = { ...session, sessionId: "other" };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 4,
		runtime: { ...snapshot.runtime!, scope: { ...scope, ...other, generation: 2 }, session: other },
		transcript: [],
	});
	expect(cards()).toHaveLength(0);
	const copied = gui.clipboard.length;
	for (const button of buttons) button.click();
	await Bun.sleep(0);
	expect(gui.clipboard).toHaveLength(copied);
}, 20_000);

test("cumulative streaming snapshots keep a closed card while plain tails append", async () => {
	const gui = await workbench();
	gui.control(true);
	const body = '{"v":1,"type":"text","text":"流式卡片"}';
	const card = `\`\`\`z9t-ui\n${body}\n\`\`\`\n`;
	const entry = { id: "stream-card", role: "assistant", at: 1 } as const;
	const emitSnapshot = (text: string, streaming = true) =>
		gui.emit("transcript.delta", { session, entries: [{ ...entry, text, streaming }] });
	emitSnapshot(card);
	expect(gui.document.querySelectorAll(".zui-card")).toHaveLength(1);
	const mounted = gui.select(".zui-card");
	let text = card;
	for (let index = 0; index < 100; index++) {
		text += `尾文 ${index}。`;
		emitSnapshot(text);
	}
	expect(gui.document.querySelectorAll(".zui-card")).toHaveLength(1);
	expect(gui.select(".zui-card") === mounted).toBe(true);
	expect(gui.select(".entry-text").textContent).toContain("尾文 99。");
	const nextBody = '{"v":1,"type":"text","text":"新卡片"}';
	emitSnapshot(`\`\`\`z9t-ui\n${nextBody}\n\`\`\`\n尾文 99。`);
	expect(gui.select(".zui-card").textContent).toContain("新卡片");
});

test("streaming renders completed blocks immediately and keeps an unclosed fence as plain text", async () => {
	const gui = await workbench();
	gui.control(true);
	const partial = {
		id: "markdown",
		role: "assistant",
		at: 1,
		text: "## 说明\n\n```ts\nconst answer = 42;",
	} as const;
	gui.emit("transcript.delta", { session, entries: [{ ...partial, streaming: true }] });
	expect(gui.select(".entry-text h2").textContent).toBe("说明");
	expect(gui.document.querySelector(".code-block")).toBeNull();
	expect(gui.select("[data-streaming-tail]").textContent).toContain("```ts");
	expect(gui.select(".entry-head").textContent).toContain("生成中");

	const complete = {
		id: "markdown",
		role: "assistant",
		at: 1,
		text: "## 说明\n\n```ts\nconst answer = 42;\n```",
	} as const;
	gui.emit("transcript.delta", { session, entries: [{ ...complete, streaming: true }] });
	expect(gui.select(".entry-text h2").textContent).toBe("说明");
	expect(gui.select("[data-copy-code]").textContent).toBe("复制代码");
	expect(gui.select(".entry-text code").textContent).toBe("const answer = 42;");
	gui.select("[data-copy-code]").click();
	expect(gui.copied).toEqual(["const answer = 42;"]);

	gui.emit("transcript.append", { session, entries: [complete] });
	expect(gui.select(".entry-head").textContent).not.toContain("生成中");
	expect(gui.select(".entry-text code").textContent).toBe("const answer = 42;");
});

test("highlighted code stays escaped and copies the original source text", async () => {
	const source = 'const tag = "<script>&";\nconst text = "中文";\nif (a < b) return 1;';
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [{ id: "highlighted", role: "assistant", at: 1, text: `\`\`\`ts\n${source}\n\`\`\`` }],
	});
	expect(gui.select(".code-block .tok-keyword")).toBeTruthy();
	expect(gui.document.querySelector(".code-block script, .code-block img")).toBeNull();
	expect(gui.select(".entry-text code").textContent).toBe(source);
	gui.select("[data-copy-code]").click();
	expect(gui.copied).toEqual([source]);
});

test("streaming updates preserve an upward reader's position when a block closes", async () => {
	const gui = await workbench();
	gui.control(true);
	const transcript = () => gui.select<HTMLElement & { scrollTop: number }>(".chat > .transcript");
	gui.emit("transcript.append", { session, entries: [{ id: "before", role: "assistant", at: 1, text: "前文" }] });
	const element = transcript();
	Object.defineProperties(element, {
		clientHeight: { configurable: true, value: 120 },
		scrollHeight: { configurable: true, value: 1_200 },
	});
	element.scrollTop = 100;
	gui.emit("transcript.delta", {
		session,
		entries: [{ id: "streaming", role: "assistant", at: 2, text: "开头\n\n```ts\nlet a = 1;", streaming: true }],
	});
	expect(transcript().scrollTop).toBe(100);
	gui.emit("transcript.delta", {
		session,
		entries: [{ id: "streaming", role: "assistant", at: 2, text: "开头\n\n```ts\nlet a = 1;\n```", streaming: true }],
	});
	expect(gui.document.querySelector(".code-block")).toBeTruthy();
	expect(transcript().scrollTop).toBe(100);
});

test("completed Markdown keeps raw markup and unsafe URLs inert", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [
			{
				id: "markup",
				role: "assistant",
				at: 1,
				text: "<script>fixture</script>\n\n[local](file:///tmp/example) [web](https://example.com) ![image](https://example.com/img)",
			},
		],
	});
	expect(gui.document.querySelector(".entry script, .entry img")).toBeNull();
	expect(gui.document.querySelectorAll(".entry a")).toHaveLength(1);
	expect(gui.select(".entry a").getAttribute("href")).toBe("https://example.com/");
	expect(gui.select(".entry-text").textContent).toContain("<script>fixture</script>");
});

test("sending waits for control, retains an unconfirmed draft, and permits retry after rejection", async () => {
	const gui = await workbench();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "本轮草稿";
	gui.dispatch(draft, "input");
	const send = () => gui.dispatch(gui.select("#composer"), "submit");
	const submits = () => gui.commands.filter(command => command.type === "chat.submit");
	const sendButton = () => gui.select<HTMLButtonElement>("#composer button[type=submit]");
	expect(sendButton().disabled).toBe(true);
	send();
	expect(submits()).toHaveLength(0);
	gui.control(true);
	send();
	send();
	expect(submits()).toHaveLength(1);
	expect(sendButton().disabled).toBe(true);

	gui.disconnect();
	expect(gui.select(".notices").textContent).toContain("发送结果未确认");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("本轮草稿");
	await gui.reconnect();
	gui.control(true);
	send();
	expect(submits()).toHaveLength(1);
	expect(sendButton().disabled).toBe(true);
	gui.select("#check-submit-history").click();
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: false, code: "timeout" });
	expect(sendButton().disabled).toBe(true);
	gui.select("#check-submit-history").click();
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: true, data: { page: { session, entries: [] } } });
	gui.select("#close-preview").click();
	expect(sendButton().disabled).toBe(false);
	expect(submits()).toHaveLength(1);
	send();
	gui.reject(submits()[1]!.commandId);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("本轮草稿");
	expect(gui.select("#take-control")).toBeDefined();
	gui.control(true);
	send();
	gui.reply({ commandId: submits()[2]!.commandId, ok: true });
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
});

test("the command log panel keeps job controls out of the session sidebar", async () => {
	const gui = await workbench();
	gui.control(true);
	expect(gui.document.querySelector("#session-sidebar [data-job-output]")).toBeNull();
	gui.select("#open-job-logs").click();
	gui.select("[data-job-output]").click();
	const output = gui.commands.at(-1)!;
	expect(output).toMatchObject({ type: "jobs.output", jobId: job.id });
	gui.reply({ commandId: output.commandId, ok: true, data: { text: "<fixture log>", truncated: true } });
	await Promise.resolve();
	expect(gui.select(".job-log").textContent).toBe("<fixture log>");
	expect(gui.select(".project-panel").textContent).toContain("较早的日志已截断");

	gui.select("[data-job-stop]").click();
	const stop = gui.commands.at(-1)!;
	expect(stop).toMatchObject({ type: "jobs.stop", jobId: job.id });
	expect(gui.select<HTMLButtonElement>("[data-job-stop]").disabled).toBe(true);
	gui.emit("jobs", {
		jobs: [
			{ ...job, status: "cancelled" },
			{ ...job, id: "other", status: "succeeded", exitCode: 0 },
		],
	});
	gui.reply({ commandId: stop.commandId, ok: true });
	await Promise.resolve();
	expect(gui.select(".job-log-command").textContent).toContain("已停止");
	expect(gui.document.querySelector("[data-job-stop]")).toBeNull();
	expect(gui.commands.at(-1)).toMatchObject({ type: "jobs.output", jobId: job.id });

	gui.select("#back-to-job-logs").click();
	expect(gui.select(".job-cancelled").textContent).toContain("已停止");
	expect(gui.select(".job-succeeded").textContent).toContain("已完成");
	expect(gui.document.querySelector("#session-sidebar [data-job-output]")).toBeNull();
});

test("transcript updates during IME composition stay deferred until compositionend flushes once", async () => {
	const gui = await workbench();
	gui.control(true);
	const entry = { id: "stream", role: "assistant", at: 1, text: "v1" } as const;
	gui.emit("transcript.append", { session, entries: [entry] });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	gui.dispatch(draft, "compositionstart");
	// A shell rebuild lands while composing, so later incremental transcript
	// updates must also hold: the candidate window must not be discarded and
	// the DOM must not show a mix of intermediate states.
	gui.emit("notice", { level: "info", message: "合成期间的广播" });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "v2" }] });
	gui.emit("transcript.append", { session, entries: [{ ...entry, text: "v3" }] });
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("v1");
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	gui.dispatch(draft, "compositionend");
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("v3");
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
});

test("a fresh snapshot during streaming replaces the transcript and keeps the unsent draft", async () => {
	const gui = await workbench();
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "未发送的草稿";
	gui.dispatch(draft, "input");
	gui.emit("transcript.delta", {
		session,
		entries: [{ id: "m1", role: "assistant", at: 1, text: "部分正文" }],
	});
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("部分正文");
	gui.emit(
		"snapshot",
		{ ...snapshot, cursor: 9, transcript: [{ id: "m1", role: "assistant", at: 1, text: "最终正文" }] },
		9,
	);
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("最终正文");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("未发送的草稿");
});

test("a runtime generation switch during streaming drops the previous session's entries", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [{ id: "a1", role: "assistant", at: 1, text: "旧会话正文" }],
	});
	const otherSession = { presetId: session.presetId, sessionId: "session-b" };
	gui.emit("runtime", {
		...snapshot.runtime!,
		scope: { ...scope, sessionId: "session-b", generation: 2 },
		session: otherSession,
	});
	gui.emit("transcript.delta", {
		session: otherSession,
		entries: [{ id: "b1", role: "assistant", at: 1, text: "新会话流式" }],
	});
	expect(gui.document.querySelectorAll(".transcript article")).toHaveLength(1);
	expect(gui.select(".transcript .entry-text").textContent?.trim()).toBe("新会话流式");
	expect(gui.document.body.textContent).not.toContain("旧会话正文");
});

function choose(
	gui: { select<T>(selector: string): T; dispatch(element: HTMLElement, event: string): boolean },
	value: string,
): void {
	// linkedom exposes select.value only through the selected option attribute.
	const select = gui.select<HTMLSelectElement>("#preset-select");
	for (const option of select.querySelectorAll("option")) {
		if (option.getAttribute("value") === value) option.setAttribute("selected", "");
		else option.removeAttribute("selected");
	}
	gui.dispatch(select, "change");
}

/** Answers the latest pending group-history read; the composer is gated on it. */
function replySideHistory(
	gui: { commands: GuiCommand[]; reply(result: CommandResult): void },
	data: Partial<{
		channelId: string;
		records: unknown[];
		groups: unknown[];
		includeHistory: boolean;
		excludedRecords: number;
	}> = {},
): void {
	const command = gui.commands.findLast(item => item.type === "sidechat.history")!;
	gui.reply({
		commandId: command.commandId,
		ok: true,
		data: {
			sidechatHistory: {
				channelId: data.channelId ?? command.channelId,
				records: data.records ?? [],
				groups: data.groups ?? [],
				includeHistory: data.includeHistory ?? true,
				excludedRecords: data.excludedRecords ?? 0,
			},
		},
	});
}

test("the narrow More menu dismisses on outside focus and typing without eating the click", async () => {
	const gui = await workbench(new Map(), snapshot, { narrow: true });
	gui.control(true);
	for (const event of ["focusin", "input", "click"]) {
		gui.select("#toggle-more-navigation").click();
		expect(gui.select("#navigation-secondary").dataset.open).toBe("true");
		gui.dispatch(gui.select("#draft"), event);
		expect(gui.select("#navigation-secondary").dataset.open).toBe("false");
		expect(gui.select("#toggle-more-navigation").getAttribute("aria-expanded")).toBe("false");
	}
	gui.select("#toggle-more-navigation").click();
	gui.select("#open-panel-changes").click();
	expect(gui.select(".project-panel").dataset.panelView).toBe("changes");
});

test("when a side dispatch owns the runtime, both keyboard shortcuts explain the unsent draft", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, chatWorkRunning: true });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "请核对";
	gui.dispatch(draft, "input");
	for (const ctrlKey of [false, true]) gui.keydown(draft, { key: "Enter", ctrlKey });
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("请核对");
	expect(gui.select("#run-input-hint").textContent).toContain("未排队");
	expect(gui.select("#run-input-hint").textContent).not.toContain("Enter");
	expect(gui.select("#run-status #stop")).toBeTruthy();
});

test("queued guidance and follow-ups expose separate counts and pause by id", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", {
		...snapshot.runtime!,
		queuedMessages: [
			{ id: "a", text: "复核", delivery: "steer" },
			{ id: "b", text: "复核" },
		],
	});
	expect(gui.select(".message-queue strong").textContent).toContain("引导 1 · 后续 1");
	expect(gui.select('[data-pause-queued="b"]').textContent).toContain("撤回并保留");
	expect(gui.select('[data-remove-queued="b"]').textContent).toContain("丢弃");
	gui.select('[data-pause-queued="b"]').click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "chat.queue.pause", queueId: "b", target: scope });
});

test("submitting the latest reply for review preserves the draft and sends no execution request", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		runtime: { ...imageSnapshot.runtime!, plan: true, planReplyId: "reply-a" },
	});
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "保留我的修订意见";
	gui.dispatch(draft, "input");
	gui.select("#submit-plan").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "plan.submit", id: "reply-a", target: scope });
	expect(gui.commands.some(c => c.type === "chat.submit" || c.type === "plan.execute")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("保留我的修订意见");
});

test("plan review preserves a draft and may execute only the displayed version after confirmation", async () => {
	const latestPlan = { id: "approved-id", version: 2 };
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		runtime: { ...imageSnapshot.runtime!, plan: true, latestPlan },
	});
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "保留我的问题";
	gui.dispatch(draft, "input");
	gui.select("#open-plan").click();
	const read = gui.commands.findLast(c => c.type === "plan.read")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { document: { ...latestPlan, text: "仅改前端" }, versions: [latestPlan] },
	});
	await Bun.sleep(0);
	expect(gui.select("#plan-document").textContent).toContain("仅改前端");
	expect(gui.commands.some(c => c.type === "plan.execute")).toBe(false);
	gui.select("#execute-plan").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "plan.execute",
		id: latestPlan.id,
		confirmed: true,
		target: scope,
	});
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("保留我的问题");
});

test("plan status reads the active mode without toggling or sending the slash text", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "/plan status";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	expect(gui.select(".notices").textContent).toContain("当前模式为执行");
	expect(gui.commands.some(c => c.type === "mode.setPlan" || c.type === "chat.submit")).toBe(false);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
});

test("terminal input mode steers on Enter and queues on Ctrl+Q only while running", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, steeringRunId: "test-run" });
	gui.select("#open-panel-runtime").click();
	const mode = gui.select<HTMLInputElement & { checked: boolean }>("#terminal-keys");
	mode.checked = true;
	gui.dispatch(mode, "change");
	gui.select("#close-panel").click();
	expect(gui.select("#run-input-hint").textContent).toContain("Ctrl+Q");
	expect(gui.select("#composer .composer-send button[type=submit]").getAttribute("aria-keyshortcuts")).toBe(
		"Control+Q",
	);
	expect(gui.select("#steer-current-task").getAttribute("aria-keyshortcuts")).toBe("Enter");
	for (const steer of [true, false]) {
		const draft = gui.select<HTMLTextAreaElement>("#draft");
		const text = steer ? "先读" : "结束后总结";
		draft.value = text;
		gui.dispatch(draft, "input");
		gui.keydown(draft, steer ? { key: "Enter" } : { key: "q", ctrlKey: true });
		const sent = gui.commands.findLast(c => c.type === "chat.submit")!;
		expect(sent.text).toBe(text);
		expect(sent.delivery).toBe(steer ? "steer" : undefined);
		gui.reply({ commandId: sent.commandId, ok: true, data: { admitted: true } });
	}
});

test("the running workbench can steer without changing regular queued sends", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, steeringRunId: "test-run" });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "先只检查配置文件";
	gui.dispatch(draft, "input");
	gui.select("#steer-current-task").click();
	const steered = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(steered).toMatchObject({ text: "先只检查配置文件", delivery: "steer", steeringRunId: "test-run" });
	gui.reply({ commandId: steered.commandId, ok: true, data: { admitted: true } });
	const next = gui.select<HTMLTextAreaElement>("#draft");
	next.value = "完成后总结";
	gui.dispatch(next, "input");
	gui.dispatch(gui.select("#composer"), "submit");
	expect(gui.commands.findLast(command => command.type === "chat.submit")).toMatchObject({ text: "完成后总结" });
	const queued = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(queued).not.toHaveProperty("delivery");
	gui.reply({ commandId: queued.commandId, ok: true, data: { admitted: true } });
	const keyboard = gui.select<HTMLTextAreaElement>("#draft");
	keyboard.value = "$25 是费用上限";
	gui.dispatch(keyboard, "input");
	gui.keydown(keyboard, { key: "Enter", ctrlKey: true });
	const timedOut = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(timedOut).toMatchObject({ delivery: "steer", steeringRunId: "test-run", text: "$25 是费用上限" });
	gui.reply({ commandId: timedOut.commandId, ok: false, message: "这一轮任务已结束或停止，草稿已保留。" });
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("$25 是费用上限");
});

function presetSwitchSnapshot(overrides: Partial<NonNullable<GuiSnapshot["runtime"]>> = {}): GuiSnapshot {
	return {
		...snapshot,
		cursor: 1,
		workspace: {
			...snapshot.workspace,
			presets: [
				{ id: "fixture", label: "Fixture", light: false },
				{ id: "beta", label: "Beta", light: false },
			],
		},
		runtime: {
			...snapshot.runtime!,
			status: "idle",
			permissions: "manual",
			jobs: [],
			...overrides,
		},
		pending: [],
	};
}

test("a fast preset switch shows each phase and activates exactly once", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot());
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	choose(gui, "beta");
	await Bun.sleep(0);
	// The integrated capability preview always precedes a preset switch.
	const preview = gui.select(".preset-preview");
	expect(preview.textContent).toContain("Beta");
	expect(preview.textContent).toContain("确认切换");
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const command = gui.commands.findLast(item => item.type === "presets.select")!;
	expect(command).toMatchObject({ presetId: "beta" });
	expect(gui.select(".preset-switch-progress").textContent).toContain("准备新工作进程");

	gui.emit("preset.switch", { phase: "activating", presetId: "beta", previousPresetId: "fixture" });
	await Bun.sleep(0);
	expect(gui.select(".preset-switch-progress").textContent).toContain("激活预设…");
	gui.emit("preset.switch", {
		phase: "restoring",
		presetId: "beta",
		previousPresetId: "fixture",
		sessionId: "session",
	});
	gui.emit("preset.switch", {
		phase: "ready",
		presetId: "beta",
		previousPresetId: "fixture",
		sessionId: "session",
	});
	await Bun.sleep(0);
	expect(gui.select(".preset-switch-progress").textContent).toContain("已切换到「Beta」");
	gui.reply({ commandId: command.commandId, ok: true, data: { preset: "beta" } });
	gui.emit("runtime", {
		scope: { ...scope, presetId: "beta", generation: 2 },
		session: { presetId: "beta", sessionId: "session" },
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("beta");
	expect(gui.commands.filter(item => item.type === "presets.select")).toHaveLength(1);
});

test("risky preset content requires confirmation while a clean switch does not", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot({ permissions: "auto" }));
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	choose(gui, "beta");
	await Bun.sleep(0);
	expect(gui.commands.some(item => item.type === "presets.select")).toBe(false);
	const preview = gui.select(".preset-preview");
	expect(preview.textContent).toContain("Beta");
	expect(preview.textContent).toContain("自动授权");
	gui.select("#preset-preview-cancel").click();
	expect(gui.document.querySelector(".preset-preview")).toBeNull();
	expect(gui.commands.some(item => item.type === "presets.select")).toBe(false);
	choose(gui, "beta");
	await Bun.sleep(0);
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	expect(gui.commands.findLast(item => item.type === "presets.select")).toMatchObject({ presetId: "beta" });
});

test("a failed draft save stops a preset switch and keeps the text", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot());
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "切换前必须保存";
	gui.dispatch(draft, "input");
	choose(gui, "beta");
	await Bun.sleep(0);
	expect(gui.select(".preset-preview").textContent).toContain("未发送草稿");
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(JSON.stringify(save)).toContain("切换前必须保存");
	gui.reply({ commandId: save.commandId, ok: false, message: "磁盘只读" });
	await Bun.sleep(0);
	expect(gui.commands.some(item => item.type === "presets.select")).toBe(false);
	expect(gui.select(".preset-switch-progress").textContent).toContain("草稿尚未保存");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("切换前必须保存");
});

test("a timed-out preset switch waits for reconciliation before retrying", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot());
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	choose(gui, "beta");
	await Bun.sleep(0);
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const command = gui.commands.findLast(item => item.type === "presets.select")!;
	gui.runTimer(260_000);
	await Bun.sleep(0);
	let progress = gui.select(".preset-switch-progress.unresolved");
	expect(progress.textContent).toContain("结果未确认");
	expect(progress.textContent).toContain("不会重复切换");
	// A failed reconcile snapshot must release the button instead of leaving the
	// panel stuck on "checking" until the page reloads.
	gui.select("#preset-switch-reconcile").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>("#preset-switch-reconcile").disabled).toBe(true);
	gui.error("snapshot_failed", "快照读取失败");
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>("#preset-switch-reconcile").disabled).toBe(false);
	expect(gui.select(".notices").textContent).toContain("未能读取当前预设状态");
	// A second activation is refused until the actual worker state is known.
	choose(gui, "beta");
	await Bun.sleep(0);
	expect(gui.commands.filter(item => item.type === "presets.select")).toHaveLength(1);
	// The late success is applied only through a snapshot; no second activation.
	gui.reply({ commandId: command.commandId, ok: true, data: { preset: "beta" } });
	gui.emit(
		"snapshot",
		{
			...presetSwitchSnapshot(),
			cursor: 12,
			runtime: {
				...presetSwitchSnapshot().runtime!,
				scope: { ...scope, presetId: "beta", generation: 2 },
				session: { presetId: "beta", sessionId: "session" },
			},
		},
		12,
	);
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preset-switch-progress.unresolved")).toBeNull();
	progress = gui.select(".preset-switch-progress.ready");
	expect(progress.textContent).toContain("已核对");
	expect(progress.textContent).toContain("Beta");
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("beta");
	expect(gui.commands.filter(item => item.type === "presets.select")).toHaveLength(1);
});

test("a disconnect leaves the preset unconfirmed and reconnect reconciles before retry", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot());
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	choose(gui, "beta");
	await Bun.sleep(0);
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	gui.disconnect();
	await Bun.sleep(0);
	expect(gui.select(".preset-switch-progress.unresolved").textContent).toContain("结果未确认");
	await gui.reconnect();
	gui.control(true);
	await Bun.sleep(0);
	// The reconnected snapshot still runs the original preset: the switch did
	// not happen, so the browser may offer a retry.
	const failed = gui.select(".preset-switch-progress.failed");
	expect(failed.textContent).toContain("目标预设未生效");
	expect(gui.select("#preset-switch-retry")).toBeTruthy();
	gui.select("#preset-switch-retry").click();
	await Bun.sleep(0);
	expect(gui.commands.filter(item => item.type === "presets.select")).toHaveLength(2);
});

test("a successful switch restores the saved draft under the new preset session", async () => {
	const gui = await workbench(new Map(), presetSwitchSnapshot());
	gui.control(true);
	gui.select("[data-panel=runtime]").click();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "切换后应恢复";
	gui.dispatch(draft, "input");
	choose(gui, "beta");
	await Bun.sleep(0);
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(JSON.stringify(save)).toContain("切换后应恢复");
	gui.reply({
		commandId: save.commandId,
		ok: true,
		data: {
			ui: {
				v: 1,
				revision: 1,
				view: {},
				drafts: [{ key: { presetId: "fixture", sessionId: "session", channelId: "main" }, text: "切换后应恢复", updatedAt: 1 }],
				updatedAt: 1,
			},
		},
	});
	await Bun.sleep(0);
	const command = gui.commands.findLast(item => item.type === "presets.select")!;
	gui.reply({ commandId: command.commandId, ok: true, data: { preset: "beta" } });
	gui.emit(
		"snapshot",
		{
			...presetSwitchSnapshot(),
			cursor: 14,
			runtime: {
				...presetSwitchSnapshot().runtime!,
				scope: { ...scope, presetId: "beta", generation: 2 },
				session: { presetId: "beta", sessionId: "session" },
			},
			ui: {
				v: 1,
				revision: 2,
				view: {},
				drafts: [
					{ key: { presetId: "beta", sessionId: "session", channelId: "main" }, text: "切换后应恢复", updatedAt: 2 },
				],
				updatedAt: 2,
			},
		},
		14,
	);
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("切换后应恢复");
	expect(gui.select(".preset-switch-progress").textContent).toContain("Beta");
});

test("continuing a session in another preset uses the same risky-switch review", async () => {
	const other = { presetId: "beta", sessionId: "beta-session" };
	const gui = await workbench(new Map(), {
		...presetSwitchSnapshot({ permissions: "auto" }),
		workspace: {
			...presetSwitchSnapshot().workspace,
			sessions: [{ key: other, title: "Beta 的旧会话", updatedAt: 2, active: false }],
		},
	});
	gui.control(true);
	gui.select("[data-continue-session]").click();
	await Bun.sleep(0);
	expect(gui.commands.some(item => item.type === "presets.select")).toBe(false);
	const review = gui.select(".preset-switch-review");
	expect(review.textContent).toContain("Beta");
	expect(review.textContent).toContain("Beta 的旧会话");
	gui.select("#preset-switch-confirm").click();
	await Bun.sleep(0);
	expect(gui.commands.findLast(item => item.type === "presets.select")).toMatchObject({
		presetId: "beta",
		sessionId: "beta-session",
	});
});

test("the runtime panel offers preset switching and a failed select reverts the choice", async () => {
	const gui = await workbench();
	gui.control(true);
	const alphaSession = { presetId: "alpha", sessionId: "a1" };
	gui.emit(
		"snapshot",
		{
			...snapshot,
			cursor: 9,
			workspace: {
				...snapshot.workspace,
				presets: [
					{ id: "alpha", label: "Alpha", light: false },
					{ id: "legacy", label: "legacy", light: false },
				],
			},
			runtime: {
				...snapshot.runtime!,
				status: "idle",
				jobs: [],
				scope: { ...scope, presetId: "alpha", sessionId: "a1", generation: 2 },
				session: alphaSession,
			},
			pending: [],
		},
		9,
	);
	gui.select("[data-panel=runtime]").click();
	const select = gui.select<HTMLSelectElement>("#preset-select");
	expect(select.querySelectorAll("option")).toHaveLength(2);
	expect(select.value).toBe("alpha");
	// The dropdown only opens a capability preview; switching needs confirmation.
	choose(gui, "legacy");
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "presets.select")).toBe(false);
	expect(gui.document.body.textContent).toContain("切换到 legacy 前请确认");
	expect(gui.document.body.textContent).toContain("临时工具/技能/MCP 授权和本会话操作许可全部清空");
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "presets.select", presetId: "legacy" });
	gui.reply({ commandId: command.commandId, ok: false, message: "预设不可用" });
	await Bun.sleep(0);
	expect(gui.select(".notices").textContent).toContain("预设不可用");
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("alpha");
	// A successful switch re-renders from the fresh scope once the server
	// confirms and the replacement worker's snapshot lands.
	choose(gui, "legacy");
	await Bun.sleep(0);
	gui.select("#preset-preview-confirm").click();
	await Bun.sleep(0);
	const retry = gui.commands.at(-1)!;
	gui.reply({ commandId: retry.commandId, ok: true, data: { preset: "legacy" } });
	gui.emit(
		"runtime",
		{
			...snapshot.runtime!,
			scope: { ...scope, presetId: "legacy", sessionId: "a1", generation: 3 },
			session: { presetId: "legacy", sessionId: "a1" },
		},
		10,
	);
	expect(gui.select<HTMLSelectElement>("#preset-select").value).toBe("legacy");
});

const linkedSession = { presetId: "other", sessionId: "old-session", title: "联调会话" };
const projectTask = {
	id: "task-1",
	number: 1,
	title: "联调验收",
	stage: "review" as const,
	focused: true,
	description: "重新连接后保留会话",
	acceptance: ["重新连接后重放消息"],
	sessions: [linkedSession],
	waiting: { kind: "user" as const, reason: "确认回归结果" },
	evidence: [],
	updatedAt: 1,
	revision: 1,
};
const projectFixture: ProjectSnapshotWire = {
	v: 1,
	projectId: scope.projectId,
	workspace: "/fixture",
	revision: 1,
	updatedAt: 1,
	tasks: [
		projectTask,
		{
			...projectTask,
			id: "task-2",
			title: "等外部服务",
			stage: "active",
			focused: false,
			waiting: { kind: "dependency", reason: "服务维护" },
			sessions: [],
		},
	],
};

test("the project view groups decisions once and returns from a linked session to the same task", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("project", projectFixture);
	const capsule = gui.select("#project-capsule");
	expect(capsule.textContent).toContain("等你 1");
	capsule.click();
	expect(gui.document.querySelectorAll('[data-task-group="waiting"] [data-project-task]')).toHaveLength(1);
	expect(gui.select('[data-project-task="task-1"]').textContent).toContain(projectTask.acceptance[0]!);
	gui.select('[data-task-session="old-session"]').click();
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "sessions.read", session: { presetId: "other", sessionId: "old-session" } });
	gui.reply({ commandId: command.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	expect(gui.select("#close-preview").textContent).toContain("返回任务");
	gui.select("#close-preview").click();
	expect(gui.document.querySelector('[data-project-task="task-1"] [data-task-session="old-session"]')).not.toBeNull();
});

test("continuing a linked conversation requests its exact preset and session", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project: projectFixture,
		workspace: { ...snapshot.workspace, presets: [{ id: "other", label: "联调预设", light: false }] },
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	gui.select("#project-capsule").click();
	gui.select('[data-task-session="old-session"]').click();
	const read = gui.commands.at(-1)!;
	gui.reply({ commandId: read.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	expect(gui.select("#preview-activate").textContent).toContain("联调预设");
	expect(gui.commands.some(command => command.type === "presets.select")).toBe(false);
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({ type: "presets.select", presetId: "other", sessionId: "old-session" });
});

test("a cross-preset switch without a local title names the target clearly", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project: projectFixture,
		workspace: { ...snapshot.workspace, presets: [{ id: "other", label: "联调预设", light: false }] },
		runtime: { ...snapshot.runtime!, status: "idle", permissions: "auto", jobs: [] },
	});
	gui.select("#project-capsule").click();
	gui.select('[data-task-session="old-session"]').click();
	const read = gui.commands.at(-1)!;
	gui.reply({ commandId: read.commandId, ok: true, data: { page: { session: linkedSession, entries: [] } } });
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "presets.select")).toBe(false);
	const review = gui.select(".preset-switch-review");
	expect(review.textContent).toContain("目标会话：联调预设 中的会话");
	expect(review.textContent).toContain("old-session");
});

test("a rejected acceptance keeps the evidence and can retry after refreshing the task", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", { ...snapshot, cursor: 2, project: projectFixture });
	const initialRead = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ commandId: initialRead.commandId, ok: true, data: { project: projectFixture } });
	gui.select("#project-capsule").click();
	gui.select('[data-action="accept"]').click();
	const evidence = gui.select<HTMLTextAreaElement>('#task-form [name="summary"]');
	evidence.value = "回归用例通过";
	gui.dispatch(evidence, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "project.apply", expectedRevision: 1, command: { type: "accept" } });
	gui.reply({ commandId: command.commandId, ok: false, code: "conflict" });
	await Bun.sleep(0);
	const read = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ commandId: read.commandId, ok: true, data: { project: { ...projectFixture, revision: 2 } } });
	expect(gui.select<HTMLTextAreaElement>('#task-form [name="summary"]').value).toBe("回归用例通过");
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
		command: { type: "accept", evidence: { kind: "user", summary: "回归用例通过" } },
	});
});

async function openLinkedTaskForTest(
	task: ProjectSnapshotWire["tasks"][number] = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
	},
	ui?: WorkspaceUiStateWire,
	extraTasks: ProjectSnapshotWire["tasks"] = [],
) {
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task, ...extraTasks] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		...(ui ? { ui } : {}),
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	openProjectPanel(gui);
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();
	return { gui, project, task };
}

async function openTaskBoardForTest(task: ProjectSnapshotWire["tasks"][number]) {
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();
	return { gui, project };
}

async function openTaskBriefChoiceForTest(existing: string) {
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: existing, updatedAt: 1 }],
		updatedAt: 1,
	};
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	return { gui, project, task, ui };
}

test("saving a title-only task separates it from linked drafts and does not queue any work", async () => {
	const linked = { ...projectTask, stage: "queued" as const, focused: false, waiting: undefined, sessions: [session] };
	const { gui, project } = await openLinkedTaskForTest(linked);
	gui.select("#create-task").click();
	const title = gui.select<HTMLInputElement>("#task-form-title");
	title.value = "核对文档";
	gui.dispatch(title, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	const create = gui.commands.at(-1)!;
	expect(create).toMatchObject({ type: "project.apply", command: { type: "create", title: "核对文档" } });
	const task = {
		...linked,
		id: "task-2",
		number: 2,
		title: "核对文档",
		sessions: [],
		description: "",
		acceptance: [],
	};
	gui.reply({
		ok: true,
		commandId: create.commandId,
		data: { project: { ...project, revision: 2, tasks: [linked, task] } },
	});
	await Bun.sleep(0);
	const panel = gui.select(".project-panel");
	expect(panel.textContent).toContain("不会自动开始");
	expect(panel.textContent).not.toContain("排队");
	expect(panel.querySelector('[data-project-task="task-2"] summary')?.textContent).toContain("待开始");
	expect(panel.querySelector('[data-project-task="task-1"] summary')?.textContent).toContain("待发送");
	expect(gui.select('[data-task-primary="task-2"]').textContent).toContain("准备说明");
	expect(gui.commands.some(c => c.type === "sessions.new" || c.type === "chat.submit")).toBe(false);
});

test("opening a task from its card prepares an editable brief and never submits a message", async () => {
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [],
		nextStep: "先核对 768K 原文",
		description: "确认大文件读取路径",
	};
	const { gui, project } = await openTaskBoardForTest(task);
	expect(gui.select(".task-next-step").textContent).toContain("先核对 768K 原文");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const create = gui.commands.at(-1)!;
	expect(create.type).toBe("sessions.new");
	expect(gui.select<HTMLButtonElement>("[data-task-primary]").disabled).toBe(true);
	const newSession = { presetId: session.presetId, sessionId: "minted-by-server" };
	gui.reply({ ok: true, commandId: create.commandId, data: { session: newSession } });
	await Bun.sleep(0);
	const apply = gui.commands.at(-1)!;
	expect(apply).toMatchObject({
		type: "project.apply",
		expectedRevision: 1,
		command: { type: "startSession", taskId: task.id, session: newSession },
	});
	// Linking the session must not claim the task is already active.
	gui.reply({
		ok: true,
		commandId: apply.commandId,
		data: { project: { ...project, revision: 2, tasks: [{ ...task, sessions: [newSession] }] } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	expect(gui.commands.filter(c => c.type === "sessions.new")).toHaveLength(1);
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	expect(
		gui.commands.some(
			c => c.type === "project.apply" && c.command.type === "stage" && c.command.stage === "active",
		),
	).toBe(false);

	// The new session becomes visible; the prepared brief appears as an
	// ordinary unsaved draft containing the objective, next step and criteria.
	gui.emit("runtime", {
		...snapshot.runtime!,
		scope: { ...scope, sessionId: newSession.sessionId, generation: 2 },
		session: newSession,
		status: "idle",
		jobs: [],
	});
	await Bun.sleep(0);
	const draftValue = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(draftValue).toContain("任务：T1 · 联调验收");
	expect(draftValue).toContain("确认大文件读取路径");
	expect(draftValue).toContain("先核对 768K 原文");
	expect(draftValue).toContain("重新连接后重放消息");
	expect(gui.select("#task-start-hint").textContent).toContain("发送后开始执行");
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
	gui.runTimer(500);
	await Bun.sleep(0);
	const savedDraft = gui.commands.findLast(c => c.type === "ui.save");
	expect(savedDraft).toMatchObject({
		type: "ui.save",
		update: {
			drafts: [{ key: { ...newSession, channelId: "main" }, text: expect.stringContaining("先核对 768K 原文") }],
		},
	});

	gui.select("#project-capsule").click();
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
});

test("a cross-session linked task brief applies on the real runtime-before-result event order", async () => {
	const target = { presetId: session.presetId, sessionId: "linked-target" };
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [target],
		description: "确认大文件读取路径",
		nextStep: "先核对 768K 原文",
	};
	const runtimeEvent = (sessionId: string, generation: number) => ({
		...snapshot.runtime!,
		scope: { ...scope, sessionId, generation },
		session: { presetId: session.presetId, sessionId },
		status: "idle" as const,
		jobs: [],
	});

	// Empty target session: non-target runtime events must not apply the brief;
	// the target runtime event (arriving before the command result) must.
	const { gui } = await openTaskBoardForTest(task);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const activate = gui.commands.at(-1)!;
	expect(activate).toMatchObject({ type: "sessions.activate", session: target });
	const unrelated = { presetId: session.presetId, sessionId: "unrelated-session" };
	gui.emit("runtime", runtimeEvent(unrelated.sessionId, 2));
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	gui.emit("runtime", runtimeEvent(target.sessionId, 3));
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("先核对 768K 原文");
	// The command result arrives after the runtime event; the applied brief stays.
	gui.reply({ commandId: activate.commandId, ok: true });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
	expect(gui.document.querySelector(".project-panel")).toBeNull();
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// Existing target draft: the same event order must surface the comparison.
	const { gui: withDraft } = await openTaskBoardForTest(task);
	withDraft.emit("ui", {
		v: 1,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [{ key: { ...target, channelId: "main" }, text: "目标会话已有草稿", updatedAt: 1 }],
	});
	await Bun.sleep(0);
	withDraft.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const activateWithDraft = withDraft.commands.findLast(command => command.type === "sessions.activate")!;
	withDraft.emit("runtime", runtimeEvent(target.sessionId, 2));
	await Bun.sleep(0);
	const choice = withDraft.select(".task-draft-choice");
	expect(choice.textContent).toContain("目标会话已有草稿");
	expect(choice.textContent).toContain("任务：T1 · 联调验收");
	withDraft.reply({ commandId: activateWithDraft.commandId, ok: true });
	await Bun.sleep(0);
	expect(withDraft.select(".task-draft-choice")).not.toBeNull();
	withDraft.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(withDraft.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
});

test("an existing session draft is not overwritten and the task brief offers a choice", async () => {
	const existing = "我自己正在写的消息，不要覆盖";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: existing, updatedAt: 1 }],
		updatedAt: 1,
	};
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain(existing);
	expect(choice.textContent).toContain("先核对 768K 原文");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(existing);
	expect(
		gui.commands.some(
			c => c.type === "ui.save" && JSON.stringify(c.update).includes("先核对 768K 原文"),
		),
	).toBe(false);
	gui.select('[data-task-draft-choice="existing"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(existing);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
});

test("the task brief choice gates sending and both versions remain swappable", async () => {
	const existing = "我自己正在写的消息，不要覆盖";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: existing, updatedAt: 1 }],
		updatedAt: 1,
	};
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice")).not.toBeNull();

	// Enter must not send the existing draft while the choice is unresolved.
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	expect(gui.select<HTMLButtonElement>("#composer button[type=submit]").disabled).toBe(true);
	expect(gui.select(".notices").textContent).toContain("请先选择保留现有草稿还是改用任务说明");

	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	const prepared = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(prepared).toContain("任务：T1 · 联调验收");
	expect(prepared).toContain("先核对 768K 原文");
	gui.runTimer(500);
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(save).toMatchObject({ type: "ui.save", update: { drafts: [{ text: prepared }] } });
	gui.reply({
		ok: true,
		commandId: save.commandId,
		data: { ui: { ...ui, revision: 2, drafts: [{ key: { ...session, channelId: "main" }, text: prepared }] } },
	});
	await Bun.sleep(0);

	// After choosing the brief, the normal send path works.
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit).toMatchObject({ type: "chat.submit", text: expect.stringContaining("任务：T1") });
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(submit).toMatchObject({taskStart:{taskId:task.id,requestId:submit.commandId}});
	expect(gui.commands.some(command=>command.type==="project.apply" && command.command.type==="stage")).toBe(false);
	gui.reply({
		ok:true,
		commandId:gui.commands.findLast(command=>command.type==="project.read")!.commandId,
		data: { project: { ...project, revision: 2, tasks: [{ ...task, stage: "active" }] } },
	});
	await Bun.sleep(0);

	// The original draft remains recoverable on this page after switching.
	gui.select("#project-capsule").click();
	const restore = gui.select<HTMLButtonElement>('[data-action="restore-task-draft"]');
	expect(restore.textContent).toContain("刷新后不可用");
	restore.click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(existing);
});

test("edited task brief and personal draft survive repeated switches, save failure and session changes", async () => {
	const personal = "原草稿A";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 1 }],
		updatedAt: 1,
	};
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });

	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const briefBase = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(briefBase).toContain("任务：T1");

	// Edit the adopted brief, then ask for the original draft. The switch must
	// show both texts and keep the edited brief untouched until confirmed.
	const briefEdit = `${briefBase}\n任务说明补充B`;
	replaceDraft(gui, briefEdit);
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdit);
	const firstChoice = gui.select(".task-draft-choice");
	expect(firstChoice.textContent).toContain("任务说明补充B");
	expect(firstChoice.textContent).toContain("原草稿A");
	// The visible task brief auto-saves; only the original draft is page-only.
	expect(firstChoice.textContent).toContain("当前任务说明（输入框，自动保存）");
	expect(firstChoice.textContent).toContain("原草稿（仅本页）");
	expect(firstChoice.textContent).toContain("任务说明会随草稿自动保存");
	expect(firstChoice.textContent).toContain("原草稿仅保留在本页");
	expect(firstChoice.textContent).toContain("刷新或切换项目后不可用");
	expect(firstChoice.textContent).toContain("切换不会发送消息");
	expect(firstChoice.textContent).not.toContain("两版都只保留在本页");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	const personalEdit = `${personal}\n原草稿补充C`;
	replaceDraft(gui, personalEdit);

	// Switch back to the brief and confirm both edits are intact.
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	const secondChoice = gui.select(".task-draft-choice");
	expect(secondChoice.textContent).toContain("任务说明补充B");
	expect(secondChoice.textContent).toContain("原草稿补充C");
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务说明补充B");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).not.toContain("原草稿补充C");

	// Two more round trips: the latest text of each side is preserved.
	for (let round = 0; round < 2; round++) {
		openProjectPanel(gui);
		gui.select('[data-action="restore-task-draft"]').click();
		await Bun.sleep(0);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personalEdit);
		openProjectPanel(gui);
		gui.select('[data-action="load-task-draft"]').click();
		await Bun.sleep(0);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdit);
	}

	// A failed save must leave the visible draft and both copies in place.
	gui.runTimer(500);
	await Bun.sleep(0);
	const failingSave = gui.commands.findLast(command => command.type === "ui.save")!;
	gui.reply({ ok: false, code: "failed", commandId: failingSave.commandId, message: "保存失败" });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdit);
	openProjectPanel(gui);
	expect(gui.document.querySelector('[data-action="load-task-draft"]')).not.toBeNull();
	expect(gui.document.querySelector('[data-action="restore-task-draft"]')).not.toBeNull();
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// Switching sessions and coming back keeps both page-only copies.
	const otherScope = { ...scope, sessionId: "session-b", generation: 2 };
	gui.emit("runtime", {
		scope: otherScope,
		session: { presetId: otherScope.presetId, sessionId: otherScope.sessionId },
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	gui.emit("runtime", {
		...snapshot.runtime!,
		status: "idle",
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdit);
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personalEdit);
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdit);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("re-entering the task card while editing keeps the current brief and offers the original", async () => {
	const personal = "服务器旧稿A";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 1 }],
		updatedAt: 1,
	};
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });

	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	const edited = `${brief}\n未保存的任务说明补充B`;
	replaceDraft(gui, edited);

	// The server still holds the older personal draft. Re-entering the card must
	// use the textarea text, not that saved copy, so it has nothing to ask.
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// The original draft is still offered as the other side, compared against the
	// edited brief that is actually in the input box.
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain("未保存的任务说明补充B");
	expect(choice.textContent).toContain(personal);
	expect(choice.textContent).toContain("当前任务说明（输入框，自动保存）");
	expect(choice.textContent).toContain("原草稿（仅本页）");
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();

	// The edited brief was not lost: switch to the personal copy and load the
	// brief again by its own menu entry.
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
});

test("opening a task linked to another session never borrows the current session's draft", async () => {
	const sessionA = { presetId: "fixture", sessionId: "session-a" };
	const sessionB = { presetId: "fixture", sessionId: "session-b" };
	const task = {
		...projectTask,
		id: "task-linked-a",
		stage: "queued" as const,
		waiting: undefined,
		sessions: [sessionA],
		nextStep: "先核对 768K 原文",
	};
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [
			{ key: { ...sessionA, channelId: "main" }, text: "会话A的服务器草稿", updatedAt: 1 },
			{ key: { ...sessionB, channelId: "main" }, text: "会话B的服务器草稿", updatedAt: 1 },
		],
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		pending: [],
		project,
		ui,
		runtime: {
			...snapshot.runtime!,
			scope: { ...scope, sessionId: sessionA.sessionId },
			session: sessionA,
			status: "idle",
			jobs: [],
		},
	});
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("会话A的服务器草稿");

	// Load the task in A so taskDraftVisible points at (T, A). Keeping the
	// original draft leaves it visible when we switch to B.
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("会话A的服务器草稿");

	gui.emit("runtime", {
		scope: { ...scope, sessionId: sessionB.sessionId, generation: 2 },
		session: sessionB,
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("会话B的服务器草稿");

	// The stale taskDraftVisible still points at (T, A). Opening the task from B
	// must not build a comparison from B's text.
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	const activate = gui.commands.findLast(command => command.type === "sessions.activate")!;
	expect(activate).toMatchObject({ session: sessionA });
	gui.reply({ ok: true, commandId: activate.commandId });
	await Bun.sleep(0);
	gui.emit("runtime", {
		scope: { ...scope, sessionId: sessionA.sessionId, generation: 3 },
		session: sessionA,
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("会话A的服务器草稿");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).not.toBe("会话B的服务器草稿");
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain("会话A的服务器草稿");
	expect(choice.textContent).not.toContain("会话B的服务器草稿");
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("会话A的服务器草稿");
});

test("switching between two queued tasks in one session compares against the visible draft", async () => {
	const first = {
		...projectTask,
		id: "task-t1",
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const second = {
		...first,
		id: "task-t2",
		number: 2,
		title: "第二个任务",
		nextStep: "第二个任务说明",
	};
	const project = { ...projectFixture, tasks: [first, second] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [{ key: { ...session, channelId: "main" }, text: "服务器旧稿A", updatedAt: 1 }],
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });

	openProjectPanel(gui);
	gui.select('[data-project-task="task-t1"] [data-task-primary]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const firstBrief = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(firstBrief).toContain("任务：T1");

	openProjectPanel(gui);
	gui.select('[data-project-task="task-t2"] [data-task-primary]').click();
	await Bun.sleep(0);
	const choice = gui.select(".task-draft-choice");
	// The existing side is what the textarea actually shows, not the older
	// server draft that was loaded before T1's brief.
	expect(choice.textContent).toContain("任务：T1");
	expect(choice.textContent).not.toContain("服务器旧稿A");
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	const kept = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(kept).toContain("任务：T1");
	expect(kept).not.toContain("服务器旧稿A");
});

test("opening a task whose session has a local draft compares against that local draft", async () => {
	const sessionA = { presetId: "fixture", sessionId: "session-a" };
	const sessionB = { presetId: "fixture", sessionId: "session-b" };
	const task = {
		...projectTask,
		id: "task-local-a",
		stage: "queued" as const,
		waiting: undefined,
		sessions: [sessionA],
		nextStep: "先核对 768K 原文",
	};
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [
			{ key: { ...sessionA, channelId: "main" }, text: "服务器A草稿", updatedAt: 1 },
			{ key: { ...sessionB, channelId: "main" }, text: "会话B草稿", updatedAt: 1 },
		],
	};
	const storage = new Map([
		[
			"my-agent-draft:" + JSON.stringify([scope.projectId, sessionA.presetId, sessionA.sessionId, "main"]),
			JSON.stringify({ text: "本地A草稿", baseText: "服务器A草稿", baseRevision: 1, updatedAt: 1 }),
		],
	]);
	const gui = await workbench(storage, {
		...snapshot,
		pending: [],
		project,
		ui,
		runtime: {
			...snapshot.runtime!,
			scope: { ...scope, sessionId: sessionB.sessionId },
			session: sessionB,
			status: "idle",
			jobs: [],
		},
	});
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });

	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const activate = gui.commands.findLast(command => command.type === "sessions.activate")!;
	gui.reply({ ok: true, commandId: activate.commandId });
	await Bun.sleep(0);
	gui.emit("runtime", {
		scope: { ...scope, sessionId: sessionA.sessionId, generation: 2 },
		session: sessionA,
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("本地A草稿");
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain("本地A草稿");
	expect(choice.textContent).not.toContain("服务器A草稿");
});

test("a server draft update while a task comparison is open asks the user to reopen it", async () => {
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [{ key: { ...session, channelId: "main" }, text: "初始服务器稿", updatedAt: 1 }],
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice").textContent).toContain("初始服务器稿");

	gui.emit("ui", {
		v: 1,
		revision: 2,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: "服务器新稿", updatedAt: 2 }],
		updatedAt: 2,
	});
	await Bun.sleep(0);
	// The stale comparison is closed instead of rolling the textarea back to its
	// old snapshot; the task card can rebuild it from the new text.
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("服务器新稿");
	expect(gui.select(".notices").textContent).toContain("服务器草稿已更新");
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	const refreshed = gui.select(".task-draft-choice");
	expect(refreshed.textContent).toContain("服务器新稿");
	expect(refreshed.textContent).not.toContain("初始服务器稿");
});

test("an auto-saved task brief refreshes the restore comparison before switching", async () => {
	const personal = "原草稿A";
	const { gui, ui } = await openTaskBriefChoiceForTest(personal);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	const edited = `${brief}\n补充B`;
	replaceDraft(gui, edited);

	// Open the restore comparison while the edited brief is still unsaved.
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice").textContent).toContain("补充B");
	expect(gui.select(".task-draft-choice").textContent).toContain(personal);

	// The editor auto-saves the visible brief while the comparison is open.
	gui.runTimer(500);
	await Bun.sleep(0);
	const briefSave = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(briefSave).toMatchObject({ type: "ui.save", update: { drafts: [{ text: edited }] } });
	gui.reply({
		ok: true,
		commandId: briefSave.commandId,
		data: {
			ui: {
				...ui,
				revision: 2,
				drafts: [{ key: { ...session, channelId: "main" }, text: edited, updatedAt: 2 }],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).not.toBeNull();

	// Switching to the original draft must save against the newer server text,
	// not the server text captured when the comparison opened.
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	gui.runTimer(500);
	await Bun.sleep(0);
	const originalSave = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(originalSave).toMatchObject({
		type: "ui.save",
		expectedRevision: 2,
		update: { drafts: [{ text: personal }] },
	});
	gui.reply({
		ok: true,
		commandId: originalSave.commandId,
		data: {
			ui: {
				...ui,
				revision: 3,
				drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 3 }],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);

	// The original draft is still a page copy and can be switched both ways.
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("an empty or whitespace draft prefills the task brief without an empty comparison", async () => {
	for (const draftText of ["", "   "]) {
		const task = {
			...projectTask,
			stage: "queued" as const,
			waiting: undefined,
			sessions: [session],
			nextStep: "先核对 768K 原文",
		};
		const project = { ...projectFixture, tasks: [task] };
		const ui = {
			v: 1 as const,
			revision: 1,
			view: {},
			updatedAt: 1,
			drafts: [{ key: { ...session, channelId: "main" }, text: draftText, updatedAt: 1 }],
		};
		const gui = await workbench(new Map(), {
			...snapshot,
			pending: [],
			project,
			ui,
			runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
		});
		gui.control(true);
		const initial = gui.commands.findLast(item => item.type === "project.read");
		if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
		openProjectPanel(gui);
		gui.select("[data-task-primary]").click();
		await Bun.sleep(0);
		expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
		const textarea = gui.select<HTMLTextAreaElement>("#draft");
		expect(textarea.value).toContain("任务：T1");
		expect(textarea.hasAttribute("readonly")).toBe(false);
		expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	}
});

test("a draft conflict disables task draft switching until it is resolved", async () => {
	const { gui } = await openTaskBriefChoiceForTest("原草稿A");
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const edited = `${gui.select<HTMLTextAreaElement>("#draft").value}\n未保存补充`;
	replaceDraft(gui, edited);

	// Open a task-version comparison while the edit is still unsaved.
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice")).not.toBeNull();

	// Another window saves a different draft. The conflict owns the composer,
	// and the stale task comparison must not stay actionable.
	gui.emit("ui", {
		v: 1,
		revision: 2,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: "另一窗口草稿", updatedAt: 2 }],
		updatedAt: 2,
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	expect(gui.select(".draft-conflict").textContent).toContain("草稿冲突");
	openProjectPanel(gui);
	const load = gui.document.querySelector<HTMLButtonElement>('[data-action="load-task-draft"]');
	const restore = gui.document.querySelector<HTMLButtonElement>('[data-action="restore-task-draft"]');
	expect(load).not.toBeNull();
	expect(restore).not.toBeNull();
	expect(load?.disabled).toBe(true);
	expect(restore?.disabled).toBe(true);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("a conflicting draft with the same heading cannot impersonate the local task brief", async () => {
	for (const choice of ["local", "server"]) {
		const { gui } = await openLinkedTaskForTest();
		gui.select("[data-task-primary]").click();
		const local = gui.select<HTMLTextAreaElement>("#draft").value;
		const server = `${local}\n来自另一窗口`;
		gui.emit("ui", {
			v: 1,
			revision: 2,
			view: {},
			drafts: [{ key: { ...session, channelId: "main" }, text: server, updatedAt: 2 }],
			updatedAt: 2,
		});
		expect(gui.document.querySelector("#task-start-hint:not([hidden])")).toBeNull();
		gui.select(`[data-draft-conflict="${choice}"]`).click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(choice === "local" ? local : server);
		const hint = gui.document.querySelector("#task-start-hint:not([hidden])");
		expect(!!hint).toBe(choice === "local");
		gui.dispatch(gui.select("#composer"), "submit");
		const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
		gui.reply({ ok: true, commandId: submit.commandId });
		await Bun.sleep(0);
		expect(!!submit.taskStart).toBe(choice === "local");
		expect(gui.commands.some(c => c.type === "project.apply" && c.command.type === "stage")).toBe(false);
	}
});

test("resolving a draft conflict preserves both task draft copies", async () => {
	const personal = "原草稿A";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const project = { ...projectFixture, tasks: [task] };
	const initialUi = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 1 }],
	};
	async function conflictGui() {
		const gui = await workbench(new Map(), {
			...snapshot,
			pending: [],
			project,
			ui: initialUi,
			runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
		});
		gui.control(true);
		const read = gui.commands.findLast(item => item.type === "project.read");
		if (read) gui.reply({ commandId: read.commandId, ok: true, data: { project } });
		openProjectPanel(gui);
		gui.select("[data-task-primary]").click();
		await Bun.sleep(0);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		const brief = gui.select<HTMLTextAreaElement>("#draft").value;
		const savedBrief = `${brief}\n已保存补充`;
		replaceDraft(gui, savedBrief);
		gui.runTimer(500);
		await Bun.sleep(0);
		const save = gui.commands.findLast(command => command.type === "ui.save")!;
		expect(save).toMatchObject({ type: "ui.save", update: { drafts: [{ text: savedBrief }] } });
		gui.reply({
			ok: true,
			commandId: save.commandId,
			data: {
				ui: {
					...initialUi,
					revision: 2,
					drafts: [{ key: { ...session, channelId: "main" }, text: savedBrief, updatedAt: 2 }],
				},
			},
		});
		await Bun.sleep(0);
		const edited = `${savedBrief}\n未保存第三段`;
		replaceDraft(gui, edited);
		// Another window saves the personal copy. Adopting it must restore its
		// identity without replacing the local task brief.
		gui.emit("ui", {
			v: 1,
			revision: 3,
			view: {},
			drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 3 }],
			updatedAt: 3,
		});
		await Bun.sleep(0);
		expect(gui.document.querySelector('[data-draft-conflict="local"]')).not.toBeNull();
		return { gui, edited };
	}

	// Adopting the local copy must save the brief text, not overwrite personal A.
	{
		const { gui, edited } = await conflictGui();
		gui.select('[data-draft-conflict="local"]').click();
		await Bun.sleep(0);
		const save = gui.commands.findLast(command => command.type === "ui.save")!;
		expect(save).toMatchObject({
			type: "ui.save",
			expectedRevision: 3,
			update: { drafts: [{ text: edited }] },
		});
		gui.reply({
			ok: true,
			commandId: save.commandId,
			data: {
				ui: {
					...initialUi,
					revision: 4,
					drafts: [{ key: { ...session, channelId: "main" }, text: edited, updatedAt: 4 }],
				},
			},
		});
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
		openProjectPanel(gui);
		gui.select('[data-action="restore-task-draft"]').click();
		await Bun.sleep(0);
		expect(gui.select(".task-draft-choice").textContent).toContain(personal);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
		openProjectPanel(gui);
		gui.select('[data-action="load-task-draft"]').click();
		await Bun.sleep(0);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
	}

	// Adopting the server copy must also keep the edited brief available.
	{
		const { gui, edited } = await conflictGui();
		gui.select('[data-draft-conflict="server"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
		openProjectPanel(gui);
		gui.select('[data-action="load-task-draft"]').click();
		await Bun.sleep(0);
		expect(gui.select(".task-draft-choice").textContent).toContain(personal);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(edited);
		openProjectPanel(gui);
		gui.select('[data-action="restore-task-draft"]').click();
		await Bun.sleep(0);
		gui.select('[data-task-draft-choice="prepared"]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	}

	// A forced click from a read-only tab must not resolve/write the conflict.
	{
		const { gui } = await conflictGui();
		const beforeSaves = gui.commands.filter(command => command.type === "ui.save").length;
		gui.control(false);
		const local = gui.select<HTMLButtonElement>('[data-draft-conflict="local"]');
		expect(local.disabled).toBe(true);
		gui.dispatch(local, "click");
		await Bun.sleep(0);
		expect(gui.commands.filter(command => command.type === "ui.save")).toHaveLength(beforeSaves);
		expect(gui.select(".draft-conflict")).not.toBeNull();
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
		expect(gui.select(".notices").textContent).toContain("只读窗口不能处理草稿冲突");
	}
});

test("sending or clearing a task brief stops later messages from overwriting its copy", async () => {
	const personal = "原草稿A";
	const { gui, project, task } = await openTaskBriefChoiceForTest(personal);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	const briefEdited = `${brief}\n原任务说明补充`;
	replaceDraft(gui, briefEdited);

	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit.text).toContain("原任务说明补充");
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	const stage = gui.commands.findLast(command => command.type === "project.read");
	if (stage)
		gui.reply({
			ok: true,
			commandId: stage.commandId,
			data: { project: { ...project, revision: 2, tasks: [{ ...task, stage: "active" }] } },
		});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");

	// A normal follow-up must not become the task brief copy.
	replaceDraft(gui, "后续普通消息");
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain("后续普通消息");
	expect(choice.textContent).toContain("原任务说明补充");
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdited);

	// Clearing to whitespace and typing again also leaves the brief copy intact.
	replaceDraft(gui, "   ");
	replaceDraft(gui, "后续第二段");
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	const secondChoice = gui.select(".task-draft-choice");
	expect(secondChoice.textContent).toContain("后续第二段");
	expect(secondChoice.textContent).toContain("原任务说明补充");
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(briefEdited);
});

async function openThirdDraftComparison(third: string) {
	const personal = "原草稿A";
	const { gui, ui } = await openTaskBriefChoiceForTest(personal);
	gui.select('[data-task-draft-choice="prepared"]').click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	gui.runTimer(500);
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	gui.reply({
		ok: true,
		commandId: save.commandId,
		data: {
			ui: {
				...ui,
				revision: 2,
				drafts: [{ key: { ...session, channelId: "main" }, text: brief, updatedAt: 2 }],
			},
		},
	});
	await Bun.sleep(0);
	gui.emit("ui", {
		v: 1,
		revision: 3,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: third, updatedAt: 3 }],
		updatedAt: 3,
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(third);

	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const choice = gui.select(".task-draft-choice");
	expect(choice.textContent).toContain(third);
	expect(choice.textContent).toContain(brief);
	return { gui, personal, brief };
}

test("switching away from a third draft keeps all three versions reachable after autosave", async () => {
	const third = "第三版C";
	const { gui, personal, brief } = await openThirdDraftComparison(third);
	gui.select('[data-task-draft-choice="prepared"]').click();
	gui.runTimer(500);
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(save).toMatchObject({ expectedRevision: 3, update: { drafts: [{ text: brief }] } });
	gui.reply({
		ok: true,
		commandId: save.commandId,
		data: {
			ui: {
				v: 1,
				view: {},
				revision: 4,
				updatedAt: 4,
				drafts: [{ key: { ...session, channelId: "main" }, text: brief, updatedAt: 4 }],
			},
		},
	});
	await Bun.sleep(0);
	for (const [action, text] of [
		["restore-task-draft", personal],
		["restore-extra-draft", third],
		["load-task-draft", brief],
	] as const) {
		openProjectPanel(gui);
		gui.select(`[data-action="${action}"]`).click();
		expect(gui.select(".task-draft-choice").textContent).toContain(text);
		gui.select('[data-task-draft-choice="prepared"]').click();
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(text);
	}
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("keeping a third draft that contains the task brief marker does not activate the queued task", async () => {
	const third = "第三版C\n任务：T1 · 联调验收";
	const { gui } = await openThirdDraftComparison(third);
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(third);
	expect(gui.select(".notices").textContent).toContain("原草稿仍保留在任务卡");

	// Sending the kept third draft (which contains the brief marker) must not
	// activate the queued task.
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit).toMatchObject({ type: "chat.submit", text: third });
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.filter(command => command.type === "project.apply" && command.command.type === "stage"),
	).toHaveLength(0);
	openProjectPanel(gui);
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
});

test("taking control back keeps a task draft comparison on the server draft baseline", async () => {
	const storage = new Map<string, string>();
	const personal = "原草稿A";
	const task = {
		...projectTask,
		stage: "queued" as const,
		waiting: undefined,
		sessions: [session],
		nextStep: "先核对 768K 原文",
	};
	const project = { ...projectFixture, tasks: [task] };
	const ui = {
		v: 1 as const,
		revision: 1,
		view: {},
		updatedAt: 1,
		drafts: [{ key: { ...session, channelId: "main" }, text: personal, updatedAt: 1 }],
	};
	const gui = await workbench(storage, {
		...snapshot,
		pending: [],
		project,
		ui,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice").textContent).toContain(personal);

	// A local edit sits beside the open comparison. Losing and regaining control
	// takes the keep-local path with the server still holding the old draft.
	replaceDraft(gui, "第三版本地草稿");
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	gui.control(false);
	gui.control(true);
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("第三版本地草稿");
	expect(gui.select(".notices").textContent).not.toContain("服务器草稿已更新");
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	expect(gui.select(".task-draft-choice").textContent).toContain(personal);
});

test("a task draft choice only locks the textarea in the session it belongs to", async () => {
	const { gui } = await openTaskBriefChoiceForTest("保留这段手写草稿");
	expect(gui.select<HTMLTextAreaElement>("#draft").hasAttribute("readonly")).toBe(true);
	const otherScope = { ...scope, sessionId: "session-b", generation: 2 };
	gui.emit("runtime", {
		scope: otherScope,
		session: { presetId: otherScope.presetId, sessionId: otherScope.sessionId },
		status: "idle",
		permissions: "manual",
		plan: false,
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").hasAttribute("readonly")).toBe(false);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle", jobs: [] });
	await Bun.sleep(0);
	// The stale comparison belongs to the previous textarea and is cleared; the
	// task card rebuilds it from the draft now on screen.
	expect(gui.select<HTMLTextAreaElement>("#draft").hasAttribute("readonly")).toBe(false);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).not.toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").hasAttribute("readonly")).toBe(true);
});

test("slash and skill menus stay closed and inert while the task brief choice is open", async () => {
	const { gui } = await openTaskBriefChoiceForTest("/te");
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	expect(gui.document.querySelector("[data-slash]")).toBeNull();
	replaceDraft(gui, "/help");
	await Bun.sleep(0);
	expect(gui.document.querySelector("[data-slash]")).toBeNull();
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select(".notices").textContent).toContain("请先选择");
	expect(gui.select(".task-draft-choice")).not.toBeNull();

	// Steering is also disabled while the two versions are unresolved.
	gui.emit("runtime", {
		...snapshot.runtime!,
		status: "running",
		steeringRunId: "run-1",
		chatWorkRunning: false,
		jobs: [],
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>("#steer-current-task").disabled).toBe(true);
});

test("skill selection cannot rewrite the draft while the task brief choice is open", async () => {
	const { gui } = await openTaskBriefChoiceForTest("$br");
	gui.emit("resources", {
		resources: [
			{
				kind: "skill",
				key: "brainstorming",
				label: "brainstorming",
				enabled: true,
				temporary: false,
				description: "发散讨论",
			},
		],
		tracesEnabled: false,
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector("[data-skill]")).toBeNull();
	gui.keydown(gui.select("#draft"), { key: "Enter" });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("$br");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	expect(gui.select(".notices").textContent).toContain("请先选择");
});

test("a second linked session keeps the edited brief in its original session", async () => {
	const { gui, project, task } = await openTaskBriefChoiceForTest("自己的草稿");
	gui.select('[data-task-draft-choice="prepared"]').click();
	const edited = gui.select<HTMLTextAreaElement>("#draft").value + "\n第一会话补充";
	replaceDraft(gui, edited);
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	gui.select('[data-task-draft-choice="prepared"]').click();
	const next = { ...session, sessionId: "second" };
	gui.emit("project", { ...project, revision: 2, tasks: [{ ...task, sessions: [session, next] }] });
	openProjectPanel(gui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	// The attempted switch may still be saving the current draft.
	const save = gui.commands.findLast(item => item.type === "ui.save");
	if (save?.type === "ui.save") gui.reply({
		commandId: save.commandId, ok: true,
		data: { ui: { v: 1, revision: 2, updatedAt: 2, view: {}, drafts: save.update.drafts } },
	});
	await Bun.sleep(0);
	const activation = gui.commands.findLast(item => item.type === "sessions.activate");
	expect(activation).toMatchObject({ session: next });
	gui.reply({ commandId: activation!.commandId, ok: false, message: "无法切换会话" });
	await Bun.sleep(0);
	openProjectPanel(gui);
	gui.select('[data-action="restore-extra-draft"]').click();
	expect(gui.select(".task-draft-choice").textContent).toContain(edited);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("archiving and restoring a task keeps both edited drafts without starting the task", async () => {
	const personal = "个人草稿 A";
	const { gui, project, task } = await openTaskBriefChoiceForTest(personal);
	gui.select('[data-task-draft-choice="prepared"]').click();
	const brief = `${gui.select<HTMLTextAreaElement>("#draft").value}\n补充 B`;
	replaceDraft(gui, brief);
	gui.emit("project", { ...project, revision: 2, tasks: [{ ...task, archivedAt: 2 }] });
	gui.emit("project", { ...project, revision: 3 });
	openProjectPanel(gui);
	gui.select('[data-action="restore-task-draft"]').click();
	gui.select('[data-task-draft-choice="prepared"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(personal);
	openProjectPanel(gui);
	gui.select('[data-action="load-task-draft"]').click();
	gui.select('[data-task-draft-choice="prepared"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(brief);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("a task cancelled elsewhere closes the brief choice and clears queued briefs", async () => {
	const { gui, project, task } = await openTaskBriefChoiceForTest("保留这段手写草稿");
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	gui.emit("project", {
		...project,
		revision: 2,
		tasks: [{ ...task, cancelled: { reason: "别处取消", at: 2 } }],
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".task-draft-choice")).toBeNull();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	expect(draft.value).toBe("保留这段手写草稿");
	expect(draft.hasAttribute("readonly")).toBe(false);
});

test("a task chip explains a waiting reason before the generic status", async () => {
	const task = {
		...projectTask,
		stage: "queued" as const,
		focus: false,
		waiting: { kind: "user" as const, reason: "等确认" },
		sessions: [session],
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	expect(gui.select(".session-tasks button").getAttribute("title")).toBe("待发送 · 待你决定：等确认");
});

test("a refused first message leaves a linked task in 待发送", async () => {
	const task = { ...projectTask, stage: "queued" as const, waiting: undefined, sessions: [session] };
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	gui.dispatch(draft, "compositionstart");
	draft.value = "开始核对";
	gui.dispatch(draft, "input");
	gui.dispatch(draft, "compositionend");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ ok: false, commandId: submit.commandId, code: "invalid", message: "发送被拒绝" });
	await Bun.sleep(0);
	expect(gui.commands.some(c => c.type === "project.apply" && c.command.type === "stage")).toBe(false);
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
	expect(gui.select(".notices").textContent).toContain("发送被拒绝");
	expect(submit).toBeDefined();
});

test("a refused host task start keeps the task in 待发送 with a visible notice", async () => {
	const task = { ...projectTask, stage: "queued" as const, waiting: undefined, sessions: [session] };
	const { gui, project } = await openLinkedTaskForTest(task);
	// Explicitly open the pending task so its brief is bound to the submission.
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	 expect(submit).toMatchObject({ taskStart: { taskId: task.id, requestId: submit.commandId } });
	gui.reply({ok:false,commandId:submit.commandId,code:"conflict",message:"任务仍为待发送"});
	await Bun.sleep(0);
	const reload = gui.commands.findLast(command => command.type === "project.read")!;
	gui.reply({ ok: true, commandId: reload.commandId, data: { project: { ...project, revision: 2 } } });
	await Bun.sleep(0);
	openProjectPanel(gui);
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
	expect(gui.select(".notices").textContent).toContain("任务仍为待发送");
	expect(gui.commands.filter(c => c.type === "project.apply" && c.command.type === "stage")).toHaveLength(0);
});

test("the first accepted message moves a linked task from 待发送 to 执行中", async () => {
	const task = { ...projectTask, stage: "queued" as const, waiting: undefined, sessions: [session] };
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
	expect(gui.select(".session-tasks button").getAttribute("title")).toBe("待发送：已关联会话，等待发送任务说明");
	// Open the pending task first; its brief is what binds the submission.
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(c => c.type === "chat.submit")!;
	expect(submit).toBeDefined();
	expect(submit.text).toContain("任务：T1 · 联调验收");
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(submit).toMatchObject({taskStart:{taskId:task.id,requestId:submit.commandId}});
	expect(gui.commands.some(c=>c.type==="project.apply"&&c.command.type==="stage")).toBe(false);
	gui.reply({ok:true,commandId:gui.commands.findLast(c=>c.type==="project.read")!.commandId,
		data: { project: { ...project, revision: 2, tasks: [{ ...task, stage: "active" }] } },
	});
	await Bun.sleep(0);
	gui.select("#project-capsule").click();
	expect(gui.document.querySelector('[data-project-task="task-1"] .badge')?.textContent).toBe("执行中");
});

test("cancelling and archiving a task keeps it out of progress and restorable", async () => {
	const task = { ...projectTask, stage: "review" as const, waiting: undefined, sessions: [session] };
	const { gui, project } = await openTaskBoardForTest(task);
	gui.select('[data-action="cancel"]').click();
	const reason = gui.select<HTMLTextAreaElement>('#task-form [name="reason"]');
	reason.value = "重复创建";
	gui.dispatch(reason, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	const cancel = gui.commands.findLast(c => c.type === "project.apply")!;
	expect(cancel).toMatchObject({ command: { type: "cancel", taskId: "task-1", reason: "重复创建" } });
	gui.reply({
		ok: true,
		commandId: cancel.commandId,
		data: {
			project: {
				...project,
				revision: 2,
				tasks: [{ ...task, cancelled: { reason: "重复创建", at: 2 } }],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select("#project-capsule").getAttribute("title")).toContain("已完成 0/0");
	expect(gui.select(".session-tasks button").getAttribute("title")).toBe("已取消：重复创建");
	gui.document.querySelector<HTMLButtonElement>("#task-group-cancelled")?.click();
	expect(gui.select('[data-project-task="task-1"]').textContent).toContain("已取消：重复创建");
	gui.select('[data-action="archive"]').click();
	const archive = gui.commands.findLast(c => c.type === "project.apply")!;
	expect(archive).toMatchObject({ command: { type: "archive", taskId: "task-1" } });
	gui.reply({
		ok: true,
		commandId: archive.commandId,
		data: {
			project: {
				...project,
				revision: 3,
				tasks: [
					{
						...task,
						cancelled: { reason: "重复创建", at: 2 },
						archivedAt: 3,
					},
				],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector('[data-project-task="task-1"]')).toBeNull();
	gui.select("#toggle-archived-tasks").click();
	expect(gui.select(".task-archive").textContent).toContain("不会停止仍在运行的会话");
	gui.select('[data-action="restore"]').click();
	expect(gui.commands.findLast(c => c.type === "project.apply")).toMatchObject({
		command: { type: "restore", taskId: "task-1" },
	});
	expect(gui.commands.some(c => c.type === "sessions.new" || c.type === "sessions.activate")).toBe(false);
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
});

test("a done task shows acceptance history and can be reopened before re-accepting", async () => {
	const task = {
		...projectFixture.tasks[0]!,
		stage: "done" as const,
		waiting: undefined,
		focus: false,
		acceptances: [{ version: 1, at: 1, criteria: ["macOS 成功"], evidence: "macOS 通过" }],
		evidence: [{ kind: "user" as const, summary: "macOS 通过", at: 1 }],
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [task] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	gui.select("#project-capsule").click();
	gui.document.querySelector<HTMLButtonElement>("#task-group-done")?.click();
	const card = gui.select('[data-project-task="task-1"]');
	expect(card.textContent).toContain("验收记录");
	expect(card.textContent).toContain("验收时条件：macOS 成功");
	expect(card.textContent).toContain("依据：macOS 通过");
	expect(card.querySelector('[data-action="accept"]')).toBeNull();
	gui.select('[data-action="edit"]').click();
	expect(gui.select<HTMLTextAreaElement>('#task-form [name="acceptance"]').hasAttribute("readonly")).toBe(true);
	gui.select("#cancel-task-form").click();
	gui.select('[data-action="reopen"]').click();
	expect(gui.commands.findLast(c => c.type === "project.apply")).toMatchObject({
		command: { type: "reopen", taskId: "task-1" },
	});
});

test("an association conflict retries the existing session instead of creating a duplicate", async () => {
	const task = { ...projectTask, stage: "active" as const, waiting: undefined, sessions: [] };
	const { gui, project } = await openTaskBoardForTest(task);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const created = gui.commands.at(-1)!;
	const newSession = { presetId: session.presetId, sessionId: "orphan-retry" };
	gui.reply({ ok: true, commandId: created.commandId, data: { session: newSession } });
	await Bun.sleep(0);
	const write = gui.commands.at(-1)!;
	gui.reply({ ok: false, commandId: write.commandId, code: "conflict" });
	await Bun.sleep(0);
	const reload = gui.commands.findLast(item => item.type === "project.read")!;
	gui.reply({ ok: true, commandId: reload.commandId, data: { project: { ...project, revision: 2 } } });
	expect(gui.select("[data-task-primary]").textContent).toBe("重试关联会话");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
		command: { type: "startSession", taskId: task.id, session: newSession },
	});
	expect(gui.commands.filter(item => item.type === "sessions.new")).toHaveLength(1);
});

test("continues a titled linked session with a valid activation command and keeps separate preview links", async () => {
	const other = { presetId: session.presetId, sessionId: "previous" };
	const latest = { presetId: session.presetId, sessionId: "most-recent" };
	const { gui } = await openTaskBoardForTest({
		...projectTask,
		stage: "active",
		waiting: undefined,
		sessions: [other, { ...latest, title: "已保存的会话标题" }],
		nextStep: "标注边界题",
	});
	expect(gui.document.querySelectorAll("[data-task-session]")).toHaveLength(2);
	expect(gui.select("[data-task-primary]").textContent).toContain("关联会话");
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(parseGuiCommand(gui.commands.at(-1))).toMatchObject({ type: "sessions.activate", session: latest });
	expect(gui.commands.some(item => item.type === "chat.submit")).toBe(false);
	expect(gui.commands.some(item => item.type === "sessions.read" && item.session.sessionId === latest.sessionId)).toBe(
		false,
	);
});

test("edits and clears a task next step without replacing its description", async () => {
	const task = { ...projectTask, nextStep: "旧的下一步", description: "保留背景" };
	const { gui } = await openTaskBoardForTest(task);
	gui.select('[data-action="edit"]').click();
	const next = gui.select<HTMLTextAreaElement>('[name="nextStep"]');
	expect(next.value).toBe(task.nextStep);
	next.value = "";
	gui.dispatch(next, "input");
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		command: { type: "update", taskId: task.id, nextStep: "", description: task.description },
	});
});

test("the effort slider previews the model's available levels and saves the selected step on change", async () => {
	const runtime = {
		...imageSnapshot.runtime!,
		model: { ...imageSnapshot.runtime!.model!, thinkingLevel: "auto" },
		thinkingLevels: ["auto", "low", "high", "max"],
	};
	const gui = await workbench(new Map(), { ...imageSnapshot, runtime, pending: [] });
	gui.control(true);
	const slider = gui.select<HTMLInputElement>('input#thinking-level[type="range"]');
	expect(slider.getAttribute("max")).toBe("3");
	expect(slider.getAttribute("aria-valuetext")).toBe("自动");
	slider.value = "2";
	gui.dispatch(slider, "input");
	expect(slider.getAttribute("aria-valuetext")).toBe("高");
	expect(gui.select("#thinking-value").textContent).toBe("高");
	expect(gui.commands.some(command => command.type === "model.select")).toBe(false);
	gui.dispatch(slider, "change");
	const command = gui.commands.findLast(item => item.type === "model.select")!;
	expect(command).toMatchObject({ type: "model.select", model: { ...runtime.model, thinkingLevel: "high" } });
	gui.emit("runtime", { ...runtime, model: { ...runtime.model, thinkingLevel: "high" } });
	gui.reply({ commandId: command.commandId, ok: true });
	await Bun.sleep(0);
	expect(gui.select<HTMLInputElement>("#thinking-level").value).toBe("2");
	gui.control(false);
	expect(gui.select<HTMLInputElement>("#thinking-level").disabled).toBe(true);
});

test("the composer can switch from manual to automatic approval and back", async () => {
	const runtime = { ...imageSnapshot.runtime!, status: "idle" as const };
	const gui = await workbench(new Map(), { ...imageSnapshot, runtime });
	gui.control(true);
	for (const mode of ["auto", "manual"] as const) {
		const select = gui.select<HTMLSelectElement>(".composer #permissions");
		select.querySelector("option[selected]")?.removeAttribute("selected");
		select.querySelector(`option[value="${mode}"]`)?.setAttribute("selected", "");
		gui.dispatch(select, "change");
		expect(gui.commands.filter(item => item.type === "permissions.set" && item.mode === mode)).toHaveLength(1);
		const command = gui.commands.findLast(item => item.type === "permissions.set")!;
		expect(command).toMatchObject({ type: "permissions.set", mode });
		expect(gui.select<HTMLSelectElement>("#permissions").disabled).toBe(true);
		gui.emit("runtime", { ...runtime, permissions: mode });
		gui.reply({ commandId: command.commandId, ok: true });
		await Bun.sleep(0);
		expect(gui.select<HTMLSelectElement>("#permissions").value).toBe(mode);
		expect(gui.select<HTMLSelectElement>("#permissions").disabled).toBe(false);
	}
});

test("settings commands focus an expanded, interactive select and Escape returns to the composer", async () => {
	for (const narrow of [true, false]) {
		const gui = await workbench(
			new Map(),
			{
				...imageSnapshot,
				runtime: { ...imageSnapshot.runtime!, codeMode: "off" },
				pending: [],
			},
			{ narrow, trackFocus: true },
		);
		gui.control(true);
		for (const command of ["code-mode", "permissions"]) {
			replaceDraft(gui, `/${command}`);
			gui.keydown(gui.select("#draft"), { key: "Enter" });
			const select =
				command === "code-mode"
					? gui.select("#runtime-current[open] #code-mode-select")
					: gui.select(".composer #permissions");
			expect(gui.document.activeElement).toBe(select);
			expect((select.closest(".chat, .project-panel") as HTMLElement & { inert: boolean }).inert).toBe(false);
			gui.keydown(select, { key: "Escape" });
			expect(gui.document.activeElement).toBe(gui.select("#draft"));
			expect(gui.document.querySelector(".project-panel")).toBeNull();
		}
		expect(gui.commands.some(c => c.type === "mode.setCode" || c.type === "permissions.set")).toBe(false);
	}
});

test("full access explains its effects before switching and cancel keeps the actual mode", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	const options = [...gui.select<HTMLSelectElement>("#permissions").options].map(option => option.textContent);
	expect(options).toEqual(["手动授权", "自动授权", "完整授权（无沙箱）"]);

	const select = gui.select<HTMLSelectElement>("#permissions");
	select.querySelector("option[selected]")?.removeAttribute("selected");
	select.querySelector('option[value="full"]')?.setAttribute("selected", "");
	gui.dispatch(select, "change");
	expect(gui.commands.some(command => command.type === "permissions.set")).toBe(false);
	const panel = gui.select(".permission-confirm");
	expect(panel.textContent).toContain("切换到完整授权（无沙箱）？");
	expect(panel.textContent).toContain("/fixture");
	expect(panel.textContent).toContain("工作区之外");
	expect(panel.textContent).toContain("不再逐项批准");
	expect(panel.textContent).toContain("命令不再使用沙箱隔离");
	expect(panel.textContent).toContain("计划模式仍禁止写入和命令执行");
	expect(panel.textContent).toContain("仅对本次会话生效");
	expect(gui.select("#permission-confirm-cancel").textContent).toContain("取消");
	gui.select("#permission-confirm-cancel").click();
	expect(gui.document.querySelector(".permission-confirm")).toBeNull();
	expect(gui.select<HTMLSelectElement>("#permissions").value).toBe("manual");

	// The typed command takes the same confirmation path instead of bypassing it.
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "/permissions full";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	expect(gui.commands.some(command => command.type === "permissions.set")).toBe(false);
	expect(gui.document.querySelector(".permission-confirm")).not.toBeNull();
	gui.select("#permission-confirm-yes").click();
	const command = gui.commands.findLast(item => item.type === "permissions.set")!;
	expect(command).toMatchObject({ type: "permissions.set", mode: "full", confirmed: true });
	gui.reply({ commandId: command.commandId, ok: true, data: { approvalModeNotice: "本会话已完整授权（无沙箱）" } });
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle", permissions: "full" });
	expect(gui.select(".full-access-badge").textContent).toContain("完整授权（无沙箱）");
	expect(gui.select<HTMLSelectElement>("#permissions").value).toBe("full");
});

test("a refused full-access switch leaves the select on the runtime mode", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	const select = gui.select<HTMLSelectElement>("#permissions");
	select.querySelector("option[selected]")?.removeAttribute("selected");
	select.querySelector('option[value="full"]')?.setAttribute("selected", "");
	gui.dispatch(select, "change");
	gui.select("#permission-confirm-yes").click();
	const command = gui.commands.findLast(item => item.type === "permissions.set")!;
	gui.reply({ commandId: command.commandId, ok: false, code: "refused", message: "回答仍在运行；先停止再切换" });
	await Bun.sleep(0);
	expect(gui.select<HTMLSelectElement>("#permissions").value).toBe("manual");
	expect(gui.document.querySelector(".full-access-badge")).toBeNull();
});

test("approval cards explain escalation, keep full parameters and send a denial reason", async () => {
	const gui = await workbench();
	gui.control(true);
	const approval = {
		requestId: "approval-1",
		scope,
		kind: "approval" as const,
		title: "允许运行命令？",
		detail: "bun add left-pad --exact-full-command",
		createdAt: 1,
		approvalSummary: {
			tool: "bash",
			kind: "execute" as const,
			target: "bun add left-pad",
			cwd: "/fixture/project",
			parameters: { timeoutMs: 120_000, note: "FULL_PARAMETER_VALUE" },
			sandboxed: true,
			networkAllowed: false,
			timeoutMs: 120_000,
			review: { risk: "high" as const, reason: "安装全局依赖会修改系统环境", manual: false },
		},
	};
	gui.emit("interaction", approval);
	const card = gui.document.querySelector(`[id="interaction-approval-1"]`)!;
	const text = card.textContent ?? "";
	expect(text).toContain("bun add left-pad");
	expect(text).toContain("工作目录：/fixture/project");
	expect(text).toContain("命令隔离：已启用（沙箱）");
	expect(text).toContain("联网：阻止");
	expect(text).toContain("风险高");
	expect(text).toContain("安装全局依赖会修改系统环境");
	expect(text).toContain("仅本次");
	expect(text).toContain("直到下一条消息");
	expect(text).toContain("开始处理你的下一条消息");
	expect(text).toContain("完整参数（JSON；敏感值已遮盖，过大时省略）");
	expect(text).toContain("FULL_PARAMETER_VALUE");
	expect(text).toContain("完整目标（卡片显示已截断）");
	expect(text).toContain("exact-full-command");

	gui.select('[data-deny-reason="approval-1"]').click();
	const input = gui.select<HTMLTextAreaElement>("#deny-reason-approval-1");
	input.value = "不要安装全局依赖，改用项目已有依赖";
	gui.dispatch(input, "input");
	gui.select('[data-deny-submit="approval-1"]').click();
	expect(gui.answers.at(-1)).toMatchObject({
		type: "answer",
		requestId: "approval-1",
		answer: {
			kind: "approval",
			decision: "deny",
			reason: "不要安装全局依赖，改用项目已有依赖",
		},
	});
});

test("manual approvals are labeled as manual and an empty denial reason is not sent", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction", {
		requestId: "approval-manual",
		scope,
		kind: "approval" as const,
		title: "允许运行命令？",
		createdAt: 2,
		approvalSummary: {
			tool: "bash",
			kind: "execute" as const,
			target: "pwd",
			cwd: "/fixture",
			sandboxed: true,
			networkAllowed: false,
			review: { risk: "unknown" as const, reason: "手动授权模式：没有运行自动审核，所以需要你确认。", manual: true },
		},
	});
	const card = gui.document.querySelector(`[id="interaction-approval-manual"]`)!;
	expect(card.textContent).toContain("手动授权模式：没有运行自动审核");
	expect(card.textContent).not.toContain("自动审核判定");
	gui.select('[data-deny-reason="approval-manual"]').click();
	gui.select('[data-deny-submit="approval-manual"]').click();
	expect(gui.answers).toHaveLength(0);
	expect(gui.document.querySelector(".notice")).toBeTruthy();
});

test("the run-input hint stays visible while running and survives typing", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("runtime", { ...snapshot.runtime!, steeringRunId: "active" });
	const hint = () => gui.select("#run-input-hint").textContent ?? "";
	expect(hint()).toContain("停止（立即中止）");
	expect(hint()).toContain("引导（下一次可接收步骤）");
	expect(hint()).toContain("排队（当前任务结束后）");
	expect(hint()).toContain("不会立即中止当前步骤");
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "运行中补充的限制";
	gui.dispatch(draft, "input");
	expect(hint()).toContain("引导（下一次可接收步骤）");
});

test("runtime settings show live resource states, project-rule sources and revoke temporary MCP grants", async () => {
	const temporaryGrant = {
		kind: "mcp" as const,
		key: '["fixture","tool","lookup"]',
		enabled: false,
		temporary: true,
		label: "fixture/lookup",
		state: "temporary" as const,
		description: "单工具授权 · 服务状态：connected · 到期：本次Agent运行结束",
		server: "fixture",
		tool: "lookup",
		scope: "tool" as const,
		expires: "本次Agent运行结束",
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		workspace: {
			...snapshot.workspace,
			resources: [
				temporaryGrant,
				{ kind: "tool", key: "write", enabled: false, temporary: false, label: "写入文件", state: "disabled" },
				{
					kind: "tool",
					key: "mcp_call",
					enabled: false,
					temporary: false,
					label: "调用 MCP",
					state: "unavailable",
					stateReason: "未配置或未选择 MCP 服务",
				},
			],
			resourceNotice:
				"普通工具/技能的启用或停用、技能导入和 MCP 服务登记保存在配置或预设定义中；此面板只显示实际状态并允许撤销临时授权。",
			projectRules: {
				cwd: "/fixture",
				surface: "workbench",
				mode: "agent",
				loaded: true,
				sources: [
					{ kind: "agents", path: "/fixture/AGENTS.md", loaded: true },
					{ kind: "instruction", path: "/fixture/rules.md", loaded: false, reason: "已在资源选择中关闭" },
				],
				skipped: "已在资源选择中关闭",
			},
		},
		runtime: {
			...snapshot.runtime!,
			status: "idle",
			jobs: [],
			permissions: "manual",
			plan: false,
			authorization: {
				activeTools: ["read", "write"],
				temporaryGrants: [
					{
						kind: "mcp",
						key: temporaryGrant.key,
						label: "fixture/lookup",
						scope: "tool",
						expires: "本次Agent运行结束",
					},
				],
				approvalMode: "manual",
				operationGrants: 1,
				plan: false,
			},
		},
	});
	gui.control(true);
	expect(gui.document.querySelector("#project-rules-badge")).toBeNull();
	gui.select("[data-panel=runtime]").click();
	const panel = gui.select("[data-panel-view=runtime]").textContent ?? "";
	expect(panel).toContain("授权分层");
	expect(panel).toContain("可用工具（本次运行）：2 项");
	expect(panel).toContain("fixture/lookup（单工具授权，不等于操作批准）");
	expect(panel).toContain("操作许可（逐项审批）：手动授权，当前 1 条仍有效");
	expect(panel).toContain("项目规则");
	expect(panel).toContain("AGENTS.md：已加载");
	expect(panel).toContain("/fixture/rules.md：未加载 — 已在资源选择中关闭");
	expect(panel).toContain("单工具授权");
	expect(panel).toContain("不可用");
	expect(panel).toContain("未配置或未选择 MCP 服务");
	expect(panel).toContain("此面板只显示实际状态并允许撤销临时授权");

	const revoke = gui.select<HTMLButtonElement>('[data-revoke-kind="mcp"]');
	expect(revoke.disabled).toBe(false);
	revoke.click();
	await Bun.sleep(0);
	const command = gui.commands.at(-1)!;
	expect(command).toMatchObject({ type: "resources.revoke", kind: "mcp", key: temporaryGrant.key });
	gui.reply({
		commandId: command.commandId,
		ok: true,
		data: {
			resources: [
				{ kind: "tool", key: "write", enabled: false, temporary: false, label: "写入文件", state: "disabled" },
			],
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector('[data-revoke-kind="mcp"]')).toBeNull();
	expect(gui.select("[data-panel-view=runtime]").textContent).toContain("写入文件");
});

test("a read-only window browses history, search and files but keeps every mutation locked", async () => {
	const sessionKey = { presetId: "fixture", sessionId: "history-session" };
	const gui = await workbench(new Map(), {
		...snapshot,
		workspace: {
			...snapshot.workspace,
			sessions: [{ key: sessionKey, title: "历史会话", updatedAt: 2, active: false }],
			resources: [{ kind: "tool", key: "temporary-tool", enabled: true, temporary: true, label: "临时工具" }],
		},
		pending: [
			...snapshot.pending,
			{
				requestId: "approval-readonly",
				scope,
				kind: "approval",
				title: "允许修改？",
				createdAt: 2,
			},
		],
	});
	gui.control(false);

	// Project and UI reads are issued for the current project even without the
	// control lease; mutations never are.
	const workspaceTarget = { kind: "workspace" as const, projectId: scope.projectId };
	expect(gui.commands.find(command => command.type === "project.read")?.target).toEqual(workspaceTarget);
	expect(gui.commands.find(command => command.type === "ui.read")?.target).toEqual(workspaceTarget);

	// The page explains what read-only can read and disables the composer.
	expect(gui.select(".readonly-note").textContent).toContain("历史、搜索");
	expect(gui.select(".readonly-note").textContent).toContain("接管控制");
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	expect(draft.hasAttribute("readonly")).toBe(true);
	expect(gui.select<HTMLButtonElement>("#composer button[type=submit]").disabled).toBe(true);
	// Every pending card is visibly locked with a takeover affordance.
	expect(gui.select<HTMLButtonElement>(".interaction [data-answer]").disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>('[data-decision="deny"]').disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>('[data-deny-reason="approval-readonly"]').disabled).toBe(true);
	expect(gui.select(".interaction-locked").textContent).toContain("接管控制");
	expect(gui.document.querySelector("[data-question-form] input")?.hasAttribute("disabled")).toBe(true);

	// Clicking another session reads its history instead of doing nothing.
	gui.select('[data-session="history-session"]').click();
	const preview = gui.commands.findLast(command => command.type === "sessions.read")!;
	expect(preview.target).toEqual(workspaceTarget);
	gui.reply({
		commandId: preview.commandId,
		ok: true,
		data: {
			page: {
				v: 1,
				session: sessionKey,
				cursor: null,
				entries: [{ id: "history-entry", role: "user", text: "可见历史正文", at: 1 }],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".preview-overlay").textContent).toContain("可见历史正文");
	gui.select("#close-preview").click();

	// Search runs as a project read.
	const searchInput = gui.select<HTMLInputElement>("#session-search");
	expect(searchInput.disabled).toBe(false);
	searchInput.value = "可见";
	gui.dispatch(searchInput, "input");
	gui.runTimer(250);
	const search = gui.commands.findLast(command => command.type === "sessions.search")!;
	expect(search).toMatchObject({ type: "sessions.search", target: workspaceTarget, query: "可见" });
	gui.reply({ commandId: search.commandId, ok: true, data: { search: { hits: [], unreadable: 0 } } });
	await Bun.sleep(0);

	// The history button and file list/preview stay available; opening a file
	// in the editor is the mutation that remains disabled.
	expect(gui.select<HTMLButtonElement>("#open-history").disabled).toBe(false);
	gui.select("#open-history").click();
	expect(gui.commands.findLast(command => command.type === "sessions.read")!.commandId).not.toBe(preview.commandId);

	gui.select("#open-panel-files").click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	expect(listing.target).toEqual(workspaceTarget);
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: { listing: { path: "", entries: [{ path: "notes.txt", name: "notes.txt", kind: "file" }], truncated: false } },
	});
	await Bun.sleep(0);
	gui.select('[data-files-preview="notes.txt"]').click();
	const filePreview = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(filePreview).toMatchObject({ type: "files.preview", target: workspaceTarget, path: "notes.txt" });
	gui.reply({
		commandId: filePreview.commandId,
		ok: true,
		data: { preview: { path: "notes.txt", size: 5, content: "hello", truncated: false } },
	});
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("hello");
	expect(gui.select<HTMLButtonElement>("[data-files-open]").disabled).toBe(true);
	expect(gui.select("[data-files-open]").getAttribute("title")).toContain("接管控制");

	// Project memory is readable; personal memory stays behind the lease.
	gui.select("#open-panel-memory").click();
	const memory = gui.commands.findLast(command => command.type === "memory.read")!;
	expect(memory.target).toEqual(workspaceTarget);
	expect(gui.select<HTMLButtonElement>('[data-memory-view="personal"]').disabled).toBe(true);
	expect(gui.commands.some(command => command.type === "memory.apply")).toBe(false);

	// Temporary resource revocation is a mutation and stays disabled.
	gui.select("#open-panel-runtime").click();
	expect(gui.select<HTMLButtonElement>("[data-revoke-kind]").disabled).toBe(true);
	expect(gui.commands.some(command => command.type === "settings.read")).toBe(false);
});

test("long approvals keep their controls outside a bounded body and expand in place", async () => {
	const gui = await workbench();
	gui.control(true);
	const longDiff = ["@@ -1,80 +1,80 @@", ...Array.from({ length: 80 }, (_, index) => `+line ${index}`)].join(
		"\n",
	);
	const focusBefore = gui.focused.length;
	gui.emit("interaction", {
		requestId: "approval-long",
		scope,
		kind: "approval",
		title: "允许覆盖文件？",
		createdAt: 2,
		filePreview: {
			target: "/fixture/long.ts",
			operation: "overwrite",
			diff: longDiff,
			addedLines: 80,
			removedLines: 0,
			truncated: false,
		},
	});
	gui.emit("interaction", {
		requestId: "approval-second",
		scope,
		kind: "approval",
		title: "允许运行命令？",
		createdAt: 3,
		detail: "bun test",
	});
	const long = gui.select<HTMLElement>("#interaction-approval-long");
	const second = gui.select<HTMLElement>("#interaction-approval-second");
	// The target/path is pinned, the diff and the rest scroll, and decisions
	// live outside the scroll region so they cannot be pushed away by 80 lines.
	const body = gui.select<HTMLElement & { scrollTop: number }>("#interaction-body-approval-long");
	expect(body.getAttribute("tabindex")).toBe("0");
	expect(long.querySelector(".approval-target")?.textContent).toContain("/fixture/long.ts");
	expect(long.querySelector(".approval-details:not(.approval-target) summary")?.textContent).toContain("查看其余");
	expect(long.querySelector(".interaction-actions")?.querySelectorAll("[data-decision]")).toHaveLength(3);
	expect(long.querySelector(".interaction-body [data-decision]")).toBeNull();
	expect(second.querySelector(".interaction-actions")?.querySelectorAll("[data-decision]")).toHaveLength(3);
	expect(second.querySelector(".interaction-body")?.getAttribute("tabindex")).toBe("0");
	// Two pending approvals and the global stop stay reachable.
	expect(gui.select<HTMLButtonElement>("#stop").disabled).toBe(false);
	// The approval region must not steal focus when it appears.
	expect(gui.focused.slice(focusBefore).some(id => id.includes("approval"))).toBe(false);

	// The body scroll survives unrelated renders and full-screen round trips.
	body.scrollTop = 44;
	gui.emit("notice", { level: "info", message: "后台任务继续" });
	expect(gui.select<HTMLElement & { scrollTop: number }>("#interaction-body-approval-long").scrollTop).toBe(44);
	gui.select('[data-approval-expand="approval-long"]').click();
	const dialog = gui.select("#interaction-approval-long");
	expect(dialog.classList.contains("approval-expanded")).toBe(true);
	expect(dialog.getAttribute("role")).toBe("dialog");
	expect(dialog.getAttribute("aria-modal")).toBe("true");
	expect(gui.select('[data-approval-expand="approval-long"]').textContent).toBe("退出全屏");
	expect(gui.select("#interaction-approval-long .interaction-body")?.getAttribute("tabindex")).toBe("0");
	expect(gui.focused.at(-1)).toBe("approval-expand-approval-long");
	// Escape exits the modal and returns focus to the same toggle/place.
	gui.keydown(dialog, { key: "Escape" });
	expect(gui.select("#interaction-approval-long").classList.contains("approval-expanded")).toBe(false);
	expect(gui.focused.at(-1)).toBe("approval-expand-approval-long");
	expect(gui.select<HTMLElement & { scrollTop: number }>("#interaction-body-approval-long").scrollTop).toBe(44);
});

test("a question free answer submits once on Enter, rejects blank and IME Enter, and never queues a chat message", async () => {
	const gui = await workbench();
	gui.control(true);
	const focusBefore = gui.focused.length;
	gui.emit("interaction", {
		requestId: "ask",
		scope,
		kind: "question",
		title: "继续哪个方案？",
		createdAt: 2,
		options: [{ value: "a", label: "方案 A" }],
	});
	const form = () => gui.select<HTMLElement>('[data-question-form="ask"]');
	const input = () => gui.select<HTMLInputElement>('[data-question-form="ask"] input.free-answer');
	expect(form().tagName).toBe("FORM");
	expect(gui.focused.slice(focusBefore)).toContain("answer-ask");

	// Empty or whitespace-only text is rejected locally.
	input().value = "   ";
	gui.dispatch(input(), "input");
	gui.keydown(input(), { key: "Enter" });
	expect(gui.answers).toHaveLength(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// Enter while an IME candidate window is open must not submit.
	input().value = "另一个方案";
	gui.dispatch(input(), "input");
	gui.dispatch(input(), "compositionstart");
	gui.keydown(input(), { key: "Enter", isComposing: true });
	expect(gui.answers).toHaveLength(0);
	gui.dispatch(input(), "compositionend");

	// One Enter answers exactly once and never becomes a queued message.
	const enter = gui.keydown(input(), { key: "Enter" });
	expect(enter.defaultPrevented).toBe(true);
	expect(gui.answers).toHaveLength(1);
	expect(gui.answers[0]).toMatchObject({
		type: "answer",
		requestId: "ask",
		answer: { kind: "question", status: "answered", value: "另一个方案" },
	});
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	// A second Enter or a click on the submit button cannot send twice while
	// the answer is still in flight.
	gui.keydown(input(), { key: "Enter" });
	gui.select('[data-question-form="ask"] button[type=submit]').click();
	expect(gui.answers).toHaveLength(1);

	// The card disappears when the server confirms the answer settled.
	gui.emit("interaction.settled", { requestId: "ask" });
	expect(gui.document.querySelector('[data-question-form="ask"]')).toBeNull();
});

test("read-only windows cannot flip the trace toggle, retain project retry, and cannot open trace items", async () => {
	const idle = { ...snapshot, runtime: { ...snapshot.runtime!, status: "idle" as const } };
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	gui.select("#open-panel-trace").click();
	const load = gui.commands.findLast(command => command.type === "traces.list")!;
	gui.reply({
		commandId: load.commandId,
		ok: true,
		data: { traces: [{ id: "trace-1", status: "ok", startedAt: 1, requestCount: 1 }] },
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLButtonElement>("[data-trace]").disabled).toBe(false);

	// Project retry is a read (project.read is whitelisted), so it must stay
	// enabled after the read fails even though control is held elsewhere.
	const projectRead = gui.commands.findLast(command => command.type === "project.read")!;
	gui.control(false);
	gui.reply({ commandId: projectRead.commandId, ok: false, code: "conflict", message: "项目记录损坏" });
	await Bun.sleep(0);
	const retry = gui.select<HTMLButtonElement>("#retry-project");
	expect(retry.disabled).toBe(false);
	const readsBefore = gui.commands.filter(command => command.type === "project.read").length;
	retry.click();
	expect(gui.commands.filter(command => command.type === "project.read").length).toBe(readsBefore + 1);

	// Trace items and compare selection are runtime mutations: disabled with an
	// explicit takeover path, and a click must not silently do nothing.
	expect(gui.select<HTMLButtonElement>("[data-trace]").disabled).toBe(true);
	expect(gui.select<HTMLInputElement>("[data-compare]").disabled).toBe(true);
	expect(gui.select(".project-panel .task-meta").textContent).toContain("接管控制");
	const traceReadsBefore = gui.commands.filter(command => command.type === "traces.read").length;
	gui.select<HTMLButtonElement>("[data-trace]").click();
	expect(gui.commands.filter(command => command.type === "traces.read").length).toBe(traceReadsBefore);
	expect(gui.select(".notices").textContent).toContain("轨迹读取需要先接管控制");

	// The trajectory toggle follows the other runtime controls.
	gui.select("#open-panel-runtime").click();
	const toggle = gui.select<HTMLInputElement & { checked: boolean }>("#traces-toggle");
	expect(toggle.disabled).toBe(true);
	expect(toggle.getAttribute("title")).toContain("接管控制");
	toggle.checked = !toggle.checked;
	gui.dispatch(toggle, "change");
	expect(gui.commands.some(command => command.type === "traces.setEnabled")).toBe(false);
	expect(gui.select(".notices").textContent).toContain("只读窗口不能修改轨迹记录");
});

test("the trace toggle explains privacy scope, waits for the worker ack and reverts a failed switch", async () => {
	const idle = { ...snapshot, runtime: { ...snapshot.runtime!, status: "idle" as const } };
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	gui.select("#open-panel-runtime").click();
	const toggle = () => gui.select<HTMLInputElement & { checked: boolean }>("#traces-toggle");
	expect(toggle().hasAttribute("checked")).toBe(false);

	// Enabling never sends a command before the privacy scope is accepted.
	toggle().checked = true;
	gui.dispatch(toggle(), "change");
	expect(gui.commands.some(command => command.type === "traces.setEnabled")).toBe(false);
	const consent = gui.select(".trace-consent").textContent;
	expect(consent).toContain("提示词");
	expect(consent).toContain("工具结果");
	expect(consent).toContain("仅保存在本机");
	expect(consent).toContain("100 条");
	expect(consent).toContain("20,000");

	gui.select("#trace-enable-confirm").click();
	const enable = gui.commands.findLast(command => command.type === "traces.setEnabled")!;
	expect(enable).toMatchObject({ type: "traces.setEnabled", enabled: true });
	// Until the worker acknowledges, the toggle is disabled and shows saving.
	expect(toggle().disabled).toBe(true);
	expect(toggle().parentElement?.textContent).toContain("保存中");

	// The live resources event is what makes every window agree on the state.
	gui.emit("resources", { resources: [], tracesEnabled: true });
	gui.reply({ commandId: enable.commandId, ok: true, data: { traces: { enabled: true } } });
	await Bun.sleep(0);
	expect(toggle().hasAttribute("checked")).toBe(true);
	expect(toggle().disabled).toBe(false);
	expect(gui.select("#trace-recording-badge").textContent).toContain("记录中");
	expect(gui.select("#traces-stop")).toBeTruthy();

	// A failed stop must not leave the UI saying "off": the server state wins
	// and the user gets an explanation.
	gui.select("#traces-stop").click();
	const disable = gui.commands.findLast(command => command.type === "traces.setEnabled")!;
	expect(disable).toMatchObject({ type: "traces.setEnabled", enabled: false });
	gui.reply({ commandId: disable.commandId, ok: false, code: "internal", message: "轨迹写入失败" });
	await Bun.sleep(0);
	expect(toggle().hasAttribute("checked")).toBe(true);
	expect(gui.select(".notices").textContent).toContain("轨迹开关未改变");
	expect(gui.select(".notices").textContent).toContain("轨迹写入失败");

	// Another window's live state also clears the badge and checkbox.
	gui.emit("resources", { resources: [], tracesEnabled: false });
	expect(toggle().hasAttribute("checked")).toBe(false);
	expect(gui.document.querySelector("#trace-recording-badge")).toBeNull();

	// A privacy confirmation belongs to the window that opened it: losing
	// control dismisses it instead of leaving a takeover-less accept button.
	toggle().checked = true;
	gui.dispatch(toggle(), "change");
	expect(gui.document.querySelector(".trace-consent")).toBeTruthy();
	gui.control(false);
	expect(gui.document.querySelector(".trace-consent")).toBeNull();
});

test("trace list, detail, compare and late replies never cross into the next session", async () => {
	const idle = { ...snapshot, runtime: { ...snapshot.runtime!, status: "idle" as const } };
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	gui.select("#open-panel-trace").click();
	const loadA = gui.commands.findLast(command => command.type === "traces.list")!;
	gui.reply({
		commandId: loadA.commandId,
		ok: true,
		data: {
			traces: [
				{ id: "trace-a1", status: "ok", startedAt: 2, requestCount: 1 },
				{ id: "trace-a2", status: "ok", startedAt: 1, requestCount: 1 },
			],
		},
	});
	await Bun.sleep(0);

	// Start a detail and a compare against A, then switch sessions before the
	// worker answers. Both replies must be discarded.
	gui.select('[data-trace="trace-a1"]').click();
	const readA = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.select<HTMLInputElement & { checked: boolean }>('[data-compare="trace-a1"]').checked = true;
	gui.dispatch(gui.select('[data-compare="trace-a1"]'), "change");
	gui.select<HTMLInputElement & { checked: boolean }>('[data-compare="trace-a2"]').checked = true;
	gui.dispatch(gui.select('[data-compare="trace-a2"]'), "change");
	gui.select("#compare-traces").click();
	const compareA = gui.commands.findLast(command => command.type === "traces.compare")!;

	gui.emit("runtime", {
		...snapshot.runtime!,
		status: "idle",
		scope: { ...scope, sessionId: "session-b", generation: 2 },
		session: { presetId: scope.presetId, sessionId: "session-b" },
	});
	await Bun.sleep(0);
	// A switched session clears the detail, comparison and selection.
	expect(gui.document.querySelector(".trace-detail")).toBeNull();
	expect(gui.document.querySelector("[data-compare]:checked")).toBeNull();
	const loadB = gui.commands.findLast(command => command.type === "traces.list")!;
	expect(loadB.commandId).not.toBe(loadA.commandId);

	gui.reply({
		commandId: readA.commandId,
		ok: true,
		data: {
			trace: {
				id: "trace-a1",
				status: "ok",
				startedAt: 2,
				requestCount: 1,
				requests: [{ body: { marker: "SECRET_A_DETAIL" }, truncated: false }],
				notes: [],
				truncated: false,
			},
		},
	});
	gui.reply({
		commandId: compareA.commandId,
		ok: true,
		data: {
			comparison: { left: "trace-a1", right: "trace-a2", diff: "SECRET_A_COMPARE", truncated: false },
		},
	});
	await Bun.sleep(0);
	expect(gui.document.body.textContent).not.toContain("SECRET_A_DETAIL");
	expect(gui.document.body.textContent).not.toContain("SECRET_A_COMPARE");

	gui.reply({
		commandId: loadB.commandId,
		ok: true,
		data: { traces: [{ id: "trace-b1", status: "ok", startedAt: 3, requestCount: 1 }] },
	});
	await Bun.sleep(0);
	const panel = gui.select(".project-panel").textContent;
	expect(panel).toContain("trace-b1");
	expect(panel).not.toContain("trace-a1");
	expect(panel).toContain("仅显示当前会话");

	gui.select('[data-trace="trace-b1"]').click();
	const readB = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.reply({
		commandId: readB.commandId,
		ok: true,
		data: {
			trace: {
				id: "trace-b1",
				status: "ok",
				startedAt: 3,
				requestCount: 1,
				requests: [{ body: { marker: "B".repeat(25_000) }, truncated: true }],
				notes: [],
				truncated: true,
			},
		},
	});
	await Bun.sleep(0);
	const detail = gui.select(".trace-detail").textContent;
	expect(detail).toContain("20,000");
	expect(detail).toContain("截取");
	expect(gui.select(".project-panel").textContent).toContain("捕获时已截断");

	// A reconnect snapshot that lands on another session clears the visible
	// detail too; the panel then reloads only the new session's list.
	const reconnectSnapshot: GuiSnapshot = {
		...snapshot,
		cursor: 100,
		runtime: {
			...snapshot.runtime!,
			status: "idle",
			scope: { ...scope, sessionId: "session-c", generation: 3 },
			session: { presetId: scope.presetId, sessionId: "session-c" },
		},
	};
	gui.emit("snapshot", reconnectSnapshot);
	await Bun.sleep(0);
	expect(gui.document.querySelector(".trace-detail")).toBeNull();
	expect(gui.document.body.textContent).not.toContain("BBBBBBBBBB");
	expect(gui.commands.findLast(command => command.type === "traces.list")).toBeTruthy();
});

test("trace refresh, failed detail and a third compare selection clear stale results", async () => {
	const idle = { ...snapshot, runtime: { ...snapshot.runtime!, status: "idle" as const } };
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	gui.select("#open-panel-trace").click();
	const list = (commandId: string, ids: string[]) =>
		gui.reply({
			commandId,
			ok: true,
			data: {
				traces: ids.map((id, index) => ({ id, status: "ok", startedAt: ids.length - index, requestCount: 1 })),
			},
		});
	const selectPair = (left: string, right: string) => {
		for (const id of [left, right]) {
			const checkbox = gui.select<HTMLInputElement & { checked: boolean }>(`[data-compare="${id}"]`);
			checkbox.checked = true;
			gui.dispatch(checkbox, "change");
		}
	};
	const load = gui.commands.findLast(command => command.type === "traces.list")!;
	list(load.commandId, ["trace-1", "trace-2", "trace-3"]);
	await Bun.sleep(0);

	// The comparison and detail each use their own view of the panel.
	selectPair("trace-1", "trace-2");
	gui.select("#compare-traces").click();
	const compare = gui.commands.findLast(command => command.type === "traces.compare")!;
	gui.reply({
		commandId: compare.commandId,
		ok: true,
		data: { comparison: { left: "trace-1", right: "trace-2", diff: "COMPARE_RESULT_MARKER", truncated: false } },
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("COMPARE_RESULT_MARKER");
	gui.select("#panel-back").click();
	expect(gui.select(".project-panel").textContent).not.toContain("COMPARE_RESULT_MARKER");
	gui.select('[data-trace="trace-1"]').click();
	const read = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: {
			trace: {
				id: "trace-1",
				requests: [{ body: { marker: "DETAIL_MARKER" }, truncated: false }],
				notes: [],
				truncated: false,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("DETAIL_MARKER");

	// Refresh drops the old detail/compare/selection and invalidates in-flight
	// replies; the late detail must not repopulate the refreshed list.
	gui.select("#panel-back").click();
	gui.select('[data-trace="trace-2"]').click();
	const lateRead = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.select("#load-traces").click();
	expect(gui.document.querySelector(".trace-detail")).toBeNull();
	expect(gui.document.querySelector("[data-compare]:checked")).toBeNull();
	gui.reply({
		commandId: lateRead.commandId,
		ok: true,
		data: {
			trace: {
				id: "trace-2",
				requests: [{ body: { marker: "LATE_DETAIL_MUST_NOT_APPEAR" }, truncated: false }],
				notes: [],
				truncated: false,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".trace-detail")).toBeNull();
	expect(gui.document.body.textContent).not.toContain("LATE_DETAIL_MUST_NOT_APPEAR");
	const refreshed = gui.commands.findLast(command => command.type === "traces.list")!;
	list(refreshed.commandId, ["trace-1", "trace-2", "trace-3"]);
	await Bun.sleep(0);

	// Adding a third row replaces the oldest selection, so the old pair's
	// comparison is no longer what the two checked rows describe.
	selectPair("trace-1", "trace-2");
	gui.select("#compare-traces").click();
	const compareAgain = gui.commands.findLast(command => command.type === "traces.compare")!;
	gui.reply({
		commandId: compareAgain.commandId,
		ok: true,
		data: { comparison: { left: "trace-1", right: "trace-2", diff: "COMPARE_THIRD_MARKER", truncated: false } },
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("COMPARE_THIRD_MARKER");
	gui.select("#panel-back").click();
	const third = gui.select<HTMLInputElement & { checked: boolean }>('[data-compare="trace-3"]');
	third.checked = true;
	gui.dispatch(third, "change");
	expect(gui.select(".project-panel").textContent).not.toContain("COMPARE_THIRD_MARKER");
	expect(gui.document.querySelectorAll("[data-compare]:checked")).toHaveLength(2);

	// A failed detail read must clear whatever detail was visible.
	gui.select('[data-trace="trace-1"]').click();
	const beforeFailure = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.reply({
		commandId: beforeFailure.commandId,
		ok: true,
		data: {
			trace: {
				id: "trace-1",
				requests: [{ body: { marker: "DETAIL_BEFORE_FAILURE" }, truncated: false }],
				notes: [],
				truncated: false,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("DETAIL_BEFORE_FAILURE");
	gui.select("#panel-back").click();
	gui.select('[data-trace="trace-2"]').click();
	const failed = gui.commands.findLast(command => command.type === "traces.read")!;
	gui.reply({ commandId: failed.commandId, ok: false, code: "invalid", message: "TRACE_READ_FAILED" });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".trace-detail")).toBeNull();
	expect(gui.document.body.textContent).not.toContain("DETAIL_BEFORE_FAILURE");
	expect(gui.select(".notices").textContent).toContain("TRACE_READ_FAILED");
});

test("the permanent delete confirmation lists deleted and retained copies", async () => {
	const initial: GuiSnapshot = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" },
		workspace: {
			...snapshot.workspace,
			sessions: [{ key: session, title: "要删除的会话", updatedAt: 1, active: true }],
		},
	};
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	gui.select('[data-manage-session="session"]').click();
	gui.select('[data-session-action="delete"]').click();
	const confirm = gui.select(".session-actions").textContent;
	expect(confirm).toContain("永久删除");
	expect(confirm).toContain("会删除");
	expect(confirm).toContain("未发送草稿");
	expect(confirm).toContain("聊天窗记录");
	expect(confirm).toContain("会话状态目录");
	expect(confirm).toContain("会保留");
	expect(confirm).toContain("任务");
	expect(confirm).toContain("其他会话不受影响");
});

test("a reconnect snapshot restores the persisted trace state in every window", async () => {
	const enabledSnapshot: GuiSnapshot = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" },
		workspace: { ...snapshot.workspace, tracesEnabled: true },
	};
	const gui = await workbench(new Map(), enabledSnapshot);
	gui.control(true);
	gui.select("#open-panel-runtime").click();
	expect(gui.select<HTMLInputElement & { checked: boolean }>("#traces-toggle").hasAttribute("checked")).toBe(true);
	expect(gui.select("#trace-recording-badge")).toBeTruthy();
	gui.disconnect();
	await gui.reconnect();
	gui.control(true);
	// The panel stays open across reconnect; the persisted snapshot keeps the
	// toggle and the persistent badge on.
	expect(gui.select<HTMLInputElement & { checked: boolean }>("#traces-toggle").hasAttribute("checked")).toBe(true);
	expect(gui.select("#trace-recording-badge")).toBeTruthy();
});

test("losing control removes an open full-access confirmation instead of leaving a doomed confirm", async () => {
	const idle = { ...snapshot, runtime: { ...snapshot.runtime!, status: "idle" as const } };
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	const permissions = gui.select<HTMLSelectElement>("#permissions");
	permissions.querySelector("option[selected]")?.removeAttribute("selected");
	permissions.querySelector('option[value="full"]')?.setAttribute("selected", "");
	gui.dispatch(permissions, "change");
	expect(gui.select("#permission-confirm-yes")).toBeDefined();
	expect(gui.select(".permission-confirm").textContent).toContain("无沙箱");

	gui.control(false);
	expect(gui.document.querySelector("#permission-confirm-yes")).toBeNull();
	expect(gui.document.querySelector(".permission-confirm")).toBeNull();
	expect(gui.commands.some(command => command.type === "permissions.set")).toBe(false);
});

test("file refresh reloads the open preview and marks a deleted file stale", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-files").click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: {
			listing: {
				path: "",
				entries: [{ path: "foo.md", name: "foo.md", kind: "file" }],
				truncated: false,
				total: 1,
				offset: 0,
			},
		},
	});
	await Bun.sleep(0);
	gui.select('[data-files-preview="foo.md"]').click();
	const firstPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({
		commandId: firstPreview.commandId,
		ok: true,
		data: {
			preview: {
				path: "foo.md",
				size: 130_000,
				content: "旧正文",
				truncated: true,
				offset: 0,
				endOffset: 9,
				nextOffset: 9,
				modifiedAt: 1,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("旧正文");
	expect(Boolean(gui.document.querySelector(".files-entries"))).toBe(false);
	expect(gui.select("[data-preview-more]")).toBeTruthy();

	gui.select("#files-refresh").click();
	const refreshList = gui.commands.findLast(command => command.type === "files.list")!;
	const refreshPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(refreshList.commandId).not.toBe(listing.commandId);
	expect(refreshPreview.commandId).not.toBe(firstPreview.commandId);
	gui.reply({
		commandId: refreshList.commandId,
		ok: true,
		data: { listing: { path: "", entries: [], truncated: false, total: 0, offset: 0 } },
	});
	gui.reply({ commandId: refreshPreview.commandId, ok: false, message: "路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。" });
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("旧正文");
	expect(gui.select(".files-warning").textContent).toContain("路径不可访问");
	expect(gui.document.querySelector("[data-preview-more]")).toBeNull();

	gui.select("#files-refresh").click();
	const rewrittenList = gui.commands.findLast(command => command.type === "files.list")!;
	const rewrittenPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({
		commandId: rewrittenList.commandId,
		ok: true,
		data: {
			listing: {
				path: "",
				entries: [{ path: "foo.md", name: "foo.md", kind: "file" }],
				truncated: false,
				total: 1,
				offset: 0,
			},
		},
	});
	gui.reply({
		commandId: rewrittenPreview.commandId,
		ok: true,
		data: { preview: { path: "foo.md", size: 12, content: "同名重建内容", truncated: false, offset: 0, endOffset: 12, modifiedAt: 2 } },
	});
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("同名重建内容");
	expect(gui.document.querySelector(".files-warning")).toBeNull();
	gui.select("#panel-back").click();
	expect(gui.document.querySelector(".files-preview")).toBeNull();
	expect(gui.select(".files-entries").textContent).toContain("foo.md");
});

test("preview continuation refuses bytes from a different file version", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-files").click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: {
			listing: {
				path: "",
				entries: [{ path: "foo.md", name: "foo.md", kind: "file" }],
				truncated: false,
				partial: false,
				scanned: 1,
				total: 1,
				offset: 0,
			},
		},
	});
	await Bun.sleep(0);
	gui.select('[data-files-preview="foo.md"]').click();
	const first = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({
		commandId: first.commandId,
		ok: true,
		data: {
			preview: {
				path: "foo.md",
				size: 130_000,
				content: "旧的第一页",
				truncated: true,
				offset: 0,
				endOffset: 15,
				nextOffset: 15,
				modifiedAt: 1,
			},
		},
	});
	await Bun.sleep(0);
	gui.select("[data-preview-more]").click();
	const continuation = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(continuation).toMatchObject({ type: "files.preview", path: "foo.md", offset: 15 });
	// The rewrite kept the length but changed the file. Appending these bytes
	// would splice two versions and hide the stale state.
	gui.reply({
		commandId: continuation.commandId,
		ok: true,
		data: {
			preview: {
				path: "foo.md",
				size: 130_000,
				content: "新文件第二页",
				truncated: false,
				offset: 15,
				endOffset: 130_000,
				modifiedAt: 2,
			},
		},
	});
	await Bun.sleep(0);
	const panel = gui.select(".files-preview").textContent ?? "";
	expect(panel).toContain("旧的第一页");
	expect(panel).not.toContain("新文件第二页");
	expect(gui.select(".files-warning").textContent).toContain("已变化");
	expect(gui.document.querySelector("[data-preview-more]")).toBeNull();
});

test("a failed preview continuation marks the old page stale", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-files").click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: {
			listing: {
				path: "",
				entries: [{ path: "foo.md", name: "foo.md", kind: "file" }],
				truncated: false,
				partial: false,
				scanned: 1,
				total: 1,
				offset: 0,
			},
		},
	});
	await Bun.sleep(0);
	gui.select('[data-files-preview="foo.md"]').click();
	const first = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({
		commandId: first.commandId,
		ok: true,
		data: {
			preview: {
				path: "foo.md",
				size: 130_000,
				content: "第一页",
				truncated: true,
				offset: 0,
				endOffset: 15,
				nextOffset: 15,
				modifiedAt: 1,
			},
		},
	});
	await Bun.sleep(0);
	gui.select("[data-preview-more]").click();
	const continuation = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({ commandId: continuation.commandId, ok: false, message: "无法读取此工作区文件，请刷新后重试。" });
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("第一页");
	expect(gui.select(".files-warning").textContent).toContain("无法读取此工作区文件");
	expect(gui.document.querySelector("[data-preview-more]")).toBeNull();
});

test("file search, pagination and relative path jump keep workspace containment", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-files").click();
	const list = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: list.commandId,
		ok: true,
		data: {
			listing: {
				path: "docs",
				entries: [{ path: "docs/a.md", name: "a.md", kind: "file" }],
				truncated: true,
				total: 247,
				offset: 0,
				nextOffset: 200,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("显示第 1–1 个，共 247 个");
	gui.select('[data-files-page="200"]').click();
	const pageTwo = gui.commands.findLast(command => command.type === "files.list")!;
	expect(pageTwo).toMatchObject({ type: "files.list", path: "docs", offset: 200 });
	gui.reply({
		commandId: pageTwo.commandId,
		ok: true,
		data: {
			listing: {
				path: "docs",
				entries: [{ path: "docs/b.md", name: "b.md", kind: "file" }],
				truncated: false,
				total: 247,
				offset: 200,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("显示第 201–201 个，共 247 个");
	expect(gui.select(".project-panel").textContent).toContain("上一页");

	const search = gui.select<HTMLInputElement>("#files-search");
	search.value = "报告";
	gui.dispatch(search, "input");
	gui.dispatch(gui.select("#files-search-form"), "submit");
	const searchCommand = gui.commands.findLast(command => command.type === "files.list")!;
	expect(searchCommand).toMatchObject({ type: "files.list", path: "docs", query: "报告" });
	gui.reply({
		commandId: searchCommand.commandId,
		ok: true,
		data: {
			listing: {
				path: "docs",
				entries: [{ path: "docs/我的 报告.md", name: "我的 报告.md", kind: "file" }],
				truncated: true,
				total: 247,
				offset: 0,
				query: "报告",
				nextOffset: 200,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("共 247 个匹配项");
	gui.select('[data-files-page="200"]').click();
	expect(gui.commands.findLast(command => command.type === "files.list")).toMatchObject({
		type: "files.list",
		path: "docs",
		query: "报告",
		offset: 200,
	});
	await Bun.sleep(0);
	gui.select("#files-search-clear").click();
	expect(gui.commands.findLast(command => command.type === "files.list")).toMatchObject({ query: "" });
	await Bun.sleep(0);

	const jump = gui.select<HTMLInputElement>("#files-jump");
	jump.value = "docs/我的 报告.md";
	gui.dispatch(jump, "input");
	gui.dispatch(gui.select("#files-jump-form"), "submit");
	const jumpPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(jumpPreview).toMatchObject({ type: "files.preview", path: "docs/我的 报告.md" });
	gui.reply({
		commandId: jumpPreview.commandId,
		ok: true,
		data: {
			preview: { path: "docs/我的 报告.md", size: 12, content: "报告正文", truncated: false, offset: 0, endOffset: 12 },
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".files-preview").textContent).toContain("报告正文");

	gui.select("#panel-back").click();
	const returnedJump = gui.select<HTMLInputElement>("#files-jump");
	returnedJump.value = "../outside";
	gui.dispatch(returnedJump, "input");
	gui.dispatch(gui.select("#files-jump-form"), "submit");
	const refusedPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	gui.reply({ commandId: refusedPreview.commandId, ok: false, message: "请使用当前工作区内的相对路径。" });
	await Bun.sleep(0);
	const refusedListing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({ commandId: refusedListing.commandId, ok: false, message: "请使用当前工作区内的相对路径。" });
	await Bun.sleep(0);
	expect(gui.select(".files-feedback").textContent).toContain("请使用当前工作区内的相对路径");
});

test("assistant Markdown file links preview relative paths, refuse escapes and copy the path", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction.settled", { requestId: "question" });
	gui.emit("transcript.append", {
		session,
		entries: [
			{
				id: "report",
				role: "assistant",
				at: 1,
				text: "[报告](./demo.md) [目录](./docs/) [外部](../secret.md) [绝对](/etc/passwd)",
			},
		],
	});
	expect(gui.select(".file-link-refused").textContent).toContain("路径超出工作区");
	expect(gui.document.querySelectorAll("[data-files-link]")).toHaveLength(2);
	const links = [...gui.document.querySelectorAll<HTMLElement>("[data-files-link]")];
	links[0]!.click();
	const preview = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(preview).toMatchObject({ type: "files.preview", path: "demo.md" });
	gui.reply({ commandId: preview.commandId, ok: false, message: "路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。" });
	await Bun.sleep(0);
	const fileListing = gui.commands.findLast(command => command.type === "files.list")!;
	expect(fileListing).toMatchObject({ type: "files.list", path: "demo.md" });
	gui.reply({ commandId: fileListing.commandId, ok: false, message: "路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。" });
	await Bun.sleep(0);
	expect(gui.select(".notice").textContent).toContain("路径不可访问");
	gui.select('[data-copy-path="demo.md"]').click();
	await Bun.sleep(0);
	expect(gui.copied).toContain("demo.md");

	// A Markdown link may point at a folder; the failed preview falls back to a
	// directory listing instead of dead-ending on "只能在编辑器中打开文件".
	gui.document.querySelectorAll<HTMLElement>("[data-files-link]")[1]!.click();
	const folderPreview = gui.commands.findLast(command => command.type === "files.preview")!;
	expect(folderPreview).toMatchObject({ type: "files.preview", path: "docs" });
	gui.reply({ commandId: folderPreview.commandId, ok: false, message: "路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。" });
	await Bun.sleep(0);
	const folderListing = gui.commands.findLast(command => command.type === "files.list")!;
	expect(folderListing).toMatchObject({ type: "files.list", path: "docs" });
	gui.reply({
		commandId: folderListing.commandId,
		ok: true,
		data: {
			listing: {
				path: "docs",
				entries: [{ path: "docs/b.md", name: "b.md", kind: "file" }],
				truncated: false,
				partial: false,
				scanned: 1,
				total: 1,
				offset: 0,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".project-panel").textContent).toContain("b.md");
	expect(gui.document.querySelector(".files-preview")).toBeNull();
});

test("main tasks and chat dispatches keep distinct change cards in the workbench", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("interaction.settled", { requestId: "question" });
	const write = (id: string, file: string): TranscriptEntry => ({
		id,
		role: "tool",
		text: `Wrote ${file}`,
		at: 2,
		tool: {
			name: "write",
			status: "succeeded",
			fileChange: { kind: "added", path: `/fixture/${file}`, relativePath: file },
		},
	});
	gui.emit("transcript.replace", {
		v: 1,
		session,
		cursor: null,
		entries: [
			{ id: "main", role: "user", text: "主任务", at: 1, execution: { kind: "main", label: "主任务" } },
			write("m1:result", "a.txt"),
			{
				id: "work-one",
				role: "notice",
				text: "来自聊天窗的后台派单 · #aaaaaaa1",
				at: 3,
				execution: { kind: "chat-work", label: "聊天窗派单 #aaaaaaa1" },
			},
			write("m2:result", "b.txt"),
			{
				id: "work-two",
				role: "notice",
				text: "来自聊天窗的后台派单 · #bbbbbbb2",
				at: 4,
				execution: { kind: "chat-work", label: "聊天窗派单 #bbbbbbb2" },
			},
			write("m3:result", "c.txt"),
		],
	});
	const cards = () => [...gui.document.querySelectorAll(".chat .turn-changes summary")].map(item => item.textContent ?? "");
	// The run is still active, so the trailing card is deferred; the finished
	// executions already show their own cards.
	expect(cards()).toEqual([
		"执行 1 · 主任务 · 文件变更 · 1 个",
		"执行 2 · 聊天窗派单 #aaaaaaa1 · 文件变更 · 1 个",
	]);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(cards()).toEqual([
		"执行 1 · 主任务 · 文件变更 · 1 个",
		"执行 2 · 聊天窗派单 #aaaaaaa1 · 文件变更 · 1 个",
		"执行 3 · 聊天窗派单 #bbbbbbb2 · 文件变更 · 1 个",
	]);
	expect(gui.select(".chat").textContent).not.toContain("本轮文件变更");
});

test("file search and path jump forms ignore Enter that confirms an IME candidate", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.select("#open-panel-files").click();
	const listing = gui.commands.findLast(command => command.type === "files.list")!;
	gui.reply({
		commandId: listing.commandId,
		ok: true,
		data: { listing: { path: "", entries: [], truncated: false, partial: false, scanned: 0, total: 0, offset: 0 } },
	});
	await Bun.sleep(0);
	const lists = () => gui.commands.filter(command => command.type === "files.list").length;
	const previews = () => gui.commands.filter(command => command.type === "files.preview").length;

	const search = gui.select<HTMLInputElement>("#files-search");
	search.value = "报告";
	gui.dispatch(search, "input");
	gui.dispatch(search, "compositionstart");
	gui.dispatch(gui.select("#files-search-form"), "submit");
	expect(lists()).toBe(1);
	gui.dispatch(search, "compositionend");
	gui.dispatch(gui.select("#files-search-form"), "submit");
	expect(lists()).toBe(2);
	const searchCommand = gui.commands.findLast(command => command.type === "files.list")!;
	expect(searchCommand).toMatchObject({ query: "报告" });
	gui.reply({
		commandId: searchCommand.commandId,
		ok: true,
		data: { listing: { path: "", entries: [], truncated: false, partial: false, scanned: 0, total: 0, offset: 0, query: "报告" } },
	});
	await Bun.sleep(0);

	const jump = gui.select<HTMLInputElement>("#files-jump");
	jump.value = "docs/报告.md";
	gui.dispatch(jump, "input");
	gui.dispatch(jump, "compositionstart");
	gui.dispatch(gui.select("#files-jump-form"), "submit");
	expect(previews()).toBe(0);
	gui.dispatch(jump, "compositionend");
	gui.dispatch(gui.select("#files-jump-form"), "submit");
	expect(previews()).toBe(1);
	expect(gui.commands.findLast(command => command.type === "files.preview")).toMatchObject({
		type: "files.preview",
		path: "docs/报告.md",
	});
});

test("the usage strip shows estimates, explicit unknown pricing, manual compact state and goal controls", async () => {
	const usage = {
		context: { tokens: 9_830, contextWindow: 81_920, percent: 12, estimated: true as const },
		inputTokens: 900,
		outputTokens: 124,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 1_024,
		costUsd: 0.012,
		pricing: "fixed" as const,
	};
	const goal = { objective: "把长任务跑完并交付", status: "active" as const, tokensUsed: 1_200, tokenBudget: 5_000 };
	const idle = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const, usage, goal },
		transcript: [],
	};
	const gui = await workbench(new Map(), idle);
	gui.control(true);
	const strip = () => gui.select(".runtime-strip").textContent ?? "";
	expect(strip()).toContain("上下文");
	expect(strip()).toContain("12%");
	expect(strip()).toContain("输入 900");
	expect(strip()).toContain("$0.0120");
	expect(strip()).toContain("按目录价格");
	expect(strip()).toContain("持续目标");
	expect(strip()).toContain("进行中");
	expect(strip()).toContain("tokens 1,200 / 5,000");
	expect(gui.select<HTMLInputElement>("#plan-toggle").disabled).toBe(true);

	const compact = gui.select<HTMLButtonElement>("#compact-context");
	expect(compact.disabled).toBe(false);
	compact.click();
	const compactCommand = gui.commands.findLast(command => command.type === "chat.compact")!;
	expect(compactCommand).toBeDefined();
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(true);
	gui.select<HTMLButtonElement>("#compact-context").click();
	expect(gui.commands.filter(command => command.type === "chat.compact")).toHaveLength(1);
	gui.reply({ commandId: compactCommand.commandId, ok: true, data: { started: true } });
	await Bun.sleep(0);
	gui.emit("runtime", {
		...idle.runtime,
		status: "running",
		activity: { kind: "compacting", since: Date.now(), reason: "manual" },
		compaction: { running: true, since: Date.now(), reason: "manual" },
	});
	expect(strip()).toContain("正在整理上下文");
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(true);
	gui.emit("runtime", {
		...idle.runtime,
		compaction: { running: false, since: 1, reason: "manual", result: { at: Date.now(), ok: false, message: "没有可压缩内容" } },
	});
	expect(strip()).toContain("上次整理失败：没有可压缩内容");

	gui.select<HTMLButtonElement>('[data-goal-action="pause"]').click();
	const pause = gui.commands.findLast(command => command.type === "goal.pause")!;
	gui.reply({ commandId: pause.commandId, ok: true });
	await Bun.sleep(0);
	const pausedRuntime = { ...idle.runtime, goal: { ...goal, status: "paused" as const } };
	gui.emit("runtime", pausedRuntime);
	expect(gui.select<HTMLInputElement>("#plan-toggle").disabled).toBe(false);
	expect(strip()).toContain("已暂停");
	expect(gui.select(".runtime-goal").textContent).toContain("已恢复");
	// Continuing a goal starts a new turn, so it stays disabled while busy.
	gui.emit("runtime", { ...pausedRuntime, status: "running" });
	const busyResume = gui.select<HTMLButtonElement>('[data-goal-action="resume"]');
	expect(busyResume.disabled).toBe(true);
	expect(busyResume.title).toContain("先停止");
	gui.emit("runtime", pausedRuntime);
	gui.select<HTMLButtonElement>('[data-goal-action="resume"]').click();
	const resume = gui.commands.findLast(command => command.type === "goal.resume")!;
	expect(resume).toBeDefined();
	gui.reply({ commandId: resume.commandId, ok: true });
	await Bun.sleep(0);
	gui.select<HTMLButtonElement>('[data-goal-action="drop"]').click();
	expect(gui.commands.some(command => command.type === "goal.drop")).toBe(true);
});

test("a missing price is shown as unknown and never as a zero cost", async () => {
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: {
			...snapshot.runtime!,
			status: "idle",
			usage: {
				inputTokens: 10,
				outputTokens: 2,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 12,
				pricing: "unknown",
			},
		},
		transcript: [],
	});
	gui.control(true);
	const text = gui.select(".runtime-strip").textContent ?? "";
	expect(text).toContain("价格未知");
	expect(text).toContain("未知（缺少定价数据）");
	expect(text).toContain("上下文 未知");
});

test("free and unknown current models never hide accumulated session cost or zero-vs-unknown", async () => {
	const baseUsage = {
		pricing: "fixed" as const,
		inputTokens: 10,
		outputTokens: 2,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 12,
	};
	const renderUsage = async (usage: Record<string, unknown>) => {
		const gui = await workbench(new Map(), {
			...snapshot,
			runtime: {
				...snapshot.runtime!,
				status: "idle",
				usage: { ...baseUsage, ...usage },
			},
			transcript: [],
		});
		gui.control(true);
		return gui.select(".runtime-strip").textContent ?? "";
	};

	const freeHistorical = await renderUsage({
		pricing: "free",
		accumulatedCostUsd: 0.0123,
		unpricedCalls: 0,
		costPartial: false,
	});
	expect(freeHistorical).toContain("当前模型：免费");
	expect(freeHistorical).toContain("本会话累计估算 $0.0123");

	const partial = await renderUsage({
		pricing: "fixed",
		accumulatedCostUsd: 0.0123,
		unpricedCalls: 2,
		costPartial: true,
	});
	expect(partial).toContain("本会话累计估算 $0.0123");
	expect(partial).toContain("部分未计价");
	expect(partial).toContain("2 次");

	const unknownZero = await renderUsage({
		pricing: "unknown",
		accumulatedCostUsd: 0,
		unpricedCalls: 0,
		costPartial: false,
	});
	expect(unknownZero).toContain("当前模型：价格未知");
	expect(unknownZero).toContain("本会话累计估算 $0.0000");
	expect(unknownZero).not.toContain("未知（缺少定价数据）");
});

test("failed replies offer in-place edit, guarded retry and dismiss without replaying automatically", async () => {
	const failed: TranscriptEntry = {
		id: "1:error",
		role: "notice",
		text: "401 Unauthorized: invalid API key",
		at: 2,
		error: true,
		recovery: {
			kind: "credential",
			delivery: "confirmed",
			retryable: true,
			completed: [{ name: "write", status: "succeeded", summary: "wrote out.txt" }],
			unknown: [],
			key: "stable-error-key",
		},
	};
	const initial = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "DEPLOY_APP", at: 1 }, failed],
	};
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	expect(gui.commands.some(command => command.type === "chat.retry" || command.type === "chat.submit")).toBe(false);
	expect(gui.select(".entry-recovery").textContent).toContain("凭据失效或被拒绝");
	expect(gui.select(".entry-recovery").textContent).toContain("已完成的操作");
	expect(gui.select(".entry-recovery").textContent).toContain("write");

	gui.select<HTMLButtonElement>('[data-recovery-edit="1:error"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("DEPLOY_APP");
	expect(gui.commands.some(command => command.type === "chat.retry" || command.type === "chat.submit")).toBe(false);
	// Leaving the draft untouched (cancel) keeps the editable original.
	gui.emit("runtime", initial.runtime);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("DEPLOY_APP");

	// Reconnect re-renders the persisted failure but never issues a retry by itself.
	gui.disconnect();
	await gui.reconnect();
	gui.control(true);
	expect(gui.commands.some(command => command.type === "chat.retry")).toBe(false);

	gui.select<HTMLButtonElement>('[data-recovery-retry="1:error"]').click();
	const retry = gui.commands.findLast(command => command.type === "chat.retry")!;
	expect(retry).toBeDefined();
	gui.reply({ commandId: retry.commandId, ok: true, data: { started: true } });
	await Bun.sleep(0);

	gui.select<HTMLButtonElement>('[data-recovery-dismiss="1:error"]').click();
	const dismiss = gui.commands.findLast(command => command.type === "chat.recovery.dismiss")!;
	expect(dismiss).toMatchObject({ recoveryId: "stable-error-key" });
	gui.reply({ commandId: dismiss.commandId, ok: true, data: { dismissed: true } });
	await Bun.sleep(0);
	expect(gui.document.querySelector(".entry-recovery")).toBeNull();
});

test("an unconfirmed delivery requires checking history before retry, and unknown side effects need confirmation", async () => {
	const failed: TranscriptEntry = {
		id: "3:error",
		role: "notice",
		text: "fetch failed: socket hang up",
		at: 4,
		error: true,
		recovery: {
			kind: "network",
			delivery: "unconfirmed",
			retryable: true,
			completed: [],
			unknown: [{ name: "bash" }],
		},
	};
	const initial = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "RUN_AND_WRITE", at: 1 }, failed],
	};
	const gui = await workbench(new Map(), initial);
	gui.control(true);
	expect(gui.select<HTMLButtonElement>('[data-recovery-retry="3:error"]').disabled).toBe(true);
	expect(gui.select(".entry-recovery").textContent).toContain("请求可能尚未送达模型");
	expect(gui.select(".entry-recovery").textContent).toContain("bash");
	const checkHistory = () => {
		gui.select<HTMLButtonElement>('[data-recovery-history="3:error"]').click();
		return gui.commands.findLast(command => command.type === "sessions.read")!.commandId;
	};
	const retryDisabled = () => gui.select<HTMLButtonElement>('[data-recovery-retry="3:error"]').disabled;
	const first = checkHistory();
	expect(retryDisabled()).toBe(true);
	gui.reply({ commandId: first, ok: false, code: "timeout" });
	expect(retryDisabled()).toBe(true);
	gui.reply({
		commandId: checkHistory(),
		ok: true,
		data: {
			page: {
				session: { ...session, sessionId: "another-session" },
				entries: initial.transcript,
			},
		},
	});
	expect(retryDisabled()).toBe(true);
	gui.reply({
		commandId: checkHistory(),
		ok: true,
		data: {
			page: {
				session,
				entries: [{ ...failed, recovery: { ...failed.recovery, key: "other-turn" } }],
			},
		},
	});
	expect(retryDisabled()).toBe(true);
	gui.reply({ commandId: checkHistory(), ok: true, data: { page: { session, entries: initial.transcript } } });
	gui.select("#close-preview").click();
	expect(gui.select<HTMLButtonElement>('[data-recovery-retry="3:error"]').disabled).toBe(false);
	gui.select<HTMLButtonElement>('[data-recovery-retry="3:error"]').click();
	expect(gui.commands.some(command => command.type === "chat.retry")).toBe(false);
	expect(gui.select(".recovery-confirm").textContent).toContain("结果未知");
	gui.select<HTMLButtonElement>('[data-recovery-cancel="3:error"]').click();
	expect(gui.document.querySelector(".recovery-confirm")).toBeNull();
	gui.select<HTMLButtonElement>('[data-recovery-retry="3:error"]').click();
	gui.select<HTMLButtonElement>('[data-recovery-confirm="3:error"]').click();
	expect(gui.commands.filter(command => command.type === "chat.retry")).toHaveLength(1);
});

test("compacting and auto-retrying report running, gate actions, and explain blocked switches", async () => {
	const compacting = {
		...snapshot,
		pending: [] as typeof snapshot.pending,
		runtime: {
			...snapshot.runtime!,
			status: "running" as const,
			activity: { kind: "compacting" as const, since: Date.now() - 5_000, reason: "threshold" as const },
			compaction: { running: true, since: Date.now() - 5_000, reason: "threshold" as const },
		},
		transcript: [],
	};
	const gui = await workbench(new Map(), compacting);
	gui.control(true);
	expect(gui.select("#reply-status").textContent).toContain("正在整理上下文");
	expect(gui.select("#run-status").textContent).toContain("消息会排队");
	expect(gui.select<HTMLButtonElement>("#stop").disabled).toBe(false);
	expect(gui.select<HTMLButtonElement>("#new-session").disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(true);
	const send = gui.select<HTMLButtonElement>("#composer button[type=submit]");
	expect(send.textContent).toBe("排队发送");
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "整理期间排队";
	gui.dispatch(draft, "input");
	gui.dispatch(gui.select("#composer"), "submit");
	const queued = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(queued).toBeDefined();
	gui.reply({ commandId: queued.commandId, ok: true, data: { admitted: true } });
	await Bun.sleep(0);
	gui.select<HTMLButtonElement>("#stop").click();
	expect(gui.commands.some(command => command.type === "chat.stop")).toBe(true);

	// A reconnect snapshot restores the compacting state instead of showing idle.
	gui.disconnect();
	await gui.reconnect();
	gui.control(true);
	expect(gui.select("#reply-status").textContent).toContain("正在整理上下文");
	expect(gui.select<HTMLButtonElement>("#new-session").disabled).toBe(true);

	const retryAt = Date.now() + 30_000;
	gui.emit("runtime", {
		...compacting.runtime,
		status: "running",
		activity: {
			kind: "retry",
			since: Date.now(),
			attempt: 2,
			maxAttempts: 4,
			retryAt,
			errorMessage: "429 rate limit",
		},
		compaction: undefined,
		retry: { since: Date.now(), attempt: 2, maxAttempts: 4, retryAt, errorMessage: "429 rate limit" },
	});
	expect(gui.select("#reply-status").textContent).toContain("正在重试模型请求");
	expect(gui.select("#reply-status").textContent).toContain("第 2/4 次尝试");
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>("#new-session").disabled).toBe(true);

	gui.emit("runtime", { ...compacting.runtime, status: "idle", activity: undefined, compaction: undefined });
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(false);
	expect(gui.select<HTMLButtonElement>("#new-session").disabled).toBe(false);
	expect(gui.select("#composer button[type=submit]").textContent).toBe("发送");
});

test("edit and resend restores the full recovery prompt instead of the clipped display text", async () => {
	const prompt = `FULL_PROMPT_${"z".repeat(9_000)}`;
	const failed: TranscriptEntry = {
		id: "1:error",
		role: "notice",
		text: "401 Unauthorized",
		at: 2,
		error: true,
		recovery: {
			kind: "credential",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [],
			prompt,
			key: "long-prompt-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [
			{ id: "0:user", role: "user" as const, text: `${prompt.slice(0, 8_000)}\n…（已截断）`, at: 1, truncated: true },
			failed,
		],
	});
	gui.control(true);
	gui.select<HTMLButtonElement>('[data-recovery-edit="1:error"]').click();
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	expect(draft.value).toBe(prompt);
	expect(draft.value).not.toContain("已截断");
	expect(gui.document.querySelector(".notices")?.textContent).toContain("可编辑文字");
});

test("a capped recovery prompt is restored with an explicit truncation warning", async () => {
	const failed: TranscriptEntry = {
		id: "1:error",
		role: "notice",
		text: "upstream error",
		at: 2,
		error: true,
		recovery: {
			kind: "unknown",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [],
			prompt: "PARTIAL_PROMPT",
			promptTruncated: true,
			key: "capped-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "PARTIAL_PROMPT", at: 1 }, failed],
	});
	gui.control(true);
	gui.select<HTMLButtonElement>('[data-recovery-edit="1:error"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("PARTIAL_PROMPT");
	const notices = gui.document.querySelector(".notices")?.textContent ?? "";
	expect(notices).toContain("截断");
	expect(notices).not.toContain("可编辑文字已放回");
});

test("a stopped reply uses a stopped heading and gates edit on the history check", async () => {
	const stopped: TranscriptEntry = {
		id: "3:stopped",
		role: "notice",
		text: "回答已停止",
		at: 4,
		recovery: {
			kind: "cancelled",
			delivery: "unconfirmed",
			retryable: true,
			completed: [],
			unknown: [{ name: "bash" }],
			prompt: "INTERRUPTED_TASK",
			key: "stopped-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "INTERRUPTED_TASK", at: 1 }, stopped],
	});
	gui.control(true);
	const block = () => gui.select(".entry-recovery").textContent ?? "";
	expect(block()).toContain("回答已停止");
	expect(block()).not.toContain("模型请求失败");
	expect(gui.select<HTMLButtonElement>('[data-recovery-edit="3:stopped"]').disabled).toBe(true);
	gui.select<HTMLButtonElement>('[data-recovery-history="3:stopped"]').click();
	const history = gui.commands.findLast(command => command.type === "sessions.read")!;
	expect(gui.select<HTMLButtonElement>('[data-recovery-edit="3:stopped"]').disabled).toBe(true);
	gui.reply({ commandId: history.commandId, ok: true, data: { page: { session, entries: [stopped] } } });
	gui.select("#close-preview").click();
	expect(gui.select<HTMLButtonElement>('[data-recovery-edit="3:stopped"]').disabled).toBe(false);
	gui.select<HTMLButtonElement>('[data-recovery-edit="3:stopped"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("INTERRUPTED_TASK");
});

test("a dismissed recovery stays hidden when history gives the entry a new id", async () => {
	const failed: TranscriptEntry = {
		id: "history:7:error",
		role: "notice",
		text: "upstream error",
		at: 8,
		error: true,
		recovery: {
			kind: "unknown",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [],
			key: "stable-history-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const, dismissedRecovery: ["stable-history-key"] },
		transcript: [{ id: "history:6:user", role: "user" as const, text: "OLD_TASK", at: 7 }, failed],
	});
	gui.control(true);
	expect(gui.document.querySelector(".entry-recovery")).toBeNull();
});

test("a finished compaction keeps its result while the runtime drains, then clears the controls", async () => {
	const since = Date.now() - 5_000;
	const compaction = { running: false, since, reason: "threshold" as const, result: { at: Date.now(), ok: false, skipped: true } };
	const draining = {
		...snapshot,
		pending: [] as typeof snapshot.pending,
		runtime: {
			...snapshot.runtime!,
			status: "running" as const,
			activity: { kind: "preparing" as const, since: Date.now() },
			compaction,
		},
		transcript: [],
	};
	const gui = await workbench(new Map(), draining);
	gui.control(true);
	expect(gui.select("#reply-status").textContent).toContain("正在准备下一步");
	expect(gui.select(".runtime-strip").textContent).toContain("上次整理被跳过");
	expect(gui.select<HTMLButtonElement>("#stop").disabled).toBe(false);
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(true);
	gui.emit("runtime", { ...draining.runtime, status: "idle", activity: undefined });
	expect(gui.select("#reply-status").textContent).toBe("");
	expect(gui.select(".runtime-strip").textContent).toContain("上次整理被跳过");
	expect(gui.select<HTMLButtonElement>("#compact-context").disabled).toBe(false);
	expect(gui.select("#composer button[type=submit]").textContent).toBe("发送");
});

test("an image prompt is flagged instead of claiming the full input was restored", async () => {
	const failed: TranscriptEntry = {
		id: "1:error",
		role: "notice",
		text: "timeout",
		at: 2,
		error: true,
		recovery: {
			kind: "timeout",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [],
			prompt: "看图调整布局",
			promptHasImages: true,
			key: "image-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "看图调整布局\n[图片]", at: 1 }, failed],
	});
	gui.control(true);
	gui.select<HTMLButtonElement>('[data-recovery-edit="1:error"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("看图调整布局");
	const notices = gui.document.querySelector(".notices")?.textContent ?? "";
	expect(notices).toContain("包含图片");
	expect(notices).not.toContain("可编辑文字已放回");
});

test("an image-only prompt never restores the transcript placeholder or claims success", async () => {
	const failed: TranscriptEntry = {
		id: "1:error",
		role: "notice",
		text: "401 Unauthorized",
		at: 2,
		error: true,
		recovery: {
			kind: "credential",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [],
			prompt: "",
			promptHasImages: true,
			key: "image-only-key",
		},
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [{ id: "0:user", role: "user" as const, text: "[图片]", at: 1 }, failed],
	});
	gui.control(true);
	gui.select<HTMLButtonElement>('[data-recovery-edit="1:error"]').click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
	const notices = gui.document.querySelector(".notices")?.textContent ?? "";
	expect(notices).toContain("只有图片");
	expect(notices).toContain("重新附上图片");
	expect(notices).not.toContain("可编辑文字已放回");
});

test("the live client removes an earlier stopped card when a parallel result replaces it", async () => {
	const stopped = (id: string, key: string): TranscriptEntry => ({
		id,
		role: "notice",
		text: "回答已停止",
		at: 10,
		recovery: {
			kind: "cancelled",
			delivery: "confirmed",
			retryable: true,
			completed: [],
			unknown: [{ name: "bash" }],
			key,
		},
	});
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		transcript: [],
	});
	gui.control(true);
	gui.emit("transcript.append", { session, entries: [stopped("m3:stopped", "stop-1")] });
	expect(gui.document.querySelectorAll(".entry-recovery")).toHaveLength(1);
	gui.emit("transcript.remove", { session, entryIds: ["m3:stopped"] });
	gui.emit("transcript.append", { session, entries: [stopped("m4:stopped", "stop-2")] });
	expect(gui.document.querySelectorAll(".entry-recovery")).toHaveLength(1);
	expect(gui.document.querySelector(".entry-recovery")?.textContent).toContain("回答已停止");
});

for (const name of ["diff", "review", "undo", "find 单元"]) {
	test(`/${name} opens the relevant preview without submitting or applying anything`, async () => {
		const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
		gui.control(true);
		const draft = gui.select<HTMLTextAreaElement>("#draft");
		draft.value = `/${name}`;
		gui.dispatch(draft, "input");
		gui.keydown(draft, { key: "Enter" });
		if (name === "undo") {
			const list = gui.commands.findLast(command => command.type === "changes.list")!;
			gui.reply({
				commandId: list.commandId,
				ok: true,
				data: {
					changes: { revision: "1", boundary: "", turns: ["old", "latest"].map(turn => ({ turn, files: [] })) },
				},
			});
			await Bun.sleep(0);
			expect(gui.commands.at(-1)).toMatchObject({ type: "changes.preview", turn: "latest" });
		} else if (name === "find 单元") {
			expect(gui.select<HTMLInputElement>("#conversation-search").value).toBe("单元");
		} else {
			expect(gui.commands.some(command => command.type === "project.diff")).toBe(true);
			expect(gui.select("#git-diff").textContent).toContain("只读");
		}
		expect(
			gui.commands.some(command => ["project.review", "changes.restore", "chat.submit"].includes(command.type)),
		).toBe(false);
	});
}

test("a controller taking over a review can cancel it and cannot submit a draft during review", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	gui.emit("runtime", { ...imageSnapshot.runtime!, reviewRunning: true });
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "保留草稿";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
	gui.select("#stop-review").click();
	expect(gui.commands.at(-1)).toMatchObject({ type: "project.review.cancel", target: scope });
	gui.emit("runtime", { ...imageSnapshot.runtime!, reviewRunning: false });
	expect(gui.document.querySelector("#stop-review")).toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("保留草稿");
});

const gitPreviewSample = {
	id: "two-files",
	capturedAt: new Date(0).toISOString(),
	base: "abc123",
	patch: "+ONE\n+TWO\n",
	files: [
		{ path: "one.ts", stage: "base", rawDiff: "+ONE\n", linesAdded: 1, linesRemoved: 0 },
		{ path: "two.ts", stage: "base", rawDiff: "+TWO\n", linesAdded: 1, linesRemoved: 0 },
	],
	excluded: [],
	note: "原始内容",
};
const gitReviewSample = {
	id: "saved-report",
	capturedAt: new Date(1).toISOString(),
	model: "old-model",
	base: "abc123",
	output: "OLD <img> FINDING",
	requests: 1,
	tokens: 24,
	cost: 0.01,
	partial: false,
	cancelled: false,
};

test("review confirmation shows the restricted read scope before the user sends a protected diff", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "/review";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	const preview = gui.commands.findLast(command => command.type === "project.diff")!;
	gui.reply({
		commandId: preview.commandId,
		ok: true,
		data: {
			diff: { ...gitPreviewSample, allowContextReads: false, excluded: [{ path: "local.ts", reason: "sensitive" }] },
		},
	});
	await Bun.sleep(0);
	const panel = gui.select("#git-diff");
	expect(panel.textContent).toContain("疑似敏感");
	expect(panel.textContent).toContain("不会额外读取项目文件");
	expect(gui.commands.some(command => command.type === "project.review")).toBe(false);
});

test("Git base and file filters are re-previewed before confirming the exact snapshot with a comment", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "/review main";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	const first = gui.commands.findLast(c => c.type === "project.diff")!;
	expect(first).toMatchObject({ base: "main", target: scope });
	gui.reply({ commandId: first.commandId, ok: true, data: { diff: gitPreviewSample } });
	await Bun.sleep(0);
	gui.select('[data-git-file="two.ts"]').click();
	expect(gui.select("#git-patch").textContent).toBe("+TWO\n");
	gui.select('[data-git-exclude="one.ts"]').click();
	const filtered = gui.commands.findLast(c => c.type === "project.diff")!;
	expect(filtered).toMatchObject({ base: "main", excludedPaths: ["one.ts"], target: scope });
	expect(gui.document.querySelector("#review-confirm")).toBeNull();
	gui.reply({
		commandId: filtered.commandId,
		ok: true,
		data: {
			diff: {
				...gitPreviewSample,
				id: "only-two",
				patch: "+TWO\n",
				files: gitPreviewSample.files.slice(1),
				excluded: [{ path: "one.ts", reason: "user" }],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select("#git-patch").textContent).toBe("+TWO\n");
	expect(gui.commands.some(c => c.type === "project.review")).toBe(false);
	const comment = gui.select<HTMLTextAreaElement>("#git-comment");
	comment.value = "请检查边界";
	gui.dispatch(comment, "input");
	gui.select("#review-confirm").click();
	const review = gui.commands.findLast(c => c.type === "project.review")!;
	expect(review).toMatchObject({
		target: scope,
		base: "main",
		excludedPaths: ["one.ts"],
		comment: "请检查边界",
		confirmed: true,
		snapshotId: "only-two",
	});
	gui.reply({ commandId: review.commandId, ok: true, data: { review: gitReviewSample } });
	await Bun.sleep(0);
	const base = gui.select<HTMLInputElement>("#git-base");
	base.value = "other";
	gui.dispatch(base, "input");
	gui.select("#refresh-git-diff").click();
	expect(gui.commands.filter(c => c.type === "project.diff")).toHaveLength(2);
	gui.select("#git-scope-cancel").click();
	expect(gui.select<HTMLInputElement>("#git-base").value).toBe("main");
	const again = gui.select<HTMLInputElement>("#git-base");
	again.value = "other";
	gui.dispatch(again, "input");
	gui.select("#refresh-git-diff").click();
	gui.select("#git-scope-keep").click();
	const kept = gui.commands.findLast(c => c.type === "project.diff")!;
	expect(kept).toMatchObject({ base: "other", excludedPaths: ["one.ts"] });
	gui.reply({ commandId: kept.commandId, ok: false, message: "没有该基准" });
	await Bun.sleep(0);
	const workspace = gui.select<HTMLInputElement>("#git-base");
	workspace.value = "";
	gui.dispatch(workspace, "input");
	gui.select("#refresh-git-diff").click();
	gui.select("#git-scope-reset").click();
	const refresh = gui.commands.findLast(c => c.type === "project.diff")!;
	expect(refresh).not.toHaveProperty("base");
	expect(refresh).not.toHaveProperty("excludedPaths");
	gui.reply({ commandId: refresh.commandId, ok: false, message: "没有该基准" });
	await Bun.sleep(0);
	expect(gui.select("#git-diff").textContent).toContain("没有该基准");
	expect(gui.select(".review-output").textContent).toBe(gitReviewSample.output);
	expect(gui.select("#git-diff").textContent).toContain("旧版本");
	expect(gui.document.querySelector("#review-confirm")).toBeNull();
});

test("Git comments referencing removed files must be checked after the filter changes", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "/diff HEAD";
	gui.dispatch(draft, "input");
	gui.keydown(draft, { key: "Enter" });
	const first = gui.commands.findLast(c => c.type === "project.diff")!;
	expect(first).toMatchObject({ base: "HEAD" });
	gui.reply({ commandId: first.commandId, ok: true, data: { diff: gitPreviewSample } });
	await Bun.sleep(0);
	const patch = gui.select("#git-patch");
	Object.defineProperty(gui.window, "getSelection", {
		value: () => ({ anchorNode: patch, focusNode: patch, toString: () => "+ONE" }),
	});
	gui.select("#git-quote").click();
	gui.select('[data-git-exclude="one.ts"]').click();
	const filtered = gui.commands.findLast(c => c.type === "project.diff")!;
	gui.reply({
		commandId: filtered.commandId,
		ok: true,
		data: {
			diff: { ...gitPreviewSample, id: "new", patch: "+TWO\n", files: gitPreviewSample.files.slice(1) },
		},
	});
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#git-comment").value).toBe("+ONE");
	expect(gui.select<HTMLButtonElement>("#review-confirm").disabled).toBe(true);
	gui.select("#git-check-comment").click();
	expect(gui.select<HTMLButtonElement>("#review-confirm").disabled).toBe(false);
	const base = gui.select<HTMLInputElement>("#git-base");
	base.value = "main";
	gui.dispatch(base, "input");
	expect(gui.select<HTMLButtonElement>("#review-confirm").disabled).toBe(true);
	base.value = "HEAD";
	gui.dispatch(base, "input");
	expect(gui.select<HTMLButtonElement>("#review-confirm").disabled).toBe(false);
});

test("Git history reopens saved findings without contacting the model and ignores late reads after a switch", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	gui.select("#open-panel-changes").click();
	gui.select("#review-history").click();
	const read = gui.commands.at(-1)!;
	expect(read).toMatchObject({ type: "project.review.history", target: scope });
	gui.reply({ commandId: read.commandId, ok: true, data: { reviews: [gitReviewSample] } });
	await Bun.sleep(0);
	expect(gui.select("#git-history").textContent).toContain(gitReviewSample.output);
	expect(gui.select("#git-history").textContent).toContain("old-model");
	expect(gui.select("#git-history").querySelector("img")).toBeNull();
	expect(gui.commands.some(c => c.type === "project.review" || c.type === "project.diff")).toBe(false);
	gui.select("#review-history").click();
	const refresh = gui.commands.at(-1)!;
	gui.emit("runtime", { ...imageSnapshot.runtime!, scope: { ...scope, generation: 3 } });
	gui.reply({ commandId: refresh.commandId, ok: true, data: { reviews: [gitReviewSample] } });
	await Bun.sleep(0);
	expect(gui.document.body.textContent).not.toContain(gitReviewSample.output);
});

test("Git changes and review are separate from session restore, require confirmation, and clear on a new scope", async () => {
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [] });
	gui.control(true);
	gui.select("#open-panel-changes").click();
	gui.select("#open-git-diff").click();
	const read = gui.commands.findLast(c => c.type === "project.diff")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: {
			diff: {
				id: "inspected",
				capturedAt: new Date(0).toISOString(),
				patch: "+<b>git added</b>",
				excluded: [{ path: "private", reason: "保护" }],
				note: "只读",
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select("#git-diff").textContent).toContain("+<b>git added</b>");
	expect(gui.select("#git-diff").querySelector("b")).toBeNull();
	expect(gui.select("#git-diff").textContent).toContain("private");
	expect(gui.commands.some(c => c.type === "project.review")).toBe(false);
	gui.select("#review-confirm").click();
	const command = gui.commands.findLast(c => c.type === "project.review")!;
	expect(command).toMatchObject({ snapshotId: "inspected", confirmed: true, target: scope });
	gui.select("#review-cancel").click();
	expect(gui.commands.at(-1)?.type).toBe("project.review.cancel");
	gui.emit("runtime", { ...imageSnapshot.runtime!, scope: { ...scope, generation: 3 } });
	gui.reply({ commandId: command.commandId, ok: true, data: { review: { output: "old model output" } } });
	await Bun.sleep(0);
	expect(gui.document.body.textContent).not.toContain("old model output");
	expect(gui.document.body.textContent).not.toContain("git added");
});

test("the changes panel previews start-to-end actions and reports a partial restore honestly", async () => {
	const gui = await workbench();
	gui.control(true);
	const workspaceTarget = { kind: "workspace" as const, projectId: scope.projectId };
	const at = "2026-12-13T08:00:00.000Z";
	gui.select("#open-panel-changes").click();
	const listed = gui.commands.findLast(command => command.type === "changes.list")!;
	expect(listed.target).toEqual(workspaceTarget);
	gui.reply({
		commandId: listed.commandId,
		ok: true,
		data: {
			changes: {
				revision: "rev-1",
				boundary: "只恢复本会话记录的直接文本写入；命令不在范围。",
				turns: [
					{
						turn: "turn-1",
						firstAt: at,
						lastAt: at,
						changes: 2,
						deleteCount: 0,
						overwriteCount: 1,
						recreateCount: 0,
						files: [
							{ path: "/fixture/a.txt", relativePath: "a.txt", action: "overwrite", changes: 2, firstAt: at, lastAt: at },
						],
					},
				],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".changes-panel").textContent).toContain("a.txt");
	expect(gui.select(".change-file .change-action").textContent).toBe("修改");
	expect(gui.select(".changes-panel").textContent).toContain("2 次记录");
	expect(gui.select(".changes-panel").textContent).toContain("命令不在范围");

	gui.select('[data-changes-preview-turn="turn-1"]').click();
	const preview = gui.commands.findLast(command => command.type === "changes.preview")!;
	expect(preview).toMatchObject({ type: "changes.preview", target: workspaceTarget, turn: "turn-1" });
	const previewResult = {
		ok: true as const,
		data: {
			preview: {
				revision: "rev-1",
				turn: "turn-1",
				firstAt: at,
				lastAt: at,
				changes: 2,
				deleteCount: 0,
				overwriteCount: 1,
				recreateCount: 0,
				boundary: "只恢复本会话记录的直接文本写入；命令不在范围。",
				files: [
					{
						path: "/fixture/a.txt",
						relativePath: "a.txt",
						action: "overwrite",
						changes: 2,
						firstAt: at,
						lastAt: at,
						diff: "-original\n+latest",
					},
				],
			},
		},
	};
	gui.reply({ commandId: preview.commandId, ...previewResult });
	await Bun.sleep(0);
	expect(gui.select(".change-preview .change-diff[open]").textContent).toContain("+latest");
	expect(gui.document.querySelector("[data-changes-restore-turn]")).toBeNull();
	gui.select("[data-changes-preview-cancel]").click();
	gui.select('.change-actions [data-changes-turn="turn-1"]').click();
	const restorePreview = gui.commands.findLast(command => command.type === "changes.preview")!;
	expect(restorePreview.commandId).not.toBe(preview.commandId);
	gui.reply({ commandId: restorePreview.commandId, ...previewResult });
	await Bun.sleep(0);
	expect(gui.select(".change-preview").textContent).toContain("恢复预览");
	expect(gui.select(".change-preview").textContent).toContain("-original");
	expect(gui.select(".change-preview").textContent).toContain("+latest");
	expect(gui.select(".change-preview").textContent).toContain("确认后会实际删除、覆盖或重建工作区文件");

	gui.select("[data-changes-restore-turn]").click();
	const restore = gui.commands.findLast(command => command.type === "changes.restore")!;
	expect(restore).toMatchObject({
		type: "changes.restore",
		target: workspaceTarget,
		turn: "turn-1",
		revision: "rev-1",
		confirmed: true,
	});
	gui.reply({
		commandId: restore.commandId,
		ok: false,
		code: "conflict",
		message: "恢复冲突：a.txt 在本轮之后有新的修改",
		data: {
			revision: "rev-2",
			turn: "turn-1",
			complete: false,
			restored: 0,
			conflict: 1,
			pending: 1,
			boundary: "只恢复本会话记录的直接文本写入；命令不在范围。",
			files: [
				{
					path: "/fixture/a.txt",
					relativePath: "a.txt",
					action: "overwrite",
					status: "conflict",
					message: "本轮之后有新的修改",
				},
				{ path: "/fixture/b.txt", relativePath: "b.txt", action: "delete", status: "pending", message: "因冲突未执行" },
			],
		},
	});
	await Bun.sleep(0);
	const result = gui.select(".change-result");
	expect(result.textContent).toContain("部分完成");
	expect(result.textContent).toContain("冲突 1");
	expect(result.textContent).toContain("未处理 1");
	expect(result.textContent).toContain("a.txt");
	expect(result.textContent).toContain("b.txt");
	expect(result.textContent).not.toContain("已恢复 2 个文件");
	// The list is refreshed after a restore attempt so a stale preview cannot be reused.
	expect(gui.commands.filter(command => command.type === "changes.list").length).toBeGreaterThan(1);
});

test("a read-only window can view changes but cannot restore them", async () => {
	const gui = await workbench();
	gui.control(false);
	const workspaceTarget = { kind: "workspace" as const, projectId: scope.projectId };
	gui.select("#open-panel-changes").click();
	const listed = gui.commands.findLast(command => command.type === "changes.list")!;
	expect(listed.target).toEqual(workspaceTarget);
	gui.reply({
		commandId: listed.commandId,
		ok: true,
		data: {
			changes: {
				revision: "rev-1",
				boundary: "只恢复本会话记录的直接文本写入。",
				turns: [
					{
						turn: "turn-1",
						firstAt: "2026-12-13T08:00:00.000Z",
						lastAt: "2026-12-13T08:00:00.000Z",
						changes: 1,
						deleteCount: 0,
						overwriteCount: 1,
						recreateCount: 0,
						files: [
							{
								path: "/fixture/a.txt",
								relativePath: "a.txt",
								action: "overwrite",
								changes: 1,
								firstAt: "2026-12-13T08:00:00.000Z",
								lastAt: "2026-12-13T08:00:00.000Z",
							},
						],
					},
				],
			},
		},
	});
	await Bun.sleep(0);
	const disabled = gui.select<HTMLButtonElement>('[data-changes-turn="turn-1"][disabled]');
	expect(disabled.getAttribute("title")).toContain("接管控制");
	gui.select('[data-changes-preview-turn="turn-1"]:not([disabled])').click();
	const preview = gui.commands.findLast(command => command.type === "changes.preview")!;
	gui.reply({
		commandId: preview.commandId,
		ok: true,
		data: {
			preview: {
				revision: "rev-1",
				turn: "turn-1",
				firstAt: "2026-12-13T08:00:00.000Z",
				lastAt: "2026-12-13T08:00:00.000Z",
				changes: 1,
				deleteCount: 0,
				overwriteCount: 1,
				recreateCount: 0,
				boundary: "只恢复本会话记录的直接文本写入。",
				files: [
					{
						path: "/fixture/a.txt",
						relativePath: "a.txt",
						action: "overwrite",
						changes: 1,
						firstAt: "2026-12-13T08:00:00.000Z",
						lastAt: "2026-12-13T08:00:00.000Z",
					},
				],
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.select(".change-preview").textContent).toContain("只读");
	expect(gui.document.querySelector("[data-changes-restore-turn]")).toBeNull();
	expect(gui.commands.some(command => command.type === "changes.restore")).toBe(false);
	gui.select("#close-panel").click();
	gui.select("#open-panel-changes").click();
	expect(gui.document.querySelector(".change-preview")).toBeNull();
	expect(gui.commands.filter(command => command.type === "changes.list")).toHaveLength(2);
});

test("a live-appended history image button requests exactly one attachment and paints loading", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("transcript.append", {
		session,
		entries: [
			{
				id: "live:user",
				role: "user",
				text: "截图如下",
				at: 1,
				sourceId: "message-image-1",
				images: [{ imageIndex: 0, mimeType: "image/png", available: true }],
			},
		],
	});
	const button = gui.select<HTMLButtonElement>("[data-history-image]");
	expect(button.getAttribute("aria-label")).toContain("第 1 张");
	button.click();
	const reads = gui.commands.filter(command => command.type === "attachments.read");
	expect(reads).toHaveLength(1);
	expect(reads[0]).toMatchObject({
		target: { kind: "workspace", projectId: "project" },
		session,
		sourceId: "message-image-1",
		imageIndex: 0,
	});
	// The click paints the loading state synchronously; the old button is gone.
	expect(gui.document.querySelector("[data-history-image]")).toBeNull();
	expect(gui.document.body.textContent).toContain("正在从本机会话读取");
});

test("the research panel pages to older sources and opens one beyond the first 50", async () => {
	const gui = await workbench(new Map(), {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
		pending: [],
		transcript: [],
	});
	gui.control(true);
	const source = (id: string, title: string) => ({
		id,
		title,
		retrievedAt: "2026-12-13T08:00:00.000Z",
		read: true,
		coverage: {
			acquisition: "local" as const,
			fetchedBytes: 100,
			fetchTruncated: false,
			extractedChars: 10,
			totalChars: 10,
			extractionTruncated: false,
		},
		range: { offset: 1, end: 10, totalChars: 10, truncated: false },
		reportReferences: [],
	});
	gui.select("#open-panel-sources").click();
	const first = gui.commands.findLast(command => command.type === "research.list")!;
	expect(first).toMatchObject({ offset: 0, limit: 50 });
	gui.reply({
		commandId: first.commandId,
		ok: true,
		data: {
			research: {
				sources: [source("S51", "最新来源")],
				total: 51,
				limit: 50,
				offset: 0,
				nextOffset: 50,
				truncated: true,
			},
		},
	});
	await Bun.sleep(0);
	const more = gui.select<HTMLButtonElement>('[data-research-more="50"]');
	more.click();
	const second = gui.commands.findLast(command => command.type === "research.list")!;
	expect(second).toMatchObject({ offset: 50, limit: 50 });
	gui.reply({
		commandId: second.commandId,
		ok: true,
		data: {
			research: {
				sources: [source("S1", "最旧来源")],
				total: 51,
				limit: 50,
				offset: 50,
				truncated: false,
			},
		},
	});
	await Bun.sleep(0);
	expect(gui.document.body.textContent).toContain("S1 · 最旧来源");
	expect(gui.document.body.textContent).toContain("显示第 1–2 条来源，共 51 条");
	gui.select('[data-research-source="S1"]').click();
	const read = gui.commands.findLast(command => command.type === "research.read")!;
	expect(read).toMatchObject({ sourceId: "S1", target: { kind: "workspace", projectId: "project" } });
});

test("IME input and trailing browser events after takeover only update the original session", async () => {
	const storage = new Map<string, string>();
	const gui = await workbench(storage);
	gui.control(true);
	const input = gui.select<HTMLTextAreaElement>("#draft");
	gui.dispatch(input, "compositionstart");
	input.value = "拼音";
	gui.dispatch(input, "input");
	gui.control(false);
	const next = { ...session, sessionId: "session-b" };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		runtime: { ...snapshot.runtime!, session: next, scope: { ...scope, ...next, generation: 2 } },
	});
	input.value = "拼音甲";
	gui.dispatch(input, "input");
	gui.dispatch(input, "compositionend");
	gui.dispatch(input, "input");
	gui.control(true);
	expect([...storage.values()].map(value => JSON.parse(value).text)).toEqual(["拼音甲"]);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("");
	expect(gui.commands.filter(command => command.type === "ui.save")).toHaveLength(0);
});

test("deleting an inactive session clears unloaded channel drafts in this and other open tabs only for that project", async () => {
	const other = { ...session, sessionId: "older" };
	const initial = {
		...snapshot,
		runtime: { ...snapshot.runtime!, status: "idle" as const },
		workspace: {
			...snapshot.workspace,
			sessions: [
				{ key: session, title: "当前", updatedAt: 2, active: true },
				{ key: other, title: "旧会话", updatedAt: 1, active: false },
			],
		},
	};
	const stored = (project: string, channel: string) =>
		"my-agent-draft:" + JSON.stringify([project, other.presetId, other.sessionId, channel]);
	const first = new Map([
		[stored("project", "main"), "old"],
		[stored("project", "side"), "side"],
		[stored("another", "main"), "keep"],
	]);
	const second = new Map(first);
	const gui = await workbench(first, initial);
	const otherTab = await workbench(second, initial);
	gui.control(true);
	otherTab.control(false);
	otherTab.select('[data-session="older"]').click();
	const preview = otherTab.commands.findLast(c => c.type === "sessions.read")!;
	gui.select('[data-manage-session="older"]').click();
	gui.select('[data-session-action="delete"]').click();
	gui.select('[data-session-action="confirm-delete"]').click();
	expect(gui.commands.at(-1)?.type).toBe("sessions.organize");
	// The issuer drops its connection before receiving the command result.
	gui.disconnect();
	otherTab.emit("session.deleted", { session: other });
	otherTab.reply({
		commandId: preview.commandId,
		ok: true,
		data: {
			page: { session: other, entries: [{ id: "old", role: "user", at: 1, text: "DELETED_PREVIEW" }] },
		},
	});
	expect(otherTab.document.body.textContent).not.toContain("DELETED_PREVIEW");
	expect(otherTab.document.querySelector('[data-session="older"]')).toBeNull();
	expect([...second.values()]).toEqual(["keep"]);
	await gui.reconnect();
	gui.emit("snapshot", { ...snapshot, cursor: 3, workspace: { ...snapshot.workspace, deletedSessions: [other] } });
	expect([...first.values()]).toEqual(["keep"]);
});

test("ordinary chat leaves linked tasks queued and an explicit task start activates only that task", async () => {
	const taskA = {
		...projectTask,
		id: "task-a",
		number: 1,
		title: "任务 A",
		stage: "queued" as const,
		waiting: undefined,
		focus: false,
		sessions: [session],
		nextStep: "先做 A",
		acceptance: [],
		evidence: [],
	};
	const taskB = {
		...taskA,
		id: "task-b",
		number: 2,
		title: "任务 B",
		nextStep: "先做 B",
	};
	const gui = await workbench();
	gui.control(true);
	const project = { ...projectFixture, tasks: [taskA, taskB] };
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		pending: [],
		project,
		runtime: { ...snapshot.runtime!, status: "idle", jobs: [] },
	});
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project } });
	openProjectPanel(gui);
	gui.document.querySelector<HTMLButtonElement>("#task-group-queued")?.click();

	// Ordinary chat in the shared session must not change either task.
	replaceDraft(gui, "你好，今天怎么样？");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const greeting = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(greeting).toMatchObject({ type: "chat.submit", text: "你好，今天怎么样？" });
	gui.reply({ ok: true, commandId: greeting.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(
			command =>
				command.type === "project.apply" && command.command.type === "stage" && command.command.stage === "active",
		),
	).toBe(false);
	openProjectPanel(gui);
	expect(gui.select('[data-project-task="task-a"] .badge').textContent).toBe("待发送");
	expect(gui.select('[data-project-task="task-b"] .badge').textContent).toBe("待发送");

	// Explicitly starting A binds only A, even when clicked twice.
	gui.select('[data-project-task="task-a"] [data-task-primary]').click();
	await Bun.sleep(0);
	openProjectPanel(gui);
	gui.select('[data-project-task="task-a"] [data-task-primary]').click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(brief).toContain("任务：T1 · 任务 A");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const start = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(start.text).toContain("任务：T1 · 任务 A");
	gui.reply({ ok: true, commandId: start.commandId });
	await Bun.sleep(0);
	const stageWrites = gui.commands.filter(
		command => command.type === "project.apply" && command.command.type === "stage",
	);
	expect(stageWrites).toHaveLength(0);
	expect(start).toMatchObject({taskStart:{taskId:"task-a",requestId:start.commandId}});
	const updated = {
		...project,
		revision: 2,
		tasks: [{ ...taskA, stage: "active" as const }, taskB],
	};
	gui.reply({
		ok: true,
		commandId:gui.commands.findLast(c=>c.type==="project.read")!.commandId,
		data: { project: updated },
	});
	await Bun.sleep(0);
	// A duplicate receipt for the same submission must not activate anything again.
	gui.reply({ ok: true, commandId: start.commandId, data: { project: updated } });
	await Bun.sleep(0);
	expect(
		gui.commands.filter(command => command.type === "project.apply" && command.command.type === "stage"),
	).toHaveLength(0);
	openProjectPanel(gui);
	expect(gui.select('[data-project-task="task-a"] .badge').textContent).toBe("执行中");
	expect(gui.select('[data-project-task="task-b"] .badge').textContent).toBe("待发送");
});

test("the start hint follows the selected task brief and stops promising execution after the heading changes", async () => {
	const { gui } = await openTaskBriefChoiceForTest("原稿");
	const hint = () => gui.document.querySelector("#task-start-hint:not([hidden])")?.textContent;
	expect(hint()).toBeUndefined();
	gui.select('[data-task-draft-choice="prepared"]').click();
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	replaceDraft(gui, `${brief}\n补充说明`);
	expect(hint()).toContain("发送后开始执行");
	replaceDraft(gui, `仅供讨论\n${brief}`);
	expect(hint()).not.toContain("发送后开始执行");
	expect(hint()).toContain("不会更新任务状态");
	replaceDraft(gui, brief);
	expect(hint()).toContain("发送后开始执行");
	replaceDraft(gui, "");
	replaceDraft(gui, brief);
	expect(hint()).toBeUndefined();
});

test("keeping the existing draft does not bind the queued task as started", async () => {
	const existing = "保留我自己的原稿";
	const ui: WorkspaceUiStateWire = {
		v: 1,
		revision: 1,
		view: {},
		drafts: [{ key: { ...session, channelId: "main" }, text: existing, updatedAt: 1 }],
		updatedAt: 1,
	};
	const { gui } = await openLinkedTaskForTest(undefined, ui);
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select(".task-draft-choice")).not.toBeNull();
	gui.select('[data-task-draft-choice="existing"]').click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe(existing);
	expect(gui.document.querySelector("#task-start-hint:not([hidden])")).toBeNull();
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit.text).toBe(existing);
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);
});

for (const clearFirst of [true, false]) test(`quoting a task heading must not start work (clear first: ${clearFirst})`, async () => {
	const { gui } = await openLinkedTaskForTest();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const heading = gui.select<HTMLTextAreaElement>("#draft").value.split("\n")[0]!;
	expect(heading).toContain("任务：T1");
	if (clearFirst) replaceDraft(gui, "   ");
	replaceDraft(gui, clearFirst ? heading : `我只想聊聊「${heading}」，先不要开始`);
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ commandId: submit.commandId, ok: true });
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage")).toBe(false);
});

test("a failed start clears its binding and retrying the brief does not activate the task", async () => {
	const { gui } = await openLinkedTaskForTest();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const first = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ ok: false, code: "refused", commandId: first.commandId, message: "发送被拒绝" });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);

	// The retained brief is now an ordinary message; it must be started again explicitly.
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const second = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(second.commandId).not.toBe(first.commandId);
	gui.reply({ ok: true, commandId: second.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);
	openProjectPanel(gui);
	expect(gui.select('[data-project-task="task-1"] .badge').textContent).toBe("待发送");
});

test("an unconfirmed or disconnected task start never activates the task", async () => {
	const stageWrites = (gui: Workbench) =>
		gui.commands.filter(command => command.type === "project.apply" && command.command.type === "stage");
	const clearUnconfirmed = (
		gui: Workbench,
		pageSession: { presetId: string; sessionId: string } = session,
	) => {
		gui.select("#check-submit-history").click();
		gui.reply({
			commandId: gui.commands.at(-1)!.commandId,
			ok: true,
			data: { page: { session: pageSession, entries: [] } },
		});
		gui.select("#close-preview").click();
	};

	const { gui } = await openLinkedTaskForTest();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const unconfirmed = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ ok: false, code: "unconfirmed", commandId: unconfirmed.commandId });
	await Bun.sleep(0);
	expect(stageWrites(gui)).toHaveLength(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 联调验收");

	// A later accepted ordinary message must not inherit the failed start. The
	// pre-fix implementation scanned every queued task on any successful submit.
	clearUnconfirmed(gui);
	replaceDraft(gui, "确认历史后的普通消息");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const followUp = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(followUp.text).toBe("确认历史后的普通消息");
	gui.reply({ ok: true, commandId: followUp.commandId });
	await Bun.sleep(0);
	expect(stageWrites(gui)).toHaveLength(0);

	const second = await openLinkedTaskForTest();
	second.gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	second.gui.dispatch(second.gui.select("#composer"), "submit");
	await Bun.sleep(0);
	second.gui.disconnect();
	await Bun.sleep(0);
	expect(stageWrites(second.gui)).toHaveLength(0);
	expect(second.gui.commands.filter(command => command.type === "chat.submit")).toHaveLength(1);

	// Reconnect, restore the board and send a normal message; it must not start
	// the queued task either.
	await second.gui.reconnect();
	second.gui.control(true);
	second.gui.emit("project", second.project);
	await Bun.sleep(0);
	clearUnconfirmed(second.gui);
	replaceDraft(second.gui, "断线重连后的普通消息");
	second.gui.dispatch(second.gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const afterReconnect = second.gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(afterReconnect.text).toBe("断线重连后的普通消息");
	second.gui.reply({ ok: true, commandId: afterReconnect.commandId });
	await Bun.sleep(0);
	expect(stageWrites(second.gui)).toHaveLength(0);
});

test("cancelling or archiving a task clears its pending start intent", async () => {
	for (const change of [
		{ cancelled: { reason: "别处取消", at: 2 } },
		{ archivedAt: 2 },
	] as const) {
		const taskA = {
			...projectTask,
			id: "task-a",
			number: 1,
			title: "任务 A",
			stage: "queued" as const,
			waiting: undefined,
			focus: false,
			sessions: [session],
			nextStep: "先做 A",
			acceptance: [],
			evidence: [],
		};
		const taskB = { ...taskA, id: "task-b", number: 2, title: "任务 B", nextStep: "先做 B" };
		const { gui, project } = await openLinkedTaskForTest(taskA, undefined, [taskB]);
		gui.select('[data-project-task="task-a"] [data-task-primary]').click();
		await Bun.sleep(0);
		expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("任务：T1 · 任务 A");
		gui.emit("project", {
			...project,
			revision: 2,
			tasks: [{ ...taskA, ...change }, taskB],
		});
		await Bun.sleep(0);
		gui.dispatch(gui.select("#composer"), "submit");
		await Bun.sleep(0);
		const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
		gui.reply({ ok: true, commandId: submit.commandId });
		await Bun.sleep(0);
		// The old scanner moved every queued linked task (B here) to active.
		expect(
			gui.commands.filter(command => command.type === "project.apply" && command.command.type === "stage"),
		).toHaveLength(0);
		openProjectPanel(gui);
		expect(gui.select('[data-project-task="task-b"] .badge').textContent).toBe("待发送");
	}
});

test("legacy acceptance records and cancellation history stay visible on the task card", async () => {
	const task = {
		...projectTask,
		id: "task-history",
		number: 7,
		title: "历史任务",
		stage: "review" as const,
		waiting: undefined,
		focus: false,
		acceptances: [
			{
				version: 1,
				at: 1,
				criteria: ["旧条件"],
				evidence: "旧版记录，原始条件未核实",
				legacy: true,
				atUnknown: true,
			},
			{ version: 2, at: 2, criteria: ["新条件"], evidence: "新验收通过" },
		],
		cancellationHistory: [
			{ reason: "第一次误取消", at: 10, reopenedAt: 20 },
			{ reason: "第二次取消", at: 30, reopenedAt: 40 },
		],
	};
	const { gui } = await openTaskBoardForTest(task);
	const card = gui.select('[data-project-task="task-history"]');
	expect(card.textContent).toContain("旧版记录，原始条件未核实");
	expect(card.querySelector('[data-acceptance-version="1"]')?.textContent).toContain("旧版记录，原始条件未核实");
	expect(
		card.querySelector('[data-acceptance-version="1"]')?.hasAttribute("data-at-unknown"),
	).toBe(true);
	expect(card.querySelector('[data-acceptance-version="2"]')?.textContent).toContain("新条件");
	expect(card.textContent).toContain("取消与重开记录");
	expect(card.textContent).toContain("第一次误取消");
	expect(card.textContent).toContain("第二次取消");
	expect(card.querySelectorAll("[data-cancellation-index]")).toHaveLength(2);
});

test("task start binds titles with markdown and special characters without markup injection", async () => {
	const title = '修复 **Markdown** <script>alert("x")</script> & "引号"';
	const taskA = {
		...projectTask,
		id: "task-special",
		number: 3,
		title,
		stage: "queued" as const,
		waiting: undefined,
		focus: false,
		sessions: [session],
		acceptance: [],
		evidence: [],
	};
	const taskB = {
		...taskA,
		id: "task-other",
		number: 4,
		title: "同会话另一个任务",
	};
	const { gui } = await openLinkedTaskForTest(taskA, undefined, [taskB]);
	expect(gui.document.querySelector(".project-panel script")).toBeNull();
	expect(gui.select('[data-project-task="task-special"]').textContent).toContain(title);
	gui.select('[data-project-task="task-special"] [data-task-primary]').click();
	await Bun.sleep(0);
	const draft = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(draft).toContain(`任务：T3 · ${title}`);
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit.text).toContain(`任务：T3 · ${title}`);
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	const stages = gui.commands.filter(
		command => command.type === "project.apply" && command.command.type === "stage",
	);
	expect(stages).toHaveLength(0);
	expect(submit).toMatchObject({taskStart:{taskId:"task-special",requestId:submit.commandId}});
});

test("duplicate task titles bind the numbered brief to the clicked task only", async () => {
	const taskA = {
		...projectTask,
		id: "task-a",
		number: 4,
		title: "同名任务",
		stage: "queued" as const,
		waiting: undefined,
		focus: false,
		sessions: [session],
		acceptance: [],
		evidence: [],
	};
	const taskB = { ...taskA, id: "task-b", number: 5 };
	const { gui } = await openLinkedTaskForTest(taskA, undefined, [taskB]);
	gui.select('[data-project-task="task-b"] [data-task-primary]').click();
	await Bun.sleep(0);
	const draft = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(draft).toContain("任务：T5 · 同名任务");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit.text).toContain("任务：T5 · 同名任务");
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	const stages = gui.commands.filter(
		command => command.type === "project.apply" && command.command.type === "stage",
	);
	expect(stages).toHaveLength(0);
	expect(submit).toMatchObject({taskStart:{taskId:"task-b",requestId:submit.commandId}});
});

test("a steering message in a running session never activates a queued task", async () => {
	const { gui } = await openLinkedTaskForTest();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(brief).toContain("任务：T1 · 联调验收");
	gui.emit("runtime", {
		...snapshot.runtime!,
		status: "running",
		steeringRunId: "run-1",
		chatWorkRunning: false,
		jobs: [],
	});
	await Bun.sleep(0);
	gui.select("#steer-current-task").click();
	await Bun.sleep(0);
	const steer = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(steer).toMatchObject({
		type: "chat.submit",
		delivery: "steer",
		steeringRunId: "run-1",
		text: expect.stringContaining("任务：T1 · 联调验收"),
	});
	gui.reply({ ok: true, commandId: steer.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);

	// Returning to idle and sending the same brief again without another explicit
	// start must not activate the task either.
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle", jobs: [] });
	await Bun.sleep(0);
	replaceDraft(gui, brief);
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const followUp = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ ok: true, commandId: followUp.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);
});

test("switching projects and losing the draft target clear a pending task start intent", async () => {
	const first = await openLinkedTaskForTest();
	first.gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const brief = first.gui.select<HTMLTextAreaElement>("#draft").value;
	expect(brief).toContain("任务：T1 · 联调验收");
	const original = first.project;
	const switched = (projectId: string, generation: number, project?: ProjectSnapshotWire) =>
		({
			...snapshot,
			cursor: generation + 1,
			project,
			workspace: { ...snapshot.workspace, projectId },
			runtime: {
				...snapshot.runtime!,
				scope: { ...scope, projectId, generation },
			},
		}) as const;

	// Switch to another project, then back to the original board and session.
	first.gui.emit("snapshot", switched("project-b", 2, undefined));
	await Bun.sleep(0);
	first.gui.emit("snapshot", switched("project", 3, original));
	await Bun.sleep(0);
	replaceDraft(first.gui, brief);
	first.gui.dispatch(first.gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const afterSwitch = first.gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(afterSwitch.text).toBe(brief);
	first.gui.reply({ ok: true, commandId: afterSwitch.commandId });
	await Bun.sleep(0);
	expect(
		first.gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);

	// No session/key for the same project resets the draft target and intent.
	const second = await openLinkedTaskForTest();
	second.gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const secondBrief = second.gui.select<HTMLTextAreaElement>("#draft").value;
	second.gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		project: second.project,
		runtime: undefined,
	});
	await Bun.sleep(0);
	second.gui.emit("runtime", { ...snapshot.runtime!, status: "idle", jobs: [] }, 3);
	await Bun.sleep(0);
	replaceDraft(second.gui, secondBrief);
	second.gui.dispatch(second.gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const afterReset = second.gui.commands.findLast(command => command.type === "chat.submit")!;
	second.gui.reply({ ok: true, commandId: afterReset.commandId });
	await Bun.sleep(0);
	expect(
		second.gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);
});

test("a blocked task card open leaves no task start intent behind", async () => {
	const { gui } = await openLinkedTaskForTest();
	gui.control(false);
	const primary = gui.select<HTMLButtonElement>("[data-task-primary]");
	expect(primary.disabled).toBe(true);
	gui.dispatch(primary, "click");
	await Bun.sleep(0);
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);

	gui.control(true);
	replaceDraft(gui, "任务：T1 · 联调验收\n手写补充");
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(
			command =>
				command.type === "project.apply" && command.command.type === "stage" && command.command.stage === "active",
		),
	).toBe(false);
});

test("picking a slash command clears a pending task start intent", async () => {
	const { gui } = await openLinkedTaskForTest();
	gui.select("[data-task-primary]").click();
	await Bun.sleep(0);
	const brief = gui.select<HTMLTextAreaElement>("#draft").value;
	expect(brief).toContain("任务：T1 · 联调验收");
	replaceDraft(gui, "/he");
	await Bun.sleep(0);
	gui.select('[data-slash="help"]').click();
	await Bun.sleep(0);
	replaceDraft(gui, brief);
	gui.dispatch(gui.select("#composer"), "submit");
	await Bun.sleep(0);
	const submit = gui.commands.findLast(command => command.type === "chat.submit")!;
	expect(submit.text).toBe(brief);
	gui.reply({ ok: true, commandId: submit.commandId });
	await Bun.sleep(0);
	expect(
		gui.commands.some(command => command.type === "project.apply" && command.command.type === "stage"),
	).toBe(false);
});

test("terminal log isolates local preview, inserts editable output, and requires review before rerun", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		runtime: { ...imageSnapshot.runtime!, jobs: [{ ...job, status: "failed" }] },
	});
	gui.control(true);
	gui.select("#open-job-logs").click();
	gui.select("[data-job-output]").click();
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { text: "failed\nhttp://localhost:3000/\nhttp://localhost:8001@fake.test/\nhttps://tracker.test/" },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector("iframe")).toBeNull();
	expect(gui.document.querySelectorAll("[data-local-preview]")).toHaveLength(1);
	gui.select("[data-local-preview]").click();
	const frame = gui.select("iframe");
	expect(frame.getAttribute("src")).toBe("http://localhost:3000/");
	expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
	gui.select("#use-command").click();
	expect(gui.select<HTMLInputElement>("#terminal-command").value).toBe(job.command);
	expect(gui.commands.some(c => c.type === "terminal.run")).toBe(false);
	const excerpt = gui.select<HTMLTextAreaElement>("#log-excerpt");
	excerpt.value = "精简过的报错 @src/test.ts";
	gui.dispatch(excerpt, "input");
	gui.select("#insert-log").click();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toContain("精简过的报错");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).not.toContain("tracker.test");
	expect(gui.select<HTMLTextAreaElement>("#draft").value).not.toContain("@src/test.ts");
	expect(gui.commands.some(c => c.type === "chat.submit")).toBe(false);
});

test("parked preview draft saves only to its own session and returns to the active approval", async () => {
	const other = { ...session, sessionId: "other" };
	const key = { ...other, channelId: "main" };
	const ui: WorkspaceUiStateWire = {
		v: 1,
		revision: 4,
		view: {},
		drafts: [{ key, text: "旧草稿", updatedAt: 1 }],
		updatedAt: 1,
	};
	const gui = await workbench(new Map(), { ...snapshot, ui, pending: [] }, { trackFocus: true });
	gui.control(true);
	replaceDraft(gui, "A 的工作");
	gui.emit("sessions", { sessions: [{ key: other, title: "另一个会话", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	const read = gui.commands.at(-1)!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	expect(gui.select<HTMLButtonElement>("#preview-activate").disabled).toBe(true);
	const textarea = gui.select<HTMLTextAreaElement>("#preview-draft");
	expect(textarea.value).toBe("旧草稿");
	textarea.focus();
	textarea.value = "B 的工作";
	gui.dispatch(textarea, "input");
	gui.keydown(textarea, { key: "Enter" });
	gui.emit("interaction", { requestId: "ask", scope, kind: "question", title: "请选择目标", createdAt: 2 });
	expect(gui.document.activeElement?.id).toBe("preview-draft");
	gui.emit("interaction.settled", { requestId: "ask" });
	gui.emit("interaction", { requestId: "approval", scope, kind: "approval", title: "允许修改？", createdAt: 3 });
	gui.emit("runtime", { ...snapshot.runtime!, status: "running" });
	expect(gui.select<HTMLTextAreaElement>("#preview-draft").value).toBe("B 的工作");
	gui.select("#save-preview-draft").click();
	await Bun.sleep(0);
	const save = gui.commands.findLast(command => command.type === "ui.save")!;
	expect(save).toMatchObject({ expectedRevision: 4, update: { drafts: [{ key, text: "B 的工作" }] } });
	gui.reply({
		commandId: save.commandId,
		ok: true,
		data: { ui: { ...ui, revision: 5, drafts: [{ key, text: "B 的工作", updatedAt: 2 }] } },
	});
	await Bun.sleep(0);
	expect(gui.select("#return-to-owner").textContent).toContain("待处理");
	gui.select("#return-to-owner").click();
	expect(gui.document.querySelector(".preview-overlay")).toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("A 的工作");
	expect(gui.commands.some(command => command.type === "sessions.activate" || command.type === "chat.submit")).toBe(
		false,
	);
	expect(gui.answers).toHaveLength(0);
});

test("parked preview holds session activation until background jobs finish, then restores the draft", async () => {
	const other = { ...session, sessionId: "other" };
	const gui = await workbench(new Map(), { ...snapshot, pending: [] });
	gui.control(true);
	gui.emit("sessions", { sessions: [{ key: other, title: "B", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	const textarea = gui.select<HTMLTextAreaElement>("#preview-draft");
	textarea.value = "\nB <&>";
	gui.dispatch(textarea, "input");
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle" });
	expect(gui.select<HTMLButtonElement>("#preview-activate").disabled).toBe(true);
	gui.emit("runtime", { ...snapshot.runtime!, status: "idle", jobs: [] });
	expect(gui.select<HTMLTextAreaElement>("#preview-draft").value).toBe("\nB <&>");
	expect(gui.select<HTMLButtonElement>("#preview-activate").disabled).toBe(false);
	gui.select("#preview-activate").click();
	await Bun.sleep(0);
	const activate = gui.commands.at(-1)!;
	expect(activate).toMatchObject({ type: "sessions.activate", session: other });
	gui.reply({ commandId: activate.commandId, ok: true });
	gui.emit("runtime", { ...imageSnapshot.runtime!, session: other, scope: { ...scope, ...other, generation: 2 } });
	await Bun.sleep(0);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("\nB <&>");
	expect(gui.commands.some(command => command.type === "chat.submit")).toBe(false);
});

test("parked preview keeps both versions if another client changed the target draft", async () => {
	const other = { ...session, sessionId: "other" };
	const key = { ...other, channelId: "main" };
	const ui: WorkspaceUiStateWire = { v: 1, revision: 4, view: {}, drafts: [], updatedAt: 1 };
	const gui = await workbench(new Map(), { ...snapshot, ui });
	gui.control(true);
	gui.emit("sessions", { sessions: [{ key: other, title: "B", updatedAt: 1, active: false }] });
	gui.select('[data-session="other"]').click();
	gui.reply({
		commandId: gui.commands.at(-1)!.commandId,
		ok: true,
		data: { page: { session: other, entries: [], cursor: null, v: 1 } },
	});
	const textarea = gui.select<HTMLTextAreaElement>("#preview-draft");
	textarea.value = "B local";
	gui.dispatch(textarea, "input");
	gui.emit("ui", { ...ui, revision: 5, drafts: [{ key, text: "B remote", updatedAt: 2 }] });
	expect(gui.select<HTMLTextAreaElement>("#preview-draft").value).toBe("B local");
	expect(gui.select<HTMLButtonElement>("#save-preview-draft").disabled).toBe(true);
	expect(gui.select(".preview-overlay").textContent).toContain("B remote");
	expect(gui.commands.some(command => command.type === "ui.save")).toBe(false);
});

test("terminal review expires across panel switches, mode changes, directory changes and control handoffs", async () => {
	const runtime = { ...imageSnapshot.runtime!, permissions: "manual" as const, terminalRevision: 2, jobs: [job] };
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [], runtime, project: projectFixture });
	gui.control(true);
	gui.select("#open-job-logs").click();
	const field = gui.select<HTMLTextAreaElement>("#terminal-command");
	field.value = "echo confirm-once";
	gui.dispatch(field, "input");
	const run = () => gui.select("#terminal-run").click();
	const starts = () => gui.commands.filter(c => c.type === "terminal.run");
	run();
	gui.select("#close-panel").click();
	gui.select("#open-job-logs").click();
	run();
	expect(starts()).toHaveLength(0);
	gui.select("#project-capsule").click();
	expect(gui.document.querySelector("#terminal-run")).toBeNull();
	gui.select("#open-job-logs").click();
	run();
	expect(starts()).toHaveLength(0);
	gui.emit("runtime", { ...runtime, permissions: "full", terminalRevision: 3 });
	run();
	expect(starts()).toHaveLength(0);
	gui.emit("runtime", { ...runtime, terminalRevision: 4 });
	run();
	expect(starts()).toHaveLength(0);
	gui.emit("runtime", { ...runtime, plan: true, terminalRevision: 5 });
	expect(gui.select<HTMLButtonElement>("#terminal-run").disabled).toBe(true);
	gui.emit("runtime", { ...runtime, terminalRevision: 6 });
	run();
	expect(starts()).toHaveLength(0);
	gui.control(false);
	gui.control(true);
	run();
	expect(starts()).toHaveLength(0);
	gui.emit("snapshot", {
		...imageSnapshot,
		pending: [],
		cursor: 8,
		workspace: { ...imageSnapshot.workspace, cwd: "/other" },
		runtime: { ...runtime, terminalRevision: 6 },
	});
	run();
	expect(starts()).toHaveLength(0);
	expect(gui.select(".user-terminal").textContent).toContain("/other");
	run();
	expect(starts()).toHaveLength(1);
	expect(starts()[0]).toMatchObject({
		command: "echo confirm-once",
		permissions: "manual",
		cwd: "/other",
		terminalRevision: 6,
		target: scope,
	});
});

test("terminal input pauses in plan mode and explicit reconfirmation never transmits the unsent line", async () => {
	const interactive = { ...job, interactive: true, inputState: "ready" as const };
	const runtime = { ...imageSnapshot.runtime!, terminalRevision: 5, jobs: [interactive] };
	const gui = await workbench(new Map(), { ...imageSnapshot, pending: [], runtime });
	gui.control(true);
	gui.select("#open-job-logs").click();
	gui.select("[data-job-output]").click();
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: true, data: { text: "prompt", cursor: 6 } });
	await Bun.sleep(0);
	const line = gui.select<HTMLInputElement>("#terminal-input");
	line.value = "未发送";
	gui.dispatch(line, "input");
	expect(gui.select("#terminal-permission-warning").textContent).toContain("停止向旧进程输入");
	gui.emit("runtime", { ...runtime, plan: true, terminalRevision: 6 });
	expect(gui.select<HTMLInputElement>("#terminal-input").disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>("#terminal-send").disabled).toBe(true);
	expect(gui.select<HTMLButtonElement>("[data-job-stop]").disabled).toBe(false);
	gui.keydown(line, { key: "Enter" });
	gui.emit("runtime", { ...runtime, terminalRevision: 7, jobs: [{ ...interactive, inputState: "confirm" }] });
	expect(gui.select<HTMLButtonElement>("#terminal-send").disabled).toBe(true);
	gui.select("#terminal-resume-input").click();
	const resume = gui.commands.at(-1)!;
	expect(resume).toMatchObject({
		type: "terminal.resumeInput",
		target: scope,
		jobId: job.id,
		terminalRevision: 7,
		confirmed: true,
	});
	expect(resume).not.toHaveProperty("line");
	gui.reply({ commandId: resume.commandId, ok: true });
	await Bun.sleep(0);
	gui.emit("runtime", { ...runtime, terminalRevision: 7 });
	expect(gui.select<HTMLInputElement>("#terminal-input").value).toBe("未发送");
	expect(gui.select<HTMLButtonElement>("#terminal-send").disabled).toBe(false);
	gui.emit("runtime", { ...runtime, terminalRevision: 8, jobs: [{ ...interactive, inputState: "revoked" }] });
	expect(gui.select<HTMLButtonElement>("#terminal-send").disabled).toBe(true);
	expect(gui.document.querySelector("#terminal-resume-input")).toBeNull();
	expect(gui.commands.some(c => c.type === "terminal.run" || c.type === "terminal.input")).toBe(false);
});

test("terminal log refreshes output without dropping a typed line or unexpectedly starting commands", async () => {
	const gui = await workbench(new Map(), {
		...imageSnapshot,
		pending: [],
		runtime: {
			...imageSnapshot.runtime!,
			terminalRevision: 1,
			jobs: [{ ...job, interactive: true, inputState: "ready" }],
		},
	});
	gui.control(true);
	gui.select("#open-job-logs").click();
	gui.select("[data-job-output]").click();
	gui.reply({ commandId: gui.commands.at(-1)!.commandId, ok: true, data: { text: "prompt", cursor: 6 } });
	await Bun.sleep(0);
	const line = gui.select<HTMLInputElement>("#terminal-input");
	line.value = "hello";
	gui.dispatch(line, "input");
	gui.runTimer(900);
	const next = gui.commands.at(-1)!;
	expect(next).toMatchObject({ type: "jobs.output", jobId: job.id, cursor: 6 });
	gui.reply({ commandId: next.commandId, ok: true, data: { text: ">", cursor: 7 } });
	await Bun.sleep(0);
	expect(gui.select("#terminal-output").textContent).toBe("prompt>");
	expect(gui.select<HTMLInputElement>("#terminal-input").value).toBe("hello");
	gui.select("#terminal-send").click();
	expect(gui.commands.at(-1)).toMatchObject({
		type: "terminal.input",
		jobId: job.id,
		line: "hello",
		terminalRevision: 1,
		target: scope,
	});
	expect(gui.commands.some(c => c.type === "terminal.run")).toBe(false);
});

test("task edit draft remains copyable through takeover and cannot overwrite a changed server title", async () => {
	const gui = await workbench(new Map(), { ...snapshot, pending: [], project: projectFixture });
	gui.control(true);
	const initial = gui.commands.findLast(item => item.type === "project.read");
	if (initial) gui.reply({ commandId: initial.commandId, ok: true, data: { project: projectFixture } });
	gui.select("#project-capsule").click();
	gui.select('.project-panel [data-task-view="task-1"]').click();
	gui.select('[data-action="edit"]').click();
	const title = gui.select<HTMLInputElement>("#task-form-title");
	title.value = "本页修订";
	gui.dispatch(title, "input");
	gui.control(false);
	expect(gui.select<HTMLInputElement>("#task-form-title").hasAttribute("readonly")).toBe(true);
	expect(gui.select<HTMLInputElement>("#task-form-title").value).toBe("本页修订");
	gui.control(true);
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.some(item => item.type === "project.apply")).toBe(false);
	const read = gui.commands.findLast(item => item.type === "project.read")!;
	expect(read.commandId).not.toBe(initial?.commandId);
	const latest = { ...projectFixture, revision: 9, tasks: [{ ...projectTask, revision: 4, title: "远端修订" }] };
	gui.reply({ commandId: read.commandId, ok: true, data: { project: latest } });
	await Bun.sleep(0);
	const comparison = gui.select("[data-task-form-conflict]");
	expect(comparison.textContent).toContain("远端修订");
	expect(comparison.textContent).toContain("本页修订");
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.some(item => item.type === "project.apply")).toBe(false);
	gui.select("[data-task-version=local]").click();
	expect(gui.select<HTMLInputElement>("#task-form-title").value).toBe("本页修订");
	expect(gui.commands.some(item => item.type === "project.apply")).toBe(false);
	gui.dispatch(gui.select("#task-form"), "submit");
	expect(gui.commands.filter(item => item.type === "project.apply")).toHaveLength(1);
	expect(gui.commands.at(-1)).toMatchObject({
		type: "project.apply",
		expectedRevision: 9,
		command: { type: "update", taskId: "task-1", title: "本页修订" },
	});
});

test("task board opens the chosen task read-only without linking or dispatching and returns to its row", async () => {
	const gui = await workbench(new Map(), { ...snapshot, pending: [], project: projectFixture }, { trackFocus: true });
	gui.control(false);
	gui.select("#project-capsule").click();
	const row = gui.select<HTMLButtonElement>('.project-panel [data-task-view="task-2"]');
	const before = gui.commands.length;
	row.click();
	const detail = gui.select(".project-panel[data-task-page=detail] [data-task-detail]");
	expect(detail.textContent).toContain("等外部服务");
	expect(detail.textContent).toContain("服务维护");
	expect(gui.document.querySelector("[data-task-detail] [data-action=link]")).toBeNull();
	gui.select("#all-tasks").click();
	expect(gui.select(".project-panel").getAttribute("data-task-page")).toBe("list");
	expect(gui.focused.at(-1)).toBe(row.id);
	expect(gui.commands.slice(before).filter(command => command.type !== "ui.save")).toEqual([]);
});

test("a saved project panel view opens the tasks detail and invalid links fall back to the list", async () => {
	const saved = {
		v: 1 as const,
		revision: 1,
		view: { panel: "project" as const, taskId: "task-1" },
		drafts: [],
		updatedAt: 1,
	};
	const gui = await workbench(new Map(), {
		...snapshot,
		cursor: 2,
		pending: [],
		project: projectFixture,
		ui: saved,
	});
	const panel = gui.select<HTMLElement>(".project-panel");
	expect(panel.dataset.mainView).toBe("tasks");
	expect(panel.dataset.taskPage).toBe("detail");
	expect(panel.dataset.panelView).toBe("project");
	expect(panel.textContent).toContain("联调验收");
	expect(gui.select<HTMLElement>(".workbench").dataset.mainView).toBe("tasks");

	const invalid = await workbench(new Map(), {
		...snapshot,
		cursor: 2,
		pending: [],
		project: projectFixture,
		ui: { ...saved, view: { panel: "project" as const, taskId: "missing" } },
	});
	const fallback = invalid.select<HTMLElement>(".project-panel");
	expect(fallback.dataset.mainView).toBe("tasks");
	expect(fallback.dataset.taskPage).toBe("list");
	expect(fallback.querySelector("[data-task-route-notice]")?.textContent).toContain("missing");
	expect(fallback.textContent).toContain("当前项目任务列表");
	expect(fallback.textContent).toContain("联调验收");
});

test("re-enabling tasks starts a new read and discards the reply from before the switch", async () => {
	const gui = await workbench();
	gui.control(true);
	const first = gui.commands.findLast(command => command.type === "project.read")!;
	for (const [cursor, projectTasks] of [[2, false], [3, true]] as const) {
		gui.emit("snapshot", { ...snapshot, cursor, workspace: { ...snapshot.workspace, projectTasks } });
	}
	const current = gui.commands.findLast(command => command.type === "project.read")!;
	expect(current.commandId).not.toBe(first.commandId);
	gui.reply({ commandId: current.commandId, ok: true, data: { project: projectFixture } });
	gui.reply({ commandId: first.commandId, ok: true, data: { project: { ...projectFixture, revision: 9, tasks: [] } } });
	gui.select("#project-capsule").click();
	expect(gui.select(".project-panel").textContent).toContain(projectTask.title);
});

test("turning the project-task switch off hides entries and stops daily reads while keeping drafts and approvals", async () => {
	const gui = await workbench();
	gui.control(true);
	gui.emit("snapshot", {
		...snapshot,
		cursor: 2,
		project: projectFixture,
		workspace: { ...snapshot.workspace, projectTasks: true },
	});
	const draft = gui.select<HTMLTextAreaElement>("#draft");
	draft.value = "保留的草稿";
	gui.dispatch(draft, "input");
	expect(gui.document.querySelector("#project-capsule")).toBeTruthy();
	expect(gui.document.querySelector("[data-panel=project]")).toBeNull();

	gui.select("[data-panel=runtime]").click();
	const read = gui.commands.findLast(command => command.type === "settings.read")!;
	const settings = { approval: "manual", searchLimit: 5, answerUi: "auto", projectTasks: true, revision: "1" };
	gui.reply({ commandId: read.commandId, ok: true, data: { settings } });
	await Bun.sleep(0);
	const toggle = gui.select<HTMLInputElement & { checked: boolean }>("#settings-project-tasks");
	expect(toggle.hasAttribute("checked")).toBe(true);
	toggle.checked = false;
	gui.dispatch(toggle, "change");
	gui.dispatch(gui.select("#workbench-settings-form"), "submit");
	const save = gui.commands.findLast(command => command.type === "settings.save")!;
	expect(save).toMatchObject({ values: { projectTasks: false } });
	const readsBefore = gui.commands.filter(command => command.type === "project.read").length;
	gui.reply({
		commandId: save.commandId,
		ok: true,
		data: { settings: { ...settings, projectTasks: false, revision: "2" } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector("#open-panel-project")).toBeNull();
	expect(gui.document.querySelector("#project-capsule")).toBeNull();
	expect(gui.document.querySelectorAll("[data-panel=project]")).toHaveLength(0);

	gui.emit("snapshot", {
		...snapshot,
		cursor: 3,
		ui: undefined,
		workspace: { ...snapshot.workspace, projectTasks: false },
		runtime: { ...snapshot.runtime!, jobs: [] },
	});
	await Bun.sleep(0);
	expect(gui.commands.filter(command => command.type === "project.read").length).toBe(readsBefore);
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("保留的草稿");
	expect(gui.document.querySelector(".interaction")).toBeTruthy();
	expect(gui.document.querySelectorAll("[data-panel=project]")).toHaveLength(0);

	const toggleAgain = gui.select<HTMLInputElement & { checked: boolean }>("#settings-project-tasks");
	expect(toggleAgain.hasAttribute("checked")).toBe(false);
	toggleAgain.checked = true;
	gui.dispatch(toggleAgain, "change");
	gui.dispatch(gui.select("#workbench-settings-form"), "submit");
	const saveAgain = gui.commands.findLast(command => command.type === "settings.save")!;
	expect(saveAgain).toMatchObject({ values: { projectTasks: true } });
	gui.reply({
		commandId: saveAgain.commandId,
		ok: true,
		data: { settings: { ...settings, projectTasks: true, revision: "3" } },
	});
	await Bun.sleep(0);
	const reread = gui.commands.findLast(command => command.type === "project.read")!;
	expect(reread).toBeTruthy();
	gui.reply({ commandId: reread.commandId, ok: true, data: { project: projectFixture } });
	expect(gui.document.querySelector("#project-capsule")).toBeTruthy();
	expect(gui.document.querySelector("[data-panel=project]")).toBeNull();
	expect(gui.select<HTMLTextAreaElement>("#draft").value).toBe("保留的草稿");
});

test("a task source preview returns to the same task with its scroll position and opener focus", async () => {
	const task = {
		...projectTask,
		fragments: [{ session: linkedSession, sourceId: "src-1", role: "assistant" as const, snippet: "来源摘要", at: 1 }],
	};
	const project = { ...projectFixture, tasks: [task] };
	const gui = await workbench(
		new Map(),
		{
			...snapshot,
			cursor: 2,
			pending: [],
			project,
			ui: {
				v: 1,
				revision: 1,
				view: { panel: "project" as const, taskId: "task-1" },
				drafts: [],
				updatedAt: 1,
			},
		},
		{ trackFocus: true },
	);
	gui.control(true);
	const panel = gui.select<HTMLElement & { scrollTop: number }>(".project-panel");
	panel.scrollTop = 240;
	const fragmentButton = gui.select<HTMLButtonElement>("[data-open-fragment]");
	const fragmentId = fragmentButton.id;
	fragmentButton.click();
	const read = gui.commands.findLast(command => command.type === "sessions.read")!;
	gui.reply({
		commandId: read.commandId,
		ok: true,
		data: { page: { session: linkedSession, entries: [] } },
	});
	await Bun.sleep(0);
	expect(gui.document.querySelector(".preview-overlay")).toBeTruthy();
	gui.select("#close-preview").click();
	const restored = gui.select<HTMLElement & { scrollTop: number }>(".project-panel");
	expect(restored.dataset.taskId).toBe("task-1");
	expect(restored.dataset.taskPage).toBe("detail");
	expect(restored.scrollTop).toBe(240);
	expect(gui.focused.at(-1)).toBe(fragmentId);

	gui.select("#all-tasks").click();
	expect(gui.select<HTMLElement>(".project-panel").dataset.taskPage).toBe("list");
});
