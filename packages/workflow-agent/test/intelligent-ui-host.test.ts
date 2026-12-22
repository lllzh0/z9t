import { expect, test } from "bun:test";
import * as path from "node:path";
import { openHost, type Host } from "../src/runtime/host";
import type { UiMode } from "@z9t/workflow-ui-protocol";
import { fixture, HOST_TEST_TIMEOUT, type WireRequest } from "./helpers";

async function promptSystemText(options: {
	workbench?: boolean;
	answerUi?: UiMode;
	configAnswerUi?: UiMode;
	suppress?: boolean;
}): Promise<{ host: Host; requests: readonly WireRequest[]; promptText: string }> {
	const f = await fixture();
	const previous = process.env.PRODUCT_TEST_KEY;
	process.env.PRODUCT_TEST_KEY = "local-fixture-key";
	try {
		if (options.configAnswerUi) f.config.workbench = { answerUi: options.configAnswerUi };
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.respond(() => ({ text: "PLAIN_OK" }));
		const host = await openHost({
			home: f.home,
			cwd: f.cwd,
			...(options.workbench
				? {
						ui: {
							async askQuestion() {
								return { status: "cancelled" as const, reason: "unavailable" as const };
							},
							notify() {},
						},
					}
				: {}),
			...(options.answerUi ? { answerUi: options.answerUi } : {}),
		});
		try {
			if (options.suppress) host.state.answerUiSuppressed = true;
			await host.session.prompt("普通问题");
			await host.session.waitForIdle();
			return { host, requests: f.requests, promptText: JSON.stringify(f.requests) };
		} finally {
			await host.dispose();
		}
	} finally {
		if (previous === undefined) delete process.env.PRODUCT_TEST_KEY;
		else process.env.PRODUCT_TEST_KEY = previous;
		await f.close();
	}
}

test(
	"the workbench prompt includes card rules according to the frozen mode; terminal never does",
	async () => {
		const auto = await promptSystemText({ workbench: true, answerUi: "auto" });
		expect(auto.promptText).toContain("z9t-ui");
		expect(auto.promptText).toContain("智能回答卡片");
		expect(auto.promptText).toContain("slider");
		expect(auto.host.state.answerUi).toBe("auto");

		const rich = await promptSystemText({ workbench: true, answerUi: "rich" });
		expect(rich.promptText).toContain("智能回答卡片");
		expect(rich.host.state.answerUi).toBe("rich");

		const plain = await promptSystemText({ workbench: true, answerUi: "plain" });
		expect(plain.promptText).toContain("纯文本");
		expect(plain.promptText).toContain("不要输出任何 z9t-ui 代码块");
		expect(plain.promptText).not.toContain("每月请求次数");
		expect(plain.host.state.answerUi).toBe("plain");

		// The shared config default applies when the workbench does not pass an explicit mode.
		const fromConfig = await promptSystemText({ workbench: true, configAnswerUi: "rich" });
		expect(fromConfig.host.state.answerUi).toBe("rich");
		expect(fromConfig.promptText).toContain("智能回答卡片");

		// Background chat-window dispatch reuses the main session: the host turns
		// the card rule off for that turn instead of relying on a prompt request.
		const suppressed = await promptSystemText({ workbench: true, answerUi: "auto", suppress: true });
		expect(suppressed.host.state.answerUiSuppressed).toBe(true);
		expect(suppressed.promptText).not.toContain("z9t-ui");
		expect(suppressed.promptText).not.toContain("智能回答卡片");

		// Terminal hosts keep the original prompt and have no effective card mode.
		const terminal = await promptSystemText({});
		expect(terminal.promptText).not.toContain("z9t-ui");
		expect(terminal.promptText).not.toContain("智能回答卡片");
		expect(terminal.host.state.answerUi).toBeUndefined();
	},
	HOST_TEST_TIMEOUT,
);
