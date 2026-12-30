import { prompt } from "@oh-my-pi/pi-utils";
import {
	containsRevokedHandoffData,
	prepareRework,
	prepareHandoff,
	type HandoffPreview,
	type HandoffSource,
	type ProjectTask,
	type SessionKey,
} from "@z9t/tasks-core";
import { readSourceForHandoff, workspaceSessionRoot } from "../gui/history";
import type { RunState } from "../runtime/state";
import briefTemplate from "../prompts/project-handoff.md" with { type: "text" };
import { workspaceVersion } from "./version";
import { ProjectStore } from "./store";

export interface PreparedBrief {
	text: string;
	stamp: string;
	target: SessionKey;
	omissions: string[];
}

export async function prepareProjectBrief(
	state: RunState,
	projectId: string,
	taskId: string,
	target: SessionKey,
): Promise<PreparedBrief> {
	const store = await ProjectStore.open(state.home, state.cwd);
	if (store.projectId !== projectId) throw new Error("切换项目后请重新准备交接");
	const board = await store.readBoard();
	const task = board.tasks.find(item => item.id === taskId);
	if (
		!task ||
		!task.sessions.some(session => session.sessionId === target.sessionId && session.presetId === target.presetId)
	)
		throw new Error("交接会话未关联这项任务，请重新核对目标。");
	const current = state.preset?.id ?? "legacy";
	if (current !== target.presetId) throw new Error("请先切换到原预设，明确核对模型和会话。");
	const review = task.reviews?.find(
		item => item.reviewer.presetId === target.presetId && item.reviewer.sessionId === target.sessionId,
	);
	if (review && "verdict" in review) throw new Error("本轮复审已结束，请从任务历史查看。");
	const previous = task.reviews?.find(item => item.reviewId === task.rework?.reviewId);
	if (
		!review &&
		previous &&
		(previous.targetSession.presetId !== target.presetId || previous.targetSession.sessionId !== target.sessionId)
	)
		throw new Error("请核对原实现会话的编号与预设。");
	const role = review ? "review" : task.rework ? "rework" : "implementation";
	const fragments = task.fragments ?? [];
	const sources: HandoffSource[] = [];
	const history = workspaceSessionRoot(state.home, state.cwd, current, state.sessionDirectory);
	for (const ref of fragments) {
		if (ref.session.presetId !== current) continue;
		const item = await readSourceForHandoff(history, ref.session, ref.sourceId).catch(() => undefined);
		if (item && item.role === ref.role && item.at === ref.at) sources.push({ ...item, projectId });
	}
	// Explicitly attached user instructions take priority, regardless of age.
	const select = (kind: "user" | "assistant") =>
		fragments.filter(item => item.role === kind).map(({ session, sourceId }) => ({ session, sourceId }));
	const preview = prepareHandoff(
		task,
		{
			projectId,
			target: { presetId: target.presetId, sessionId: target.sessionId },
			role,
			required: select("user"),
			optional: select("assistant"),
			maxChars: 12000,
		},
		sources,
	);
	if (!preview.allowed) throw new Error(preview.issues.join(" · "));
	const model = state.models?.current()?.key ?? (state.models?.mode === "demo" ? "demo" : "unknown");
	if (review && review.modelId !== model) throw new Error("复审会话模型已变化，请恢复原模型后重新核对。");
	const files = await workspaceVersion(state.cwd, state);
	if (!review && previous && "verdict" in previous && task.rework) {
		const scope = prepareRework(previous, task.rework.selection, files);
		if (scope.stale) throw new Error("受检文件已变化，先重新核对返工范围。");
	}
	if (review) {
		const inspected =
			board.schemaVersion === 2
				? board.runs.findLast(row => row.taskId === taskId && row.role !== "review" && row.startedAt !== null)
				: undefined;
		if (
			inspected?.runId !== review.inspectedRunId ||
			review.criteriaVersion !== task.criteriaHistory?.at(-1)?.version
		)
			throw new Error("原执行或复审条件已更新，请重新核对受检范围。");
	}
	return formatBrief(
		task,
		preview,
		model,
		files.kind === "working" ? files.digest : files.kind === "commit" ? files.commit : "unknown",
	);
}

function formatBrief(task: ProjectTask, view: HandoffPreview, model: string, version: string): PreparedBrief {
	const { sources, target, goal, criteria, role, criteriaVersion, nextStep } = view;
	const inspected = task.reviews?.find(
		review => review.reviewer.sessionId === target.sessionId && review.reviewer.presetId === target.presetId,
	);
	const round = task.reviews?.find(review => review.reviewId === task.rework?.reviewId);
	const fix =
		round && "verdict" in round && role === "rework" && task.rework
			? prepareRework(round, task.rework.selection, round.checked)
			: undefined;
	const body = JSON.stringify(
		{
			goal,
			nextStep,
			criteria,
			criteriaVersion,
			role,
			target,
			model,
			version,
			inspection: inspected
				? {
						runId: inspected.inspectedRunId,
						source: inspected.targetSession,
						model: inspected.modelId,
						readOnly: true,
					}
				: undefined,
			rework: fix ? { runId: fix.runId, selected: fix.selected } : undefined,
			sources: sources.map(({ role, session, sourceId, text }) => ({ role, session, sourceId, text })),
		},
		null,
		2,
	);
	const heading = "任务：" + (task.number ? "T" + task.number : task.id) + " · " + task.title;
	const text = prompt.render(briefTemplate, { heading, body }).trim();
	if (containsRevokedHandoffData(text)) throw new Error("说明含敏感材料或旧授权，请清理所选范围后重新预览。");
	if (text.length > 16000) throw new Error("说明超限，请编辑目标或精简关联材料。");
	return {
		target,
		text,
		stamp: new Bun.CryptoHasher("sha256").update(JSON.stringify([view, text])).digest("hex"),
		omissions: view.omitted.map(ref => ref.sourceId + " · " + ref.reason),
	};
}
