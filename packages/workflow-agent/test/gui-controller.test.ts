import { expect, test } from "bun:test";
import type {
	GuiCommand,
	JobSummary,
	ResourceSummary,
	RuntimeScope,
	RuntimeSnapshot,
	SessionKey,
	SessionSummary,
} from "@z9t/workflow-ui-protocol";
import { GuiController, type GuiControllerDeps, type RuntimePort, type WorkspacePort } from "../src/gui/controller";

const PROJECT = "project-1";
const scope: RuntimeScope = {
	kind: "runtime",
	projectId: PROJECT,
	presetId: "default",
	sessionId: "session-1",
	generation: 3,
};
const workspaceScope = { kind: "workspace" as const, projectId: PROJECT };

function command(value: Record<string, unknown>): GuiCommand {
	return {
		v: 1,
		commandId: "command-1",
		controllerId: "controller-1",
		...value,
	} as GuiCommand;
}

interface Calls {
	refused: string[];
	activated: SessionKey[];
	newSessions: number;
	stopped: number;
	submitted: string[];
	resumedPaused: string[];
	discardedPaused: string[];
	plan: boolean[];
	permissions: string[];
	permissionConfirmations: boolean[];
	presets: string[];
	projectApplies: { command: unknown; expectedRevision: number }[];
	uiSaves: { update: unknown; expectedRevision: number }[];
	goalActions: string[];
	retries: number;
	retryPlans: string[];
	compactions: number;
	dismissedRecovery: string[];
	changePreviews: { turn: string; path?: string }[];
	changeRestores: { turn: string; path?: string; revision: string; confirmed: true }[];
	researchPages: { offset?: number; limit?: number }[];
}

function fixture(
	overrides: {
		allows?: boolean;
		goal?: boolean;
		withRuntime?: boolean;
		conflict?: boolean;
		supportsImages?: boolean;
		discardFailure?: string;
	} = {},
) {
	const calls: Calls = {
		refused: [],
		activated: [],
		newSessions: 0,
		stopped: 0,
		submitted: [],
		resumedPaused: [],
		discardedPaused: [],
		plan: [],
		permissions: [],
		permissionConfirmations: [],
		presets: [],
		projectApplies: [],
		uiSaves: [],
		goalActions: [],
		retries: 0,
		retryPlans: [],
		compactions: 0,
		dismissedRecovery: [],
		changePreviews: [],
		changeRestores: [],
		researchPages: [],
	};
	const sessions: SessionSummary[] = [
		{ key: { presetId: "default", sessionId: "session-1" }, title: "当前", updatedAt: 1, active: true },
	];
	const resources: ResourceSummary[] = [{ kind: "tool", key: "bash", enabled: true, temporary: false, label: "bash" }];
	const jobs: JobSummary[] = [{ id: "job-1", command: "bun test", status: "running", startedAt: 1 }];
	const project = {
		v: 1 as const,
		projectId: "project-1",
		workspace: "E:/workspace",
		revision: 0,
		tasks: [],
		updatedAt: 0,
	};
	const uiState = { v: 1 as const, revision: 0, view: {}, drafts: [], updatedAt: 0 };
	const workspace: WorkspacePort = {
		searchSessions: async () => ({ hits: [], unreadable: 0 }),
		cwd: () => "E:/workspace",
		sessions: async () => sessions,
		presets: () => [{ id: "default", label: "默认", light: false }],
		resources: () => resources,
		tracesEnabled: () => false,
		newSession: async () => {
			calls.newSessions++;
			return { presetId: "default", sessionId: "new-session" };
		},
		activateSession: async key => {
			calls.activated.push(key);
		},
		organizeSession: async () => undefined,
		readSession: async (key, cursor) => ({
			v: 1,
			session: key,
			cursor: null,
			entries: [{ id: "e1", role: "user", text: `cursor:${cursor ?? "newest"}`, at: 1 }],
		}),
		readEntry: async (key, entryId, _sourceId, offset) => ({
			v: 1,
			session: key,
			entryId,
			revision: "revision",
			length: 1,
			offset: offset ?? 0,
			text: "entry",
		}),
		selectPreset: async () => {
			throw Object.assign(new Error("预设切换需要终端交接"), { code: "restart_required" });
		},
		jobs: () => jobs,
		jobOutput: (_id, cursor) => ({ text: "tail", cursor: cursor ?? 0, truncated: false }),
		stopJob: async () => {
			calls.refused.push("job-stopped");
		},
		pending: () => [],
		answer: async () => undefined,
		revokeResource: async (kind, key) => {
			calls.refused.push(`revoke:${kind}:${key}`);
			return [];
		},
		research: async options => {
			calls.researchPages.push(options ?? {});
			return {
				offset: options?.offset ?? 0,
			sources: [
				{
					id: "S1",
					title: "来源一",
					retrievedAt: "2026-12-12T00:00:00.000Z",
					read: true,
					coverage: {
						acquisition: "local",
						fetchedBytes: 1004,
						fetchTruncated: false,
						extractedChars: 1004,
						totalChars: 1004,
						extractionTruncated: false,
					},
					range: { offset: 1, end: 800, totalChars: 1004, nextOffset: 801, truncated: true },
					reportReferences: [],
				},
			],
				total: 1,
				limit: options?.limit ?? 50,
				truncated: false,
			};
		},
		researchRead: async (id, options) => ({
			id,
			title: "来源一",
			retrievedAt: "2026-12-12T00:00:00.000Z",
			read: true,
			coverage: {
				acquisition: "local",
				fetchedBytes: 1004,
				fetchTruncated: false,
				extractedChars: 1004,
				totalChars: 1004,
				extractionTruncated: false,
			},
			range: {
				offset: options?.offset ?? 1,
				end: 1004,
				totalChars: 1004,
				truncated: (options?.offset ?? 1) > 1,
			},
			reportReferences: [],
			text: "证据正文",
		}),
		readAttachment: async (_session, _sourceId, _imageIndex) => ({
			image: {
				mimeType: "image/png",
				dataUrl: `data:image/png;base64,AAAA`,
				bytes: 3,
			},
		}),
		project: async () => project,
		applyProject: async (command, expectedRevision) => {
			if (overrides.conflict) throw Object.assign(new Error("项目已被其他窗口修改"), { code: "conflict" });
			calls.projectApplies.push({ command, expectedRevision });
			return { ...project, revision: expectedRevision + 1 };
		},
		memory: async () => ({ mode: "review", revision: 0, entries: [], pending: [] }),
		applyMemory: async () => {
			throw new Error("测试未配置项目记忆写入");
		},
		ui: async () => uiState,
		saveUi: async (update, expectedRevision) => {
			calls.uiSaves.push({ update, expectedRevision });
			return { ...uiState, revision: expectedRevision + 1 };
		},
		models: () => [
			{ key: "opencode-go/deepseek", provider: "opencode-go", id: "deepseek", label: "DeepSeek", configured: true },
		],
		traces: async () => [],
		changes: async () => ({ revision: "rev-1", turns: [], boundary: "只恢复直接文本修改" }),
		previewChanges: async (turn, path) => {
			calls.changePreviews.push({ turn, path });
			return {
				revision: "rev-1",
				turn,
				...(path === undefined ? {} : { path }),
				firstAt: "2026-12-13T08:00:00.000Z",
				lastAt: "2026-12-13T08:00:00.000Z",
				changes: 1,
				files: [{ path: "/workspace/a.txt", relativePath: "a.txt", action: "overwrite", changes: 1, firstAt: "", lastAt: "" }],
				deleteCount: 0,
				overwriteCount: 1,
				recreateCount: 0,
				boundary: "只恢复直接文本修改",
			};
		},
		restoreChanges: async input => {
			calls.changeRestores.push(input);
			if (overrides.conflict)
				throw Object.assign(new Error("恢复冲突：文件已被人工修改"), {
					code: "conflict",
					data: {
						revision: "rev-2",
						turn: input.turn,
						files: [
							{
								path: "/workspace/a.txt",
								relativePath: "a.txt",
								action: "overwrite",
								status: "conflict",
								message: "本轮之后有新的修改",
							},
						],
						restored: 0,
						unchanged: 0,
						conflict: 1,
						pending: 0,
						complete: false,
						boundary: "只恢复直接文本修改",
					},
				});
			return {
				revision: "rev-2",
				turn: input.turn,
				files: [{ path: "/workspace/a.txt", relativePath: "a.txt", action: "overwrite", status: "restored" }],
				restored: 1,
				unchanged: 0,
				conflict: 0,
				pending: 0,
				complete: true,
				boundary: "只恢复直接文本修改",
			};
		},
		traceRead: async () => {
			throw Object.assign(new Error("未找到轨迹"), { code: "invalid" });
		},
		traceCompare: async (left, right) => ({ left, right, diff: "", truncated: false }),
	};
	const paused: NonNullable<RuntimeSnapshot["pausedMessages"]> = [
		{ id: "pause-1", text: "排队 B", queue: "followUp", pausedAt: 1 },
		{ id: "pause-2", text: "引导 S", queue: "steer", pausedAt: 2 },
	];
	const runtime: RuntimePort = {
		scope: () => scope,
		status: () => "idle",
		model: () => ({ provider: "opencode-go", id: "deepseek-v4.1-flash" }),
		supportsImages: () => overrides.supportsImages === true,
		plan: () => false,
		permissions: () => "manual",
		goal: () => (overrides.goal ? { objective: "ship GUI", status: "active", tokensUsed: 1 } : undefined),
		usage: () => ({
			context: { tokens: 1_024, contextWindow: 8_192, percent: 12.5, estimated: true },
			inputTokens: 900,
			outputTokens: 124,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: 1_024,
			costUsd: 0.012,
			pricing: "fixed",
		}),
		compaction: () => ({ running: false, since: 1, result: { at: 2, ok: true } }),
		retryState: () => ({ since: 3, attempt: 1, maxAttempts: 3, retryAt: 4 }),
		dismissedRecovery: () => ["1:error"],
		retry: async () => {
			calls.retries++;
			return { started: true };
		},
		retryPlan: async (recoveryId: string) => {
			calls.retryPlans.push(recoveryId);
			return { retryable: true, mode: "replay", calls: [{ callId: "call-1", name: "read" }] };
		},
		compact: async () => {
			calls.compactions++;
			return { started: true };
		},
		dismissRecovery: entryId => {
			calls.dismissedRecovery.push(entryId);
		},
		submit: async (text, _steeringRunId, images) => {
			if (text === "refused") return { admitted: false, error: "会话忙" };
			calls.submitted.push(images?.length ? `${text} [images:${images.length}]` : text);
			return { admitted: true };
		},
		pausedMessages: () => paused.map(item => ({ ...item })),
		resumePausedMessage: async id => {
			calls.resumedPaused.push(id);
			if (id === "refused") return { status: "refused", error: "消息仍不能发送" };
			const index = paused.findIndex(item => item.id === id);
			if (index < 0) return { status: "missing" };
			paused.splice(index, 1);
			return { status: "resumed" };
		},
		discardPausedMessage: async id => {
			calls.discardedPaused.push(id);
			if (overrides.discardFailure) throw new Error(overrides.discardFailure);
			const index = paused.findIndex(item => item.id === id);
			if (index < 0) return { status: "missing" };
			paused.splice(index, 1);
			return { status: "discarded" };
		},
		stop: async () => {
			calls.stopped++;
		},
		pauseGoal: async () => {
			calls.goalActions.push("pause");
		},
		resumeGoal: async () => {
			calls.goalActions.push("resume");
		},
		dropGoal: async () => {
			calls.goalActions.push("drop");
		},
		setPlan: plan => calls.plan.push(plan),
		setPermissions: async (mode, options) => {
			calls.permissions.push(mode);
			calls.permissionConfirmations.push(options?.confirmed === true);
			return undefined;
		},
		selectModel: async () => undefined,
		setTracesEnabled: async enabled => ({ enabled }),
		sidechatSubmit: async (channelId, prompt) => ({
			channelId,
			conversationKey: "side-key",
			replyText: `侧聊：${prompt}`,
			at: 1,
			scope,
		}),
		sidechatStop: async () => undefined,
	};
	const deps: GuiControllerDeps = {
		projectId: PROJECT,
		serverEpoch: () => "epoch-1",
		cursor: () => 7,
		allowsController: () => overrides.allows ?? true,
		workspace,
		runtime: () => (overrides.withRuntime === false ? undefined : runtime),
	};
	return { controller: new GuiController(deps), calls, sessions, resources, jobs };
}

async function refusedCode(controller: GuiController, value: GuiCommand): Promise<string | undefined> {
	const result = await controller.execute(value);
	expect(result.ok).toBe(false);
	return result.code;
}

test("snapshot merges workspace, runtime, goal and pending state", async () => {
	const { controller, sessions } = fixture({ goal: true });
	const snapshot = await controller.snapshot();
	expect(snapshot.serverEpoch).toBe("epoch-1");
	expect(snapshot.cursor).toBe(7);
	expect(snapshot.workspace.projectId).toBe(PROJECT);
	expect(snapshot.workspace.sessions).toEqual(sessions);
	expect(snapshot.runtime?.status).toBe("idle");
	expect(snapshot.runtime?.goal?.objective).toBe("ship GUI");
	expect(snapshot.runtime?.usage).toMatchObject({ inputTokens: 900, pricing: "fixed", costUsd: 0.012 });
	expect(snapshot.runtime?.compaction).toMatchObject({ running: false, result: { ok: true } });
	expect(snapshot.runtime?.retry).toMatchObject({ attempt: 1, maxAttempts: 3 });
	expect(snapshot.runtime?.dismissedRecovery).toEqual(["1:error"]);
	expect(snapshot.pending).toEqual([]);
});

test("workspace reads return server projections, never browser-supplied paths", async () => {
	const { controller } = fixture();
	const listed = await controller.execute(command({ type: "sessions.list", target: workspaceScope }));
	expect(listed.ok).toBe(true);
	expect((listed.data as { sessions: SessionSummary[] }).sessions).toHaveLength(1);
	const read = await controller.execute(
		command({
			type: "sessions.read",
			target: workspaceScope,
			session: { presetId: "default", sessionId: "session-1" },
			cursor: "cursor-1",
		}),
	);
	expect(read.ok).toBe(true);
	expect((read.data as { page: { entries: { text: string }[] } }).page.entries[0]?.text).toBe("cursor:cursor-1");
	const entry = await controller.execute(
		command({
			type: "sessions.entry",
			target: workspaceScope,
			session: { presetId: "default", sessionId: "session-1" },
			entryId: "12:text:0",
			offset: 8_000,
		}),
	);
	expect(entry.ok).toBe(true);
	expect((entry.data as { entry: { text: string; offset: number } }).entry).toMatchObject({
		text: "entry",
		offset: 8_000,
	});
});

test("a command for another project is refused with stale_scope", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({ type: "sessions.list", target: { kind: "workspace", projectId: "other-project" } }),
		),
	).toBe("stale_scope");
});

test("a runtime command with a stale generation is refused", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({ type: "chat.submit", target: { ...scope, generation: 2 }, text: "hello" }),
		),
	).toBe("stale_scope");
});

test("a runtime command before activation is refused", async () => {
	const { controller } = fixture({ withRuntime: false });
	// Any runtime command must fail before it reaches a port.
	const result = await controller.execute(command({ type: "chat.stop", target: scope }));
	expect(result).toMatchObject({ ok: false, code: "stale_scope" });
});

test("a command from a released control lease is refused", async () => {
	const { controller } = fixture({ allows: false });
	expect(await refusedCode(controller, command({ type: "sessions.new", target: workspaceScope }))).toBe("lease_lost");
});

test("workspace reads stay available without the control lease but still enforce the project scope", async () => {
	const { controller } = fixture({ allows: false });
	const listed = await controller.execute(command({ type: "sessions.list", target: workspaceScope }));
	expect(listed.ok).toBe(true);
	const read = await controller.execute(
		command({
			type: "sessions.read",
			target: workspaceScope,
			session: { presetId: "default", sessionId: "session-1" },
		}),
	);
	expect(read.ok).toBe(true);
	// A read for a different project is not a lease bypass: the controller
	// still refuses it with stale_scope.
	expect(
		await refusedCode(
			controller,
			command({ type: "sessions.list", target: { kind: "workspace", projectId: "other-project" } }),
		),
	).toBe("stale_scope");
	// Mutation and runtime commands keep the lease requirement.
	expect(
		await refusedCode(
			controller,
			command({ type: "ui.save", target: workspaceScope, expectedRevision: 0, update: { drafts: [] } }),
		),
	).toBe("lease_lost");
	expect(await refusedCode(controller, command({ type: "chat.submit", target: scope, text: "hello" }))).toBe(
		"lease_lost",
	);
});

test("chat.submit reports explicit admission and keeps the refusal reason", async () => {
	const { controller, calls } = fixture();
	const admitted = await controller.execute(command({ type: "chat.submit", target: scope, text: "继续" }));
	expect(admitted).toEqual({ commandId: "command-1", ok: true, data: { admitted: true } });
	expect(calls.submitted).toEqual(["继续"]);
	const refused = await controller.execute(command({ type: "chat.submit", target: scope, text: "refused" }));
	expect(refused.ok).toBe(false);
	expect(refused.code).toBe("refused");
	expect(refused.message).toBe("会话忙");
});

test("to-draft retains a paused message on a stale revision and saves it exactly once before removal", async () => {
	const { controller, calls } = fixture();
	const transfer = (expectedRevision: number) =>
		controller.execute(command({ type: "chat.paused.draft", target: scope, pauseId: "pause-2", expectedRevision }));
	expect(await transfer(1)).toMatchObject({ ok: false, code: "conflict" });
	expect(calls.discardedPaused).toEqual([]);
	const pending = transfer(0);
	const raced = await controller.execute(command({ type: "chat.paused.resume", target: scope, pauseId: "pause-2" }));
	expect(raced.ok).toBe(false);
	expect(await pending).toMatchObject({ ok: true, data: { status: "drafted" } });
	expect(await transfer(0)).toMatchObject({ ok: true, data: { status: "missing" } });
	expect(calls.uiSaves).toEqual([
		{
			expectedRevision: 0,
			update: {
				drafts: [
					{ key: { presetId: scope.presetId, sessionId: scope.sessionId, channelId: "main" }, text: "引导 S" },
				],
			},
		},
	]);
	expect(calls.discardedPaused).toEqual(["pause-2"]);
	expect(calls.resumedPaused).toEqual([]);
});

test("to-draft rolls back the saved UI draft when discarding the paused copy fails", async () => {
	const { controller, calls } = fixture({ discardFailure: "disk full" });
	const result = await controller.execute(
		command({ type: "chat.paused.draft", target: scope, pauseId: "pause-2", expectedRevision: 0 }),
	);
	expect(result.ok).toBe(false);
	expect(result.message).toContain("disk full");
	expect(calls.uiSaves).toEqual([
		{
			expectedRevision: 0,
			update: {
				drafts: [
					{ key: { presetId: scope.presetId, sessionId: scope.sessionId, channelId: "main" }, text: "引导 S" },
				],
			},
		},
		{
			expectedRevision: 1,
			update: {
				drafts: [
					{ key: { presetId: scope.presetId, sessionId: scope.sessionId, channelId: "main" }, text: null },
				],
			},
		},
	]);
	// The failed discard left the paused copy intact so a retry has real work
	// and cannot append duplicated text after the rollback.
	expect((await controller.snapshot()).runtime?.pausedMessages?.map(item => item.id)).toContain("pause-2");
});

test("paused messages are projected, resumed and discarded idempotently", async () => {
	const { controller, calls } = fixture();
	expect((await controller.snapshot()).runtime?.pausedMessages).toMatchObject([
		{ id: "pause-1", text: "排队 B", queue: "followUp" },
		{ id: "pause-2", text: "引导 S", queue: "steer" },
	]);

	const resumed = await controller.execute(
		command({ type: "chat.paused.resume", target: scope, pauseId: "pause-1" }),
	);
	expect(resumed).toEqual({ commandId: "command-1", ok: true, data: { status: "resumed" } });
	const repeated = await controller.execute(
		command({ type: "chat.paused.resume", target: scope, pauseId: "pause-1" }),
	);
	// A repeated/stale resume reports "missing" instead of sending a second turn.
	expect(repeated).toMatchObject({ ok: true, data: { status: "missing" } });
	expect(calls.resumedPaused).toEqual(["pause-1", "pause-1"]);

	const refused = await controller.execute(
		command({ type: "chat.paused.resume", target: scope, pauseId: "refused" }),
	);
	expect(refused).toMatchObject({ ok: false, code: "refused" });

	const discarded = await controller.execute(
		command({ type: "chat.paused.discard", target: scope, pauseId: "pause-2" }),
	);
	expect(discarded).toMatchObject({ ok: true, data: { status: "discarded" } });
	const discardedAgain = await controller.execute(
		command({ type: "chat.paused.discard", target: scope, pauseId: "pause-2" }),
	);
	expect(discardedAgain).toMatchObject({ ok: true, data: { status: "missing" } });
	expect(calls.discardedPaused).toEqual(["pause-2", "pause-2"]);
	expect((await controller.snapshot()).runtime?.pausedMessages).toBeUndefined();
});

test("stop, jobs and resource commands reach the product ports", async () => {
	const { controller, calls } = fixture();
	expect((await controller.execute(command({ type: "chat.stop", target: scope }))).ok).toBe(true);
	expect(calls.stopped).toBe(1);

	const output = await controller.execute(command({ type: "jobs.output", target: workspaceScope, jobId: "job-1" }));
	expect(output).toMatchObject({ ok: true, data: { text: "tail", truncated: false } });

	expect(
		(
			await controller.execute(
				command({ type: "resources.revoke", target: workspaceScope, kind: "tool", key: "bash" }),
			)
		).ok,
	).toBe(true);
	expect(calls.refused).toEqual(["revoke:tool:bash"]);
});

test("mode and permission commands are validated and applied", async () => {
	const { controller, calls } = fixture();
	expect((await controller.execute(command({ type: "mode.setPlan", target: scope, plan: true }))).ok).toBe(true);
	expect(calls.plan).toEqual([true]);
	expect((await controller.execute(command({ type: "permissions.set", target: scope, mode: "auto" }))).ok).toBe(true);
	expect(
		(await controller.execute(command({ type: "permissions.set", target: scope, mode: "full", confirmed: true })))
			.ok,
	).toBe(true);
	expect(calls.permissions).toEqual(["auto", "full"]);
	expect(calls.permissionConfirmations).toEqual([false, true]);
});

test("project and UI commands map to the workspace ports", async () => {
	const { controller, calls } = fixture();
	const read = await controller.execute(command({ type: "project.read", target: workspaceScope }));
	expect(read).toMatchObject({ ok: true, data: { project: { revision: 0 } } });
	const applied = await controller.execute(
		command({
			type: "project.apply",
			target: workspaceScope,
			expectedRevision: 0,
			command: { type: "create", title: "任务" },
		}),
	);
	expect(applied.ok).toBe(true);
	expect(calls.projectApplies).toHaveLength(1);
	const saved = await controller.execute(
		command({
			type: "ui.save",
			target: workspaceScope,
			expectedRevision: 0,
			update: { drafts: [{ key: { presetId: "default", sessionId: "s1", channelId: "main" }, text: "草稿" }] },
		}),
	);
	expect(saved.ok).toBe(true);
	expect(calls.uiSaves).toHaveLength(1);
});

test("project storage conflicts surface as their external error code", async () => {
	const { controller } = fixture({ conflict: true });
	const result = await controller.execute(
		command({
			type: "project.apply",
			target: workspaceScope,
			expectedRevision: 0,
			command: { type: "create", title: "任务" },
		}),
	);
	expect(result).toMatchObject({ ok: false, code: "conflict", message: "项目已被其他窗口修改" });
});

test("sidechat and trace commands route to their ports", async () => {
	const { controller } = fixture();
	const sidechat = await controller.execute(
		command({ type: "sidechat.submit", target: scope, channelId: "main", prompt: "解释一下" }),
	);
	expect(sidechat).toMatchObject({ ok: true, data: { sidechat: { replyText: "侧聊：解释一下" } } });
	expect((await controller.execute(command({ type: "sidechat.stop", target: scope, channelId: "main" }))).ok).toBe(
		true,
	);
	const listed = await controller.execute(command({ type: "traces.list", target: workspaceScope }));
	expect(listed).toMatchObject({ ok: true, data: { traces: [] } });
	const unreadable = await controller.execute(
		command({ type: "traces.read", target: workspaceScope, traceId: "trace-missing" }),
	);
	expect(unreadable).toMatchObject({ ok: false, code: "invalid", message: "未找到轨迹" });
});

test("preset switches ask for an explicit terminal handoff", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(controller, command({ type: "presets.select", target: workspaceScope, presetId: "coding" })),
	).toBe("restart_required");
});

test("unimplemented methods fail explicitly instead of pretending to work", async () => {
	const { controller } = fixture();
	expect(
		await refusedCode(
			controller,
			command({
				type: "interaction.answer",
				target: scope,
				requestId: "r1",
				answer: { kind: "approval", decision: "deny" },
			}),
		),
	).toBe("unsupported");
});

test("retry, compact, recovery dismissal and goal resume route to the runtime ports", async () => {
	const { controller, calls } = fixture();
	expect(await controller.execute(command({ type: "chat.retry", target: scope }))).toEqual({
		commandId: "command-1",
		ok: true,
		data: { started: true },
	});
	expect(await controller.execute(command({ type: "chat.compact", target: scope }))).toMatchObject({
		ok: true,
		data: { started: true },
	});
	expect(
		await controller.execute(command({ type: "chat.recovery.dismiss", target: scope, recoveryId: "2:error" })),
	).toEqual({ commandId: "command-1", ok: true, data: { dismissed: true } });
	expect((await controller.execute(command({ type: "goal.pause", target: scope }))).ok).toBe(true);
	expect((await controller.execute(command({ type: "goal.resume", target: scope }))).ok).toBe(true);
	expect((await controller.execute(command({ type: "goal.drop", target: scope }))).ok).toBe(true);
	expect(calls.retries).toBe(1);
	const plan = await controller.execute(
		command({ type: "chat.retry.plan", target: scope, recoveryId: "2:error" }),
	);
	expect(plan).toMatchObject({
		ok: true,
		data: { plan: { retryable: true, mode: "replay", calls: [{ callId: "call-1", name: "read" }] } },
	});
	expect(calls.retryPlans).toEqual(["2:error"]);
	expect(calls.compactions).toBe(1);
	expect(calls.dismissedRecovery).toEqual(["2:error"]);
	expect(calls.goalActions).toEqual(["pause", "resume", "drop"]);
});

test("read-only windows list and preview changes, but restore requires the control lease", async () => {
	const { controller, calls } = fixture({ allows: false });
	const listed = await controller.execute(command({ type: "changes.list", target: workspaceScope }));
	expect(listed).toMatchObject({ ok: true, data: { changes: { revision: "rev-1" } } });
	const preview = await controller.execute(
		command({ type: "changes.preview", target: workspaceScope, turn: "turn-1", path: "/workspace/a.txt" }),
	);
	expect(preview.ok).toBe(true);
	expect(calls.changePreviews).toEqual([{ turn: "turn-1", path: "/workspace/a.txt" }]);
	expect(
		await refusedCode(
			controller,
			command({
				type: "changes.restore",
				target: workspaceScope,
				turn: "turn-1",
				revision: "rev-1",
				confirmed: true,
			}),
		),
	).toBe("lease_lost");
	expect(calls.changeRestores).toHaveLength(0);
});

test("a controller restore forwards the preview revision and keeps per-file conflict data", async () => {
	const { controller, calls } = fixture({ conflict: true });
	const result = await controller.execute(
		command({
			type: "changes.restore",
			target: workspaceScope,
			turn: "turn-1",
			path: "/workspace/a.txt",
			revision: "rev-1",
			confirmed: true,
		}),
	);
	expect(calls.changeRestores).toEqual([
		{ turn: "turn-1", path: "/workspace/a.txt", revision: "rev-1", confirmed: true },
	]);
	expect(result).toMatchObject({
		ok: false,
		code: "conflict",
		data: { complete: false, conflict: 1, files: [{ status: "conflict" }] },
	});
});

test("research list and detail are workspace reads with the real excerpt range", async () => {
	const { controller, calls } = fixture();
	const listed = await controller.execute(command({ type: "research.list", target: workspaceScope }));
	expect(listed.ok).toBe(true);
	const paged = await controller.execute(
		command({ type: "research.list", target: workspaceScope, offset: 50, limit: 50 }),
	);
	expect(paged.ok).toBe(true);
	expect((paged.data?.research as { offset: number }).offset).toBe(50);
	expect(calls.researchPages).toEqual([{}, { offset: 50, limit: 50 }]);
	const list = listed.data?.research as {
		sources: { id: string; range: { end: number; totalChars: number; truncated: boolean } }[];
		total: number;
		limit: number;
	};
	expect(list.total).toBe(1);
	expect(list.limit).toBe(50);
	expect(list.sources[0]).toMatchObject({ id: "S1", range: { end: 800, totalChars: 1004, truncated: true } });

	const detail = await controller.execute(
		command({ type: "research.read", target: workspaceScope, sourceId: "S1", offset: 801 }),
	);
	expect(detail.ok).toBe(true);
	expect(detail.data?.source).toMatchObject({
		id: "S1",
		text: "证据正文",
		range: { offset: 801, end: 1004 },
	});
});

test("image attachments are refused explicitly for a text-only model and passed only when supported", async () => {
	const image = { mimeType: "image/png", data: "AAAA", name: "shot.png" };
	const refused = fixture({ supportsImages: false });
	const rejected = await refused.controller.execute(
		command({ type: "chat.submit", target: scope, text: "看图", images: [image] }),
	);
	expect(rejected.ok).toBe(false);
	expect(rejected.code).toBe("unsupported");
	expect(rejected.message).toContain("不支持图片输入");
	expect(refused.calls.submitted).toEqual([]);

	const accepted = fixture({ supportsImages: true });
	const sent = await accepted.controller.execute(
		command({ type: "chat.submit", target: scope, text: "看图", images: [image] }),
	);
	expect(sent.ok).toBe(true);
	expect(accepted.calls.submitted).toEqual(["看图 [images:1]"]);
});

test("attachment reads are workspace-scoped and return the image only for this project", async () => {
	const { controller } = fixture();
	const result = await controller.execute(
		command({
			type: "attachments.read",
			target: workspaceScope,
			session: { presetId: "default", sessionId: "session-1" },
			sourceId: "message-1",
			imageIndex: 0,
		}),
	);
	expect(result.ok).toBe(true);
	expect(result.data?.attachment).toMatchObject({
		image: { mimeType: "image/png", bytes: 3 },
	});
	expect(
		await refusedCode(
			controller,
			command({
				type: "attachments.read",
				target: { kind: "workspace", projectId: "other-project" },
				session: { presetId: "default", sessionId: "session-1" },
				sourceId: "message-1",
				imageIndex: 0,
			}),
		),
	).toBe("stale_scope");
});
