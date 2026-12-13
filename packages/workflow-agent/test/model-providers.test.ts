import { afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { MODEL_PROVIDER_GROUP_LABELS, OFFLINE_DEMO_ENTRY } from "@z9t/workflow-ui-protocol";
import { productAuthDbPath } from "../src/config/paths";
import { loginErrorMessage } from "../src/models/login";
import { providerCatalog, providerCatalogWithStatus } from "../src/models/providers";
import { firstLoginChoices } from "../src/tui/first-login";
import { InkPicker } from "../src/tui/ink-picker";

beforeAll(() => initTheme());
const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { force: true, recursive: true })));
});

test("the shared provider catalog separates subscriptions, API keys, local endpoints and search services", () => {
	const catalog = providerCatalog();
	expect(catalog.length).toBeGreaterThan(50);
	for (const group of ["subscription", "api-key", "local", "search"] as const) {
		expect(catalog.some(provider => provider.group === group)).toBe(true);
		expect(MODEL_PROVIDER_GROUP_LABELS[group].length).toBeGreaterThan(0);
	}
	const byId = new Map(catalog.map(provider => [provider.id, provider]));
	expect(byId.get("openai-codex")?.group).toBe("subscription");
	expect(byId.get("deepseek")?.group).toBe("api-key");
	expect(byId.get("ollama")?.group).toBe("local");
	expect(byId.get("lm-studio")?.group).toBe("local");
	expect(byId.get("cloudflare-workers-ai")?.group).toBe("api-key");
	expect(byId.get("alibaba-coding-plan")?.group).toBe("api-key");
	for (const id of ["tavily", "exa"]) {
		const provider = byId.get(id);
		expect(provider?.group).toBe("search");
		expect(provider?.description).toContain("不是对话模型");
		expect(provider?.enables).toContain("不会新增对话模型");
	}
	// Search services must never be presented as chat subscriptions or local chat.
	const search = new Set(catalog.filter(provider => provider.group === "search").map(provider => provider.id));
	for (const id of ["tavily", "exa"]) expect(search.has(id)).toBe(true);
	expect(byId.get("tavily")?.group).not.toBe("subscription");
});

test("provider groups are contiguous so the terminal list never repeats a heading", () => {
	const catalog = providerCatalog();
	const seen = new Set<string>();
	let previous: string | undefined;
	for (const provider of catalog) {
		if (provider.group === previous) continue;
		expect(seen.has(provider.group)).toBe(false);
		seen.add(provider.group);
		previous = provider.group;
	}
	expect([...seen]).toEqual(["subscription", "api-key", "local", "search"]);
	const choices = firstLoginChoices();
	let lastGroup: string | undefined;
	for (const choice of choices) {
		if (choice.group === lastGroup) continue;
		expect(choices.filter(item => item.group === choice.group).length).toBeGreaterThan(0);
		lastGroup = choice.group;
	}
	expect(choices.map(choice => choice.group)).toEqual(catalog.map(provider => MODEL_PROVIDER_GROUP_LABELS[provider.group]));
});

test("every provider explains in Chinese what it needs and what a successful login enables", () => {
	for (const provider of providerCatalog()) {
		expect(provider.name.trim().length).toBeGreaterThan(0);
		for (const text of [provider.description, provider.credential, provider.enables]) {
			expect(text.trim().length).toBeGreaterThan(0);
			expect(text).toMatch(/[\u4e00-\u9fff]/);
		}
		expect(`${provider.description}${provider.credential}${provider.enables}`).not.toContain("登录即可使用");
	}
});

test("the terminal picker uses the same groups, descriptions and offline entry as the browser catalog", () => {
	const catalog = providerCatalog();
	const choices = firstLoginChoices();
	expect(choices.map(choice => choice.value)).toEqual(catalog.map(provider => provider.id));
	for (const [index, choice] of choices.entries()) {
		const provider = catalog[index]!;
		expect(choice.group).toBe(MODEL_PROVIDER_GROUP_LABELS[provider.group]);
		expect(choice.detail).toContain(provider.description);
		expect(choice.detail).toContain(provider.credential);
		expect(choice.detail).toContain(provider.enables);
	}
	const picker = new InkPicker("z9t · 登录模型供应商", choices, () => {}, () => 30, {
		notice: OFFLINE_DEMO_ENTRY,
	});
	const rendered = picker.render(120).join("\n");
	expect(rendered).toContain("订阅账号（浏览器授权）");
	expect(rendered).toContain("离线演示");
	expect(rendered).toContain("说明 ›");
});

test("the terminal picker searches purpose, credential and group and keeps the failed choice selected", () => {
	const choices = firstLoginChoices();
	const picker = new InkPicker("登录", choices, () => {}, () => 30, { initialValue: "tavily" });
	for (const character of "tavily") picker.handleInput(character);
	const rendered = picker.render(120).join("\n");
	expect(rendered).toContain("搜索服务（不是对话模型）");
	expect(rendered).toContain("Tavily 搜索");
	expect(rendered).not.toContain("ChatGPT 订阅");
	expect(rendered).toContain("›");
});

test("provider status marks a stored credential connected without exposing its key", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-provider-catalog-"));
	tempDirs.push(home);
	await fs.mkdir(path.dirname(productAuthDbPath(home)), { recursive: true });
	const store = await SqliteAuthCredentialStore.open(productAuthDbPath(home));
	const secret = "sk-test-deepseek-secret";
	try {
		await store.upsertAuthCredential("deepseek", { type: "api_key", key: secret, source: "login" });
	} finally {
		store.close();
	}
	const catalog = await providerCatalogWithStatus(home);
	const deepseek = catalog.find(provider => provider.id === "deepseek");
	expect(deepseek?.connected).toBe(true);
	expect(deepseek?.account).toBe("API key");
	const serialized = JSON.stringify(catalog);
	expect(serialized).not.toContain(secret);
	expect(catalog.find(provider => provider.id === "openai-codex")?.connected).toBeUndefined();
});

test("login errors are redacted and bounded for both surfaces", () => {
	const previous = process.env.Z9T_TEST_API_KEY;
	process.env.Z9T_TEST_API_KEY = "provider-secret-value-123456";
	try {
		const text = loginErrorMessage(
			new Error(
				`authorization failed: sk-live-abcdef123456 gsk_live_abcdef123456 AIzaSyABCDEF123456 xai-abcdef123456 provider-secret-value-123456 ${"x".repeat(400)}`,
			),
		);
		expect(text).not.toContain("sk-live-abcdef123456");
		expect(text).not.toContain("gsk_live_abcdef123456");
		expect(text).not.toContain("AIzaSyABCDEF123456");
		expect(text).not.toContain("xai-abcdef123456");
		expect(text).not.toContain("provider-secret-value-123456");
		expect(text.length).toBeLessThanOrEqual(300);
		expect(text).toContain("authorization failed");
		expect(loginErrorMessage(new Error("task-list disk-usage risk-free pixai-vendor"))).toBe(
			"task-list disk-usage risk-free pixai-vendor",
		);
		expect(loginErrorMessage(new Error("key-sk-live-abc123"))).toBe("key-[REDACTED]");
		expect(loginErrorMessage(new Error("api_key-sk-live-abc123"))).toBe("api_key-[REDACTED]");
		expect(loginErrorMessage(new Error("(gsk_live_abc123) and [xai-abc123]"))).toBe(
			"([REDACTED]) and [[REDACTED]]",
		);
	} finally {
		if (previous === undefined) delete process.env.Z9T_TEST_API_KEY;
		else process.env.Z9T_TEST_API_KEY = previous;
	}
});
