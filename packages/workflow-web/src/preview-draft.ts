import { escapeHtml as esc } from "./markdown";
import { decideDraftTakeover, type StoredDraft } from "./draft-ownership";

export function renderPreviewDraft(input: {
	owner: string;
	pending: number;
	busy: boolean;
	canEdit: boolean;
	saving: boolean;
	feedback?: string;
	serverText: string;
	serverRevision: number;
	local: StoredDraft | undefined;
}) {
	const decision = decideDraftTakeover(input);
	const conflict = decision.kind === "conflict";
	const localOnly = conflict || decision.kind === "keep-local";
	const state = input.pending ? `${input.pending} 个待处理请求` : input.busy ? "任务进行中" : "当前任务空闲";
	const status = input.saving
		? "正在保存…"
		: conflict
			? "另一窗口更新了草稿，切换到此会话后可比较两个版本。"
			: (input.feedback ?? (localOnly ? "已暂存在本页" : ""));
	return `<section class="preview-draft-card" aria-label="给预览会话起草">
		<button type="button" id="return-to-owner">返回 ${esc(input.owner)} · ${state}</button>
		<label for="preview-draft">为预览会话起草 · 不会发送至当前任务</label>
		<textarea id="preview-draft" rows="2" maxlength="100000" ${!input.canEdit || input.saving ? "readonly" : ""}></textarea>
		${conflict ? `<details><summary>查看另一窗口的草稿</summary><pre>${esc(input.serverText)}</pre></details>` : ""}
		<div class="project-actions"><button type="button" id="save-preview-draft" ${!input.canEdit || conflict || input.saving ? "disabled" : ""}>保存到预览会话</button>
		<span id="preview-draft-status" role="status">${esc(status)}</span></div>
		${input.busy ? "<small>两个会话共用工作目录，原任务结束后才可切换执行。</small>" : ""}
	</section>`;
}
