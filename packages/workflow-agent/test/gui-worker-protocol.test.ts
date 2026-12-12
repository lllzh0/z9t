import { expect, test } from "bun:test";
import { GUI_PROTOCOL_VERSION, type GuiCommand } from "@z9t/workflow-ui-protocol";
import {
	parseWorkerMessage,
	parseWorkerReply,
	recoverRejectedWorkerReply,
	WorkerProtocolError,
} from "../src/gui/worker-protocol";

const token = "worker-token-1";
const workspaceScope = { kind: "workspace" as const, projectId: "project-1" };
const command: GuiCommand = {
	v: GUI_PROTOCOL_VERSION,
	commandId: "command-1",
	controllerId: "controller-1",
	type: "sessions.list",
	target: workspaceScope,
};

function expectWorkerError(run: () => unknown, code?: WorkerProtocolError["code"]): void {
	try {
		run();
		throw new Error("expected a WorkerProtocolError");
	} catch (error) {
		expect(error).toBeInstanceOf(WorkerProtocolError);
		if (code) expect((error as WorkerProtocolError).code).toBe(code);
	}
}

test("parent messages validate version, token and message-specific fields", () => {
	const parsed = parseWorkerMessage({ v: 1, token, type: "command", id: 1, command }, token);
	expect(parsed).toMatchObject({ type: "command", id: 1 });
	expect(parseWorkerMessage({ v: 1, token, type: "snapshot", id: 2 }, token)).toEqual({
		v: 1,
		token,
		type: "snapshot",
		id: 2,
	});
	expect(parseWorkerMessage({ v: 1, token, type: "shutdown" }, token)).toMatchObject({ type: "shutdown" });
	const runtimeScope = {
		kind: "runtime" as const,
		projectId: "project-1",
		presetId: "legacy",
		sessionId: "session-1",
		generation: 3,
	};
	const answer = parseWorkerMessage(
		{
			v: 1,
			token,
			type: "interaction.answer",
			requestId: "r1",
			scope: runtimeScope,
			answer: { kind: "approval", decision: "deny" },
		},
		token,
	);
	expect(answer).toMatchObject({ type: "interaction.answer", requestId: "r1", scope: runtimeScope });
	expectWorkerError(
		() =>
			parseWorkerMessage(
				{
					v: 1,
					token,
					type: "interaction.answer",
					requestId: "r1",
					answer: { kind: "approval", decision: "deny" },
				},
				token,
			),
		"bad_message",
	);
});

test("a wrong token and a wrong version are rejected", () => {
	expectWorkerError(() => parseWorkerMessage({ v: 1, token: "other", type: "shutdown" }, token), "bad_token");
	expectWorkerError(() => parseWorkerMessage({ v: 2, token, type: "shutdown" }, token), "bad_version");
	expectWorkerError(() => parseWorkerReply({ v: 1, token: "other", type: "fatal", message: "x" }, token), "bad_token");
});

test("malformed messages and unknown types are rejected", () => {
	expectWorkerError(() => parseWorkerMessage("shutdown", token), "not_object");
	expectWorkerError(() => parseWorkerMessage({ v: 1, token, type: "nope" }, token), "bad_message");
	expectWorkerError(() => parseWorkerMessage({ v: 1, token, type: "snapshot", id: 0 }, token), "bad_message");
	expectWorkerError(() => parseWorkerReply({ v: 1, token, type: "result", id: 1 }, token), "bad_message");
});

test("commands inside parent messages still go through the GUI protocol parser", () => {
	expectWorkerError(
		() => parseWorkerMessage({ v: 1, token, type: "command", id: 1, command: { ...command, commandId: "" } }, token),
		"bad_message",
	);
	expectWorkerError(
		() => parseWorkerMessage({ v: 1, token, type: "command", id: 1, command: { nope: true } }, token),
		"bad_message",
	);
});

test("worker replies are validated before the server trusts them", () => {
	expect(parseWorkerReply({ v: 1, token, type: "fatal", message: "boom" }, token)).toEqual({
		v: 1,
		token,
		type: "fatal",
		message: "boom",
	});
	expect(
		parseWorkerReply({ v: 1, token, type: "result", id: 3, result: { commandId: "command-1", ok: true } }, token),
	).toMatchObject({ type: "result", id: 3 });
	expect(parseWorkerReply({ v: 1, token, type: "interaction", requestId: "interaction-1" }, token)).toMatchObject({
		type: "interaction",
		requestId: "interaction-1",
	});
	expectWorkerError(() => parseWorkerReply({ v: 1, token, type: "event" }, token), "bad_message");
});

test("interaction events carry a validated pending request", () => {
	const scope = { kind: "runtime", projectId: "p", presetId: "default", sessionId: "s", generation: 1 };
	const interaction = {
		requestId: "interaction-1",
		scope,
		kind: "approval",
		title: "允许运行命令？",
		createdAt: 1,
		approvalSummary: {
			tool: "bash",
			kind: "execute",
			target: "bun add left-pad",
			cwd: "/work",
			parameters: { timeoutMs: 120_000 },
			sandboxed: true,
			networkAllowed: false,
			timeoutMs: 120_000,
			review: { risk: "high", reason: "安装全局依赖", manual: false },
		},
	};
	const event = { v: 1, serverEpoch: "e", seq: 1, target: scope, type: "interaction", payload: interaction };
	expect(parseWorkerReply({ v: 1, token, type: "event", event }, token)).toMatchObject({
		type: "event",
		event: { type: "interaction", payload: { requestId: "interaction-1" } },
	});
	expectWorkerError(
		() =>
			parseWorkerReply(
				{ v: 1, token, type: "event", event: { ...event, payload: { ...interaction, title: "" } } },
				token,
			),
		"bad_message",
	);
	expectWorkerError(
		() =>
			parseWorkerReply(
				{
					v: 1,
					token,
					type: "event",
					event: {
						...event,
						payload: { ...interaction, approvalSummary: { ...interaction.approvalSummary, review: null } },
					},
				},
				token,
			),
		"bad_message",
	);
});

test("invalid interaction replies expose request ids and notice envelopes", () => {
	const workspace = { kind: "workspace" as const, projectId: "p" };
	const runtime = {
		kind: "runtime" as const,
		projectId: "p",
		presetId: "default",
		sessionId: "s",
		generation: 1,
	};
	const scope = { workspace, runtime };
	const event = {
		v: 1,
		serverEpoch: "epoch",
		seq: 7,
		target: runtime,
		type: "interaction",
		payload: { requestId: "interaction-9", kind: "approval" },
	};
	expect(recoverRejectedWorkerReply({ v: 1, token, type: "event", event }, scope, "bad")).toEqual({
		cancelRequestIds: ["interaction-9"],
		notices: [{ serverEpoch: "epoch", seq: 7, target: runtime }],
		error: "bad",
	});
	// A malformed envelope still yields a cancellation and a notice at the known scope.
	expect(
		recoverRejectedWorkerReply(
			{ v: 1, token, type: "event", event: { type: "interaction", payload: { requestId: "bare" } } },
			scope,
			"bad",
		),
	).toMatchObject({
		cancelRequestIds: ["bare"],
		notices: [{ target: runtime }],
	});
	expect(
		recoverRejectedWorkerReply(
			{
				v: 1,
				token,
				type: "snapshot",
				id: 4,
				snapshot: {
					serverEpoch: "epoch",
					runtime: { scope: runtime },
					workspace,
					pending: [
						{ requestId: "valid", scope: runtime, kind: "approval", title: "仍有效", createdAt: 1 },
						{ requestId: "a" },
						{ requestId: "b" },
						{ bad: true },
						{ requestId: "a" },
					],
				},
			},
			scope,
			"bad",
		),
	).toMatchObject({
		rejectRequestId: 4,
		cancelRequestIds: ["a", "b"],
		notices: [{ serverEpoch: "epoch", target: runtime }],
	});
	expect(recoverRejectedWorkerReply({ v: 1, token, type: "fatal", message: "x" }, scope, "bad")).toMatchObject({
		cancelRequestIds: [],
		notices: [],
	});
	// A numeric string id still identifies the in-flight request; no scope still
	// yields a routable notice instead of silently dropping it.
	expect(
		recoverRejectedWorkerReply(
			{ v: 1, token, type: "snapshot", id: "12", snapshot: { pending: [] } },
			undefined,
			"bad",
		),
	).toMatchObject({
		rejectRequestId: 12,
		notices: [{ target: { kind: "workspace", projectId: "" } }],
	});
});
