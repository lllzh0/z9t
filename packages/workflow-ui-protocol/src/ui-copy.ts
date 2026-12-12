/**
 * User-visible labels shared by the terminal and the browser workbench.
 *
 * Keeping this copy in the browser-safe protocol package is what stops the two
 * surfaces from naming the same authorization level differently. It contains
 * no runtime state: callers supply the workspace path and the connections that
 * a switch would close.
 */
import type { ApprovalMode, ApprovalSummary } from "./protocol";

/** One name per authorization level, used by both surfaces and every entry point. */
export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
	manual: "手动授权",
	auto: "自动授权",
	full: "完整授权（无沙箱）",
};

export function approvalModeLabel(mode: ApprovalMode): string {
	return APPROVAL_MODE_LABELS[mode];
}

export const APPROVAL_KIND_LABELS: Record<ApprovalSummary["kind"], string> = {
	read: "读取",
	write: "写入文件",
	execute: "运行命令",
	network: "联网读取",
	external: "外部工具",
	unknown: "未知操作",
};

export const APPROVAL_RISK_LABELS: Record<ApprovalSummary["review"]["risk"], string> = {
	low: "低",
	medium: "中",
	high: "高",
	unknown: "未知",
};

/**
 * What a switch to full access actually drops. Shown before the switch, not
 * after it: the point is to let the user cancel with full knowledge.
 */
export function fullAccessConfirmation(input: {
	cwd: string;
	connections?: readonly string[];
}): { title: string; body: string } {
	const connections = input.connections?.filter(Boolean) ?? [];
	const connectionLine = connections.length
		? `正在使用的外部工具 / MCP 连接（${connections.join("、")}）会在切换时断开。`
		: "正在使用的外部工具 / MCP 连接会在切换时断开。";
	const title = `切换到${APPROVAL_MODE_LABELS.full}？`;
	const body = [
		"切换后本会话将：",
		"· 不再逐项批准",
		"· 可以读写工作区之外的文件（整台机器）",
		"· 可以访问网络",
		"· 命令不再使用沙箱隔离",
		"· 计划模式仍禁止写入和命令执行（与授权方式独立）",
		`当前工作目录：${input.cwd}`,
		connectionLine,
		"仅对本次会话生效；重启或新建会话后不会继承，恢复为已保存的默认授权方式。",
		"确认只用于本次切换，不需要输入确认词。",
	].join("\n");
	return { title, body };
}

/** The three effects of input during a running task, worded identically on both surfaces. */
export const RUN_INPUT_EFFECTS = {
	stop: "停止（立即中止）",
	steer: "引导（下一次可接收步骤）",
	queue: "排队（当前任务结束后）",
} as const;

/**
 * One-line run hint. Each surface passes its own keys because Enter steers in
 * the terminal while Enter queues in the browser; the effects stay the same.
 */
export function runInputHint(keys: { stop?: string; steer?: string; queue?: string }): string {
	const parts = [
		keys.stop && `${keys.stop} ${RUN_INPUT_EFFECTS.stop}`,
		keys.steer && `${keys.steer} ${RUN_INPUT_EFFECTS.steer}`,
		keys.queue && `${keys.queue} ${RUN_INPUT_EFFECTS.queue}`,
	].filter((part): part is string => Boolean(part));
	return `${parts.join(" · ")}；引导会在下一次可接收步骤生效，不会立即中止当前步骤。`;
}

/** How long an approval answer stays valid; mirrors `Policy.clearGrants`. */
export const APPROVAL_DURATION_LABELS = {
	once: "仅本次：只批准这一次操作，完成后失效。",
	session: "本会话：只对完全相同的请求自动批准；开始处理你的下一条消息（包括引导）时失效。",
	deny: "拒绝：本次操作不会执行，模型会收到拒绝结果。",
} as const;

export function approvalDurationLabel(decision: "once" | "session" | "deny"): string {
	return APPROVAL_DURATION_LABELS[decision];
}
