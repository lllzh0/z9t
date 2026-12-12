import { expect, test } from "bun:test";
import { WORKBENCH_COMMANDS } from "../../workflow-web/src/slash-commands";
import { demoReplyFor, startDemo } from "../src/runtime/demo";
import { PRODUCT_COMMAND_NAMES } from "../src/tui/commands";

function recommendedCommands(reply: string): string[] {
	return [...reply.matchAll(/\/([a-z0-9_-]+)/gi)].map(match => match[1]!.toLowerCase());
}

test("the GUI demo reply recommends only workbench commands and panels", () => {
	const reply = demoReplyFor("gui");
	expect(reply).toContain("离线演示已运行");
	expect(reply).toContain("本机模拟回复");
	expect(reply).toContain("不调用真实模型");
	expect(reply).not.toContain("/agent");
	expect(reply).toContain("/help");
	const catalog = new Set<string>(WORKBENCH_COMMANDS.map(command => command.name));
	for (const name of recommendedCommands(reply)) expect(catalog.has(name)).toBe(true);
});

test("the terminal demo reply keeps the terminal product menu", () => {
	const reply = demoReplyFor("tui");
	expect(reply).toContain("离线演示已运行");
	expect(reply).toContain("/agent");
	expect(reply).toContain("本机模拟");
	for (const name of recommendedCommands(reply)) expect(PRODUCT_COMMAND_NAMES).toContain(name);
});

test("the local demo server streams the reply matching the surface", async () => {
	const server = startDemo("gui");
	try {
		const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "offline" }),
		});
		const body = await response.text();
		expect(body).toContain("离线演示已运行");
		expect(body).toContain("/help");
		expect(body).not.toContain("/agent");
	} finally {
		server.stop(true);
	}
});
