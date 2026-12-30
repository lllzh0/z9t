import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { type Config, defaultConfig, loadConfig, saveConfig } from "../src/config/config";
import { manageConnections } from "../src/models/connections";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { connectionImpact } from "@z9t/workflow-ui-protocol";
import { atomicJson } from "../src/storage";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { connectionMenu, startupConnections } from "../src/tui/connections";
import { TUI } from "@oh-my-pi/pi-tui";
import { ensureTheme } from "@oh-my-pi/pi-tui/theme";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { ModelLoginRequiredError } from "../src/models/login-required";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

const model = {
	key: "lab",
	provider: "gateway",
	id: "first",
	api: "openai-completions",
	baseUrl: "https://example.org/v1",
	contextWindow: 8192,
	maxTokens: 1024,
	images: false,
	reasoning: false,
};

test("a custom service stays inactive until configured; user-triggered discovery binds its key and preserves the old login", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "custom-connections-"));
	const calls: string[] = [];
	const key = Bun.randomUUIDv7();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			calls.push(new URL(request.url).pathname);
			if (request.headers.get("authorization") !== "Bearer " + key) return new Response(null, { status: 401 });
			return Response.json({ data: [{ id: "second" }, { id: key }, { id: "bad\u001b[34m" }] });
		},
	});
	let env: string | undefined;
	try {
		const initial = await manageConnections(home, { action: "read" });
		const value = { ...model, baseUrl: server.url.href + "v1" };
		const save = { action: "save", confirmed: true, revision: initial.revision, value } as const;
		await expect(manageConnections(home, { ...save, value: { ...value, apiKeyEnv: "PATH" } })).rejects.toThrow();
		await expect(manageConnections(home, { ...save, value: { ...value, apiKey: "private" } })).rejects.toThrow();
		const stored = await manageConnections(home, save);
		expect((await loadConfig(home)).model).toBeUndefined();
		expect(stored.mode).toBe("native");
		expect(connectionImpact(initial, save)).toContain("备用连接");
		expect(connectionImpact(stored, { ...save, edit: "lab" })).toContain("备用连接");
		env = stored.items[0]!.apiKeyEnv;
		expect(env).toMatch(/^Z9T_MODEL_[0-9A-F]+_KEY$/);
		const probe = { action: "probe", revision: stored.revision, confirmed: true, key: "lab" };
		const missing = stored.items[0]!.actions;
		expect(missing.edit).toBe(true);
		expect(missing.use).toBe(false);
		expect(missing.probe.available).toBe(false);
		if (missing.probe.available) throw new Error("Discovery without credentials was advertised");
		await expect(manageConnections(home, probe)).rejects.toThrow(missing.probe.reason);
		await expect(manageConnections(home, { ...probe, action: "use" })).rejects.toThrow();
		await expect(manageConnections(home, save)).rejects.toThrow();
		process.env[env] = key;
		await expect(manageConnections(home, { ...probe, confirmed: false })).rejects.toThrow();
		await expect(manageConnections(home, { ...probe, baseUrl: "https://example.org" })).rejects.toThrow();
		expect(calls).toHaveLength(0);
		const queried = await manageConnections(home, probe);
		expect(queried.items[0]!.actions.probe).toMatchObject({
			available: true,
			endpoint: server.url.href + "v1/models",
		});
		expect(queried.items[0]!.actions.use).toBe(true);
		expect(queried.models).toEqual(["second"]);
		expect(calls).toEqual(["/v1/models"]);
		expect(JSON.stringify(queried)).not.toContain(key);
		const edited = await manageConnections(home, {
			...save,
			revision: stored.revision,
			edit: "lab",
			value: { ...value, id: "second" },
		});
		const active = await manageConnections(home, { ...probe, action: "use", revision: edited.revision });
		expect((await loadConfig(home)).model?.id).toBe("second");
		await atomicJson(path.join(home, "state", "session-id", "manifest.json"), {
			sessionId: "session-id",
			runtime: { model: { model: "lab" } },
		});
		const impact = await manageConnections(home, { action: "read" });
		expect(impact.sessions).toContainEqual({ id: "session-id", key: "lab" });
		expect(connectionImpact(impact, { ...save, edit: "lab" })).toContain("session-id");
		const back = await manageConnections(home, { action: "native", revision: impact.revision, confirmed: true });
		expect(back.items[0]?.id).toBe("second");
		expect((await loadConfig(home)).model).toBeUndefined();
		expect(await Bun.file(path.join(home, "config.json")).text()).not.toContain(key);
		expect(active.mode).toBe("custom");
		expect(active.items[0]!.actions.use).toBe(false);
		expect(calls).toHaveLength(1);
	} finally {
		if (env) delete process.env[env];
		await server.stop(true);
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("editing only the output limit preserves catalog protocol, vision and reasoning without pinning defaults", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "catalog-edit-"));
	try {
		const provider = "anthropic";
		const id = "claude-fable-5";
		const native = getBundledModel(provider, id)!;
		const original = {
			provider,
			id,
			baseUrl: "https://example.org/custom",
			apiKeyEnv: "PRODUCT_TEST_INHERITED",
			maxTokens: 4096,
		};
		await saveConfig(home, { ...defaultConfig(), model: original });
		const view = await manageConnections(home, { action: "read" });
		const current = view.items[0]!;
		expect(current).toMatchObject({
			api: native.api,
			images: native.input.includes("image"),
			reasoning: native.reasoning,
		});
		expect(current.contextWindow).toBe(native.contextWindow!);
		expect(current.inherited).toEqual(["api", "contextWindow", "images", "reasoning"]);
		const { key, api, images, reasoning, baseUrl, contextWindow } = current;
		const edited = await manageConnections(home, {
			action: "save",
			confirmed: true,
			revision: view.revision,
			edit: key,
			value: { key, api, images, reasoning, provider, id, baseUrl, contextWindow, maxTokens: 2048 },
		});
		expect((await loadConfig(home)).model).toEqual({ ...original, maxTokens: 2048 });
		expect(edited.items[0]).toMatchObject({ api: native.api, images: true, reasoning: true, maxTokens: 2048 });
		await manageConnections(home, {
			action: "save",
			confirmed: true,
			revision: edited.revision,
			edit: key,
			value: { key, api, images: false, reasoning: false, provider, id, baseUrl, contextWindow, maxTokens: 2048 },
		});
		expect((await loadConfig(home)).model).toEqual({
			...original,
			maxTokens: 2048,
			input: ["text"],
			reasoning: false,
		});
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("terminal editing starts with the running model capabilities and previews only deliberate changes", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-inherited-"));
	try {
		await saveConfig(home, {
			...defaultConfig(),
			model: {
				provider: "anthropic",
				id: "claude-fable-5",
				baseUrl: "https://example.org/v1",
				apiKeyEnv: "TEST_INACTIVE_CATALOG",
				contextWindow: 64000,
				maxTokens: 4096,
			},
		});
		let preview = "";
		await connectionMenu(home, {
			hasUI: true,
			signal: new AbortController().signal,
			ui: {
				async select(title: string, choices: string[]) {
					if (preview) return "返回";
					if (title.includes("模型服务")) return choices[1];
					if (choices.includes("编辑连接")) return "编辑连接";
					if (choices.includes("确认")) return "取消";
					return choices[0];
				},
				async input(title: string) {
					return title.includes("最大输出") ? "2048" : "";
				},
				async editor(_title: string, text: string) {
					preview = text;
					return "";
				},
			},
		} as unknown as ExtensionContext);
		expect(preview).toContain("anthropic-messages");
		expect(preview).toContain("继承自模型目录");
		expect(preview).toContain("4096 → 2048");
		expect((await loadConfig(home)).model?.maxTokens).toBe(4096);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("invalid edits cannot change or reuse existing credentials at another destination", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "custom-edit-"));
	try {
		const prev: Config = {
			...defaultConfig(),
			model: {
				provider: "custom",
				id: "saved",
				key: "lab",
				apiKeyEnv: "LEGACY_KEY",
				baseUrl: "https://saved.example/v1",
				api: "openai-completions",
				contextWindow: 4000,
				maxTokens: 1000,
				input: ["text"],
			},
		};
		await saveConfig(home, prev);
		const before = await manageConnections(home, { action: "read" });
		const edit = { action: "save", revision: before.revision, edit: "lab", confirmed: true };
		await expect(manageConnections(home, { ...edit, value: model })).rejects.toThrow();
		await expect(manageConnections(home, { ...edit, value: { ...model, maxTokens: 100000 } })).rejects.toThrow();
		expect(await loadConfig(home)).toEqual(prev);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test(
	"missing custom credentials reopen onboarding instead of closing the workbench",
	async () => {
		const f = await fixture();
		try {
			f.config.model!.apiKeyEnv = "Z9T_MISSING_FIXTURE_" + Bun.randomUUIDv7().replaceAll("-", "").toUpperCase();
			await saveConfig(f.home, f.config);
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			try {
				await expect(client.waitReady()).rejects.toBeInstanceOf(ModelLoginRequiredError);
				expect(f.requests).toHaveLength(0);
				expect((await loadConfig(f.home)).model).toEqual(f.config.model);
			} finally {
				await client.close();
			}
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test("a 40-column startup terminal can inspect the full discovery target and cancel before any request", async () => {
	await ensureTheme();
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "connection-review-"));
	const calls: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			calls.push(request.url);
			return Response.json({ data: [{ id: "returned" }] });
		},
	});
	const key = Bun.randomUUIDv7();
	const apiKeyEnv = "Z9T_NARROW_" + Bun.randomUUIDv7().replaceAll("-", "").toUpperCase();
	process.env[apiKeyEnv] = key;
	const baseUrl = server.url.href + "long-path-to-service-for-model-discovery/v1/";
	const tui = new TUI(new VirtualTerminal(40, 12));
	try {
		await saveConfig(home, {
			...defaultConfig(),
			model: {
				key: "lab".repeat(20),
				provider: "gateway",
				id: "first",
				baseUrl,
				apiKeyEnv,
				api: "openai-completions",
				input: ["text"],
				contextWindow: 8192,
				maxTokens: 1024,
			},
		});
		const done = startupConnections(home, tui);
		const screen = () =>
			tui
				.render(40)
				.join("\n")
				.replaceAll(/\x1b\[[\d;]*m/g, "");
		async function waitFor(text: string) {
			const deadline = Date.now() + 2000;
			while (!screen().includes(text) && Date.now() < deadline) await Bun.sleep(5);
			expect(screen()).toContain(text);
		}
		async function send(...keys: string[]) {
			for (const data of keys) {
				tui.children[0]!.handleInput!(data);
				await Bun.sleep(0);
			}
		}
		await waitFor("模型服务");
		await send("\x1b[B", "\r");
		await waitFor("获取模型列表");
		await send("\x1b[B", "\r");
		await waitFor("核对模型列表");
		let pages = screen();
		for (let page = 0; page < 4; page++) {
			await send(" ");
			pages += screen();
		}
		const compact = pages.replaceAll(/\s/g, "");
		expect(compact).toContain(baseUrl + "models");
		expect(compact).toContain(apiKeyEnv);
		expect(compact).not.toContain(key);
		expect(calls).toEqual([]);
		await send("\x1b");
		await waitFor("取消");
		await send("\r");
		await waitFor("模型服务");
		expect(calls).toEqual([]);
		await send("\x1b[B", "\r", "\x1b[B", "\r");
		await waitFor("核对模型列表");
		await send("\x1b", "\x1b[B", "\r");
		await waitFor("returned");
		expect(screen()).toContain("推理未验证");
		await send("\x1b", "\x1b");
		await done;
		expect(calls).toEqual([baseUrl + "models"]);
	} finally {
		tui.stop();
		delete process.env[apiKeyEnv];
		await server.stop(true);
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("manual-only and missing-credential connections show the server rejection in the terminal without sending requests", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "connection-actions-"));
	const apiKeyEnv = "Z9T_LOCAL_" + Bun.randomUUIDv7().replaceAll("-", "").toUpperCase();
	process.env[apiKeyEnv] = "local-only";
	try {
		const base = {
			provider: "gateway",
			id: "first",
			baseUrl: "http://127.0.0.1:1/v1",
			contextWindow: 8192,
			maxTokens: 1024,
		};
		await saveConfig(home, {
			...defaultConfig(),
			savedConnections: [
				{ ...base, key: "manual", api: "anthropic-messages", apiKeyEnv },
				{ ...base, key: "missing", api: "openai-responses", apiKeyEnv: apiKeyEnv + "_MISSING" },
			],
		});
		const view = await manageConnections(home, { action: "read" });
		const selections: { title: string; choices: string[] }[] = [];
		await connectionMenu(home, {
			hasUI: true,
			signal: new AbortController().signal,
			ui: {
				async select(title: string, choices: string[]) {
					selections.push({ title, choices });
					if (selections.length === 1) return choices[1];
					if (selections.length === 3) return choices[2];
					return "返回";
				},
			},
		} as unknown as ExtensionContext);
		for (const [index, item] of view.items.entries()) {
			const menu = selections[index * 2 + 1]!;
			const probe = item.actions.probe;
			if (probe.available) throw new Error("Unavailable service advertised discovery");
			expect(menu.title).toContain(probe.reason);
			expect(menu.choices).not.toContain("获取模型列表");
			expect(menu.choices).toContain("编辑连接");
			expect(menu.choices.includes("设为启动默认")).toBe(item.key === "manual");
			await expect(
				manageConnections(home, {
					action: "probe",
					key: item.key,
					revision: view.revision,
					confirmed: true,
				}),
			).rejects.toThrow(probe.reason);
		}
	} finally {
		delete process.env[apiKeyEnv];
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("legacy connections cannot offer edits rejected by the service or select an unsupported credential file", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "legacy-actions-"));
	const apiKeyEnv = "Z9T_TEST_" + Bun.randomUUIDv7().replaceAll("-", "").toUpperCase();
	process.env[apiKeyEnv] = "fixture";
	try {
		const { key, provider, id, api, baseUrl } = model;
		const base = { provider, id, api, baseUrl, apiKeyEnv };
		await saveConfig(home, {
			...defaultConfig(),
			savedConnections: [
				{ ...base, key: "legacy-http", baseUrl: "http://example.org/v1" },
				{ ...base, key, authPath: path.join(home, "legacy.json") },
			],
		});
		const view = await manageConnections(home, { action: "read" });
		const request = { revision: view.revision, confirmed: true };
		for (const item of view.items) {
			const value = { ...model, key: item.key, baseUrl: item.baseUrl, id: "second" };
			await expect(manageConnections(home, { ...request, action: "save", edit: item.key, value })).rejects.toThrow(
				item.key === key ? /凭据文件/ : /HTTPS/,
			);
			expect(item.actions.edit).toBe(false);
			expect(item.actions.probe.available).toBe(false);
		}
		expect(view.items.find(item => item.key === key)!.actions.use).toBe(false);
		await expect(manageConnections(home, { ...request, action: "use", key })).rejects.toThrow(/凭据文件/);
		expect((await loadConfig(home)).model).toBeUndefined();
	} finally {
		delete process.env[apiKeyEnv];
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("a catalog endpoint in the terminal offers no impossible edit or discovery operation", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "custom-legacy-"));
	try {
		await saveConfig(home, {
			...defaultConfig(),
			model: { provider: "catalog", id: "model", apiKeyEnv: "Z9T_LEGACY_MISSING" },
		});
		const menus: { title: string; choices: string[] }[] = [];
		await connectionMenu(home, {
			hasUI: true,
			signal: new AbortController().signal,
			ui: {
				async select(title: string, choices: string[]) {
					menus.push({ title, choices });
					return menus.length === 1 ? choices[1] : "返回";
				},
			},
		} as unknown as ExtensionContext);
		expect(menus[1]!.choices).not.toContain("编辑连接");
		expect(menus[1]!.choices).not.toContain("获取模型列表");
		expect(menus[1]!.choices).toContain("添加自定义连接");
		expect(menus[1]!.title).toContain("目录默认地址");
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});
