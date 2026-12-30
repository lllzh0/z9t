import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { TaskStartWire } from "@z9t/workflow-ui-protocol";
import { ProductActions } from "../control/actions";
import type { RunState } from "../runtime/state";
import { dispatchTask, type TaskAdmission } from "../project/dispatch";
import { observeTaskTurn } from "../project/turn-observer";
import { projectTasksEnabled } from "./project";
import { isReviewSession } from "../project/review-lease";
import { prepareProjectBrief } from "../project/brief";

interface PreparedInput {
	intent: TaskStartWire;
	sessionId: string;
	presetId: string;
	workspace: string;
	heading: string;
}

const prepared = new WeakMap<RunState, PreparedInput>();
const pendingSubmissions = new WeakSet<PreparedInput>();

/** Only user cancellation or successful admission releases an editor lease. */
export function cancelPreparedTask(state: RunState): boolean {
	const pending = prepared.get(state);
	if (!pending || pendingSubmissions.has(pending)) return false;
	return prepared.delete(state);
}

export function bindTaskEditor(state: RunState, intent: TaskStartWire, text: string): void {
	prepared.set(state, {
		intent,
		sessionId: state.sessionId,
		presetId: state.preset?.id ?? "legacy",
		workspace: state.cwd,
		heading: text.split("\n", 1)[0]!.trim(),
	});
}

/** A visible linked task never captures an unrelated prompt. Only a user-entered bound brief is eligible. */
export async function dispatchPreparedTask(
	state: RunState,
	text: string,
	session: AgentSession,
	start: () => Promise<TaskAdmission> = () => new ProductActions(state, session).submit({ source: "user", text }),
): Promise<TaskAdmission | undefined> {
	const pending = prepared.get(state);
	if (!pending) return;
	if (
		pending.sessionId !== state.sessionId ||
		pending.presetId !== (state.preset?.id ?? "legacy") ||
		pending.workspace !== state.cwd
	) {
		return { admitted: false, error: "任务目标已切换。请回原会话核对，或用 /project unbind 解除草稿关联。" };
	}
	if (!text.trim()) return { admitted: false, error: "任务说明为空。" };
	if (pending.heading !== text.trimStart().split("\n", 1)[0]?.trimEnd()) {
		return { admitted: false, error: "任务标题已修改。请重新准备交接；要转为普通草稿，可先用 /project unbind。" };
	}
	if (session.isStreaming || state.jobs.hasActiveJobs || !(await projectTasksEnabled(state)))
		return { admitted: false, error: "等待会话空闲并确认任务集成已开启。" };
	if (prepared.get(state) !== pending || pendingSubmissions.has(pending))
		return { admitted: false, error: "原请求正在处理，请核对会话。" };
	pendingSubmissions.add(pending);
	try {
		if (pending.intent.briefStamp) {
			const current = await prepareProjectBrief(state, pending.intent.projectId, pending.intent.taskId, {
				presetId: pending.presetId,
				sessionId: pending.sessionId,
			});
			if (current.stamp !== pending.intent.briefStamp)
				return { admitted: false, error: "目标或依据已更改，请重新检查说明。" };
		}
		const receipt = await dispatchTask(
			{
				home: state.home,
				workspace: pending.workspace,
				session: { presetId: pending.presetId, sessionId: pending.sessionId },
				intent: pending.intent,
				readOnly: isReviewSession(session),
				modelId: state.models?.current()?.key ?? (state.models?.mode === "demo" ? "demo" : undefined),
				text,
			},
			async () => {
				if (
					session.isStreaming ||
					pending.sessionId !== state.sessionId ||
					pending.workspace !== state.cwd ||
					pending.presetId !== (state.preset?.id ?? "legacy")
				)
					return { admitted: false, error: "会话已切换或正忙，未发送。" };
				return observeTaskTurn(session, start);
			},
		);
		if (receipt.admitted && prepared.get(state) === pending) prepared.delete(state);
		return receipt;
	} finally {
		pendingSubmissions.delete(pending);
	}
}
