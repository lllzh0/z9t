import { expect, test } from "bun:test";
import {
	escapeHtml,
	MAX_HIGHLIGHT_LENGTH,
	MAX_HIGHLIGHT_LINE_LENGTH,
	renderMarkdown,
	renderStreamingMarkdown,
	splitStreamingMarkdown,
} from "../src/markdown";

function codeTextContent(html: string): string {
	const start = html.indexOf("<code");
	const innerStart = html.indexOf(">", start) + 1;
	const inner = html.slice(innerStart, html.lastIndexOf("</code>"));
	return inner
		.replace(/<span class="tok-[^"]*">|<\/span>/g, "")
		.replace(/&#39;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&gt;/g, ">")
		.replace(/&lt;/g, "<")
		.replace(/&amp;/g, "&");
}

function copyTextAttribute(html: string): string | undefined {
	return /data-copy-text="([^"]*)"/.exec(html)?.[1];
}

function highlighted(language: string, source: string): string {
	return renderMarkdown(`\`\`\`${language}\n${source}\n\`\`\``);
}

test("relative Markdown links become controlled workspace previews with a copyable path", () => {
	const html = renderMarkdown(
		"[demo](./demo.md) [space](./my%20file.md) [cjk](<./我的 文件.md>) [heading](./demo.md#usage) [docs](docs/) [web](https://example.com)",
	);
	expect(html).toContain('data-files-preview="demo.md"');
	expect(html).toContain('data-files-preview="my file.md"');
	expect(html).toContain('data-files-preview="我的 文件.md"');
	expect(html).toContain('data-files-preview="docs"');
	expect(html).toContain('data-copy-path="demo.md"');
	expect(html).toContain('data-files-link="1"');
	expect(html).toContain('href="https://example.com/"');
});

test("links outside the workspace are refused with a reason and keep their path copyable", () => {
	const html = renderMarkdown(
		"[up](../secret.md) [abs](/etc/passwd) [win](C:\\secret.txt) [file](file:///tmp/x.md)",
	);
	expect(html).not.toContain("data-files-preview");
	expect(html).not.toContain("<a ");
	expect(html).toContain("仅支持工作区内相对路径");
	expect(html).toContain("路径超出工作区");
	expect(html).toContain('data-copy-path="../secret.md"');
	expect(html).toContain('data-copy-path="/etc/passwd"');
	expect(html).toContain("data-copy-path=");
});

test("unsafe protocols stay inert while ordinary labels remain readable", () => {
	const html = renderMarkdown("[js](javascript:alert(1)) [anchor](#section)");
	expect(html).not.toContain("<a ");
	expect(html).not.toContain("data-files-preview");
	expect(html).toContain("js anchor");
});

test("Windows drive-letter targets are visibly refused, not dropped as unknown schemes", () => {
	const html = renderMarkdown("[back](C:\\secret.txt) [slash](C:/secret.txt)");
	expect(html).not.toContain("data-files-preview");
	expect(html.match(/<span class="file-link-refused"/g)).toHaveLength(2);
	expect(html).toContain('data-copy-path="C:\\secret.txt"');
	expect(html).toContain('data-copy-path="C:/secret.txt"');
	expect(html).toContain("back<span");
	expect(html).toContain(" slash<span");
});

test("streaming split keeps an unclosed fence in the pending tail", () => {
	expect(splitStreamingMarkdown("intro\n\n```ts\nconst a = 1;\n```\n\nend")).toEqual({
		stable: "intro\n\n```ts\nconst a = 1;\n```\n\nend",
		pending: "",
	});
	expect(splitStreamingMarkdown("intro\n\n```ts\nconst a = 1;")).toEqual({
		stable: "intro\n\n",
		pending: "```ts\nconst a = 1;",
	});
	expect(splitStreamingMarkdown("~~~\ncode")).toEqual({ stable: "", pending: "~~~\ncode" });
});

test("completed blocks render during streaming while an unclosed fence stays visible text", () => {
	const partial = renderStreamingMarkdown("## 说明\n\n```ts\nconst answer = 42;");
	expect(partial).toContain("<h2>说明</h2>");
	expect(partial).not.toContain(".code-block");
	expect(partial).not.toContain("data-copy-code");
	expect(partial).not.toContain('class="tok-');
	expect(partial).toContain("data-streaming-tail");
	expect(partial).toContain("```ts");

	const complete = renderStreamingMarkdown("## 说明\n\n```ts\nconst answer = 42;\n```");
	expect(complete).toContain("<h2>说明</h2>");
	expect(complete).toContain('class="code-block"');
	expect(complete).toContain("data-copy-code");
	expect(complete).toContain('class="tok-keyword"');
	expect(complete).not.toContain("data-streaming-tail");
});

test("code content is escaped exactly and copies back the full text", () => {
	const source = 'const tag = "<script>&";\nconst text = "中文";\n';
	const html = renderMarkdown(`\`\`\`ts\n${source}\`\`\``);
	const code = source.slice(0, -1);
	expect(html).toContain("&lt;script&gt;&amp;");
	expect(html).not.toContain("<script>");
	expect(copyTextAttribute(html)).toBe(escapeHtml(code));
	expect(codeTextContent(html)).toBe(code);
	expect(html).toContain('class="tok-keyword"');
	expect(html).toContain('class="tok-string"');
});

test("common languages render token classes while preserving the original source", () => {
	const samples: [string, string, string[]][] = [
		["ts", '// note\nclass Box {}\nfunction add(a: number) { return "hi" + 42; }', ["tok-comment", "tok-keyword", "tok-function", "tok-type", "tok-string", "tok-number"]],
		["tsx", 'const el = <div title="x">ok</div>;', ["tok-keyword", "tok-string"]],
		["js", "// note\nconst add = (a) => a + 1;", ["tok-comment", "tok-keyword", "tok-number"]],
		["jsx", 'export const view = <span>hi</span>;', ["tok-keyword"]],
		["json", '{"name": "z9t", "count": 3, "ok": true}', ["tok-property", "tok-string", "tok-number", "tok-keyword"]],
		["python", '# note\ndef greet(name):\n    return "hi" + str(3)', ["tok-comment", "tok-keyword", "tok-function", "tok-string", "tok-number"]],
		["bash", '# note\nif [ -n "$HOME" ]; then echo $HOME; echo "ok"; fi', ["tok-comment", "tok-keyword", "tok-variable", "tok-string"]],
		["shell", 'for f in $@; do echo "ok"; done', ["tok-keyword", "tok-variable", "tok-string"]],
		["html", '<!-- note --><div class="box">text</div>', ["tok-comment", "tok-tag", "tok-attr", "tok-string"]],
		["css", "/* note */ .box { color: #fff; width: 10px; }", ["tok-comment", "tok-type", "tok-property", "tok-number"]],
		["markdown", "# Title\n> quote\n**bold** [link](https://example.com) `code`", ["tok-heading", "tok-comment", "tok-keyword", "tok-link", "tok-string"]],
	];
	for (const [language, source, classes] of samples) {
		const html = highlighted(language, source);
		expect(html).toContain(`data-language="${language}"`);
		expect(html).toContain('class="code-block"');
		expect(html).toContain("data-copy-code");
		expect(codeTextContent(html)).toBe(source);
		expect(copyTextAttribute(html)).toBe(escapeHtml(source));
		for (const className of classes) expect(html).toContain(`class="${className}"`);
	}
});

test("unknown languages and oversized code blocks fall back to escaped plain text", () => {
	const source = 'const tag = "<script>&";\nconst text = "中文";\n';
	const unknown = highlighted("unknown-lang", source);
	expect(unknown).not.toContain('class="tok-');
	expect(unknown).toContain("const tag = &quot;&lt;script&gt;&amp;&quot;;");
	expect(unknown).toContain("const text = &quot;中文&quot;;");
	expect(unknown).not.toContain("<script>");
	expect(copyTextAttribute(unknown)).toBe(escapeHtml(source));
	expect(codeTextContent(unknown)).toBe(source);

	const plain = renderMarkdown(`\`\`\`\n${source}\`\`\``);
	expect(plain).not.toContain('class="tok-');
	expect(copyTextAttribute(plain)).toBe(escapeHtml(source.slice(0, -1)));

	const hugeSource = `const huge = "${"a".repeat(MAX_HIGHLIGHT_LENGTH)}";`;
	const huge = highlighted("ts", hugeSource);
	expect(hugeSource.length).toBeGreaterThan(MAX_HIGHLIGHT_LENGTH);
	expect(huge).not.toContain('class="tok-');
	expect(copyTextAttribute(huge)).toBe(escapeHtml(hugeSource));
	expect(codeTextContent(huge)).toBe(hugeSource);
});

test("enormous single lines fall back while long multi-line blocks still highlight", () => {
	const hugeLine = "a".repeat(MAX_HIGHLIGHT_LINE_LENGTH + 1);
	const fallback = highlighted("css", hugeLine);
	expect(fallback).not.toContain('class="tok-');
	expect(copyTextAttribute(fallback)).toBe(escapeHtml(hugeLine));
	expect(codeTextContent(fallback)).toBe(hugeLine);

	const normalBlock = Array.from({ length: 1_000 }, (_, index) => `const value${index} = fn(${index});`).join(
		"\n",
	);
	expect(normalBlock.length).toBeGreaterThan(20_000);
	expect(normalBlock.length).toBeLessThan(MAX_HIGHLIGHT_LENGTH);
	const highlightedBlock = highlighted("ts", normalBlock);
	expect(highlightedBlock).toContain('class="tok-keyword"');
	expect(highlightedBlock).toContain('class="tok-number"');
	expect(highlightedBlock).toContain('class="tok-function"');
	expect(codeTextContent(highlightedBlock)).toBe(normalBlock);

	const tokenizedLine = "a:1;".repeat(7_500);
	expect(tokenizedLine).toHaveLength(30_000);
	const tokenizedStarted = performance.now();
	const tokenized = highlighted("css", tokenizedLine);
	expect(performance.now() - tokenizedStarted).toBeLessThan(1_000);
	expect(tokenized).toContain('class="tok-property"');
	expect(tokenized).toContain('class="tok-number"');
	expect(codeTextContent(tokenized)).toBe(tokenizedLine);
	expect(copyTextAttribute(tokenized)).toBe(escapeHtml(tokenizedLine));

	const hugeMultiline = Array.from({ length: 8_000 }, () => "const a = 1;").join("\n");
	expect(hugeMultiline.length).toBeGreaterThan(MAX_HIGHLIGHT_LENGTH);
	const capped = highlighted("js", hugeMultiline);
	expect(capped).not.toContain('class="tok-');
	expect(copyTextAttribute(capped)).toBe(escapeHtml(hugeMultiline));
});

test("adversarial long inputs finish in linear time and preserve the source", () => {
	const cases: [string, string][] = [
		["css", "-".repeat(50_000)],
		["css", "a".repeat(50_000)],
		["css", "-".repeat(30_000)],
		["css", "a".repeat(30_000)],
		["css", "a-".repeat(15_000)],
		["markdown", "[".repeat(50_000)],
		["markdown", "[".repeat(30_000)],
		["markdown", "\n".repeat(50_000)],
		["markdown", "\n".repeat(99_000)],
		["js", "a".repeat(30_000)],
		["js", "$".repeat(30_000)],
		["js", "/*a".repeat(5_000)],
		["json", "/*a".repeat(5_000)],
		["html", "a-".repeat(15_000)],
		["html", "<!--".repeat(7_500)],
		["html", "<!DOCTYPE".repeat(2_000)],
		["bash", "${".repeat(15_000)],
	];
	for (const [language, source] of cases) {
		const started = performance.now();
		const html = highlighted(language, source);
		const elapsed = performance.now() - started;
		expect(elapsed).toBeLessThan(1_000);
		expect(copyTextAttribute(html)).toBe(escapeHtml(source));
		expect(codeTextContent(html)).toBe(source);
		expect(html).not.toContain("<script");
	}

	const linkCases: [string, number, number][] = [
		["[x](", 7_500, 30_000],
		["[x](", 10_000, 40_000],
		["[](", 13_000, 39_000],
	];
	for (const [pattern, repeats, length] of linkCases) {
		const source = pattern.repeat(repeats);
		expect(source).toHaveLength(length);
		const started = performance.now();
		const html = highlighted("markdown", source);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(html).not.toContain('class="tok-link"');
		expect(copyTextAttribute(html)).toBe(escapeHtml(source));
		expect(codeTextContent(html)).toBe(source);
	}
	const validLink = highlighted("markdown", "[x](y)");
	expect(validLink).toContain('<span class="tok-link">[x](y)</span>');
	expect(codeTextContent(validLink)).toBe("[x](y)");

	const bashVariable = highlighted("bash", "${VAR:-$OTHER}");
	expect(bashVariable).toContain('<span class="tok-variable">${VAR:-$OTHER}</span>');
	expect(codeTextContent(bashVariable)).toBe("${VAR:-$OTHER}");
});

test("highlighted code escapes markup and preserves long lines for copying", () => {
	const injected = 'const tag = "</code></pre><img src=x onerror=alert(1)>";';
	const html = highlighted("ts", injected);
	expect(html).not.toContain("<img");
	expect(html).not.toContain("</code></pre><img");
	expect(html).toContain("&lt;/code&gt;&lt;/pre&gt;&lt;img");
	expect(codeTextContent(html)).toBe(injected);

	const longLine = `const long = "${"字".repeat(20_000)}";`;
	const longHtml = highlighted("ts", longLine);
	expect(codeTextContent(longHtml)).toBe(longLine);
	expect(copyTextAttribute(longHtml)).toBe(escapeHtml(longLine));
});

test("tables and long lines reflow incrementally without dropping rows", () => {
	const header = "| 名称 | 值 |\n| --- | --- |\n| 一 | 1 |";
	const oneRow = renderStreamingMarkdown(header);
	expect(oneRow).toContain("<table>");
	expect(oneRow.match(/<tr>/g)).toHaveLength(2);
	const twoRows = renderStreamingMarkdown(`${header}\n| 二 | 2 |`);
	expect(twoRows.match(/<tr>/g)).toHaveLength(3);
	expect(twoRows).toContain("二");

	const long = "很长的一行".repeat(4_000);
	const rendered = renderStreamingMarkdown(long);
	expect(rendered).toContain(long);
});

test("unknown fence names inherited from Object preserve prose and copy controls", () => {
	for (const lang of ["constructor", "__proto__"]) {
		const html = renderMarkdown("**head**\n\n~~~" + lang + "\nabc\n~~~");
		expect(html).toContain("<strong>head</strong>");
		expect(html).toContain("data-copy-code");
		expect(codeTextContent(html)).toBe("abc");
	}
});
