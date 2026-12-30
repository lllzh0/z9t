import type { ProjectTask, ProjectFragmentRef, SessionKey } from "./types";
import type { ProjectRun } from "./runs";

export interface HandoffSource extends ProjectFragmentRef {
	projectId: string;
	role: "user" | "assistant";
	revision: string;
	available: boolean;
	text: string;
}
export interface HandoffSelection {
	projectId: string;
	target: SessionKey;
	role: ProjectRun["role"];
	required: ProjectFragmentRef[];
	optional: ProjectFragmentRef[];
	maxChars: number;
}
export interface HandoffPreview {
	projectId: string;
	taskId: string;
	taskRevision: number;
	criteriaVersion: number | null;
	target: SessionKey;
	role: ProjectRun["role"];
	goal: string;
	nextStep: string;
	criteria: string[];
	constraints: string[];
	sources: HandoffSource[];
	omitted: (ProjectFragmentRef & { reason: string })[];
	issues: string[];
	allowed: boolean;
}
const refKey = (item: ProjectFragmentRef) =>
	JSON.stringify([item.session.presetId, item.session.sessionId, item.sourceId]);

/** Only data goes through the projection. Host templates own the model instructions. */
export function containsRevokedHandoffData(text: string): boolean {
	return /(?:\b(?:token|password|api[_-]?key|authorization|secret)\s*[:=]|bearer\s+\S+|sk-[a-z0-9_-]{12,}|BEGIN [A-Z ]*PRIVATE KEY|(?:已授权|全权限已批准|永久放行|免审批)|\b(?:approved full access|permission granted)\b)/iu.test(
		text,
	);
}

export function prepareHandoff(
	task: ProjectTask,
	selection: HandoffSelection,
	sourceSnapshot: readonly HandoffSource[],
): HandoffPreview {
	const { projectId, role, target } = selection;
	const required = new Set(selection.required.map(refKey));
	const allowed = new Set(task.fragments?.map(refKey));
	const scoped = new Map(
		sourceSnapshot.filter(item => item.projectId === projectId).map(item => [refKey(item), item]),
	);
	const extractions: HandoffSource[] = [];
	const constraints: string[] = [];
	const omitted: HandoffPreview["omitted"] = [];
	const issues: string[] = [];
	const goal = [task.title, task.description].filter(Boolean).join("\n");
	const nextStep = task.nextStep ?? "";
	const criteria = [...task.acceptance];
	const limit = Math.min(24000, selection.maxChars);
	let remaining = limit - (goal.length + nextStep.length + criteria.join("\n").length);
	if (!projectId || !target.sessionId || !target.presetId || !Number.isSafeInteger(limit) || remaining < 0)
		issues.push("缺少工作区、目标会话或必要内容超过上限");
	if ([goal, nextStep, ...criteria].some(containsRevokedHandoffData))
		issues.push("任务正文包含敏感内容或旧授权，请先删去后重新预览");
	const seen = new Set<string>();
	for (const ref of [...selection.required, ...selection.optional]) {
		const key = refKey(ref);
		if (seen.has(key)) continue;
		seen.add(key);
		const source = scoped.get(key);
		let reason: string | undefined;
		if (!allowed.has(key) || !source?.available || !source.text.trim()) reason = "来源已删除或不在此项目";
		else if (containsRevokedHandoffData(source.text) || !source.revision) reason = "包含敏感内容、旧授权或版本不明";
		else if (source.text.length > remaining) reason = "超出可用长度";
		if (reason || !source) {
			omitted.push({ session: { ...ref.session }, sourceId: ref.sourceId, reason: reason ?? "来源不可读" });
			if (required.has(key)) issues.push("必要来源缺失或超限：" + (reason ?? "来源不可读"));
			continue;
		}
		remaining -= source.text.length;
		if (required.has(key)) constraints.push(source.text);
		extractions.push({
			projectId,
			session: { ...source.session },
			sourceId: source.sourceId,
			role: source.role,
			revision: source.revision,
			available: true,
			text: source.text,
		});
	}
	const blocked = issues.length > 0;
	return {
		projectId,
		taskId: task.id,
		taskRevision: task.revision,
		criteriaVersion: task.criteriaHistory?.at(-1)?.version ?? null,
		target: { ...target },
		role,
		goal: blocked ? "" : goal,
		nextStep: blocked ? "" : nextStep,
		criteria: blocked ? [] : criteria,
		constraints: blocked ? [] : constraints,
		sources: blocked ? [] : extractions,
		omitted,
		issues,
		allowed: !blocked,
	};
}

export function verifyHandoff(
	original: HandoffPreview,
	task: ProjectTask,
	selection: HandoffSelection,
	current: readonly HandoffSource[],
): boolean {
	if (
		!original.allowed ||
		!task.sessions.some(s => s.presetId === selection.target.presetId && s.sessionId === selection.target.sessionId)
	)
		return false;
	const latest = prepareHandoff(task, selection, current);
	return latest.allowed && JSON.stringify(latest) === JSON.stringify(original);
}
