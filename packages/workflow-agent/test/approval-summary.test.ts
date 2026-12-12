import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	MAX_APPROVAL_TARGET_CHARS,
	MAX_APPROVAL_TOOL_CHARS,
	MAX_INTERACTION_DETAIL_CHARS,
	parsePendingInteraction,
} from "@z9t/workflow-ui-protocol";
import {
	approvalAnswerToPolicy,
	approvalFallbackDetail,
	approvalSummary,
	redactApprovalParameters,
	temporaryToolDetail,
} from "../src/gui/approval-summary";
import { Policy, type Request } from "../src/policy/policy";

const context = {
	cwd: "/workspace/project",
	sandbox: { fullAccess: false },
	policy: { settings: { allowNetwork: false } },
};

function command(overrides: Partial<Request> = {}): Request {
	return {
		tool: "bash",
		kind: "execute",
		target: "bun add left-pad",
		parameters: { timeoutMs: 120_000 },
		...overrides,
	};
}

test("manual approvals say a human was asked without a reviewer and keep the full command", () => {
	const summary = approvalSummary(command(), context);
	expect(summary).toMatchObject({
		tool: "bash",
		kind: "execute",
		target: "bun add left-pad",
		cwd: "/workspace/project",
		sandboxed: true,
		networkAllowed: false,
		timeoutMs: 120_000,
		review: { manual: true, risk: "unknown" },
	});
	expect(summary.review.reason).toContain("手动授权");
	expect(summary.parameters).toEqual({ timeoutMs: 120_000 });
});

test("an auto-escalated request carries the reviewer risk and reason", () => {
	const summary = approvalSummary(
		command({
			review: { decision: "ask", risk: "high", reason: "安装全局依赖会修改系统环境" },
		}),
		context,
	);
	expect(summary.review).toEqual({
		manual: false,
		risk: "high",
		reason: "安装全局依赖会修改系统环境",
	});
});

test("summary reflects no-sandbox and allowed network without inventing a timeout", () => {
	const summary = approvalSummary(command({ parameters: { gitWrite: true } }), {
		cwd: "/elsewhere",
		sandbox: { fullAccess: true },
		policy: { settings: { allowNetwork: true } },
	});
	expect(summary.sandboxed).toBe(false);
	expect(summary.networkAllowed).toBe(true);
	expect(summary.timeoutMs).toBeUndefined();
	expect(summary.parameters).toEqual({ gitWrite: true });
});

test("display parameters redact sensitive keys and nested arrays", () => {
	const summary = approvalSummary(
		command({
			parameters: {
				timeoutMs: 120_000,
				arguments: {
					env: { HOME: "/home/test" },
					token: "plain-token",
					auth: "plain-auth",
					credentials: "plain-credentials",
					apiKey: "plain-key",
					password: "plain-password",
					secret: "plain-secret",
					authorization: "plain-authorization",
					nested: [{ credentials: "nested-secret" }, { keep: "value" }],
				},
			},
		}),
		context,
	);
	expect(summary.parameters).toEqual({
		timeoutMs: 120_000,
		arguments: {
			env: "[REDACTED]",
			token: "[REDACTED]",
			auth: "[REDACTED]",
			credentials: "[REDACTED]",
			apiKey: "[REDACTED]",
			password: "[REDACTED]",
			secret: "[REDACTED]",
			authorization: "[REDACTED]",
			nested: [{ credentials: "[REDACTED]" }, { keep: "value" }],
		},
	});
});

test("display redaction drops prototype keys and masks secret-looking values", () => {
	const redacted = redactApprovalParameters({
		arguments: {
			constructor: "x",
			prototype: "y",
			plain: "Bearer token-value",
			list: ["sk-abc123"],
			" token": "padded-secret",
			" env ": "padded-env",
			" __proto__ ": "padded-prototype",
		},
	}) as { arguments: Record<string, unknown> };
	expect(Object.hasOwn(redacted.arguments, "constructor")).toBe(false);
	expect(Object.hasOwn(redacted.arguments, "prototype")).toBe(false);
	expect(Object.hasOwn(redacted.arguments, " __proto__ ")).toBe(false);
	expect(redacted.arguments.plain).toBe("[REDACTED]");
	expect(redacted.arguments.list).toEqual(["[REDACTED]"]);
	expect(redacted.arguments[" token"]).toBe("[REDACTED]");
	expect(redacted.arguments[" env "]).toBe("[REDACTED]");
});

test("the legacy detail is redacted when no summary can be sent", () => {
	const detail = approvalFallbackDetail(
		command({ parameters: { arguments: { token: "secret", nested: [{ env: "HOME" }] } } }),
	);
	expect(detail).toContain("token");
	expect(detail).toContain("[REDACTED]");
	expect(detail).not.toContain("secret");
	expect(detail).not.toContain("HOME");
});

test("temporary tool details redact reasons and arguments", () => {
	const reason = temporaryToolDetail("Bearer secret-token", {});
	expect(reason).toContain("[REDACTED]");
	expect(reason).not.toContain("secret-token");
	const args = temporaryToolDetail("", { arguments: { token: "plain-token", nested: [{ env: "HOME" }] } });
	expect(args).toContain("[REDACTED]");
	expect(args).not.toContain("plain-token");
	expect(args).not.toContain("HOME");
	const huge = temporaryToolDetail("x".repeat(MAX_INTERACTION_DETAIL_CHARS + 100), {});
	expect(huge.length).toBeLessThanOrEqual(MAX_INTERACTION_DETAIL_CHARS);
	expect(huge.endsWith("…")).toBe(true);
	expect(temporaryToolDetail("secret\0tail", {})).not.toContain("\0");
});

test("long MCP display names are truncated while the exact target is preserved", () => {
	const tool = `mcp-call:${"s".repeat(MAX_APPROVAL_TOOL_CHARS + 100)}/tool`;
	const summary = approvalSummary(command({ tool }), context);
	expect(summary.tool.length).toBeLessThanOrEqual(MAX_APPROVAL_TOOL_CHARS);
	expect(summary.tool.endsWith("…")).toBe(true);
	expect(summary.target).toBe("bun add left-pad");
});

test("huge targets are truncated for display instead of becoming invalid", () => {
	const target = "x".repeat(MAX_APPROVAL_TARGET_CHARS + 10);
	const summary = approvalSummary(command({ target }), context);
	expect(summary.target.length).toBeLessThanOrEqual(MAX_APPROVAL_TARGET_CHARS);
	expect(summary.target.endsWith("…")).toBe(true);
	expect(summary.target).not.toBe(target);
});

test("fractional timeouts are rounded for display", () => {
	const summary = approvalSummary(command({ parameters: { timeoutMs: 1000.6 } }), context);
	expect(summary.timeoutMs).toBe(1001);
});

test("a produced summary with model argument names passes the pending-card validator", () => {
	const summary = approvalSummary(
		command({
			tool: `mcp-call:${"s".repeat(300)}/tool`,
			parameters: {
				arguments: {
					env: { HOME: "/home/test" },
					token: "plain-token",
					nested: [{ credentials: "plain-credentials" }],
				},
			},
		}),
		context,
	);
	const pending = {
		requestId: "interaction-produced",
		scope: { kind: "runtime", projectId: "p", presetId: "default", sessionId: "s", generation: 1 },
		kind: "approval",
		title: "允许调用工具？",
		approvalSummary: summary,
		createdAt: 1,
	} as const;
	expect(() => parsePendingInteraction(pending)).not.toThrow();
	expect(summary.parameters).toMatchObject({
		arguments: { env: "[REDACTED]", token: "[REDACTED]", nested: [{ credentials: "[REDACTED]" }] },
	});
});

test("a denial reason survives normalization while a plain deny stays a string", () => {
	expect(approvalAnswerToPolicy({ kind: "approval", decision: "deny", reason: "  改用项目依赖  " })).toEqual({
		decision: "deny",
		reason: "改用项目依赖",
	});
	expect(approvalAnswerToPolicy({ kind: "approval", decision: "deny" })).toBe("deny");
	expect(approvalAnswerToPolicy({ kind: "approval", decision: "once" })).toBe("once");
	expect(approvalAnswerToPolicy({ kind: "approval", decision: "session" })).toBe("session");
});

test("a reason attaches only to denial and never rewrites an approval", () => {
	expect(approvalAnswerToPolicy({ kind: "approval", decision: "once", reason: "ignored" })).toBe("once");
});

test("deny with a reason rejects the policy request with that reason in the error", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "approval-reason-"));
	try {
		const policy = new Policy(root, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => ({ decision: "deny", reason: "不要安装全局依赖" }));
		await expect(policy.authorize(command())).rejects.toThrow("操作被拒绝：不要安装全局依赖");
		expect(policy.audit.at(-1)).toMatchObject({ decision: "deny", denialReason: "不要安装全局依赖" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a plain deny keeps the original message", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "approval-plain-deny-"));
	try {
		const policy = new Policy(root, { readRoots: [], writeRoots: [], allowNetwork: false });
		policy.setApprover(async () => "deny");
		await expect(policy.authorize(command())).rejects.toThrow("操作被拒绝；未获得本次请求的授权");
		expect(policy.audit.at(-1)).toMatchObject({ decision: "deny" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
