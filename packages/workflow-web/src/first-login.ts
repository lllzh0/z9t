import type { ModelLoginRequest, ModelLoginView } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

export function showFirstLogin(root: HTMLElement, token: string, ready: () => void): void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastView = "";
	let pending = Promise.resolve();
	let finished = false;
	root.innerHTML = `<section class="fatal first-login" aria-labelledby="model-login-heading">
		<h1 id="model-login-heading">登录模型供应商</h1>
		<p class="hint">选择供应商并完成订阅授权，登录后即可选择模型。</p>
		<div id="model-login-controls"></div><p id="model-login-status" role="status">正在读取供应商…</p>
	</section>`;
	const controls = root.querySelector<HTMLElement>("#model-login-controls")!;
	const notice = root.querySelector<HTMLElement>("#model-login-status")!;

	function render(view: ModelLoginView): void {
		notice.textContent = view.message ?? (view.status === "starting" ? "已完成授权，正在打开工作台…" : "");
		const key = JSON.stringify(view);
		if (lastView === key) return;
		lastView = key;
		if (view.status === "choose") {
			controls.innerHTML = `<form class="model-login-form"><label>供应商 <select name="provider">${view.providers
				.map(provider => `<option value="${esc(provider.id)}">${esc(provider.name)}</option>`)
				.join(
					"",
				)}</select></label><button type="submit" class="primary" ${view.providers.length ? "" : "disabled"}>登录</button></form>${view.canRetry ? '<button type="button" id="model-login-retry">重试打开工作台</button>' : ""}`;
			controls.querySelector("form")?.addEventListener("submit", event => {
				event.preventDefault();
				const provider = controls.querySelector("select")?.value;
				if (provider) void request({ action: "start", provider });
			});
			controls.querySelector("#model-login-retry")?.addEventListener("click", () => request({ action: "retry" }));
			return;
		}
		if (view.status === "starting") {
			controls.replaceChildren();
			return;
		}
		const prompt = view.prompt;
		controls.innerHTML = `${view.url ? `<p><a href="${esc(view.url)}" target="_blank" rel="noopener noreferrer">打开供应商授权页面 ↗</a></p>` : ""}
			${view.instructions ? `<p class="model-login-instructions">${esc(view.instructions)}</p>` : ""}
			${prompt ? `<form class="model-login-form"><label>${esc(prompt.message)} <input name="answer" type="${prompt.secret ? "password" : "text"}" autocomplete="off" spellcheck="false" placeholder="${esc(prompt.placeholder ?? "")}" ${prompt.allowEmpty ? "" : "required"}></label><button type="submit" class="primary">继续</button></form>` : "<p>等待供应商授权…</p>"}
			<button type="button" id="model-login-cancel">取消</button>`;
		controls
			.querySelector("#model-login-cancel")
			?.addEventListener("click", () => void request({ action: "cancel" }));
		if (prompt) {
			const input = controls.querySelector("input");
			input?.focus();
			controls.querySelector("form")?.addEventListener("submit", event => {
				event.preventDefault();
				void request({ action: "answer", id: prompt.id, value: input?.value ?? "" });
			});
		}
	}

	function send(body: ModelLoginRequest, keepalive = false): Promise<Response> {
		return fetch("/api/model-login", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body: JSON.stringify(body),
			keepalive,
			signal: AbortSignal.timeout(10_000),
		});
	}

	function cancelOnLeave(): void {
		if (finished) return;
		finished = true;
		clearTimeout(timer);
		void send({ action: "cancel" }, true).catch(() => {});
	}
	window.addEventListener("pagehide", cancelOnLeave, { once: true });

	async function update(body: ModelLoginRequest): Promise<void> {
		if (finished) return;
		try {
			const response = await send(body);
			const data = (await response.json()) as ModelLoginView | { error: string };
			if ("error" in data) {
				notice.textContent = data.error;
				if (response.status === 401) finished = true;
			} else if (data.status === "ready") {
				finished = true;
				window.removeEventListener("pagehide", cancelOnLeave);
				ready();
			} else {
				render(data);
			}
		} catch {
			notice.textContent = "无法读取登录状态，正在重试。";
		}
	}

	function request(body: ModelLoginRequest): void {
		clearTimeout(timer);
		const next = pending.then(() => update(body));
		pending = next;
		void next.then(() => {
			if (!finished && pending === next) timer = setTimeout(() => request({ action: "read" }), 800);
		});
	}
	request({ action: "read" });
}
