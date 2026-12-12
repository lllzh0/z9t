import { createTwoFilesPatch } from "diff";
import { replaceTabs } from "@oh-my-pi/pi-tui";
import { PREVIEW_LIMITS } from "@oh-my-pi/pi-tui/render/render-utils";
import { truncateHead } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { APPROVAL_KIND_LABELS, APPROVAL_RISK_LABELS } from "@z9t/workflow-ui-protocol";
import { boundPreview } from "../changes/preview";
import type { Request, Approval } from "../policy/policy";
import { redact } from "../storage";

const MAX_PREVIEW_LINES = PREVIEW_LIMITS.OUTPUT_EXPANDED * 10;
const PREVIEW_BYTES = 8_000;
const DETAIL_PREVIEW_LINES = MAX_PREVIEW_LINES * 4;
const DETAIL_PREVIEW_BYTES = 32_000;

export type ApprovalChoice = "review" | "once" | "session" | "deny";

export interface ApprovalChoiceOption {
	value: ApprovalChoice;
	label: string;
	description: string;
}

/**
 * Safe order: the first Enter opens the read-only detail, so a habitual key
 * press never writes before the target and impact were on screen.
 */
export const APPROVAL_CHOICES: readonly ApprovalChoiceOption[] = [
	{ value: "review", label: "查看修改详情（只读）", description: "先核对完整差异，仍不批准" },
	{ value: "once", label: "仅本次允许", description: "本次操作完成后失效" },
	{ value: "session", label: "直到下一条消息：允许完全相同的请求", description: "开始处理下一条消息（含引导）前有效" },
	{ value: "deny", label: "拒绝本次操作", description: "只拒绝本次，不停止任务" },
];

export interface ApprovalFacts {
	tool: string;
	action: string;
	targetLabel: "目标" | "命令";
	target: string;
	impact: string;
	review: string;
	/** Operation timeout, shown only when the request carries one. */
	timeout?: string;
}

function formatBytes(bytes: number): string {
	if (bytes < 1_024) return `${bytes} 字节`;
	if (bytes < 1_024 * 1_024) {
		const value = bytes / 1_024;
		return `${value < 10 ? value.toFixed(1) : value.toFixed(0)} KB`;
	}
	return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
}

export function formatApprovalTimeout(ms: number): string {
	if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
	if (ms % 1_000 === 0) return `${ms / 1_000} 秒`;
	return `${ms} 毫秒`;
}

export function formatPreviewText(text: string, lines = MAX_PREVIEW_LINES, maxBytes = PREVIEW_BYTES): string {
	const visible = truncateHead(replaceTabs(String(redact(sanitizeText(text)))), { maxLines: lines, maxBytes });
	return `${visible.content}${visible.truncated ? "\n…预览已截断" : ""}`;
}

/** Approval detail keeps both ends so the last line of a long diff stays verifiable. */
export function formatDetailPreviewText(
	text: string,
	lines = DETAIL_PREVIEW_LINES,
	maxBytes = DETAIL_PREVIEW_BYTES,
): string {
	const suffix = "\n…预览已截断";
	const bounded = boundPreview(
		replaceTabs(String(redact(sanitizeText(text)))),
		lines,
		Math.max(1, maxBytes - Buffer.byteLength(suffix)),
	);
	return bounded.truncated ? `${bounded.content}${suffix}` : bounded.content;
}

function approvalAction(value: Request): string {
	const fields = value.parameters ?? {};
	const previewKind = typeof fields.previewKind === "string" ? fields.previewKind : undefined;
	const replaceAll = fields.replaceAll === true;
	if (previewKind === "create") return "创建新文件";
	if (previewKind === "overwrite") return "覆盖现有文件";
	if (previewKind === "replace") return `替换${replaceAll ? "全部匹配" : "一个匹配"}`;
	if (value.tool === "edit")
		return typeof fields.before === "string"
			? `编辑文件（替换${replaceAll ? "全部匹配" : "一个匹配"}）`
			: "编辑文件";
	if (value.tool === "write" || value.tool === "write_report") return "写入文件";
	return APPROVAL_KIND_LABELS[value.kind];
}

function approvalImpact(value: Request): string {
	const fields = value.parameters ?? {};
	const parts: string[] = [];
	const added = typeof fields.addedLines === "number" ? fields.addedLines : undefined;
	const removed = typeof fields.removedLines === "number" ? fields.removedLines : undefined;
	if (added !== undefined) parts.push(`新增 ${added} 行`);
	if (removed !== undefined) parts.push(`删除 ${removed} 行`);
	const beforeBytes = typeof fields.beforeBytes === "number" ? fields.beforeBytes : undefined;
	const afterBytes = typeof fields.afterBytes === "number" ? fields.afterBytes : undefined;
	if (afterBytes !== undefined) {
		if (fields.previewKind === "create") parts.push(`新文件 ${formatBytes(afterBytes)}`);
		else if (beforeBytes !== undefined)
			parts.push(
				`${fields.previewKind === "replace" ? "片段" : "文件"} ${formatBytes(beforeBytes)} → ${formatBytes(afterBytes)}`,
			);
	}
	if (fields.replaceAll === true) parts.push("替换全部匹配");
	else if (fields.replaceAll === false) parts.push("替换一个匹配");
	if (typeof fields.preview === "string")
		parts.push(`写入预览 ${fields.preview.split("\n").length} 行`);
	if (fields.previewTruncated === true) parts.push("差异已截断，未展示部分也属于本次操作");
	else if (typeof fields.diff === "string") parts.push("差异完整");
	else if (typeof fields.preview === "string") parts.push("内容预览（不代表完整文件差异）");
	if (!parts.length && value.kind === "execute") parts.push(`命令 ${formatBytes(Buffer.byteLength(value.target))}`);
	if (!parts.length && value.kind === "read") parts.push("只读");
	if (!parts.length) parts.push("影响范围未知（请在详情中核对）");
	return parts.join(" · ");
}

/** Facts the approval header must keep visible even when the dialog is short. */
export function approvalFacts(request: Request): ApprovalFacts {
	const value = redact(request) as Request;
	const fields = value.parameters ?? {};
	const timeout =
		typeof fields.timeoutMs === "number" ? `超时 ${formatApprovalTimeout(fields.timeoutMs)}` : undefined;
	const review = value.review
		? `自动审核 · 风险${APPROVAL_RISK_LABELS[value.review.risk]}：${String(redact(value.review.reason))}`
		: "手动授权：没有运行自动审核，所以需要你确认。";
	return {
		tool: String(redact(value.tool)),
		action: approvalAction(value),
		targetLabel: value.kind === "execute" ? "命令" : "目标",
		target: String(redact(value.target)),
		impact: approvalImpact(value),
		review,
		...(timeout ? { timeout } : {}),
	};
}

/** Diff/body only; the fixed header already carries target, impact and review. */
export function formatApprovalBody(request: Request): string {
	const value = redact(request) as Request;
	const facts = approvalFacts(value);
	// Keep the complete target/command here: the header wraps at most two
	// lines, so the paged detail is where an extremely long value stays exact.
	return formatDetailPreviewText(
		`审核：${facts.review}\n${facts.targetLabel}：${facts.target}\n\n${approvalPreview(value, false)}`,
		DETAIL_PREVIEW_LINES,
		DETAIL_PREVIEW_BYTES,
	);
}

/** Presentation only: approval continues to bind to the original request. */
export function formatApproval(request: Request, compact = false): string {
	const value = redact(request) as Request;
	const why = value.review
		? `自动审核 · 风险${APPROVAL_RISK_LABELS[value.review.risk]}：${value.review.reason}`
		: "手动授权：没有运行自动审核，所以需要你确认。";
	return formatDetailPreviewText(
		`批准 ${value.tool} · ${APPROVAL_KIND_LABELS[value.kind]}\n${value.target}\n${why}\n\n${approvalPreview(value, compact)}`,
		compact ? PREVIEW_LIMITS.EXPANDED_LINES : DETAIL_PREVIEW_LINES,
		compact ? PREVIEW_BYTES : DETAIL_PREVIEW_BYTES,
	);
}

function approvalPreview(value: Request, compact: boolean): string {
	const fields = value.parameters ?? {};
	let body: string;
	if (typeof fields.diff === "string") {
		const label =
			fields.previewKind === "create"
				? "创建新文件"
				: fields.previewKind === "overwrite"
					? "覆盖现有文件"
					: `替换${fields.replaceAll ? "全部匹配" : "一个匹配"} · 匹配片段差异（行号相对于片段）`;
		const diff = compact
			? fields.diff
					.split("\n")
					.filter(line => !/^(?:Index:|={3,}|--- |\+\+\+ )/.test(line))
					.join("\n")
			: fields.diff;
		body = [
			label,
			...(typeof fields.addedLines === "number" && typeof fields.removedLines === "number"
				? [
						`新增 ${fields.addedLines} 行 · 删除 ${fields.removedLines} 行${fields.replaceAll ? "（每个匹配片段）" : ""}`,
					]
				: []),
			...(fields.previewTruncated ? ["仅展示部分差异；未展示的内容也属于本次操作。"] : []),
			diff,
		].join("\n");
	} else if (value.tool === "edit" && typeof fields.before === "string" && typeof fields.after === "string") {
		body = [
			`替换${fields.replaceAll ? "全部匹配" : "一个匹配"} · 以下为匹配片段差异`,
			createTwoFilesPatch(value.target, value.target, fields.before, fields.after, "修改前", "修改后", {
				context: 3,
			}),
			...(fields.previewTruncated ? ["原始替换片段较长，此处仅展示部分内容。"] : []),
		].join("\n");
	} else if (["write", "write_report"].includes(value.tool) && typeof fields.preview === "string") {
		body = `写入内容预览（不代表完整文件差异）\n${fields.preview}${fields.previewTruncated ? "\n…写入内容已截断" : ""}`;
	} else body = JSON.stringify(fields, null, 2);
	return body;
}

/** Inspecting a preview or dismissing the dialog never submits a permission decision. */
export async function chooseApproval(
	request: Request,
	present: (
		request: Request,
		body: string,
		onPhase: (phase: "confirm" | "detail") => void,
	) => Promise<ApprovalChoice | undefined>,
): Promise<Approval> {
	const choice = await present(request, formatApprovalBody(request), () => {});
	return choice === "once" || choice === "session" ? choice : "deny";
}
