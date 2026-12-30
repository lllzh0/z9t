import { expect, test } from "bun:test";
import {
	GUI_PROTOCOL_VERSION,
	GuiProtocolError,
	MAX_APPROVAL_REASON_CHARS,
	RUN_INPUT_EFFECTS,
	approvalDurationLabel,
	approvalModeLabel,
	authorizationTransitionNotice,
	formatApprovalTimeout,
	formatAuthorizationLayers,
	formatPresetCapabilities,
	formatProjectRules,
	fullAccessConfirmation,
	isGuiEventPayload,
	parseApprovalSummary,
	parseGuiCommand,
	parseGuiInteractionAnswer,
	parseGuiTicket,
	parsePendingInteraction,
	parseProjectApplyCommand,
	parseUiStateUpdate,
	projectRulesStatusLabel,
	runInputHint,
	steeringAuthorizationNotice,
	type AuthorizationSnapshot,
	type GuiCommand,
	type ProjectRulesSnapshot,
	type WorkspaceScope,
	type RuntimeScope,
} from "../src";

const workspace: WorkspaceScope = { kind: "workspace", projectId: "project-1" };
const runtime: RuntimeScope = {
	kind: "runtime",
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 1,
};

type OmitMeta<T> = T extends GuiCommand ? Omit<T, "v" | "commandId" | "controllerId"> : never;
type CommandBody = OmitMeta<GuiCommand>;

function command(value: CommandBody): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: `command-${Math.random().toString(36).slice(2)}`,
		controllerId: "controller-1",
		...value,
	} as GuiCommand;
}

function expectProtocolError(run: () => unknown, code?: GuiProtocolError["code"]): void {
	try {
		run();
		throw new Error("expected a GuiProtocolError");
	} catch (error) {
		expect(error).toBeInstanceOf(GuiProtocolError);
		if (code) expect((error as GuiProtocolError).code).toBe(code);
	}
}

test("accepts workspace and runtime commands after validation", () => {
	const read = parseGuiCommand(
		command({ type: "sessions.read", target: workspace, session: { presetId: "default", sessionId: "s1" } }),
	);
	expect(read.type).toBe("sessions.read");
	const taskStart = { projectId: "project", taskId: "task", requestId: "stable", expectedRevision: 4 };
	const taskSubmit = { type: "chat.submit" as const, target: runtime, text: "说明", taskStart };
	expect(parseGuiCommand(command(taskSubmit))).toMatchObject({ taskStart });
	for (const invalid of [{ ...taskStart, taskId: "" }, { ...taskStart, requestId: " " }, { ...taskStart, expectedRevision: -1 }])
		expectProtocolError(() => parseGuiCommand(command({ ...taskSubmit, taskStart: invalid })));
	expectProtocolError(() => parseGuiCommand(command({ ...taskSubmit, delivery: "steer", steeringRunId: "running" } as never)));
	const submit = parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "你好" }));
	expect(submit.type).toBe("chat.submit");
	expect(submit.target.kind).toBe("runtime");
});

test("single-entry reads and occurrence matches are bounded and scoped", () => {
	const session = { presetId: "default", sessionId: "s1" };
	const entry = parseGuiCommand(
		command({ type: "sessions.entry", target: workspace, session, entryId: "12:text:0", sourceId: "src-1", offset: 8_000 }),
	);
	expect(entry).toMatchObject({ type: "sessions.entry", entryId: "12:text:0", offset: 8_000 });
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sessions.entry", target: workspace, session, entryId: "" })),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sessions.entry", target: workspace, session, entryId: "e", offset: -1 })),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sessions.entry", target: workspace, session, entryId: "e", extra: 1 } as never)),
		"bad_field",
	);
	const match = parseGuiCommand(
		command({
			type: "sessions.read",
			target: workspace,
			session,
			match: { entryId: "e", revision: "rev", query: "词", occurrence: 3 },
		}),
	);
	expect(match).toMatchObject({ match: { occurrence: 3 } });
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "sessions.read",
					target: workspace,
					session,
					match: { entryId: "e", revision: "rev", query: "词", occurrence: 0 },
				}),
			),
		"bad_field",
	);
});

test("guidance identifies the active run while ordinary sends need no run id", () => {
	const submit = command({ type: "chat.submit", target: runtime, text: "先检查配置" });
	expect(parseGuiCommand({ ...submit, delivery: "steer", steeringRunId: "run-1" })).toMatchObject({
		delivery: "steer",
		steeringRunId: "run-1",
	});
	expectProtocolError(() => parseGuiCommand({ ...submit, delivery: "steer" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...submit, delivery: "unknown", steeringRunId: "run-1" }), "bad_field");
});

test("covers every payload-free command type", () => {
	const workspaceTypes = [
		"sessions.list",
		"sessions.new",
		"resources.read",
		"traces.list",
		"project.read",
		"jobs.list",
	] as const;
	for (const type of workspaceTypes) parseGuiCommand(command({ type, target: workspace }));
	const runtimeTypes = [
		"chat.stop",
		"chat.retry",
		"chat.compact",
		"goal.read",
		"goal.pause",
		"goal.resume",
		"goal.drop",
	] as const;
	for (const type of runtimeTypes) parseGuiCommand(command({ type, target: runtime }));
	expect(workspaceTypes).toHaveLength(6);
});

test("file commands accept bounded search and preview ranges but reject stray fields", () => {
	expect(
		parseGuiCommand(command({ type: "files.list", target: workspace, path: "docs", query: "报告", offset: 200 })),
	).toMatchObject({ type: "files.list", path: "docs", query: "报告", offset: 200 });
	expect(parseGuiCommand(command({ type: "files.preview", target: workspace, path: "docs/a.md", offset: 65_536 }))).toMatchObject(
		{ type: "files.preview", path: "docs/a.md", offset: 65_536 },
	);
	expectProtocolError(() => parseGuiCommand(command({ type: "files.list", target: workspace, query: "x".repeat(201) })), "bad_field");
	expectProtocolError(() => parseGuiCommand(command({ type: "files.preview", target: workspace, path: "a", offset: -1 })), "bad_field");
	expectProtocolError(() => parseGuiCommand(command({ type: "files.preview", target: workspace, path: "a", offset: 1.5 })), "bad_field");
	expectProtocolError(
		() => parseGuiCommand(command({ type: "files.open", target: workspace, path: "a", offset: 1 } as never)),
		"bad_field",
	);
});

test("replay confirmations are bounded to unique, non-empty call ids", () => {
	const retry = command({ type: "chat.retry", target: runtime, recoveryId: "2:error" });
	const ok = parseGuiCommand({ ...retry, replay: { callIds: ["call-a"] } });
	expect(ok).toMatchObject({ type: "chat.retry", replay: { callIds: ["call-a"] } });
	const max = Array.from({ length: 25 }, (_, index) => `call-${index}`);
	expect(parseGuiCommand({ ...retry, replay: { callIds: max } })).toMatchObject({ replay: { callIds: max } });

	expectProtocolError(() => parseGuiCommand({ ...retry, replay: {} }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...retry, replay: { callIds: [] } }), "bad_field");
	expectProtocolError(
		() => parseGuiCommand({ ...retry, replay: { callIds: Array.from({ length: 26 }, (_, index) => `c${index}`) } }),
		"bad_field",
	);
	expectProtocolError(() => parseGuiCommand({ ...retry, replay: { callIds: [1] } }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...retry, replay: { callIds: [""] } }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...retry, replay: { callIds: ["x".repeat(201)] } }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...retry, replay: { callIds: ["a", "a"] } }), "bad_field");

	const plan = command({ type: "chat.retry.plan", target: runtime, recoveryId: "2:error" });
	expect(parseGuiCommand(plan)).toMatchObject({ type: "chat.retry.plan", recoveryId: "2:error" });
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.retry.plan", target: runtime } as never)),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.retry.plan", target: workspace, recoveryId: "x" } as never)),
		"bad_target",
	);
});

test("recovery dismissal needs a runtime scope and a bounded recovery id", () => {
	const dismiss = command({ type: "chat.recovery.dismiss", target: runtime, recoveryId: "1:error" });
	expect(parseGuiCommand(dismiss)).toMatchObject({
		type: "chat.recovery.dismiss",
		target: runtime,
		recoveryId: "1:error",
	});
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.recovery.dismiss", target: workspace, recoveryId: "1:error" } as never)),
		"bad_target",
	);
	expectProtocolError(() => parseGuiCommand({ ...dismiss, recoveryId: "" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...dismiss, recoveryId: "x".repeat(201) }), "bad_field");
	// The field was renamed from entryId during this batch; older browsers must
	// still be attributable instead of failing silently.
	const legacy = command({ type: "chat.recovery.dismiss", target: runtime, entryId: "legacy-id" } as never);
	expect(parseGuiCommand(legacy)).toMatchObject({
		type: "chat.recovery.dismiss",
		recoveryId: "legacy-id",
	});
});

test("paused message resume and discard need a runtime scope and a bounded id", () => {
	const draft = command({ type: "chat.paused.draft", target: runtime, pauseId: "pause-1", expectedRevision: 0 });
	expect(parseGuiCommand(draft)).toMatchObject({ type: "chat.paused.draft", expectedRevision: 0 });
	expectProtocolError(() => parseGuiCommand({ ...draft, expectedRevision: -1 }), "bad_field");
	const resume = command({ type: "chat.paused.resume", target: runtime, pauseId: "pause-1" });
	expect(parseGuiCommand(resume)).toMatchObject({
		type: "chat.paused.resume",
		target: runtime,
		pauseId: "pause-1",
	});
	expect(parseGuiCommand(command({ type: "chat.paused.discard", target: runtime, pauseId: "pause-1" }))).toMatchObject({
		type: "chat.paused.discard",
		pauseId: "pause-1",
	});
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.paused.resume", target: workspace, pauseId: "pause-1" } as never)),
		"bad_target",
	);
	expectProtocolError(() => parseGuiCommand({ ...resume, pauseId: "" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...resume, pauseId: "x".repeat(201) }), "bad_field");
});

test("sidechat dispatch opt-in cannot be a truthy string and older chat requests still parse", () => {
	const submit = command({ type: "sidechat.submit", target: runtime, channelId: "main", prompt: "帮我整理" });
	expect(parseGuiCommand(submit)).toMatchObject({ type: "sidechat.submit" });
	expectProtocolError(() => parseGuiCommand({ ...submit, allowDispatch: "false" }), "bad_field");
});

test("sidechat history and context need a runtime scope and a channel id", () => {
	const history = command({ type: "sidechat.history", target: runtime, channelId: "main" });
	expect(parseGuiCommand(history)).toMatchObject({ type: "sidechat.history", channelId: "main" });
	expect(
		parseGuiCommand(command({ type: "sidechat.context", target: runtime, channelId: "main", includeHistory: false })),
	).toMatchObject({ type: "sidechat.context", channelId: "main", includeHistory: false });
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sidechat.history", target: workspace, channelId: "main" } as never)),
		"bad_target",
	);
	expectProtocolError(() => parseGuiCommand({ ...history, channelId: "" }), "bad_field");
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({ type: "sidechat.context", target: runtime, channelId: "main", includeHistory: "yes" } as never),
			),
		"bad_field",
	);
});

test("rejects the wrong protocol version", () => {
	expectProtocolError(
		() => parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), v: 2 }),
		"bad_version",
	);
});

test("only known project memory modes can be submitted against a workspace revision", () => {
	const change = {
		...command({ type: "project.read", target: workspace }),
		type: "memory.apply",
		expectedRevision: 3,
		command: { type: "setMode", mode: "review" },
	};
	expect(parseGuiCommand(change).type).toBe("memory.apply");
	expectProtocolError(() => parseGuiCommand({ ...change, command: { type: "setMode", mode: "random" } }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...change, target: runtime }), "bad_target");
	expectProtocolError(() =>
		parseGuiCommand({ ...change, command: { type: "approve", id: "candidate", text: "other" } }),
	);
});

test("rejects missing or blank command identity", () => {
	expectProtocolError(() =>
		parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), commandId: "" }),
	);
	expectProtocolError(() =>
		parseGuiCommand({ ...command({ type: "sessions.list", target: workspace }), controllerId: "  " }),
	);
});

test("personal memory accepts clearing a file and requires a server-issued destination identity to authorize", () => {
	const digest = "c".repeat(64);
	const clear = command({ type: "personal.save", target: runtime, document: "soul", text: "", revision: digest });
	expect(parseGuiCommand(clear)).toMatchObject({ type: "personal.save", text: "" });
	const consent = command({ type: "personal.access", target: runtime, destinationId: digest, allow: true });
	expect(parseGuiCommand(consent)).toMatchObject({ destinationId: digest, allow: true });
	expectProtocolError(() => parseGuiCommand({ ...consent, destinationId: "https://model.example" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...consent, target: workspace }), "bad_target");
});

test("rejects unknown commands instead of guessing", () => {
	expectProtocolError(
		() => parseGuiCommand(command({ type: "files.delete" as never, target: workspace })),
		"unknown_command",
	);
});

test("worktree reads and review confirmation bind a runtime and the inspected patch", () => {
	expect(parseGuiCommand(command({ type: "project.diff", target: runtime })).type).toBe("project.diff");
	const review = command({ type: "project.review", target: runtime, snapshotId: "patch", confirmed: true });
	expect(parseGuiCommand(review)).toEqual(review);
	const selected = { ...review, base: "topic", excludedPaths: ["a b.ts"], comment: "src:2\n看这里" };
	expect(parseGuiCommand(selected)).toEqual(selected);
	expectProtocolError(() => parseGuiCommand({ ...selected, base: "topic\n" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...selected, excludedPaths: ["a", 5] }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...selected, comment: "a".repeat(4001) }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...selected, type: "project.review.history" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...review, confirmed: false }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...review, snapshotId: "" }), "bad_field");
	expect(() => parseGuiCommand({ ...review, target: workspace })).toThrow();
});

test("change list, preview and restore stay workspace-scoped and restore needs an explicit confirmation", () => {
	const list = command({ type: "changes.list", target: workspace });
	expect(parseGuiCommand(list).type).toBe("changes.list");
	const preview = command({ type: "changes.preview", target: workspace, turn: "turn-1", path: "src/a.ts" });
	expect(parseGuiCommand(preview)).toMatchObject({ type: "changes.preview", turn: "turn-1", path: "src/a.ts" });
	expect(parseGuiCommand(command({ type: "changes.preview", target: workspace, turn: "turn-1" }))).toMatchObject({
		turn: "turn-1",
	});
	expectProtocolError(
		() => parseGuiCommand(command({ type: "changes.preview", target: runtime, turn: "turn-1" } as never)),
		"bad_target",
	);
	expectProtocolError(() => parseGuiCommand({ ...preview, turn: "" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...preview, turn: "x".repeat(201) }), "bad_field");

	const restore = command({
		type: "changes.restore",
		target: workspace,
		turn: "turn-1",
		revision: "revision-1",
		confirmed: true,
	});
	expect(parseGuiCommand(restore)).toMatchObject({ type: "changes.restore", turn: "turn-1", confirmed: true });
	expectProtocolError(() => parseGuiCommand({ ...restore, confirmed: false }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...restore, confirmed: undefined }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...restore, revision: "" }), "bad_field");
	expectProtocolError(() => parseGuiCommand({ ...restore, target: runtime }), "bad_target");
	expectProtocolError(() => parseGuiCommand({ ...restore, extra: true }), "bad_field");
});

test("session organization requires a workspace, a session key and a bounded action", () => {
	const change = {
		...command({ type: "sessions.list", target: workspace }),
		type: "sessions.organize",
		session: { presetId: "default", sessionId: "s1" },
		action: { kind: "rename", title: "调查结果" },
	};
	expect(parseGuiCommand(change)).toMatchObject({ type: "sessions.organize", action: change.action });
	expectProtocolError(() => parseGuiCommand({ ...change, target: runtime }), "bad_target");
	expectProtocolError(() => parseGuiCommand({ ...change, action: { kind: "rename", title: "   " } }), "bad_field");
	expectProtocolError(
		() => parseGuiCommand({ ...change, action: { kind: "archive", archived: "false" } }),
		"bad_field",
	);
	expectProtocolError(() => parseGuiCommand({ ...change, action: { kind: "delete" } }), "bad_field");
	expect(parseGuiCommand({ ...change, action: { kind: "delete", confirmed: true } })).toMatchObject({
		action: { kind: "delete", confirmed: true },
	});
	expectProtocolError(
		() => parseGuiCommand({ ...change, session: { ...change.session, path: "E:/foreign/session.jsonl" } }),
		"bad_field",
	);
});

test("rejects a runtime command carrying a workspace target and vice versa", () => {
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.submit", target: workspace, text: "hi" } as never)),
		"bad_target",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "sessions.list", target: runtime } as never)),
		"bad_target",
	);
});

test("rejects malformed runtime scope generations", () => {
	for (const generation of [undefined, -1, 1.5, "1"]) {
		expectProtocolError(() =>
			parseGuiCommand(command({ type: "chat.stop", target: { ...runtime, generation } as never } as never)),
		);
	}
});

test("rejects empty and oversized chat text", () => {
	expectProtocolError(() => parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "   " })));
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "x".repeat(100_001) })),
	);
});

test("chat text normalizes line endings, rejects unsafe controls and preserves CJK/emoji", () => {
	const raw = "任务：T1 · 示例\r\n验收条件：\r- 第一项\t备注\n\n补充要求";
	const normalized = "任务：T1 · 示例\n验收条件：\n- 第一项\t备注\n\n补充要求";
	expect(parseGuiCommand(command({ type: "chat.submit", target: runtime, text: raw }))).toMatchObject({
		text: normalized,
	});
	const emoji = "中文 👨‍👩‍👧‍👦 与零宽连接符\u200d";
	expect(parseGuiCommand(command({ type: "chat.submit", target: runtime, text: emoji }))).toMatchObject({ text: emoji });
	const png = { mimeType: "image/png", data: "iVBORw0KGgo=" };
	expect(
		parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "图片说明\r\n第二行", images: [png] })),
	).toMatchObject({ text: "图片说明\n第二行" });
	for (const bad of [
		"\u0000",
		"\u0001",
		"\u0008",
		"\u000b",
		"\u000c",
		"\u000e",
		"\u001f",
		"\u007f",
		"\u0085",
		"\u009f",
		"\u202a",
		"\u202e",
		"\u2066",
		"\u2069",
	])
		expectProtocolError(() =>
			parseGuiCommand(command({ type: "chat.submit", target: runtime, text: `说明${bad}正文` })),
		);
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "说明\u0001正文", images: [png] })),
	);
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "说明\u202e正文", images: [png] })),
	);
	// Image-only messages may still omit the text body.
	expect(parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "", images: [png] }))).toMatchObject({
		text: "",
	});
});

test("validates session references", () => {
	expectProtocolError(() =>
		parseGuiCommand(
			command({ type: "sessions.read", target: workspace, session: { presetId: "", sessionId: "s1" } }),
		),
	);
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "sessions.read",
				target: workspace,
				session: { presetId: "default", sessionId: "s1", path: "/etc/passwd" },
			} as never),
		),
	);
});

test("accepts only whitelisted interaction answers", () => {
	const approval = parseGuiCommand(
		command({
			type: "interaction.answer",
			target: runtime,
			requestId: "request-1",
			answer: { kind: "approval", decision: "once" },
		}),
	);
	expect(approval.type).toBe("interaction.answer");
	const cancelled = parseGuiCommand(
		command({
			type: "interaction.answer",
			target: runtime,
			requestId: "request-2",
			answer: { kind: "question", status: "cancelled" },
		}),
	);
	expect(cancelled.type).toBe("interaction.answer");
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "interaction.answer",
				target: runtime,
				requestId: "request-3",
				answer: { kind: "approval", decision: "always" } as never,
			}),
		),
	);
	expectProtocolError(() =>
		parseGuiCommand(
			command({
				type: "interaction.answer",
				target: runtime,
				requestId: "request-4",
				answer: { kind: "question", status: "answered", value: 1 } as never,
			}),
		),
	);
});

test("validates model selection and permissions", () => {
	parseGuiCommand(
		command({ type: "model.select", target: runtime, model: { provider: "opencode-go", id: "deepseek-v4.1-flash" } }),
	);
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "model.select", target: runtime, model: { provider: "opencode-go", id: "" } })),
	);
	parseGuiCommand(command({ type: "permissions.set", target: runtime, mode: "manual" }));
	expectProtocolError(() =>
		parseGuiCommand(command({ type: "permissions.set", target: runtime, mode: "root" as never })),
	);
});

test("never accepts credential-shaped payload fields", () => {
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "model.select",
					target: runtime,
					model: { provider: "opencode-go", id: "m", apiKey: "secret" },
				} as never),
			),
		"forbidden_payload",
	);
	expectProtocolError(() =>
		parseGuiCommand({
			...(command({ type: "sessions.list", target: workspace }) as unknown as Record<string, unknown>),
			env: { KEY: "value" },
		}),
	);
});

test("rejects non-object input", () => {
	expectProtocolError(() => parseGuiCommand("sessions.list"), "not_object");
	expectProtocolError(() => parseGuiCommand(null), "not_object");
	expectProtocolError(() => parseGuiCommand([]), "not_object");
});

test("validates ticket payloads", () => {
	expect(parseGuiTicket({ ticket: "abc_DEF-123" })).toBe("abc_DEF-123");
	expectProtocolError(() => parseGuiTicket({ ticket: "bad ticket!" }));
	expectProtocolError(() => parseGuiTicket({}));
});

test("event payload guard rejects other versions", () => {
	expect(isGuiEventPayload({ v: GUI_PROTOCOL_VERSION, type: "snapshot" })).toBe(true);
	expect(isGuiEventPayload({ v: 2, type: "snapshot" })).toBe(false);
	expect(isGuiEventPayload({ type: "snapshot" })).toBe(false);
});

test("project.apply accepts only whitelisted user commands", () => {
	const parsed = parseGuiCommand(
		command({
			type: "project.apply",
			target: workspace,
			expectedRevision: 3,
			command: { type: "create", title: "接入登录" },
		}),
	);
	expect(parsed.type).toBe("project.apply");
	expect(parsed.type === "project.apply" ? parsed.expectedRevision : -1).toBe(3);
	expect(() =>
		parseGuiCommand(
			command({
				type: "project.apply",
				target: workspace,
				expectedRevision: -1,
				command: { type: "create", title: "t" },
			}),
		),
	).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "stage", taskId: "t", stage: "done" })).toThrow(GuiProtocolError);
	expect(() =>
		parseProjectApplyCommand({ type: "accept", taskId: "t", evidence: { kind: "agent", summary: "模型完成" } }),
	).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "create", title: "t", apiKey: "secret" })).toThrow(GuiProtocolError);
});

test("a task update can clear its description while an omitted field leaves it alone", () => {
	const cleared = parseProjectApplyCommand({ type: "update", taskId: "t", description: "" });
	const unchanged = parseProjectApplyCommand({ type: "update", taskId: "t", title: "新标题" });
	expect(cleared).toHaveProperty("description", "");
	expect(unchanged).not.toHaveProperty("description");
});

test("ui.save validates draft keys, deletion and bounds", () => {
	const key = { presetId: "default", sessionId: "session-1", channelId: "main" };
	const parsed = parseGuiCommand(
		command({ type: "ui.save", target: workspace, expectedRevision: 0, update: { drafts: [{ key, text: "草稿" }] } }),
	);
	expect(parsed.type).toBe("ui.save");
	expect(parseUiStateUpdate({ drafts: [{ key, text: null }] }).drafts?.[0]?.text).toBeNull();
	expect(() => parseUiStateUpdate({ drafts: [{ key: { ...key, channelId: " " }, text: "x" }] })).toThrow(
		GuiProtocolError,
	);
	expect(() => parseUiStateUpdate({ drafts: [{ key, text: "x".repeat(100_001) }] })).toThrow(GuiProtocolError);
	expect(() => parseUiStateUpdate({ view: { panel: "unknown" } })).toThrow(GuiProtocolError);
});

test("chat work status is restricted to the requested runtime channel", () => {
	const request = command({ type: "sidechat.work", target: runtime, channelId: "personal" });
	expect(parseGuiCommand(request)).toMatchObject({ type: "sidechat.work", target: runtime, channelId: "personal" });
	expectProtocolError(() => parseGuiCommand({ ...request, target: workspace }));
	expectProtocolError(() => parseGuiCommand({ ...request, channelId: "" }));
});

test("Soul selection accepts only built-in IDs in a runtime chat group", () => {
	const request = command({ type: "sidechat.soul.set", target: runtime, channelId: "personal", soul: "dry-humor" });
	expect(parseGuiCommand(request)).toMatchObject({
		type: "sidechat.soul.set",
		channelId: "personal",
		soul: "dry-humor",
	});
	expectProtocolError(() => parseGuiCommand({ ...request, soul: "Use an arbitrary prompt" }));
	expectProtocolError(() => parseGuiCommand({ ...request, target: workspace }));
	expectProtocolError(() => parseGuiCommand({ ...request, channelId: "" }));
});

test("task next-step input is optional, bounded and explicitly clearable", () => {
	expect(parseProjectApplyCommand({ type: "create", title: "t", nextStep: "核对证据" })).toHaveProperty(
		"nextStep",
		"核对证据",
	);
	expect(parseProjectApplyCommand({ type: "create", title: "t", nextStep: "" })).toHaveProperty("nextStep", "");
	expect(parseProjectApplyCommand({ type: "update", taskId: "t", nextStep: "" })).toHaveProperty("nextStep", "");
	expect(parseProjectApplyCommand({ type: "update", taskId: "t" })).not.toHaveProperty("nextStep");
	expect(() => parseProjectApplyCommand({ type: "update", taskId: "t", nextStep: 23 })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ type: "create", title: "t", nextStep: "长".repeat(241) })).toThrow(
		GuiProtocolError,
	);
});

test("starting a task validates its target and exact preset-qualified session", () => {
	const command = { type: "startSession", taskId: "t", session: { presetId: "p", sessionId: "s" } } as const;
	expect(parseProjectApplyCommand(command)).toEqual(command);
	expect(() => parseProjectApplyCommand({ ...command, taskId: "" })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...command, session: { sessionId: "s" } })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...command, stage: "done" })).toThrow(GuiProtocolError);
});

test("task cancellation, archive, restore and reopen are validated project commands", () => {
	const cancel = { type: "cancel", taskId: "t", reason: "重复创建" } as const;
	expect(parseProjectApplyCommand(cancel)).toEqual(cancel);
	expect(() => parseProjectApplyCommand({ ...cancel, reason: "  " })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...cancel, taskId: "" })).toThrow(GuiProtocolError);
	expect(() => parseProjectApplyCommand({ ...cancel, at: 1 })).toThrow(GuiProtocolError);
	for (const type of ["archive", "restore", "reopen"] as const) {
		expect(parseProjectApplyCommand({ type, taskId: "t" })).toEqual({ type, taskId: "t" });
		expect(() => parseProjectApplyCommand({ type, taskId: "" })).toThrow(GuiProtocolError);
		expect(() => parseProjectApplyCommand({ type, taskId: "t", reason: "x" })).toThrow(GuiProtocolError);
	}
});

test("the same authorization names are shared by both surfaces", () => {
	expect(approvalModeLabel("manual")).toBe("手动授权");
	expect(approvalModeLabel("auto")).toBe("自动授权");
	expect(approvalModeLabel("full")).toBe("完整授权（无沙箱）");
});

test("authorization layers separate tools, temporary grants and operation permits with real lifetimes", () => {
	const authorization: AuthorizationSnapshot = {
		activeTools: ["read", "write", "bash"],
		temporaryGrants: [
			{ kind: "tool", key: "write", label: "写入文件 (write)", scope: "run", expires: "本次Agent运行结束" },
			{
				kind: "mcp",
				key: '["fixture","tool","lookup"]',
				label: "fixture/lookup",
				scope: "tool",
				expires: "本次Agent运行结束",
			},
		],
		approvalMode: "manual",
		operationGrants: 2,
		plan: false,
	};
	const text = formatAuthorizationLayers(authorization);
	for (const marker of [
		"可用工具（本次运行）：3 项",
		"read、write、bash",
		"临时授权（本次Agent运行）：2 项",
		"fixture/lookup（单工具授权，不等于操作批准）",
		"退出、重启或切换预设后清空",
		"操作许可（逐项审批）：手动授权，当前 2 条仍有效",
		"发送下一条消息（含运行中引导）",
		"计划模式：关",
	])
		expect(text).toContain(marker);
	expect(approvalDurationLabel("session")).toContain("直到下一条消息");
	expect(approvalDurationLabel("session")).not.toContain("本会话");
});

test("a model/new/resume transition reports what was kept and cleared instead of vague reset copy", () => {
	const before: AuthorizationSnapshot = {
		activeTools: ["read", "write"],
		temporaryGrants: [
			{ kind: "tool", key: "write", label: "write", scope: "run", expires: "本次Agent运行结束" },
			{
				kind: "mcp",
				key: '["fixture","tool","lookup"]',
				label: "fixture/lookup",
				scope: "tool",
				expires: "本次Agent运行结束",
			},
		],
		approvalMode: "manual",
		operationGrants: 2,
		plan: false,
	};
	const after: AuthorizationSnapshot = {
		...before,
		temporaryGrants: [{ kind: "tool", key: "write", label: "write", scope: "run", expires: "本次Agent运行结束" }],
		operationGrants: 0,
	};
	const text = authorizationTransitionNotice("new", before, after, "旧聊天仍可恢复。");
	for (const marker of [
		"已开始空白会话。旧聊天仍可恢复。",
		"保留：可用工具 2 项",
		"保留临时授权 1 项：write",
		"清除临时授权 1 项：fixture/lookup",
		"清除操作许可 2 条",
		"下一次写入或命令会重新询问",
		"本次Agent运行结束",
		"审批档位：手动授权",
	])
		expect(text).toContain(marker);
	expect(text).not.toContain("授权已重置");
});

test("steering reports which permits will expire without implying the capability grants do", () => {
	const text = steeringAuthorizationNotice({
		activeTools: ["read", "write"],
		temporaryGrants: [
			{ kind: "tool", key: "write", label: "write", scope: "run", expires: "本次Agent运行结束" },
		],
		approvalMode: "manual",
		operationGrants: 2,
		plan: false,
	});
	for (const marker of [
		"运行中引导会在下一次可接收步骤生效",
		"可用工具 2 项和临时授权 1 项保留",
		"届时将清空 2 条操作许可",
		"重新询问",
		"本次Agent运行结束",
	])
		expect(text).toContain(marker);
});

test("preset and project-rule previews state capability and skip reasons", () => {
	const preview = formatPresetCapabilities({
		read: true,
		write: true,
		execute: true,
		network: true,
		search: true,
		mcp: false,
		tools: 18,
		skills: 0,
		instructions: 0,
	});
	for (const marker of ["写入文件：可用", "运行命令：可用", "联网：可用", "MCP 外部工具：不可用", "工具 18 个"])
		expect(preview).toContain(marker);
	const rules: ProjectRulesSnapshot = {
		cwd: "/work/project",
		surface: "terminal",
		mode: "agent",
		loaded: true,
		sources: [
			{ kind: "agents", path: "/work/project/AGENTS.md", loaded: false, reason: "终端入口不会自动读取" },
			{ kind: "instruction", path: "/work/project/rules.md", loaded: true },
		],
		skipped: "终端入口不会自动读取",
	};
	expect(projectRulesStatusLabel(rules)).toBe("未加载·指令1");
	const text = formatProjectRules(rules);
	for (const marker of [
		"工作目录：/work/project",
		"入口：终端",
		"AGENTS.md：未加载 — 终端入口不会自动读取",
		"/work/project/rules.md：已加载",
		"终端入口、轻量/纯聊天模式和聊天窗人设不会自动读取项目规则",
		"项目规则不是权限",
	])
		expect(text).toContain(marker);
});

test("the pre-decision full-access explanation names scope, isolation, connections and lifetime", () => {
	const details = fullAccessConfirmation({ cwd: "/work/项目", connections: ["remote-a", "remote-b"] });
	expect(details.title).toBe("切换到完整授权（无沙箱）？");
	for (const text of [
		"不再逐项批准",
		"工作区之外",
		"访问网络",
		"命令不再使用沙箱隔离",
		"计划模式仍禁止写入和命令执行",
		"当前工作目录：/work/项目",
		"remote-a、remote-b",
		"会在切换时断开",
		"仅对本次会话生效",
		"重启",
		"不需要输入确认词",
	]) {
		expect(details.body).toContain(text);
	}
});

test("the run-input hint names all three effects and says steering is not an abort", () => {
	const hint = runInputHint({ stop: "Esc", steer: "Enter", queue: "Ctrl+Q" });
	expect(hint).toContain(`Esc ${RUN_INPUT_EFFECTS.stop}`);
	expect(hint).toContain(`Enter ${RUN_INPUT_EFFECTS.steer}`);
	expect(hint).toContain(`Ctrl+Q ${RUN_INPUT_EFFECTS.queue}`);
	expect(hint).toContain("下一次可接收步骤");
	expect(hint).toContain("当前任务结束后");
	expect(hint).toContain("立即中止");
	expect(hint).toContain("不会立即中止当前步骤");
});

test("permissions.set accepts an explicit confirmation flag only for the full switch", () => {
	const request = command({ type: "permissions.set", target: runtime, mode: "full" });
	expect(parseGuiCommand({ ...request, confirmed: true })).toMatchObject({ mode: "full", confirmed: true });
	expect(parseGuiCommand(request)).toMatchObject({ mode: "full" });
	expectProtocolError(() => parseGuiCommand({ ...request, confirmed: "yes" }), "bad_field");
});

test("approval answers accept a bounded reason only with a denial", () => {
	expect(parseGuiInteractionAnswer({ kind: "approval", decision: "deny" })).toEqual({
		kind: "approval",
		decision: "deny",
	});
	expect(
		parseGuiInteractionAnswer({ kind: "approval", decision: "deny", reason: "改用项目已有依赖" }),
	).toMatchObject({ decision: "deny", reason: "改用项目已有依赖" });
	expectProtocolError(
		() => parseGuiInteractionAnswer({ kind: "approval", decision: "once", reason: "not a denial" }),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiInteractionAnswer({ kind: "approval", decision: "deny", reason: "  " }),
		"bad_field",
	);
	expectProtocolError(
		() =>
			parseGuiInteractionAnswer({
				kind: "approval",
				decision: "deny",
				reason: "长".repeat(MAX_APPROVAL_REASON_CHARS + 1),
			}),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiInteractionAnswer({ kind: "approval", decision: "deny", reason: 42 }),
		"bad_field",
	);
});

const approvalSummary = {
	tool: "bash",
	kind: "execute" as const,
	target: "bun add left-pad",
	cwd: "/work",
	parameters: { timeoutMs: 120_000 },
	sandboxed: true,
	networkAllowed: false,
	timeoutMs: 120_000,
	review: { risk: "high" as const, reason: "安装全局依赖会修改系统环境", manual: false },
};

function pendingInteraction(extra: Record<string, unknown> = {}) {
	return {
		requestId: "interaction-1",
		scope: runtime,
		kind: "approval" as const,
		title: "允许运行命令？",
		detail: "execute · bun add left-pad",
		createdAt: 12,
		...extra,
	};
}

test("a structured approval summary is validated and returned", () => {
	expect(parseApprovalSummary(approvalSummary)).toEqual(approvalSummary);
	expect(parseApprovalSummary({ ...approvalSummary, parameters: undefined }).parameters).toBeUndefined();
});

test("malformed approval summaries are rejected instead of rendered as trust", () => {
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, kind: "run" }), "bad_field");
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, target: "" }), "bad_field");
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, cwd: "" }), "bad_field");
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, sandboxed: "yes" }), "bad_field");
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, timeoutMs: -1 }), "bad_field");
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, review: null }), "bad_field");
	expectProtocolError(
		() => parseApprovalSummary({ ...approvalSummary, review: { ...approvalSummary.review, risk: "severe" } }),
		"bad_field",
	);
	expectProtocolError(
		() => parseApprovalSummary({ ...approvalSummary, review: { ...approvalSummary.review, manual: "no" } }),
		"bad_field",
	);
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, parameters: ["not", "an", "object"] }), "bad_field");
	expectProtocolError(
		() => parseApprovalSummary({ ...approvalSummary, parameters: { payload: "长".repeat(2_000_001) } }),
		"bad_field",
	);
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, unexpected: true }), "bad_field");
});

test("pending interactions accept an older producer without a summary and a validated summary with one", () => {
	const legacy = pendingInteraction();
	expect(parsePendingInteraction(legacy)).toMatchObject({ requestId: "interaction-1", kind: "approval" });
	expect(parsePendingInteraction(legacy)).not.toHaveProperty("approvalSummary");
	const current = pendingInteraction({ approvalSummary });
	expect(parsePendingInteraction(current)).toMatchObject({ approvalSummary });
});

test("malformed pending interactions are rejected before they reach a card", () => {
	expectProtocolError(() => parsePendingInteraction({ ...pendingInteraction(), requestId: "" }), "bad_field");
	expectProtocolError(() => parsePendingInteraction({ ...pendingInteraction(), kind: "permission" }), "bad_field");
	expectProtocolError(() => parsePendingInteraction({ ...pendingInteraction(), title: "" }), "bad_field");
	expectProtocolError(
		() => parsePendingInteraction({ ...pendingInteraction(), scope: { kind: "workspace", projectId: "p" } }),
		"bad_target",
	);
	expectProtocolError(() => parsePendingInteraction({ ...pendingInteraction(), createdAt: -1 }), "bad_field");
	expectProtocolError(
		() => parsePendingInteraction({ ...pendingInteraction(), options: [{ value: "x" }] }),
		"bad_field",
	);
	expectProtocolError(
		() => parsePendingInteraction({ ...pendingInteraction(), approvalSummary: { ...approvalSummary, kind: "bad" } }),
		"bad_field",
	);
	expectProtocolError(
		() => parsePendingInteraction({ ...pendingInteraction(), unexpected: true }),
		"bad_field",
	);
});

test("sensitive approval parameters are accepted only after display redaction", () => {
	const redacted = {
		arguments: {
			env: "[REDACTED]",
			token: "[REDACTED]",
			" token": "[REDACTED]",
			" env ": "[REDACTED]",
			auth: "[REDACTED]",
			credentials: "[REDACTED]",
			apiKey: "[REDACTED]",
			password: "[REDACTED]",
			secret: "[REDACTED]",
			authorization: "[REDACTED]",
			nested: [{ credentials: "[REDACTED]" }, { keep: "value" }],
		},
	};
	const input = pendingInteraction({
		approvalSummary: { ...approvalSummary, parameters: redacted },
	});
	expect(parsePendingInteraction(input)).toMatchObject({ approvalSummary: { parameters: redacted } });

	expectProtocolError(
		() =>
			parsePendingInteraction(
				pendingInteraction({
					approvalSummary: { ...approvalSummary, parameters: { arguments: { token: "secret" } } },
				}),
			),
		"forbidden_payload",
	);
	expectProtocolError(
		() =>
			parsePendingInteraction(
				pendingInteraction({
					approvalSummary: { ...approvalSummary, parameters: { arguments: { nested: [{ env: "HOME" }] } } },
				}),
			),
		"forbidden_payload",
	);
});

test("prototype-pollution keys stay rejected in approval parameters", () => {
	for (const parameters of [
		JSON.parse('{"arguments":{"__proto__":{"polluted":true}}}'),
		{ arguments: { constructor: "x" } },
		{ arguments: { prototype: "x" } },
	]) {
		expectProtocolError(
			() =>
				parsePendingInteraction(
					pendingInteraction({ approvalSummary: { ...approvalSummary, parameters } }),
				),
			"forbidden_payload",
		);
	}
});

test("long questions, option labels and MCP display names fit the shared bounds", () => {
	const longQuestion = "问".repeat(501);
	const options = Array.from({ length: 50 }, (_, index) => ({
		value: `value-${index}`,
		label: "选".repeat(501),
	}));
	const pending = pendingInteraction({ title: longQuestion, options });
	expect(parsePendingInteraction(pending)).toMatchObject({ title: longQuestion });
	const longTool = `mcp-call:${"s".repeat(300)}/tool`;
	expect(parseApprovalSummary({ ...approvalSummary, tool: longTool })).toMatchObject({ tool: longTool });
	expectProtocolError(
		() =>
			parsePendingInteraction(
				pendingInteraction({
					options: Array.from({ length: 51 }, (_, index) => ({ value: `${index}`, label: "选" })),
				}),
			),
		"bad_field",
	);
});

test("a fractional timeout is rejected at the wire; producers must round", () => {
	expectProtocolError(
		() => parseApprovalSummary({ ...approvalSummary, timeoutMs: 1000.1 }),
		"bad_field",
	);
	expect(parseApprovalSummary({ ...approvalSummary, timeoutMs: 1000 })).toMatchObject({ timeoutMs: 1000 });
});

test("the display target is bounded while detail can carry the full value", () => {
	const exact = "x".repeat(25_000);
	expectProtocolError(() => parseApprovalSummary({ ...approvalSummary, target: exact }), "bad_field");
	const truncated = `${exact.slice(0, 19_999)}…`;
	expect(parseApprovalSummary({ ...approvalSummary, target: truncated })).toMatchObject({ target: truncated });
	expect(
		parsePendingInteraction(
			pendingInteraction({
				detail: exact,
				approvalSummary: { ...approvalSummary, target: truncated },
			}),
		),
	).toMatchObject({ detail: exact });
});

test("research inspection commands are workspace reads with bounded ranges", () => {
	expect(parseGuiCommand(command({ type: "research.list", target: workspace })).type).toBe("research.list");
	const paged = parseGuiCommand(command({ type: "research.list", target: workspace, offset: 50, limit: 50 }));
	expect(paged).toMatchObject({ offset: 50, limit: 50 });
	expectProtocolError(
		() => parseGuiCommand(command({ type: "research.list", target: workspace, offset: -1 })),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "research.list", target: workspace, limit: 51 })),
		"bad_field",
	);
	const read = parseGuiCommand(
		command({ type: "research.read", target: workspace, sourceId: "S51", offset: 801, limit: 12_000 }),
	);
	expect(read).toMatchObject({ sourceId: "S51", offset: 801, limit: 12_000 });
	expectProtocolError(() => parseGuiCommand(command({ type: "research.read", target: workspace } as never)), "bad_field");
	expectProtocolError(
		() => parseGuiCommand(command({ type: "research.read", target: workspace, sourceId: "S1", limit: 12_001 })),
		"bad_field",
	);
	expectProtocolError(
		() => parseGuiCommand(command({ type: "research.read", target: runtime as never, sourceId: "S1" })),
		"bad_target",
	);
});

test("attachment reads need a session, source id and image index", () => {
	const parsed = parseGuiCommand(
		command({
			type: "attachments.read",
			target: workspace,
			session: { presetId: "default", sessionId: "session-1" },
			sourceId: "message-1",
			imageIndex: 0,
		}),
	);
	expect(parsed).toMatchObject({ type: "attachments.read", imageIndex: 0 });
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "attachments.read",
					target: workspace,
					session: { presetId: "default", sessionId: "session-1" },
					sourceId: "message-1",
					imageIndex: -1,
				}),
			),
		"bad_field",
	);
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "attachments.read",
					target: workspace,
					session: { presetId: "default", sessionId: "session-1" },
					sourceId: "message-1",
					imageIndex: 1.5,
				}),
			),
		"bad_field",
	);
});

test("image attachments are bounded, local base64 and may accompany empty text", () => {
	const png = { mimeType: "image/png", data: "iVBORw0KGgo=", name: "shot.png" };
	const parsed = parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "", images: [png] }));
	expect(parsed).toMatchObject({ text: "", images: [png] });
	expectProtocolError(
		() => parseGuiCommand(command({ type: "chat.submit", target: runtime, text: "", images: [] })),
		"bad_field",
	);
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "chat.submit",
					target: runtime,
					text: "看",
					images: [{ mimeType: "image/svg+xml", data: "AAAA" }],
				}),
			),
		"bad_field",
	);
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "chat.submit",
					target: runtime,
					text: "看",
					images: Array.from({ length: 5 }, () => png),
				}),
			),
		"bad_field",
	);
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "chat.submit",
					target: runtime,
					text: "看",
					images: [{ mimeType: "image/png", data: "not base64!" }],
				}),
			),
		"bad_field",
	);
	// A remote URL or credential-shaped field cannot masquerade as local bytes.
	expectProtocolError(
		() =>
			parseGuiCommand(
				command({
					type: "chat.submit",
					target: runtime,
					text: "看",
					images: [{ mimeType: "image/png", data: "AAAA", token: "secret" } as never],
				}),
			),
		"bad_field",
	);
});

test("approval timeouts keep sub-second precision and use whole units only when exact", () => {
	expect(formatApprovalTimeout(1500)).toBe("1500 毫秒");
	expect(formatApprovalTimeout(61000)).toBe("61 秒");
	expect(formatApprovalTimeout(120000)).toBe("2 分钟");
});

test("user terminal rejects stale target classes, missing consent and multiline keystrokes", () => {
	const review = { cwd: "/project", permissions: "manual", terminalRevision: 2 } as const;
	const run = command({ target: runtime, type: "terminal.run", command: "bun test", confirmed: true, ...review });
	expectProtocolError(() => parseGuiCommand({ ...run, terminalRevision: undefined }));
	expectProtocolError(() => parseGuiCommand({ ...run, cwd: "" }));
	expectProtocolError(() => parseGuiCommand({ ...run, permissions: "invalid" }));
	expect(parseGuiCommand(run)).toMatchObject({ type: "terminal.run", target: runtime });
	expectProtocolError(() => parseGuiCommand({ ...run, confirmed: false }));
	expectProtocolError(() => parseGuiCommand({ ...run, target: workspace }));
	const send = command({ target: runtime, type: "terminal.input", jobId: "j", line: "", terminalRevision: 2 });
	expectProtocolError(() => parseGuiCommand({ ...send, terminalRevision: -1 }));
	const resume = command({
		target: runtime,
		type: "terminal.resumeInput",
		jobId: "j",
		terminalRevision: 2,
		confirmed: true,
	});
	expect(parseGuiCommand(resume)).toMatchObject({ type: "terminal.resumeInput", jobId: "j" });
	expectProtocolError(() => parseGuiCommand({ ...resume, confirmed: false }));
	expectProtocolError(() => parseGuiCommand({ ...resume, line: "injected" }));
	expect(parseGuiCommand(send)).toMatchObject({ line: "" });
	expectProtocolError(() => parseGuiCommand({ ...send, line: "a\nb" }));
	expectProtocolError(() => parseGuiCommand({ ...send, jobId: "" }));
});
