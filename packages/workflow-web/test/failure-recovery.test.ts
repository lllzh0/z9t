import { expect, test } from "bun:test";
import type { TranscriptRecovery } from "@z9t/workflow-ui-protocol";
import { recoveryCanRequestReplay, recoveryReplayPlan, recoveryRetryNotice } from "../src/failure-recovery";

function recovery(overrides: Partial<TranscriptRecovery> = {}): TranscriptRecovery {
	return {
		kind: "network",
		delivery: "confirmed",
		retryable: true,
		completed: [
			{ name: "write", status: "failed", callId: "call_write", target: "src/report.md", summary: "disk full" },
			{ name: "bash", status: "failed", callId: "call_bash", target: "npm test", summary: "exit 1" },
		],
		unknown: [],
		...overrides,
	};
}

test("the replay plan lists only the calls the runtime said it would replay", () => {
	const full = recoveryReplayPlan(recovery(), [
		{ callId: "call_write", name: "write" },
		{ callId: "call_bash", name: "bash" },
	]);
	expect(full?.callIds).toEqual(["call_write", "call_bash"]);
	expect(full?.operations).toEqual([
		{
			callId: "call_write",
			name: "write",
			target: "src/report.md",
			lastResult: "disk full",
			risk: "可能重复写入或覆盖同一文件",
		},
		{
			callId: "call_bash",
			name: "bash",
			target: "npm test",
			lastResult: "exit 1",
			risk: "可能重复执行命令并产生新的副作用",
		},
	]);

	// Multiple failed batches in one user turn: the runtime replays only the
	// trailing batch, so the confirmation shows only that batch.
	const trailing = recoveryReplayPlan(recovery(), [{ callId: "call_bash", name: "bash" }]);
	expect(trailing?.callIds).toEqual(["call_bash"]);
	expect(trailing?.operations.map(item => item.name)).toEqual(["bash"]);
});

test("the replay button is offered for failed or unknown work; the runtime plan decides the batch", () => {
	expect(recoveryCanRequestReplay(recovery())).toBe(true);
	expect(recoveryCanRequestReplay(recovery({ completed: [{ name: "read", status: "succeeded", callId: "a" }] }))).toBe(
		false,
	);
	// A failed row without a call id, an unknown-only row and a truncated list
	// can still be worth querying; the runtime returns the authoritative ids.
	expect(recoveryCanRequestReplay(recovery({ completed: [{ name: "bash", status: "failed" }] }))).toBe(true);
	expect(recoveryCanRequestReplay(recovery({ completed: [], unknown: [{ name: "bash" }] }))).toBe(true);
	expect(recoveryCanRequestReplay(recovery({ truncated: true }))).toBe(true);
	expect(recoveryCanRequestReplay(undefined)).toBe(false);

	expect(recoveryReplayPlan(recovery(), [])).toBeUndefined();
	// A plan row the projection cannot describe still renders generically.
	expect(recoveryReplayPlan(recovery(), [{ callId: "not-in-recovery", name: "bash" }])?.operations[0]).toMatchObject({
		callId: "not-in-recovery",
		name: "bash",
		lastResult: "上次结果未在恢复摘要中显示",
	});
	expect(recoveryReplayPlan(undefined, [{ callId: "call_bash", name: "bash" }])?.callIds).toEqual(["call_bash"]);
	expect(recoveryReplayPlan(recovery({ truncated: true }), [{ callId: "call_bash", name: "bash" }])?.callIds).toEqual([
		"call_bash",
	]);
});

test("a runtime plan with an unknown/interrupted call still renders a confirmable row", () => {
	const unknownOnly = recovery({
		completed: [{ name: "read", status: "succeeded", callId: "call-ok", summary: "ok" }],
		unknown: [{ name: "bash", callId: "call-unknown", target: "rm data.txt" }],
	});
	expect(recoveryCanRequestReplay(unknownOnly)).toBe(true);
	const plan = recoveryReplayPlan(unknownOnly, [{ callId: "call-unknown", name: "bash" }]);
	expect(plan?.callIds).toEqual(["call-unknown"]);
	expect(plan?.operations[0]).toMatchObject({
		callId: "call-unknown",
		name: "bash",
		target: "rm data.txt",
		lastResult: "上次结果未在恢复摘要中显示",
		risk: "可能重复执行命令并产生新的副作用",
	});
	// Cancelling the confirmation sends no command; the ordinary continue
	// command and its no-replay shape are covered in state.test.ts.
});

test("the success notice reports the mode the runtime returned, not the click", () => {
	expect(recoveryRetryNotice({ mode: "continue", calls: [] })).toEqual({
		level: "info",
		message: "已继续上一轮；原有工具结果已保留，没有重新执行工具。",
	});
	const replay = recoveryRetryNotice({
		mode: "replay",
		calls: [
			{ callId: "call_write", name: "write" },
			{ callId: "call_bash", name: "bash" },
		],
	});
	expect(replay.level).toBe("warning");
	expect(replay.message).toContain("2 个工具操作");
	expect(replay.message).toContain("write、bash");
	// An older runtime without a receipt must not be described as "no replay".
	const unknown = recoveryRetryNotice(undefined);
	expect(unknown.level).toBe("info");
	expect(unknown.message).toContain("没有返回执行回执");
	expect(unknown.message).not.toContain("没有重新执行工具");
});

test("a failed write outside the recovery preview can be inspected before replay", () => {
	const preview = recovery({
		truncated: true,
		completed: Array.from({ length: 25 }, (_, index) => ({
			callId: String(index),
			name: "read",
			status: "succeeded" as const,
		})),
	});
	expect(recoveryCanRequestReplay(preview)).toBe(true);
	const plan = recoveryReplayPlan(preview, [
		{ callId: "25", name: "write", target: "report.md", lastResult: "disk full" },
	]);
	expect(plan?.operations[0]).toMatchObject({ target: "report.md", lastResult: "disk full" });
});
