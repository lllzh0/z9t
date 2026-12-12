import type { ModelFailureKind, TranscriptEntry, TranscriptRecovery } from "@z9t/workflow-ui-protocol";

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

/** The last failure that still belongs to the current turn. */
export function latestRecoveryEntry(entries: readonly TranscriptEntry[]): TranscriptEntry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.recovery) return entry;
		if (entry.role === "user" || entry.role === "assistant") return undefined;
	}
	return undefined;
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
