import { expect, test } from "bun:test";
import type {
	GuiEvent,
	GuiSnapshot,
	ProjectSnapshotWire,
	TranscriptEntry,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import {
	addNotice,
	applyEvent,
	clearVisibleNotices,
	discardPausedCommand,
	dismissNotice,
	draftFor,
	initialState,
	mainDraftKey,
	newSessionCommand,
	noticeHistory,
	orderedProjectTasks,
	organizeSessionCommand,
	projectApplyCommand,
	projectProgress,
	resumePausedCommand,
	retryCommand,
	retryPlanCommand,
	setPermissionsCommand,
	setPlanCommand,
	submitCommand,
	uiSaveCommand,
	stopCommand,
	visibleNotices,
	type WorkbenchState,
} from "../src/state";

const scope = {
	kind: "runtime" as const,
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 2,
};
const session = { presetId: "default", sessionId: "session-1" };
const context = { controllerId: "controller-1", commandId: "command-1" };

const snapshot: GuiSnapshot = {
	v: 1,
	serverEpoch: "epoch-1",
	cursor: 4,
	workspace: {
		projectId: "project-1",
		cwd: "E:/workspace",
		sessions: [{ key: session, title: "当前", updatedAt: 1, active: true }],
		presets: [{ id: "default", label: "默认", light: false }],
		resources: [],
		tracesEnabled: false,
		models: [
			{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
		],
	},
	runtime: {
		scope,
		session,
		status: "idle",
		plan: false,
		permissions: "manual",
		jobs: [],
	},
	pending: [],
};

function event(overrides: Partial<GuiEvent> & Pick<GuiEvent, "type" | "payload">): GuiEvent {
	return {
		v: 1,
		serverEpoch: "epoch-1",
		seq: 5,
		target: scope,
		...overrides,
	} as GuiEvent;
}

function entry(id: string, text: string): TranscriptEntry {
	return { id, role: "assistant", text, at: 1 };
}

function open(initial: GuiSnapshot = snapshot): WorkbenchState {
	return applyEvent(initialState(), event({ type: "snapshot", payload: initial, seq: 4 }));
}

test("disabling tasks discards the old board and ignores in-flight project updates", () => {
	const project = {
		v: 1 as const,
		projectId: snapshot.workspace.projectId,
		workspace: snapshot.workspace.cwd,
		revision: 1,
		tasks: [],
		updatedAt: 1,
	};
	const disabled = open({ ...snapshot, workspace: { ...snapshot.workspace, projectTasks: false }, project });
	const delayed = applyEvent(
		disabled,
		event({ type: "project", target: { kind: "workspace", projectId: project.projectId }, payload: { ...project, revision: 2 } }),
	);
	expect(disabled.project).toBeUndefined();
	expect(delayed.project).toBeUndefined();
	expect(delayed.cursor).toBe(5);
	const enabled = open({ ...snapshot, project });
	const other = { ...project, projectId: "previous-project", revision: 33 };
	const stale = applyEvent(enabled, event({ type: "project", target: { kind: "workspace", projectId: other.projectId }, payload: other }));
	expect(stale.project).toEqual(project);
});

test("workbench commands stay local while a path is still a valid chat prompt", () => {
	const state = open();
	expect(submitCommand(state, "/model", context)).toBeUndefined();
	expect(submitCommand(state, "/unknown-command", context)).toBeUndefined();
	expect(submitCommand(state, "/src/main.ts", context)).toMatchObject({ type: "chat.submit", text: "/src/main.ts" });
	expect(submitCommand(state, "/team list", context)).toMatchObject({ type: "chat.submit", text: "/team list" });
});

test("a snapshot establishes epoch, workspace, runtime and pending state", () => {
	const state = open();
	expect(state.status).toBe("open");
	expect(state.epoch).toBe("epoch-1");
	expect(state.cursor).toBe(4);
	expect(state.projectId).toBe("project-1");
	expect(state.session).toEqual(session);
	expect(state.runtime?.status).toBe("idle");
	expect(state.sessions).toHaveLength(1);
	expect(state.models).toEqual([
		{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
	]);
});

test("an event from another epoch is ignored unless it is a snapshot", () => {
	const state = open();
	const stale = applyEvent(state, event({ type: "runtime", serverEpoch: "epoch-old", payload: snapshot.runtime! }));
	expect(stale).toBe(state);
	const fresh = applyEvent(
		state,
		event({
			type: "snapshot",
			serverEpoch: "epoch-2",
			seq: 1,
			payload: { ...snapshot, serverEpoch: "epoch-2", cursor: 1 },
		}),
	);
	expect(fresh.epoch).toBe("epoch-2");
	expect(fresh.cursor).toBe(1);
});

test("duplicate or older cursors do not mutate state", () => {
	const state = open();
	expect(applyEvent(state, event({ type: "notice", seq: 4, payload: { message: "dup", level: "info" } }))).toBe(state);
	const applied = applyEvent(state, event({ type: "notice", seq: 5, payload: { message: "new", level: "info" } }));
	expect(applied.notices.map(item => item.message)).toEqual(["new"]);
	expect(applied.cursor).toBe(5);
});

test("appended transcript entries are deduplicated, replaced and scoped to the active session", () => {
	const state = open();
	const appended = applyEvent(
		state,
		event({ type: "transcript.append", payload: { session, entries: [entry("e1", "a")] } }),
	);
	const duplicated = applyEvent(
		appended,
		event({ type: "transcript.append", seq: 6, payload: { session, entries: [entry("e1", "a"), entry("e2", "b")] } }),
	);
	expect(duplicated.transcript.map(item => item.id)).toEqual(["e1", "e2"]);
	const foreign = applyEvent(
		duplicated,
		event({
			type: "transcript.append",
			seq: 7,
			payload: { session: { presetId: "default", sessionId: "session-other" }, entries: [entry("x", "leak")] },
		}),
	);
	expect(foreign.transcript).toBe(duplicated.transcript);
	expect(foreign.cursor).toBe(7);
	const replaced = applyEvent(
		foreign,
		event({
			type: "transcript.replace",
			seq: 8,
			payload: { v: 1, session, cursor: null, entries: [entry("e9", "c")] },
		}),
	);
	expect(replaced.transcript.map(item => item.id)).toEqual(["e9"]);
});

test("interactions are deduplicated and settled requests disappear", () => {
	const pending = {
		requestId: "interaction-1",
		scope,
		kind: "approval" as const,
		title: "允许？",
		createdAt: 1,
	};
	const state = open();
	const once = applyEvent(state, event({ type: "interaction", payload: pending }));
	const twice = applyEvent(once, event({ type: "interaction", seq: 6, payload: pending }));
	expect(twice.pending).toHaveLength(1);
	const settled = applyEvent(
		twice,
		event({ type: "interaction.settled", seq: 7, payload: { requestId: "interaction-1" } }),
	);
	expect(settled.pending).toEqual([]);
});

test("notices are bounded and error events surface as errors", () => {
	let state = open();
	for (let index = 0; index < 60; index++)
		state = applyEvent(
			state,
			event({ type: "notice", seq: state.cursor + 1, payload: { message: `n${index}`, level: "info" } }),
		);
	expect(state.notices).toHaveLength(50);
	expect(state.notices.at(-1)?.message).toBe("n59");
	const failed = applyEvent(
		state,
		event({ type: "error", seq: state.cursor + 1, payload: { code: "internal", message: "boom" } }),
	);
	expect(failed.notices.at(-1)).toMatchObject({ level: "error", message: "boom" });
});

test("unresolved warnings survive a flood of status notices", () => {
	let state = addNotice(open(), "warning", "发送结果未确认，草稿已保留。", 1_000);
	for (let index = 0; index < 60; index++) state = addNotice(state, "info", `状态 ${index}`, 1_000 + index);
	expect(state.notices.some(item => item.message === "发送结果未确认，草稿已保留。")).toBe(true);
	expect(state.notices).toHaveLength(50);
	let warnings = open();
	for (let index = 0; index < 60; index++) warnings = addNotice(warnings, "warning", `警告 ${index}`, 1_000 + index);
	expect(warnings.notices).toHaveLength(60);
});

test("repeated identical notices collapse into one countable row", () => {
	let state = open();
	const now = 1_000;
	for (let index = 0; index < 3; index++)
		state = addNotice(state, "error", "工作台没有 /bogus 命令。", now + index);
	const visible = visibleNotices(state, now + 10);
	expect(visible).toHaveLength(1);
	expect(visible[0]).toMatchObject({ message: "工作台没有 /bogus 命令。", count: 3 });
});

test("notice ids are opaque and never contain HTML-rewritten separators", () => {
	const state = addNotice(open(), "error", "工作台没有 /bogus 命令。", 1_000);
	const notice = visibleNotices(state, 1_100)[0]!;
	expect(notice.id).toMatch(/^[a-z0-9-]+$/i);
	expect(notice.id).not.toContain("\u0000");
	expect(notice.id).not.toContain("\uFFFD");
});

test("success and info notices expire while ordinary errors need a dismiss", () => {
	let state = addNotice(open(), "success", "会话已归档。", 1_000);
	state = addNotice(state, "info", "已接管控制。", 1_000);
	state = addNotice(state, "error", "读取历史失败", 1_000);
	expect(visibleNotices(state, 1_100)).toHaveLength(3);
	expect(visibleNotices(state, 20_000).map(item => item.message)).toEqual(["读取历史失败"]);
	expect(noticeHistory(state, 20_000).map(item => item.message)).toEqual(["已接管控制。", "会话已归档。"]);
	state = dismissNotice(state, visibleNotices(state, 20_000)[0]!.id);
	expect(visibleNotices(state, 20_000)).toEqual([]);
	expect(noticeHistory(state, 20_000).some(item => item.message === "读取历史失败")).toBe(true);
});

test("a new session hides the previous session's ordinary error but keeps unconfirmed delivery", () => {
	let state = addNotice(open(), "error", "工作台没有 /bogus 命令。", 1_000);
	state = addNotice(state, "warning", "发送结果未确认，草稿已保留。", 1_000);
	const nextSession = { presetId: "default", sessionId: "session-2" };
	const switched = applyEvent(
		state,
		event({
			type: "runtime",
			seq: state.cursor + 1,
			payload: {
				...snapshot.runtime!,
				scope: { ...scope, sessionId: "session-2", generation: 3 },
				session: nextSession,
			},
		}),
	);
	expect(visibleNotices(switched, 1_100).map(item => item.message)).toEqual(["发送结果未确认，草稿已保留。"]);
	expect(noticeHistory(switched, 1_100).map(item => item.message)).toEqual(["工作台没有 /bogus 命令。"]);
});

test("a workspace switch hides ordinary notices from the old project but keeps important ones", () => {
	let state = addNotice(open(), "error", "读取历史失败", 1_000);
	state = addNotice(state, "warning", "发送结果未确认，草稿已保留。", 1_000);
	const switched = applyEvent(
		state,
		event({
			type: "snapshot",
			seq: 5,
			payload: {
				...snapshot,
				cursor: 5,
				workspace: { ...snapshot.workspace, projectId: "project-2", cwd: "/other" },
			},
		}),
	);
	expect(switched.projectId).toBe("project-2");
	expect(visibleNotices(switched, 1_100).map(item => item.message)).toEqual(["发送结果未确认，草稿已保留。"]);
	expect(noticeHistory(switched, 1_100).map(item => item.message)).toEqual(["读取历史失败"]);
});

test("clear dismisses the visible rows without losing important history", () => {
	const state = addNotice(addNotice(open(), "error", "读取失败", 1_000), "warning", "结果未确认", 1_000);
	const cleared = clearVisibleNotices(state, 1_100);
	expect(visibleNotices(cleared, 1_100)).toEqual([]);
	expect(noticeHistory(cleared, 1_100).map(item => item.message)).toEqual(["结果未确认", "读取失败"]);
});

test("runtime and session commands carry the live runtime scope", () => {
	const state = open();
	expect(submitCommand(state, "继续", context)).toMatchObject({
		type: "chat.submit",
		target: scope,
		text: "继续",
		commandId: "command-1",
	});
	expect(submitCommand(state, "   ", context)).toBeUndefined();
	expect(stopCommand(state, context)).toMatchObject({ type: "chat.stop", target: scope });
	expect(setPlanCommand(state, true, context)).toMatchObject({ type: "mode.setPlan", target: scope, plan: true });
	expect(setPermissionsCommand(state, "auto", context)).toMatchObject({
		type: "permissions.set",
		target: scope,
		mode: "auto",
	});
	expect(newSessionCommand(state, context)).toMatchObject({
		type: "sessions.new",
		target: { kind: "workspace", projectId: "project-1" },
	});
	expect(submitCommand(initialState(), "x", context)).toBeUndefined();
});

test("retry carries a replay confirmation only when the user approved exact calls", () => {
	const state = open();
	expect(retryCommand(state, context, "recovery-key")).toMatchObject({
		type: "chat.retry",
		target: scope,
		recoveryId: "recovery-key",
		commandId: "command-1",
		controllerId: "controller-1",
	});
	expect(retryCommand(state, context, "recovery-key", ["call_write", "call_bash"])).toMatchObject({
		type: "chat.retry",
		target: scope,
		recoveryId: "recovery-key",
		replay: { callIds: ["call_write", "call_bash"] },
	});
	// Cancelling the replay panel leaves the ordinary continue command untouched.
	const cancelled = retryCommand(state, context, "recovery-key", []);
	expect(cancelled?.type).toBe("chat.retry");
	if (cancelled?.type === "chat.retry") expect(cancelled.replay).toBeUndefined();
	// The plan query names the same failure turn and does not carry call ids.
	expect(retryPlanCommand(state, context, "recovery-key")).toMatchObject({
		type: "chat.retry.plan",
		target: scope,
		recoveryId: "recovery-key",
	});
	expect(retryPlanCommand(initialState(), context, "recovery-key")).toBeUndefined();
});

test("paused message commands only address ids present in the runtime snapshot", () => {
	const paused = open({
		...snapshot,
		runtime: {
			...snapshot.runtime!,
			pausedMessages: [
				{ id: "pause-1", text: "排队 B", queue: "followUp", pausedAt: 1 },
				{ id: "pause-2", text: "引导 S", queue: "steer", pausedAt: 2 },
			],
		},
	});
	expect(organizeSessionCommand(paused, session, { kind: "delete", confirmed: true }, context)).toBeUndefined();
	const other = { ...session, sessionId: "other" };
	expect(organizeSessionCommand(paused, other, { kind: "delete", confirmed: true }, context)).toMatchObject({
		session: other,
	});
	expect(resumePausedCommand(paused, "pause-1", context)).toMatchObject({
		type: "chat.paused.resume",
		target: scope,
		pauseId: "pause-1",
	});
	expect(discardPausedCommand(paused, "pause-2", context)).toMatchObject({
		type: "chat.paused.discard",
		target: scope,
		pauseId: "pause-2",
	});
	expect(resumePausedCommand(paused, "missing", context)).toBeUndefined();
	expect(discardPausedCommand(open(), "pause-1", context)).toBeUndefined();
});

test("jobs events update the runtime job list", () => {
	const state = open();
	const updated = applyEvent(
		state,
		event({
			type: "jobs",
			seq: 5,
			payload: { jobs: [{ id: "job-1", command: "bun test", status: "running", startedAt: 1 }] },
		}),
	);
	expect(updated.runtime?.jobs).toHaveLength(1);
	const stale = applyEvent(
		updated,
		event({ type: "jobs", seq: 6, target: { ...scope, generation: 1 }, payload: { jobs: [] } }),
	);
	expect(stale.cursor).toBe(6);
	expect(stale.runtime?.jobs).toEqual(updated.runtime?.jobs);
});

const project: ProjectSnapshotWire = {
	v: 1,
	projectId: "project-1",
	workspace: "E:/workspace",
	revision: 2,
	updatedAt: 10,
	tasks: [
		{
			id: "t1",
			title: "实施",
			stage: "active",
			focused: true,
			acceptance: [],
			evidence: [],
			sessions: [],
			updatedAt: 4,
			revision: 1,
		},
		{
			id: "t2",
			title: "评审",
			stage: "review",
			focused: true,
			acceptance: [],
			evidence: [],
			sessions: [],
			waiting: { kind: "user", reason: "等确认" },
			updatedAt: 3,
			revision: 1,
		},
		{
			id: "t3",
			title: "排队",
			stage: "queued",
			focused: false,
			acceptance: [],
			evidence: [],
			sessions: [],
			updatedAt: 2,
			revision: 1,
		},
		{
			id: "t4",
			title: "完成",
			stage: "done",
			focused: false,
			acceptance: [],
			evidence: [{ kind: "user", summary: "用户确认", at: 1 }],
			sessions: [],
			updatedAt: 1,
			revision: 1,
		},
	],
};

const ui: WorkspaceUiStateWire = {
	v: 1,
	revision: 3,
	view: { panel: "project" },
	drafts: [{ key: { presetId: "default", sessionId: "session-1", channelId: "main" }, text: "草稿", updatedAt: 1 }],
	updatedAt: 5,
};

test("a model-account snapshot keeps presets, session ui and drafts", () => {
	const state = open({
		...snapshot,
		ui,
		workspace: {
			...snapshot.workspace,
			modelAccess: {
				key: "opencode-go/deepseek",
				provider: "opencode-go",
				modelId: "deepseek",
				label: "DeepSeek",
				mode: "native",
				authSource: "oauth",
				authLabel: "OAuth 订阅账号",
				account: "user@example.test",
				credentialCount: 1,
				currentAvailable: true,
				canSignOut: true,
			},
		},
	});
	expect(state.modelAccess).toMatchObject({ authSource: "oauth", canSignOut: true });
	expect(state.presets).toEqual(snapshot.workspace.presets);
	expect(state.ui?.revision).toBe(3);
	expect(draftFor(state, mainDraftKey(session))).toBe("草稿");
});

test("a runtime model change refreshes the displayed auth source without touching drafts", () => {
	const state = applyEvent(
		open({ ...snapshot, ui }),
		event({
			type: "runtime",
			seq: 5,
			payload: {
				...snapshot.runtime!,
				model: { provider: "openrouter", id: "fast", key: "openrouter/fast" },
				modelAccess: {
					key: "openrouter/fast",
					provider: "openrouter",
					modelId: "fast",
					label: "Fast",
					mode: "native",
					authSource: "api_key",
					authLabel: "已保存的 API key",
					credentialCount: 1,
					currentAvailable: true,
					canSignOut: true,
				},
			},
		}),
	);
	expect(state.modelAccess).toMatchObject({ provider: "openrouter", authSource: "api_key" });
	expect(state.runtime?.model?.key).toBe("openrouter/fast");
	expect(draftFor(state, mainDraftKey(session))).toBe("草稿");
});

test("project and ui events carry workspace records with their own revisions", () => {
	const state = applyEvent(
		applyEvent(open(), event({ type: "project", seq: 5, payload: project })),
		event({ type: "ui", seq: 6, payload: ui }),
	);
	expect(state.project?.revision).toBe(2);
	expect(state.ui?.revision).toBe(3);
	expect(draftFor(state, mainDraftKey(session))).toBe("草稿");
	expect(draftFor(state, { ...mainDraftKey(session), channelId: "sidechat" })).toBeUndefined();
	expect(projectProgress(state.project)).toMatchObject({ total: 4, done: 1, focused: 2, waiting: 1 });
	expect(orderedProjectTasks(state.project).map(task => task.stage)).toEqual(["active", "review", "queued", "done"]);
});

test("cancelled and archived tasks leave progress, focus and the daily list", () => {
	const cancelled = {
		...project.tasks[0]!,
		id: "cancelled",
		focused: false,
		cancelled: { reason: "重复创建", at: 2 },
	};
	const archived = {
		...project.tasks[3]!,
		id: "archived",
		focused: false,
		archivedAt: 2,
	};
	const withClosed = { ...project, revision: 3, tasks: [...project.tasks, cancelled, archived] };
	expect(projectProgress(withClosed)).toMatchObject({ total: 4, done: 1, focused: 2, waiting: 1 });
	expect(orderedProjectTasks(withClosed).map(task => task.id)).not.toContain("archived");
	expect(orderedProjectTasks(withClosed).map(task => task.id)).toContain("cancelled");
});

test("project apply and ui save commands use the loaded revisions", () => {
	const state = applyEvent(
		applyEvent(open(), event({ type: "project", seq: 5, payload: project })),
		event({ type: "ui", seq: 6, payload: ui }),
	);
	expect(projectApplyCommand(state, { type: "create", title: "新任务" }, context)).toMatchObject({
		type: "project.apply",
		expectedRevision: 2,
	});
	expect(uiSaveCommand(state, { drafts: [{ key: mainDraftKey(session), text: "新草稿" }] }, context)).toMatchObject({
		type: "ui.save",
		expectedRevision: 3,
	});
	expect(
		projectApplyCommand({ ...state, project: undefined }, { type: "create", title: "x" }, context),
	).toBeUndefined();
});

test("transcript.remove deletes only the named entries in the active session", () => {
	let state = open();
	state = applyEvent(state, event({ type: "transcript.append", payload: { session, entries: [entry("a", "1"), entry("b", "2")] } }));
	state = applyEvent(
		state,
		event({ type: "transcript.remove", seq: 6, payload: { session, entryIds: ["a"] } }),
	);
	expect(state.transcript.map(item => item.id)).toEqual(["b"]);
	const foreign = applyEvent(
		state,
		event({
			type: "transcript.remove",
			seq: 7,
			payload: { session: { presetId: "default", sessionId: "session-other" }, entryIds: ["b"] },
		}),
	);
	expect(foreign.transcript.map(item => item.id)).toEqual(["b"]);
});

test("review tasks waiting on a dependency do not add dependency to waitingKinds", () => {
	const withDependency = {
		...project,
		revision: 3,
		tasks: [
			...project.tasks,
			{
				...project.tasks[0]!,
				id: "review-dependency",
				stage: "review" as const,
				focused: false,
				waiting: { kind: "dependency" as const, reason: "服务维护" },
			},
		],
	};
	expect(projectProgress(withDependency)).toMatchObject({
		total: 5,
		done: 1,
		focused: 2,
		waiting: 2,
		waitingKinds: ["user"],
	});
});
