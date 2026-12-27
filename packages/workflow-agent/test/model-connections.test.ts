import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { type Config, defaultConfig, loadConfig, saveConfig } from "../src/config/config";
import { manageConnections } from "../src/models/connections";
import { atomicJson } from "../src/storage";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { connectionMenu } from "../src/tui/connections";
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
		const save = { action: "save", confirmed: true, revision: initial.revision, value };
		await expect(manageConnections(home, { ...save, value: { ...value, apiKeyEnv: "PATH" } })).rejects.toThrow();
		await expect(manageConnections(home, { ...save, value: { ...value, apiKey: "private" } })).rejects.toThrow();
		const stored = await manageConnections(home, save);
		expect((await loadConfig(home)).model).toBeUndefined();
		expect(stored.mode).toBe("native");
		env = stored.items[0]!.apiKeyEnv;
		expect(env).toMatch(/^Z9T_MODEL_[0-9A-F]+_KEY$/);
		const probe = { action: "probe", revision: stored.revision, confirmed: true, key: "lab" };
		await expect(manageConnections(home, { ...probe, action: "use" })).rejects.toThrow();
		await expect(manageConnections(home, save)).rejects.toThrow();
		process.env[env] = key;
		await expect(manageConnections(home, { ...probe, confirmed: false })).rejects.toThrow();
		await expect(manageConnections(home, { ...probe, baseUrl: "https://example.org" })).rejects.toThrow();
		expect(calls).toHaveLength(0);
		const queried = await manageConnections(home, probe);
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
		const back = await manageConnections(home, { action: "native", revision: impact.revision, confirmed: true });
		expect(back.items[0]?.id).toBe("second");
		expect((await loadConfig(home)).model).toBeUndefined();
		expect(await Bun.file(path.join(home, "config.json")).text()).not.toContain(key);
		expect(active.mode).toBe("custom");
		expect(calls).toHaveLength(1);
	} finally {
		if (env) delete process.env[env];
		await server.stop(true);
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
