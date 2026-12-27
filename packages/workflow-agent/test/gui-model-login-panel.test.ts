import { beforeAll, expect, test } from "bun:test";
import { browserScript } from "./gui-browser-bundle";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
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
						items: [{ ...op.value, configured: false, apiKeyEnv: "Z9T_MODEL_EXAMPLE_KEY" }],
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
