import { expect, test } from "bun:test";
import type { ModelProviderWire } from "@z9t/workflow-ui-protocol";
import { OFFLINE_DEMO_ENTRY } from "@z9t/workflow-ui-protocol";
import { accountScopeText, groupProviderChoices, modelsSurvivingProviderLogout, pickProvider, providerMatches } from "../src/provider-catalog";

const providers: ModelProviderWire[] = [
	{
		id: "openai-codex",
		name: "ChatGPT 订阅（Codex）",
		group: "subscription",
		description: "使用订阅额度。",
		credential: "需要 ChatGPT 订阅账号。",
		enables: "启用 Codex 对话模型。",
		connected: true,
		account: "user@example.test",
	},
	{
		id: "deepseek",
		name: "DeepSeek",
		group: "api-key",
		description: "使用 DeepSeek API。",
		credential: "需要 API key。",
		enables: "启用 DeepSeek 对话模型。",
	},
	{
		id: "ollama",
		name: "Ollama（本地）",
		group: "local",
		description: "连接本机服务。",
		credential: "需要本机已启动服务。",
		enables: "启用本机模型。",
	},
	{
		id: "tavily",
		name: "Tavily 搜索",
		group: "search",
		description: "Tavily 是搜索服务，不是对话模型。",
		credential: "需要 Tavily API key。",
		enables: "让搜索工具查询网页；不会新增对话模型。",
	},
];

test("browser provider groups keep the purpose order and hide empty headings while searching", () => {
	const all = groupProviderChoices(providers);
	expect(all.map(group => group.group)).toEqual(["subscription", "api-key", "local", "search"]);
	expect(all[0]?.label).toContain("订阅");
	expect(all[3]?.label).toContain("搜索服务");
	const search = groupProviderChoices(providers, "搜索服务");
	expect(search.map(group => group.group)).toEqual(["search"]);
	expect(search[0]?.providers.map(provider => provider.id)).toEqual(["tavily"]);
	const none = groupProviderChoices(providers, "does-not-exist");
	expect(none).toEqual([]);
});

test("provider search matches Chinese purpose, credential, account label and group without leaking secrets", () => {
	expect(providerMatches(providers[0]!, "订阅账号")).toBe(true);
	expect(providerMatches(providers[0]!, "user@example.test")).toBe(true);
	expect(providerMatches(providers[2]!, "本机已启动")).toBe(true);
	expect(providerMatches(providers[3]!, "搜索服务")).toBe(true);
	expect(providerMatches(providers[1]!, "tavily")).toBe(false);
	expect(JSON.stringify(providers)).not.toContain("sk-");
});

test("logout confirmation counts only models that survive the provider removal", () => {
	const models = [
		{ key: "a/one", provider: "a", id: "one", label: "A1", configured: true },
		{ key: "a/two", provider: "a", id: "two", label: "A2", configured: true },
		{ key: "b/one", provider: "b", id: "one", label: "B1", configured: true },
		{ key: "b/unset", provider: "b", id: "unset", label: "B2", configured: false },
	];
	expect(modelsSurvivingProviderLogout(models, { key: "a/one", provider: "a" }).map(model => model.key)).toEqual([
		"b/one",
	]);
	expect(modelsSurvivingProviderLogout(models, { key: "b/one", provider: "b" }).map(model => model.key)).toEqual([
		"a/one",
		"a/two",
	]);
});

test("account labels are escaped before the sign-out scope reaches innerHTML", () => {
	const payload = '<img src=x onerror="alert(1)">';
	const text = accountScopeText(2, [payload, "user@example.test"]);
	expect(text).not.toContain("<img");
	expect(text).toContain("&lt;img");
	expect(text).toContain("全部 2 个凭据");
	expect(text).toContain("user@example.test");
	expect(accountScopeText(1, undefined)).toBe("当前账号");
});

test("a failed provider stays selected and the offline demo entry is always visible copy", () => {
	expect(pickProvider(providers, "ollama")?.id).toBe("ollama");
	expect(pickProvider(providers, "missing")?.id).toBe("openai-codex");
	expect(pickProvider([], "missing")).toBeUndefined();
	expect(OFFLINE_DEMO_ENTRY).toContain("--demo");
	expect(OFFLINE_DEMO_ENTRY).toContain("不需要账号");
});
