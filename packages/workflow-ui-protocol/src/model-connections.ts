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
	apiKeyEnv: string;
	configured: boolean;
	active: boolean;
}

export interface ConnectionView {
	mode: "native" | "custom";
	items: SavedConnection[];
	apis: string[];
	revision: string;
	presets: { id: string; keys: string[] }[];
	sessions: { id: string; key: string }[];
	unreadable: number;
	models?: string[];
}

export type ConnectionRequest =
	| { action: "read" }
	| { action: "native"; revision: string; confirmed: true }
	| { action: "use" | "probe"; revision: string; confirmed: true; key: string }
	| { action: "save"; revision: string; confirmed: true; value: ConnectionDraft; edit?: string };

export function connectionImpact(view: ConnectionView): string {
	return [
		"重启后生效。自定义与原生登录分开使用，已保存的连接和登录凭据会保留。",
		"预设和旧会话可能依赖以下连接。切换登录方式或修改连接后，请核对预设和历史任务。",
		...view.presets.map(item => "预设 " + item.id + " · " + item.keys.join("、")),
		...view.sessions.map(item => "会话 " + item.id + " · " + item.key),
		...(view.unreadable ? ["另有 " + view.unreadable + " 条记录无法核对。"] : []),
	].join("\n");
}
