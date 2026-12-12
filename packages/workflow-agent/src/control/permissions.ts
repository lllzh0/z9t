import { fullAccessConfirmation } from "@z9t/workflow-ui-protocol";
import type { ApprovalMode } from "../policy/policy";
import type { RunState } from "../runtime/state";

/** Everything the user must see before isolation is turned off. */
export interface FullAccessDetails {
	title: string;
	body: string;
	cwd: string;
	connections: readonly string[];
}

/** Surface hooks the shared authorization switch needs from the caller. */
export interface ApprovalModeHost {
	/** Throws when the session cannot change authorization right now. */
	ensureIdle(): void;
	/** Surface-specific user feedback after the switch succeeded. */
	notify?(message: string): void;
	/**
	 * Interactive surfaces ask here before dropping command isolation. Returning
	 * false must leave both the policy and the sandbox untouched.
	 */
	confirmFullAccess?(details: FullAccessDetails): Promise<boolean>;
	/**
	 * Headless callers that already obtained an informed confirmation (the GUI
	 * asks in the browser and sends it with the command) set this instead.
	 */
	fullAccessConfirmed?: boolean;
}

export function approvalModeNotice(mode: ApprovalMode): string {
	const lifetime =
		"本次切换清空了之前缓存的逐项操作许可；临时工具/技能/MCP 授权保留到本次Agent运行结束。";
	return `${
		mode === "full"
			? "本会话已完整授权（无沙箱）：不再逐项批准，命令不使用沙箱，可访问工作区外文件和网络。重启后不会继承。"
			: mode === "auto"
				? "自动授权已启用：普通操作自动批准；高风险、判断不清或审核失败时询问你。审核会增加模型请求。"
				: "手动授权已启用：副作用需要逐项批准。"
	}${lifetime}`;
}

/** Builds the pre-decision explanation from live connections instead of static copy. */
export function fullAccessDetails(state: Pick<RunState, "cwd" | "mcp">): FullAccessDetails {
	const connections = state.mcp
		.status()
		// Disabled and invalid entries are configuration, not live connections;
		// they would make the warning claim a disconnect that cannot happen.
		.filter(entry => entry.status !== "disabled" && entry.status !== "invalid")
		.map(entry => entry.name);
	return { ...fullAccessConfirmation({ cwd: state.cwd, connections }), cwd: state.cwd, connections };
}

/**
 * Switches the approval mode together with everything that mode implies.
 *
 * The sandbox and the temporary MCP connections must follow the policy: leaving
 * `full` must re-enable the command sandbox and close servers that were started
 * without it, and switching while work is running would apply the mode to an
 * in-flight action. Both surfaces share this function so they cannot drift.
 *
 * Full access is confirmed before anything is disconnected, so a cancel leaves
 * the actual policy, the sandbox and external connections exactly as they were.
 */
export async function applyApprovalMode(state: RunState, mode: ApprovalMode, host: ApprovalModeHost): Promise<boolean> {
	host.ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再切换授权方式");
	const changed = state.policy.approvalMode !== mode;
	if (mode === "full" && changed && !host.fullAccessConfirmed) {
		if (!host.confirmFullAccess)
			throw new Error("切换到完整授权前需要先确认影响范围；请从界面确认后再切换");
		if (!(await host.confirmFullAccess(fullAccessDetails(state)))) return false;
	}
	if (!changed) return false;
	// The confirmation can take time; re-check before disconnecting anything so a
	// turn that started meanwhile is not disturbed by a switch that will fail.
	host.ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务正在运行，未切换授权方式");
	// A server launched in full mode must not survive a return to sandboxed mode.
	await Promise.all(state.mcp.status().map(entry => state.mcp.disconnect(entry.name)));
	state.policy.setApprovalMode(mode);
	state.sandbox.fullAccess = mode === "full";
	host.notify?.(approvalModeNotice(mode));
	return true;
}
