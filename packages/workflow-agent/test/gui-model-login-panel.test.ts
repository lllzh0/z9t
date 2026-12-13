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
