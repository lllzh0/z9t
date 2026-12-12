import { expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { applyApprovalMode, fullAccessDetails } from "../src/control/permissions";
import { authorizationStatusText, permissionLabel, selectPermissions } from "../src/tui/permissions";
import type { ApprovalMode } from "../src/policy/policy";
import type { RunState } from "../src/runtime/state";

interface StubOptions {
	jobs?: boolean;
	mcp?: string[];
	mode?: ApprovalMode;
	notify?: (message: string) => void;
}

function stubState(options: StubOptions = {}) {
	const events: string[] = [];
	const notices: string[] = [];
	let mode: ApprovalMode = options.mode ?? "manual";
	const state = {
		cwd: "/workspace/project",
		policy: {
			get approvalMode() {
				return mode;
			},
			setApprovalMode: (next: ApprovalMode) => {
				mode = next;
				events.push(`mode:${next}`);
			},
		},
		sandbox: { fullAccess: false },
		jobs: { hasActiveJobs: options.jobs ?? false },
		mcp: {
			status: () => (options.mcp ?? []).map(name => ({ name })),
			disconnect: async (name: string) => {
				events.push(`disconnect:${name}`);
			},
		},
	} as unknown as RunState;
	return {
		state,
		events,
		notices,
		notify: (message: string) => {
			notices.push(message);
		},
	};
}

test("full authorization disables the sandbox and leaving it re-enables it", async () => {
	const { state, events, notices, notify } = stubState({ mcp: ["server-a", "server-b"] });
	await applyApprovalMode(state, "full", {
		ensureIdle: () => {},
		notify,
		fullAccessConfirmed: true,
	});
	expect(state.sandbox.fullAccess).toBe(true);
	expect(events).toContain("mode:full");

	events.length = 0;
	await applyApprovalMode(state, "manual", { ensureIdle: () => {}, notify });
	// A server started under full access must be closed before the sandbox returns.
	expect(events).toEqual(["disconnect:server-a", "disconnect:server-b", "mode:manual"]);
	expect(state.sandbox.fullAccess).toBe(false);
	expect(notices.join(" ")).toContain("手动授权");
});

test("cancelling the full-access confirmation changes nothing and keeps the current mode", async () => {
	const { state, events } = stubState({ mcp: ["server-a"] });
	let shown = "";
	const changed = await applyApprovalMode(state, "full", {
		ensureIdle: () => {},
		confirmFullAccess: async details => {
			shown = `${details.title}\n${details.body}`;
			return false;
		},
	});
	expect(changed).toBe(false);
	expect(state.sandbox.fullAccess).toBe(false);
	expect(events).toEqual([]);
	expect(shown).toContain("命令不再使用沙箱隔离");
	expect(shown).toContain("/workspace/project");
	expect(shown).toContain("server-a");
	expect(shown).toContain("重启");
});

test("full-access confirmation names every risk and does not require a confirmation word", () => {
	const details = fullAccessDetails(stubState({ mcp: ["server-a", "server-b"] }).state);
	expect(details.title).toBe("切换到完整授权（无沙箱）？");
	expect(details.body).toContain("不再逐项批准");
	expect(details.body).toContain("工作区之外");
	expect(details.body).toContain("网络");
	expect(details.body).toContain("命令不再使用沙箱隔离");
	expect(details.body).toContain("计划模式仍禁止写入和命令执行");
	expect(details.body).toContain("当前工作目录：/workspace/project");
	expect(details.body).toContain("server-a、server-b");
	expect(details.body).toContain("仅对本次会话生效");
	expect(details.body).toContain("重启");
	expect(details.body).toContain("不需要输入确认词");
});

test("the confirmation lists only live MCP connections", () => {
	const details = fullAccessDetails({
		cwd: "/workspace/project",
		mcp: {
			status: () => [
				{ name: "connected", status: "connected" },
				{ name: "disabled", status: "disabled" },
				{ name: "invalid", status: "invalid" },
				{ name: "error", status: "error" },
			],
		},
	} as unknown as Pick<RunState, "cwd" | "mcp">);
	expect(details.connections).toEqual(["connected", "error"]);
});

function stubContext(options: { hasUI: boolean; confirm?: () => Promise<boolean> }) {
	const statuses: string[] = [];
	const ctx = {
		hasUI: options.hasUI,
		signal: undefined,
		ui: {
			confirm: async () => options.confirm?.() ?? false,
			notify: () => {},
			setStatus: (_key: string, text: string | undefined) => {
				if (text) statuses.push(text);
			},
		},
	} as unknown as ExtensionContext;
	return { ctx, statuses };
}

test("cancelling the TUI full-access confirmation leaves policy, sandbox and connections unchanged", async () => {
	const { state, events, notices } = stubState({ mcp: ["server-a"] });
	const { ctx, statuses } = stubContext({ hasUI: true, confirm: async () => false });
	await selectPermissions(state, ctx, "full", () => {});
	expect(events).toEqual([]);
	expect(state.sandbox.fullAccess).toBe(false);
	expect(notices).toEqual([]);
	expect(statuses.at(-1)).toContain("手动授权");
});

test("the TUI refuses full access without a human-facing surface", async () => {
	const { state, events } = stubState({ mcp: ["server-a"] });
	const { ctx } = stubContext({ hasUI: false });
	await expect(selectPermissions(state, ctx, "full", () => {})).rejects.toThrow("人工确认");
	expect(events).toEqual([]);
	expect(state.sandbox.fullAccess).toBe(false);

	// Lower levels do not need a dialog and still work on a headless host.
	await selectPermissions(state, ctx, "auto", () => {});
	expect(events).toEqual(["disconnect:server-a", "mode:auto"]);
});

test("a headless caller without an informed confirmation is refused before mutation", async () => {
	const { state, events } = stubState({ mcp: ["server-a"] });
	await expect(applyApprovalMode(state, "full", { ensureIdle: () => {} })).rejects.toThrow("确认");
	expect(events).toEqual([]);
	expect(state.sandbox.fullAccess).toBe(false);
});

test("both surfaces expose the same authorization names", () => {
	expect(permissionLabel("manual")).toBe("手动授权");
	expect(permissionLabel("auto")).toBe("自动授权");
	expect(permissionLabel("full")).toBe("完整授权（无沙箱）");
});

test("running work or an active background job refuses the switch before mutating state", async () => {
	const busy = stubState({ jobs: true, mcp: ["server-a"] });
	await expect(
		applyApprovalMode(busy.state, "full", {
			ensureIdle: () => {},
			notify: busy.notify,
			fullAccessConfirmed: true,
		}),
	).rejects.toThrow("后台任务");
	expect(busy.events).toEqual([]);

	const running = stubState({ mcp: ["server-a"] });
	await expect(
		applyApprovalMode(running.state, "full", {
			ensureIdle: () => {
				throw new Error("回答仍在运行");
			},
			notify: running.notify,
		}),
	).rejects.toThrow("回答仍在运行");
	expect(running.events).toEqual([]);
	expect(running.state.sandbox.fullAccess).toBe(false);
});

test("authorization view keeps sandbox and network facts beside the three layers", () => {
	const { state } = stubState({ mode: "manual" });
	Object.assign(state.sandbox, { status: "已启用（fixture-sandbox）" });
	Object.assign(state, {
		config: { sandbox: { allowedDomains: ["example.test"] } },
		policy: { ...state.policy, grantCount: 1 },
		resources: { entries: [], instructions: [], skills: [] },
	});
	const text = authorizationStatusText(state);
	expect(text).toContain("授权分三层");
	expect(text).toContain("可用工具");
	expect(text).toContain("命令沙箱：已启用（fixture-sandbox）");
	expect(text).toContain("允许联网域名：example.test");
});
