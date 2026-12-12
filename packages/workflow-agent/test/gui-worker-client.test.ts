import { expect, test } from "bun:test";
import type { GuiEvent } from "@z9t/workflow-ui-protocol";
import { settleRejectedWorkerReply, type RejectedReplyHost } from "../src/gui/worker-client";

test("a malformed snapshot rejects its pending request promptly and emits a notice", async () => {
	const workspace = { kind: "workspace" as const, projectId: "project" };
	const runtime = {
		kind: "runtime" as const,
		projectId: "project",
		presetId: "default",
		sessionId: "session",
		generation: 1,
	};
	const events: GuiEvent[] = [];
	const cancelled: string[] = [];
	const pending: RejectedReplyHost["pending"] = new Map();
	const rejected = Promise.withResolvers<void>();
	const timer = setTimeout(() => {}, 60_000);
	timer.unref?.();
	pending.set(11, {
		reject: error => rejected.reject(error),
		timer,
	});
	settleRejectedWorkerReply(
		{
			v: 1,
			token: "token",
			type: "snapshot",
			id: 11,
			snapshot: {
				serverEpoch: "epoch",
				runtime: { scope: runtime },
				workspace,
				pending: [{ requestId: "invalid-interaction" }],
			},
		},
		new Error("interaction.title 必须是非空字符串"),
		{
			scope: { workspace, runtime },
			pending,
			cancel: requestId => cancelled.push(requestId),
			emit: event => events.push(event),
		},
	);
	clearTimeout(timer);
	expect(pending.has(11)).toBe(false);
	const failure = await rejected.promise.then(
		() => undefined,
		error => error as Error,
	);
	expect(failure).toBeInstanceOf(Error);
	expect(failure?.message).toContain("协议校验失败");
	expect(cancelled).toEqual(["invalid-interaction"]);
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({
		type: "notice",
		target: runtime,
		payload: { level: "error" },
	});
	expect((events[0] as { payload: { message: string } }).payload.message).toContain("交互请求");
});

test("a rejected reply still emits a notice when the worker scope is unknown", () => {
	const events: GuiEvent[] = [];
	const pending: RejectedReplyHost["pending"] = new Map();
	const rejected = Promise.withResolvers<void>();
	const timer = setTimeout(() => {}, 60_000);
	timer.unref?.();
	pending.set(12, { reject: error => rejected.reject(error), timer });
	settleRejectedWorkerReply(
		{ v: 1, token: "token", type: "snapshot", id: "12", snapshot: { pending: [] } },
		new Error("interaction.title"),
		{
			pending,
			cancel: () => {},
			emit: event => events.push(event),
		},
	);
	clearTimeout(timer);
	rejected.promise.catch(() => {});
	expect(pending.has(12)).toBe(false);
	expect(events).toHaveLength(1);
	expect(events[0]).toMatchObject({
		type: "notice",
		target: { kind: "workspace", projectId: "" },
		payload: { level: "error" },
	});
});
