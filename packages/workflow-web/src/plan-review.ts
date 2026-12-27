import type { PlanVersion } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

export interface PlanReview {
	document?: PlanVersion & { text: string };
	versions?: PlanVersion[];
	pending?: "reading" | "executing";
	error?: string;
}

export function renderPlanReview(view: PlanReview, latest: PlanVersion, inPlan: boolean, ready: boolean): string {
	const doc = view.document;
	const current = doc?.id === latest.id;
	return `<section class="plan-review" aria-label="审阅计划">
	<header><strong>计划审阅</strong>
	${doc ? `<select id="plan-version" aria-label="查看计划版本" ${view.pending ? "disabled" : ""}>${view.versions?.map(v => `<option value="${esc(v.id)}" ${doc.id === v.id ? "selected" : ""}>第 ${v.version} 版${v.started ? " · 已发起" : ""}</option>`).join("")}</select>` : ""}
	<button type="button" id="close-plan">返回对话</button></header>
	${view.error ? `<p role="alert">${esc(view.error)}</p>` : ""}
	${view.pending === "reading" ? '<p role="status">正在读取计划…</p>' : ""}
	${
		doc
			? `<pre id="plan-document" tabindex="0">${esc(doc.text)}</pre>
	<footer>${
		!current
			? '<button type="button" id="latest-plan">查看最新版本</button>'
			: latest.started
				? "此版本已发起执行。"
				: !inPlan
					? "先开启计划模式，再核对执行。"
					: `<span>确认后退出只读计划，发送给当前模型，仍按当前权限审批。修改请返回对话。</span>
	<button class="primary" type="button" id="execute-plan" ${!ready || view.pending || view.error ? "disabled" : ""}>确认并执行第 ${doc.version} 版</button>`
	}</footer>`
			: ""
	}
	</section>`;
}
