import { expect, test } from "bun:test";
import { formatResourceStatus } from "../src/tui/resource-status";

test("terminal resource status separates active, enabled-inactive, disabled, temporary and unavailable tools", () => {
	const text = formatResourceStatus([
		{ id: "tool:read", kind: "tool", name: "read", enabled: true, active: true },
		{ id: "tool:goal", kind: "tool", name: "goal", enabled: true, active: false },
		{ id: "tool:write", kind: "tool", name: "write", enabled: false, active: false },
		{ id: "tool:edit", kind: "tool", name: "edit", enabled: false, active: true, temporary: true },
		{
			id: "tool:mcp_call",
			kind: "tool",
			name: "mcp_call",
			enabled: false,
			active: false,
			unavailable: true,
			reason: "未配置或未选择 MCP 服务",
		},
		{ id: "tool:job_output", kind: "tool", name: "job_output", enabled: false, active: false, scoped: true },
		{ id: "skill:visible", kind: "skill", name: "visible", enabled: true, active: true },
		{ id: "skill:temporary", kind: "skill", name: "temporary", enabled: false, active: false, temporary: true },
	]);
	expect(text).toContain("3 项可用");
	expect(text).toContain("1 项已开启但未生效");
	expect(text).toContain("1 项已关闭");
	expect(text).toContain("2 项临时授权");
	expect(text).toContain("1 项任务收尾");
	expect(text).toContain("1 项不可用");
	for (const marker of [
		"● 可用  read",
		"◐ 已开启 · 未生效  goal",
		"○ 已关闭  write",
		"◐ 临时授权  edit",
		"◐ 任务收尾（仅关联任务）  job_output",
		"! 不可用  mcp_call",
		"mcp_call：未配置或未选择 MCP 服务",
		"临时授权保留到本次Agent运行结束",
		"不能通过开关伪装为可用",
	])
		expect(text).toContain(marker);
});
