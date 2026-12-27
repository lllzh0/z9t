import { escapeHtml as esc } from "./markdown";
import { renderPanelDisclosure } from "./panel-shell";

export interface WorkspaceFileListingView {
	path: string;
	entries: { path: string; name: string; kind: "directory" | "file" }[];
	truncated: boolean;
	partial?: boolean;
	scanned?: number;
	total?: number;
	offset?: number;
	query?: string;
	nextOffset?: number;
}

export interface WorkspaceFilePreviewView {
	path: string;
	size: number;
	content?: string;
	truncated: boolean;
	offset?: number;
	endOffset?: number;
	nextOffset?: number;
	reason?: "binary" | "encoding";
	modifiedAt?: number;
	/** Wall-clock time this page requested the current bytes. */
	loadedAt?: number;
	stale?: boolean;
	staleReason?: string;
	/** Controlled inline preview for supported raster images; never a remote URL. */
	image?: { mimeType: string; dataUrl: string };
	/** Why an image could not be shown, when the extension is supported but reading failed. */
	imageNote?: string;
}

export interface WorkspaceFilesView {
	listing?: WorkspaceFileListingView;
	preview?: WorkspaceFilePreviewView;
	loading?: boolean;
	error?: string;
	opened?: boolean;
	/** Input drafts survive panel re-renders until the user submits them. */
	searchDraft?: string;
	jumpDraft?: string;
}

const PAGE_SIZE = 200;

function breadcrumbs(path: string, disabled: string): string {
	const parts = path ? ["", ...path.split("/")] : [""];
	return `<nav class="files-breadcrumbs" aria-label="当前文件夹"><ol>${parts
		.map((part, index) => {
			const name = esc(part || "工作区");
			return `<li>${
				index === parts.length - 1
					? `<span aria-current="location" dir="auto">${name}</span>`
					: `<button type="button" data-files-dir="${esc(parts.slice(1, index + 1).join("/"))}" ${disabled} dir="auto">${name}</button>`
			}</li>`;
		})
		.join("")}</ol></nav>`;
}

function formatTime(value: number | undefined): string {
	if (!value || !Number.isFinite(value)) return "";
	return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

function renderPreview(
	preview: WorkspaceFilePreviewView,
	disabled: string,
	openDisabled: string,
	referenceMode = false,
	referenceDisabled = false,
): string {
	const loaded = formatTime(preview.loadedAt);
	const modified = formatTime(preview.modifiedAt);
	const path = preview.path;
	const offset = preview.offset ?? 0;
	const endOffset = preview.endOffset ?? offset + preview.size;
	const startByte = endOffset > offset ? offset + 1 : offset;
	const range =
		preview.content !== undefined
			? `<p class="files-note">已读取第 ${startByte.toLocaleString("zh-CN")}–${endOffset.toLocaleString("zh-CN")} 字节，共 ${preview.size.toLocaleString("zh-CN")} 字节${loaded ? ` · 预览读取于 ${esc(loaded)}` : ""}${modified ? ` · 文件修改于 ${esc(modified)}` : ""}</p>`
			: `<p class="files-note">${preview.size.toLocaleString("zh-CN")} 字节${modified ? ` · 文件修改于 ${esc(modified)}` : ""}</p>`;
	const unavailable =
		preview.image
			? `<figure class="files-image"><img src="${esc(preview.image.dataUrl)}" alt="${esc(path)} 的图片预览" /></figure>`
			: preview.imageNote
				? `<p class="files-note">${esc(preview.imageNote)}</p>`
				: preview.content === undefined
					? `<p class="empty">${
							preview.reason === "binary"
								? "这是二进制文件（含空字节），无法作为文本预览。"
								: preview.reason === "encoding"
									? "文件不是有效的 UTF-8 文本，无法预览。"
									: "仅支持预览 UTF-8 文本文件。"
						}</p>`
					: preview.content
						? `<pre tabindex="0" aria-label="文件内容"><code>${esc(preview.content)}</code></pre>`
						: '<p class="empty">文件为空。</p>';
	const more =
		!preview.stale && preview.content !== undefined && preview.truncated && preview.nextOffset !== undefined
			? `<button type="button" data-preview-more="${esc(path)}" data-preview-offset="${preview.nextOffset}" ${disabled}>继续读取</button>`
			: "";
	const rangeHint = preview.stale
		? "预览已失效，刷新后可重新读取。"
		: preview.nextOffset !== undefined
			? "可以继续读取后面的内容。"
			: "";
	return `<section class="files-preview" aria-label="只读文件预览">
		<div class="files-preview-head"><div><h2 dir="auto">${esc(path)}</h2>${range}</div>
			<div class="project-actions">${
				referenceMode
					? `<button type="button" data-file-reference="${esc(path)}" ${disabled || (referenceDisabled ? "disabled" : "")} title="插入这个文件的相对路径；不会自动附加正文">插入引用</button>`
					: ""
			}
			${preview.content && preview.modifiedAt !== undefined && !preview.stale ? `<button type="button" data-quote-file ${disabled || (referenceDisabled ? "disabled" : "")}>引用选中文字</button>` : ""}
			<button type="button" data-files-open="${esc(path)}" ${disabled || openDisabled} title="${openDisabled ? "在编辑器中打开文件需要接管控制" : "在编辑器中打开"}">在编辑器中打开</button></div></div>
		${preview.stale ? `<p class="files-warning" role="status">${esc(preview.staleReason ?? "文件可能已被删除或移走。")} 下面保留上次读取的内容。</p>` : ""}
		${unavailable}
		${preview.content !== undefined && preview.truncated ? `<p class="files-note">预览一次最多读取 64 KiB。${rangeHint}</p>` : ""}
		${more ? `<div class="files-actions">${more}</div>` : ""}
	</section>`;
}

export function renderWorkspaceFiles(
	{ listing, preview, loading, error, opened, searchDraft, jumpDraft }: WorkspaceFilesView,
	options: { openDisabled?: boolean; referenceMode?: boolean; referenceDisabled?: boolean; jumpOpen?: boolean } = {},
): string {
	const disabled = loading ? "disabled" : "";
	const openDisabled = options.openDisabled ? "disabled" : "";
	const referenceDisabled = options.referenceDisabled ? "disabled" : "";
	const feedback =
		error || loading || opened
			? `<p class="files-feedback" role="status">${error ? esc(error) : loading ? "正在处理文件操作…" : "已请求本机编辑器打开文件。"}</p>`
			: "";
	if (preview)
		return `<section class="workspace-files" aria-label="文件预览" aria-busy="${!!loading}">
		${feedback}${renderPreview(preview, disabled, openDisabled, options.referenceMode, options.referenceDisabled)}
	</section>`;
	const rows = listing?.entries
		.map(entry => {
			const name = esc(entry.name);
			const directory = entry.kind === "directory";
			const reference = options.referenceMode
				? ` <button type="button" data-file-reference="${esc(directory ? entry.path + "/" : entry.path)}" title="插入相对路径引用" ${referenceDisabled}>引用</button>`
				: "";
			return `<li><button type="button" id="file-row-${esc(entry.path)}" data-files-${directory ? "dir" : "preview"}="${esc(entry.path)}"
			aria-label="${directory ? "打开文件夹" : "预览文件"} ${name}" ${disabled}>
			<span class="files-icon files-icon-${entry.kind}" aria-hidden="true"></span><span dir="auto">${name}</span>
		</button>${reference}</li>`;
		})
		.join("");
	const total = listing?.total;
	const offset = listing?.offset ?? 0;
	const count = listing?.entries.length ?? 0;
	const query = listing?.query?.trim() ?? "";
	const partial = listing?.partial === true;
	const scanned = listing?.scanned;
	const scope = partial ? `已扫描的前 ${(scanned ?? total ?? 0).toLocaleString("zh-CN")} 项中` : "";
	const rangeNote = listing
		? listing.entries.length
			? partial
				? query
					? `${scope}有 ${(total ?? count).toLocaleString("zh-CN")} 个匹配项，显示第 ${(offset + 1).toLocaleString("zh-CN")}–${(offset + count).toLocaleString("zh-CN")} 个。`
					: `${scope}扫描到 ${(total ?? count).toLocaleString("zh-CN")} 个条目，显示第 ${(offset + 1).toLocaleString("zh-CN")}–${(offset + count).toLocaleString("zh-CN")} 个。`
				: `显示第 ${(offset + 1).toLocaleString("zh-CN")}–${(offset + count).toLocaleString("zh-CN")} 个${total === undefined ? "" : `，共 ${total.toLocaleString("zh-CN")} 个`}${query ? "匹配项" : ""}。`
			: ""
		: "";
	const pageButtons =
		listing && (offset > 0 || listing.nextOffset !== undefined)
			? `<div class="files-pages">
				${offset > 0 ? `<button type="button" data-files-page="${Math.max(0, offset - PAGE_SIZE)}" ${disabled}>上一页</button>` : ""}
				${listing.nextOffset !== undefined ? `<button type="button" data-files-page="${listing.nextOffset}" ${disabled}>下一页</button>` : ""}
			</div>`
			: "";
	const empty =
		listing && !listing.entries.length
			? query
				? partial
					? `<p class="empty">在已扫描的 ${(scanned ?? 0).toLocaleString("zh-CN")} 项中没有匹配的文件名；目录过大，结果可能不完整。</p>`
					: '<p class="empty">没有匹配的文件名。</p>'
				: partial
					? `<p class="empty">在已扫描的前 ${(scanned ?? 0).toLocaleString("zh-CN")} 项中没有可浏览的文件；目录过大，结果可能不完整。</p>`
					: '<p class="empty">此文件夹没有可浏览的文件。</p>'
			: "";
	const jump = `<form class="files-filter" id="files-jump-form">
		<input id="files-jump" aria-label="相对路径" value="${esc(jumpDraft ?? "")}" placeholder="例如 docs/报告.md" ${disabled}>
		<button type="submit" ${disabled}>打开</button>
	</form>`;
	return `<section class="workspace-files" aria-label="工作区文件" aria-busy="${!!loading}">
		${options.referenceMode ? '<p class="files-note">引用只插入工作区内的相对路径。</p>' : ""}
		<div class="files-toolbar">${breadcrumbs(listing?.path ?? "", disabled)}</div>
		<form class="files-filter" id="files-search-form" role="search">
			<input id="files-search" type="search" aria-label="搜索文件名" value="${esc(searchDraft ?? query)}" placeholder="搜索文件名" ${disabled}>
			<button type="submit" ${disabled}>查找</button>
			${query ? `<button type="button" id="files-search-clear" ${disabled}>清除</button>` : ""}
		</form>
		${feedback}
		${rows ? `<ul class="files-entries" aria-label="文件和文件夹">${rows}</ul>` : ""}
		${empty}
		${rangeNote ? `<p class="files-note">${esc(rangeNote)}</p>` : ""}
		${listing?.partial ? `<p class="files-warning" role="status">已扫描前 ${(scanned ?? 0).toLocaleString("zh-CN")} 项，目录过大，结果可能不完整；请用更具体的文件名查找或打开子目录。</p>` : ""}
		${pageButtons}
		${renderPanelDisclosure("file-jump-section", "跳转到路径", jump, options.jumpOpen)}
	</section>`;
}
