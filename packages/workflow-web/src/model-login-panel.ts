import type { ModelLoginRequest, ModelLoginView } from "@z9t/workflow-ui-protocol";
import { openConnections } from "./connection-dialog";
import { OFFLINE_DEMO_ENTRY } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";
import { groupProviderChoices, pickProvider } from "./provider-catalog";

export interface ModelLoginPanelOptions {
	token: string;
	/** Manage mode keeps requesting the chooser even after the workbench is open. */
	manage?: boolean;
	/** Control-lease nonce required by manage-mode requests (absent for first login). */
	controlToken?: () => string;
	/** First-login panels transition the whole page; dialogs close instead. */
	onReady(): void;
	onCompleted?(): void;
	cancelOnPageHide?: boolean;
}

/**
 * The one provider picker used by first login and by "add provider" in
 * Settings. It renders the shared catalog groups, keeps a failed provider
 * selected, and never claims a provider is usable before authorization.
 */
export class ModelLoginPanel {
	readonly #options: ModelLoginPanelOptions;
	readonly #controls: HTMLElement;
	readonly #notice: HTMLElement;
	#timer: Timer | undefined;
	#lastView = "";
	#pending: Promise<void> = Promise.resolve();
	#finished = false;
	#loginStarted = false;
	#shouldPoll = true;
	#query = "";
	#selectedId?: string;

	constructor(root: HTMLElement, options: ModelLoginPanelOptions) {
		this.#options = options;
		root.innerHTML = `<section class="model-login-panel" aria-labelledby="model-login-heading">
			<h1 id="model-login-heading">登录模型供应商</h1>
			<p class="hint">先按用途选择：订阅登录、API key、本地模型和搜索服务分开显示。凭据只保存在本机；未完成授权前，列表中的供应商不代表已经可用。</p>
			<div data-model-login-controls></div>
			<p data-model-login-status role="status">正在读取供应商…</p>
			<p class="model-login-offline">${esc(OFFLINE_DEMO_ENTRY)}</p>
		</section>`;
		this.#controls = root.querySelector<HTMLElement>("[data-model-login-controls]")!;
		this.#notice = root.querySelector<HTMLElement>("[data-model-login-status]")!;
	}

	start(): void {
		if (this.#options.cancelOnPageHide) {
			window.addEventListener("pagehide", this.#cancelOnLeave, { once: true });
		}
		this.#request({ action: "read" });
	}

	dispose(): void {
		if (this.#finished && !this.#options.manage) return;
		this.#finished = true;
		clearTimeout(this.#timer);
		window.removeEventListener("pagehide", this.#cancelOnLeave);
		void this.#send({ action: "cancel" }, true).catch(() => {});
	}

	#cancelOnLeave = (): void => {
		if (this.#finished) return;
		this.#finished = true;
		clearTimeout(this.#timer);
		void this.#send({ action: "cancel" }, true).catch(() => {});
	};

	#render(view: ModelLoginView): void {
		this.#notice.textContent = view.message ?? (view.status === "starting" ? "已完成授权，正在刷新工作台…" : "");
		const key = JSON.stringify({ view, query: this.#query });
		if (this.#lastView === key) return;
		this.#lastView = key;
		if (view.status === "choose") {
			this.#renderChoose(view);
			return;
		}
		if (view.status === "starting") {
			this.#controls.replaceChildren();
			return;
		}
		const prompt = view.prompt;
		this.#controls.innerHTML = `${view.url ? `<p><a href="${esc(view.url)}" target="_blank" rel="noopener noreferrer">打开供应商授权页面 ↗</a></p>` : ""}
			${view.instructions ? `<p class="model-login-instructions">${esc(view.instructions)}</p>` : ""}
			${prompt ? `<form class="model-login-form"><label>${esc(prompt.message)} <input name="answer" type="${prompt.secret ? "password" : "text"}" autocomplete="off" spellcheck="false" placeholder="${esc(prompt.placeholder ?? "")}" ${prompt.allowEmpty ? "" : "required"}></label><button type="submit" class="primary">继续</button></form>` : "<p>等待供应商授权…</p>"}
			<button type="button" data-model-login-cancel>取消登录</button>`;
		this.#controls
			.querySelector("[data-model-login-cancel]")
			?.addEventListener("click", () => void this.#request({ action: "cancel" }));
		if (prompt) {
			const input = this.#controls.querySelector("input");
			input?.focus();
			this.#controls.querySelector("form")?.addEventListener("submit", event => {
				event.preventDefault();
				void this.#request({ action: "answer", id: prompt.id, value: input?.value ?? "" });
			});
		}
	}

	#renderChoose(view: ModelLoginView): void {
		this.#controls.innerHTML = `<form class="model-login-form" data-provider-form>
			<label>搜索供应商 <input type="search" data-provider-query autocomplete="off" spellcheck="false" placeholder="按名称、用途或需要的凭据搜索" value="${esc(this.#query)}"></label>
			<div class="provider-groups" data-provider-groups></div>
			<section class="provider-detail" data-provider-detail aria-live="polite"></section>
			<div class="task-actions">
				<button type="submit" class="primary" data-provider-submit disabled>登录</button>
				<button type="button" data-connection-manager>自定义模型服务</button>
				${view.canRetry ? '<button type="button" data-model-login-retry>重试打开工作台</button>' : ""}
			</div>
		</form>`;
		this.#controls
			.querySelector("[data-connection-manager]")
			?.addEventListener("click", () =>
				openConnections(this.#options.token, this.#options.manage ? this.#options.controlToken : undefined),
			);
		const query = this.#controls.querySelector<HTMLInputElement>("[data-provider-query]")!;
		query.addEventListener("input", () => {
			this.#query = query.value;
			this.#lastView = JSON.stringify({ view, query: this.#query });
			this.#renderGroups(view);
		});
		this.#controls.querySelector("[data-model-login-retry]")?.addEventListener("click", () => {
			void this.#request({ action: "retry" });
		});
		this.#controls.querySelector<HTMLFormElement>("[data-provider-form]")?.addEventListener("submit", event => {
			event.preventDefault();
			const selected = pickProvider(view.providers, this.#selectedId);
			if (!selected) return;
			void this.#request({ action: "start", provider: selected.id });
		});
		this.#selectedId = pickProvider(view.providers, view.provider ?? this.#selectedId)?.id;
		this.#renderGroups(view);
	}

	#renderGroups(view: ModelLoginView): void {
		const groups = groupProviderChoices(view.providers, this.#query);
		const selected = pickProvider(view.providers, this.#selectedId);
		if (selected) this.#selectedId = selected.id;
		const groupsElement = this.#controls.querySelector<HTMLElement>("[data-provider-groups]");
		const detailElement = this.#controls.querySelector<HTMLElement>("[data-provider-detail]");
		const submit = this.#controls.querySelector<HTMLButtonElement>("[data-provider-submit]");
		if (!groupsElement || !detailElement || !submit) return;
		groupsElement.innerHTML = groups.length
			? groups
					.map(
						group => `<section class="provider-group" aria-label="${esc(group.label)}">
							<h2>${esc(group.label)} <span class="badge">${group.providers.length}</span></h2>
							<div class="provider-options">${group.providers
								.map(
									provider => `<button type="button" class="provider-option" data-provider-id="${esc(provider.id)}" aria-pressed="${provider.id === selected?.id}">
										<strong>${esc(provider.name)}</strong>
										<small>${esc(provider.description)}</small>
										${provider.connected ? `<span class="provider-connected">已连接${provider.account ? ` · ${esc(provider.account)}` : ""}</span>` : ""}
									</button>`,
								)
								.join("")}</div>
						</section>`,
					)
					.join("")
			: '<p class="hint">没有匹配的供应商。可以清空搜索，或在终端使用离线演示。</p>';
		for (const button of groupsElement.querySelectorAll<HTMLButtonElement>("[data-provider-id]")) {
			button.addEventListener("click", () => {
				this.#selectedId = button.dataset.providerId;
				this.#renderGroups(view);
			});
		}
		detailElement.innerHTML = selected
			? `<h3>${esc(selected.name)}${selected.connected ? ' <span class="badge">已连接</span>' : ""}</h3>
				<p><strong>用途</strong>：${esc(selected.description)}</p>
				<p><strong>需要</strong>：${esc(selected.credential)}</p>
				<p><strong>登录后</strong>：${esc(selected.enables)}</p>
				${selected.account ? `<p><strong>本机账号</strong>：${esc(selected.account)}</p>` : ""}
				${this.#query && !selected.name.toLocaleLowerCase().includes(this.#query.trim().toLocaleLowerCase()) ? `<p class="hint">当前选择 ${esc(selected.name)} 不在搜索结果中。</p>` : ""}`
			: "<p>没有可登录的供应商。</p>";
		submit.disabled = !selected;
		submit.textContent = selected ? `登录 ${selected.name}` : "登录";
	}

	#send(body: ModelLoginRequest, keepalive = false): Promise<Response> {
		const control = this.#options.manage ? this.#options.controlToken?.() : undefined;
		return fetch("/api/model-login", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.#options.token}`,
				...(control ? { "x-z9t-control": control } : {}),
			},
			// Every step, including prompt answers and cancellation, must request
			// the management view even while the workbench is already running.
			body: JSON.stringify(this.#options.manage ? { ...body, manage: true } : body),
			keepalive,
			signal: AbortSignal.timeout(30_000),
		});
	}

	async #update(body: ModelLoginRequest): Promise<void> {
		if (this.#finished) return;
		try {
			const response = await this.#send(body);
			const data = (await response.json()) as ModelLoginView | { error: string };
			if (this.#finished) return;
			if ("error" in data) {
				this.#notice.textContent = data.error;
				if (response.status === 401) this.#finished = true;
				return;
			}
			if (this.#options.manage && this.#loginStarted && data.completed) {
				this.#finished = true;
				window.removeEventListener("pagehide", this.#cancelOnLeave);
				this.#options.onCompleted?.();
				return;
			}
			if (data.status === "ready") {
				if (this.#options.manage) {
					this.#shouldPoll = true;
					return;
				}
				this.#finished = true;
				window.removeEventListener("pagehide", this.#cancelOnLeave);
				this.#options.onReady();
				return;
			}
			this.#shouldPoll = !this.#options.manage || data.status === "waiting" || data.status === "starting";
			this.#render(data);
		} catch {
			this.#notice.textContent = "无法读取登录状态，正在重试。";
		}
	}

	#request(body: ModelLoginRequest): void {
		clearTimeout(this.#timer);
		if (this.#options.manage && (body.action === "start" || body.action === "retry")) this.#loginStarted = true;
		const next = this.#pending.then(() => this.#update(body));
		this.#pending = next;
		void next.then(() => {
			if (this.#finished || this.#pending !== next) return;
			if (this.#shouldPoll) this.#timer = setTimeout(() => this.#poll(), 800);
		});
	}

	#poll(): void {
		this.#request({ action: "read" });
	}
}

export function showFirstLogin(root: HTMLElement, token: string, ready: () => void): void {
	const host = document.createElement("div");
	root.replaceChildren(host);
	new ModelLoginPanel(host, { token, onReady: ready, cancelOnPageHide: true }).start();
}
