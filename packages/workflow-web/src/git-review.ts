import { escapeHtml as esc } from "./markdown";

export interface GitInspection {
	diff?: {
		id: string;
		capturedAt: string;
		patch: string;
		note: string;
		excluded: { path: string; reason: string }[];
	};
	review?: {
		output: string;
		requests: number;
		tokens: number;
		cost: number;
		partial: boolean;
		cancelled: boolean;
		error?: string;
	};
	pending?: "diff" | "review";
	error?: string;
}

export function renderGitInspection(view: GitInspection, model: string, canRun: boolean, control: boolean): string {
	const { diff, review, pending, error } = view;
	const skipped = diff?.excluded ?? [];
	return `<section id="git-diff" class="changes-panel">
		<p class="change-meta">来自 Git，包括其他会话和你手动修改的文件。这里只读，不会恢复文件。</p>
		<button id="refresh-git-diff" ${pending || !control ? "disabled" : ""}>刷新工作区差异</button>
		${error ? `<p role="alert">${esc(error)}</p>` : ""}
		${pending === "diff" ? '<p role="status">正在读取 Git 差异…</p>' : ""}
		${
			!diff
				? ""
				: `<div class="change-meta">读取于 ${esc(new Date(diff.capturedAt).toLocaleString("zh-CN"))}</div>
		${skipped.length ? `<details><summary>未覆盖 ${skipped.length} 项</summary><ul>${skipped.map(item => `<li>${esc(item.path)} · ${esc(item.reason)}</li>`).join("")}</ul></details>` : ""}
		<details><summary>比较范围</summary>${esc(diff.note)}</details>
		${diff.patch ? `<pre class="change-diff">${esc(diff.patch)}</pre>` : "<p>没有可审查的文本差异。</p>"}`
		}
		${
			pending === "review"
				? `<p role="status">正在只读审查，最长约 105 秒。</p><button id="review-cancel" ${control ? "" : "disabled"}>取消审查</button>`
				: diff?.patch && !review
					? `<p class="change-meta">确认后将把差异发给 ${esc(model)}，模型可只读查阅项目文件。最多 6 次请求，可能产生费用。</p>
			<button id="review-confirm" ${canRun ? "" : "disabled"}>确认发送并只读审查</button>
			${!canRun ? '<p class="change-meta">请先取得控制权并等待当前任务结束。</p>' : ""}`
					: ""
		}
		${
			review
				? `<h3>${review.cancelled ? "审查已取消" : review.partial ? "部分审查结果" : "审查结果"}</h3>
			<p class="change-meta">${review.requests} 次请求 · ${review.tokens} tokens · 估算 $${review.cost.toFixed(4)}</p>
			${review.error ? `<p role="alert">${esc(review.error)}</p>` : ""}
			<pre class="change-diff review-output">${esc(review.output)}</pre>
			<p class="change-meta">再次审查前，请刷新工作区差异。</p>`
				: ""
		}
	</section>`;
}
