import { afterEach, describe, expect, test } from "bun:test";
import {
	clearIntelligentUiAnswerCache,
	forgetIntelligentUiAnswer,
	intelligentUiKeyPrefix,
	intelligentUiSignature,
	pruneIntelligentUiAnswerCache,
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

afterEach(() => clearIntelligentUiAnswerCache());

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

	test("nested-list examples never briefly activate while streaming per character", () => {
		const text = `- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {"v":1,"type":"text","text":"只是代码示例"}\n  \`\`\`\n`;
		for (let length = 1; length <= text.length; length++) {
			const slice = text.slice(0, length);
			const result = renderAssistantAnswer(slice, { ...base, ...scope("nested"), streaming: true });
			expect(result.cardAnswer).toBe(false);
			expect(result.mountBlocks).toEqual([]);
		}
		const complete = renderAssistantAnswer(text, { ...base, ...scope("nested") });
		expect(complete.cardAnswer).toBe(false);
		expect(complete.html).toContain("z9t-ui");
	});

	for (const [context, prefix, indent, expected, inList] of [
		["a lazy list continuation", "- 父项\n换行\n\n", "  ", [], false],
		["a tab-separated list marker", "-\t示例\n\n", "  ", [], true],
		["a continued list heading", "  -\t# 标题\n 续行\n\n", "   ", [], true],
		["a list marker with wide padding", "-     示例\n\n", "  ", [], true],
		["an inline HTML break in a paragraph", "段落\n<br>\n", "", ["card"], false],
	] as const) {
		test(`streaming and complete fences agree after ${context} (F07)`, () => {
			const body = ["```z9t-ui", '{"v":1,"type":"text","text":"示例"}', "```", ""];
			const text = prefix + body.map(line => (line ? indent + line : "")).join("\n");
			const options = { ...base, ...scope(context) };
			for (let length = 1; length <= text.length; length++) {
				const slice = text.slice(0, length);
				const streamed = renderAssistantAnswer(slice, { ...options, streaming: true });
				if (indent) expect(streamed.mountBlocks).toEqual([]);
				const fresh = renderAssistantAnswer(slice, { ...options, entryId: "fresh", streaming: true });
				expect(streamed.mountBlocks.map(b => b.kind)).toEqual(fresh.mountBlocks.map(b => b.kind));
				forgetIntelligentUiAnswer({ ...options, entryId: "fresh" });
			}
			const result = renderAssistantAnswer(text, options);
			expect(result.mountBlocks.map(block => block.kind)).toEqual([...expected]);
			if (indent) expect(result.html).toBe(renderMarkdown(text));
			if (inList) expect(result.html).toMatch(/<li>[\s\S]*?data-copy-code[\s\S]*?<\/li>/u);
		});
	}

	test("preview truncation boundaries stay pending until the real full message is loaded", () => {
		const fence = "```";
		const card = [fence + "z9t-ui", '{"v":1,"type":"text","text":"测试"}', fence].join("\n");
		const full = "a".repeat(7999 - card.length) + "\n" + card + "x";
		const visible = full.slice(0, 8000);
		const scopeId = scope("boundary-entry");
		const truncated = renderAssistantAnswer(visible, { ...base, ...scopeId, truncated: true });
		expect(truncated.mountBlocks.map(block => block.kind)).toEqual(["pending"]);
		expect(truncated.html).not.toContain('"v":1');
		const invalid = renderAssistantAnswer(full, { ...base, ...scopeId });
		expect(invalid.mountBlocks.map(block => block.kind)).toEqual(["invalid"]);
		const completed = renderAssistantAnswer(full.slice(0, -1) + "\n" + "后续正文", { ...base, ...scopeId });
		expect(completed.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(completed.html).toContain("后续正文");
		// A complete untruncated block without a trailing newline still mounts.
		const noNewline = renderAssistantAnswer([fence + "z9t-ui", '{"v":1,"type":"text","text":"x"}', fence].join("\n"), {
			...base,
			...scope("no-newline"),
		});
		expect(noNewline.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		// A complete card before the cutoff remains usable.
		const early = `\`\`\`z9t-ui\n{"v":1,"type":"text","text":"早"}\n\`\`\`\n`;
		const long = `${early}${"b".repeat(8000 - early.length - 30)}\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"晚"}\n\`\`\``;
		const cut = renderAssistantAnswer(long.slice(0, 8000), { ...base, ...scope("early"), truncated: true });
		expect(cut.mountBlocks.map(block => block.kind)).toEqual(["card", "pending"]);
		// Cutting inside the opener, at a surrogate pair, or mid-closing line never activates.
		const openerCut = `${"前".repeat(7990)}\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"测试"}\n\`\`\``;
		const opener = renderAssistantAnswer(openerCut.slice(0, 8000), { ...base, ...scope("opener"), truncated: true });
		expect(opener.mountBlocks.some(block => block.kind === "card")).toBe(false);
		const surrogate = `\`\`\`z9t-ui\n{"v":1,"type":"text","text":"😀😀"}\n\`\`\`\n`;
		const split = surrogate.indexOf("😀") + 1;
		const emojiScope = scope("surrogate");
		const partial = renderAssistantAnswer(surrogate.slice(0, split), { ...base, ...emojiScope, truncated: true });
		expect(partial.mountBlocks.map(block => block.kind)).toEqual(["pending"]);
		const recovered = renderAssistantAnswer(surrogate, { ...base, ...emojiScope });
		expect(recovered.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(recovered.mountBlocks[0]!.card).toMatchObject({ type: "text", text: "😀😀" });
	});

	test("incremental parsing reuses closed cards across plain-text appends and reparses rewrites", () => {
		const s = scope("incremental-entry");
		const cardJson = '{"v":1,"type":"text","text":"旧值"}';
		const intro = "结论。\n\n";
		let text = `${intro}\`\`\`z9t-ui\n${cardJson}\n\`\`\`\n`;
		let parses = 0;
		const render = (value: string, streaming = true) =>
			renderAssistantAnswer(value, { ...base, ...s, streaming, onCardParse: () => parses++ });
		const first = render(text);
		expect(first.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(parses).toBe(1);
		// Identical snapshots do not reparse.
		render(text);
		expect(parses).toBe(1);
		for (let index = 0; index < 100; index++) {
			text += `尾文 ${index}。`;
			const result = render(text);
			expect(result.mountBlocks.map(block => block.kind)).toEqual(["card"]);
			expect(result.html).toContain(`尾文 ${index}。`);
		}
		expect(parses).toBe(1);
		const rewritten = text.replace("旧值", "新值");
		const updated = render(rewritten);
		expect(updated.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(JSON.stringify(updated.mountBlocks[0]?.card)).toContain("新值");
		expect(parses).toBe(2);
		// End-of-stream re-confirms the tail without re-parsing the stable card.
		render(rewritten, false);
		expect(parses).toBe(2);
		// Cache clears with the message/scope.
		clearIntelligentUiAnswerCache();
		parses = 0;
		render(text);
		expect(parses).toBe(1);
	});

	test("incremental parsing keeps CRLF cards stable across plain-text appends", () => {
		const s = scope("incremental-crlf");
		const cardJson = '{"v":1,"type":"text","text":"CRLF"}';
		let text = `结论。\r\n\r\n\`\`\`z9t-ui\r\n${cardJson}\r\n\`\`\`\r\n`;
		let parses = 0;
		const render = (value: string) =>
			renderAssistantAnswer(value, { ...base, ...s, streaming: true, onCardParse: () => parses++ });
		const first = render(text);
		expect(first.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(parses).toBe(1);
		for (let index = 0; index < 100; index++) {
			text += `尾文 ${index}。\r\n`;
			const result = render(text);
			expect(result.mountBlocks.map(block => block.kind)).toEqual(["card"]);
			expect(result.html).toContain(`尾文 ${index}。`);
		}
		expect(parses).toBe(1);
	});

	test("incremental parsing re-confirms recovered block kinds when stream/truncation changes", () => {
		const s = scope("incremental-recovered");
		const text = `\`\`\`z9t-ui\nbroken\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"x"}\n\`\`\`\n`;
		const streaming = renderAssistantAnswer(text, { ...base, ...s, streaming: true });
		expect(streaming.mountBlocks.map(block => block.kind)).toEqual(["partial", "card"]);
		const final = renderAssistantAnswer(text, { ...base, ...s, streaming: false });
		expect(final.mountBlocks.map(block => block.kind)).toEqual(["invalid", "card"]);
		expect(final.html).toContain('data-zui-mount="invalid"');
		const truncated = renderAssistantAnswer(text, { ...base, ...s, streaming: false, truncated: true });
		expect(truncated.mountBlocks.map(block => block.kind)).toEqual(["pending", "card"]);
		expect(truncated.html).toContain('data-zui-mount="pending"');
		const streamingAgain = renderAssistantAnswer(text, { ...base, ...s, streaming: true, truncated: false });
		expect(streamingAgain.mountBlocks.map(block => block.kind)).toEqual(["partial", "card"]);
	});

	test("answer cache prunes removed scopes, forgets entries and evicts the oldest scope", () => {
		const card = `\`\`\`z9t-ui\n{"v":1,"type":"text","text":"缓存"}\n\`\`\`\n`;
		const firstScope = scope("prune-1");
		const secondScope = scope("prune-2");
		let parses = 0;
		const render = (target: AnswerScope) =>
			renderAssistantAnswer(card, { ...base, ...target, onCardParse: () => parses++ });
		render(firstScope);
		render(secondScope);
		expect(parses).toBe(2);
		pruneIntelligentUiAnswerCache(new Set([intelligentUiKeyPrefix(firstScope)]));
		parses = 0;
		render(firstScope);
		expect(parses).toBe(0);
		render(secondScope);
		expect(parses).toBe(1);
		forgetIntelligentUiAnswer(secondScope);
		parses = 0;
		render(secondScope);
		expect(parses).toBe(1);

		clearIntelligentUiAnswerCache();
		const scopes = Array.from({ length: 129 }, (_, index) => scope(`evict-${index}`));
		for (const target of scopes.slice(0, 128)) renderAssistantAnswer(card, { ...base, ...target });
		render(scopes[0]!);
		render(scopes[128]!);
		parses = 0;
		render(scopes[0]!);
		expect(parses).toBe(0);
		render(scopes[1]!);
		expect(parses).toBe(1);
		parses = 0;
		render(scopes.at(-1)!);
		expect(parses).toBe(0);
	});

	test("incremental rendering matches full rendering after nested-list rollback and fence rewrite", () => {
		const listPrefix = `- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {"v":1,"type":"text","text":"示例"}\n  \`\`\`\n`;
		const listStep1 = `${listPrefix}\`\`\`z9t-ui\nbroken\n`;
		const listStep2 = `${listPrefix}  - 续子项\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"卡片"}\n\`\`\`\n`;
		const listScope = scope("incremental-list-rewrite");
		renderAssistantAnswer(listStep1, { ...base, ...listScope, streaming: true });
		const listIncremental = renderAssistantAnswer(listStep2, { ...base, ...listScope, streaming: true });
		clearIntelligentUiAnswerCache();
		const listFull = renderAssistantAnswer(listStep2, { ...base, ...listScope, streaming: true });
		expect(listIncremental.html).toBe(listFull.html);
		expect(listIncremental.mountBlocks.map(block => block.kind)).toEqual(listFull.mountBlocks.map(block => block.kind));
		expect(listIncremental.html).toContain("续子项");

		const fenceStep1 = "```\n```\n~~~\n~~~\n```z9t-ui\nbroken\n";
		const fenceStep2 = "```\n```\n~~~\n~~~\n```z9t-ui";
		const fenceScope = scope("incremental-fence-rewrite");
		renderAssistantAnswer(fenceStep1, { ...base, ...fenceScope, streaming: true });
		const fenceIncremental = renderAssistantAnswer(fenceStep2, { ...base, ...fenceScope, streaming: true });
		clearIntelligentUiAnswerCache();
		const fenceFull = renderAssistantAnswer(fenceStep2, { ...base, ...fenceScope, streaming: true });
		expect(fenceIncremental.html).toBe(fenceFull.html);
		expect(fenceIncremental.cardAnswer).toBe(false);
	});

	test("incremental parsing preserves prefix reference definitions, lists and outer fences", () => {
		const s = scope("incremental-context");
		const example = `\`\`\`\`markdown\n\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n\`\`\`\`\n\n`;
		let text = `[docs]: https://example.com/ref\n\n${example}\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n\n参考[文档][docs]。\n`;
		const first = renderAssistantAnswer(text, { ...base, ...s, streaming: true });
		expect(first.mountBlocks.map(block => block.kind)).toEqual(["card"]);
		expect(first.html).toMatch(/<a href="https:\/\/example\.com\/ref"[^>]*>文档<\/a>/);
		for (let index = 0; index < 20; index++) {
			text += `尾文 ${index}。\n`;
			const result = renderAssistantAnswer(text, { ...base, ...s, streaming: true });
			expect(result.mountBlocks.map(block => block.kind)).toEqual(["card"]);
			expect(result.html).toMatch(/<a href="https:\/\/example\.com\/ref"[^>]*>文档<\/a>/);
			expect(result.html).toContain(`尾文 ${index}。`);
		}
		// A list opened in the prefix keeps a following example out of card activation.
		const listPrefix = "- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {\"v\":1,\"type\":\"text\",\"text\":\"示例\"}\n  \`\`\`\n\n";
		const listScope = scope("incremental-list");
		for (let index = 0; index < 10; index++) {
			const result = renderAssistantAnswer(listPrefix + `尾文 ${index}。\n`, {
				...base,
				...listScope,
				streaming: true,
			});
			expect(result.cardAnswer).toBe(false);
			expect(result.mountBlocks).toEqual([]);
		}
	});

	test("reference-style links keep working across a card boundary", () => {
		const text = `参考[文档][docs]里的试算。\n\n\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n\n[docs]: https://example.com/reference\n`;
		const result = renderAssistantAnswer(text, { ...base, ...scope() });
		expect(result.cardAnswer).toBe(true);
		expect(result.html).toMatch(/<a href="https:\/\/example\.com\/reference"[^>]*>文档<\/a>/);
		expect(result.html).toContain("zui-mount");
	});
});
