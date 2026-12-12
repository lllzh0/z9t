import type { ModelLoginView } from "@z9t/workflow-ui-protocol";
import { PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import type { ModelLoginCallbacks } from "../models/login";
import { ModelLoginBrokerError, ModelLoginRequiredError } from "../models/login-required";

export interface GuiModelLoginOptions {
	providers: ModelLoginView["providers"];
	signIn(provider: string, flow: ModelLoginCallbacks): Promise<void>;
}

interface LoginAttempt {
	owner: string;
	abort: AbortController;
	lastSeen: number;
	status: "waiting" | "starting";
	url?: string;
	instructions?: string;
	answer?: { prompt: NonNullable<ModelLoginView["prompt"]>; resolve(value: string): void };
}

/** The browser renders OMP's prompts; only the owning browser session sees them. */
export class GuiModelLogin {
	#active?: LoginAttempt;
	#running?: Promise<void>;
	#notice?: { owner: string; message: string; canRetry: boolean };
	#ready = false;
	#closed = false;
	constructor(
		readonly options: GuiModelLoginOptions,
		readonly activate: () => Promise<void>,
	) {}

	#view(owner: string): ModelLoginView {
		const providers = this.options.providers;
		const flow = this.#active;
		if (this.#ready) return { status: "ready", providers };
		if (flow)
			return flow.owner === owner
				? {
						status: flow.status,
						providers,
						url: flow.url,
						instructions: flow.instructions,
						prompt: flow.answer?.prompt,
					}
				: { status: "choose", providers, message: "另一个工作台页面正在登录。" };
		const notice = this.#notice?.owner === owner ? this.#notice : undefined;
		return { status: "choose", providers, message: notice?.message, canRetry: notice?.canRetry };
	}

	request(owner: string, raw: unknown): { status: number; body: ModelLoginView | { error: string } } {
		const input = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
		const flow = this.#active;
		if (this.#closed) return { status: 503, body: { error: "工作台正在关闭。" } };
		if (flow?.status === "waiting") {
			if (Date.now() - flow.lastSeen > 120_000) flow.abort.abort();
			else if (flow.owner === owner) flow.lastSeen = Date.now();
		}
		if (input.action === "read") return { status: 200, body: this.#view(owner) };
		if (input.action === "start" || input.action === "retry") {
			if (this.#ready) return { status: 200, body: this.#view(owner) };
			if (flow) return { status: 409, body: { error: "已有登录正在进行。" } };
			const provider = this.options.providers.find(choice => choice.id === input.provider);
			if (input.action === "start" && !provider) return { status: 400, body: { error: "请选择可用的模型供应商。" } };
			if (input.action === "retry" && !(this.#notice?.owner === owner && this.#notice.canRetry))
				return { status: 409, body: { error: "当前没有待重试的启动。" } };
			const attempt: LoginAttempt = { owner, abort: new AbortController(), status: "waiting", lastSeen: Date.now() };
			this.#active = attempt;
			this.#notice = undefined;
			this.#running = this.#run(attempt, input.action === "retry" ? undefined : provider?.id);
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
		return { status: 200, body: this.#view(owner) };
	}

	async #run(flow: LoginAttempt, provider: string | undefined): Promise<void> {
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
				await this.options.signIn(provider, {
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
					onManualCodeInput: PASTE_CODE_LOGIN_PROVIDERS.has(provider)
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
		} catch (error) {
			const message =
				error instanceof ModelLoginBrokerError
					? error.message
					: signal.aborted
						? "登录已取消或超时，可以重新登录。"
						: error instanceof ModelLoginRequiredError
							? "已保存登录，但没有发现可用模型。可以登录其他供应商。"
							: flow.status === "starting"
								? "已保存登录，但工作台启动失败，可以直接重试。"
								: "登录未完成，请重试或选择其他供应商。";
			this.#notice = { owner: flow.owner, message, canRetry: flow.status === "starting" };
		} finally {
			clearTimeout(deadline);
			this.#active = undefined;
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#active?.abort.abort();
		if (!this.#running) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				this.#running,
				new Promise<void>(resolve => {
					timer = setTimeout(resolve, 5_000);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
}
