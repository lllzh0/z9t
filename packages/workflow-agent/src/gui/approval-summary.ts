import type { ApprovalSummary, GuiInteractionAnswer } from "@z9t/workflow-ui-protocol";
import type { Approval, Request } from "../policy/policy";
import { redact } from "../storage";

/** The live facts an approval card needs; keeps this helper free of the whole Host. */
export interface ApprovalContext {
	cwd: string;
	sandbox: { fullAccess: boolean };
	policy: { settings: { allowNetwork: boolean } };
}

/**
 * Explains an approval before the browser sees it: exact target, isolation and
 * network state, the reason a reviewer escalated, or that manual mode asked
 * without any reviewer. Parameters stay complete (collapsed in the card).
 */
export function approvalSummary(request: Request, context: ApprovalContext): ApprovalSummary {
	const parameters = request.parameters
		? (redact(request.parameters) as Record<string, unknown>)
		: undefined;
	const timeoutMs =
		typeof request.parameters?.timeoutMs === "number" ? request.parameters.timeoutMs : undefined;
	return {
		tool: String(redact(request.tool)),
		kind: request.kind,
		target: String(redact(request.target)),
		cwd: context.cwd,
		...(parameters ? { parameters } : {}),
		sandboxed: !context.sandbox.fullAccess,
		networkAllowed: context.policy.settings.allowNetwork,
		...(timeoutMs !== undefined ? { timeoutMs } : {}),
		review: request.review
			? {
					risk: request.review.risk,
					reason: String(redact(request.review.reason)),
					manual: false,
				}
			: {
					risk: "unknown",
					reason: "手动授权模式：没有运行自动审核，所以需要你确认。",
					manual: true,
				},
	};
}

/** Normalizes the browser answer into the policy's one-shot approval shape. */
export function approvalAnswerToPolicy(answer: Extract<GuiInteractionAnswer, { kind: "approval" }>): Approval {
	const reason = answer.reason?.trim();
	return answer.decision === "deny" && reason ? { decision: "deny", reason } : answer.decision;
}
