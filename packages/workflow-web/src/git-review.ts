import { escapeHtml as esc } from "./markdown";

interface GitReview {
	id?: string;
	capturedAt?: string;
	model?: string;
	base?: string;
	output: string;
	requests: number;
	tokens: number;
	cost: number;
	partial: boolean;
	cancelled: boolean;
	error?: string;
}

interface GitFile {
	path: string;
	stage: string;
	rawDiff: string;
	linesAdded: number;
	linesRemoved: number;
}

export interface GitInspection {
	diff?: {
		id: string;
		capturedAt: string;
		base?: string;
		patch: string;
		allowContextReads?: boolean;
		note: string;
		files?: GitFile[];
		excluded: { path: string; reason: string }[];
	};
	base?: string;
	previewBase?: string;
	choosingExclusions?: boolean;
	excludedPaths?: string[];
	file?: string;
	comment?: string;
	checkComment?: boolean;
	review?: GitReview;
	previous?: GitReview;
	history?: GitReview[];
	historyOpen?: boolean;
	pending?: "diff" | "review" | "history";
	error?: string;
}

export function validGitBase(value: string): boolean {
	return value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value);
}

function reviewMetadata(review: GitReview): string {
	return [
		review.capturedAt && new Date(review.capturedAt).toLocaleString("zh-CN"),
		review.model,
		review.base && `基准 ${review.base}`,
	]
		.filter(Boolean)
		.join(" · ");
}

function renderReview(review: GitReview, previous: boolean): string {
	const title = review.cancelled ? "审查已取消" : review.partial ? "部分审查结果" : "审查结果";
	return `<section class="change-result">
		<h3>${previous ? "旧版本 · " : ""}${title}</h3>
		<p class="change-meta">${esc(reviewMetadata(review))}</p>
		<p class="change-meta">${review.requests} 次请求 · ${review.tokens} tokens · 估算 $${review.cost.toFixed(4)}</p>
		${review.error ? `<p role="alert">${esc(review.error)}</p>` : ""}
		<pre class="change-diff review-output">${esc(review.output)}</pre>
		${previous ? "" : '<p class="change-meta">再次审查前，请刷新工作区差异。</p>'}
	</section>`;
}

function renderHistory(view: GitInspection): string {
	if (!view.historyOpen) return "";
	const reports = view.history ?? [];
	return `<section id="git-history" class="changes-panel">
		<div class="change-actions"><strong>最近的审查记录</strong><button id="close-review-history">收起</button></div>
		<p class="change-meta">本会话最近 20 份报告，均针对当时的代码。查看不会调用模型。</p>
		${view.pending === "history" ? '<p role="status">正在读取审查记录…</p>' : ""}
		${view.history && !reports.length ? "<p>本会话没有已保存的审查。</p>" : ""}
		${reports
			.map(
				(report, index) => `<details ${index ? "" : "open"}>
			<summary>${esc(reviewMetadata(report) || `审查记录 ${index + 1}`)}</summary>
			${renderReview(report, true)}
		</details>`,
			)
			.join("")}
	</section>`;
}

const stageLabels = new Map([
	["staged", "已暂存"],
	["unstaged", "未暂存"],
	["untracked", "未跟踪"],
	["base", "相对基准"],
]);

function renderFiles(view: GitInspection, disabled: string): string {
	const groups = new Map<string, GitFile[]>();
	for (const file of view.diff?.files ?? []) {
		const group = groups.get(file.path) ?? [];
		group.push(file);
		groups.set(file.path, group);
	}
	const excluded = view.excludedPaths ?? [];
	if (!groups.size && !excluded.length) return "";
	return `<div class="change-actions"><strong>发送范围 · ${groups.size} 个文件</strong>
		${excluded.length ? `<button id="git-include-all" ${disabled}>恢复全部排除项</button>` : ""}
	</div>
	<ul class="change-files git-files">
		${[...groups]
			.map(
				([path, files]) => `<li class="change-file-head">
			<button type="button" data-git-file="${esc(path)}" aria-pressed="${path === view.file}">${esc(path)}</button>
			<span class="change-meta">${files.map(file => `${esc(stageLabels.get(file.stage) ?? file.stage)} +${file.linesAdded} −${file.linesRemoved}`).join(" · ")}</span>
			<button type="button" data-git-exclude="${esc(path)}" aria-label="排除 ${esc(path)}" ${disabled}>排除</button>
		</li>`,
			)
			.join("")}
		${excluded
			.map(
				path => `<li class="change-file-head">
			<span class="change-meta">已排除 · ${esc(path)}</span>
			<button type="button" data-git-include="${esc(path)}" aria-label="重新加入 ${esc(path)}" ${disabled}>重新加入</button>
		</li>`,
			)
			.join("")}
	</ul>`;
}

function renderPatch(view: GitInspection, disabled: string): string {
	const diff = view.diff;
	if (!diff) return "";
	const skipped = diff.excluded.filter(item => item.reason !== "user");
	const selected = diff.files?.filter(file => file.path === view.file);
	const patch = selected?.length ? selected.map(file => file.rawDiff).join("") : diff.patch;
	return `<div class="change-meta">读取于 ${esc(new Date(diff.capturedAt).toLocaleString("zh-CN"))} · ${view.previewBase ? `工作区相对 ${esc(view.previewBase)}${diff.base ? `（${esc(diff.base)}）` : ""}` : "已暂存、未暂存及未跟踪文件"}</div>
		${skipped.length ? `<details><summary>未覆盖 ${skipped.length} 项</summary><ul>${skipped.map(item => `<li>${esc(item.path)} · ${esc(item.reason === "sensitive" ? "疑似敏感内容" : item.reason)}</li>`).join("")}</ul></details>` : ""}
		<details><summary>比较范围</summary>${esc(diff.note)}</details>
		${renderFiles(view, disabled)}
		${selected?.length ? `<div class="change-actions"><span>仅预览 ${esc(view.file ?? "")}，发送范围不变</span><button id="git-show-all">查看全部差异</button></div>` : ""}
		${patch ? `<pre id="git-patch" class="change-diff" tabindex="0">${esc(patch)}</pre>` : "<p>没有可审查的文本差异。</p>"}`;
}

export function renderGitInspection(view: GitInspection, model: string, canRun: boolean, control: boolean): string {
	const { diff, review, pending, error } = view;
	const readScope =
		diff?.allowContextReads === false || view.excludedPaths?.length
			? "本次不会额外读取项目文件。"
			: "模型可只读查阅项目文件。";
	const disabled = pending || !control || view.choosingExclusions ? "disabled" : "";
	const confirmable =
		canRun &&
		!pending &&
		!view.choosingExclusions &&
		!view.checkComment &&
		(view.base ?? "").trim() === (view.previewBase ?? "");
	return `<section id="git-diff" class="changes-panel">
		<p class="change-meta">来自 Git，包括其他会话和你手动修改的文件。这里只读，不会恢复文件。</p>
		<label>比较工作区与本地基准
			<input id="git-base" placeholder="分支、提交或 HEAD，留空看未提交改动" maxlength="512" value="${esc(view.base ?? "")}" ${disabled}>
		</label>
		<div class="change-actions">
			<button id="refresh-git-diff" ${disabled}>刷新工作区差异</button>
			<button id="review-history" ${disabled}>${view.historyOpen ? "刷新审查历史" : "审查历史"}</button>
		</div>
		${
			view.choosingExclusions
				? `<div role="group" aria-label="更改比较基准">
			<p class="change-warning">从 ${esc(view.previewBase || "未提交改动")} 改为 ${esc(view.base?.trim() || "未提交改动")}。上次手动排除了 ${view.excludedPaths?.length} 个文件，是否沿用？</p>
			<div class="change-actions">
				<button id="git-scope-keep" ${control ? "" : "disabled"}>保留排除并重新预览</button>
				<button id="git-scope-reset" ${control ? "" : "disabled"}>清空排除并重新预览</button>
				<button id="git-scope-cancel">取消切换</button>
			</div>
		</div>`
				: ""
		}
		${error ? `<p role="alert">${esc(error)}</p>` : ""}
		${renderHistory(view)}
		${pending === "diff" ? '<p role="status">正在读取 Git 差异…</p>' : ""}
		${renderPatch(view, disabled)}
		${
			pending === "review"
				? `<p role="status">正在只读审查，最长约 105 秒。</p><button id="review-cancel" ${control ? "" : "disabled"}>取消审查</button>`
				: diff?.patch && !review
					? `<div class="change-actions"><button id="git-quote" ${disabled}>引用选中的差异</button></div>
					<label>审查附言（可选）<textarea id="git-comment" maxlength="4000" rows="2" ${disabled}>${esc(view.comment ?? "")}</textarea></label>
					${view.checkComment ? `<p class="change-warning">附言来自之前的预览，可能包含已排除的代码。发送前请核对。</p><button id="git-check-comment" ${disabled}>已核对附言</button>` : ""}
					<p class="change-meta">确认后将把范围内的全部差异和附言发给 ${esc(model)}。附言中的疑似凭据会自动遮盖。${diff.excluded.some(item => item.reason === "sensitive") ? "已排除疑似敏感文件。" : ""}${readScope}最多 6 次请求，可能产生费用。</p>
					<div class="change-actions"><button id="review-confirm" ${confirmable ? "" : "disabled"}>确认发送并只读审查</button>
						<span class="change-meta">已手动排除 ${view.excludedPaths?.length ?? 0} 个文件</span></div>
					${!canRun ? '<p class="change-meta">请先取得控制权并等待当前任务结束。</p>' : ""}`
					: ""
		}
		${review ? renderReview(review, false) : view.previous ? renderReview(view.previous, true) : ""}
	</section>`;
}
