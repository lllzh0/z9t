import type { ModelFailureKind, RetryPlanWire, TranscriptEntry, TranscriptRecovery } from "@z9t/workflow-ui-protocol";

const KIND_LABELS: Readonly<Record<ModelFailureKind, string>> = {
	credential: "凭据失效或被拒绝",
	"rate-limit": "模型限流或额度不足",
	network: "网络或流式连接中断",
	timeout: "请求超时",
	cancelled: "已停止或取消",
	config: "模型或请求配置问题",
	unknown: "未识别的模型请求错误",
};

const NEXT_STEPS: Readonly<Record<ModelFailureKind, string>> = {
	credential: "可切换模型，或在终端检查供应商登录/API 密钥后重试。工作台连接正常并不代表模型凭据可用。",
	"rate-limit": "可稍后重试、降低并发或切换模型；限流不代表凭据失效。",
	network: "检查本机网络和供应商地址后重试。若请求可能未送达，先查看最近消息再决定。",
	timeout: "供应商响应超时。可重试、切换模型，或先停止当前任务。",
	cancelled: "这一轮已被停止。可以继续、编辑后重发，或放弃这个失败回合。",
	config: "检查当前模型、预设和供应商配置；也可以先切换到已配置的模型。",
	unknown: "原始错误见上。可复制诊断，核对最近消息后重试或切换模型。",
};

export function failureKindLabel(kind: ModelFailureKind): string {
	return KIND_LABELS[kind] ?? KIND_LABELS.unknown;
}

export function failureNextSteps(kind: ModelFailureKind): string {
	return NEXT_STEPS[kind] ?? NEXT_STEPS.unknown;
}

/** The user prompt that produced this failed/stopped reply, when it is visible. */
export function promptForRecovery(entries: readonly TranscriptEntry[], entryId: string): string | undefined {
	const entry = entries.find(item => item.id === entryId);
	if (entry?.recovery?.prompt !== undefined) return entry.recovery.prompt;
	const index = entries.findIndex(item => item.id === entryId);
	if (index < 0) return undefined;
	for (let cursor = index - 1; cursor >= 0; cursor--) {
		const previous = entries[cursor]!;
		if (previous.role === "user") return previous.text;
	}
	return undefined;
}

export function recoveryNeedsConfirmation(recovery: TranscriptRecovery): boolean {
	return recovery.unknown.length > 0;
}

export interface RecoveryReplayOperation {
	callId: string;
	name: string;
	target?: string;
	lastResult: string;
	risk: string;
}

export interface RecoveryReplayPlan {
	callIds: string[];
	operations: RecoveryReplayOperation[];
}

/** Duplicate-side-effect warning for the user-visible replay plan. */
function replayRisk(name: string): string {
	if (/^(?:write|edit|write_report|file-restore)$/i.test(name)) return "可能重复写入或覆盖同一文件";
	if (/^(?:bash|execute|python|shell)$/i.test(name)) return "可能重复执行命令并产生新的副作用";
	if (/^(?:browser|fetch|web|network|http)/i.test(name)) return "可能重复发起外部请求";
	if (/^(?:read|list|glob|grep|search|find)/i.test(name)) return "只重复读取；通常不会改变文件";
	return "可能再次产生不可撤销的副作用";
}

/**
 * Whether asking the runtime for a replay plan is worthwhile. Any failed or
 * unknown operation makes the query useful; the runtime's plan is the final
 * authority, so the browser does not try to decide batch membership here.
 */
export function recoveryCanRequestReplay(recovery: TranscriptRecovery | undefined): boolean {
	if (!recovery) return false;
	return !!recovery.truncated || recovery.unknown.length > 0 || recovery.completed.some(item => item.status === "failed");
}

/**
 * Build the confirmation from the exact calls the runtime said it would
 * replay. The runtime's plan — not the whole user turn — decides the batch, so
 * a failure after several failed tool batches lists only the trailing one.
 * Older runtimes may omit details. Fall back to the transcript in that case;
 * a call it does not describe still gets a generic, confirmable row. The
 * runtime re-checks the ids again before stripping anything.
 */
export function recoveryReplayPlan(
	recovery: TranscriptRecovery | undefined,
	calls: Readonly<RetryPlanWire["calls"]>,
): RecoveryReplayPlan | undefined {
	if (calls.length === 0) return;
	const completed = new Map<string, RecoveryReplayOperationSource>();
	for (const item of recovery?.completed ?? []) {
		if (item.callId)
			completed.set(item.callId, {
				name: item.name,
				failed: item.status === "failed",
				...(item.target ? { target: item.target } : {}),
				...(item.summary !== undefined ? { summary: item.summary } : {}),
			});
	}
	for (const item of recovery?.unknown ?? []) {
		if (!item.callId || completed.has(item.callId)) continue;
		completed.set(item.callId, {
			name: item.name,
			failed: false,
			...(item.target ? { target: item.target } : {}),
		});
	}
	const operations: RecoveryReplayOperation[] = calls.map(call => {
		const item = completed.get(call.callId);
		const name = call.name || item?.name || "tool";
		const target = call.target ?? item?.target;
		return {
			callId: call.callId,
			name,
			...(target ? { target } : {}),
			lastResult:
				call.lastResult ??
				item?.summary ??
				(item?.failed ? "失败（未记录摘要）" : "上次结果未在恢复摘要中显示"),
			risk: replayRisk(name),
		};
	});
	return { callIds: operations.map(item => item.callId), operations };
}

interface RecoveryReplayOperationSource {
	name: string;
	failed: boolean;
	target?: string;
	summary?: string;
}

export interface RecoveryRetryReceipt {
	mode?: "continue" | "replay";
	calls?: readonly { callId?: string; name: string }[];
}

/**
 * Browser notice for a retry response. The runtime decides the actual mode;
 * an older runtime that returns no receipt must not be described as "no
 * replay", because the browser cannot know.
 */
export function recoveryRetryNotice(receipt: RecoveryRetryReceipt | undefined): {
	level: "info" | "warning";
	message: string;
} {
	if (receipt?.mode === "replay") {
		const names = (receipt.calls ?? []).map(call => call.name).filter(Boolean).slice(0, 6);
		return {
			level: "warning",
			message: `运行端已按确认进入重新执行：${receipt.calls?.length ?? 0} 个工具操作${names.length ? `（${names.join("、")}）` : ""}。工具结果以会话记录为准。`,
		};
	}
	if (receipt?.mode === "continue")
		return { level: "info", message: "已继续上一轮；原有工具结果已保留，没有重新执行工具。" };
	return {
		level: "info",
		message: "已请求继续上一轮；运行端没有返回执行回执，无法确认是否重放工具，请以最近消息为准。",
	};
}

export function recoveryDiagnostic(
	entry: TranscriptEntry,
	context: { model?: string; session?: string; at?: number },
): string {
	const recovery = entry.recovery;
	const lines = [
		`z9t 模型请求失败诊断`,
		`时间：${new Date(context.at ?? entry.at ?? Date.now()).toISOString()}`,
		`会话：${context.session ?? "未知"}`,
		`模型：${context.model ?? "未知"}`,
		`分类：${recovery ? failureKindLabel(recovery.kind) : "未知"}`,
		`送达：${recovery?.delivery === "unconfirmed" ? "未确认" : "已确认"}`,
		"",
		"原始错误：",
		entry.text,
	];
	if (recovery?.completed.length)
		lines.push(
			"",
			"已完成的操作：",
			...recovery.completed.map(item => `- ${item.name}（${item.status === "failed" ? "失败" : "成功"}）`),
		);
	if (recovery?.unknown.length)
		lines.push("", "结果未知的操作：", ...recovery.unknown.map(item => `- ${item.name}`));
	return lines.join("\n");
}

/** Whether the prompt available for edit-and-resend is only a clipped copy. */
export function recoveryPromptTruncated(entries: readonly TranscriptEntry[], entryId: string): boolean {
	const entry = entries.find(item => item.id === entryId);
	if (entry?.recovery?.prompt !== undefined) return entry.recovery.promptTruncated === true;
	const index = entries.findIndex(item => item.id === entryId);
	if (index < 0) return false;
	for (let cursor = index - 1; cursor >= 0; cursor--) {
		const previous = entries[cursor]!;
		if (previous.role === "user") return previous.truncated === true;
	}
	return false;
}
