import {
	MAX_APPROVAL_PARAMETERS_CHARS,
	MAX_APPROVAL_REVIEW_CHARS,
	MAX_APPROVAL_TARGET_CHARS,
	MAX_APPROVAL_TOOL_CHARS,
	MAX_INTERACTION_DETAIL_CHARS,
	type ApprovalSummary,
	type GuiInteractionAnswer,
} from "@z9t/workflow-ui-protocol";
import type { Approval, Request } from "../policy/policy";
import { redact } from "../storage";

/** The live facts an approval card needs; keeps this helper free of the whole Host. */
export interface ApprovalContext {
	cwd: string;
	sandbox: { fullAccess: boolean };
	policy: { settings: { allowNetwork: boolean } };
}

const SENSITIVE_PARAMETER_KEYS = /^(?:apiKey|auth|authorization|credentials|env|token|password|secret)$/i;
const PROTOTYPE_PARAMETER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_PARAMETER_DEPTH = 18;

function truncateText(value: string, maxLength: number): string {
	return value.length > maxLength ? `${value.slice(0, Math.max(0, maxLength - 1))}…` : value;
}

/**
 * Display-only redaction for approval parameters. The generic storage redactor
 * keeps values that merely look secret; here every sensitive *key* is replaced
 * because the browser card must never receive an env/auth/token value, even
 * when the model supplied it as a normal tool argument. Prototype keys are
 * dropped; the validator rejects them if they ever reach the wire.
 */
export function redactApprovalParameters(value: unknown, depth = 0): unknown {
	if (depth > MAX_PARAMETER_DEPTH) return "[TRUNCATED]";
	if (Array.isArray(value)) return value.map(entry => redactApprovalParameters(entry, depth + 1));
	if (value && typeof value === "object") {
		const output: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			const normalizedKey = key.trim();
			if (PROTOTYPE_PARAMETER_KEYS.has(normalizedKey)) continue;
			output[key] = SENSITIVE_PARAMETER_KEYS.test(normalizedKey)
				? "[REDACTED]"
				: redactApprovalParameters(entry, depth + 1);
		}
		return output;
	}
	return typeof value === "string" ? String(redact(value)) : value;
}

function boundedParameters(parameters: Request["parameters"]): Record<string, unknown> | undefined {
	if (!parameters) return undefined;
	const redacted = redactApprovalParameters(parameters) as Record<string, unknown>;
	let serialized: string;
	try {
		serialized = JSON.stringify(redacted);
	} catch {
		return { note: "参数无法序列化，已省略" };
	}
	return serialized.length > MAX_APPROVAL_PARAMETERS_CHARS
		? { note: "参数过大，已省略", truncated: true }
		: redacted;
}

function displayToolName(tool: string): string {
	return truncateText(String(redact(tool)), MAX_APPROVAL_TOOL_CHARS);
}

/**
 * Explains an approval before the browser sees it: exact target, isolation and
 * network state, the reason a reviewer escalated, or that manual mode asked
 * without any reviewer. Parameters stay complete (collapsed in the card), with
 * sensitive values redacted.
 */
export function approvalSummary(request: Request, context: ApprovalContext): ApprovalSummary {
	const parameters = boundedParameters(request.parameters);
	const rawTimeout = request.parameters?.timeoutMs;
	const timeoutMs =
		typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
			? Math.max(0, Math.round(rawTimeout))
			: undefined;
	return {
		tool: displayToolName(request.tool),
		kind: request.kind,
		target: truncateText(String(redact(request.target)), MAX_APPROVAL_TARGET_CHARS),
		cwd: context.cwd,
		...(parameters ? { parameters } : {}),
		sandboxed: !context.sandbox.fullAccess,
		networkAllowed: context.policy.settings.allowNetwork,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		review: request.review
			? {
					risk: request.review.risk,
					reason: truncateText(String(redact(request.review.reason)), MAX_APPROVAL_REVIEW_CHARS),
					manual: false,
				}
			: {
					risk: "unknown",
					reason: "手动授权模式：没有运行自动审核，所以需要你确认。",
					manual: true,
				},
	};
}

function truncateJson(value: unknown): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? "";
	} catch {
		return "[参数无法序列化]";
	}
	return text.length > 2_000 ? `${text.slice(0, 2_000)}…` : text;
}

/** Legacy detail for a producer without a summary; never carries raw credentials. */
export function approvalFallbackDetail(request: Request): string {
	const payload = request.parameters ? redactApprovalParameters(request.parameters) : undefined;
	const target = truncateText(String(redact(request.target)), MAX_INTERACTION_DETAIL_CHARS);
	const detail = `${request.kind} · ${target}${payload === undefined ? "" : `\n${truncateJson(payload)}`}`;
	return truncateText(detail, MAX_INTERACTION_DETAIL_CHARS);
}

/** Temporary tool access has no structured summary; keep its detail display-safe. */
export function temporaryToolDetail(reason: string, args: Record<string, unknown>): string {
	const text = reason ? String(redact(reason)) : truncateJson(redactApprovalParameters(args));
	return truncateText(text.replaceAll("\0", ""), MAX_INTERACTION_DETAIL_CHARS);
}

/** Normalizes the browser answer into the policy's one-shot approval shape. */
export function approvalAnswerToPolicy(answer: Extract<GuiInteractionAnswer, { kind: "approval" }>): Approval {
	const reason = answer.reason?.trim();
	return answer.decision === "deny" && reason ? { decision: "deny", reason } : answer.decision;
}
