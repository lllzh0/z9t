import { expect, spyOn, test } from "bun:test";
import { projectStoreIO } from "../src/project/files";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectExecution, type TaskSubmission } from "../src/project/execution";
import { ProjectStore } from "../src/project/store";
import { dispatchTask } from "../src/project/dispatch";
import { ProductActions } from "../src/control/actions";
import { observeTaskTurn } from "../src/project/turn-observer";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent";
import { handleProductCommand } from "../src/tui/commands";
import { bindTaskEditor, dispatchPreparedTask } from "../src/tui/task-input";
import type { RunState } from "../src/runtime/state";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

async function fixture(root: string) {
	const workspace = path.join(root, "workspace");
	const home = path.join(root, "home");
	await fs.mkdir(workspace);
	const store = await ProjectStore.open(home, workspace);
	const board = await store.apply({ type: "create", title: "核对断线回执" }, 0);
	const taskId = board.tasks[0].id;
	const session = { presetId: "local", sessionId: "fixture" };
	const linked = await store.apply({ type: "startSession", taskId, session }, board.revision);
	const runtime = await ProjectExecution.open(home, workspace);
	const next = await runtime.enable(linked.revision, { confirmed: true, compatibleWriters: true });
	const input: TaskSubmission = {
		projectId: next.projectId,
		taskId,
		session,
		expectedRevision: next.revision,
		requestId: "original-request",
		text: "执行隔离检查",
		confirmed: true,
		delivery: "direct",
		role: "implementation",
		criteriaVersion: null,
	};
	return { input, home, workspace, runtime, next };
}

test("a storage failure after admission parks the original request and only a matching late receipt can advance it", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-persist-loss-"));
	try {
		const { input, home, workspace, runtime, next } = await fixture(root);
		let submitted = 0;
		const submit = async () => {
			submitted++;
			return { admitted: true };
		};
		const write = projectStoreIO.writeAtomicJson.bind(projectStoreIO);
		let rejectWrite = true;
		const failOnce = spyOn(projectStoreIO, "writeAtomicJson").mockImplementation(async (file, document) => {
			if (rejectWrite && submitted === 1) {
				rejectWrite = false;
				throw new Error("任务文件替换中断");
			}
			await write(file, document);
		});
		try {
			expect(await runtime.submitOnce(input, submit)).toMatchObject({ kind: "unverified", session: input.session });
		} finally {
			failOnce.mockRestore();
		}
		const opened = await ProjectExecution.open(home, workspace);
		const [pending] = await opened.recover(async () => {
			throw new Error("暂时无法读取执行端");
		});
		expect(pending).toMatchObject({ kind: "unverified", run: { sequence: 1, requestId: input.requestId } });
		const uncertain = await opened.read();
		if (uncertain.schemaVersion !== 2) throw new Error("准备记录丢失");
		const evidence = {
			projectId: input.projectId,
			taskId: input.taskId,
			requestId: input.requestId,
			session: input.session,
			event: { type: "accepted" as const, eventId: "executor", sequence: 2, at: Date.now() },
		};
		for (const invalid of [
			{ ...evidence, projectId: "different-project" },
			{ ...evidence, requestId: "unrelated-request" },
			{ ...evidence, session: { ...input.session, presetId: "other" } },
			{ ...evidence, taskId: "another-task" },
			{ ...evidence, session: { ...input.session, sessionId: "other-session" } },
			{ ...evidence, event: { ...evidence.event, eventId: "" } },
			{ ...evidence, event: { ...evidence.event, sequence: 1.5 } },
			{ ...evidence, event: { ...evidence.event, sequence: 1 } },
			{ ...evidence, event: { ...evidence.event, at: 1 } },
		]) {
			expect(await opened.recover(async () => invalid)).toMatchObject([{ kind: "unverified" }]);
			expect(await opened.read()).toEqual(uncertain);
		}
		const fork = { ...input, requestId: "accidental-new-id", expectedRevision: uncertain.revision };
		await expect(
			dispatchTask({ home, workspace, text: input.text, session: input.session, intent: fork }, submit),
		).rejects.toThrow("待核对");
		expect(submitted).toBe(1);
		expect(uncertain.revision).toBe(next.revision + 2);
		expect(await opened.recover(async () => evidence)).toMatchObject([
			{ kind: "verified", run: { state: "running" } },
		]);
		const saved = await opened.read();
		expect(saved.revision).toBe(uncertain.revision + 1);
		expect(await opened.submitOnce(input, submit)).toMatchObject({ kind: "duplicate" });
		expect(submitted).toBe(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a terminal receipt repairs a failed project replacement on restart and repeated reads never call admission", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "task-turn-reconcile-"));
	try {
		const { home, workspace, input, runtime } = await fixture(root);
		let admissions = 0;
		const run = await runtime.submitOnce(input, async () => {
			admissions++;
			return { admitted: true };
		});
		if (run.kind !== "verified") throw new Error("未接收隔离请求");
		const active = await runtime.read();
		const store = await ProjectStore.open(home, workspace);
		const save = projectStoreIO.writeAtomicJson.bind(projectStoreIO);
		const fault = spyOn(projectStoreIO, "writeAtomicJson").mockImplementation(async (file, value) => {
			if (file === store.file) throw new Error("存储端未完成替换");
			await save(file, value);
		});
		try {
			await expect(runtime.finishObservedTurn(run.run, "finished")).rejects.toThrow("替换");
		} finally {
			fault.mockRestore();
		}
		const reopened = await ProjectExecution.open(home, workspace);
		await reopened.recoverSavedReceipts();
		await reopened.recoverSavedReceipts();
		const data = await reopened.read();
		if (data.schemaVersion !== 2) throw new Error("缺少执行数据");
		expect(data.runs[0]).toMatchObject({ runId: run.run.runId, state: "finished" });
		expect(data.revision).toBe(active.revision + 1);
		expect(admissions).toEqual(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("archive and a failed stop leave a live request intact, a confirmed abort survives reopen and late receipts cannot restart the archived run", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-archive-stop-"));
	try {
		const { home, workspace, input, runtime, next } = await fixture(root);
		const store = await ProjectStore.open(home, workspace);
		let deliver: ((event: AgentSessionEvent) => void) | undefined;
		let stopAllowed = false;
		let aborts = 0;
		let calls = 0;
		const fake = {
			isStreaming: false,
			getGoalModeState: () => undefined,
			subscribe: (handler: (event: AgentSessionEvent) => void) => {
				deliver = handler;
				return () => {
					deliver = undefined;
				};
			},
			abort: async () => {
				aborts++;
				if (!stopAllowed) throw new Error("fixture: abort refused");
				deliver?.({
					type: "agent_end",
					isTerminal: true,
					messages: [{ role: "assistant", stopReason: "aborted" }],
				} as unknown as AgentSessionEvent);
			},
		} as unknown as AgentSession;
		const controls = new ProductActions({ jobs: { list: () => [] } } as unknown as RunState, fake);
		const intent = {
			projectId: input.projectId,
			taskId: input.taskId,
			expectedRevision: next.revision,
			requestId: input.requestId,
		};
		await dispatchTask({ home, workspace, intent, text: input.text, session: input.session }, () =>
			observeTaskTurn(fake, async () => {
				calls++;
				deliver?.({ type: "agent_start" } as AgentSessionEvent);
				return { admitted: true };
			}),
		);
		const active = await runtime.read();
		if (active.schemaVersion !== 2) throw new Error("缺少活跃执行");
		const archived = await store.editBoard({ type: "archive", taskId: input.taskId }, active.revision);
		expect(aborts).toBe(0);
		expect((await controls.stop()).mainStopped).toBe(false);
		expect((await runtime.read()).revision).toBe(archived.revision);
		stopAllowed = true;
		expect((await controls.stop()).mainStopped).toBe(true);
		const limit = Date.now() + 3500;
		let board = await runtime.read();
		while (board.revision === archived.revision && Date.now() < limit) {
			await Bun.sleep(25);
			board = await runtime.read();
		}
		if (board.schemaVersion !== 2) throw new Error("缺失原始执行记录");
		expect(board.runs[0].state).toBe("stopped");
		expect(board.tasks[0].archivedAt).toEqual(archived.tasks[0].archivedAt);
		expect(board.revision).toBe(archived.revision + 1);
		const restored = await store.editBoard({ type: "restore", taskId: input.taskId }, board.revision);
		const cancelled = await store.editBoard(
			{ type: "cancel", taskId: input.taskId, reason: "核对原工作" },
			restored.revision,
		);
		const open = await store.editBoard({ type: "reopen", taskId: input.taskId }, cancelled.revision);
		const replay = await runtime.finishObservedTurn(active.runs[0], "finished");
		expect(replay.revision).toBe(open.revision);
		expect(replay.runs[0].state).toBe("stopped");
		expect(replay.tasks[0].stage).toBe(open.tasks[0].stage);
		expect([calls, aborts]).toEqual([1, 2]);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 25000);

test("TUI /project check after restart binds a single unresolved receipt to the original session, keeps the task revision on cancellation and never prompts the model", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "task-terminal-check-"));
	try {
		const { input, home, workspace, runtime } = await fixture(root);
		let calls = 0;
		await runtime.submitOnce(input, async () => {
			calls++;
			throw new Error("lost acknowledgement");
		});
		const restarted = await ProjectExecution.open(home, workspace);
		await restarted.recoverSavedReceipts();
		const initial = await restarted.read();
		const state = {
			home,
			cwd: workspace,
			preset: { id: input.session.presetId },
			sessionId: input.session.sessionId,
			jobs: { hasActiveJobs: false },
		} as unknown as RunState;
		let approve = false;
		const errors: string[] = [];
		const ctx = {
			hasUI: true,
			isIdle: () => true,
			hasPendingMessages: () => false,
			mode: "tui",
			ui: {
				select: async () => "已接收",
				input: async () => "查看了原会话第一条输入",
				confirm: async () => approve,
				notify: (text: string, level: string) => {
					if (level === "error") errors.push(text);
				},
			},
		} as unknown as Parameters<typeof handleProductCommand>[2];
		const session = {
			prompt: () => {
				calls++;
			},
		} as unknown as AgentSession;
		const check = () =>
			handleProductCommand(
				"/project check T1 " + input.requestId,
				state,
				ctx,
				{} as Parameters<typeof handleProductCommand>[3],
				() => session,
			);
		await check();
		expect((await restarted.read()).revision).toBe(initial.revision);
		approve = true;
		await check();
		expect(errors).toEqual([]);
		const after = await restarted.read();
		if (after.schemaVersion !== 2) throw new Error("缺少执行记录");
		expect(after.runs[0].manualCheck).toMatchObject({ observed: "accepted", note: "查看了原会话第一条输入" });
		await restarted.recoverSavedReceipts();
		expect((await restarted.read()).revision).toBe(initial.revision + 1);
		expect(calls).toBe(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 25000);

test("restart after admission allows a documented interrupted turn without discarding the original observation or sending again", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-reconcile-completed-"));
	try {
		const { input, runtime, home, workspace } = await fixture(root);
		let calls = 0;
		await runtime.submitOnce(input, async () => {
			calls++;
			return { admitted: true };
		});
		const reopened = await ProjectExecution.open(home, workspace);
		await reopened.recoverSavedReceipts();
		const active = await reopened.read();
		if (active.schemaVersion !== 2) throw new Error("缺少原通道");
		await expect(
			reopened.verifyByUser(input.taskId, input.requestId, "interrupted", "", active.revision),
		).rejects.toThrow("依据");
		await expect(
			reopened.verifyByUser(input.taskId, input.requestId, "interrupted", "旧视图", active.revision - 1),
		).rejects.toThrow();
		expect((await reopened.read()).revision).toBe(active.revision);
		const checked = await reopened.verifyByUser(
			input.taskId,
			input.requestId,
			"interrupted",
			"原会话已终止，核对结束前的最后一条记录",
			active.revision,
		);
		expect(checked.runs[0]).toMatchObject({
			state: "interrupted",
			runId: active.runs[0].runId,
			manualEnd: { note: "原会话已终止，核对结束前的最后一条记录" },
		});
		await reopened.recoverSavedReceipts();
		const replay = await reopened.finishObservedTurn(active.runs[0], "finished");
		expect(replay.revision).toBe(active.revision + 1);
		expect(replay.runs[0].state).toBe("interrupted");
		expect(calls).toBe(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 21000);

test("live end observed after admission storage failure repairs the original preparation without a second admission", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-terminal-admission-gap-"));
	try {
		const { input, home, workspace, runtime } = await fixture(root);
		let calls = 0;
		const end = Promise.withResolvers<"finished">();
		const save = projectStoreIO.writeAtomicJson.bind(projectStoreIO);
		let reject = false;
		const error = spyOn(projectStoreIO, "writeAtomicJson").mockImplementation(async (file, value) => {
			if (reject) {
				reject = false;
				throw new Error("receipt storage interrupted");
			}
			await save(file, value);
		});
		try {
			const intent = {
				projectId: input.projectId,
				taskId: input.taskId,
				expectedRevision: input.expectedRevision,
				requestId: input.requestId,
			};
			const admitted = await dispatchTask(
				{ home, workspace, session: input.session, intent, text: input.text },
				async () => {
					calls++;
					reject = true;
					return { admitted: true, turnEnd: end.promise };
				},
			);
			expect(admitted.needsVerification).toBe(true);
		} finally {
			error.mockRestore();
		}
		end.resolve("finished");
		const until = Date.now() + 5700;
		let board = await runtime.read();
		while (board.schemaVersion === 2 && !board.runs[0].endedAt && Date.now() < until) {
			await Bun.sleep(45);
			board = await runtime.read();
		}
		if (board.schemaVersion !== 2) throw new Error("缺少回执");
		expect(board.runs).toHaveLength(1);
		expect(board.runs[0]).toMatchObject({ requestId: input.requestId, state: "finished", sequence: 3 });
		expect(board.revision).toBe(input.expectedRevision + 3);
		expect(calls).toBe(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 22000);

test("restart repairs both events when the admission write and terminal board replacement failed", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-both-receipts-"));
	try {
		const { input, home, workspace, runtime } = await fixture(root);
		const store = await ProjectStore.open(home, workspace);
		const save = projectStoreIO.writeAtomicJson.bind(projectStoreIO);
		let admitted = false;
		let lostAdmission = false;
		const fault = spyOn(projectStoreIO, "writeAtomicJson").mockImplementation(async (file, value) => {
			if (admitted && (!lostAdmission || file === store.file)) {
				lostAdmission = true;
				throw new Error("替换中断");
			}
			await save(file, value);
		});
		try {
			const result = await runtime.submitOnce(input, async () => {
				admitted = true;
				return { admitted: true };
			});
			if (result.kind !== "unverified") throw new Error("准备记录应待核对");
			await expect(runtime.finishObservedTurn(result.run, "stopped")).rejects.toThrow("替换中断");
		} finally {
			fault.mockRestore();
		}
		const reopened = await ProjectExecution.open(home, workspace);
		await reopened.recoverSavedReceipts();
		const recovered = await reopened.read();
		if (recovered.schemaVersion !== 2) throw new Error("缺少原执行记录");
		expect(recovered.runs).toMatchObject([{ requestId: input.requestId, state: "stopped", sequence: 3 }]);
		await reopened.recoverSavedReceipts();
		expect(await reopened.read()).toEqual(recovered);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a typed TUI brief and a second window cannot both dispatch the same confirmed request", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "cross-surface-run-"));
	try {
		const { input, runtime, home, workspace } = await fixture(root);
		const state = {
			home,
			cwd: workspace,
			preset: { id: input.session.presetId },
			sessionId: input.session.sessionId,
			jobs: { hasActiveJobs: false },
		} as unknown as RunState;
		const intent = {
			projectId: input.projectId,
			taskId: input.taskId,
			requestId: input.requestId,
			expectedRevision: input.expectedRevision,
		};
		const draft = "任务：T1 · 隔离执行\n请逐项检查";
		const provider: string[] = [];
		const session = {
			isStreaming: false,
			sessionManager: { getBranchView: () => [] },
			subscribe: () => () => {},
			prompt: async (text: string, options: { onPromptDispatched: () => void }) => {
				provider.push(text);
				options.onPromptDispatched();
				return true;
			},
		} as unknown as AgentSession;
		const accepted = async () => {
			provider.push("gui");
			return { admitted: true };
		};
		bindTaskEditor(state, intent, draft);
		state.sessionId = "switched";
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await dispatchPreparedTask(state, draft, session)).toMatchObject({ admitted: false });
		state.sessionId = input.session.sessionId;
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await dispatchPreparedTask(state, "更改标题\n请逐项检查", session)).toMatchObject({ admitted: false });
		const expired = { ...intent, briefStamp: "stale" };
		bindTaskEditor(state, expired, draft);
		for (let attempt = 0; attempt < 2; attempt++)
			expect(await dispatchPreparedTask(state, draft, session)).toMatchObject({ admitted: false });
		bindTaskEditor(state, intent, draft);
		expect(provider).toEqual([]);
		expect(await dispatchPreparedTask(state, draft, session)).toMatchObject({ admitted: true });
		bindTaskEditor(state, intent, draft);
		expect(await dispatchPreparedTask(state, draft, session)).toMatchObject({ admitted: false });
		const guiCopy = await dispatchTask({ intent, session: input.session, text: draft, home, workspace }, accepted);
		expect(guiCopy.admitted).toBe(false);
		expect(provider).toEqual([draft]);
		const current = await runtime.read();
		if (current.schemaVersion !== 2) throw new Error("未写入执行记录");
		expect(current.runs).toHaveLength(1);
		expect(current.tasks[0].stage).toBe("active");
		const board = await ProjectStore.open(home, workspace);
		const after = await board.editBoard(
			{ type: "update", taskId: input.taskId, title: "普通编辑仍保留原回执" },
			current.revision,
		);
		expect(after.schemaVersion === 2 && after.runs).toEqual(current.runs);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("human reconciliation preserves its source, applies once and cannot be used to retry the original request", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-human-check-"));
	try {
		const { input, home, workspace, runtime } = await fixture(root);
		let submitted = 0;
		const crash = async () => {
			submitted++;
			throw new Error("admission uncertain");
		};
		await runtime.submitOnce(input, crash);
		const peer = await ProjectExecution.open(home, workspace);
		await peer.recoverSavedReceipts();
		const pending = await peer.read();
		if (pending.schemaVersion !== 2) throw new Error("无请求");
		await expect(peer.verifyByUser(input.taskId, input.requestId, "accepted", " ", pending.revision)).rejects.toThrow(
			"依据",
		);
		const checked = await peer.verifyByUser(
			input.taskId,
			input.requestId,
			"accepted",
			"核对了原会话第一条输入",
			pending.revision,
		);
		expect(checked.runs[0].manualCheck).toMatchObject({ observed: "accepted", note: "核对了原会话第一条输入" });
		expect(checked.tasks[0].stage).toBe("active");
		await expect(
			runtime.verifyByUser(input.taskId, input.requestId, "rejected", "旧窗口仍在", pending.revision),
		).rejects.toThrow();
		await runtime.submitOnce(input, crash);
		expect(submitted).toBe(1);
		await runtime.recoverSavedReceipts();
		expect(await runtime.read()).toEqual(checked);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a durable executor receipt survives the project replacement failure and restarting only backfills it", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "receipt-after-replace-"));
	try {
		const { input, runtime, home, workspace } = await fixture(root);
		const store = await ProjectStore.open(home, workspace);
		const write = projectStoreIO.writeAtomicJson.bind(projectStoreIO);
		let calls = 0;
		const effect = async () => {
			calls++;
			return { admitted: true };
		};
		const broken = spyOn(projectStoreIO, "writeAtomicJson").mockImplementation(async (file, value) => {
			if (file === store.file && calls > 0) throw new Error("只阻断接收后的项目替换");
			await write(file, value);
		});
		try {
			expect(await runtime.submitOnce(input, effect)).toMatchObject({ kind: "unverified" });
		} finally {
			broken.mockRestore();
		}
		const reconnected = await ProjectExecution.open(home, workspace);
		const [result] = await reconnected.recoverSavedReceipts();
		expect(result).toMatchObject({ kind: "verified", run: { requestId: input.requestId, state: "running" } });
		const after = await reconnected.read();
		await reconnected.recoverSavedReceipts();
		await reconnected.submitOnce(input, effect);
		expect(await reconnected.read()).toEqual(after);
		expect(calls).toBe(1);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

for (const proof of ["receipt", "missing"]) {
	test(`accepted request survives a host process exit before project write: ${proof} never triggers resend`, async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-restart-"));
		try {
			const { input, home, workspace, next } = await fixture(root);
			const child = Bun.spawn(
				[
					process.execPath,
					"--no-env-file",
					path.join(import.meta.dir, "fixtures/execution-disconnect.ts"),
					root,
					input.taskId,
					input.projectId,
					String(next.revision),
					proof,
				],
				{ stdout: "ignore", stderr: "pipe", stdin: "ignore" },
			);
			const output = await new Response(child.stderr).text();
			expect({ code: await child.exited, output }).toEqual({ code: 73, output: "" });
			const restarted = await ProjectExecution.open(home, workspace);
			const before = await restarted.read();
			if (before.schemaVersion !== 2) throw new Error("恢复时丢失执行记录");
			expect(before.runs).toHaveLength(1);
			expect(before.runs[0].state).toBe("preparing");
			expect(before.tasks[0].stage).toBe("queued");
			const calls = (await Bun.file(path.join(root, "received.json")).json()) as string[];
			const lookup = async () =>
				proof === "receipt" ? Bun.file(path.join(root, "executor.json")).json() : undefined;
			const recovery = await restarted.recover(lookup);
			expect(recovery).toHaveLength(1);
			expect(recovery[0]).toMatchObject({ kind: proof === "receipt" ? "verified" : "unverified" });
			const after = await restarted.read();
			if (after.schemaVersion !== 2) throw new Error("恢复后版本错误");
			expect(after.runs[0]).toMatchObject({
				runId: before.runs[0].runId,
				state: proof === "receipt" ? "running" : "unverified",
			});
			expect(after.tasks[0].stage).toBe(proof === "receipt" ? "active" : "queued");
			await restarted.recover(lookup);
			await restarted.submitOnce(input, async request => {
				calls.push(request.requestId);
				return { admitted: true };
			});
			expect(calls).toEqual([input.requestId]);
			expect(await restarted.read()).toEqual(after);
			if (proof === "missing") {
				const delayed = await restarted.reconcile(input.taskId, input.requestId, {
					projectId: input.projectId,
					taskId: input.taskId,
					requestId: input.requestId,
					session: input.session,
					event: { type: "accepted", sequence: 2, eventId: "late", at: Date.now() },
				});
				expect(delayed).toMatchObject({ kind: "verified", run: { state: "running", runId: before.runs[0].runId } });
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);
}

test("a double click reserves a request once, refused and unrelated messages keep a task queued", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "run-two-clients-"));
	try {
		const { input, home, workspace, runtime, next } = await fixture(root);
		const other = await ProjectExecution.open(home, workspace);
		let calls = 0;
		const submit = async () => {
			calls++;
			return { admitted: false };
		};
		for (const patch of [
			{ confirmed: false },
			{ text: "  " },
			{ delivery: "steer" as const },
			{ delivery: "queue" as const },
		]) {
			expect(await runtime.submitOnce({ ...input, ...patch }, submit)).toMatchObject({ kind: "skipped" });
		}
		await expect(runtime.submitOnce({ ...input, expectedRevision: 0 }, submit)).rejects.toThrow("修改");
		expect(calls).toBe(0);
		expect(await runtime.read()).toEqual(next);
		await Promise.all([runtime.submitOnce(input, submit), other.submitOnce(input, submit)]);
		expect(calls).toBe(1);
		const board = await runtime.read();
		if (board.schemaVersion !== 2) throw new Error("缺少执行记录");
		expect(board.tasks[0].stage).toBe("queued");
		expect(board.runs).toHaveLength(1);
		expect(board.runs[0]).toMatchObject({ state: "failed", startedAt: null });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
