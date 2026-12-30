export interface ConnectionDraft {
	key: string;
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	images: boolean;
	reasoning: boolean;
}

export interface SavedConnection extends ConnectionDraft {
	inherited?: ("api" | "contextWindow" | "maxTokens" | "images" | "reasoning")[];
	apiKeyEnv: string;
	configured: boolean;
	active: boolean;
	spare?: boolean;
	actions: {
		edit: boolean;
		use: boolean;
		probe: { available: true; endpoint: string } | { available: false; reason: string };
	};
}

const capabilityNames = {
	api: "API 协议",
	contextWindow: "上下文长度",
	maxTokens: "最大输出",
	images: "图片输入",
	reasoning: "推理能力",
};

export function connectionDefaults(item: SavedConnection): string {
	return item.inherited?.length ? "继承自模型目录：" + item.inherited.map(key => capabilityNames[key]).join("、") : "";
}

export function connectionStatus(item: SavedConnection): string {
	const { probe } = item.actions;
	return [
		"配置可读 · " + (item.configured ? "已检测到凭据" : "未检测到凭据，请设置后重启"),
		"模型列表 · " + (probe.available ? "需确认后读取，也可手填模型编号" : probe.reason),
		"推理未验证",
	].join("\n");
}

export function connectionProbePreview(item: SavedConnection): string {
	const { probe } = item.actions;
	if (!probe.available) throw new Error(probe.reason);
	return [
		"仅获取模型列表，不发送对话或发起推理。",
		"请求地址 · GET " + probe.endpoint,
		"密钥环境变量名 · " + item.apiKeyEnv,
		"API 协议 · " + item.api,
		"连接名 · " + item.key,
	].join("\n");
}

export function connectionPreview(value: ConnectionDraft, previous?: SavedConnection): string {
	const row = (label: string, next: string | number, old?: string | number) =>
		label + " · " + (old !== undefined && old !== next ? old + " → " : "") + next;
	const flag = (enabled: boolean) => (enabled ? "支持" : "关闭");
	const sameModel = previous && previous.provider === value.provider && previous.id === value.id;
	const inherited = sameModel ? previous.inherited?.filter(key => previous[key] === value[key]) : undefined;
	return [
		value.key,
		row("模型", value.provider + "/" + value.id, previous && previous.provider + "/" + previous.id),
		row("服务地址", value.baseUrl, previous?.baseUrl),
		row("API 协议", value.api, previous?.api),
		row("上下文长度", value.contextWindow, previous?.contextWindow),
		row("最大输出", value.maxTokens, previous?.maxTokens),
		row("图片输入", flag(value.images), previous && flag(previous.images)),
		row("推理能力", flag(value.reasoning), previous && flag(previous.reasoning)),
		previous && connectionDefaults({ ...previous, inherited }),
	]
		.filter(Boolean)
		.join("\n");
}

export interface ConnectionView {
	mode: "native" | "custom";
	items: SavedConnection[];
	apis: string[];
	revision: string;
	presets: { id: string; keys: string[] }[];
	sessions: { id: string; key?: string }[];
	unreadable: number;
	models?: string[];
}

export type ConnectionRequest =
	| { action: "read" }
	| { action: "native"; revision: string; confirmed: true }
	| { action: "use" | "probe"; revision: string; confirmed: true; key: string }
	| { action: "save"; revision: string; confirmed: true; value: ConnectionDraft; edit?: string };

export function connectionImpact(view: ConnectionView, request?: ConnectionRequest): string {
	if (
		request?.action === "save" &&
		(!request.edit || view.items.some(item => item.key === request.edit && item.spare))
	) {
		return "本次仅保存备用连接，现有会话可继续使用。启用前请核对受影响的预设和会话。";
	}
	return [
		"重启后生效。自定义与原生登录分开使用，已保存的连接和登录凭据会保留。",
		"预设和旧会话可能依赖以下连接。切换登录方式或修改连接后，请核对预设和历史任务。",
		...view.presets.map(item => "预设 " + item.id + " · " + item.keys.join("、")),
		...view.sessions.map(item => "会话 " + item.id + " · " + (item.key ?? "未记录模型选择，请核对默认连接")),
		...(view.unreadable ? ["另有 " + view.unreadable + " 条记录无法核对。"] : []),
	].join("\n");
}
