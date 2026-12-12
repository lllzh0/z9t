import type { ModelFailureKind, TranscriptRecovery } from "@z9t/workflow-ui-protocol";

export interface FailureClassification {
	kind: ModelFailureKind;
	delivery: TranscriptRecovery["delivery"];
}

const CREDENTIAL =
	/\b(?:401|403)\b|unauthori[sz]ed|forbidden|authentication|credential|api[\s_-]?key|access[\s_-]?token|invalid[\s_-]?token|expired[\s_-]?token|permission denied/i;
const RATE_LIMIT =
	/\b(?:429|529)\b|rate[\s_-]?limit|too many requests|quota|capacity|overloaded|resource[\s_-]?exhausted|usage[\s_-]?limit/i;
const TIMEOUT = /\b(?:408|504)\b|timed?\s*out|timeout|ETIMEDOUT|deadline exceeded/i;
const NETWORK =
	/fetch failed|ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|network|socket hang up|socket closed|connection (?:reset|closed|refused|lost)|stream (?:ended|closed|interrupted)|premature close|unexpected end|disconnected/i;
const CANCELLED = /abort|cancel|interrupt|user interrupt|已取消|已中止|已停止|操作已取消|用户中断/i;
const CONFIG =
	/\b(?:400|404|405|422)\b|invalid request|invalid[\s_-]?parameter|unsupported|not supported|no model|model (?:not found|unavailable)|not configured|configuration|misconfigur|缺少配置|配置(?:错误|无效|缺失)|模型(?:不可用|未配置|不存在)/i;
const SERVER_ERROR = /\b(?:500|502|503)\b|internal server error|bad gateway|service unavailable|upstream/i;

/**
 * Classifies a failed model request from its stop reason and provider text.
 * HTTP responses prove the request reached the provider; transport failures
 * only prove it when some response content was already streamed.
 */
export function classifyModelFailure(
	message: string,
	options: { aborted?: boolean; hadContent?: boolean } = {},
): FailureClassification {
	const text = message.trim();
	if (options.aborted) return { kind: "cancelled", delivery: "confirmed" };
	const confirmed = options.hadContent === true;
	if (CREDENTIAL.test(text)) return { kind: "credential", delivery: "confirmed" };
	if (RATE_LIMIT.test(text)) return { kind: "rate-limit", delivery: "confirmed" };
	if (TIMEOUT.test(text)) return { kind: "timeout", delivery: confirmed ? "confirmed" : "unconfirmed" };
	if (NETWORK.test(text))
		return { kind: "network", delivery: confirmed ? "confirmed" : "unconfirmed" };
	if (CANCELLED.test(text)) return { kind: "cancelled", delivery: "confirmed" };
	if (CONFIG.test(text)) return { kind: "config", delivery: "confirmed" };
	if (SERVER_ERROR.test(text)) return { kind: "network", delivery: "confirmed" };
	return { kind: "unknown", delivery: confirmed ? "confirmed" : "unconfirmed" };
}
