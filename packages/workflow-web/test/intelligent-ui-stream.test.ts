import { describe, expect, test } from "bun:test";
import {
	intelligentUiKeyPrefix,
	intelligentUiSignature,
	renderAssistantAnswer,
	type AnswerScope,
} from "../src/intelligent-ui/answer";
import { renderMarkdown, renderStreamingMarkdown } from "../src/markdown";

const sampleA = `{
  "v": 1,
  "type": "stack",
  "title": "月费用试算",
  "state": { "requests": 1000, "price": 0.02, "months": 1 },
  "children": [
    { "type": "slider", "label": "每月请求次数", "bind": "requests", "min": 100, "max": 10000, "step": 100 },
    { "type": "metric", "label": "预计费用", "unit": "USD", "value": { "expr": "round(requests * price * months, 2)" } }
  ]
}`;

const sampleB = `{
  "v": 1, "type": "grid", "title": "项目进度示例",
  "children": [
    { "type": "metric", "label": "完成率", "value": 75, "unit": "%" }
  ]
}`;

function scope(entryId = "1:text:0", surface: AnswerScope["surface"] = "main"): AnswerScope {
	return { projectId: "project-1", presetId: "legacy", sessionId: "session-1", surface, entryId };
}

const base = { streaming: false, truncated: false, shownOffset: 0 } as const;

describe("renderAssistantAnswer", () => {
	test("leaves ordinary Markdown on the original rendering path", () => {
		const text = "## 标题\n\n普通段落与 `code`。\n\n```ts\nconst a = 1;\n```\n";
		for (const streaming of [false, true]) {
			const result = renderAssistantAnswer(text, { ...base, ...scope(), streaming });
			expect(result.cardAnswer).toBe(false);
			expect(result.mountBlocks).toEqual([]);
			expect(result.html).toBe(streaming ? renderStreamingMarkdown(text) : renderMarkdown(text));
		}
		const table = "| 列 | 值 |\n| --- | --- |\n| a | 1 |\n";
		expect(renderAssistantAnswer(table, { ...base, ...scope() }).html).toBe(renderMarkdown(table));
	});

	test("turns a top-level fence into a host placeholder keyed by scope and block start", () => {
		const text = `按每次 0.02 美元计算，每月 1,000 次约为 20 美元。\n\n\`\`\`z9t-ui\n${sampleA}\n\`\`\`\n\n这里按固定单价估算。`;
		const result = renderAssistantAnswer(text, { ...base, ...scope() });
		expect(result.cardAnswer).toBe(true);
		expect(result.mountBlocks).toHaveLength(1);
		const mount = result.mountBlocks[0]!;
		expect(mount.kind).toBe("card");
		expect(mount.card?.type).toBe("stack");
		expect(mount.key).toBe(`${intelligentUiKeyPrefix(scope())}${text.indexOf("```z9t-ui")}`);
		expect(result.html).toContain(`data-zui-mount="card"`);
		expect(result.html).toContain("按每次 0.02 美元计算");
		expect(result.html).toContain("这里按固定单价估算。");
		expect(result.html).not.toContain("每月请求次数");
	});

	test("keys isolate project, preset, session, surface and entry", () => {
		const variants: AnswerScope[] = [
			scope(),
			{ ...scope(), projectId: "project-2" },
			{ ...scope(), presetId: "work" },
			{ ...scope(), sessionId: "session-2" },
			{ ...scope(), surface: "preview" },
			{ ...scope(), entryId: "2:text:0" },
		];
		expect(new Set(variants.map(intelligentUiKeyPrefix)).size).toBe(variants.length);
		expect(intelligentUiSignature("card", "x")).not.toBe(intelligentUiSignature("card", "y"));
		expect(intelligentUiSignature("card", "x")).not.toBe(intelligentUiSignature("invalid", "x"));
	});

	test("signatures track content and kind while scope keys separate identical content in different messages", () => {
		const text = `结论。\n\n\`\`\`z9t-ui\n${sampleA}\n\`\`\`\n`;
		const first = renderAssistantAnswer(text, { ...base, ...scope("entry-a") });
		const second = renderAssistantAnswer(text, { ...base, ...scope("entry-b") });
		const firstBlock = first.mountBlocks[0]!;
		const secondBlock = second.mountBlocks[0]!;
		// Identical card content in another message has the same signature but a different mount key.
		expect(firstBlock.sig).toBe(secondBlock.sig);
		expect(firstBlock.key).not.toBe(secondBlock.key);

		// Same block position with changed content: same key, different signature.
		const changed = text.replace('"requests": 1000', '"requests": 2000');
		const changedBlock = renderAssistantAnswer(changed, { ...base, ...scope("entry-a") }).mountBlocks[0]!;
		expect(changedBlock.key).toBe(firstBlock.key);
		expect(changedBlock.sig).not.toBe(firstBlock.sig);

		// Same raw bytes with a different block kind must not share a signature.
		const raw = "```z9t-ui\n{not json}\n```\n";
		expect(intelligentUiSignature("card", raw)).not.toBe(intelligentUiSignature("invalid", raw));
		const invalid = renderAssistantAnswer(`前文\n${raw}`, { ...base, ...scope("entry-invalid") });
		expect(invalid.mountBlocks[0]!.kind).toBe("invalid");
		expect(invalid.mountBlocks[0]!.sig).not.toBe(intelligentUiSignature("card", raw));
	});

	test("per-character streaming never exposes JSON and settles into one usable card", () => {
		const prefix = "结论先说：每月约 20 美元。\n\n";
		const suffix = "\n\n后续正文继续出现。";
		const full = `${prefix}\`\`\`z9t-ui\n${sampleA}\n\`\`\`${suffix}`;
		let sawPartial = false;
		let sawCard = false;
		for (let length = 1; length <= full.length; length++) {
			const slice = full.slice(0, length);
			const result = renderAssistantAnswer(slice, { ...base, ...scope(), streaming: true });
			// Repeated snapshots are idempotent.
			const again = renderAssistantAnswer(slice, { ...base, ...scope(), streaming: true });
			expect(again.html).toBe(result.html);
			expect(result.html).not.toContain('"v": 1');
			expect(result.html).not.toContain('"requests"');
			expect(result.html).not.toContain("每月请求次数");
			if (result.mountBlocks.some(block => block.kind === "partial")) {
				sawPartial = true;
				expect(result.html).toContain("zui-mount");
			}
			if (result.mountBlocks.some(block => block.kind === "card")) {
				sawCard = true;
				expect(result.mountBlocks.filter(block => block.kind === "card")).toHaveLength(1);
				if (slice.includes("后续正文继续出现")) expect(result.html).toContain("后续正文继续出现");
			}
		}
		expect(sawPartial).toBe(true);
		expect(sawCard).toBe(true);
		const complete = renderAssistantAnswer(full, { ...base, ...scope(), streaming: false });
		expect(complete.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(complete.html).toContain("结论先说");
		expect(complete.html).toContain("后续正文继续出现");
	});

	test("truncated slices show a pending placeholder and mid-slices never activate", () => {
		const text = `intro\n\n\`\`\`z9t-ui\n${sampleA}`;
		const truncated = renderAssistantAnswer(text, { ...base, ...scope(), streaming: true, truncated: true });
		expect(truncated.mountBlocks.map(block => block.kind)).toEqual(["pending"]);
		expect(truncated.html).not.toContain('"requests"');
		const mid = renderAssistantAnswer(`\`\`\`z9t-ui\n${sampleA}\n\`\`\`\n`, {
			...base,
			...scope(),
			shownOffset: 250,
		});
		expect(mid.cardAnswer).toBe(false);
		expect(mid.html).not.toContain("zui-mount");
		expect(mid.html).toContain("code-block");
	});

	test("invalid fences and over-budget cards become isolated invalid blocks", () => {
		const invalid = "前文\n```z9t-ui\n{not json}\n```\n后文";
		const result = renderAssistantAnswer(invalid, { ...base, ...scope() });
		expect(result.mountBlocks.map(block => block.kind)).toEqual(["invalid"]);
		expect(result.html).toContain("zui-mount");
		expect(result.html).toContain("后文");
		const cards = Array.from({ length: 5 }, () => `\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n`).join("\n");
		const capped = renderAssistantAnswer(cards, { ...base, ...scope() });
		expect(capped.mountBlocks.map(block => block.kind)).toEqual(["card", "card", "card", "card", "invalid"]);
	});

	test("user-style fences in other containers stay Markdown", () => {
		const samples = [
			`> \`\`\`z9t-ui\n> ${sampleA}\n> \`\`\``,
			`- item\n\n  \`\`\`z9t-ui\n  ${sampleA}\n  \`\`\``,
			`\`\`\`\`markdown\n\`\`\`z9t-ui\n${sampleA}\n\`\`\`\n\`\`\`\``,
		];
		for (const text of samples) {
			const result = renderAssistantAnswer(text, { ...base, ...scope() });
			expect(result.cardAnswer).toBe(false);
			expect(result.mountBlocks).toEqual([]);
		}
	});

	test("a card crossing the 8,000-character preview boundary waits for load-more and mounts once", () => {
		const padding = "前".repeat(7_900);
		const full = `${padding}\n\n\`\`\`z9t-ui\n${sampleA}\n\`\`\`\n`;
		const cut = 8_000;
		const truncatedSlice = `${full.slice(0, cut)}\n…（已截断）`;
		const partial = renderAssistantAnswer(truncatedSlice, {
			streaming: false,
			truncated: true,
			shownOffset: 0,
			...scope("long-entry"),
		});
		expect(partial.mountBlocks.map(block => block.kind)).toEqual(["pending"]);
		expect(partial.html).not.toContain('"requests"');
		// Loading the rest from the start parses one complete card exactly once.
		const complete = renderAssistantAnswer(full, {
			streaming: false,
			truncated: false,
			shownOffset: 0,
			...scope("long-entry"),
		});
		expect(complete.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		// A slice starting in the middle never guesses fence context.
		const middle = renderAssistantAnswer(full.slice(cut), {
			streaming: false,
			truncated: true,
			shownOffset: cut,
			...scope("long-entry"),
		});
		expect(middle.cardAnswer).toBe(false);
		expect(middle.mountBlocks).toEqual([]);
	});

	test("reference-style links keep working across a card boundary", () => {
		const text = `参考[文档][docs]里的试算。\n\n\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n\n[docs]: https://example.com/reference\n`;
		const result = renderAssistantAnswer(text, { ...base, ...scope() });
		expect(result.cardAnswer).toBe(true);
		expect(result.html).toMatch(/<a href="https:\/\/example\.com\/reference"[^>]*>文档<\/a>/);
		expect(result.html).toContain("zui-mount");
	});
});


