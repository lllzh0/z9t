import { expect, test } from "bun:test";
import { renderMarkdown, renderStreamingMarkdown, splitStreamingMarkdown } from "../src/markdown";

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
	expect(partial).toContain("data-streaming-tail");
	expect(partial).toContain("```ts");

	const complete = renderStreamingMarkdown("## 说明\n\n```ts\nconst answer = 42;\n```");
	expect(complete).toContain("<h2>说明</h2>");
	expect(complete).toContain('class="code-block"');
	expect(complete).toContain("data-copy-code");
	expect(complete).not.toContain("data-streaming-tail");
});

test("code content is escaped exactly and copies back the full text", () => {
	const source = 'const tag = "<script>&";\nconst text = "中文";\n';
	const html = renderMarkdown(`\`\`\`ts\n${source}\`\`\``);
	expect(html).toContain("&lt;script&gt;&amp;");
	expect(html).toContain("const tag = &quot;&lt;script&gt;&amp;&quot;;");
	expect(html).toContain("const text = &quot;中文&quot;;");
	expect(html).not.toContain("<script>");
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
