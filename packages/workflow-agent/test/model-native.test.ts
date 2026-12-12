import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { getModelDbPath } from "@oh-my-pi/pi-utils/dirs";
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
		cacheDbPath: getModelDbPath(agentDir),
	});
	const state = {
		config: options.configModel
			? { ...defaultConfig(), model: { ...options.configModel, apiKeyEnv: "Z9T_UNUSED_TEST_KEY" } }
			: defaultConfig(),
		policy: { setReviewer() {} },
		jobs: { hasActiveJobs: false },
	} as unknown as RunState;
	try {
		const models = new ProductModels(state, settings, { native: { authStorage, registry, ownsAuth: false } });
		return { models, authStorage };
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
		await expect(resolveApiKeyOnce(resolver)).rejects.toThrow("/login");
		expect(await authStorage.keys.peek("deepseek")).toBeUndefined();
		expect(models.list()).toEqual([]);
	} finally {
		await models.dispose();
		authStorage.close();
	}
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
