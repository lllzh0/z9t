import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import {
	approvalModeLabel,
	formatAuthorizationLayers,
	projectRulesStatusLabel,
} from "@z9t/workflow-ui-protocol";
import type { RunState } from "../runtime/state";
import type { ApprovalMode } from "../policy/policy";
import { applyApprovalMode } from "../control/permissions";
import { authorizationSnapshot } from "../runtime/authorization";
import { projectRulesSnapshot } from "../project/rules";

export function permissionLabel(mode: ApprovalMode): string {
	return approvalModeLabel(mode);
}

export function updateProductStatus(state: RunState, ctx: Pick<ExtensionContext, "ui">): void {
	const authorization = authorizationSnapshot(state);
	const rules = projectRulesSnapshot(state);
	const model = state.models ? ` · 模型连接 ${state.models.current().key}` : "";
	ctx.ui.setStatus(
		"my-agent",
		`z9t${state.preset ? ` · 预设 ${state.preset.id}` : ""} · ${state.light ? "轻量 · " : ""}${state.policy.mode === "plan" ? "计划" : "执行"} · ${permissionLabel(state.policy.approvalMode)}${model} · 工具 ${authorization.activeTools.length} · 临时 ${authorization.temporaryGrants.length} · 许可 ${authorization.operationGrants} · 规则 ${projectRulesStatusLabel(rules)}`,
	);
}

/** Layer state plus the policy facts the previous JSON permission view showed. */
export function authorizationStatusText(
	state: RunState,
	session?: { getEnabledToolNames(): string[] },
): string {
	const domains = state.config?.sandbox?.allowedDomains ?? [];
	return [
		formatAuthorizationLayers(authorizationSnapshot(state, session)),
		"",
		`命令沙箱：${state.sandbox?.status ?? "未知"}`,
		`允许联网域名：${domains.length ? domains.join("、") : "未允许（完整授权除外）"}`,
	].join("\n");
}

export async function selectPermissions(
	state: RunState,
	ctx: ExtensionContext,
	input: string,
	ensureIdle: () => void,
): Promise<void> {
	ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再切换授权方式");
	let mode: ApprovalMode;
	if (input) {
		if (input !== "manual" && input !== "auto" && input !== "full")
			throw new Error("用法：/permissions [manual|auto|full]");
		mode = input;
	} else {
		if (!ctx.hasUI) throw new Error("请明确输入 /permissions manual、auto 或 full");
		const labels = [
			`${permissionLabel("manual")}：逐项确认副作用`,
			`${permissionLabel("auto")}：普通操作自动批准，高风险再询问`,
			`${permissionLabel("full")}：无需批准，可访问整台机器和网络，不使用命令沙箱`,
		];
		const choice = await ctx.ui.select(`授权方式（当前：${permissionLabel(state.policy.approvalMode)}）`, labels);
		if (!choice) return;
		mode = choice === labels[0] ? "manual" : choice === labels[1] ? "auto" : "full";
	}
	if (mode === "full" && !ctx.hasUI)
		throw new Error("完整授权需要人工确认；请在交互式终端中选择，或从浏览器工作台确认。");
	ensureIdle();
	await applyApprovalMode(state, mode, {
		ensureIdle,
		notify: message => ctx.ui.notify(message, "info"),
		// Cancelling here must not change the policy or disconnect anything. The
		// cursor starts on "No" so an accidental Enter keeps the current mode.
		...(ctx.hasUI
			? {
					confirmFullAccess: details =>
						ctx.ui.confirm(details.title, details.body, {
							signal: ctx.signal,
							initialIndex: 1,
						}),
				}
			: {}),
	});
	updateProductStatus(state, ctx);
}
