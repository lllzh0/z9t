/**
 * User-visible labels shared by the terminal and the browser workbench.
 *
 * Keeping this copy in the browser-safe protocol package is what stops the two
 * surfaces from naming the same authorization level differently. It contains
 * no runtime state: callers supply the workspace path and the connections that
 * a switch would close.
 */
import type {
	ApprovalMode,
	ApprovalSummary,
	AuthorizationSnapshot,
	ModelProviderGroup,
	PresetCapabilities,
	ProjectRulesSnapshot,
	ResourceState,
} from "./protocol";

/** One name per authorization level, used by both surfaces and every entry point. */
export const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
	manual: "手动授权",
	auto: "自动授权",
	full: "完整授权（无沙箱）",
};

/** Purpose headings for the shared provider catalog; the two pickers must agree. */
export const MODEL_PROVIDER_GROUP_LABELS: Record<ModelProviderGroup, string> = {
	subscription: "订阅账号（浏览器授权）",
	"api-key": "API key（按量或套餐密钥）",
	local: "本地/自建模型",
	search: "搜索服务（不是对话模型）",
};

/** Stable display order; catalog producers must emit contiguous groups in this order. */
export const MODEL_PROVIDER_GROUP_ORDER: readonly ModelProviderGroup[] = [
	"subscription",
	"api-key",
	"local",
	"search",
];

export function modelProviderGroupLabel(group: ModelProviderGroup): string {
	return MODEL_PROVIDER_GROUP_LABELS[group];
}

/** The offline demo is not a provider; it stays visible as a separate entry. */
export const OFFLINE_DEMO_ENTRY = "z9t --demo 离线演示（本地模拟回答，不调用真实服务，不需要账号）";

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

/**
 * How long an approval answer stays valid; mirrors `Policy.clearGrants`.
 * The `session` grant is intentionally not called "本会话": it expires as soon
 * as the next user message (including a steer) starts.
 */
export const APPROVAL_DURATION_LABELS = {
	once: "仅本次：只批准这一次操作，完成后失效。",
	session: "直到下一条消息：只对完全相同的请求自动批准；开始处理你的下一条消息（包括引导）时失效。",
	deny: "拒绝：本次操作不会执行，模型会收到拒绝结果。",
} as const;

export function approvalDurationLabel(decision: "once" | "session" | "deny"): string {
	return APPROVAL_DURATION_LABELS[decision];
}

export const RESOURCE_STATE_LABELS: Record<ResourceState, string> = {
	active: "可用",
	"enabled-inactive": "已启用 · 当前未生效",
	disabled: "已关闭",
	temporary: "临时授权",
	scoped: "任务收尾（仅关联任务）",
	unavailable: "不可用",
};

export function resourceStateLabel(state: ResourceState | undefined): string {
	return state ? RESOURCE_STATE_LABELS[state] : "未确认状态";
}

/** The lifetime is fixed by `TemporaryAccess`: it lives with the Agent run. */
export const TEMPORARY_GRANT_LIFETIME =
	"临时授权保留到本次Agent运行结束；退出、重启或切换预设后清空。同一预设内切换模型、新建或恢复会话时保留。";

/**
 * Operation permits are a different layer: they are cached policy decisions
 * for exactly identical requests and are cleared on the next user message.
 */
export const OPERATION_GRANT_LIFETIME =
	"操作许可只对完全相同的请求生效；发送下一条消息（含运行中引导）、切换授权方式、切换模型（重新绑定审核器时）、新建或恢复会话、切换预设时清空。";

/**
 * Renders the three layers with the same wording in the terminal and browser.
 * Numbers and names come from the live runtime, not from saved configuration.
 */
export function formatAuthorizationLayers(authorization: AuthorizationSnapshot): string {
	const tools = authorization.activeTools;
	const toolLine = tools.length ? tools.join("、") : "无";
	const grants = authorization.temporaryGrants;
	const grantLines = grants.length
		? grants.map(grant => {
				const kind = grant.kind === "tool" ? "工具" : grant.kind === "skill" ? "技能" : "MCP";
				const scope =
					grant.kind === "mcp"
						? grant.scope === "connection"
							? "（后台连接，不等于工具授权）"
							: "（单工具授权，不等于操作批准）"
						: "";
				return `  · ${kind} ${grant.label}${scope} — ${grant.expires}`;
			})
		: ["  · 无临时授权"];
	return [
		"授权分三层，互不替代：",
		`1. 可用工具（本次运行）：${tools.length} 项 — ${toolLine}`,
		"   切换模型、新建/恢复会话和运行中引导不改变工具清单；修改资源会更新工具清单（命名预设需重启，旧入口热切换立即生效）。",
		`2. 临时授权（本次Agent运行）：${grants.length} 项`,
		...grantLines,
		`   ${TEMPORARY_GRANT_LIFETIME}`,
		`3. 操作许可（逐项审批）：${approvalModeLabel(authorization.approvalMode)}，当前 ${authorization.operationGrants} 条仍有效。`,
		`   ${OPERATION_GRANT_LIFETIME}`,
		`   计划模式：${authorization.plan ? "开（禁止写入和命令执行，与审批档位独立）" : "关"}`,
	].join("\n");
}

export type AuthorizationTrigger = "model" | "new" | "fork" | "resume" | "steer" | "preset" | "approval";

const TRIGGER_LABELS: Record<AuthorizationTrigger, string> = {
	model: "模型已切换。",
	new: "已开始空白会话。",
	fork: "已创建对话分支。",
	resume: "旧会话已恢复。",
	steer: "运行中引导已提交。",
	preset: "预设已切换。",
	approval: "授权方式已切换。",
};

function grantKey(grant: AuthorizationSnapshot["temporaryGrants"][number]): string {
	return `${grant.kind}:${grant.key}:${grant.scope ?? ""}:${grant.label}`;
}

/**
 * Reports what the event actually kept and cleared by comparing live state
 * before and after it. This replaces vague “授权已重置” copy.
 */
export function authorizationTransitionNotice(
	trigger: AuthorizationTrigger,
	before: AuthorizationSnapshot,
	after: AuthorizationSnapshot,
	detail?: string,
): string {
	const lines = [detail ? `${TRIGGER_LABELS[trigger]}${detail}` : TRIGGER_LABELS[trigger]];
	const beforeTools = new Set(before.activeTools);
	const afterTools = new Set(after.activeTools);
	const keptTools = after.activeTools.filter(name => beforeTools.has(name));
	const addedTools = after.activeTools.filter(name => !beforeTools.has(name));
	const removedTools = before.activeTools.filter(name => !afterTools.has(name));
	if (!addedTools.length && !removedTools.length)
		lines.push(`保留：可用工具 ${after.activeTools.length} 项（${keptTools.length ? keptTools.join("、") : "无"}）。`);
	else {
		if (addedTools.length) lines.push(`新增工具：${addedTools.join("、")}。`);
		if (removedTools.length) lines.push(`移除工具：${removedTools.join("、")}。`);
		if (keptTools.length) lines.push(`保留工具：${keptTools.join("、")}。`);
	}
	const beforeGrants = new Map(before.temporaryGrants.map(grant => [grantKey(grant), grant]));
	const afterGrants = new Map(after.temporaryGrants.map(grant => [grantKey(grant), grant]));
	const keptGrants = [...afterGrants].filter(([key]) => beforeGrants.has(key)).map(([, grant]) => grant);
	const clearedGrants = [...beforeGrants].filter(([key]) => !afterGrants.has(key)).map(([, grant]) => grant);
	if (keptGrants.length)
		lines.push(
			`保留临时授权 ${keptGrants.length} 项：${keptGrants.map(grant => grant.label).join("、")}；${TEMPORARY_GRANT_LIFETIME}`,
		);
	else if (beforeGrants.size === 0 && afterGrants.size === 0) lines.push("临时授权：无。");
	if (clearedGrants.length)
		lines.push(`清除临时授权 ${clearedGrants.length} 项：${clearedGrants.map(grant => grant.label).join("、")}。`);
	if (before.operationGrants > 0 && after.operationGrants === 0)
		lines.push(`清除操作许可 ${before.operationGrants} 条；下一次写入或命令会重新询问。`);
	else if (after.operationGrants > 0)
		lines.push(
			`保留操作许可 ${after.operationGrants} 条，仅对完全相同的请求有效；${OPERATION_GRANT_LIFETIME}`,
		);
	else lines.push("操作许可：当前没有缓存许可；下一次写入或命令会按当前审批方式询问。");
	lines.push(`审批档位：${approvalModeLabel(after.approvalMode)}；计划模式：${after.plan ? "开" : "关"}。`);
	return lines.join("\n");
}

/** Steer is known to clear operation permits before its result is observable. */
export function steeringAuthorizationNotice(authorization: AuthorizationSnapshot): string {
	return [
		"运行中引导会在下一次可接收步骤生效。",
		`可用工具 ${authorization.activeTools.length} 项和临时授权 ${authorization.temporaryGrants.length} 项保留。`,
		authorization.operationGrants > 0
			? `届时将清空 ${authorization.operationGrants} 条操作许可；之后的写入或命令会重新询问。`
			: "当前没有待清空的操作许可。",
		`${TEMPORARY_GRANT_LIFETIME}`,
	].join("\n");
}

export function formatPresetCapabilities(capabilities: PresetCapabilities): string {
	const yes = "可用";
	const no = "不可用";
	return [
		`读取：${capabilities.read ? yes : no}`,
		`写入文件：${capabilities.write ? yes : no}`,
		`运行命令：${capabilities.execute ? yes : no}`,
		`联网：${capabilities.network ? yes : no}`,
		`搜索：${capabilities.search ? yes : no}`,
		`MCP 外部工具：${capabilities.mcp ? yes : no}`,
		`工具 ${capabilities.tools} 个 · 技能 ${capabilities.skills} 个 · 指令 ${capabilities.instructions} 个`,
	].join(" · ");
}

export const PRESET_SWITCH_LIFETIME =
	"切换预设会重启工作进程：可用工具按新预设重新载入；临时工具/技能/MCP 授权和本会话操作许可全部清空。";

/** Short status-line form; the full document keeps every source and reason. */
export function projectRulesStatusLabel(rules: ProjectRulesSnapshot): string {
	const agents = rules.sources.find(source => source.kind === "agents");
	const instructions = rules.sources.filter(source => source.kind === "instruction" && source.loaded).length;
	if (agents?.loaded)
		return instructions ? `AGENTS.md+${instructions}` : "AGENTS.md";
	const reason = rules.mode === "light" ? "未加载（聊天）" : `未加载${instructions ? `·指令${instructions}` : ""}`;
	return reason;
}

/** Read-only document shared by the TUI `/rules` command and GUI settings. */
export function formatProjectRules(rules: ProjectRulesSnapshot): string {
	const lines = [
		"项目规则来源 · 只读",
		`工作目录：${rules.cwd}`,
		`入口：${rules.surface === "workbench" ? "浏览器工作台" : "终端"} · 模式：${rules.mode === "light" ? "轻量/纯聊天" : "常规执行"}${rules.preset ? ` · 预设 ${rules.preset}` : ""}`,
	];
	for (const source of rules.sources) {
		const name = source.kind === "agents" ? "AGENTS.md" : source.path;
		lines.push(`${name}：${source.loaded ? "已加载" : `未加载${source.reason ? ` — ${source.reason}` : ""}`}`);
	}
	if (rules.skipped) lines.push(`跳过原因：${rules.skipped}`);
	lines.push(
		"适用范围：浏览器工作台执行任务时会读取当前目录的 AGENTS.md 和已选指令文件；终端入口、轻量/纯聊天模式和聊天窗人设不会自动读取项目规则或扩大读取范围。",
		"项目规则不是权限：写入、命令、联网和 MCP 仍按授权方式与逐项审批处理。",
	);
	return lines.join("\n");
}

export function formatApprovalTimeout(ms: number): string {
	if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
	if (ms % 1_000 === 0) return `${ms / 1_000} 秒`;
	return `${ms} 毫秒`;
}
