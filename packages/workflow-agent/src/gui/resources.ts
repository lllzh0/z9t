import * as path from "node:path";
import type { ResourceState, ResourceSummary } from "@z9t/workflow-ui-protocol";
import { redact } from "../storage";
import { resourceDisabled } from "../runtime/resources";
import type { RunState } from "../runtime/state";

function skillDescription(value: string | undefined): string | undefined {
	return value === undefined ? undefined : String(redact(value)).slice(0, 12_000);
}

function toolState(
	enabled: boolean,
	temporary: boolean,
	scoped: boolean,
	active: boolean,
	available: boolean,
): ResourceState {
	if (!available) return "unavailable";
	if (!enabled && temporary) return "temporary";
	if (!enabled && scoped) return "scoped";
	if (!enabled) return "disabled";
	return active ? "active" : "enabled-inactive";
}

/**
 * Resource list for the workbench. It is derived from the same objects the
 * next request uses (`TemporaryTools`, `TemporarySkills`, `TemporaryMcp`) so a
 * displayed "available" entry cannot be based only on saved configuration.
 */
export function resourceSummaries(
	state: RunState,
	activeTools: readonly string[] = [],
): ResourceSummary[] {
	if (state.light) return [];
	const summaries: ResourceSummary[] = [];
	for (const tool of state.toolAccess?.states(activeTools) ?? []) {
		const resourceState = toolState(tool.enabled, tool.temporary, tool.scoped, tool.active, tool.available);
		summaries.push({
			kind: "tool",
			key: tool.name,
			enabled: tool.enabled,
			temporary: tool.temporary,
			label: tool.label,
			state: resourceState,
			...(tool.reason ? { stateReason: tool.reason } : {}),
		});
	}
	// Native goal mode owns its lifecycle tool; it is selectable like a product
	// tool but only becomes active inside goal mode.
	if (state.toolAccess && !summaries.some(resource => resource.kind === "tool" && resource.key === "goal")) {
		const enabled = !resourceDisabled(state.config, "tool:goal");
		summaries.push({
			kind: "tool",
			key: "goal",
			enabled,
			temporary: false,
			label: "持续推进目标",
			state: enabled ? (activeTools.includes("goal") ? "active" : "enabled-inactive") : "disabled",
			...(enabled ? { stateReason: "进入目标模式后才可用" } : {}),
		});
	}

	const skills = new Map<string, ResourceSummary>();
	const addSkill = (entry: ResourceSummary) => {
		const previous = skills.get(entry.key);
		if (!previous) {
			skills.set(entry.key, entry);
			return;
		}
		// A runtime candidate carries the description, temporary flag and error.
		skills.set(entry.key, {
			...previous,
			...entry,
			description: entry.description ?? previous.description,
			state: entry.state ?? previous.state,
			stateReason: entry.stateReason ?? previous.stateReason,
		});
	};
	for (const entry of state.resources.entries) {
		if (entry.kind !== "skill") continue;
		const name = entry.name ?? path.basename(entry.path, path.extname(entry.path));
		addSkill({
			kind: "skill",
			key: name,
			enabled: entry.selected,
			temporary: false,
			label: name,
			state: entry.selected ? (entry.loaded ? "active" : "enabled-inactive") : "disabled",
		});
	}
	for (const skill of state.resources.skills) {
		if (skill.hide) continue;
		addSkill({
			kind: "skill",
			key: skill.name,
			enabled: true,
			temporary: false,
			label: skill.name,
			description: skillDescription(skill.description),
			state: "active",
		});
	}
	for (const candidate of state.skillAccess?.list() ?? []) {
		if (candidate.hidden) continue;
		addSkill({
			kind: "skill",
			key: candidate.name,
			enabled: candidate.enabled,
			temporary: candidate.temporary,
			label: candidate.name,
			description: skillDescription(candidate.description),
			state: candidate.error
				? "unavailable"
				: candidate.temporary && !candidate.enabled
					? "temporary"
					: candidate.enabled
						? "active"
						: "disabled",
			...(candidate.error ? { stateReason: candidate.error } : {}),
		});
	}
	summaries.push(...skills.values());

	const statuses = state.mcp.status();
	for (const grant of state.mcpAccess?.grants() ?? []) {
		const service = statuses.find(entry => entry.name === grant.server);
		const connection = service?.status ?? "未连接";
		const scope = grant.scope === "connection" ? "后台连接" : "单工具授权";
		const reason = grant.stale
			? "配置或工具目录已变化，授权不再匹配；请撤销后重新申请"
			: service?.error
				? `服务连接异常：${service.error}`
				: undefined;
		summaries.push({
			kind: "mcp",
			key: grant.key,
			enabled: grant.baseline,
			temporary: true,
			label: grant.label,
			description: `${scope} · 服务状态：${connection} · 到期：${grant.expires}`,
			state: grant.stale ? "unavailable" : "temporary",
			...(reason ? { stateReason: reason } : {}),
			server: grant.server,
			...(grant.tool ? { tool: grant.tool } : {}),
			scope: grant.scope,
			expires: grant.expires,
		});
	}
	return summaries;
}

/** The GUI can show state and revoke temporary grants; it cannot toggle selection. */
export function resourceNotice(state: RunState): string | undefined {
	if (state.light)
		return (
			"当前预设为轻量/纯聊天模式：未加载工具、技能、MCP 或指令文件。" +
			"要使用资源，请切换到常规预设并重启。"
		);
	return [
		"普通工具/技能的启用或停用、技能导入和 MCP 服务登记保存在配置或预设定义中；",
		"此面板只显示实际状态并允许撤销临时授权。终端可用 /resources 与 /mcp temporary 管理。",
	].join("");
}

/**
 * Revoke exactly one displayed resource. A failed MCP revoke throws after the
 * grant was removed; callers must still publish the new list so the UI keeps
 * the true state instead of restoring the optimistic one.
 */
export async function revokeResource(
	state: RunState,
	kind: "tool" | "skill" | "mcp",
	key: string,
	activeTools: readonly string[] = [],
): Promise<ResourceSummary[]> {
	if (kind === "tool") {
		if (!state.toolAccess) throw new Error("当前运行没有工具临时授权");
		if (!state.access?.entries("tool").some(entry => entry.key === key))
			throw new Error("该工具的临时授权已不存在；请刷新资源列表后重试。");
		state.toolAccess.revoke(key);
	} else if (kind === "skill") {
		if (!state.skillAccess) throw new Error("当前运行没有技能临时授权");
		if (!state.access?.entries("skill").some(entry => entry.key === key))
			throw new Error("该技能的临时授权已不存在；请刷新资源列表后重试。");
		state.skillAccess.revoke(key);
	} else {
		if (!state.mcpAccess) throw new Error("当前运行没有 MCP 临时授权；请刷新资源列表后重试");
		await state.mcpAccess.revokeGrant(key);
	}
	return resourceSummaries(state, activeTools);
}
