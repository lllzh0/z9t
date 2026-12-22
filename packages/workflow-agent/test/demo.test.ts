import { expect, test } from "bun:test";
import { WORKBENCH_COMMANDS } from "../../workflow-web/src/slash-commands";
import { DEMO_INTELLIGENT_UI_TRIGGER, demoReplyFor, scriptedDemoChunks, startDemo } from "../src/runtime/demo";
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

test("the GUI demo streams the scripted card answer for its repeatable trigger", async () => {
	const server = startDemo("gui");
	try {
		const response = await fetch(`http://127.0.0.1:${server.port}/v1/chat/completions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				model: "offline",
				messages: [{ role: "user", content: DEMO_INTELLIGENT_UI_TRIGGER }],
			}),
		});
		const body = await response.text();
		const frames = body
			.split("\n\n")
			.filter(line => line.startsWith("data: {"))
			.map(line => JSON.parse(line.slice("data: ".length)) as { choices?: { delta?: { content?: string } }[] });
		expect(frames.length).toBeGreaterThan(3);
		const streamed = frames.map(frame => frame.choices?.[0]?.delta?.content ?? "").join("");
		expect(streamed).toContain("```z9t-ui");
		expect(streamed).toContain('"type": "stack"');
		expect(streamed).toContain("预计费用");
		const chunks = scriptedDemoChunks();
		expect(chunks.join("")).toContain("按每次 0.02 美元计算");
		expect(chunks.length).toBeGreaterThan(2);
		// The terminal demo never activates the card fixture.
		const terminal = startDemo("tui");
		try {
			const plain = await fetch(`http://127.0.0.1:${terminal.port}/v1/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "offline",
					messages: [{ role: "user", content: DEMO_INTELLIGENT_UI_TRIGGER }],
				}),
			});
			expect(await plain.text()).not.toContain("```z9t-ui");
		} finally {
			terminal.stop(true);
		}
	} finally {
		server.stop(true);
	}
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
