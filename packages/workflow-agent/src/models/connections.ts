import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { fetchOpenAICompatibleModels } from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { withFileLock } from "@oh-my-pi/pi-utils";
import type { ConnectionView, SavedConnection } from "@z9t/workflow-ui-protocol";
import {
	type Config,
	type ModelConfig,
	MODEL_APIS,
	explicitConnections,
	loadConfig,
	saveConfig,
	validateModelConfig,
} from "../config/config";
import { digest, readJson, record, redact } from "../storage";
import { listPresets } from "../presets/store";
import { readPreset } from "../presets/presets";
import { catalogModel, modelMetadata } from "./metadata";

function keyOf(model: ModelConfig): string {
	return model.key ?? model.provider + "/" + model.id;
}

function all(config: Config): ModelConfig[] {
	return [...(explicitConnections(config) ?? []), ...(config.savedConnections ?? [])];
}

const legacyCredentialNotice = "旧凭据文件需要先迁移至环境变量。";

function connectionActions(model: ModelConfig, api: string, configured: boolean, active: boolean) {
	const use = configured && !active && !model.authPath;
	const unavailable = (reason: string, edit: boolean) => ({ edit, use, probe: { available: false, reason } }) as const;
	const { baseUrl } = model;
	// Both clients take discovery results into the editor, whose endpoint is read-only.
	if (model.authPath) return unavailable(legacyCredentialNotice, false);
	if (!baseUrl) return unavailable("使用目录默认地址，请另建连接手填模型编号", false);
	try {
		safeUrl(baseUrl);
	} catch (error) {
		return unavailable(error instanceof Error ? error.message : "请核对服务地址。", false);
	}
	if (api !== "openai-completions" && api !== "openai-responses") return unavailable("此协议需手填模型编号", true);
	if (!configured) return unavailable("缺少凭据，可手填模型编号", true);
	const base = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
	return { edit: true, use, probe: { available: true, api, endpoint: base + "/models" } } as const;
}

function describe(model: ModelConfig, active: boolean) {
	// Keep legacy connections editable even when the catalog cannot resolve them.
	let resolved: Model | undefined;
	try {
		resolved = modelMetadata(model);
	} catch {
		resolved = undefined;
	}
	const inherited: SavedConnection["inherited"] = [];
	if (resolved && catalogModel(model)) {
		if (model.api === undefined) inherited.push("api");
		if (model.contextWindow === undefined) inherited.push("contextWindow");
		if (model.maxTokens === undefined) inherited.push("maxTokens");
		if (model.input === undefined) inherited.push("images");
		if (model.reasoning === undefined && !model.thinking) inherited.push("reasoning");
	}
	const api = resolved?.api ?? model.api ?? "";
	const baseUrl = model.baseUrl ?? "";
	const configured = !!process.env[model.apiKeyEnv]?.trim();
	return {
		key: keyOf(model),
		provider: model.provider,
		id: model.id,
		api,
		baseUrl,
		contextWindow: resolved?.contextWindow ?? model.contextWindow ?? 0,
		maxTokens: resolved?.maxTokens ?? model.maxTokens ?? 0,
		images: (resolved?.input ?? model.input)?.includes("image") ?? false,
		reasoning: resolved?.reasoning ?? model.reasoning ?? !!model.thinking,
		inherited,
		apiKeyEnv: model.apiKeyEnv,
		configured,
		active,
		actions: connectionActions(model, api, configured, active),
	} satisfies SavedConnection;
}

function revision(config: Config): string {
	return digest(JSON.stringify([config.model, config.models, config.savedConnections]));
}

async function status(home: string, config: Config): Promise<ConnectionView> {
	const view: ConnectionView = {
		mode: config.model ? "custom" : "native",
		revision: revision(config),
		apis: [...MODEL_APIS],
		items: all(config).map(item => ({
			...describe(item, item === config.model),
			spare: config.savedConnections?.includes(item),
		})),
		presets: [],
		sessions: [],
		unreadable: 0,
	};
	for (const preset of await listPresets(home)) {
		if (preset.status === "builtin") continue;
		try {
			const model = (await readPreset(home, preset.id)).model;
			if (model) view.presets.push({ id: preset.id, keys: model.allowed });
		} catch {
			view.unreadable++;
		}
	}
	const directory = path.join(home, "state");
	const files = await fs.readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") view.unreadable++;
		return [];
	});
	for (const file of files) {
		if (!file.isDirectory() || !/^[A-Za-z0-9_-]{1,128}$/.test(file.name)) continue;
		try {
			const manifest = await readJson(path.join(directory, file.name, "manifest.json"));
			if (!manifest) continue;
			const item = record(manifest, "会话");
			if (item.sessionId !== file.name) continue;
			if (!item.runtime) {
				// Legacy manifests identify a conversation but do not record a model selection.
				view.sessions.push({ id: file.name });
				continue;
			}
			const key = record(record(item.runtime, "会话").model, "模型").model;
			if (typeof key === "string") view.sessions.push({ id: file.name, key });
		} catch {
			view.unreadable++;
		}
	}
	return view;
}

function safeUrl(value: unknown): string {
	if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\//.test(value) || /[\s\\?#]/.test(value))
		throw new Error("请输入不含账号、查询参数的 API 地址。");
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new Error("无效的 API 地址。");
	}
	if (url.username || url.password || url.search || url.hash) throw new Error("地址中不能包含凭据或参数。");
	if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		throw new Error("外部服务请使用 HTTPS，只有本机服务可用 HTTP。");
	return value;
}

function only(input: Record<string, unknown>, keys: string[]): void {
	if (Object.keys(input).some(key => !keys.includes(key)))
		throw new Error("连接包含不支持的字段，不能传入密钥或环境变量。");
}

function parsed(input: unknown, previous?: ModelConfig): ModelConfig {
	const draft = record(input, "连接");
	only(draft, ["key", "provider", "id", "baseUrl", "api", "contextWindow", "maxTokens", "reasoning", "images"]);
	for (const item of [draft.key, draft.provider, draft.id, draft.api]) {
		if (typeof item !== "string" || !item || item.length > 256 || /[\s\x00-\x1f\x7f]/.test(item))
			throw new Error("请填写有效的连接名、供应商、型号和协议。");
	}
	if (
		typeof draft.images !== "boolean" ||
		typeof draft.reasoning !== "boolean" ||
		!Number.isSafeInteger(draft.contextWindow) ||
		!Number.isSafeInteger(draft.maxTokens)
	)
		throw new Error("请明确填写模型能力、上下文长度和最大输出。");
	const baseUrl = safeUrl(draft.baseUrl);
	if (previous && keyOf(previous) !== draft.key) throw new Error("编辑时请保留原连接名。");
	if (previous && previous.baseUrl !== baseUrl) throw new Error("更改服务地址请新增连接，原连接的凭据仅用于原地址。");
	// Browser input can never name an ambient secret. A newly generated
	// variable is bound to this endpoint and logical connection only.
	const keyName =
		"Z9T_MODEL_" +
		digest(JSON.stringify([draft.key, baseUrl]))
			.slice(0, 20)
			.toUpperCase() +
		"_KEY";
	const { images, ...fields } = draft;
	const updates: Record<string, unknown> = { ...fields, input: images ? ["text", "image"] : ["text"] };
	if (previous && draft.provider === previous.provider && draft.id === previous.id) {
		const current = describe(previous, false);
		// A full form submission is not a request to pin inherited defaults.
		if (!previous.key) delete updates.key;
		for (const field of ["api", "contextWindow", "maxTokens", "reasoning"] as const) {
			if (draft[field] === current[field]) delete updates[field];
		}
		if (images === current.images && (previous.input || current.inherited?.includes("images"))) delete updates.input;
	}
	const model = validateModelConfig(
		{
			...previous,
			...updates,
			baseUrl,
			apiKeyEnv: previous?.apiKeyEnv ?? keyName,
		},
		"连接",
	);
	if (model.authPath) throw new Error(legacyCredentialNotice);
	modelMetadata(model);
	return model;
}

async function discover(model: ModelConfig): Promise<string[]> {
	const { actions, baseUrl } = describe(model, false);
	if (!actions.probe.available) throw new Error(actions.probe.reason);
	const secret = process.env[model.apiKeyEnv]?.trim();
	if (!secret) throw new Error("请先设置 " + model.apiKeyEnv + " 并重启，或手填模型编号。");
	const rows = await fetchOpenAICompatibleModels({
		api: actions.probe.api,
		provider: model.provider,
		baseUrl,
		apiKey: secret,
		signal: AbortSignal.timeout(8000),
		async fetch(input, init) {
			const response = await fetch(input, { ...init, redirect: "error" });
			if (!response.ok || !response.body) {
				await response.body?.cancel();
				throw new Error("模型列表不可用");
			}
			const reader = response.body.getReader();
			const chunks: Uint8Array<ArrayBuffer>[] = [];
			let total = 0;
			try {
				for (;;) {
					const part = await reader.read();
					if (part.done) break;
					total += part.value.byteLength;
					if (total > 1048576) throw new Error("响应过长");
					chunks.push(new Uint8Array(part.value));
				}
			} finally {
				await reader.cancel();
			}
			return new Response(new Blob(chunks));
		},
	});
	const ids = [
		...new Set(
			rows
				?.map(row => row.id)
				.filter(
					id => id.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(id) && !id.includes(secret) && redact(id) === id,
				),
		),
	];
	if (!ids.length) throw new Error("未能获取模型列表。请核对地址、协议和凭据，也可手填模型编号。");
	return ids.slice(0, 500);
}

export async function manageConnections(home: string, raw: unknown): Promise<ConnectionView> {
	const req = record(raw, "请求");
	if (req.action === "read") {
		only(req, ["action"]);
		return status(home, await loadConfig(home));
	}
	if (req.confirmed !== true) throw new Error("请确认操作。");
	const fields = ["action", "revision", "confirmed"];
	const check = (config: Config) => {
		if (revision(config) !== req.revision) throw new Error("连接配置已变化，请重新读取后再操作。");
	};
	if (req.action === "probe") {
		only(req, [...fields, "key"]);
		const config = await loadConfig(home);
		check(config);
		const selected = all(config).find(item => keyOf(item) === req.key);
		if (!selected) throw new Error("只能探测已保存的连接。");
		const models = await discover(selected);
		check(await loadConfig(home));
		return { ...(await status(home, config)), models };
	}
	await fs.mkdir(home, { recursive: true, mode: 0o700 });
	return withFileLock(path.join(home, "config.json"), async () => {
		const config = await loadConfig(home);
		check(config);
		const candidates = all(config);
		if (req.action === "native") {
			only(req, fields);
			config.savedConnections = candidates;
			delete config.model;
			delete config.models;
		} else if (req.action === "use") {
			only(req, [...fields, "key"]);
			const selected = candidates.find(model => keyOf(model) === req.key);
			if (selected?.authPath) throw new Error(legacyCredentialNotice);
			if (!selected || !process.env[selected.apiKeyEnv]?.trim())
				throw new Error("请先为已保存的连接设置环境变量并重启。");
			config.model = selected;
			config.models = candidates.filter(item => item !== selected);
			delete config.savedConnections;
		} else if (req.action === "save") {
			only(req, [...fields, "edit", "value"]);
			const prev = candidates.find(model => keyOf(model) === req.edit);
			if (req.edit !== undefined && !prev) throw new Error("找不到要编辑的连接。");
			const model = parsed(req.value, prev);
			if (prev) Object.assign(prev, model);
			else (config.savedConnections ??= []).push(model);
		} else throw new Error("未知连接操作。");
		await saveConfig(home, config);
		return status(home, config);
	});
}
