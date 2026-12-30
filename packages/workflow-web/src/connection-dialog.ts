import {
	connectionImpact,
	connectionDefaults,
	connectionStatus,
	connectionProbePreview,
	connectionPreview,
	type ConnectionDraft,
	type ConnectionRequest,
	type ConnectionView,
	type SavedConnection,
} from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

type Pending = Exclude<ConnectionRequest, { action: "read" }>;

function summary(item: SavedConnection, index: number): string {
	const { actions } = item;
	return `<section class="provider-detail">
	<h3>${esc(item.key)} ${item.active ? '<span class="badge">配置默认</span>' : ""}</h3>
	<p>${esc(item.provider)} · ${esc(item.id)} · ${esc(item.api || "目录默认协议")}</p>
	<p>${esc(item.baseUrl || "目录默认地址")}</p>
	<p>密钥环境变量 <code>${esc(item.apiKeyEnv)}</code></p>
	<p class="connection-preview">${esc(connectionStatus(item))}</p>
	<div class="task-actions">
	<button type="button" data-edit="${index}" ${actions.edit ? "" : "disabled"}>编辑</button>
	${actions.probe.available ? `<button type="button" data-probe="${index}">获取模型列表</button>` : ""}
	${actions.use ? `<button type="button" data-use="${index}">设为启动默认</button>` : ""}
	</div>
	</section>`;
}

function editor(
	value: ConnectionDraft,
	previous: SavedConnection | undefined,
	apis: string[],
	models?: string[],
): string {
	const editing = !!previous;
	return `<form id="connection-editor" class="model-login-form">
	${previous?.inherited?.length ? `<p class="hint">${esc(connectionDefaults(previous))}</p>` : ""}
	<label>连接名<input required maxlength="256" name="key" ${editing ? "readonly" : ""} value="${esc(value.key)}" placeholder="例如 lab"></label>
	<label>服务商编号<input required maxlength="256" name="provider" value="${esc(value.provider)}"></label>
	<label>API 基础地址（含版本路径）<input required name="baseUrl" type="url" ${editing ? "readonly" : ""} value="${esc(value.baseUrl)}" placeholder="https://example.org/v1"></label>
	<p class="hint">不要输入密钥。保存后按提示在启动环境中设置专用变量。更换地址请新增连接。</p>
	<label>API 协议<select required name="api">${!value.api ? '<option value="" disabled selected>请选择协议</option>' : ""}${apis.map(api => `<option value="${esc(api)}" ${value.api === api ? "selected" : ""}>${esc(api)}</option>`).join("")}</select></label>
	${models ? `<label>服务返回的模型<select data-model-choices><option value="">选择后填入下方</option>${models.map(id => `<option value="${esc(id)}">${esc(id)}</option>`).join("")}</select></label>` : ""}
	<label>模型编号<input required name="id" maxlength="256" value="${esc(value.id)}" placeholder="填写服务商提供的模型 ID"></label>
	<label>上下文长度<input name="contextWindow" required type="number" min="1" value="${value.contextWindow || ""}"></label>
	<label>最大输出<input name="maxTokens" required type="number" min="1" value="${value.maxTokens || ""}"></label>
	<label><input type="checkbox" name="images" ${value.images ? "checked" : ""}>支持图片输入</label>
	<label><input type="checkbox" name="reasoning" ${value.reasoning ? "checked" : ""}>支持推理</label>
	<div class="task-actions"><button type="submit" class="primary">核对配置</button><button type="button" data-back>取消</button></div>
	</form>`;
}

export function openConnections(token: string, controlToken?: () => string, onClose?: () => void): void {
	const dialog = document.createElement("dialog");
	dialog.className = "model-login-dialog connection-dialog";
	dialog.setAttribute("aria-labelledby", "connections-title");
	document.body.appendChild(dialog);
	let state: ConnectionView | undefined;
	let form: ConnectionDraft | undefined;
	let editing: string | undefined;
	let pending: Pending | undefined;
	let notice = "";
	let busy = false;
	let results: string[] | undefined;
	function reset() {
		form = undefined;
		editing = undefined;
		pending = undefined;
		results = undefined;
		notice = "";
	}
	async function send(request: ConnectionRequest) {
		if (busy) return;
		busy = true;
		draw();
		try {
			const lease = controlToken?.();
			if (controlToken && !lease) throw new Error("请先接管工作台。");
			const response = await fetch("/api/connections", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: "Bearer " + token,
					...(lease ? { "x-z9t-control": lease } : {}),
				},
				body: JSON.stringify(request),
			});
			const value = (await response.json()) as ConnectionView & { error?: string };
			if (!response.ok) throw new Error(value.error || "请重新读取连接。");
			state = value;
			reset();
			if (request.action === "probe") {
				const item = state.items.find(row => row.key === request.key);
				if (item) {
					form = item;
					editing = item.key;
					results = value.models;
				}
				notice = "配置可读 · 模型列表可读 · 推理未验证。也可手填模型编号。";
			} else if (request.action === "save") {
				notice = request.edit
					? "修改已保存，重启后生效。"
					: "已存为备用连接。请设置对应的环境变量并重启，再将它设为启动默认。";
			} else if (request.action !== "read") {
				notice = "已切换启动配置。请重启 z9t，原会话和登录凭据仍保留。";
			}
		} catch (error) {
			notice = error instanceof Error ? error.message : "操作未确认，请重新读取。";
			pending = undefined;
		} finally {
			busy = false;
			draw();
		}
	}
	function draw() {
		if (!dialog.isConnected) return;
		let body = "";
		if (busy) body = "<p role='status'>正在处理连接…</p>";
		else if (state && pending) {
			const targetKey = pending.action === "save" ? pending.edit : "key" in pending ? pending.key : undefined;
			const item = state.items.find(row => row.key === targetKey);
			const action =
				pending.action === "probe"
					? "确认使用此连接的凭据读取模型列表，不发送对话"
					: pending.action === "native"
						? "确认切回原生登录"
						: pending.action === "save"
							? "确认保存连接"
							: "确认设为启动默认";
			const details =
				pending.action === "save"
					? connectionPreview(pending.value, item)
					: item
						? pending.action === "probe"
							? connectionProbePreview(item)
							: [item.key, item.baseUrl, item.apiKeyEnv].join("\n")
						: "";
			body = `<h3>${action}</h3><p class="connection-preview">${esc(details)}</p>
			${pending.action === "probe" ? "" : `<p class="connection-preview">${esc(connectionImpact(state, pending))}</p>`}
			<div class="task-actions"><button type="button" data-cancel>返回</button><button type="button" class="primary" data-confirm-connection>${action}</button></div>`;
		} else if (state && form)
			body = editor(
				form,
				state.items.find(item => item.key === editing),
				state.apis,
				results,
			);
		else if (state)
			body = `<p>下次启动 · ${state.mode === "native" ? "原生登录" : "自定义连接"}</p>
			<p class="hint">添加时可手填型号。已保存的 OpenAI 兼容连接可用其凭据获取模型列表，核对后才会发出请求。预设和会话选择可能优先于启动默认。</p>
			<div class="task-actions"><button type="button" data-add-connection class="primary">添加自定义连接</button>
			${state.mode === "custom" ? '<button type="button" data-native>切回原生登录</button>' : ""}
			</div>${state.items.map(summary).join("")}`;
		dialog.innerHTML = `<header><h2 id="connections-title">模型服务</h2><button type="button" data-close>关闭</button></header>
			${notice ? `<p role="status" aria-live="polite">${esc(notice)}</p>` : ""}${body}
			${busy || pending ? "" : '<button type="button" data-refresh>重新读取</button>'}`;
		dialog.scrollTop = 0;
		const click = (selector: string, fn: () => void) => dialog.querySelector(selector)?.addEventListener("click", fn);
		click("[data-close]", () => dialog.close());
		click("[data-refresh]", () => void send({ action: "read" }));
		click("[data-back]", () => {
			reset();
			draw();
		});
		click("[data-cancel]", () => {
			pending = undefined;
			draw();
		});
		click("[data-confirm-connection]", () => {
			if (pending) void send(pending);
		});
		if (!state || busy) return;
		const { revision, items, apis } = state;
		click("[data-add-connection]", () => {
			reset();
			form = {
				key: "",
				provider: "custom",
				api: apis[0]!,
				baseUrl: "",
				id: "",
				contextWindow: 65536,
				maxTokens: 8192,
				images: false,
				reasoning: false,
			};
			draw();
		});
		click("[data-native]", () => {
			pending = { action: "native", revision, confirmed: true };
			draw();
		});
		items.forEach((item, i) => {
			click("[data-edit='" + i + "']", () => {
				reset();
				form = item;
				editing = item.key;
				draw();
			});
			for (const action of ["use", "probe"] as const)
				click("[data-" + action + "='" + i + "']", () => {
					notice = "";
					pending = { action, revision, confirmed: true, key: item.key };
					draw();
				});
		});
		const input = (name: string) => dialog.querySelector<HTMLInputElement>("[name=" + name + "]")!;
		dialog.querySelector("[data-model-choices]")?.addEventListener("change", event => {
			const id = (event.currentTarget as HTMLSelectElement).value;
			if (id) input("id").value = id;
		});
		dialog.querySelector("#connection-editor")?.addEventListener("submit", event => {
			event.preventDefault();
			form = {
				key: input("key").value.trim(),
				id: input("id").value.trim(),
				provider: input("provider").value.trim(),
				baseUrl: input("baseUrl").value.trim(),
				api: input("api").value,
				contextWindow: Number(input("contextWindow").value),
				maxTokens: Number(input("maxTokens").value),
				images: !!input("images").checked,
				reasoning: !!input("reasoning").checked,
			};
			pending = { action: "save", value: form, edit: editing, revision, confirmed: true };
			notice = "";
			draw();
		});
	}
	dialog.addEventListener("close", () => {
		dialog.remove();
		onClose?.();
	});
	void send({ action: "read" });
	dialog.showModal?.();
}
