import { beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { projectIntelligentUiText } from "@z9t/workflow-ui-protocol";
import type { ProductSessionInfo } from "../src/runtime/sessions";
import { historyHeader, sessionPreview } from "../src/tui/ink-shell";

beforeAll(() => {
	initTheme();
});

const card = (value: number) =>
	`\`\`\`z9t-ui\n{"v":1,"type":"metric","label":"件数","value":${value}}\n\`\`\``;

function assistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

test("Ink history header keeps user-written protocol out of stats projection", () => {
	const userText = `${card(12)}\n34 人参加`;
	const header = historyHeader({
		messages: [{ role: "user", content: [{ type: "text", text: userText }] }],
		restored: true,
		sessionId: "abcd1234",
		cwd: "/work/project",
		permission: "手动授权",
	});
	expect(header).toContain("已载入历史");
	expect(header).toContain("原任务：");
	expect(header).toContain("```z9t-ui");
	expect(header).toContain('"type":"metric"');
	expect(header).not.toContain("件数：12");
});

test("session previews project only the recent assistant reply and keep user prompts raw", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-ui-preview-"));
	try {
		const timestamp = new Date(0).toISOString();
		const file = path.join(root, "session.jsonl");
		const entries = [
			{ type: "session", version: 3, id: "session", timestamp, cwd: root },
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: `${card(12)}\n34 人参加` }], timestamp: 0 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp,
				message: assistantMessage(`${card(12)}\n34 人参加`),
			},
		];
		await Bun.write(file, entries.map(entry => JSON.stringify(entry)).join("\n"));
		const preview = await sessionPreview({ path: file } as ProductSessionInfo);
		const [questionLine, replyLine] = preview.split("\n");
		expect(questionLine).toContain("最近提问：```z9t-ui");
		expect(questionLine).not.toContain("最近提问：件数：12");
		expect(questionLine).toContain("34 人参加");
		expect(replyLine).toContain("最近回复：件数：12 34 人参加");
		expect(replyLine).not.toContain("件数：1234");
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("classic assistant display separates projected cards from following prose", () => {
	const component = new AssistantMessageComponent();
	component.setAssistantTextTransform(projectIntelligentUiText);
	component.updateContent(assistantMessage(`${card(12)}\n34 人参加`));
	const rendered = Bun.stripANSI(component.render(120).join("\n"));
	expect(rendered).not.toContain("件数：1234");
	const lines = rendered.split("\n").map(line => line.trim());
	expect(lines.some(line => line.includes("件数：12") && !line.includes("34 人参加"))).toBe(true);
	expect(lines.some(line => line.includes("34 人参加") && !line.includes("件数：12"))).toBe(true);
});
