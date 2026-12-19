import { expect, test } from "bun:test";
import { renderWorkspaceFiles } from "../src/workspace-files";

test("keeps preview content inert and preserves relative file actions for special characters", () => {
	const file = 'src/a & "名字".txt';
	const list = renderWorkspaceFiles({
		listing: { path: "src", entries: [{ path: file, name: 'a & "名字".txt', kind: "file" }], truncated: false },
	});
	const html = renderWorkspaceFiles({
		preview: { path: file, size: 28, content: "</pre><script>x()</script>", truncated: false },
	});
	expect(list).toContain('data-files-dir=""');
	expect(list).toContain('data-files-preview="src/a &amp; &quot;名字&quot;.txt"');
	expect(html).toContain('data-files-open="src/a &amp; &quot;名字&quot;.txt"');
	expect(html).toContain("&lt;/pre&gt;&lt;script&gt;x()&lt;/script&gt;");
	expect(html).not.toContain("<script>");
});

test("a page over 200 entries reports its range, total and a continuation", () => {
	const entries = Array.from({ length: 200 }, (_, index) => ({
		path: `item-${index}`,
		name: `item-${index}`,
		kind: "file" as const,
	}));
	const html = renderWorkspaceFiles({
		listing: { path: "docs", entries, truncated: true, total: 247, offset: 0, nextOffset: 200 },
	});
	expect(html).toContain("显示第 1–200 个，共 247 个");
	expect(html).toContain('data-files-page="200"');
	expect(html).toContain("下一页");
	expect(html).not.toContain("上一页");
});

test("a filtered page explains matches and clears the query", () => {
	const html = renderWorkspaceFiles({
		listing: {
			path: "",
			entries: [{ path: "报告.md", name: "报告.md", kind: "file" }],
			truncated: false,
			total: 1,
			offset: 0,
			query: "报告",
		},
		searchDraft: "报告",
	});
	expect(html).toContain('id="files-search"');
	expect(html).toContain('value="报告"');
	expect(html).toContain("共 1 个匹配项");
	expect(html).toContain('id="files-search-clear"');
	expect(
		renderWorkspaceFiles({ listing: { path: "", entries: [], truncated: false, total: 0, offset: 0, query: "无" } }),
	).toContain("没有匹配的文件名");
});

test("a capped scan never claims the shown total is the whole directory", () => {
	const html = renderWorkspaceFiles({
		listing: {
			path: "",
			entries: [{ path: "item-1", name: "item-1", kind: "file" }],
			truncated: true,
			partial: true,
			scanned: 2_000,
			total: 1,
			offset: 0,
			nextOffset: 200,
			query: "item",
		},
	});
	expect(html).toContain("已扫描前 2,000 项");
	expect(html).toContain("结果可能不完整");
	expect(html).toContain("已扫描的前 2,000 项中");
	expect(html).not.toContain("共 1 个");
	expect(html).toContain('data-files-page="200"');
	const empty = renderWorkspaceFiles({
		listing: {
			path: "",
			entries: [],
			truncated: true,
			partial: true,
			scanned: 2_000,
			total: 0,
			offset: 0,
			query: "missing",
		},
	});
	expect(empty).toContain("在已扫描的 2,000 项中没有匹配的文件名");
	expect(empty).toContain("结果可能不完整");

	const unfiltered = renderWorkspaceFiles({
		listing: {
			path: "",
			entries: [{ path: "item-1", name: "item-1", kind: "file" }],
			truncated: true,
			partial: true,
			scanned: 2_000,
			total: 1,
			offset: 0,
			nextOffset: 200,
		},
	});
	expect(unfiltered).toContain("扫描到 1 个条目");
	expect(unfiltered).not.toContain("匹配项");
	const unfilteredEmpty = renderWorkspaceFiles({
		listing: {
			path: "",
			entries: [],
			truncated: true,
			partial: true,
			scanned: 2_000,
			total: 0,
			offset: 0,
		},
	});
	expect(unfilteredEmpty).toContain("在已扫描的前 2,000 项中没有可浏览的文件");
	expect(unfilteredEmpty).toContain("结果可能不完整");
	expect(unfilteredEmpty).not.toContain("此文件夹没有可浏览的文件");
});

test("the relative path jump form and preview continuation remain available", () => {
	const html = renderWorkspaceFiles({
		listing: { path: "", entries: [], truncated: false, total: 0, offset: 0 },
		jumpDraft: "docs/我的 报告.md",
		preview: {
			path: "docs/我的 报告.md",
			size: 130_000,
			content: "开头内容",
			truncated: true,
			offset: 0,
			endOffset: 65_536,
			nextOffset: 65_536,
			loadedAt: 1_700_000_000_000,
			modifiedAt: 1_600_000_000_000,
		},
	});
	const list = renderWorkspaceFiles({ jumpDraft: "docs/我的 报告.md" });
	expect(list).toContain('id="files-jump"');
	expect(list).toContain('value="docs/我的 报告.md"');
	expect(html).not.toContain('id="files-jump"');
	expect(html).toContain('data-preview-more="docs/我的 报告.md"');
	expect(html).toContain('data-preview-offset="65536"');
	expect(html).toContain("已读取第 1–65,536 字节，共 130,000 字节");
	expect(html).toContain("预览读取于");
	expect(html).toContain("文件修改于");
});

test("binary and non-UTF-8 previews explain why text is unavailable", () => {
	const binary = renderWorkspaceFiles({
		preview: { path: "data.bin", size: 3, truncated: false, reason: "binary", offset: 0, endOffset: 0 },
	});
	expect(binary).toContain("二进制文件");
	expect(binary).not.toContain("<pre tabindex");
	const encoding = renderWorkspaceFiles({
		preview: { path: "latin1.txt", size: 4, truncated: false, reason: "encoding", offset: 0, endOffset: 0 },
	});
	expect(encoding).toContain("不是有效的 UTF-8 文本");
});

test("a stale preview keeps its bytes but says the file could no longer be read", () => {
	const html = renderWorkspaceFiles({
		preview: {
			path: "foo.md",
			size: 130_000,
			content: "上次的内容",
			truncated: true,
			offset: 0,
			endOffset: 15,
			nextOffset: 15,
			stale: true,
			staleReason: "无法读取此工作区文件，请刷新后重试。",
		},
	});
	expect(html).toContain("上次的内容");
	expect(html).toContain("下面保留上次读取的内容");
	expect(html).toContain("无法读取此工作区文件");
	expect(html).toContain("预览已失效，刷新后可重新读取");
	expect(html).not.toContain("可以继续读取后面的内容");
	expect(html).not.toContain("data-preview-more");
});
test("reference mode inserts only paths and an image preview never becomes a remote URL", () => {
	const html = renderWorkspaceFiles(
		{
			listing: {
				path: "",
				entries: [
					{ path: "docs", name: "docs", kind: "directory" },
					{ path: "shot.png", name: "shot.png", kind: "file" },
				],
				truncated: false,
			},
			preview: {
				path: "shot.png",
				size: 3,
				truncated: false,
				image: { mimeType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
			},
		},
		{ referenceMode: true, referenceDisabled: false },
	);
	expect(html).toContain('data-file-reference="shot.png"');
	expect(html).not.toContain('data-file-reference="docs"');
	expect(html).toContain('<img src="data:image/png;base64,AAAA"');
	expect(html).not.toContain("http://");
	expect(html).not.toContain("https://");
});

test("an oversized image explains why no preview was rendered", () => {
	const html = renderWorkspaceFiles({
		listing: { path: "", entries: [{ path: "big.png", name: "big.png", kind: "file" }], truncated: false },
		preview: {
			path: "big.png",
			size: 9 * 1024 * 1024,
			truncated: true,
			imageNote: "图片超过工作台可预览的 8 MiB 上限，未自动显示。",
		},
	});
	expect(html).toContain("8 MiB");
	expect(html).not.toContain("<img");
});
