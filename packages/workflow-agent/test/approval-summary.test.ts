import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { approvalAnswerToPolicy, approvalSummary } from "../src/gui/approval-summary";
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
