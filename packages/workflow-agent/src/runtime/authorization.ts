import type {
	AuthorizationGrantSnapshot,
	AuthorizationSnapshot,
	AuthorizationTrigger,
} from "@z9t/workflow-ui-protocol";
import {
	OPERATION_GRANT_LIFETIME,
	TEMPORARY_GRANT_LIFETIME,
	authorizationTransitionNotice,
} from "@z9t/workflow-ui-protocol";
import { parseMcpGrantKey } from "../mcp/temporary";
import type { RunState } from "./state";

interface ToolSession {
	getEnabledToolNames(): string[];
}

/** The actual next-request tool set, including grants not yet synced to the session. */
function activeToolNames(state: RunState, session?: ToolSession): string[] {
	const effective = state.liveResources?.effectiveTools();
	if (effective) return effective;
	if (session) return [...session.getEnabledToolNames()];
	return (state.liveResources?.list() ?? []).filter(item => item.kind === "tool" && item.active).map(item => item.name);
}

function grantLabel(state: RunState, kind: "tool" | "skill" | "mcp", key: string): string {
	if (kind === "tool") {
		const tool = state.toolAccess?.list().find(item => item.name === key);
		return tool ? `${tool.label} (${key})` : key;
	}
	if (kind === "skill") {
		const skill = state.skillAccess?.list().find(item => item.name === key);
		return `$${key}${skill?.description ? ` · ${skill.description}` : ""}`;
	}
	const parsed = parseMcpGrantKey(key);
	if (!parsed) return key;
	return parsed.scope === "connection" ? `${parsed.server} · 后台连接` : `${parsed.server}/${parsed.tool}`;
}

/**
 * Snapshot of the three authorization layers. It is display-only: building it
 * never grants, revokes or clears anything.
 */
export function authorizationSnapshot(state: RunState, session?: ToolSession): AuthorizationSnapshot {
	const temporaryGrants: AuthorizationGrantSnapshot[] = (state.access?.entries() ?? []).map(entry => ({
		kind: entry.kind,
		key: entry.key,
		label: grantLabel(state, entry.kind, entry.key),
		...(entry.kind === "mcp" ? { scope: parseMcpGrantKey(entry.key)?.scope } : { scope: "run" as const }),
		expires: "本次Agent运行结束",
	}));
	return {
		activeTools: activeToolNames(state, session),
		temporaryGrants,
		approvalMode: state.policy.approvalMode,
		operationGrants: state.policy.grantCount ?? 0,
		plan: state.policy.mode === "plan",
		light: state.light,
	};
}

/** Shared wording for model/new/resume/preset switches in both surfaces. */
export function authorizationTransition(
	trigger: AuthorizationTrigger,
	before: AuthorizationSnapshot,
	after: AuthorizationSnapshot,
	detail?: string,
): string {
	return authorizationTransitionNotice(trigger, before, after, detail);
}

export { OPERATION_GRANT_LIFETIME, TEMPORARY_GRANT_LIFETIME };
