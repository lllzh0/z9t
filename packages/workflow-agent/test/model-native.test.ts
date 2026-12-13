import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApiKeyOnce, streamSimple, type AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { discoverAuthStorage, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { defaultConfig } from "../src/config/config";
import { ProductModels } from "../src/models/controller";
import { ModelLoginRequiredError } from "../src/models/login-required";
import { loginModel } from "../src/models/login";
import { productAgentDir, productAuthDbPath } from "../src/config/paths";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import type { RunState } from "../src/runtime/state";

// Ambient provider keys belong to other tools on the machine; the product must
// not surface those subscriptions just because they happen to be exported.
const AMBIENT_KEYS = ["OPENAI_API_KEY", "MINIMAX_API_KEY", "DEEPSEEK_API_KEY"] as const;
const savedEnv = new Map(AMBIENT_KEYS.map(key => [key, process.env[key]]));
const tempDirs: string[] = [];

afterEach(async () => {
	for (const key of AMBIENT_KEYS) {
		const saved = savedEnv.get(key);
		if (saved === undefined) delete process.env[key];
		else process.env[key] = saved;
	}
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
});

interface NativeOwnerOptions {
	agentDir?: string;
	ambient?: Partial<Record<(typeof AMBIENT_KEYS)[number], string>>;
	/** Simulates `z9t login`: an API key stored in this product's own agent.db. */
	stored?: { provider: string; key: string };
	configModel?: { provider: string; id: string };
	/** Load runtime-discovered provider models from the shared cache before binding. */
	refreshDiscovery?: boolean;
	/** Enables real HTTP discovery in tests (the registry otherwise rejects network). */
	fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

async function nativeOwner(options: NativeOwnerOptions = {}) {
	const agentDir = options.agentDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), "z9t-native-models-")));
	if (!options.agentDir) tempDirs.push(agentDir);
	for (const key of AMBIENT_KEYS) {
		const value = options.ambient?.[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	if (options.stored) {
		const store = await SqliteAuthCredentialStore.open(path.join(agentDir, "agent.db"));
		await store.upsertAuthCredential(options.stored.provider, {
			type: "api_key",
			key: options.stored.key,
			source: "login",
		});
		store.close();
	}
	const settings = await Settings.init({
		cwd: agentDir,
		agentDir,
		inMemory: true,
		discoverProjectSettings: false,
	});
	const authStorage = await discoverAuthStorage(agentDir, {
		settings,
		authStorageOptions: { allowEnvFallback: false },
	});
	const registry = new ModelRegistry(authStorage, path.join(agentDir, "models.yml"), {
		settings,
		cacheDbPath: path.join(agentDir, "models.db"),
		...(options.fetch ? { fetch: options.fetch } : {}),
	});
	if (options.refreshDiscovery) await registry.refreshProvider("ollama", "online");
	const state = {
		config: options.configModel
			? { ...defaultConfig(), model: { ...options.configModel, apiKeyEnv: "Z9T_UNUSED_TEST_KEY" } }
			: defaultConfig(),
		policy: { setReviewer() {} },
		jobs: { hasActiveJobs: false },
	} as unknown as RunState;
	try {
		const models = new ProductModels(state, settings, { native: { authStorage, registry, ownsAuth: false } });
		return { models, authStorage, agentDir };
	} catch (error) {
		authStorage.close();
		throw error;
	}
}

test("native model mode lists only models whose credentials this product stored", async () => {
	const { models, authStorage } = await nativeOwner({
		ambient: { OPENAI_API_KEY: "ambient-openai-key-from-another-tool" },
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		expect(models.mode).toBe("native");
		const choices = models.list();
		expect(choices.length).toBeGreaterThan(0);
		expect(choices.every(choice => choice.provider === "deepseek")).toBe(true);
		expect(choices.some(choice => choice.key.startsWith("openai/"))).toBe(false);
		expect(models.activeModel().provider).toBe("deepseek");
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("an ambient provider key alone cannot create a native model choice", async () => {
	await expect(nativeOwner({ ambient: { OPENAI_API_KEY: "ambient-openai-key-from-another-tool" } })).rejects.toThrow(
		ModelLoginRequiredError,
	);
});

test("first login runs an OMP provider and saves its grant in the product database", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-first-login-test-"));
	tempDirs.push(home);
	const id = "fixture-first-model-login";
	registerOAuthProvider({
		id,
		name: "Fixture Subscription",
		storeCredentialsAs: "openai",
		async login(callbacks) {
			callbacks.onAuth({ url: "https://example.test/authorize" });
			expect(await callbacks.onPrompt({ message: "Fixture authorization code" })).toBe("fixture-code");
			return { access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 60_000 };
		},
	});
	try {
		let stored = false;
		await loginModel(home, id, {
			onAuth: info => expect(info.url).toBe("https://example.test/authorize"),
			async onPrompt(prompt) {
				expect(prompt.secret).toBe(true);
				return "fixture-code";
			},
			onStored: () => {
				stored = true;
			},
		});
		expect(stored).toBe(true);
		expect(SqliteAuthCredentialStore.hasActiveCredentials(productAuthDbPath(home))).toBe(true);
		const { models, authStorage } = await nativeOwner({ agentDir: productAgentDir(home) });
		try {
			expect(models.list().some(choice => choice.provider === "openai")).toBe(true);
		} finally {
			await models.dispose();
			authStorage.close();
		}
	} finally {
		unregisterOAuthProvider(id);
	}
});

test("logging out stops an active model from using a key exported for another tool", async () => {
	const { models, authStorage } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		process.env.DEEPSEEK_API_KEY = "ambient-deepseek-key";
		const resolver = await models.getApiKey(models.activeModel());
		expect(await resolveApiKeyOnce(resolver)).toBe("stored-deepseek-key");
		const [credential] = authStorage.credentials.list("deepseek");
		await authStorage.credentials.removeById("deepseek", credential.id);
		await expect(resolveApiKeyOnce(resolver)).rejects.toThrow("模型/账号");
		expect(await authStorage.keys.peek("deepseek")).toBeUndefined();
		expect(models.list()).toEqual([]);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

async function storeKey(agentDir: string, provider: string, key: string): Promise<void> {
	const store = await SqliteAuthCredentialStore.open(path.join(agentDir, "agent.db"));
	try {
		await store.upsertAuthCredential(provider, { type: "api_key", key, source: "login" });
	} finally {
		store.close();
	}
}

test("model access reports the auth source and account without exposing the key", async () => {
	const secret = "stored-deepseek-secret";
	const { models, authStorage } = await nativeOwner({ stored: { provider: "deepseek", key: secret } });
	try {
		const access = models.access();
		expect(access.mode).toBe("native");
		expect(access.authSource).toBe("api_key");
		expect(access.authLabel).toContain("API key");
		expect(access.currentAvailable).toBe(true);
		expect(access.canSignOut).toBe(true);
		expect(JSON.stringify(access)).not.toContain(secret);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("a long-lived worker refreshes its model list after another process stores a second provider", async () => {
	const { models, authStorage, agentDir } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		expect(models.list().every(choice => choice.provider === "deepseek")).toBe(true);
		await storeKey(agentDir, "openrouter", "stored-openrouter-key");
		await models.refreshCredentials("openrouter");
		const providers = new Set(models.list().map(choice => choice.provider));
		expect(providers.has("deepseek")).toBe(true);
		expect(providers.has("openrouter")).toBe(true);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("logging out removes the provider credentials and a failed logout leaves the list untouched", async () => {
	const { models, authStorage } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		const before = models.list().map(choice => choice.key);
		await expect(models.logoutProvider("openrouter")).rejects.toThrow("没有找到");
		expect(models.list().map(choice => choice.key)).toEqual(before);
		const result = await models.logoutProvider("deepseek");
		expect(result.removed).toBe(1);
		expect(result.currentAvailable).toBe(false);
		expect(models.list()).toEqual([]);
		expect(authStorage.credentials.list("deepseek")).toEqual([]);
		const access = models.access();
		expect(access.currentAvailable).toBe(false);
		expect(access.canSignOut).toBe(false);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("logging out the active provider switches to a configured alternative instead of leaving a dead model", async () => {
	const { models, authStorage, agentDir } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		await storeKey(agentDir, "openrouter", "stored-openrouter-key");
		await models.refreshCredentials("openrouter");
		const session = {
			model: models.activeModel(),
			configuredThinkingLevel: () => undefined,
			subscribe: () => () => {},
			async setModelTemporary(model: unknown) {
				session.model = model as ReturnType<typeof models.activeModel>;
			},
			hasActiveEphemeralTurns: false,
			hasAdmittedSubmission: false,
			isStreaming: false,
			isCompacting: false,
			isRetrying: false,
			hasPostPromptWork: false,
			queuedMessageCount: 0,
			hasPendingAsyncWork: () => false,
			isSessionTransitioning: false,
			getGoalModeState: () => undefined,
		};
		models.attach(session as unknown as Parameters<typeof models.attach>[0], () => ({}) as never);
		expect(models.current().provider).toBe("deepseek");
		const result = await models.logoutProvider("deepseek");
		expect(result.removed).toBe(1);
		expect(result.switchedTo?.startsWith("openrouter/")).toBe(true);
		expect(result.currentAvailable).toBe(true);
		expect(models.current().provider).toBe("openrouter");
		expect(session.model.provider).toBe("openrouter");
		expect(models.list().some(choice => choice.provider === "deepseek")).toBe(false);
		expect(models.list().some(choice => choice.provider === "openrouter")).toBe(true);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("model access lists every stored account and logout removes all accounts for the provider", async () => {
	const { models, authStorage, agentDir } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
	});
	try {
		await storeKey(agentDir, "deepseek", "stored-deepseek-second-key");
		await models.refreshCredentials();
		const access = models.access();
		expect(access.credentialCount).toBe(2);
		expect(access.accounts).toEqual(["API key"]);
		const result = await models.logoutProvider("deepseek");
		expect(result.removed).toBe(2);
		expect(authStorage.credentials.list("deepseek")).toEqual([]);
		expect(models.access().credentialCount).toBe(0);
		expect(models.access().currentAvailable).toBe(false);
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("an empty optional credential for a no-auth local provider completes and becomes usable", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-ollama-empty-login-"));
	tempDirs.push(home);
	const previousBase = process.env.OLLAMA_BASE_URL;
	const requests: string[] = [];
	const ollama = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			requests.push(`${request.method} ${url.pathname}`);
			if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "llama3.2", object: "model" }] });
			if (url.pathname.endsWith("/api/tags")) return Response.json({ models: [{ name: "llama3.2" }] });
			if (url.pathname.endsWith("/api/show")) return Response.json({ model_info: { "general.context_length": 8192 } });
			if (url.pathname.endsWith("/responses")) {
				const events = [
					{
						type: "response.output_item.added",
						item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
					},
					{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
					{ type: "response.output_text.delta", delta: "ok" },
					{
						type: "response.output_item.done",
						item: {
							type: "message",
							id: "msg_1",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "ok" }],
						},
					},
					{
						type: "response.completed",
						response: {
							status: "completed",
							usage: {
								input_tokens: 3,
								output_tokens: 1,
								total_tokens: 4,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	Bun.env.OLLAMA_BASE_URL = `http://127.0.0.1:${ollama.port}`;
	try {
		let prompted = false;
		await loginModel(home, "ollama", {
			onAuth() {},
			async onPrompt(prompt) {
				prompted = true;
				expect(prompt.allowEmpty).toBe(true);
				return "";
			},
		});
		expect(prompted).toBe(true);
		expect(SqliteAuthCredentialStore.hasActiveCredentials(productAuthDbPath(home))).toBe(true);
		const { models, authStorage } = await nativeOwner({
			agentDir: productAgentDir(home),
			refreshDiscovery: true,
			fetch: (input, init) => fetch(input, init),
		});
		try {
			const choices = models.list();
			expect(choices.some(choice => choice.provider === "ollama")).toBe(true);
			expect(models.activeModel().provider).toBe("ollama");
			expect(requests.length).toBeGreaterThan(0);
			const events: AssistantMessageEvent[] = [];
			for await (const event of streamSimple(
				models.activeModel(),
				{ systemPrompt: [], messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{ apiKey: models.rootBinding().apiKey, fetch: (input, init) => fetch(input, init) },
			))
				events.push(event);
			expect(events.some(event => event.type === "text_delta" && event.delta === "ok")).toBe(true);
			expect(events.at(-1)?.type).toBe("done");
			expect(requests.some(request => request.includes("/responses"))).toBe(true);

			// The real AgentSession preflight must accept the keyless marker; the
			// direct stream call above would not catch a registry-level rejection.
			const { session } = await createAgentSession({
				cwd: home,
				agentDir: productAgentDir(home),
				authStorage,
				modelRegistry: models.registry,
				model: models.activeModel(),
				getApiKey: models.getApiKey,
				sessionManager: SessionManager.inMemory(),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				rules: [],
				preloadedCustomToolPaths: [],
				toolNames: [],
			});
			try {
				const deltas: string[] = [];
				session.subscribe(event => {
					if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
						deltas.push(event.assistantMessageEvent.delta);
				});
				await session.prompt("hello");
				expect(deltas.join("")).toContain("ok");
				expect(requests.filter(request => request.includes("/responses")).length).toBeGreaterThan(1);
			} finally {
				await session.dispose();
			}
		} finally {
			await models.dispose();
			authStorage.close();
		}
	} finally {
		ollama.stop(true);
		if (previousBase === undefined) delete process.env.OLLAMA_BASE_URL;
		else process.env.OLLAMA_BASE_URL = previousBase;
	}
});

test("a configured provider apiKey wins over an empty keyless marker and is sent", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-ollama-configured-"));
	tempDirs.push(home);
	const previousBase = process.env.OLLAMA_BASE_URL;
	const requests: { path: string; authorization: string | null }[] = [];
	const ollama = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(request) {
			const url = new URL(request.url);
			requests.push({ path: url.pathname, authorization: request.headers.get("authorization") });
			if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "llama3.2", object: "model" }] });
			if (url.pathname.endsWith("/api/tags")) return Response.json({ models: [{ name: "llama3.2" }] });
			if (url.pathname.endsWith("/api/show")) return Response.json({ model_info: { "general.context_length": 8192 } });
			if (url.pathname.endsWith("/responses")) {
				const events = [
					{ type: "response.output_text.delta", delta: "ok" },
					{
						type: "response.completed",
						response: {
							status: "completed",
							usage: {
								input_tokens: 1,
								output_tokens: 1,
								total_tokens: 2,
								input_tokens_details: { cached_tokens: 0 },
							},
						},
					},
				];
				return new Response(`${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	Bun.env.OLLAMA_BASE_URL = `http://127.0.0.1:${ollama.port}`;
	try {
		await loginModel(home, "ollama", { onAuth() {}, async onPrompt() { return ""; } });
		const agentDir = productAgentDir(home);
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			`providers:\n  ollama:\n    baseUrl: http://127.0.0.1:${ollama.port}/v1\n    apiKey: configured-ollama-key\n`,
		);
		const { models, authStorage } = await nativeOwner({
			agentDir,
			refreshDiscovery: true,
			fetch: (input, init) => fetch(input, init),
		});
		try {
			const access = models.access();
			expect(access.authSource).toBe("config");
			expect(access.authLabel).toContain("models.yml");
			const events: AssistantMessageEvent[] = [];
			for await (const event of streamSimple(
				models.activeModel(),
				{ systemPrompt: [], messages: [{ role: "user", content: "hello", timestamp: 0 }] },
				{ apiKey: models.rootBinding().apiKey, fetch: (input, init) => fetch(input, init) },
			))
				events.push(event);
			expect(events.at(-1)?.type).toBe("done");
			const responseRequest = requests.find(request => request.path.endsWith("/responses"));
			expect(responseRequest?.authorization).toBe("Bearer configured-ollama-key");
		} finally {
			await models.dispose();
			authStorage.close();
		}
	} finally {
		ollama.stop(true);
		if (previousBase === undefined) delete process.env.OLLAMA_BASE_URL;
		else process.env.OLLAMA_BASE_URL = previousBase;
	}
});

test("a blank credential still fails for a provider that does not allow an empty paste", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-empty-api-key-"));
	tempDirs.push(home);
	await expect(
		loginModel(home, "deepseek", {
			onAuth() {},
			async onPrompt() {
				return "";
			},
		}),
	).rejects.toThrow(/API key|凭据/);
});

test("native model mode honors the configured model preference when it is authenticated", async () => {
	const { models, authStorage } = await nativeOwner({
		stored: { provider: "deepseek", key: "stored-deepseek-key" },
		configModel: { provider: "deepseek", id: "deepseek-v4-flash" },
	});
	try {
		expect(models.current().key).toBe("deepseek/deepseek-v4-flash");
		expect(models.activeModel().id).toBe("deepseek-v4-flash");
	} finally {
		await models.dispose();
		authStorage.close();
	}
});

test("native model selection accepts a unique bare model id and rejects ambiguous fragments", async () => {
	const { models, authStorage } = await nativeOwner({ stored: { provider: "deepseek", key: "stored-deepseek-key" } });
	try {
		const binding = models.bind({ model: "deepseek-v4-flash" });
		expect(binding.choice.key).toBe("deepseek/deepseek-v4-flash");
		expect(binding.model.id).toBe("deepseek-v4-flash");
		binding.dispose();
		expect(() => models.bind({ model: "deepseek" })).toThrow("多个匹配");
		expect(() => models.bind({ model: "no-such-model" })).toThrow("未找到可用模型");
	} finally {
		await models.dispose();
		authStorage.close();
	}
});
