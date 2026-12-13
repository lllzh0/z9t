import {
	type ModelProviderGroup,
	type ModelProviderWire,
	MODEL_PROVIDER_GROUP_ORDER,
	modelProviderGroupLabel,
} from "@z9t/workflow-ui-protocol";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import type { StoredAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { getOAuthCredentialProvider, getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { productAgentDir, productAuthDbPath } from "../config/paths";

export { modelProviderGroupLabel };

/** Providers whose credential only powers search tools, never chat models. */
const SEARCH_PROVIDERS = new Set(["tavily", "exa", "kagi", "parallel", "typesafe", "web"]);

/** Providers that expect a server on this machine (or the user's own endpoint). */
const LOCAL_PROVIDERS = new Set(["ollama", "lm-studio", "llama.cpp", "vllm", "local"]);

interface ProviderCopy {
	name?: string;
	group?: ModelProviderGroup;
	description: string;
	credential: string;
	enables: string;
}

/**
 * Chinese copy for the providers a new user is most likely to pick. Providers
 * without an entry still receive group-appropriate Chinese copy below, so the
 * list never falls back to an unexplained English row.
 */
const COPY: Record<string, Partial<ProviderCopy>> = {
	"openai-codex": {
		name: "ChatGPT 订阅（Codex）",
		description: "使用 ChatGPT Plus/Pro 等订阅里的 Codex 额度。",
		credential: "需要能登录 ChatGPT 的订阅账号；在浏览器完成授权，不输入密码。",
		enables: "启用订阅内的 Codex 对话模型，可用模型取决于你的套餐。",
	},
	anthropic: {
		name: "Claude 订阅（Pro/Max）",
		description: "使用 Claude Pro/Max 订阅的网页登录额度。",
		credential: "需要能登录 Claude 的订阅账号；在浏览器完成 OAuth 授权。",
		enables: "启用订阅内的 Claude 对话模型，用量受订阅限制。",
	},
	zai: {
		name: "Z.AI（GLM 编码套餐）",
		description: "使用 Z.AI 的 GLM 编码套餐密钥。",
		credential: "需要在 Z.AI 控制台生成的 API key。",
		enables: "启用 Z.AI 提供的 GLM 对话模型。",
	},
	"zai-coding-plan": {
		name: "Z.AI（GLM 套餐网页登录）",
		description: "通过网页登录使用 Z.AI 的 GLM 编码套餐。",
		credential: "需要能登录 Z.AI 的套餐账号。",
		enables: "启用套餐内的 GLM 对话模型。",
	},
	"kimi-code": {
		name: "Kimi Code 编程套餐",
		description: "使用 Kimi Code 编程套餐的设备码登录。",
		credential: "需要能登录 Kimi Code 的账号，并按其提示确认设备码。",
		enables: "启用套餐内的 Kimi 对话模型。",
	},
	openrouter: {
		name: "OpenRouter",
		description: "通过 OpenRouter 聚合访问多家模型。",
		credential: "需要 OpenRouter 账号；在浏览器完成授权，或按提示提供密钥。",
		enables: "启用 OpenRouter 上的对话模型，按你的账户额度计费。",
	},
	"github-copilot": {
		name: "GitHub Copilot",
		description: "使用 GitHub Copilot 订阅。",
		credential: "需要启用了 Copilot 的 GitHub 账号。",
		enables: "启用 Copilot 提供的对话模型。",
	},
	cursor: {
		name: "Cursor",
		description: "使用 Cursor 订阅的模型额度。",
		credential: "需要能登录 Cursor 的账号。",
		enables: "启用 Cursor 订阅内的对话模型。",
	},
	devin: {
		name: "Devin",
		description: "使用 Devin 账号的模型额度。",
		credential: "需要能登录 Devin 的账号。",
		enables: "启用 Devin 提供的对话模型。",
	},
	"google-antigravity": {
		name: "Antigravity（Gemini/Claude/GPT）",
		description: "使用 Google Antigravity 的登录额度。",
		credential: "需要能登录 Antigravity 的 Google 账号。",
		enables: "启用 Antigravity 提供的一组对话模型。",
	},
	"google-gemini-cli": {
		name: "Google Gemini CLI",
		description: "使用 Gemini CLI 的 Google 账号登录。",
		credential: "需要能登录 Gemini CLI 的 Google 账号。",
		enables: "启用 Gemini 对话模型，额度由 Google 账号决定。",
	},
	"openai-codex-device": {
		name: "ChatGPT 订阅（无浏览器/设备码）",
		description: "无法打开浏览器时，用设备码完成 ChatGPT 订阅登录。",
		credential: "需要能登录 ChatGPT 的订阅账号，并在另一台设备确认设备码。",
		enables: "启用订阅内的 Codex 对话模型。",
	},
	xai: {
		name: "xAI API",
		description: "使用 xAI 的 API key。",
		credential: "需要在 xAI 控制台生成的 API key。",
		enables: "启用 xAI 提供的 Grok 对话模型。",
	},
	"xai-oauth": {
		name: "xAI Grok 订阅",
		description: "使用 SuperGrok 或 X Premium+ 订阅。",
		credential: "需要能登录 xAI 的订阅账号。",
		enables: "启用订阅内的 Grok 对话模型。",
	},
	deepseek: {
		name: "DeepSeek",
		description: "使用 DeepSeek 官方 API key。",
		credential: "需要在 DeepSeek 控制台生成的 API key。",
		enables: "启用 DeepSeek 对话模型，按你的账户余额计费。",
	},
	moonshot: {
		name: "Moonshot（Kimi API）",
		description: "使用 Moonshot 官方 API key。",
		credential: "需要在 Moonshot 控制台生成的 API key。",
		enables: "启用 Kimi 对话模型。",
	},
	"minimax-code": {
		name: "MiniMax 套餐（国际）",
		description: "使用 MiniMax 国际站的编码套餐密钥。",
		credential: "需要在 MiniMax 国际站生成的 API key。",
		enables: "启用 MiniMax 对话模型。",
	},
	"minimax-code-cn": {
		name: "MiniMax 套餐（中国）",
		description: "使用 MiniMax 中国站的编码套餐密钥。",
		credential: "需要在 MiniMax 中国站生成的 API key。",
		enables: "启用 MiniMax 对话模型。",
	},
	"qwen-portal": {
		name: "Qwen 门户",
		description: "使用 Qwen 门户密钥访问通义千问模型。",
		credential: "需要 Qwen 门户的 API key。",
		enables: "启用 Qwen 对话模型。",
	},
	"alibaba-coding-plan": {
		name: "阿里云编码套餐",
		group: "api-key",
		description: "使用阿里云编码套餐的 API key。",
		credential: "需要在阿里云百炼控制台生成的编码套餐 API key。",
		enables: "启用套餐内的 Qwen 对话模型。",
	},
	"alibaba-token-plan": {
		name: "阿里云 Token 套餐",
		group: "api-key",
		description: "使用阿里云 Token 套餐的专用 API key。",
		credential: "需要订阅百炼 Token Plan 并生成专用 API key。",
		enables: "启用 Token 套餐内的 Qwen 对话模型。",
	},
	xiaomi: {
		name: "Xiaomi MiMo",
		group: "api-key",
		description: "使用 Xiaomi MiMo 的 API key。",
		credential: "需要在小米 MiMo 控制台生成的 API key。",
		enables: "启用 MiMo 对话模型。",
	},
	"cloudflare-ai-gateway": {
		name: "Cloudflare AI Gateway",
		group: "api-key",
		description: "通过 Cloudflare AI Gateway 转发模型请求。",
		credential: "需要带运行权限的网关 token、账户 ID 和网关 ID。",
		enables: "启用网关后的对话模型。",
	},
	"cloudflare-workers-ai": {
		name: "Cloudflare Workers AI",
		group: "api-key",
		description: "使用 Cloudflare Workers AI 的模型。",
		credential: "需要带 Workers AI 读写权限的 API token 和账户 ID。",
		enables: "启用 Workers AI 提供的对话模型。",
	},
	"zhipu-coding-plan": {
		name: "智谱编码套餐",
		description: "使用智谱 AI 编码套餐密钥。",
		credential: "需要在智谱 AI 控制台生成的 API key。",
		enables: "启用 GLM 对话模型。",
	},
	ollama: {
		name: "Ollama（本地）",
		description: "连接本机运行的 Ollama 服务。",
		credential: "需要本机已启动 Ollama；本地无鉴权时可留空，可选填 token。",
		enables: "启用本机 Ollama 拉取的对话模型，不调用云端服务。",
	},
	"ollama-cloud": {
		name: "Ollama Cloud",
		description: "使用 Ollama 云服务的 API key。",
		credential: "需要 Ollama Cloud 的 API key。",
		enables: "启用云端 Ollama 对话模型。",
	},
	"lm-studio": {
		name: "LM Studio（本地）",
		description: "连接本机运行的 LM Studio 服务。",
		credential: "需要本机已启动 LM Studio 的本地服务；通常无需密钥。",
		enables: "启用本机 LM Studio 加载的对话模型。",
	},
	"llama.cpp": {
		name: "llama.cpp（本地）",
		description: "连接本机 llama.cpp 服务。",
		credential: "需要本机已启动 llama.cpp 服务；按需填写访问 token。",
		enables: "启用本机 llama.cpp 提供的对话模型。",
	},
	vllm: {
		name: "vLLM（本地）",
		description: "连接本机或自建的 vLLM 服务。",
		credential: "需要可访问的 vLLM 端点；通常无需密钥。",
		enables: "启用 vLLM 提供的对话模型。",
	},
	tavily: {
		name: "Tavily 搜索",
		group: "search",
		description: "Tavily 是网页搜索服务，不是对话模型。",
		credential: "需要在 Tavily 控制台生成的 API key。",
		enables: "让搜索工具用 Tavily 查询网页；不会新增对话模型。",
	},
	exa: {
		name: "Exa 搜索",
		group: "search",
		description: "Exa 是网页搜索服务，不是对话模型。",
		credential: "需要在 Exa 控制台生成的 API key。",
		enables: "让搜索工具用 Exa 查询网页；不会新增对话模型。",
	},
	kagi: {
		name: "Kagi 搜索",
		group: "search",
		description: "Kagi 是网页搜索服务，不是对话模型。",
		credential: "需要 Kagi 的 API key。",
		enables: "让搜索工具用 Kagi 查询网页；不会新增对话模型。",
	},
	parallel: {
		name: "Parallel 搜索",
		group: "search",
		description: "Parallel 是网页搜索服务，不是对话模型。",
		credential: "需要 Parallel 的 API key。",
		enables: "让搜索工具用 Parallel 查询网页；不会新增对话模型。",
	},
	typesafe: {
		name: "TypeSafe 搜索",
		group: "search",
		description: "TypeSafe 是搜索服务，不是对话模型。",
		credential: "需要 TypeSafe 的 API key。",
		enables: "让搜索工具用 TypeSafe 查询网页；不会新增对话模型。",
	},
	web: {
		name: "网页搜索",
		group: "search",
		description: "内置网页搜索服务，不是对话模型。",
		credential: "需要搜索服务的密钥，或在终端配置搜索。",
		enables: "让搜索工具查询网页；不会新增对话模型。",
	},
};

function groupOf(id: string, name: string): ModelProviderGroup {
	const override = COPY[id]?.group;
	if (override) return override;
	if (SEARCH_PROVIDERS.has(id)) return "search";
	if (LOCAL_PROVIDERS.has(id)) return "local";
	const policy = authPolicyFor(id);
	if (policy?.login?.kind === "api-key") return "api-key";
	// OAuth-code, device-code and custom sign-in flows all authenticate a
	// subscription/account rather than a pasted API key.
	return "subscription";
}

function copyFor(id: string, name: string, group: ModelProviderGroup): Omit<ProviderCopy, "name" | "group"> {
	const curated = COPY[id];
	if (curated) return curated as Omit<ProviderCopy, "name" | "group">;
	switch (group) {
		case "subscription":
			return {
				description: `使用 ${name} 的订阅或账号登录。`,
				credential: `需要能登录 ${name} 的账号；在浏览器完成授权，不输入密码。`,
				enables: `启用 ${name} 提供的对话模型，可用模型取决于你的账号。`,
			};
		case "api-key":
			return {
				description: `使用 ${name} 的 API key 连接。`,
				credential: `需要在 ${name} 控制台生成并粘贴 API key；凭据只保存在本机。`,
				enables: `启用 ${name} 提供的对话模型，按你的账户额度计费。`,
			};
		case "local":
			return {
				description: `连接本机或自建的 ${name} 服务。`,
				credential: `需要本机已启动 ${name} 服务；通常无需密钥。`,
				enables: `启用本机 ${name} 提供的对话模型，不调用云端服务。`,
			};
		case "search":
			return {
				description: `${name} 是搜索服务，不是对话模型。`,
				credential: `需要 ${name} 的 API key。`,
				enables: `让搜索工具用 ${name} 查询网页；不会新增对话模型。`,
			};
	}
}

/**
 * Every provider the login flow can add, grouped for first-time users. This is
 * the single source of truth for the terminal and browser pickers: names,
 * purpose, required credential and what a successful login enables.
 */
export function providerCatalog(): ModelProviderWire[] {
	const order = new Map(MODEL_PROVIDER_GROUP_ORDER.map((group, index) => [group, index]));
	return getOAuthProviders()
		.filter(provider => provider.available)
		.map((provider, index) => {
			const group = groupOf(provider.id, provider.name);
			const curated = COPY[provider.id];
			const copy = copyFor(provider.id, provider.name, group);
			return {
				index,
				provider: {
					id: provider.id,
					name: curated?.name ?? provider.name,
					group,
					description: copy.description,
					credential: copy.credential,
					enables: copy.enables,
				} satisfies ModelProviderWire,
			};
		})
		.sort(
			(left, right) =>
				(order.get(left.provider.group) ?? Number.MAX_SAFE_INTEGER) -
					(order.get(right.provider.group) ?? Number.MAX_SAFE_INTEGER) || left.index - right.index,
		)
		.map(entry => entry.provider);
}

/** Account label from a stored row; never includes token or key material. */
export function credentialAccountLabel(row: StoredAuthCredential): string {
	const credential = row.credential;
	if (credential.type !== "oauth") return "API key";
	const base =
		credential.email ??
		credential.orgName ??
		credential.accountId ??
		credential.projectId ??
		credential.enterpriseUrl ??
		"已保存的 OAuth 账号";
	const org = credential.orgName ?? credential.orgId;
	return org && org !== base ? `${base}（${org}）` : base;
}

/**
 * Provider catalog enriched with non-secret "already connected" labels read
 * from this product's own credential database. Failures keep the base catalog:
 * a broken or remote store must not hide the login choices.
 */
export async function providerCatalogWithStatus(home: string): Promise<ModelProviderWire[]> {
	const providers = providerCatalog();
	let rowsByProvider: Map<string, StoredAuthCredential[]>;
	try {
		const auth = await discoverAuthStorage(productAgentDir(home), {
			localDbPath: productAuthDbPath(home),
			authStorageOptions: { allowEnvFallback: false },
		});
		try {
			await auth.credentials.reload();
			rowsByProvider = new Map();
			for (const provider of providers) {
				const storedProvider = getOAuthCredentialProvider(provider.id);
				if (!rowsByProvider.has(storedProvider))
					rowsByProvider.set(storedProvider, auth.credentials.list(storedProvider));
			}
		} finally {
			auth.close();
		}
	} catch {
		return providers;
	}
	return providers.map(provider => {
		const rows = rowsByProvider.get(getOAuthCredentialProvider(provider.id)) ?? [];
		if (!rows.length) return provider;
		const accounts = [...new Set(rows.map(credentialAccountLabel))];
		return {
			...provider,
			connected: true,
			account: accounts.join("、"),
		};
	});
}
