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

/** Very large blocks stay plain text so highlighting cannot stall rendering. */
export const MAX_HIGHLIGHT_LENGTH = 100_000;
/** A single enormous line also falls back to plain text instead of tokenizing. */
export const MAX_HIGHLIGHT_LINE_LENGTH = 40_000;

/**
 * Repeated unterminated multi-line comment openers make a lazy block-comment
 * pattern rescan the remaining text for every opener. A handful is linear and
 * harmless; past this small cap fall back to plain text instead of risking a
 * quadratic scan on adversarial input.
 */
function hasPathologicalUnclosedComment(text: string, open: string, close: string): boolean {
	const lastClose = text.lastIndexOf(close);
	let openers = 0;
	for (let index = text.indexOf(open); index !== -1; index = text.indexOf(open, index + open.length)) {
		if (index > lastClose && ++openers > 4) return true;
	}
	return false;
}

function canHighlight(text: string, language: HighlightLanguage): boolean {
	if (text.length > MAX_HIGHLIGHT_LENGTH) return false;
	let start = 0;
	while (start <= text.length) {
		const newline = text.indexOf("\n", start);
		const end = newline === -1 ? text.length : newline;
		if (end - start > MAX_HIGHLIGHT_LINE_LENGTH) return false;
		if (newline === -1) break;
		start = newline + 1;
	}
	if (
		(language === "js" || language === "json" || language === "css") &&
		hasPathologicalUnclosedComment(text, "/*", "*/")
	)
		return false;
	if (language === "html" && hasPathologicalUnclosedComment(text, "<!--", "-->")) return false;
	return true;
}

type HighlightLanguage = "js" | "json" | "python" | "bash" | "html" | "css" | "markdown";

interface TokenRule {
	className: string;
	pattern: string;
}

interface CompiledRules {
	regex: RegExp;
	classNames: string[];
}

const highlightAliases: Record<string, HighlightLanguage> = {
	js: "js",
	javascript: "js",
	jsx: "js",
	ts: "js",
	typescript: "js",
	tsx: "js",
	mjs: "js",
	cjs: "js",
	json: "json",
	jsonc: "json",
	py: "python",
	python: "python",
	python3: "python",
	bash: "bash",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	html: "html",
	htm: "html",
	xml: "html",
	css: "css",
	scss: "css",
	md: "markdown",
	markdown: "markdown",
};

const jsKeywords = [
	"abstract",
	"any",
	"as",
	"async",
	"await",
	"bigint",
	"boolean",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"declare",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"from",
	"function",
	"implements",
	"import",
	"in",
	"infer",
	"instanceof",
	"interface",
	"is",
	"keyof",
	"let",
	"module",
	"namespace",
	"never",
	"new",
	"null",
	"number",
	"object",
	"of",
	"override",
	"private",
	"protected",
	"public",
	"readonly",
	"require",
	"return",
	"satisfies",
	"static",
	"string",
	"super",
	"switch",
	"symbol",
	"this",
	"throw",
	"true",
	"try",
	"type",
	"typeof",
	"undefined",
	"unknown",
	"var",
	"void",
	"while",
	"with",
	"yield",
];

const pythonKeywords = [
	"False",
	"None",
	"True",
	"and",
	"as",
	"assert",
	"async",
	"await",
	"break",
	"case",
	"class",
	"continue",
	"def",
	"del",
	"elif",
	"else",
	"except",
	"finally",
	"for",
	"from",
	"global",
	"if",
	"import",
	"in",
	"is",
	"lambda",
	"match",
	"nonlocal",
	"not",
	"or",
	"pass",
	"raise",
	"return",
	"try",
	"while",
	"with",
	"yield",
];

const bashKeywords = [
	"alias",
	"case",
	"coproc",
	"declare",
	"do",
	"done",
	"elif",
	"else",
	"esac",
	"exit",
	"export",
	"fi",
	"for",
	"function",
	"if",
	"in",
	"local",
	"readonly",
	"return",
	"select",
	"set",
	"source",
	"then",
	"time",
	"unset",
	"until",
	"while",
];

const jsRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/` },
	{
		className: "tok-string",
		pattern: String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\])*\x60`,
	},
	{
		className: "tok-number",
		pattern: String.raw`\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)n?\b`,
	},
	{ className: "tok-keyword", pattern: `\\b(?:${jsKeywords.join("|")})\\b` },
	{ className: "tok-function", pattern: String.raw`(?<![A-Za-z0-9_$])[A-Za-z_$][\w$]*(?=[ \t]*\()` },
	{ className: "tok-type", pattern: String.raw`\b[A-Z][A-Za-z0-9_$]*\b` },
];

const jsonRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/` },
	{ className: "tok-property", pattern: String.raw`"(?:\\.|[^"\\\n])*"(?=\s*:)` },
	{ className: "tok-string", pattern: String.raw`"(?:\\.|[^"\\\n])*"` },
	{ className: "tok-number", pattern: String.raw`-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b` },
	{ className: "tok-keyword", pattern: String.raw`\b(?:true|false|null)\b` },
];

const pythonRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`#[^\n]*` },
	{
		className: "tok-string",
		pattern: String.raw`(?:[rRbBuUfF]{1,2})?(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')`,
	},
	{
		className: "tok-number",
		pattern: String.raw`\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?j?)\b`,
	},
	{ className: "tok-keyword", pattern: `\\b(?:${pythonKeywords.join("|")})\\b` },
	{ className: "tok-function", pattern: String.raw`\b[A-Za-z_]\w*(?=\s*\()` },
	{ className: "tok-type", pattern: String.raw`\b[A-Z][A-Za-z0-9_]*\b` },
];

const bashRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`#[^\n]*` },
	{
		className: "tok-string",
		pattern: String.raw`"(?:\\.|[^"\\\n])*"|'[^']*'`,
	},
	{
		className: "tok-variable",
		pattern: String.raw`\$\{[^{}\n]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@#?$*!-]`,
	},
	{ className: "tok-keyword", pattern: `\\b(?:${bashKeywords.join("|")})\\b` },
	{ className: "tok-number", pattern: String.raw`\b\d+(?:\.\d+)?\b` },
];

const htmlRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`<!--[\s\S]*?-->` },
	{ className: "tok-tag", pattern: String.raw`(?:<!DOCTYPE|<!doctype)[^<>\n]*>|<\/?[A-Za-z][A-Za-z0-9:-]*` },
	{ className: "tok-string", pattern: String.raw`"[^"\n]*"|'[^'\n]*'` },
	{ className: "tok-attr", pattern: String.raw`(?<![A-Za-z0-9_:.-])[A-Za-z_:][-A-Za-z0-9_:.]*(?=[ \t]*=)` },
];

const cssRules: TokenRule[] = [
	{ className: "tok-comment", pattern: String.raw`\/\*[\s\S]*?\*\/` },
	{
		className: "tok-string",
		pattern: String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'`,
	},
	{ className: "tok-keyword", pattern: String.raw`@[A-Za-z-]+|!important\b` },
	{ className: "tok-property", pattern: String.raw`(?<![A-Za-z0-9_-])[-A-Za-z]+(?=[ \t]*:)` },
	{
		className: "tok-number",
		pattern: String.raw`#[0-9a-fA-F]{3,8}\b|-?\b\d+(?:\.\d+)?(?:%|px|em|rem|vh|vw|vmin|vmax|s|ms|deg|turn|fr|pt|ch|ex)?\b`,
	},
	{ className: "tok-function", pattern: String.raw`(?<![A-Za-z0-9_-])[-A-Za-z]+(?=[ \t]*\()` },
	{ className: "tok-type", pattern: String.raw`[.#][A-Za-z_-][\w-]*` },
];

const markdownRules: TokenRule[] = [
	{ className: "tok-heading", pattern: String.raw`^#{1,6}[^\n]*` },
	{ className: "tok-string", pattern: String.raw`^(?:\x60{3}|~{3})[^\n]*` },
	{ className: "tok-comment", pattern: String.raw`^>[^\n]*` },
	{ className: "tok-link", pattern: String.raw`\[[^\[\]\n]*\]\([^)\[\n]*\)` },
	{ className: "tok-string", pattern: String.raw`\x60[^\x60\n]*\x60` },
	{ className: "tok-keyword", pattern: String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__` },
	{ className: "tok-type", pattern: String.raw`^[ \t]*(?:[-*+]|\d+\.)[ \t]` },
];

function compileRules(rules: readonly TokenRule[]): CompiledRules {
	const names = rules.map((_, index) => `g${index}`);
	const source = rules.map((rule, index) => `(?<${names[index]}>${rule.pattern})`).join("|");
	return {
		regex: new RegExp(source, "gmu"),
		classNames: rules.map(rule => rule.className),
	};
}

const highlightRules: Record<HighlightLanguage, CompiledRules> = {
	js: compileRules(jsRules),
	json: compileRules(jsonRules),
	python: compileRules(pythonRules),
	bash: compileRules(bashRules),
	html: compileRules(htmlRules),
	css: compileRules(cssRules),
	markdown: compileRules(markdownRules),
};

/** Escape and wrap tokens while preserving every source character verbatim. */
function highlightCode(text: string, language: HighlightLanguage): string {
	const { regex, classNames } = highlightRules[language];
	regex.lastIndex = 0;
	let output = "";
	let index = 0;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(text)) !== null) {
		if (!match[0]) {
			if (regex.lastIndex === match.index) regex.lastIndex++;
			continue;
		}
		const start = match.index;
		if (start > index) output += escapeHtml(text.slice(index, start));
		let className = classNames[0]!;
		for (let group = 0; group < classNames.length; group++) {
			if (match.groups?.[`g${group}`] !== undefined) {
				className = classNames[group]!;
				break;
			}
		}
		output += `<span class="${className}">${escapeHtml(match[0])}</span>`;
		index = start + match[0].length;
	}
	if (index < text.length) output += escapeHtml(text.slice(index));
	return output;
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
			const key = language?.toLowerCase();
			const kind = key && Object.hasOwn(highlightAliases, key) ? highlightAliases[key] : undefined;
			const highlighted = kind && canHighlight(text, kind) ? highlightCode(text, kind) : escapeHtml(text);
			const languageAttr = language ? ` data-language="${escapeHtml(language)}"` : "";
			return `<div class="code-block"${languageAttr}><div class="code-bar"><span>${escapeHtml(language ?? "")}</span><button type="button" data-copy-code>复制代码</button></div><pre><code data-copy-text="${escapeHtml(text)}">${highlighted}</code></pre></div>`;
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
