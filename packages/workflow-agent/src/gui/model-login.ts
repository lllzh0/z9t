import type { ModelLoginView, ModelLogoutResultWire, ModelProviderWire } from "@z9t/workflow-ui-protocol";
import { PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import { loginErrorMessage, type ModelLoginCallbacks } from "../models/login";
import { ModelLoginBrokerError, ModelLoginRequiredError } from "../models/login-required";

export interface GuiModelLoginOptions {
	initialNotice?: string;
	/** Live provider catalog; a getter lets the server swap in connected/account labels. */
	providers: readonly ModelProviderWire[];
	signIn(provider: string, flow: ModelLoginCallbacks): Promise<void>;
	/** Remove a provider's stored credentials from the worker. */
	signOut?(provider: string): Promise<ModelLogoutResultWire>;
	/** Re-read credentials written by another process and rebuild the worker model list. */
	refresh?(): Promise<void>;
	/** Refresh connected/account labels after a login or logout. */
	reloadProviders?(): Promise<readonly ModelProviderWire[]>;
	/** True when the worker is already serving; first-login screens must not reappear. */
	running?(): boolean;
}

interface LoginAttempt {
	owner: string;
	provider: ModelProviderWire;
	manage: boolean;
	abort: AbortController;
	lastSeen: number;
	status: "waiting" | "starting";
	url?: string;
	instructions?: string;
	answer?: { prompt: NonNullable<ModelLoginView["prompt"]>; resolve(value: string): void };
}

interface LoginNotice {
	owner: string;
	message: string;
	canRetry: boolean;
	provider?: string;
}

/** The browser renders OMP's prompts; only the owning browser session sees them. */
export class GuiModelLogin {
	#active?: LoginAttempt;
	#running?: Promise<void>;
	#notice?: LoginNotice;
	#completedOwner?: string;
	#ready = false;
	#loggingOut = false;
	#refreshing = false;
	#closed = false;
	constructor(
		readonly options: GuiModelLoginOptions,
		readonly activate: () => Promise<void>,
	) {}

	#findProvider(id: unknown): ModelProviderWire | undefined {
		return typeof id === "string" ? this.options.providers.find(choice => choice.id === id) : undefined;
	}

	/** Logout may target a model provider that has no login entry (for example a terminal-only alias). */
	#logoutTarget(id: unknown): { id: string; name: string } | undefined {
		if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(id)) return undefined;
		const provider = this.#findProvider(id);
		return provider ? { id: provider.id, name: provider.name } : { id, name: id };
	}

	#isReady(): boolean {
		return this.#ready || this.options.running?.() === true;
	}

	#view(owner: string, manage: boolean): ModelLoginView {
		const providers = this.options.providers;
		if (this.#isReady() && !manage) return { status: "ready", providers };
		const flow = this.#active;
		if (flow)
			return flow.owner === owner
				? {
						status: flow.status,
						providers,
						provider: flow.provider.id,
						url: flow.url,
						instructions: flow.instructions,
						prompt: flow.answer?.prompt,
					}
				: {
						status: "choose",
						providers,
						provider: flow.provider.id,
						message: "另一个工作台页面正在登录。",
					};
		const notice = this.#notice?.owner === owner ? this.#notice : undefined;
		const completed = this.#completedOwner === owner;
		if (completed) {
			this.#completedOwner = undefined;
			this.#notice = undefined;
		}
		return {
			status: "choose",
			providers,
			...(!manage && !this.#isReady() && this.options.initialNotice ? { message: this.options.initialNotice } : {}),
			...(notice?.message && !completed ? { message: notice.message } : {}),
			...(notice?.canRetry && !completed ? { canRetry: true } : {}),
			...(notice?.provider ? { provider: notice.provider } : {}),
			...(completed ? { completed: true } : {}),
		};
	}

	async request(owner: string, raw: unknown): Promise<{ status: number; body: ModelLoginView | { error: string } }> {
		const input = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
		const flow = this.#active;
		const manage = input.manage === true;
		if (this.#closed) return { status: 503, body: { error: "工作台正在关闭。" } };
		if (flow?.status === "waiting") {
			if (Date.now() - flow.lastSeen > 120_000) flow.abort.abort();
			else if (flow.owner === owner) flow.lastSeen = Date.now();
		}
		if (input.action === "read") return { status: 200, body: this.#view(owner, manage) };
		if (input.action === "start" || input.action === "retry") {
			if (this.#isReady() && !manage) return { status: 200, body: this.#view(owner, false) };
			if (flow) return { status: 409, body: { error: "已有登录正在进行。" } };
			if (this.#loggingOut) return { status: 409, body: { error: "正在退出供应商账号；请完成后再登录。" } };
			if (this.#refreshing) return { status: 409, body: { error: "正在重新读取账号；请完成后再登录。" } };
			const provider = input.action === "start" ? this.#findProvider(input.provider) : undefined;
			const displayProvider = provider ?? this.#findProvider(this.#notice?.provider) ?? this.options.providers[0];
			if (input.action === "start" && !provider) return { status: 400, body: { error: "请选择可用的模型供应商。" } };
			if (input.action === "retry" && !(this.#notice?.owner === owner && this.#notice.canRetry))
				return { status: 409, body: { error: "当前没有待重试的启动。" } };
			if (!displayProvider) return { status: 409, body: { error: "供应商列表为空，无法重试。" } };
			const attempt: LoginAttempt = {
				owner,
				provider: displayProvider,
				manage,
				abort: new AbortController(),
				status: "waiting",
				lastSeen: Date.now(),
			};
			this.#active = attempt;
			this.#notice = undefined;
			this.#running = this.#run(attempt, provider);
		} else if (input.action === "logout") {
			if (!this.options.signOut)
				return { status: 501, body: { error: "当前入口不支持在工作台退出供应商，请使用终端 /logout。" } };
			const provider = this.#logoutTarget(input.provider);
			if (!provider) return { status: 400, body: { error: "请选择要退出的供应商。" } };
			if (flow) return { status: 409, body: { error: "登录进行中，完成或取消后再退出账号。" } };
			if (this.#loggingOut) return { status: 409, body: { error: "正在退出供应商账号，请稍候。" } };
			if (this.#refreshing) return { status: 409, body: { error: "正在重新读取账号，请稍候。" } };
			if (!this.#isReady()) return { status: 409, body: { error: "工作台尚未启动，没有可退出的账号。" } };
			this.#loggingOut = true;
			let message: string;
			try {
				const result = await this.options.signOut(provider.id);
				await this.#reloadProviders();
				message = logoutMessage(provider.name, result);
			} catch (error) {
				return {
					status: 409,
					body: { error: loginErrorMessage(error) },
				};
			} finally {
				this.#loggingOut = false;
			}
			return {
				status: 200,
				body: { ...this.#view(owner, true), message, provider: provider.id, canRetry: false },
			};
		} else if (input.action === "refresh") {
			if (flow) return { status: 409, body: { error: "登录进行中，完成或取消后再重新读取账号。" } };
			if (this.#loggingOut) return { status: 409, body: { error: "正在退出供应商账号，请稍候。" } };
			if (this.#refreshing) return { status: 409, body: { error: "正在重新读取账号，请稍候。" } };
			if (!this.#isReady()) return { status: 409, body: { error: "工作台尚未启动，没有可读取的账号。" } };
			this.#refreshing = true;
			try {
				await this.options.refresh?.();
				await this.#reloadProviders();
			} catch (error) {
				return { status: 409, body: { error: loginErrorMessage(error) } };
			} finally {
				this.#refreshing = false;
			}
			return {
				status: 200,
				body: {
					...this.#view(owner, true),
					message: "已重新读取本机账号和模型列表。",
					canRetry: false,
				},
			};
		} else if (input.action === "cancel" && !flow) {
			// A management dialog may close before its next poll consumes the
			// one-shot `completed` marker. Dismissing the dialog consumes it so a
			// later dialog cannot immediately close and claim a login happened.
			if (this.#completedOwner === owner) this.#completedOwner = undefined;
			if (this.#notice?.owner === owner) this.#notice = undefined;
			return { status: 200, body: this.#view(owner, manage) };
		} else if (input.action === "answer" || input.action === "cancel") {
			if (!flow || flow.owner !== owner || flow.status !== "waiting" || flow.abort.signal.aborted)
				return { status: 409, body: { error: "这个页面没有可操作的登录。" } };
			if (input.action === "cancel") flow.abort.abort();
			else {
				const answer = flow.answer;
				if (
					!answer ||
					input.id !== answer.prompt.id ||
					typeof input.value !== "string" ||
					input.value.length > 16_384
				)
					return { status: 400, body: { error: "登录输入已变化，请重新读取提示。" } };
				if (!answer.prompt.allowEmpty && !input.value.trim())
					return { status: 400, body: { error: "请填写供应商要求的内容。" } };
				flow.answer = undefined;
				answer.resolve(input.value);
			}
		} else return { status: 400, body: { error: "未知的登录操作。" } };
		return { status: 200, body: this.#view(owner, manage) };
	}

	/** A management prompt belongs to the current controller. Credentials
	 * already stored must finish refreshing the worker, even on disconnect. */
	cancelWaitingManagement(): void {
		const flow = this.#active;
		if (flow?.manage && flow.status === "waiting") flow.abort.abort();
	}

	/** Refresh connected/account labels after an external CLI login/logout. */
	async reloadCatalog(): Promise<void> {
		await this.#reloadProviders();
	}

	async #reloadProviders(): Promise<void> {
		try {
			// The option is a live getter in the server; reloading refreshes its
			// backing catalog without copying connected/account labels here.
			await this.options.reloadProviders?.();
		} catch {
			// Status labels are informational; a stale label must not fail the operation.
		}
	}

	async #run(flow: LoginAttempt, provider: ModelProviderWire | undefined): Promise<void> {
		const deadline = setTimeout(() => flow.abort.abort(), 10 * 60_000);
		const signal = flow.abort.signal;
		const onStored = () => {
			clearTimeout(deadline);
			flow.status = "starting";
			flow.url = undefined;
			flow.instructions = undefined;
		};
		const prompt = async (question: Omit<NonNullable<ModelLoginView["prompt"]>, "id">, inputSignal = signal) => {
			const waiting = AbortSignal.any([signal, inputSignal]);
			waiting.throwIfAborted();
			if (flow.answer) throw new Error("已有待输入的登录提示。");
			const { resolve, reject, promise } = Promise.withResolvers<string>();
			const id = Bun.randomUUIDv7();
			flow.answer = { prompt: { ...question, id }, resolve };
			const stop = () => reject(waiting.reason);
			waiting.addEventListener("abort", stop, { once: true });
			try {
				return await promise;
			} finally {
				waiting.removeEventListener("abort", stop);
				if (flow.answer?.prompt.id === id) flow.answer = undefined;
			}
		};
		try {
			if (provider)
				await this.options.signIn(provider.id, {
					signal,
					onStored,
					onPrompt: prompt,
					onAuth: ({ url, instructions }) => {
						const target = new URL(url);
						if (target.protocol !== "https:" || target.username || target.password)
							throw new Error("无效的供应商授权地址。");
						flow.url = target.href;
						flow.instructions = instructions;
					},
					onManualCodeInput: PASTE_CODE_LOGIN_PROVIDERS.has(provider.id)
						? inputSignal =>
								prompt({ message: "粘贴供应商返回的授权码或完整回调地址。", secret: true }, inputSignal)
						: undefined,
				});
			if (this.#closed) return;
			if (flow.status === "waiting") {
				signal.throwIfAborted();
				onStored();
			}
			await this.activate();
			this.#ready = true;
			await this.#reloadProviders();
			this.#notice = {
				owner: flow.owner,
				message: `已保存 ${flow.provider.name} 的登录，模型列表已刷新。`,
				canRetry: false,
				provider: flow.provider.id,
			};
			if (flow.manage) this.#completedOwner = flow.owner;
		} catch (error) {
			const detail = loginErrorMessage(error);
			const message =
				error instanceof ModelLoginBrokerError
					? detail
					: signal.aborted
						? "登录已取消或超时，可以重新登录。"
						: error instanceof ModelLoginRequiredError
							? "已保存登录，但没有发现可用模型。可以登录其他供应商。"
							: flow.status === "starting"
								? "已保存登录，但工作台启动失败，可以直接重试。"
								: `登录未完成，请重试或选择其他供应商。${detail ? `（${detail}）` : ""}`;
			this.#notice = {
				owner: flow.owner,
				message: `${flow.provider.name}：${message}`,
				canRetry: flow.status === "starting",
				provider: flow.provider.id,
			};
			await this.#reloadProviders();
		} finally {
			clearTimeout(deadline);
			this.#active = undefined;
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#active?.abort.abort();
		if (!this.#running) return;
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, 5_000);
		try {
			await Promise.race([this.#running, timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	}
}

function logoutMessage(name: string, result: ModelLogoutResultWire): string {
	const removed =
		result.removed > 0 ? `已退出 ${name} 的账号（移除 ${result.removed} 个凭据）。` : `没有删除 ${name} 的凭据。`;
	const switched = result.switchedTo ? `已切换到 ${result.switchedTo}。` : "";
	const unavailable =
		!result.switchedTo && !result.currentAvailable ? "当前模型已不可用，请登录其他供应商或切换模型。" : "";
	const remaining = result.remainingSource ? `仍有凭据来自 ${result.remainingSource}。` : "";
	return `${removed}${switched}${unavailable}${remaining}`;
}
