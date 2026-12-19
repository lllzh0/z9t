import type {
	ChangeFileWire,
	ChangesPreviewWire,
	ChangesRestoreWire,
	ChangesViewWire,
} from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";
import { renderPanelDisclosure } from "./panel-shell";

export interface ChangesPanelState {
	view?: ChangesViewWire;
	preview?: ChangesPreviewWire;
	restore?: ChangesRestoreWire;
	loading?: boolean;
	previewLoading?: boolean;
	restorePending?: boolean;
	error?: string;
	feedback?: { text: string; error?: boolean };
}

const actionLabels = { delete: "删除", overwrite: "覆盖", recreate: "重建" } as const;
const statusLabels = { restored: "已恢复", unchanged: "无需恢复", conflict: "冲突", pending: "未处理" } as const;

function timeLabel(value: string): string {
	const date = new Date(value);
	// Journal timestamps come from disk; a malformed value must never be
	// interpolated as HTML. Render a placeholder instead.
	if (Number.isNaN(date.getTime())) return "时间未知";
	return new Intl.DateTimeFormat("zh-CN", {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	}).format(date);
}

function actionBadge(action: ChangeFileWire["action"]): string {
	return `<span class="change-action" data-action="${action}">${actionLabels[action]}</span>`;
}

function renderFile(
	file: ChangeFileWire,
	options: { readOnly: boolean; preview: boolean; turn?: string },
): string {
	const path = esc(file.relativePath ?? file.path);
	const diff =
		file.diff !== undefined
			? `<details class="change-diff" data-tool-disclosure="change-restore-diff:${esc(file.path)}">
				<summary>本轮开始→最终差异${file.truncated ? "（已截断）" : ""}</summary>
				<pre>${esc(file.diff)}</pre>
			</details>`
			: file.diffOmitted
				? '<p class="change-note">差异超出预览上限，已省略；恢复范围仍以文件和操作为准。</p>'
				: "";
	const controls =
		!options.preview && options.turn
			? `<button type="button" data-changes-preview-turn="${esc(options.turn)}" data-changes-file-path="${esc(file.path)}" ${options.readOnly ? 'disabled title="接管控制后才能恢复"' : ""}>预览并恢复…</button>`
			: "";
	return `<li class="change-file" data-change-path="${esc(file.path)}">
		<div class="change-file-head">${actionBadge(file.action)}<code dir="auto">${path}</code>
			<span class="change-meta">${file.changes} 次记录 · ${esc(timeLabel(file.lastAt))}</span>${controls}</div>
		${diff}
	</li>`;
}

function renderTurn(turn: ChangesViewWire["turns"][number], readOnly: boolean, disabled: string): string {
	return `<section class="change-turn" data-change-turn="${esc(turn.turn)}">
		<header><h3>轮次 · ${esc(timeLabel(turn.firstAt))} 至 ${esc(timeLabel(turn.lastAt))}</h3>
			<p class="change-meta">${turn.files.length} 个文件 · ${turn.changes} 次记录 · 删除 ${turn.deleteCount}、覆盖 ${turn.overwriteCount}、重建 ${turn.recreateCount}</p>
			<div class="change-actions">
				<button type="button" data-changes-preview-turn="${esc(turn.turn)}" ${disabled}>预览整轮差异</button>
				<button type="button" data-changes-preview-turn="${esc(turn.turn)}" ${readOnly ? 'disabled title="接管控制后才能恢复"' : disabled}>恢复整轮…</button>
			</div>
		</header>
		<ul class="change-files">${turn.files.map(file => renderFile(file, { readOnly, preview: false, turn: turn.turn })).join("")}</ul>
	</section>`;
}

function renderPreview(preview: ChangesPreviewWire, readOnly: boolean, pending: boolean): string {
	const scope = preview.path ? `${esc(preview.path)}` : "整轮";
	const counts = `删除 ${preview.deleteCount}、覆盖 ${preview.overwriteCount}、重建 ${preview.recreateCount}`;
	return `<section class="change-preview" aria-label="恢复预览">
		<header><h3>恢复预览 · ${scope}</h3>
			<p class="change-meta">${preview.files.length} 个文件 · ${counts} · ${esc(timeLabel(preview.firstAt))} 至 ${esc(timeLabel(preview.lastAt))}</p></header>
		<p class="change-boundary">${esc(preview.boundary)}</p>
		<p class="change-warning">确认后会实际删除、覆盖或重建工作区文件；若目标在本轮之后被改过，恢复会停止并报告冲突。</p>
		<ul class="change-files">${preview.files.map(file => renderFile(file, { readOnly, preview: true })).join("")}</ul>
		<div class="change-actions">
			<button type="button" class="danger" data-changes-restore-turn="${esc(preview.turn)}" ${preview.path ? `data-changes-restore-path="${esc(preview.path)}"` : ""} ${readOnly ? 'disabled title="接管控制后才能恢复"' : pending ? "disabled" : ""}>确认恢复 ${preview.files.length} 个文件：删除 ${preview.deleteCount}、覆盖 ${preview.overwriteCount}、重建 ${preview.recreateCount}</button>
			<button type="button" data-changes-preview-cancel="1" ${pending ? "disabled" : ""}>取消</button>
		</div>
	</section>`;
}

function renderRestore(restore: ChangesRestoreWire): string {
	const unchangedNote = restore.unchanged ? `，${restore.unchanged} 个无需恢复` : "";
	const summary = restore.complete
		? `已恢复 ${restore.restored} 个文件${unchangedNote}。`
		: `部分完成：已恢复 ${restore.restored}、冲突 ${restore.conflict}、未处理 ${restore.pending}。`;
	return `<section class="change-result" data-change-complete="${restore.complete}" role="status">
		<h3>${summary}</h3>
		<p class="change-boundary">${esc(restore.boundary)}</p>
		<ul class="change-files">${restore.files
			.map(
				file =>
					`<li class="change-file" data-change-status="${file.status}">${actionBadge(file.action)}<code dir="auto">${esc(file.relativePath ?? file.path)}</code><span class="change-status" data-status="${file.status}">${statusLabels[file.status]}${file.message ? ` · ${esc(file.message)}` : ""}</span></li>`,
			)
			.join("")}</ul>
		<p class="change-meta">聊天记录保留；已恢复文件不会自动再次恢复。</p>
		<div class="change-actions"><button type="button" data-changes-preview-cancel="1">返回可恢复列表</button></div>
	</section>`;
}

export function renderChangesPanel(
	{ view, preview, restore, loading, previewLoading, restorePending, error, feedback }: ChangesPanelState,
	options: { readOnly?: boolean; boundaryOpen?: boolean } = {},
): string {
	const readOnly = options.readOnly === true;
	const disabled = loading || previewLoading || restorePending ? "disabled" : "";
	const feedbackRow = feedback
		? `<p role="${feedback.error ? "alert" : "status"}" class="change-feedback">${esc(feedback.text)}</p>`
		: "";
	const errorRow = error ? `<p role="alert" class="change-feedback">${esc(error)}</p>` : "";
	const scope = renderPanelDisclosure(
		"changes-scope",
		"可恢复范围",
		`<p class="change-boundary">${esc(view?.boundary ?? "只恢复本会话记录的直接文本写入；命令、Git、MCP、外部服务和后端副作用不在恢复范围。")}</p>`,
		options.boundaryOpen,
	);
	if (restore && !preview) return `<section class="changes-panel">${feedbackRow}${renderRestore(restore)}</section>`;
	if (preview)
		return `<section class="changes-panel">${feedbackRow}${errorRow}${renderPreview(preview, readOnly, !!restorePending)}</section>`;
	if (previewLoading)
		return `<section class="changes-panel">${feedbackRow}${errorRow}<p class="empty">正在读取恢复预览…</p></section>`;
	if (loading && !view) return `<section class="changes-panel"><p class="empty">正在读取文件修改记录…</p></section>`;
	if (!view) return `<section class="changes-panel">${errorRow}<p class="empty">暂无记录。</p>${scope}</section>`;
	return `<section class="changes-panel">${feedbackRow}${errorRow}
		${
			view.turns.length
				? `<div class="change-turns">${view.turns.map(turn => renderTurn(turn, readOnly, disabled)).join("")}</div>`
				: '<p class="empty">没有尚未恢复的文件修改。命令和其他外部影响不会出现在这里。</p>'
		}
		${scope}
	</section>`;
}
