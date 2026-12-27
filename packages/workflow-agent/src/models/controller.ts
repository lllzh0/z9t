import { Database } from "bun:sqlite";
import { NO_AUTH_SENTINEL, type ApiKeyResolver, type Model, type Api, type ResolvedApiKey } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore, type AuthApiKeyOptions } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel, isGeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import type { ModelAccessWire, ModelLogoutResultWire } from "@z9t/workflow-ui-protocol";
import { ModelLoginRequiredError } from "./login-required";
import { emptyLoginFallback } from "./login";
import { credentialAccountLabel } from "./providers";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry, type ContextWindowTiers } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { pickDefaultAvailableModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ApiKeyResolverModel, ApiKeyResolverOptions } from "@oh-my-pi/pi-coding-agent/config/api-key-resolver";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-tui/thinking";
import { validateModelConfig, MODEL_APIS, type ModelConfig } from "../config/config";
import type { Reviewer } from "../policy/policy";
import type { RunState } from "../runtime/state";

export interface ModelChoice {
	key: string;
	label: string;
	provider: string;
	id: string;
	configured: boolean;
	/** Catalog capability; absent on old fixtures means text-only. */
	supportsImages?: boolean;
}
export interface ModelSelection {
	model: string;
	effort?: ConfiguredThinkingLevel;
}
export interface ModelBinding {
	choice: ModelChoice;
	model: Model;
	getApiKey: NonNullable<CreateAgentSessionOptions["getApiKey"]>;
	apiKey: ApiKeyResolver;
	registry: ModelRegistry;
	auth: AuthStorage;
	effort?: ConfiguredThinkingLevel;
	dispose(): void;
}
interface RequestBinding {
	model: Model;
	key: string;
	apiKey: ApiKeyResolver;
}

/** Shared OMP model registry and credential store handed to the native model mode. */
export interface NativeModelHost {
	authStorage: AuthStorage;
	registry: ModelRegistry;
	/** Defaults to true: disposing ProductModels closes the shared auth storage. */
	ownsAuth?: boolean;
}

export interface ProductModelsOptions {
	/** Local mock-model server port (`--demo`). Keeps the closed explicit binding. */
	demoPort?: number;
	/** Use OMP's native registry/auth instead of explicit API-key connections. */
	native?: NativeModelHost;
	preference?: { key?: string; save(key: string): Promise<void> };
}

/** Demo binding metadata: the mock server reuses the bundled model descriptor with a local baseUrl. */
const DEMO_MODEL: ModelConfig = { provider: "opencode-go", id: "deepseek-v4.1-flash", apiKeyEnv: "Z9T_DEMO_API_KEY" };
const DEMO_API_KEY = "offline-local-placeholder";

/** True when the model layer is OMP's native registry instead of explicit connections. */
export type ModelMode = "connections" | "native" | "demo";

function matches(expected: Model, actual: ApiKeyResolverModel & { api?: Api }): boolean {
	return (
		expected.provider === actual.provider &&
		expected.id === actual.id &&
		expected.baseUrl === actual.baseUrl &&
		(actual.api === undefined || expected.api === actual.api)
	);
}

/** A closed native registry: native maintenance requests see this exact binding too. */
class BoundRegistry extends ModelRegistry {
	#binding: RequestBinding;
	#closed = false;
	constructor(binding: RequestBinding, settings: Settings) {
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		super(auth, undefined, {
			settings,
			ignoreLocalModelConfig: true,
			fetch: async () => {
				throw new Error("模型自动发现未启用");
			},
		});
		this.#binding = binding;
	}
	setBinding(binding: RequestBinding): void {
		this.#binding = binding;
	}
	close(): void {
		if (!this.#closed) {
			this.#closed = true;
			this.authStorage.close();
		}
	}
	override getAll(kind: ModelKind | "all" = "chat"): Model[] {
		return !this.#closed && (kind === "all" || modelKind(this.#binding.model) === kind) ? [this.#binding.model] : [];
	}
	override getAvailable(kind: ModelKind | "all" = "chat"): Model[] {
		return this.getAll(kind);
	}
	override getAvailableForProviders(providers: ReadonlySet<string>, kind: ModelKind | "all" = "chat"): Model[] {
		return this.getAll(kind).filter(model =>
			[...providers].some(provider => provider.toLowerCase() === model.provider.toLowerCase()),
		);
	}
	override getProviderModels(provider: string): Model[] {
		return this.getAll("all").filter(model => model.provider === provider);
	}
	override hasProvider(provider: string): boolean {
		return this.getProviderModels(provider).length > 0;
	}
	override hasConcreteAuth(provider: string): boolean {
		return this.hasProvider(provider);
	}
	override getProviderBaseUrl(provider: string): string | undefined {
		return this.getProviderModels(provider)[0]?.baseUrl;
	}
	override getDiscoverableProviders(): string[] {
		return [];
	}
	override contextWindowTiers(_model: { provider: string; id: string }): ContextWindowTiers | undefined {
		return undefined;
	}
	override fitContextWindow(model: Model, _scope: Settings): Model {
		return model;
	}
	override find(provider: string, id: string): Model | undefined {
		return !this.#closed && this.#binding.model.provider === provider && this.#binding.model.id === id
			? this.#binding.model
			: undefined;
	}
	override hasConfiguredAuth(model: Model): boolean {
		return !this.#closed && matches(this.#binding.model, model);
	}
	override async refreshSelectedModelMetadata(model: Model): Promise<Model> {
		if (!this.hasConfiguredAuth(model)) throw new Error("模型不在本次明确连接中");
		return this.#binding.model;
	}
	override async hydrateCredentialScopedModelCaches(): Promise<void> {}
	override async refresh(): Promise<void> {}
	override async getApiKey(
		model: Model,
		_sessionId?: string,
		options?: { signal?: AbortSignal },
	): Promise<string | undefined> {
		options?.signal?.throwIfAborted();
		return this.hasConfiguredAuth(model) ? this.#binding.key : undefined;
	}
	override async getApiKeyForProvider(
		provider: string,
		sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<string | undefined> {
		return (await this.getApiKeyWithCredentialForProvider(provider, sessionId, options))?.apiKey;
	}
	override async getApiKeyWithCredentialForProvider(
		provider: string,
		_sessionId?: string,
		options?: AuthApiKeyOptions,
	): Promise<ResolvedApiKey | undefined> {
		options?.signal?.throwIfAborted();
		const model = this.#binding.model;
		if (
			this.#closed ||
			provider !== model.provider ||
			options?.forceRefresh ||
			(options?.baseUrl !== undefined && options.baseUrl !== model.baseUrl) ||
			(options?.modelId !== undefined && options.modelId !== model.id)
		)
			return undefined;
		return { apiKey: this.#binding.key };
	}
	override resolver(provider: string, options?: ApiKeyResolverOptions): ApiKeyResolver;
	override resolver(model: ApiKeyResolverModel, sessionId?: string): ApiKeyResolver;
	override resolver(
		target: string | ApiKeyResolverModel,
		optionsOrSessionId?: ApiKeyResolverOptions | string,
	): ApiKeyResolver {
		const options = typeof optionsOrSessionId === "object" ? optionsOrSessionId : undefined;
		const binding = this.#binding;
		const allowed =
			!this.#closed &&
			(typeof target === "string"
				? target === binding.model.provider &&
					(options?.baseUrl === undefined || options.baseUrl === binding.model.baseUrl) &&
					(options?.modelId === undefined || options.modelId === binding.model.id)
				: matches(binding.model, target));
		return context => {
			context.signal?.throwIfAborted();
			return allowed && !this.#closed ? binding.apiKey(context) : undefined;
		};
	}
}

function modelMetadata(config: ModelConfig): Model {
	const native = isGeneratedProvider(config.provider) ? getBundledModel(config.provider, config.id) : undefined;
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

function validateEffort(model: Model, effort?: ConfiguredThinkingLevel): void {
	if (effort === undefined) return;
	if (
		!model.reasoning ||
		(effort !== "off" && effort !== "auto" && !getSupportedEfforts(model).some(value => value === effort)) ||
		(effort === "auto" && model.thinking?.unverified)
	)
		throw new Error(`模型 ${model.provider}/${model.id} 不支持所选思考强度`);
}

export class ProductModels {
	#state: RunState;
	#settings: Settings;
	#mode: ModelMode;
	#configs: ModelConfig[];
	#requests = new WeakMap<ModelBinding, RequestBinding>();
	#active: ModelBinding;
	#session?: AgentSession;
	#reviewer?: (binding: ModelBinding) => Reviewer;
	#root: BoundRegistry | undefined;
	#native?: NativeModelHost;
	#preference?: ProductModelsOptions["preference"];
	#unsubscribeSession?: () => void;
	#demoKey?: string;
	#blocked = false;
	#closed = false;
	#pending?: Promise<void>;
	busy = false;
	readonly registry: ModelRegistry;
	readonly auth: AuthStorage;
	readonly getApiKey: NonNullable<CreateAgentSessionOptions["getApiKey"]> = model => {
		if (this.#mode === "native") return this.#nativeResolver(model);
		const binding = this.#active;
		if (!binding || !binding.registry.hasConfiguredAuth(model)) throw new Error("请求模型与明确连接不一致");
		return binding.registry.resolver(model);
	};
	constructor(state: RunState, settings: Settings, options?: number | ProductModelsOptions) {
		const resolved: ProductModelsOptions = typeof options === "number" ? { demoPort: options } : (options ?? {});
		this.#state = state;
		this.#settings = settings;
		this.#preference = resolved.preference;
		this.#demoKey = resolved.demoPort === undefined ? undefined : DEMO_API_KEY;
		if (resolved.native) {
			const native = resolved.native;
			this.#mode = "native";
			this.#native = { ...native, ownsAuth: native.ownsAuth !== false };
			this.#configs = [];
			this.registry = native.registry;
			this.auth = native.authStorage;
			this.#active = this.bind({ model: this.#nativeDefaultKey() });
			return;
		}
		this.#mode = resolved.demoPort === undefined ? "connections" : "demo";
		const configs =
			resolved.demoPort === undefined
				? state.config.model
					? [state.config.model, ...(state.config.models ?? [])]
					: undefined
				: [
						{
							...DEMO_MODEL,
							name: "离线演示",
							baseUrl: `http://127.0.0.1:${resolved.demoPort}/v1`,
						},
					];
		if (!configs) throw new Error("配置中没有显式模型连接；原生登录模式需要传入 OMP 模型注册表。");
		this.#configs = configs.map(config => validateModelConfig(structuredClone(config), "model"));
		const keys = this.#configs.map(config => config.key ?? `${config.provider}/${config.id}`);
		if (new Set(keys).size !== keys.length) throw new Error("模型连接 key 重复");
		if (this.#configs.some(config => config.authPath))
			throw new Error("本入口暂只使用密钥环境变量，不直接导入旧 Pi 凭据文件；请移除 model.authPath。");
		const preferred = this.list().find(choice => choice.configured && choice.key === this.#preference?.key);
		this.#active = this.bind({ model: preferred?.key ?? keys[0] });
		this.#root = new BoundRegistry(this.#request(this.#active), settings);
		this.registry = this.#root;
		this.auth = this.#root.authStorage;
	}
	#request(binding: ModelBinding): RequestBinding {
		return this.#requests.get(binding)!;
	}
	get mode(): ModelMode {
		return this.#mode;
	}

	list(): readonly ModelChoice[] {
		if (this.#mode !== "native") {
			return this.#configs.map(config => {
				let supportsImages = false;
				try {
					supportsImages = modelMetadata(config).input.includes("image");
				} catch {
					// Listing stays available for a config whose capabilities cannot be resolved;
					// sending an image is refused explicitly instead.
				}
				return {
					key: config.key ?? `${config.provider}/${config.id}`,
					label: config.name ?? `${config.provider}/${config.id}`,
					provider: config.provider,
					id: config.id,
					configured: !!(this.#demoKey ?? process.env[config.apiKeyEnv])?.trim(),
					supportsImages,
				};
			});
		}
		return this.#nativeChoices();
	}
	/**
	 * Models usable in native mode. Restricted to credentials this product
	 * manages itself — stored `z9t login`/OAuth rows, or explicit keys in this
	 * product's models.yml. Ambient provider env vars (`OPENAI_API_KEY`,
	 * `MINIMAX_API_KEY`, …) usually belong to other tools on the machine; showing
	 * those models would let `/model` switch to a subscription the user never
	 * added here.
	 */
	#nativeAvailable(): Model[] {
		const native = this.#native!;
		const managed = new Map<string, boolean>();
		return native.registry.getAvailable("chat").filter(model => {
			let allowed = managed.get(model.provider);
			if (allowed === undefined) {
				allowed =
					native.authStorage.keys.source(model.provider, { env: "none" }) !== undefined ||
					native.authStorage.keys.keyless(model.provider);
				managed.set(model.provider, allowed);
			}
			return allowed;
		});
	}
	#nativeChoices(): ModelChoice[] {
		return this.#nativeAvailable()
			.map(model => ({
				key: `${model.provider}/${model.id}`,
				label: model.name ? `${model.name} (${model.provider}/${model.id})` : `${model.provider}/${model.id}`,
				provider: model.provider,
				id: model.id,
				configured: true,
				supportsImages: model.input.includes("image"),
			}))
			.sort((a, b) => a.key.localeCompare(b.key));
	}
	#nativeDefaultKey(): string {
		const choices = this.#nativeChoices();
		const saved = this.#preference?.key;
		if (saved && choices.some(choice => choice.key === saved)) return saved;
		const preference = this.#state.config.model;
		if (preference) {
			const preferred = `${preference.provider}/${preference.id}`;
			if (choices.some(choice => choice.key === preferred)) return preferred;
		}
		// Reuse OMP's own default-model ranking (provider defaults, concrete auth)
		// instead of picking the alphabetically first authenticated model.
		const native = this.#native!;
		const pick = pickDefaultAvailableModel(this.#nativeAvailable(), provider =>
			native.registry.hasConcreteAuth(provider),
		);
		if (pick) return `${pick.provider}/${pick.id}`;
		const first = choices[0];
		if (!first) throw new ModelLoginRequiredError();
		return first.key;
	}
	#nativeBinding(model: Model, effort?: ConfiguredThinkingLevel): ModelBinding {
		const native = this.#native!;
		validateEffort(model, effort);
		const choice: ModelChoice = {
			key: `${model.provider}/${model.id}`,
			label: model.name ? `${model.name} (${model.provider}/${model.id})` : `${model.provider}/${model.id}`,
			provider: model.provider,
			id: model.id,
			configured: true,
			supportsImages: model.input.includes("image"),
		};
		const apiKey = this.#nativeResolver(model);
		return {
			choice,
			model,
			apiKey,
			registry: native.registry,
			auth: native.authStorage,
			effort,
			getApiKey: request => this.#nativeResolver(request),
			dispose: () => {},
		};
	}
	#nativeResolver(model: Model): ApiKeyResolver {
		const { authStorage, registry } = this.#native!;
		const resolve = registry.resolver(model);
		return async context => {
			const source = authStorage.keys.source(model.provider, { env: "none" });
			if (authStorage.keys.keyless(model.provider) && source === undefined) return NO_AUTH_SENTINEL;
			const credential = await resolve(context);
			if (source !== undefined && credential !== undefined) {
				// Empty-fallback local providers (Ollama) authenticate with an empty
				// paste. The transport must run without an Authorization header, so
				// convert the empty credential into the shared no-auth sentinel
				// instead of letting the stream layer report a missing API key.
				const bearer = typeof credential === "string" ? credential : credential.apiKey;
				if (bearer === "" && emptyLoginFallback(model.provider) === "") return NO_AUTH_SENTINEL;
				return credential;
			}
			if (context.error === undefined)
				throw new Error(
					`模型 ${model.provider}/${model.id} 当前没有可用凭据。请在「设置 → 模型/账号」登录供应商、用 /model 切换模型，或在终端运行 z9t login 后重启。`,
				);
			return undefined;
		};
	}
	#bindNative(selection?: ModelSelection): ModelBinding {
		const choices = this.#nativeChoices();
		const key = selection?.model ?? choices[0]?.key;
		if (!key) throw new ModelLoginRequiredError();
		// Accept the full `provider/id` key, a unique bare model id, or a unique
		// substring so `/model deepseek-v4-flash` works without the provider prefix.
		const wanted = key.toLowerCase();
		const exact = choices.find(choice => choice.key.toLowerCase() === wanted);
		let choice = exact;
		if (!choice) {
			const ids = choices.filter(candidate => candidate.id.toLowerCase() === wanted);
			if (ids.length > 1)
				throw new Error(
					`模型 ${key} 有多个匹配：${ids.map(match => match.key).join("、")}；请用完整 provider/id。`,
				);
			choice = ids[0];
		}
		if (!choice) {
			const partial = choices.filter(candidate => candidate.key.toLowerCase().includes(wanted));
			if (partial.length > 1)
				throw new Error(
					`模型 ${key} 有多个匹配：${partial.map(match => match.key).join("、")}；请用完整 provider/id。`,
				);
			choice = partial[0];
		}
		if (!choice) throw new Error(`未找到可用模型 ${key}；用 /model 打开选择器，或运行 z9t login 后重试。`);
		const model = this.#nativeAvailable().find(
			candidate => candidate.provider === choice.provider && candidate.id === choice.id,
		);
		if (!model) throw new Error(`模型 ${key} 不在当前模型目录中。`);
		return this.#nativeBinding(model, selection?.effort);
	}
	current(): ModelChoice {
		return { ...this.#active.choice };
	}
	activeModel(): Model {
		return this.#active.model;
	}
	rootBinding(): ModelBinding {
		return this.#active;
	}

	/** Credential origin rank used for display; mirrors AuthStorage's cascade. */
	#authSourceOf(kind: "runtime" | "config" | "oauth" | "api_key" | "env" | undefined): ModelAccessWire["authSource"] {
		return kind ?? "none";
	}

	#sourceLabel(source: ModelAccessWire["authSource"], envVar: string | undefined): string {
		switch (source) {
			case "oauth":
				return "OAuth 订阅账号";
			case "api_key":
				return "已保存的 API key";
			case "env":
				return envVar ? `环境变量 ${envVar}` : "环境变量";
			case "config":
				return "models.yml 中的 API key";
			case "runtime":
				return "本次启动的 --api-key";
			case "demo":
				return "离线演示（模拟模型，不调用真实服务）";
			case "none":
				return "没有可用凭据";
		}
	}

	/**
	 * Current model's auth source and non-secret account identity. Native mode
	 * reads the same credential cascade the request path uses; explicit
	 * connections and the demo deliberately report their mode instead of
	 * pretending to be an account login.
	 */
	access(): ModelAccessWire {
		const choice = this.current();
		const common = { key: choice.key, provider: choice.provider, modelId: choice.id, label: choice.label };
		if (this.#mode === "demo")
			return {
				...common,
				mode: "demo",
				authSource: "demo",
				authLabel: this.#sourceLabel("demo", undefined),
				credentialCount: 0,
				currentAvailable: true,
				canSignOut: false,
				signOutReason: "离线演示使用模拟模型，不连接真实供应商账号。退出演示（不带 --demo 重启）后可新增供应商。",
			};
		if (this.#mode === "connections")
			return {
				...common,
				mode: "connections",
				authSource: "config",
				authLabel: "config.json 显式模型连接",
				credentialCount: 0,
				currentAvailable: true,
				canSignOut: false,
				signOutReason:
					"当前使用 config.json 的显式模型连接。请编辑 config.json 的 apiKeyEnv，或改用终端 z9t login 后重启。",
			};
		const auth = this.#native!.authStorage;
		const provider = choice.provider;
		const sessionId = this.#state.sessionId;
		const source = auth.keys.source(provider);
		const stored = auth.keys.source(provider, { env: "none" });
		const keyless = auth.keys.keyless(provider) && stored === undefined;
		const identity = auth.oauth.identity(provider, sessionId);
		const account =
			[identity?.email, identity?.orgName].filter((value): value is string => !!value).join(" · ") ||
			identity?.accountId ||
			identity?.projectId;
		const authSource = keyless ? "none" : this.#authSourceOf(source?.kind);
		const broker = auth.sourceLabel?.startsWith("broker ") === true;
		const storedRows = auth.credentials.list(getOAuthCredentialProvider(provider));
		const accounts = [...new Set(storedRows.map(credentialAccountLabel))];
		const removable =
			keyless || (!!stored && (stored.kind === "oauth" || stored.kind === "api_key") && storedRows.length > 0);
		const canSignOut = !broker && removable;
		let signOutReason: string | undefined;
		if (broker) signOutReason = "登录凭据由认证代理管理；请在终端运行 z9t login 或对应代理命令退出。";
		else if (!removable)
			signOutReason =
				stored?.kind === "env"
					? `当前凭据来自环境变量 ${stored.envVar ?? ""}；退出工作台不会修改环境变量。请在终端取消该变量后重启。`
					: stored?.kind === "config"
						? "当前凭据来自 models.yml 的 provider apiKey；请修改该配置，或运行终端 /logout 后重启。"
						: stored?.kind === "runtime"
							? "当前凭据来自本次启动的 --api-key；重启时去掉该参数即可。"
							: "当前模型没有保存的登录凭据，无法在工作台退出账号。";
		return {
			...common,
			mode: "native",
			authSource,
			authLabel: keyless ? "本地无鉴权（无需 API key）" : this.#sourceLabel(authSource, source?.kind === "env" ? source.envVar : undefined),
			...(account ? { account } : {}),
			...(accounts.length ? { accounts } : {}),
			credentialCount: storedRows.length,
			...(source?.kind === "env" && source.envVar ? { envVar: source.envVar } : {}),
			currentAvailable: this.list().some(candidate => candidate.key === choice.key),
			canSignOut,
			...(signOutReason ? { signOutReason } : {}),
		};
	}

	/**
	 * Re-read credentials written by another process (the GUI login server) and
	 * rebuild this worker's model list. The worker is long-lived, so it cannot
	 * rely on the startup snapshot of the auth database.
	 */
	async refreshCredentials(provider?: string): Promise<void> {
		if (this.#mode !== "native")
			throw new Error("当前模型使用显式连接或离线演示；账号变更请在配置中完成，然后重新启动。");
		const native = this.#native!;
		await native.authStorage.credentials.reload();
		// The login server already refreshed this provider's online catalog; the
		// worker only needs to pick up the stored credential and cached models.
		if (provider) await native.registry.refreshProvider(getOAuthCredentialProvider(provider), "online-if-uncached");
		else await native.registry.refresh("offline");
	}

	/**
	 * Remove every stored credential row for `provider` from this product's
	 * database. When the active model belongs to that provider and another
	 * authenticated model exists, switch to it first so the session is not left
	 * pointing at a request that can no longer be authorized. Any failure before
	 * removal leaves the previous connection and credentials untouched.
	 */
	async logoutProvider(provider: string): Promise<ModelLogoutResultWire> {
		if (this.#mode !== "native")
			throw new Error("当前模型使用 config.json 的显式连接或离线演示；工作台不能退出这种账号。");
		const native = this.#native!;
		const auth = native.authStorage;
		if (auth.sourceLabel?.startsWith("broker "))
			throw new Error("登录凭据由认证代理管理；请在终端运行 z9t login 或对应代理命令退出。");
		const storedProvider = getOAuthCredentialProvider(provider);
		await auth.credentials.reload();
		const rows = auth.credentials.list(storedProvider);
		if (!rows.length) {
			const source = auth.keys.source(storedProvider);
			throw new Error(
				source?.kind === "env"
					? `没有保存的 ${provider} 登录；当前凭据来自环境变量 ${source.envVar ?? ""}，请在终端取消该变量。`
					: `没有找到 ${provider} 的已保存登录；可能已经在其他窗口退出。`,
			);
		}
		const active = this.current().provider.toLowerCase() === storedProvider.toLowerCase();
		let switchedTo: string | undefined;
		if (active && this.#session) {
			this.#assertIdle();
			const alternatives = this.#nativeChoices().filter(
				choice => choice.key !== this.current().key && getOAuthCredentialProvider(choice.provider) !== storedProvider,
			);
			if (alternatives[0]) {
				await this.select(alternatives[0].key);
				switchedTo = alternatives[0].key;
			}
		}
		let removed = 0;
		for (const row of rows) {
			if (await auth.credentials.removeById(storedProvider, row.id)) removed++;
		}
		await native.registry.refreshProvider(storedProvider, "offline");
		const remainingSource = auth.keys.describe(storedProvider, this.#state.sessionId);
		const currentAvailable = this.list().some(choice => choice.key === this.current().key);
		if (removed === 0)
			throw new Error(`没有删除任何 ${provider} 凭据；可能已经被其他窗口退出，请重新读取账号状态。`);
		return {
			provider,
			removed,
			...(switchedTo ? { switchedTo } : {}),
			currentAvailable,
			...(remainingSource ? { remainingSource } : {}),
		};
	}
	bind(selection?: ModelSelection): ModelBinding {
		if (this.#closed) throw new Error("模型连接已关闭");
		if (this.#mode === "native") return this.#bindNative(selection);
		const key = selection?.model ?? this.current().key;
		const choice = this.list().find(choice => choice.key === key);
		if (!choice) throw new Error(`未配置模型连接 ${key}`);
		const config = this.#configs.find(config => (config.key ?? `${config.provider}/${config.id}`) === key)!;
		const secret = this.#demoKey ?? process.env[config.apiKeyEnv];
		if (!secret?.trim()) throw new ModelLoginRequiredError(config.apiKeyEnv);
		const model = modelMetadata(config);
		const effort = selection?.effort;
		validateEffort(model, effort);
		const apiKey: ApiKeyResolver = context => {
			context.signal?.throwIfAborted();
			return context.error === undefined ? secret : undefined;
		};
		const registry = new BoundRegistry({ model, key: secret, apiKey }, this.#settings);
		const binding: ModelBinding = {
			choice,
			model,
			apiKey,
			registry,
			auth: registry.authStorage,
			effort,
			getApiKey: request => {
				if (!registry.hasConfiguredAuth(request)) throw new Error("请求模型与明确连接不一致");
				return registry.resolver(request);
			},
			dispose: () => registry.close(),
		};
		this.#requests.set(binding, { model, key: secret, apiKey });
		return binding;
	}
	attach(session: AgentSession, reviewer: (binding: ModelBinding) => Reviewer): void {
		this.#session = session;
		this.#reviewer = reviewer;
		if (this.#mode !== "native") return;
		this.#unsubscribeSession = session.subscribe(event => {
			if (event.type === "model_changed") this.#syncNativeSession();
		});
		this.#syncNativeSession();
	}
	#syncNativeSession(): void {
		const session = this.#session;
		const model = session?.model;
		if (!model) return;
		const key = `${model.provider}/${model.id}`;
		const effort = session!.configuredThinkingLevel();
		if (this.#active && this.#active.choice.key === key && this.#active.effort === effort) return;
		this.#active = this.#nativeBinding(model, effort);
		this.rebindReviewer();
	}
	rebindReviewer(): void {
		if (this.#reviewer) this.#state.policy.setReviewer(this.#reviewer(this.#active));
	}
	assertSubmissionAllowed(): void {
		if (this.#closed || this.#blocked) throw new Error("模型连接已关闭或切换回退失败；请退出后重新打开会话。");
		if (this.busy) throw new Error("正在切换模型，请稍后再输入。");
	}
	#assertIdle(): void {
		const session = this.#session;
		if (!session) throw new Error("会话尚未初始化");
		this.#state.sessions?.assertSubmissionAllowed();
		this.#state.review?.assertSubmissionAllowed();
		if (
			session.hasActiveEphemeralTurns ||
			session.hasAdmittedSubmission ||
			session.isStreaming ||
			session.isCompacting ||
			session.isRetrying ||
			session.hasPostPromptWork ||
			session.queuedMessageCount ||
			session.hasPendingAsyncWork() ||
			session.isSessionTransitioning
		)
			throw new Error("会话仍在运行或有排队消息；先停止后再切换模型。");
		if (session.getGoalModeState()?.enabled || session.getGoalModeState()?.mode === "exiting")
			throw new Error("目标仍在执行；先用 /goal pause 暂停，再切换模型。");
		if (this.#state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再切换模型。");
	}
	async select(key: string, effort?: ConfiguredThinkingLevel, { remember = false } = {}): Promise<void> {
		this.#state.liveResources?.assertSubmissionAllowed();
		this.assertSubmissionAllowed();
		this.#assertIdle();
		const next = this.bind({ model: key, effort });
		let reviewer: Reviewer | undefined;
		try {
			if (this.#mode !== "native") reviewer = this.#reviewer?.(next);
		} catch {
			next.dispose();
			throw new Error("新模型审核器初始化失败，原连接已保留。");
		}
		this.busy = true;
		this.#pending = this.#applySelection(next, reviewer, remember);
		try {
			await this.#pending;
		} finally {
			this.busy = false;
			this.#pending = undefined;
		}
	}
	async #applySelection(next: ModelBinding, reviewer: Reviewer | undefined, remember: boolean): Promise<void> {
		if (this.#mode === "native") {
			try {
				await this.#session!.setModelTemporary(next.model, next.effort);
			} catch (error) {
				throw new Error(`模型切换失败，已保留原模型：${error instanceof Error ? error.message : String(error)}`);
			}
			this.#active = next;
			this.rebindReviewer();
		} else {
			await this.#switch(next, reviewer);
		}
		if (remember && this.#preference) {
			try {
				await this.#preference.save(next.choice.key);
			} catch (error) {
				throw new Error("模型已切换，但无法保存下次启动的默认模型。", { cause: error });
			}
		}
	}
	async #switch(next: ModelBinding, reviewer?: Reviewer): Promise<void> {
		const session = this.#session!;
		const previous = this.#active;
		const previousRequest = this.#request(previous);
		const previousModel = session.model ?? previous.model;
		const previousEffort = session.configuredThinkingLevel();
		try {
			this.#root!.setBinding(this.#request(next));
			await session.setModel(next.model, "default", { persist: false });
			session.setThinkingLevel(next.effort, false);
		} catch {
			this.#root!.setBinding(previousRequest);
			try {
				if (session.model !== previousModel) await session.setModel(previousModel, "default", { persist: false });
				session.setThinkingLevel(previousEffort, false);
			} catch {
				this.#blocked = true;
				throw new Error("模型切换失败且旧连接恢复失败；已阻止后续提交，请退出后重新打开会话。");
			} finally {
				next.dispose();
			}
			throw new Error("模型切换失败，已恢复原模型、凭据和思考强度。");
		}
		this.#active = next;
		if (reviewer) this.#state.policy.setReviewer(reviewer);
		previous.dispose();
	}
	async dispose(): Promise<void> {
		this.#closed = true;
		this.#unsubscribeSession?.();
		await this.#pending?.catch(() => {});
		if (this.#mode === "native") {
			if (this.#native?.ownsAuth) this.#native.authStorage.close();
			return;
		}
		this.#active.dispose();
		this.#root?.close();
	}
}
