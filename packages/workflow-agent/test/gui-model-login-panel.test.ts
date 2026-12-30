import { beforeAll, expect, test } from "bun:test";
import { browserScript } from "./gui-browser-bundle";
import { runInNewContext } from "node:vm";
import { type HTMLInputElement, parseHTML } from "linkedom";
import { GuiModelLogin } from "../src/gui/model-login";

let script: string;
beforeAll(async () => {
	script = await browserScript("model-login-panel");
});

async function loginPanel(manage: boolean) {
	const { window, document } = parseHTML("<html><body></body></html>");
	const events: string[] = [];
	const login = new GuiModelLogin(
		{
			providers: [
				{
					id: "fixture",
					name: "Fixture",
					group: "subscription",
					description: "测试",
					credential: "测试",
					enables: "测试",
				},
			],
			running: () => manage,
			async signIn(_provider, flow) {
				const account = await flow.onPrompt({ message: "账号" });
				const code = await flow.onPrompt({ message: "确认码", secret: true });
				events.push(account, code);
			},
		},
		async () => {
			events.push("activated");
		},
	);
	let poll: (() => void) | undefined;
	runInNewContext(
		`${script}
		new module.exports.ModelLoginPanel(document.body, {
			token: "fixture",
			manage,
			controlToken: () => "controller",
			onReady: () => events.push("ready"),
			onCompleted: () => events.push("completed"),
		}).start();`,
		{
			window,
			document,
			module: { exports: {} },
			events,
			manage,
			AbortSignal,
			setTimeout: (callback: () => void) => {
				poll = callback;
			},
			clearTimeout: () => {
				poll = undefined;
			},
			fetch: async (_url: string, { body }: { body: string }) => {
				const result = await login.request("owner", JSON.parse(body));
				return Response.json(result.body, { status: result.status });
			},
		},
	);
	async function flush() {
		await Bun.sleep(0);
		const callback = poll;
		poll = undefined;
		callback?.();
		await Bun.sleep(0);
	}
	await flush();
	return {
		document,
		events,
		async submit(value?: string) {
			if (value) document.querySelector("input[name=answer]")!.value = value;
			document.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
			await flush();
		},
		async cancel() {
			document.querySelector("[data-model-login-cancel]")!.click();
			await flush();
		},
		close: () => login.close(),
	};
}

test("cancelling a provider login returns to the chooser in a running workbench", async () => {
	const panel = await loginPanel(true);
	try {
		await panel.submit();
		await panel.cancel();
		expect(panel.events).toEqual([]);
		expect(panel.document.querySelector("[data-provider-form]")).not.toBeNull();
	} finally {
		await panel.close();
	}
});

test("adding a provider prompts for the second answer before the running workbench closes the dialog", async () => {
	const panel = await loginPanel(true);
	try {
		await panel.submit();
		await panel.submit("account");
		expect(panel.document.querySelector("input[name=answer]")?.type).toBe("password");
		expect(panel.events).toEqual([]);
		await panel.submit("code");
		expect(panel.events).toEqual(["account", "code", "activated", "completed"]);
	} finally {
		await panel.close();
	}
});

test("first login enters the workbench after the final prompt instead of firing a dialog completion", async () => {
	const panel = await loginPanel(false);
	try {
		await panel.submit();
		await panel.submit("account");
		await panel.submit("code");
		expect(panel.events).toEqual(["account", "code", "activated", "ready"]);
	} finally {
		await panel.close();
	}
});

test("the browser shows inherited capabilities and identifies the output-only change before saving", async () => {
	const { window, document } = parseHTML("<html><body></body></html>");
	const item = {
		key: "lab",
		provider: "anthropic",
		id: "claude-fable-5",
		api: "anthropic-messages",
		baseUrl: "https://example.org/v1",
		apiKeyEnv: "LOCAL_TEST_KEY",
		actions: { edit: true, use: false, probe: { available: false, reason: "手填模型编号" } },
		configured: false,
		active: true,
		contextWindow: 64000,
		maxTokens: 4096,
		images: true,
		reasoning: true,
		inherited: ["api", "images", "reasoning"],
	};
	const operations: string[] = [];
	runInNewContext(
		script + "\nnew module.exports.ModelLoginPanel(document.body,{token:'fixture',onReady(){}}).start();",
		{
			window,
			document,
			module: { exports: {} },
			AbortSignal,
			setTimeout() {},
			clearTimeout() {},
			fetch: async (url: string, { body }: { body: string }) => {
				if (url === "/api/model-login") return Response.json({ status: "choose", providers: [] });
				operations.push(JSON.parse(body).action);
				return Response.json({
					mode: "custom",
					items: [item],
					apis: ["openai-completions", item.api],
					revision: "saved",
					presets: [],
					sessions: [],
					unreadable: 0,
				});
			},
		},
	);
	await Bun.sleep(0);
	document.querySelector("[data-connection-manager]")!.click();
	await Bun.sleep(0);
	document.querySelector("[data-edit='0']")!.click();
	const form = document.querySelector("#connection-editor")!;
	expect(form.textContent).toContain("继承自模型目录");
	expect(form.querySelector("select[name=api]")!.value).toBe("anthropic-messages");
	for (const field of ["images", "reasoning"]) {
		const checkbox = form.querySelector<HTMLInputElement>(`input[name=${field}]`)!;
		expect(checkbox.hasAttribute("checked")).toBe(true);
		checkbox.checked = true;
	}
	form.querySelector<HTMLInputElement>("input[name=maxTokens]")!.value = "2048";
	form.dispatchEvent(new window.Event("submit", { cancelable: true }));
	expect(document.querySelector(".connection-preview")?.textContent).toContain("4096 → 2048");
	expect(operations).toEqual(["read"]);
});

test("browser discovery reviews the exact target before sending and keeps manual editing after a list or a failure", async () => {
	const { window, document } = parseHTML("<html><body></body></html>");
	const operations: string[] = [];
	const item = {
		key: "workbench".repeat(16),
		provider: "custom",
		id: "first",
		api: "openai-responses",
		baseUrl: "https://gateway.example.org:9443/tenant/region/provider/v1/",
		apiKeyEnv: "Z9T_TEST_DISCOVERY_API_KEY",
		actions: {
			edit: true,
			use: false,
			probe: { available: true, endpoint: "https://gateway.example.org:9443/tenant/region/provider/v1/models" },
		},
		configured: true,
		active: true,
		contextWindow: 8192,
		maxTokens: 1024,
		images: false,
		reasoning: true,
	};
	let fail = false;
	runInNewContext(
		script + "\nnew module.exports.ModelLoginPanel(document.body,{token:'fixture',onReady(){}}).start();",
		{
			window,
			document,
			module: { exports: {} },
			AbortSignal,
			setTimeout() {},
			clearTimeout() {},
			fetch: async (url: string, { body }: { body: string }) => {
				if (url === "/api/model-login") return Response.json({ status: "choose", providers: [] });
				const { action } = JSON.parse(body);
				operations.push(action);
				if (fail) return Response.json({ error: "模型列表不可用" }, { status: 502 });
				return Response.json({
					mode: "custom",
					items: [
						item,
						{
							...item,
							key: "no-key",
							configured: false,
							actions: { edit: true, use: false, probe: { available: false, reason: "本机缺少对应凭据" } },
						},
						{
							...item,
							key: "manual",
							api: "anthropic-messages",
							active: false,
							actions: {
								edit: true,
								use: true,
								probe: { available: false, reason: "请从服务商控制台查阅模型编号" },
							},
						},
					],
					apis: [item.api, "anthropic-messages"],
					revision: "saved",
					presets: [],
					sessions: [],
					unreadable: 0,
					models: action === "probe" ? ["second"] : undefined,
				});
			},
		},
	);
	await Bun.sleep(0);
	const click = (selector: string) => document.querySelector(selector)!.click();
	click("[data-connection-manager]");
	await Bun.sleep(0);
	expect(document.querySelectorAll("[data-probe]:not([disabled])")).toHaveLength(1);
	expect(document.querySelectorAll("[data-edit]:not([disabled])")).toHaveLength(3);
	expect(document.querySelector("[data-use='2']:not([disabled])")).not.toBeNull();
	expect(document.querySelector(".connection-dialog")!.textContent).toContain("本机缺少对应凭据");
	expect(document.querySelector(".connection-dialog")!.textContent).toContain("请从服务商控制台查阅模型编号");
	click("[data-probe='0']");
	const details = document.querySelector(".connection-preview")!.textContent;
	expect(details).toContain(item.baseUrl + "models");
	expect(details).toContain(item.apiKeyEnv);
	click("[data-cancel]");
	expect(operations).toEqual(["read"]);
	click("[data-probe='0']");
	click("[data-confirm-connection]");
	await Bun.sleep(0);
	expect(document.querySelector("[data-model-choices] option[value=second]")).not.toBeNull();
	expect(document.querySelector(".connection-dialog [role=status]")!.textContent).toContain("推理未验证");
	click("[data-back]");
	fail = true;
	click("[data-probe='0']");
	click("[data-confirm-connection]");
	await Bun.sleep(0);
	click("[data-edit='0']");
	const manual = document.querySelector<HTMLInputElement>("#connection-editor input[name=id]")!;
	manual.value = "manual-model";
	expect(manual.hasAttribute("readonly")).toBe(false);
	expect(manual.hasAttribute("disabled")).toBe(false);
	expect(operations).toEqual(["read", "probe", "probe"]);
});

test("first login lets the user save a custom endpoint without submitting credentials, probing or starting a login", async () => {
	const { window, document } = parseHTML("<html><body></body></html>");
	const operations: Record<string, unknown>[] = [];
	const state = {
		mode: "native",
		items: [],
		apis: ["openai-completions"],
		revision: "first",
		presets: [],
		sessions: [],
		unreadable: 0,
	};
	runInNewContext(
		script + "\nnew module.exports.ModelLoginPanel(document.body,{token:'fixture',onReady(){}}).start();",
		{
			window,
			document,
			module: { exports: {} },
			AbortSignal,
			setTimeout() {},
			clearTimeout() {},
			fetch: async (url: string, { body }: { body: string }) => {
				if (url === "/api/model-login") return Response.json({ status: "choose", providers: [] });
				const op = JSON.parse(body);
				operations.push(op);
				if (op.action === "save")
					return Response.json({
						...state,
						items: [
							{
								...op.value,
								configured: false,
								apiKeyEnv: "Z9T_MODEL_EXAMPLE_KEY",
								actions: { edit: true, use: false, probe: { available: false, reason: "缺少凭据" } },
							},
						],
					});
				return Response.json(state);
			},
		},
	);
	await Bun.sleep(0);
	document.querySelector("[data-connection-manager]")!.click();
	await Bun.sleep(0);
	document.querySelector("[data-add-connection]")!.click();
	for (const [name, value] of Object.entries({ key: "lab", id: "first", baseUrl: "https://example.org/v1" }))
		document.querySelector("#connection-editor input[name=" + name + "]")!.value = value;
	document.querySelector("#connection-editor")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
	expect(operations.map(op => op.action)).toEqual(["read"]);
	document.querySelector("[data-confirm-connection]")!.click();
	await Bun.sleep(0);
	expect(operations[1]).toMatchObject({
		action: "save",
		confirmed: true,
		revision: "first",
		value: { key: "lab", id: "first", baseUrl: "https://example.org/v1" },
	});
	expect(operations[1]?.value).not.toHaveProperty("apiKeyEnv");
	expect(document.body.textContent).toContain("Z9T_MODEL_EXAMPLE_KEY");
	expect(operations).toHaveLength(2);
});
