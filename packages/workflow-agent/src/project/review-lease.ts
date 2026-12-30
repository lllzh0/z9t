import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ProjectStore } from "./store";
import { workspaceVersion } from "./version";
import type { RunState } from "../runtime/state";

const marker = "z9t-review-read-only";
const guardedHosts = new WeakSet<RunState>();
const fenced = new WeakMap<AgentSession, string>();

export function registerReviewGuard(state: RunState): void {
	guardedHosts.add(state);
}

export function supportsReviewIsolation(state: RunState): boolean {
	return guardedHosts.has(state);
}

export function isReviewSession(session: AgentSession): boolean {
	const manager = session.sessionManager;
	if (!manager?.getBranchView) return false;
	return (
		(fenced.has(session) && fenced.get(session) === manager.getSessionId()) ||
		manager.getBranchView().some(entry => entry.type === "custom" && entry.customType === marker)
	);
}

export function requiresReviewBlock(session: AgentSession | undefined, _tool: string): boolean {
	// Tool names can also come from user extensions. A review consumes only
	// the supplied material, so an unknown or dynamically enabled tool is denied too.
	return !!session?.sessionManager && isReviewSession(session);
}

export async function startIsolatedReview(
	state: RunState,
	request: { taskId: string; runId: string; expectedRevision: number },
	create: () => Promise<{ key: { sessionId: string; presetId: string }; session: AgentSession }>,
) {
	if (!supportsReviewIsolation(state)) throw new Error("当前执行端无法保证只读，复审已阻止。");
	const { home, cwd, sessionId } = state;
	const store = await ProjectStore.open(home, cwd);
	const board = await store.readBoard();
	const task = board.tasks.find(item => item.id === request.taskId);
	const source =
		board.schemaVersion === 2
			? board.runs.findLast(
					item => item.taskId === request.taskId && item.role !== "review" && item.startedAt !== null,
				)
			: undefined;
	if (
		!task ||
		!source?.endedAt ||
		source.runId !== request.runId ||
		board.revision !== request.expectedRevision ||
		task.archivedAt !== undefined ||
		task.cancelled ||
		task.waiting ||
		task.stage === "done" ||
		task.reviews?.some(item => !("verdict" in item))
	)
		throw new Error("请刷新任务，核对已结束的实现执行以及当前复审状态。");
	const checked = await workspaceVersion(cwd, state);
	if (cwd !== state.cwd || sessionId !== state.sessionId) throw new Error("会话或工作区已经变化。");
	const fresh = await create();
	if (
		!fresh.key.sessionId ||
		fresh.key.sessionId === sessionId ||
		fresh.key.sessionId !== state.sessionId ||
		state.cwd !== cwd
	)
		throw new Error("无法证明目标是独立的新会话。");
	await enforceReviewIsolation(fresh.session, request.taskId, source.runId);
	const modelId = state.models?.current()?.key ?? (state.models?.mode === "demo" ? "demo" : "");
	try {
		const updated = await store.beginReview(task.id, source.runId, fresh.key, modelId, checked, board.revision);
		return { board: updated, key: fresh.key };
	} catch {
		throw new Error("新会话已隔离，关联未完成，请核对此会话编号：" + fresh.key.presetId + "/" + fresh.key.sessionId);
	}
}

export async function enforceReviewIsolation(session: AgentSession, reviewId: string, runId: string): Promise<void> {
	if (session.isStreaming || session.agent.state.messages.length || isReviewSession(session))
		throw new Error("复审需要全新且空闲的会话。");
	fenced.set(session, session.sessionManager.getSessionId());
	session.sessionManager.appendCustomEntry(marker, { reviewId, runId });
	await session.setActiveToolsByName([]);
	if (session.sessionManager.getBranchView().every(entry => entry.type !== "custom" || entry.customType !== marker))
		throw new Error("无法保存复审的只读限制。");
}
