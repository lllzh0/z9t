import { Marked } from "@oh-my-pi/pi-utils/marked";

export function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, character => {
		switch (character) {
			case "&":
				return "&amp;";
			case "<":
				return "&lt;";
			case ">":
				return "&gt;";
			case '"':
				return "&quot;";
			default:
				return "&#39;";
		}
	});
}

const REFUSED_LOCAL_PATH = "仅支持工作区内相对路径";

function decodeLinkTarget(href: string): string {
	try {
		return decodeURI(href);
	} catch {
		return href;
	}
}

/**
 * Classify a Markdown link target. Web URLs stay links; plain relative paths
 * become controlled workspace previews; anything that could leave the
 * workspace is refused before a request is ever sent.
 */
function localLinkTarget(href: string): { path?: string; refused?: string; copy?: string } | undefined {
	const trimmed = href.trim();
	if (!trimmed || trimmed.startsWith("#")) return undefined;
	if (/^https?:/i.test(trimmed) || /^(?:mailto|tel):/i.test(trimmed)) return undefined;
	const decoded = decodeLinkTarget(trimmed);
	const normalized = decoded.replaceAll("\\", "/");
	// A Windows drive prefix is a local path, not a URL scheme; classify it
	// before the generic scheme check so it gets the visible refusal instead of
	// silently degrading to a bare label.
	if (normalized.startsWith("/") || normalized.startsWith("//") || /^[a-z]:/i.test(normalized))
		return { refused: REFUSED_LOCAL_PATH, copy: decoded };
	if (/^file:/i.test(trimmed)) return { refused: REFUSED_LOCAL_PATH, copy: decoded };
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return undefined;
	if (normalized.includes("\0") || /[\u0000-\u001f\u007f]/u.test(normalized)) return undefined;
	// A local link may point at a heading in the file; the preview opens the file.
	const targetPath = normalized.split("#", 1)[0] ?? normalized;
	const segments = targetPath.split("/");
	if (segments.includes("..")) return { refused: "路径超出工作区，已拒绝打开", copy: decoded };
	if (targetPath.startsWith("~")) return { refused: "家目录路径不在工作区内", copy: decoded };
	let path = targetPath;
	while (path.startsWith("./")) path = path.slice(2);
	while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
	if (!path || path === ".") return undefined;
	return { path, copy: path };
}

const markdown = new Marked({
	gfm: true,
	renderer: {
		html({ text }) {
			return escapeHtml(text);
		},
		image({ href, text }) {
			const alt = text || "图片";
			const target = typeof href === "string" ? href : "";
			// Never let a message make the browser fetch a remote image. Local
			// workspace paths open through the controlled file panel instead.
			const local = target.replace(/^\.\//u, "");
			const isLocal =
				local.length > 0 &&
				!local.startsWith("/") &&
				!local.startsWith("//") &&
				!/^[a-z][a-z0-9+.-]*:/iu.test(local);
			if (isLocal)
				return `<span class="markdown-image-ref">图片：${escapeHtml(alt)} <button type="button" data-files-preview="${escapeHtml(local)}">在文件面板查看</button></span>`;
			return `<span class="markdown-image-ref">图片：${escapeHtml(alt)}（外部图片不会自动加载）</span>`;
		},
		link({ href, tokens }) {
			const label = this.parser.parseInline(tokens);
			try {
				const url = new URL(href);
				if (url.protocol === "https:" || url.protocol === "http:")
					return `<a href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
			} catch {
				// Not an absolute URL; fall through to workspace-local handling.
			}
			const local = localLinkTarget(href);
			if (local?.path)
				return `<span class="local-link-group"><button type="button" class="local-link" data-files-preview="${escapeHtml(local.path)}" data-files-link="1" title="预览工作区文件">${label}</button><button type="button" class="copy-path" data-copy-path="${escapeHtml(local.path)}" title="复制相对路径">复制路径</button></span>`;
			if (local?.refused)
				return `${label}<span class="file-link-refused" title="${escapeHtml(local.refused)}">（${escapeHtml(local.refused)}）</span><button type="button" class="copy-path" data-copy-path="${escapeHtml(local.copy ?? "")}" title="复制原路径">复制路径</button>`;
			// Keep the label when a link cannot be opened as a web URL or workspace file.
			return label;
		},
		code({ text, lang }) {
			const language = lang?.split(/\s+/, 1)[0];
			return `<div class="code-block"><div class="code-bar"><span>${escapeHtml(language ?? "")}</span><button type="button" data-copy-code>复制代码</button></div><pre><code>${escapeHtml(text)}</code></pre></div>`;
		},
	},
});

export function renderMarkdown(text: string): string {
	try {
		return markdown.parse(text, { async: false });
	} catch {
		return `<pre>${escapeHtml(text)}</pre>`;
	}
}

const fenceLine = /^( {0,3})(`{3,}|~{3,})(.*)$/u;

/**
 * Split a streaming response into blocks that can be rendered immediately and
 * a tail that must stay raw text. An unclosed fence is kept as text: Marked
 * would otherwise manufacture a code block that changes shape once the closing
 * fence arrives.
 */
export function splitStreamingMarkdown(text: string): { stable: string; pending: string } {
	const lines = text.split("\n");
	let pendingStart: number | undefined;
	let open: { character: string; length: number } | undefined;
	let position = 0;
	for (const line of lines) {
		const match = fenceLine.exec(line);
		if (match) {
			const marker = match[2]!;
			if (!open) {
				open = { character: marker[0]!, length: marker.length };
				pendingStart = position;
			} else if (marker[0] === open.character && marker.length >= open.length && /^\s*$/u.test(match[3]!)) {
				open = undefined;
				pendingStart = undefined;
			}
		}
		position += line.length + 1;
	}
	return open && pendingStart !== undefined
		? { stable: text.slice(0, pendingStart), pending: text.slice(pendingStart) }
		: { stable: text, pending: "" };
}

/**
 * Render what is already stable during streaming. Completed paragraphs, tables
 * and closed code blocks become formatted immediately; an unclosed fence stays
 * visible as plain text with its backticks intact.
 */
export function renderStreamingMarkdown(text: string): string {
	const { stable, pending } = splitStreamingMarkdown(text);
	const formatted = stable.trim() ? renderMarkdown(stable) : "";
	const tail = pending
		? `<pre class="entry-text streaming-tail" data-streaming-tail aria-label="正在生成的内容"><code>${escapeHtml(pending)}</code></pre>`
		: "";
	return `${formatted}${tail}`;
}
