import { expect, test } from "bun:test";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core";
import { classifyCompactionFailure, RuntimeActivityTracker, runtimeStatus } from "../src/gui/runtime-activity";

test("finishing one parallel tool keeps the other active and the last result marks model wait", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "agent_start" }, 1, 10);
	tracker.observe({ type: "tool_execution_start", toolCallId: "first", toolName: "bash", args: {} }, 1, 20);
	tracker.observe({ type: "tool_execution_start", toolCallId: "second", toolName: "read", args: {} }, 1, 30);
	tracker.observe({ type: "tool_execution_end", toolCallId: "first", toolName: "bash", result: {} }, 1, 40);
	expect(tracker.get(1)).toEqual({ kind: "tool", since: 30, toolCallId: "second", toolName: "read" });
	tracker.observe(
		{ type: "tool_execution_end", toolCallId: "second", toolName: "read", result: {}, isError: true },
		1,
		50,
	);
	expect(tracker.get(1)).toEqual({ kind: "preparing", since: 50, lastTool: { name: "read", failed: true } });
	tracker.observe({ type: "turn_start" }, 1, 55);
	expect(tracker.get(1)).toEqual({ kind: "model", since: 55, lastTool: { name: "read", failed: true } });
	expect(tracker.get(2)).toBeUndefined();
	tracker.observe({ type: "agent_end", messages: [] }, 1, 60);
	expect(tracker.get(1)).toBeUndefined();
});

test("auto compaction is a visible maintenance state with a completion result", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "auto_compaction_start", reason: "threshold", action: "context-full" }, 1, 100);
	expect(tracker.get(1)).toEqual({
		kind: "compacting",
		since: 100,
		reason: "threshold",
		action: "context-full",
	});
	expect(tracker.compactionState(1, true, 150)).toEqual({
		running: true,
		since: 100,
		reason: "threshold",
		action: "context-full",
	});
	tracker.observe(
		{
			type: "auto_compaction_end",
			action: "context-full",
			result: { summary: "short" } as never,
			aborted: false,
			willRetry: false,
		},
		1,
		200,
	);
	expect(tracker.get(1)).toEqual({ kind: "preparing", since: 200 });
	expect(tracker.compactionState(1, false)).toMatchObject({
		running: false,
		since: 100,
		result: { at: 200, ok: true },
	});
	// The SDK can still report isCompacting for a tick after the end event; the
	// finished result must survive instead of becoming an anonymous running pass.
	expect(tracker.compactionState(1, true, 210)).toMatchObject({
		running: false,
		result: { at: 200, ok: true },
	});
	tracker.observe({ type: "agent_end", messages: [] }, 1, 250);
	expect(tracker.compactionState(1, false)?.result?.ok).toBe(true);
});

test("manual compaction without SDK events is still tracked and its failure is kept", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "agent_start" }, 1, 5);
	tracker.markManualCompactionStart(100);
	expect(tracker.get(1)).toEqual({ kind: "compacting", since: 100, reason: "manual" });
	expect(tracker.compactionState(1, true, 120)).toEqual({ running: true, since: 100, reason: "manual" });
	tracker.markManualCompactionEnd({ ok: false, skipped: true, message: "nothing to compact" }, 400);
	expect(tracker.get(1)).toEqual({ kind: "preparing", since: 400 });
	expect(tracker.compactionState(1, false)).toMatchObject({
		running: false,
		reason: "manual",
		result: { at: 400, ok: false, skipped: true, message: "nothing to compact" },
	});
});

test("manual compaction stopped by the user keeps its aborted result", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.markManualCompactionStart(100, 1);
	tracker.markManualCompactionEnd({ ok: false, aborted: true, message: "Compaction cancelled" }, 200, 1);
	expect(tracker.compactionState(1, true, 210)).toMatchObject({
		running: false,
		reason: "manual",
		result: { at: 200, ok: false, aborted: true, message: "Compaction cancelled" },
	});
});

test("auto retry exposes its attempt and countdown, and clears when it ends", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "agent_start" }, 1, 10);
	tracker.observe(
		{
			type: "auto_retry_start",
			attempt: 2,
			maxAttempts: 5,
			delayMs: 4_000,
			errorMessage: "429 rate limit",
		},
		1,
		1_000,
	);
	expect(tracker.get(1)).toMatchObject({ kind: "retry", since: 1_000, attempt: 2, maxAttempts: 5 });
	expect(tracker.retryState(1)).toEqual({
		since: 1_000,
		attempt: 2,
		maxAttempts: 5,
		retryAt: 5_000,
		errorMessage: "429 rate limit",
	});
	tracker.observe({ type: "auto_retry_end", success: false, attempt: 2 }, 1, 6_000);
	expect(tracker.get(1)).toBeUndefined();
	expect(tracker.retryState(1)).toBeUndefined();
});

test("a new runtime generation drops stale compaction and retry state", () => {
	const tracker = new RuntimeActivityTracker();
	tracker.observe({ type: "auto_compaction_start", reason: "overflow", action: "context-full" }, 1, 100);
	tracker.observe(
		{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1_000, errorMessage: "timeout" },
		1,
		200,
	);
	expect(tracker.compactionState(1, true)).toBeDefined();
	expect(tracker.retryState(1)).toBeDefined();
	expect(tracker.compactionState(2, false)).toBeUndefined();
	expect(tracker.retryState(2)).toBeUndefined();
	tracker.observe({ type: "agent_start" }, 2, 300);
	expect(tracker.get(2)).toEqual({ kind: "preparing", since: 300 });
	expect(tracker.compactionState(2, false)).toBeUndefined();
});

test("compacting and auto-retrying never report idle to the browser", () => {
	expect(runtimeStatus({})).toBe("idle");
	expect(runtimeStatus({ streaming: true })).toBe("running");
	expect(runtimeStatus({ compacting: true })).toBe("running");
	expect(runtimeStatus({ retrying: true })).toBe("running");
	expect(runtimeStatus({ chatWorkRunning: true })).toBe("running");
});

test("manual compaction failures distinguish user stop, no-op and real errors", () => {
	expect(classifyCompactionFailure(new CompactionCancelledError())).toMatchObject({
		ok: false,
		aborted: true,
		message: "Compaction cancelled",
	});
	const noOp = Object.assign(new Error("Nothing to compact (session too small)"), {
		name: "ManualCompactionNoOpError",
	});
	expect(classifyCompactionFailure(noOp)).toMatchObject({
		ok: false,
		skipped: true,
		message: "Nothing to compact (session too small)",
	});
	expect(classifyCompactionFailure(new Error("summarizer failed"))).toEqual({
		ok: false,
		message: "summarizer failed",
	});
});
