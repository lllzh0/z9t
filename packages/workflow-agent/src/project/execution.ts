import * as path from "node:path";
import {
	enableRunStorage,
	isRunReceipt,
	PROJECT_FILE,
	type ProjectRun,
	ProjectStorageError,
	type ProjectStoreLocation,
	readRunStorage,
	recordRunEvent,
	type RunEvent,
	type RunSnapshot,
	type SessionKey,
} from "@z9t/tasks-core";
import { projectStoreIO } from "./files";
import { resolveProjectLocation } from "./location";

export interface TaskSubmission {
	projectId: string;
	taskId: string;
	requestId: string;
	expectedRevision: number;
	session: SessionKey;
	role: ProjectRun["role"];
	modelId?: string;
	criteriaVersion: number | null;
	text: string;
	confirmed: boolean;
	delivery: "direct" | "queue" | "steer";
}

export interface ExecutionReceipt {
	projectId: string;
	taskId: string;
	requestId: string;
	session: SessionKey;
	event: Exclude<RunEvent, { type: "prepare" }>;
	admission?: Exclude<RunEvent, { type: "prepare" }>;
}

type RecoveryResult =
	| { kind: "unverified"; session: SessionKey; run: ProjectRun }
	| { kind: "verified"; run: ProjectRun };
type Admission = { admitted: boolean; error?: string };
type SubmissionResult = RecoveryResult | { kind: "skipped" } | { kind: "duplicate"; run: ProjectRun };

function recoveryStatus(run: ProjectRun): RecoveryResult {
	if (run.state === "preparing" || run.state === "unverified")
		return { kind: "unverified", session: run.session, run };
	return { kind: "verified", run };
}

function acceptsReceipt(projectId: string, run: ProjectRun, receipt?: ExecutionReceipt): receipt is ExecutionReceipt {
	if (
		!receipt ||
		receipt.projectId !== projectId ||
		receipt.taskId !== run.taskId ||
		receipt.requestId !== run.requestId
	)
		return false;
	if (receipt.session?.presetId !== run.session.presetId || receipt.session?.sessionId !== run.session.sessionId)
		return false;
	const event = receipt.event;
	if (!isRunReceipt(event) || event.type === "unverified" || event.at < (run.startedAt ?? run.preparedAt))
		return false;
	if (run.startedAt === null) return event.type === "accepted" || event.type === "rejected";
	return event.type !== "rejected";
}

export class ProjectExecution {
	readonly #place: ProjectStoreLocation;

	private constructor(place: ProjectStoreLocation) {
		this.#place = place;
	}

	static async open(home: string, workspace: string): Promise<ProjectExecution> {
		const location = await resolveProjectLocation(home, workspace);
		return new ProjectExecution({ ...location, file: path.join(location.dir, PROJECT_FILE) });
	}

	#receiptPath(runId: string): string {
		if (!/^[a-f0-9-]{36}$/iu.test(runId)) throw new ProjectStorageError("invalid", "执行记录缺少有效位置");
		return path.join(this.#place.dir, "execution-receipts", runId + ".json");
	}

	async recoverSavedReceipts() {
		return this.recover(async (_projectId, run) => {
			const receipt = await projectStoreIO.readProtectedJson(this.#receiptPath(run.runId));
			return receipt.missing ? undefined : (receipt.value as ExecutionReceipt);
		});
	}

	read() {
		return readRunStorage(this.#place, projectStoreIO);
	}

	async enable(
		expectedRevision: number,
		consent: { confirmed: boolean; compatibleWriters: boolean },
	): Promise<RunSnapshot> {
		if (!consent.confirmed || !consent.compatibleWriters)
			throw new ProjectStorageError("invalid", "请先确认升级影响并核对其他写入端版本");
		return enableRunStorage(this.#place, projectStoreIO, expectedRevision);
	}

	/**
	 * Only the writer that created the reservation may enter the executor. Never
	 * hold the project lock over execution, even while waiting for admission.
	 */
	async submitOnce(
		input: TaskSubmission,
		submit: (request: TaskSubmission) => Promise<Admission>,
	): Promise<SubmissionResult> {
		if (!input.confirmed || !input.text.trim() || input.delivery !== "direct") return { kind: "skipped" };
		const { taskId, requestId, projectId, session, role, criteriaVersion } = input;
		if (projectId !== this.#place.projectId) throw new ProjectStorageError("invalid", "任务请求的项目已切换");
		const preparedAt = Date.now();
		const reservation = await this.#update(board =>
			recordRunEvent(
				board,
				taskId,
				requestId,
				{
					type: "prepare",
					eventId: "prepare:" + requestId,
					sequence: 1,
					at: preparedAt,
					session,
					role,
					modelId: input.modelId,
					criteriaVersion,
				},
				input.expectedRevision,
			),
		);
		const run = reservation.board.runs.find(item => item.requestId === requestId);
		if (!run) throw new ProjectStorageError("corrupt", "准备记录缺少原请求");
		if (!reservation.written) return { kind: "duplicate", run };
		try {
			const admission = await submit(input);
			const event: ExecutionReceipt["event"] = {
				type: admission.admitted ? "accepted" : "rejected",
				eventId: "admission:" + requestId,
				sequence: 2,
				at: Math.max(preparedAt, Date.now()),
			};
			const receipt = { projectId, taskId, requestId, session, event };
			const location = this.#receiptPath(run.runId);
			await projectStoreIO.ensureDirectory(path.dirname(location));
			await projectStoreIO.writeAtomicJson(location, receipt);
			return await this.reconcile(taskId, requestId, receipt);
		} catch {
			// The worker might have accepted it. Preserve the durable intent even
			// if the disk is still unavailable. Recovery never calls submit.
			return { kind: "unverified", session, run };
		}
	}

	async recover(
		lookup: (projectId: string, run: ProjectRun) => Promise<ExecutionReceipt | undefined>,
	): Promise<RecoveryResult[]> {
		const board = await this.read();
		if (board.schemaVersion === 1) return [];
		const pending = board.runs.filter(run => run.endedAt === null);
		if (!pending.length) return [];
		// Query the executor outside the file lock. One failed lookup must not
		// hide other requests or turn reconnection into a second model call.
		const byRun = new Map<string, ExecutionReceipt["event"][]>();
		for (const run of pending) {
			const receipt = await lookup(board.projectId, run).catch(() => undefined);
			if (!receipt) continue;
			const { admission, event } = receipt;
			if (acceptsReceipt(board.projectId, run, { ...receipt, event })) {
				byRun.set(run.runId, [event]);
				continue;
			}
			// A live turn can finish before its admission was persisted. Only a
			// matching, contiguous pair can advance a preparation on restart.
			if (
				run.startedAt !== null ||
				admission?.type !== "accepted" ||
				!acceptsReceipt(board.projectId, run, { ...receipt, event: admission })
			)
				continue;
			if (
				isRunReceipt(event) &&
				["finished", "stopped", "failed", "interrupted"].includes(event.type) &&
				event.at >= admission.at &&
				admission.sequence === run.sequence + 1 &&
				event.sequence === admission.sequence + 1
			) {
				byRun.set(run.runId, [admission, event]);
			}
		}
		const { board: updated } = await this.#update(current => {
			const previous = new Map(pending.map(item => [item.runId, item]));
			let result = current;
			for (const run of current.runs) {
				const observed = previous.get(run.runId);
				if (run.endedAt !== null || !observed || observed.sequence !== run.sequence) continue;
				for (const event of byRun.get(run.runId) ?? []) {
					result = recordRunEvent(result, run.taskId, run.requestId, event, result.revision);
				}
			}
			// A host observation must leave the executor's sequence free for a late receipt.
			const runs = result.runs.map(run => {
				const observed = previous.get(run.runId);
				if (
					!observed ||
					run.endedAt !== null ||
					run.state === "unverified" ||
					run.manualCheck?.observed === "accepted" ||
					run.sequence !== observed.sequence
				)
					return run;
				if (byRun.has(run.runId) && run.state !== "preparing") return run;
				return { ...run, state: "unverified" as const };
			});
			if (runs.every((item, i) => item === result.runs[i])) return result;
			return { ...result, revision: result.revision + 1, updatedAt: Math.max(Date.now(), result.updatedAt), runs };
		});
		const checked = new Set(pending.map(item => item.runId));
		return updated.runs.filter(item => checked.has(item.runId)).map(recoveryStatus);
	}

	/** Look up the original request only. A broken connection never authorizes a new submission. */
	async reconcile(taskId: string, requestId: string, receipt?: ExecutionReceipt): Promise<RecoveryResult> {
		const { board } = await this.#update(current => {
			const run = current.runs.find(item => item.taskId === taskId && item.requestId === requestId);
			if (!run) throw new ProjectStorageError("invalid", "没有与当前任务和请求匹配的执行记录");
			if (run.endedAt !== null || !acceptsReceipt(current.projectId, run, receipt)) return current;
			return recordRunEvent(current, taskId, requestId, receipt.event, current.revision);
		});
		const run = board.runs.find(item => item.taskId === taskId && item.requestId === requestId);
		if (!run) throw new ProjectStorageError("corrupt", "执行记录已失效");
		if (run.endedAt === null && !acceptsReceipt(board.projectId, run, receipt))
			return { kind: "unverified", session: run.session, run };
		return recoveryStatus(run);
	}

	async verifyByUser(
		taskId: string,
		requestId: string,
		observed: "accepted" | "rejected" | "interrupted",
		note: string,
		expectedRevision: number,
	): Promise<RunSnapshot> {
		const evidence = note.trim();
		if (!evidence || evidence.length > 1000) throw new ProjectStorageError("invalid", "请填写原会话中的人工核对依据");
		const { board } = await this.#update(current => {
			const run = current.runs.find(item => item.taskId === taskId && item.requestId === requestId);
			if (observed === "interrupted") {
				if (!run || run.startedAt === null || run.endedAt !== null)
					throw new ProjectStorageError("conflict", "仅能为已接收、缺少结束回执的原请求记录中断");
				const at = Math.max(Date.now(), run.startedAt);
				const checked = recordRunEvent(
					current,
					taskId,
					requestId,
					{
						type: "interrupted",
						eventId: "manual-end:" + crypto.randomUUID(),
						sequence: run.sequence + 1,
						at,
					},
					expectedRevision,
				);
				return {
					...checked,
					runs: checked.runs.map(row =>
						row.runId === run.runId ? { ...row, manualEnd: { note: evidence, at } } : row,
					),
				};
			}
			if (!run || run.state !== "unverified" || run.startedAt !== null)
				throw new ProjectStorageError("conflict", "只有尚未确认是否接收的请求可以人工核对");
			const at = Math.max(Date.now(), run.preparedAt);
			const checked = recordRunEvent(
				current,
				taskId,
				requestId,
				{
					type: observed,
					eventId: "manual:" + crypto.randomUUID(),
					sequence: run.sequence + 1,
					at,
				},
				expectedRevision,
			);
			return {
				...checked,
				runs: checked.runs.map(item =>
					item.runId === run.runId ? { ...item, manualCheck: { observed, note: evidence, at } } : item,
				),
			};
		});
		return board;
	}

	async finishObservedTurn(
		run: ProjectRun,
		state: "finished" | "failed" | "stopped" | "interrupted",
	): Promise<RunSnapshot> {
		const { board } = await this.#update(async current => {
			const original = current.runs.find(item => item.runId === run.runId);
			if (
				!original ||
				original.requestId !== run.requestId ||
				original.taskId !== run.taskId ||
				original.session.presetId !== run.session.presetId ||
				original.session.sessionId !== run.session.sessionId
			)
				throw new ProjectStorageError("conflict", "回合与原执行身份不匹配");
			if (original.endedAt !== null) return current;
			let admission: ExecutionReceipt["event"] | undefined;
			let startedAt = original.startedAt;
			if (startedAt === null) {
				// Only a live observer of this request may provide the missing
				// admission. On restart the saved receipt or a human check is required.
				admission = {
					type: "accepted",
					eventId: "admission:" + run.requestId,
					sequence: original.sequence + 1,
					at: Math.max(Date.now(), original.preparedAt),
				};
				const accepted = recordRunEvent(current, run.taskId, run.requestId, admission, current.revision);
				const identity = accepted.runs.find(row => row.runId === run.runId);
				if (identity?.startedAt == null) throw new ProjectStorageError("conflict", "请查阅原会话接收结果。");
				current = accepted;
				startedAt = identity.startedAt;
			}
			const event: ExecutionReceipt["event"] = {
				type: state,
				eventId: "turn-ended:" + run.runId,
				sequence: (admission ?? original).sequence + 1,
				at: Math.max(Date.now(), startedAt),
			};
			const next = recordRunEvent(current, run.taskId, run.requestId, event, current.revision);
			if (next === current) return current;
			// A failed board replacement can recover this observation, even after restart.
			const receipt: ExecutionReceipt = {
				projectId: current.projectId,
				taskId: original.taskId,
				session: original.session,
				requestId: original.requestId,
				admission,
				event,
			};
			const file = this.#receiptPath(run.runId);
			await projectStoreIO.ensureDirectory(path.dirname(file));
			await projectStoreIO.writeAtomicJson(file, receipt);
			return next;
		});
		return board;
	}

	async recordRunEvent(
		taskId: string,
		requestId: string,
		event: RunEvent,
		expectedRevision: number,
	): Promise<RunSnapshot> {
		return (await this.#update(current => recordRunEvent(current, taskId, requestId, event, expectedRevision))).board;
	}

	async #update(
		change: (current: RunSnapshot) => RunSnapshot | Promise<RunSnapshot>,
	): Promise<{ board: RunSnapshot; written: boolean }> {
		const place = this.#place;
		return projectStoreIO.withFileLock(place.file, async () => {
			const current = await this.read();
			if (current.schemaVersion !== 2) throw new ProjectStorageError("invalid", "需确认升级后才能写入执行记录");
			const next = await change(current);
			if (next !== current)
				await projectStoreIO.writeAtomicJson(place.file, { ...next, workspace: place.storageWorkspace });
			return { board: next, written: next !== current };
		});
	}
}
