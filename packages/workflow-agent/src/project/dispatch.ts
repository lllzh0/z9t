import type { TaskStartWire } from "@z9t/workflow-ui-protocol";
import { ProjectStorageError, type SessionKey } from "@z9t/tasks-core";
import { ProjectExecution } from "./execution";
import { ProjectStore } from "./store";

export interface TaskMessage {
	modelId?: string;
	readOnly?: boolean;
	home: string;
	workspace: string;
	session: SessionKey;
	intent: TaskStartWire;
	text: string;
}

export interface TaskAdmission {
	turnEnd?: Promise<"finished" | "failed" | "stopped" | "interrupted">;
	admitted: boolean;
	error?: string;
	needsVerification?: boolean;
}

/** Both surfaces give this function their ordinary admission callback. Replay has no send branch. */
export async function dispatchTask(message: TaskMessage, admit: () => Promise<TaskAdmission>): Promise<TaskAdmission> {
	const { home, workspace, session, intent, text } = message;
	if (!text.trim() || /^\s*[/$]/u.test(text))
		return { admitted: false, error: "请手动确认任务说明，命令与空输入不能启动任务。" };
	const { projectId, taskId, requestId, expectedRevision } = intent;
	const store = await ProjectStore.open(home, workspace);
	if (store.projectId !== projectId) throw new ProjectStorageError("invalid", "任务目标工作区已切换");
	const board = await store.readBoard();
	const task = board.tasks.find(t => t.id === taskId);
	if (!task || !task.sessions.some(s => s.presetId === session.presetId && s.sessionId === session.sessionId))
		throw new ProjectStorageError("invalid", "准备任务的原会话已变化，请重新选择");
	const prior = board.schemaVersion === 2 ? board.runs.find(run => run.requestId === requestId) : undefined;
	if (
		prior &&
		(prior.taskId !== taskId ||
			prior.session.presetId !== session.presetId ||
			prior.session.sessionId !== session.sessionId)
	)
		throw new ProjectStorageError("conflict", "请求已经属于其他任务或会话");
	if (prior)
		return {
			admitted: false,
			error: "该请求已经登记，请先查看原会话或核对回执。",
			needsVerification: prior.state === "preparing" || prior.state === "unverified",
		};
	if (
		board.schemaVersion === 2 &&
		board.runs.some(run => run.taskId === taskId && (run.state === "preparing" || run.state === "unverified"))
	)
		throw new ProjectStorageError("conflict", "这项任务已有待核对请求。请查看原会话并核对接收结果。");
	const scope = task.reviews?.find(
		item => item.reviewer.presetId === session.presetId && item.reviewer.sessionId === session.sessionId,
	);
	const rework = task.rework && task.reviews?.find(item => item.reviewId === task.rework?.reviewId);
	const role = scope ? "review" : rework ? "rework" : "implementation";
	if (scope) {
		if (
			"verdict" in scope ||
			!message.readOnly ||
			scope.modelId !== message.modelId ||
			scope.criteriaVersion !== task.criteriaHistory?.at(-1)?.version
		)
			throw new ProjectStorageError("invalid", "请使用本轮独立只读会话与原模型，重新核对条件。");
		if (
			board.schemaVersion !== 2 ||
			board.runs.some(
				run =>
					run.taskId === taskId &&
					run.session.sessionId === session.sessionId &&
					run.session.presetId === session.presetId &&
					run.startedAt !== null,
			)
		)
			throw new ProjectStorageError("conflict", "本轮复审已经接收，核对原会话。");
	} else if (
		message.readOnly ||
		(rework &&
			(rework.targetSession.presetId !== session.presetId || rework.targetSession.sessionId !== session.sessionId))
	) {
		throw new ProjectStorageError("invalid", "请回到本轮原实现会话，核对返工范围。");
	}
	if (
		board.revision !== expectedRevision ||
		(!scope && task.stage !== "queued") ||
		(scope && task.stage === "done") ||
		task.cancelled ||
		task.archivedAt !== undefined ||
		task.waiting
	)
		throw new ProjectStorageError("conflict", "任务或版本已变化，请重新核对待发送说明");
	// The v1 compatibility path has no run table. Keep its original command
	// semantics until the owner explicitly enables compatible v2 writers.
	if (board.schemaVersion === 1) {
		const receipt = await admit();
		if (receipt.admitted) {
			try {
				await store.apply({ type: "stage", taskId, stage: "active" }, expectedRevision);
			} catch {
				return { admitted: true, needsVerification: true, error: "消息已接收，阶段更新失败。请核对原会话。" };
			}
		}
		return receipt;
	}
	const execution = await ProjectExecution.open(home, workspace);
	let completion: TaskAdmission["turnEnd"];
	const outcome = await execution.submitOnce(
		{
			projectId,
			taskId,
			requestId,
			expectedRevision,
			session,
			text,
			role,
			modelId: message.modelId,
			criteriaVersion: task.criteriaHistory?.at(-1)?.version ?? null,
			delivery: "direct",
			confirmed: true,
		},
		async () => {
			const result = await admit();
			if(result.admitted)completion = result.turnEnd;
			return result;
		},
	);
	if (completion && outcome.kind !== "duplicate" && outcome.kind !== "skipped" && outcome.run.endedAt===null && (outcome.kind==="unverified" || outcome.run.startedAt!==null)) {
		const identity = outcome.run;
		void completion
			.then(async state => {
				await execution.finishObservedTurn(identity, state);
			})
			.catch(() => undefined);
	}
	if (outcome.kind === "verified")
		return outcome.run.startedAt === null
			? { admitted: false, error: "执行端拒绝接收，任务仍待发送，说明已保留。" }
			: { admitted: true };
	if (outcome.kind === "unverified")
		return {
			admitted: false,
			needsVerification: true,
			error: "接收结果待核对，请在原会话查阅记录。保留输入，禁止自动重发。",
		};
	return { admitted: false, error: "请求未重新执行，请核对会话与任务记录。" };
}
