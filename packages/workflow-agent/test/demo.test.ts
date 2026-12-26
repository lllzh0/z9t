import { expect, test } from "bun:test";
import { splitAnswer, uiCardText, type UiNode } from "@z9t/workflow-ui-protocol";
import { WORKBENCH_COMMANDS } from "../../workflow-web/src/slash-commands";
import { DEMO_INTELLIGENT_UI_TRIGGER, demoReplyFor, scriptedDemoChunks, startDemo } from "../src/runtime/demo";
import { PRODUCT_COMMAND_NAMES } from "../src/tui/commands";

function recommendedCommands(reply: string): string[] {
	return [...reply.matchAll(/\/([a-z0-9_-]+)/gi)].map(match => match[1]!.toLowerCase());
}

interface StreamFrame {
	choices?: { delta?: { content?: string } }[];
}

function streamedAssistantText(body: string): string {
	const frames = body
		.split("\n\n")
		.filter(line => line.startsWith("data: {"))
		.map(line => JSON.parse(line.slice("data: ".length)) as StreamFrame);
	return frames.map(frame => frame.choices?.[0]?.delta?.content ?? "").join("");
}

function findNode(nodes: readonly UiNode[], type: UiNode["type"]): UiNode | undefined {
	for (const node of nodes) {
		if (node.type === type) return node;
		if (node.type === "stack" || node.type === "row" || node.type === "grid") {
			const nested = findNode(node.children, type);
			if (nested) return nested;
		} else if (node.type === "tabs") {
			for (const tab of node.tabs) {
				const nested = findNode(tab.children, type);
				if (nested) return nested;
			}
		} else if (node.type === "collapse") {
			const nested = findNode(node.children, type);
			if (nested) return nested;
		}
	}
	return undefined;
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

test("the GUI demo streams a card answer accepted by the production parser and calculator", async () => {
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
		const streamed = streamedAssistantText(await response.text());
		expect(streamed).toBe(scriptedDemoChunks().join(""));

		const blocks = splitAnswer(streamed, { streaming: false, truncated: false, shownOffset: 0 });
		expect(
			blocks.some(block => block.kind === "invalid" || block.kind === "pending" || block.kind === "partial"),
		).toBe(false);
		const cardBlocks = blocks.filter(block => block.kind === "card");
		expect(cardBlocks).toHaveLength(1);
		const card = cardBlocks[0]!.card;
		expect(card.type).toBe("stack");
		if (card.type !== "stack") throw new Error("demo card root must be stack");

		const slider = findNode(card.children, "slider");
		expect(slider?.type).toBe("slider");
		if (!slider || slider.type !== "slider") throw new Error("demo card will make no calculation possible");
		expect(slider.bind).toBe("requests");
		expect(card.state?.[slider.bind]).toBe(1000);

		const metric = findNode(card.children, "metric");
		expect(metric?.type).toBe("metric");
		if (!metric || metric.type !== "metric") throw new Error("demo card is missing its calculated metric");
		if (typeof metric.value !== "object" || !("expr" in metric.value)) throw new Error("metric must be calculated");
		expect(metric.value.expr).toContain(slider.bind);
		const initial = uiCardText(card).split("\n");
		expect(initial).toContain(`${metric.label}：20 USD`);
		const trial = uiCardText(card, { requests: 5000 }).split("\n");
		expect(trial).toContain(`${slider.label}：5,000`);
		expect(trial).toContain(`${metric.label}：100 USD`);

		// The terminal demo never activates a card fixture.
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
			const terminalStream = streamedAssistantText(await plain.text());
			const terminalBlocks = splitAnswer(terminalStream, {
				streaming: false,
				truncated: false,
				shownOffset: 0,
			});
			expect(terminalBlocks.every(entry => entry.kind === "markdown")).toBe(true);
			expect(recommendedCommands(terminalStream)).toContain("agent");
			expect(terminalStream).toBe(demoReplyFor("tui"));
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
