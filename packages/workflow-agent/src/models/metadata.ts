import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { MODEL_APIS, type ModelConfig } from "../config/config";

export function catalogModel(config: ModelConfig): Model | undefined {
	return isGeneratedProvider(config.provider) ? getBundledModel(config.provider, config.id) : undefined;
}

export function modelMetadata(config: ModelConfig): Model {
	const native = catalogModel(config);
	if (!MODEL_APIS.includes(config.api ?? native?.api ?? ""))
		throw new Error("该模型的接口不支持本入口的明确密钥对话连接");
	if (
		!native &&
		(!config.api || !config.baseUrl || !config.contextWindow || !config.maxTokens || !config.input?.length)
	)
		throw new Error(
			`自定义模型 ${config.provider}/${config.id} 必须明确配置 api、baseUrl、contextWindow、maxTokens、input`,
		);
	if (native) {
		const { key: _key, apiKeyEnv: _env, authPath: _auth, ...overrides } = config;
		const merged = {
			...toModelSpec(native),
			...overrides,
			...(config.thinking && config.reasoning === undefined ? { reasoning: true } : {}),
		};
		if (merged.maxTokens !== null && merged.contextWindow !== null && merged.maxTokens > merged.contextWindow)
			throw new Error("模型 maxTokens 不能超过最终 contextWindow");
		// A changed API needs the catalog builder to project the matching wire metadata.
		return config.api !== undefined && config.api !== native.api
			? buildModel(merged)
			: {
					...native,
					...overrides,
					...(config.thinking && config.reasoning === undefined ? { reasoning: true } : {}),
				};
	}
	return buildModel({
		provider: config.provider,
		id: config.id,
		name: config.name ?? config.id,
		api: config.api!,
		baseUrl: config.baseUrl!,
		contextWindow: config.contextWindow!,
		maxTokens: config.maxTokens!,
		reasoning: config.reasoning ?? !!config.thinking,
		thinking: config.thinking,
		input: config.input!,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		pricingStatus: "unknown",
		isOAuth: false,
	});
}
