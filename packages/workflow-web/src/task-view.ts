import {
	LEGACY_ACCEPTANCE_NOTE,
	MAX_TASK_NEXT_STEP_CHARS,
	type PresetSummary,
	type ProjectSnapshotWire,
	type ProjectTaskWire,
	type SessionKey,
	type SessionSummary,
} from "@z9t/workflow-ui-protocol";
import {
	implementationSession,
	criterionResults,
	buildTaskInbox,
	type TaskInbox,
	type LiveTarget,
} from "@z9t/tasks-core";
import { escapeHtml as esc } from "./markdown";
import { projectNextStep } from "./onboarding";
import type { TaskLayout } from "./layout";
import type { TaskDraftRecord } from "./task-draft";
import { renderPanelDisclosure, type WorkbenchPanelHeader } from "./panel-shell";
import { taskActionBlockReason, type TaskActionAvailability } from "./navigation";
import { orderedProjectTasks, taskNeedsAttention } from "./state";

export type TaskForm =
	| {
			type: "create" | "update";
			taskId?: string;
			title: string;
			description: string;
			nextStep: string;
			acceptance: string;
	  }
	| { type: "accept"; taskId: string; summary: string }
	| { type: "cancel"; taskId: string; reason: string }
	| { type: "waiting"; taskId: string; kind: NonNullable<ProjectTaskWire["waiting"]>["kind"]; reason: string };

export interface TaskDraftAvailability {
	brief: boolean;
	personal: boolean;
	extraVersions: readonly number[];
}

export interface TaskViewInput {
	liveTargets?: LiveTarget[];
	inbox?: TaskInbox;
	layout?: TaskLayout;
	projectId?: string;
	project?: ProjectSnapshotWire;
	selectedTaskId?: string;
	filter?: string;
	showArchived: boolean;
	expandedGroups: ReadonlySet<string>;
	sessions: readonly SessionSummary[];
	presets: readonly PresetSummary[];
	viewedSession?: SessionKey;
	currentSession?: SessionKey;
	canRead: boolean;
	canSend: boolean;
	control: boolean;
	switchingSession: boolean;
	running: boolean;
	presetBlocked: boolean;
	taskStartPending: boolean;
	projectSaving: boolean;
	projectReaderActive: boolean;
	projectError?: { code: string; message: string };
	projectFeedback?: { text: string; error?: boolean };
	fragmentFeedback?: { text: string; error?: boolean };
	fragmentSelection?: { sourceId: string; taskId: string };
	fragmentBusy: boolean;
	draftConflict: boolean;
	draftSwitchDisabled: boolean;
	taskDrafts: ReadonlyMap<string, TaskDraftAvailability>;
	unlinkedTaskSessions: ReadonlySet<string>;
	unclearTaskStarts: ReadonlySet<string>;
	form?: TaskForm;
	formProjectId?: string;
	editor?: TaskDraftRecord;
	routeNotice?: string;
	panelDisclosures?: ReadonlyMap<string, boolean>;
}

export type TaskGroupId = "waiting" | "dependency" | "focused" | "active" | "unsent" | "queued" | "done" | "cancelled";

export interface TaskGroup {
	id: TaskGroupId;
	label: string;
	collapsible: boolean;
	tasks: ProjectTaskWire[];
}

export const waitingLabels = {
	user: "待你决定",
	approval: "待审批",
	answer: "待回答",
	dependency: "等待外部依赖",
} as const;

export function taskChipId(taskId: string): string {
	return `task-view-${taskId}`;
}

export function taskCardTriggerId(taskId: string): string {
	return `task-card-${taskId}`;
}

export function taskEditTriggerId(taskId: string): string {
	return `task-edit-${taskId}`;
}

export function taskStartScopeKey(projectId: string | undefined, taskId: string): string {
	return JSON.stringify([projectId, taskId]);
}

export { implementationSession };
export function taskLabel(task: Pick<ProjectTaskWire, "number" | "id" | "title">): string {
	return task.number ? `T${task.number} · ${task.title}` : task.title;
}

export function taskStatusLabel(task: ProjectTaskWire): string {
	if (task.archivedAt !== undefined) return "已归档";
	if (task.cancelled) return "已取消";
	if (task.stage === "done") return "已完成";
	if (task.stage === "review") return "待验收";
	if (task.stage === "active") return "执行中";
	return task.sessions.length ? "待发送" : "待开始";
}

/** Chip tooltips need the same distinctions as the card badge, including why. */
export function taskStatusTooltip(task: ProjectTaskWire): string {
	const status = taskStatusLabel(task);
	if (task.archivedAt !== undefined) return `${status}；归档只隐藏列表，未删除依据或关联`;
	if (task.cancelled) return `${status}：${task.cancelled.reason}`;
	// A waiting reason explains why the task is stuck and takes precedence over
	// the generic 待发送/待验收 state.
	if (task.waiting) return `${status} · ${waitingLabels[task.waiting.kind]}：${task.waiting.reason}`;
	if (status === "待发送") return `${status}：已关联会话，等待发送任务说明`;
	return status;
}

function taskGroupId(task: ProjectTaskWire): TaskGroupId {
	if (task.cancelled) return "cancelled";
	if (task.stage === "done") return "done";
	if (task.stage === "review" || taskNeedsAttention(task)) return "waiting";
	if (task.focused) return "focused";
	if (task.stage === "queued" && task.sessions.length) return "unsent";
	return task.stage;
}

export function groupProjectTasks(tasks: readonly ProjectTaskWire[], filter?: string, inbox?: TaskInbox): TaskGroup[] {
	const buckets = new Map<TaskGroupId, ProjectTaskWire[]>();
	for (const task of tasks) {
		const id = inbox?.items.some(row => row.taskId === task.id)
			? "waiting"
			: inbox?.dependencies.some(dependency => dependency.id === task.id)
				? "dependency"
				: taskGroupId(task);
		const bucket = buckets.get(id);
		if (bucket) bucket.push(task);
		else buckets.set(id, [task]);
	}
	const labels: readonly [TaskGroupId, string][] = [
		["waiting", "待我处理"],
		["dependency", "仅等依赖"],
		["focused", "关注中"],
		["active", "进行中"],
		["unsent", "待发送"],
		["queued", "待开始"],
		["done", "已完成"],
		["cancelled", "已取消"],
	];
	return labels.flatMap(([id, label]) => {
		const group = buckets.get(id) ?? [];
		if (!group.length) return [];
		if (filter && filter !== "all" && filter !== "archived" && filter !== id) return [];
		return [{ id, label, collapsible: id === "queued" || id === "done" || id === "cancelled", tasks: group }];
	});
}

export function taskWriteDisabled(input: TaskViewInput): boolean {
	return !(
		input.canSend &&
		input.project &&
		!input.projectSaving &&
		!input.projectReaderActive &&
		!input.projectError
	);
}

function fragmentRoleLabel(role: "user" | "assistant"): string {
	return role === "user" ? "你" : "助手";
}

function renderFragmentFeedback(input: TaskViewInput): string {
	if (!input.fragmentFeedback) return "";
	return `<p class="notice ${input.fragmentFeedback.error ? "notice-error" : "notice-success"}" role="status">${esc(input.fragmentFeedback.text)}</p>`;
}

export function taskConditions(task: ProjectTaskWire, project: ProjectSnapshotWire | undefined) {
	const history = task.criteriaHistory;
	const current = history?.at(-1);
	const run = project?.runs?.findLast(
		run => run.taskId === task.id && run.role !== "review" && run.startedAt !== null,
	);
	if (!history || !current) return;
	const checks = task.checks ?? [];
	const conditions = criterionResults(history, checks, {
		runId: run?.runId ?? "",
		revisionRef: project?.checkedRevision ?? { kind: "unknown" },
		sources: checks.map(check => check.source),
	});
	return { current, conditions, run };
}

const conditionLabels = { pass: "通过", fail: "失败", stale: "待复验", untested: "未验证" };

function renderChecks(task: ProjectTaskWire, input: TaskViewInput): string {
	const view = taskConditions(task, input.project);
	if (!view?.conditions.length) return "";
	const linked = view.run && view.run.state !== "unverified" && input.control && !input.projectSaving;
	return `<section aria-label="验收核对" class="task-criteria"><h3>验收条件 · 第 ${view.current.version} 版</h3>
		<p class="hint">${!input.project?.checkedRevision || input.project.checkedRevision.kind === "unknown" ? "版本未知，需复核受检范围" : "以本次读取的内容为准，签收前会重新核验"}</p>
		<ol>${view.conditions
			.map(item => {
				const latest = task.checks?.find(check => check.id === item.evidenceId);
				return `<li><strong>${esc(item.text)}</strong> · ${esc(conditionLabels[item.state])}
				${latest ? `<p>第 ${latest.criteriaVersion} 版 · ${esc(new Date(latest.at).toLocaleString())} · ${esc(latest.summary)}</p>` : ""}
				${linked ? `<button type="button" data-check-criterion="${esc(item.id)}" data-check-task="${esc(task.id)}">记录这一项</button>` : ""}</li>`;
			})
			.join("")}</ol>
		${
			task.checks?.length
				? `<details><summary>查看历次依据 · ${task.checks.length}</summary>
			${task.checks.map(check => `<p>条件版本 ${check.criteriaVersion} · ${esc(check.runId)} · ${esc(check.source.kind)} · ${esc(check.verdict === "pass" ? "通过" : "失败")} · ${esc(new Date(check.at).toLocaleString())}<br>${esc(check.summary)}</p>`).join("")}</details>`
				: ""
		}</section>`;
}

function signOffFields(task: ProjectTaskWire, input: TaskViewInput): string {
	const view = taskConditions(task, input.project);
	if (!view?.conditions.length) return '<p class="hint">文字签收 · 未逐项验证</p>';
	if (!view.run || view.conditions.some(item => item.state === "fail"))
		return '<p role="alert">存在失败项或缺少执行，请先核对原记录。</p>';
	return `<fieldset class="task-criteria" data-review-run="${esc(view.run.runId)}" data-review-version="${view.current.version}">
		<legend>人工核对 · 条件第 ${view.current.version} 版</legend>
		${view.conditions.map(item => `<label>${esc(item.text)} · ${conditionLabels[item.state]}${item.state === "pass" ? "" : `<input data-check-exception="${esc(item.id)}" required maxlength="1000" placeholder="接受例外的具体原因">`}</label>`).join("")}
		<label><input type="checkbox" data-user-signoff required>已核对条件、依据和本次执行，确认人工签收</label></fieldset>`;
}

function renderTaskReviews(task: ProjectTaskWire, input: TaskViewInput): string {
	const runs = input.project?.runs;
	if (!runs) return "";
	const source = runs.findLast(run => run.taskId === task.id && run.role !== "review" && run.startedAt !== null);
	const open = task.reviews?.find(review => !review.verdict);
	const disabled = taskWriteDisabled(input) || input.running;
	const start =
		source?.endedAt &&
		!open &&
		!task.cancelled &&
		!task.waiting &&
		task.archivedAt === undefined &&
		task.stage !== "done"
			? `<button type="button" data-start-inspection="${esc(task.id)}" data-original-run="${esc(source.runId)}" ${disabled ? "disabled" : ""}>新建独立只读复审</button>`
			: "";
	const history = (task.reviews ?? [])
		.map(scope => {
			const result = runs.findLast(
				run =>
					run.role === "review" &&
					run.taskId === task.id &&
					run.session.sessionId === scope.reviewer.sessionId &&
					run.session.presetId === scope.reviewer.presetId &&
					run.startedAt !== null,
			);
			const match = scope.sameModel === null ? "原模型未知" : scope.sameModel ? "与原模型相同" : "与原模型不同";
			const conditions =
				task.criteriaHistory?.find(snapshot => snapshot.version === scope.criteriaVersion)?.items ?? [];
			const editable =
				!disabled &&
				scope.inspectedRunId === source?.runId &&
				scope.criteriaVersion === task.criteriaHistory?.at(-1)?.version &&
				task.stage !== "done" &&
				!task.cancelled &&
				task.archivedAt === undefined;
			const abandon =
				!scope.verdict &&
				!disabled &&
				(!result || result.endedAt) &&
				task.reviews?.at(-1)?.reviewId === scope.reviewId &&
				!task.cancelled &&
				task.archivedAt === undefined &&
				task.stage !== "done" &&
				!task.waiting
					? `<button type="button" data-close-inspection="${esc(scope.reviewId)}">结束本轮并标为未核对</button>`
					: "";
			const actions =
				!scope.verdict && editable
					? !result
						? `<button type="button" data-prepare-review="${esc(scope.reviewId)}">核对复审说明</button>`
						: result.endedAt
							? `<form data-finish-review="${esc(scope.reviewId)}">
			<fieldset><legend>记录复审发现</legend>
			<label>结论<select name="verdict"><option value="unknown">无法验证</option><option value="changes">需要修改</option><option value="pass">复审通过</option></select></label>
			<template><fieldset data-finding><legend>问题记录</legend>
			<label>类别<select name="kind"><option value="existing">原条件失败</option><option value="new">新增发现</option><option value="unknown">无法验证</option></select></label>
			${conditions.map(item => `<label><input type="checkbox" name="criterion" value="${esc(item.id)}">${esc(item.text)}</label>`).join("")}
			${[
				["scope", "受检范围"],
				["reproduction", "复现步骤"],
				["expected", "预期"],
				["actual", "实际"],
				["evidence", "依据"],
				["suggestion", "建议"],
			]
				.map(
					([key, title]) => `<label>${title}<textarea name="${key}" required maxlength="4000"></textarea></label>`,
				)
				.join("")}
			<button type="button" data-remove-finding>移除此项</button></fieldset></template>
			<button type="button" data-add-finding>添加发现</button>
			<button type="submit">保存本轮结论</button></fieldset></form>`
							: `<p>正在核对材料</p>`
					: "";
			const rework =
				scope.verdict === "changes" &&
				editable &&
				task.reviews?.at(-1)?.reviewId === scope.reviewId &&
				task.rework?.reviewId !== scope.reviewId;
			const findings = (scope.findings ?? [])
				.map(
					row => `<fieldset><legend>${esc({ existing: "原条件失败", new: "新增发现", unknown: "无法验证" }[row.kind])} · ${esc(row.scope)}</legend>
		<p>${esc(row.criterionIds.map(id => conditions.find(item => item.id === id)?.text ?? id).join("、"))}</p>
		<p>复现 · ${esc(row.reproduction)}<br>预期 · ${esc(row.expected)}<br>实际 · ${esc(row.actual)}<br>依据 · ${esc(row.evidence)}<br>建议 · ${esc(row.suggestion)}</p>
		${rework && row.kind === "existing" ? `<label><input type="checkbox" name="issue" value="${esc(row.id)}">本次退回</label>` : ""}
		${rework && row.kind === "new" ? `<label>归属<select data-discovery="${esc(row.id)}"><option value="pending">待定</option><option value="include">并入返工</option><option value="separate">另立任务</option></select></label>` : ""}</fieldset>`,
				)
				.join("");
			return `<details class="task-criteria" ${scope.verdict ? "" : "open"}><summary>只读复审 · 条件第 ${scope.criteriaVersion} 版 · ${scope.verdict ? { pass: "通过", changes: "需修改", unknown: "无法验证" }[scope.verdict] : "待核对"}</summary>
		<p>原实现 · ${esc(scope.targetSession.presetId)} / ${esc(scope.targetSession.sessionId)}<br>复审 · ${esc(scope.reviewer.presetId)} / ${esc(scope.reviewer.sessionId)}<br>${esc(scope.modelId)} · ${match} · ${esc(scope.checked.kind === "working" ? scope.checked.digest : scope.checked.kind === "commit" ? scope.checked.commit : "版本未知")}</p>
		${actions}${abandon}${rework ? `<form data-plan-rework="${esc(scope.reviewId)}">${findings}<button type="submit">预览返工范围</button></form>` : findings}</details>`;
		})
		.join("");
	return start + history;
}

export function renderAcceptance(task: ProjectTaskWire): string {
	const label = task.acceptances?.length ? "当前验收条件" : "验收条件";
	return `<div class="task-criteria"><strong>${label}</strong>
		<ul>${task.acceptance.map(item => `<li>${esc(item)}</li>`).join("")}</ul>
	</div>`;
}

export function renderAcceptanceHistory(task: ProjectTaskWire): string {
	if (!task.acceptances?.length) return "";
	const items = [...task.acceptances].reverse();
	return `<div class="task-acceptances">
		<strong>验收记录</strong>
		<ol>${items
			.map(
				item => `<li data-acceptance-version="${item.version}"${item.legacy ? ' data-legacy="true"' : ""}${item.atUnknown ? ' data-at-unknown="true"' : ""}>
			<span>第 ${item.version} 次 · ${item.legacy || item.atUnknown ? esc(LEGACY_ACCEPTANCE_NOTE) : `${esc(new Date(item.at).toLocaleString())} · 结论：已验收`}</span>
			<span>验收时条件：${item.criteria.length ? item.criteria.map(esc).join("；") : "（无）"}</span>
			<span>依据：${esc(item.evidence)}</span>
				${
					item.review
						? `<span>条件版本 ${item.review.criteriaVersion} · 执行 ${esc(item.review.runId)}</span>
				<ul>${item.review.conditions.map(condition => `<li>${esc(condition.text)} · ${conditionLabels[condition.state]}${item.review?.exceptions.some(exception => exception.criterionId === condition.id) ? " · 人工接受例外：" + esc(item.review.exceptions.find(exception => exception.criterionId === condition.id)!.reason) : ""}</li>`).join("")}</ul>`
						: "<span>未逐项验证</span>"
				}
		</li>`,
			)
			.join("")}</ol>
	</div>`;
}

export function renderCancellationHistory(task: ProjectTaskWire): string {
	if (!task.cancellationHistory?.length) return "";
	return `<div class="task-acceptances task-cancellations">
		<strong>取消与重开记录</strong>
		<ol>${task.cancellationHistory
			.map(
				(item, index) => `<li data-cancellation-index="${index}">
			<span>已取消：${esc(item.reason)} · ${esc(new Date(item.at).toLocaleString())}</span>
			<span>${item.reopenedAt === undefined ? "重开时间未知" : `已重新打开：${esc(new Date(item.reopenedAt).toLocaleString())}`}</span>
		</li>`,
			)
			.join("")}</ol>
	</div>`;
}

export function renderTaskFragments(task: ProjectTaskWire, input: TaskViewInput): string {
	if (!task.fragments?.length) return "";
	return `<div class="task-fragments">
		<strong>任务片段</strong>
		<ol>${task.fragments
			.map(
				(fragment, index) => `<li>
			<button id="fragment-${esc(JSON.stringify([task.id, fragment.session.presetId, fragment.session.sessionId, fragment.sourceId]))}" class="fragment-open" data-open-fragment="${esc(task.id)}" data-fragment-index="${index}" ${input.canRead ? "" : "disabled"}>
				<span>${fragmentRoleLabel(fragment.role)} · ${esc(new Date(fragment.at).toLocaleString())}</span>
				<span>${esc(fragment.snippet)}</span>
			</button>
			${input.control ? `<button data-remove-fragment="${esc(task.id)}" data-fragment-index="${index}" aria-label="移除片段 ${index + 1}" ${taskWriteDisabled(input) ? "disabled" : ""}>移除</button>` : ""}
		</li>`,
			)
			.join("")}</ol>
	</div>`;
}

function presetLabel(presets: readonly PresetSummary[], presetId: string): string {
	return presets.find(preset => preset.id === presetId)?.label || presetId;
}

export function taskSessionTitle(
	sessions: readonly SessionSummary[],
	key: ProjectTaskWire["sessions"][number],
): string {
	return (
		sessions.find(item => item.key.presetId === key.presetId && item.key.sessionId === key.sessionId)?.title ||
		key.title ||
		"关联会话"
	);
}

export function renderTaskSessions(task: ProjectTaskWire, input: TaskViewInput): string {
	if (!task.sessions.length) return "";
	return `<div class="task-meta">关联会话 ${task.sessions.length}</div>
		${task.sessions
			.map(
				(key, index) => `<div class="task-actions">
			<button id="task-session-${esc(task.id)}-${index}" data-task-session="${esc(key.sessionId)}" data-linked-task="${esc(task.id)}" data-link-index="${index}" ${input.canRead ? "" : "disabled"} title="只读查看该会话；切换当前会话需明确选择“继续原会话”或“新建会话”">
				${esc(taskSessionTitle(input.sessions, key))} · ${esc(presetLabel(input.presets, key.presetId))}
			</button>
			${input.control ? `<button data-task="${esc(task.id)}" data-action="unlink" data-link-index="${index}" ${taskWriteDisabled(input) ? "disabled" : ""} aria-label="解除关联：${esc(taskSessionTitle(input.sessions, key))}">解除关联</button>` : ""}
		</div>`,
			)
			.join("")}`;
}

function primaryBlockReason(
	task: ProjectTaskWire,
	input: TaskViewInput,
	linked: ProjectTaskWire["sessions"][number] | undefined,
	writeDisabled: boolean,
): string | undefined {
	const linkedSamePreset = linked?.presetId === input.currentSession?.presetId;
	const availability: TaskActionAvailability = {
		action: linked ? "continue" : "create",
		canRead: input.canRead,
		canSend: input.canSend,
		control: input.control,
		switchingSession: input.switchingSession,
		running: input.running,
		presetBlocked: input.presetBlocked,
		taskStartPending: input.taskStartPending,
		linkedSamePreset,
		writeDisabled,
	};
	return taskActionBlockReason(availability);
}

export function renderTaskPrimary(task: ProjectTaskWire, input: TaskViewInput): string {
	if (task.stage === "done" || task.cancelled || task.archivedAt !== undefined) return "";
	const key = taskStartScopeKey(input.projectId ?? input.project?.projectId, task.id);
	const linked = implementationSession(task);
	const retry = input.unlinkedTaskSessions.has(key);
	const unclear = input.unclearTaskStarts.has(key);
	if (!linked && (task.waiting || task.stage === "review")) return "";
	const writeDisabled = taskWriteDisabled(input);
	const linkedSamePreset = linked?.presetId === input.currentSession?.presetId;
	const blocked = linked ? (linkedSamePreset ? input.running : input.presetBlocked) : input.presetBlocked;
	const disabled =
		!input.canSend || input.switchingSession || input.taskStartPending || blocked || (!linked && writeDisabled);
	const reason = primaryBlockReason(task, input, linked, writeDisabled);
	const action = linked ? "continue" : "create";
	const label =
		linked && task.stage !== "queued"
			? "继续原会话（打开关联会话）"
			: !linked && retry
				? "重试关联会话"
				: !linked && unclear
					? "请检查新会话是否已创建"
					: linked
						? "继续原会话（打开会话并准备说明）"
						: "新建会话（打开会话并准备说明）";
	const title =
		reason ?? (linked ? "继续原会话；只有明确点击才会切换当前会话" : "新建会话并准备任务说明；不会自动发送消息");
	const hint = reason ? `<p class="task-meta task-primary-blocked" role="note">${esc(reason)}</p>` : "";
	return `<div class="task-primary"><button class="primary" data-task-primary="${esc(task.id)}" data-session-action="${action}" title="${esc(title)}" ${disabled || (unclear && !linked) ? "disabled" : ""}>${label}</button>
		<p class="task-meta task-action-note">仅查看任务或来源片段时当前会话不变；只有明确选择继续原会话或新建会话才切换。</p>${hint}</div>`;
}

function projectStageClass(stage: ProjectTaskWire["stage"]): string {
	// A corrupt/forward-compatible record must not smuggle markup into a class name.
	return stage === "queued" || stage === "active" || stage === "review" || stage === "done" ? stage : "queued";
}

function renderActivityTargets(task: ProjectTaskWire, input: TaskViewInput): string {
	const row = buildTaskInbox([task], input.project?.runs ?? [], input.liveTargets ?? []).items[0];
	const labels = {
		approval: "需审批",
		answer: "待答复",
		verify: "待核对",
		review: "待验收",
		failed: "执行未完成",
		user: "需要你决定",
	};
	if (!row?.targets.length) return "";
	return `<section class="task-criteria" aria-label="待办去向"><h3>需要处理</h3>${row.targets
		.map(target => {
			const live = target.kind === "approval" || target.kind === "answer";
			return `<p>${labels[target.kind]} · ${esc(target.id)}${target.session ? " · " + esc(target.session.presetId) + "/" + esc(target.session.sessionId) : ""}
		${live ? `<button type="button" data-locate-request="${esc(target.id)}">查看原请求</button>` : ""}</p>`;
		})
		.join("")}</section>`;
}

function renderRunHistory(task: ProjectTaskWire, input: TaskViewInput): string {
	const runs = input.project?.runs?.filter(run => run.taskId === task.id) ?? [];
	if (!runs.length) return "";
	const labels = {
		preparing: "准备中",
		running: "执行中",
		approval: "等审批",
		answer: "等答复",
		finished: "已结束",
		failed: "失败",
		stopped: "已停止",
		interrupted: "已中断",
		unverified: "待核对",
	};
	return `<section class="task-run-history" aria-label="执行记录"><h3>执行记录</h3>
		${runs
			.toReversed()
			.map(
				run => `<article><strong>${esc(labels[run.state])}</strong>
			<p class="task-meta">会话 ${esc(run.session.presetId)} / ${esc(run.session.sessionId)} · 请求 ${esc(run.requestId)}</p>
			${run.manualEnd?`<p>人工核对中断 · ${esc(run.manualEnd.note)}</p>`:""}
			${run.manualCheck ? `<p>人工核对 · ${run.manualCheck.observed === "accepted" ? "确认已接收" : "确认未接收"} · ${esc(run.manualCheck.note)}</p>` : ""}
			${
				run.endedAt===null && (run.state==="unverified"||run.startedAt!==null)
					? `<p class="hint">${run.startedAt===null?"先查原会话，核对接收结果。":"原请求已接收。仅在原回合已中断且没有结束回执时核对。"}核对只补历史，系统不会重发。</p>
				${
					input.control && !input.projectSaving
						? `<form class="task-form" data-run-check="${esc(run.requestId)}" data-run-task="${esc(task.id)}">
				<label>原会话中的依据<textarea name="note" rows="2" maxlength="1000" required></textarea></label>
				<label>人工核对<select name="observed" required><option value="">请选择</option>${run.startedAt===null?'<option value="accepted">已接收</option><option value="rejected">确认未接收</option>':'<option value="interrupted">原回合已中断，缺少结束回执</option>'}</select></label>
				<button type="submit">确认核对并记入历史</button></form>`
						: '<p class="hint">控制窗口可核对这条请求。</p>'
				}`
					: ""
			}
			</article>`,
			)
			.join("")}</section>`;
}

export function renderProjectTask(task: ProjectTaskWire, full: boolean, input: TaskViewInput): string {
	const evidence = task.evidence.at(-1);
	const writeDisabled = taskWriteDisabled(input);
	const done = task.stage === "done";
	const cancelled = task.cancelled;
	const archived = task.archivedAt !== undefined;
	const closed = done || !!cancelled;
	const availability = input.taskDrafts.get(task.id);
	const draftSwitchDisabled = writeDisabled || input.draftConflict || input.draftSwitchDisabled ? "disabled" : "";
	const heading = `<div class="task-head">
			<strong>${esc(taskLabel(task))}</strong>
			<span class="badge">${esc(taskStatusLabel(task))}</span>
			${task.focused && !closed && !archived ? `<span class="badge focus">关注</span>` : ""}
		</div>`;
	const content = `${task.waiting && !closed && !archived ? `<div class="task-waiting">${esc(waitingLabels[task.waiting.kind])} · ${esc(task.waiting.reason)}</div>` : ""}
		${cancelled ? `<div class="task-cancelled">已取消：${esc(cancelled.reason)} · ${esc(new Date(cancelled.at).toLocaleString())}</div>` : ""}
		${renderCancellationHistory(task)}
		${!closed && !archived && task.nextStep ? `<p class="task-next-step"><strong>下一步</strong> ${esc(task.nextStep)}</p>` : ""}
		${!closed && !archived && task.stage === "queued" ? `<p class="task-meta">${task.sessions.length ? "已关联会话。" : ""}任务不会自动开始，请在会话中确认并发送任务说明。</p>` : ""}
		${renderTaskPrimary(task, input)}
		${task.description ? `<p class="task-description">${esc(task.description)}</p>` : ""}
		${task.criteriaHistory?.length ? renderChecks(task, input) : task.acceptance.length ? renderAcceptance(task) : ""}
		${renderAcceptanceHistory(task)}
		${renderTaskReviews(task, input)}
		${renderTaskSessions(task, input)}
		${renderTaskFragments(task, input)}
		${evidence ? `<div class="task-meta">最近依据（${evidence.kind}）：${esc(evidence.summary)}</div>` : ""}
		<div class="task-actions">
			${
				archived
					? `<button data-task="${esc(task.id)}" data-action="restore" ${writeDisabled ? "disabled" : ""}>恢复</button>`
					: `${
							input.control &&
							input.viewedSession &&
							!task.sessions.some(
								link =>
									link.presetId === input.viewedSession?.presetId &&
									link.sessionId === input.viewedSession?.sessionId,
							)
								? `<button data-task="${esc(task.id)}" data-action="link" ${writeDisabled ? "disabled" : ""}>关联正在查看的会话</button>`
								: ""
						}
						${cancelled ? "" : `<button id="${esc(taskEditTriggerId(task.id))}" data-task="${esc(task.id)}" data-action="edit" ${writeDisabled ? "disabled" : ""}>编辑</button>`}
						${
							closed
								? `<button data-task="${esc(task.id)}" data-action="reopen" ${writeDisabled ? "disabled" : ""}>重新打开</button>`
								: `
							<button data-task="${esc(task.id)}" data-action="focus" ${writeDisabled ? "disabled" : ""}>${task.focused ? "取消关注" : "关注"}</button>
							<button data-task="${esc(task.id)}" data-action="waiting" ${writeDisabled ? "disabled" : ""}>${task.waiting ? "修改等待原因" : "设置等待"}</button>
							${task.waiting ? `<button data-task="${esc(task.id)}" data-action="clear-waiting" ${writeDisabled ? "disabled" : ""}>结束等待</button>` : ""}
							${task.stage !== "active" ? `<button data-task="${esc(task.id)}" data-action="active" ${writeDisabled ? "disabled" : ""}>${task.stage === "review" ? "退回修改" : "仅标为进行中"}</button>` : ""}
							${task.stage === "active" ? `<button data-task="${esc(task.id)}" data-action="queued" ${writeDisabled ? "disabled" : ""}>标为${task.sessions.length ? "待发送" : "待开始"}</button>` : ""}
							${task.stage !== "review" ? `<button data-task="${esc(task.id)}" data-action="review" ${writeDisabled ? "disabled" : ""}>送审</button>` : ""}
							<button data-task="${esc(task.id)}" data-action="accept" ${writeDisabled ? "disabled" : ""}>验收</button>
							<button data-task="${esc(task.id)}" data-action="cancel" ${writeDisabled ? "disabled" : ""}>取消任务</button>`
						}
						${
							availability?.brief
								? `<button data-task="${esc(task.id)}" data-action="load-task-draft" ${draftSwitchDisabled} title="任务说明会随草稿自动保存；切换不会发送消息。另一版仅保留在本页，刷新或切换项目后不可用">载入任务说明</button>`
								: ""
						}
						${availability?.personal ? `<button data-task="${esc(task.id)}" data-action="restore-task-draft" ${draftSwitchDisabled} title="原草稿仅保留在本页，刷新或切换项目后不可用；切回后会随草稿自动保存，切换不会发送消息">恢复原草稿（本页，刷新后不可用）</button>` : ""}
						${(availability?.extraVersions ?? []).map(version => `<button data-task="${esc(task.id)}" data-action="restore-extra-draft" data-version="${version}" ${draftSwitchDisabled}>恢复草稿第 ${version} 版（仅本页）</button>`).join("")}
						<button data-task="${esc(task.id)}" data-action="archive" ${writeDisabled ? "disabled" : ""} title="归档只从日常列表隐藏任务，不会停止仍在运行的任务" aria-label="归档 ${esc(taskLabel(task))}（仅隐藏在列表中的显示，不会停止正在运行的任务）">归档</button>`
			}
		</div>`;
	const open = input.panelDisclosures?.get(`task-section-${task.id}`) ?? false;
	const selected = input.selectedTaskId === task.id;
	const summary = `<button type="button" class="task-row-open" id="${esc(taskCardTriggerId(task.id))}" data-task-view="${esc(task.id)}" aria-current="${selected}" aria-label="查看任务 ${esc(taskLabel(task))}">
		<span class="task-row-meta"><span>${task.number ? `T${task.number}` : ""}</span><span>${esc(taskStatusLabel(task))}</span>${task.focused ? "<span>关注</span>" : ""}</span>
		<strong>${esc(task.title)}</strong>
		${task.waiting ? `<span class="task-row-note">${esc(waitingLabels[task.waiting.kind])} · ${esc(task.waiting.reason)}</span>` : task.nextStep ? `<span class="task-row-note">${esc(task.nextStep)}</span>` : ""}
	</button>`;
	const body = full
		? heading + renderActivityTargets(task, input) + renderRunHistory(task, input) + content
		: summary +
			(input.selectedTaskId || input.form
				? ""
				: renderPanelDisclosure(`task-section-${task.id}`, "快捷操作", content, open, taskStatusLabel(task)));
	return `<li class="project-task stage-${esc(projectStageClass(task.stage))}${cancelled ? " is-cancelled" : ""}${archived ? " is-archived" : ""}${full ? "" : " task-list-row"}" data-project-task="${esc(task.id)}"${full ? ' data-task-detail tabindex="-1"' : ""}>${body}</li>`;
}

export function renderTaskCard(task: ProjectTaskWire, full: boolean, input: TaskViewInput): string {
	return renderProjectTask(task, full, input);
}

function taskList(tasks: readonly ProjectTaskWire[], full: boolean, input: TaskViewInput): string {
	return `<ul class="project-tasks">${tasks.map(task => renderProjectTask(task, full, input)).join("")}</ul>`;
}

export function renderTaskGroups(tasks: readonly ProjectTaskWire[], input: TaskViewInput): string {
	return groupProjectTasks(tasks, input.filter, input.inbox)
		.map(group => {
			const open = !group.collapsible || input.filter === group.id || input.expandedGroups.has(group.id);
			return `<section data-task-group="${group.id}" class="task-group">
			<h3>${
				group.collapsible && input.filter !== group.id
					? `<button id="task-group-${group.id}" data-toggle-task-group="${group.id}" aria-controls="task-list-${group.id}" aria-expanded="${open}">${open ? "▾" : "▸"} ${group.label} ${group.tasks.length}</button>`
					: `${group.label} ${group.tasks.length}`
			}</h3>
			<div id="task-list-${group.id}" ${open ? "" : "hidden"}>${open ? taskList(group.tasks, false, input) : ""}</div>
		</section>`;
		})
		.join("");
}

export function renderTaskForm(input: TaskViewInput): string {
	const form = input.form;
	if (!form || input.formProjectId !== input.projectId) return "";
	const task = input.project?.tasks.find(item => item.id === form.taskId);
	const conflict = input.editor?.conflict;
	const readonly = !input.control || !!conflict || (!!input.editor && input.editor.control !== "owned");
	const readAttr = readonly ? "readonly" : "";
	let fields: string;
	let title: string;
	switch (form.type) {
		case "create":
		case "update": {
			const acceptanceLocked = form.type === "update" && task?.stage === "done";
			title = form.type === "create" ? "新任务" : "编辑任务";
			fields = `<label>标题<input ${readAttr} id="task-form-title" name="title" value="${esc(form.title)}" required></label>
				<label>下一步<textarea ${readAttr} id="task-form-next-step" name="nextStep" rows="2" maxlength="${MAX_TASK_NEXT_STEP_CHARS}">${esc(form.nextStep)}</textarea></label>
				<label>描述<textarea ${readAttr} id="task-form-description" name="description" rows="2">${esc(form.description)}</textarea></label>
				<label>验收条件（每行一条）<textarea id="task-form-acceptance" name="acceptance" rows="2" ${acceptanceLocked || readonly ? "readonly" : ""}>${esc(form.acceptance)}</textarea></label>
				${acceptanceLocked ? '<p class="hint">任务已完成：修改验收条件需先「重新打开」；标题、描述等普通修改可直接保存。</p>' : ""}`;
			break;
		}
		case "waiting":
			title = "设置等待原因";
			fields = `<label>等待类型<select ${readonly ? "disabled" : ""} id="task-form-kind" name="kind">${Object.entries(
				waitingLabels,
			)
				.map(([id, label]) => `<option value="${id}" ${id === form.kind ? "selected" : ""}>${label}</option>`)
				.join("")}</select></label>
				<label>等待原因<textarea ${readAttr} id="task-form-reason" name="reason" required rows="2">${esc(form.reason)}</textarea></label>`;
			break;
		case "accept":
			title = "验收任务";
			fields = `${task?.criteriaHistory?.length ? signOffFields(task, input) : ""}<label>验收依据（必填）<textarea ${readAttr} id="task-form-summary" name="summary" required rows="2">${esc(form.summary)}</textarea></label>`;
			break;
		case "cancel":
			title = "取消任务";
			fields = `<p class="hint">取消是工作结论，不计入完成；依据、关联会话和片段都会保留，之后可以重新打开。</p>
				<label>取消原因（必填）<textarea ${readAttr} id="task-form-reason" name="reason" required rows="2">${esc(form.reason)}</textarea></label>`;
			break;
	}
	const writeDisabled = taskWriteDisabled(input) || readonly;
	const fieldsForDisplay = (text: string) => Object.values(JSON.parse(text) as Record<string, string>).join("\n");
	const comparison = conflict
		? `<section class="task-edit-conflict" data-task-form-conflict aria-label="任务修改冲突">
			<strong>任务已在其他窗口改动，请核对两版</strong>
			<div class="draft-compare">
				<div>本页草稿<pre>${esc(fieldsForDisplay(conflict.localText))}</pre></div>
				<div>当前项目记录<pre>${esc(fieldsForDisplay(conflict.serverText))}</pre></div>
			</div>
			<button type="button" data-task-version="local" ${!input.control || input.projectReaderActive ? "disabled" : ""}>继续编辑本页稿</button>
			<button type="button" data-task-version="server" ${!input.control || input.projectReaderActive ? "disabled" : ""}>采用项目记录</button>
		</section>`
		: "";
	return `<form id="task-form" class="task-form">
		<strong>${title}${task ? ` · ${esc(taskLabel(task))}` : ""}</strong>
		${form.type === "accept" && task?.acceptance.length ? renderAcceptance(task) : ""}
		${comparison}
		<p class="hint" role="status">${!input.control ? "控制权已转移，可复制当前内容。接管后会先重新读取项目。" : input.editor?.control === "reread-required" ? "正在重新核对任务版本，暂不能保存。" : "编辑内容仅在本页保留。请先保存或复制，再刷新或切换项目。"}</p>
		<fieldset ${input.projectSaving ? "disabled" : ""}>${fields}</fieldset>
		<div class="task-actions">
			<button type="submit" class="primary" ${writeDisabled ? "disabled" : ""}>${form.type === "accept" ? "确认验收" : form.type === "cancel" ? "确认取消" : "保存"}</button>
			<button type="button" id="cancel-task-form" ${input.projectSaving ? "disabled" : ""}>取消</button>
		</div>
	</form>`;
}

export function taskPageOf(
	input: Pick<TaskViewInput, "form" | "formProjectId" | "projectId" | "selectedTaskId">,
): "list" | "detail" | "edit" {
	if (input.form && input.formProjectId === input.projectId) return "edit";
	return input.selectedTaskId ? "detail" : "list";
}

export function renderTaskPanelHeading(input: TaskViewInput): WorkbenchPanelHeader {
	const archived = input.project?.tasks.filter(task => task.archivedAt !== undefined).length ?? 0;
	const archive = archived
		? `<button type="button" id="toggle-archived-tasks" aria-expanded="${input.showArchived}">${input.showArchived ? "隐藏归档" : "显示归档"} (${archived})</button>`
		: "";
	const page = taskPageOf(input);
	return {
		title: "任务",
		primary: `<button type="button" class="primary" id="create-task" ${taskWriteDisabled(input) ? "disabled" : ""}>＋ 新任务</button>`,
		more: `${`<button type="button" id="reload-project" ${!input.canRead || input.projectReaderActive || input.projectSaving ? "disabled" : ""}>重新读取</button>`}${archive}`,
		back:
			input.selectedTaskId || page === "edit"
				? { id: "all-tasks", label: page === "edit" ? "返回任务" : "返回全部任务" }
				: undefined,
	};
}

export function renderTaskPanel(input: TaskViewInput): string {
	const tasks = orderedProjectTasks(input.project);
	const archived = (input.project?.tasks ?? [])
		.filter(task => task.archivedAt !== undefined)
		.sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0));
	const selected = input.project?.tasks.find(task => task.id === input.selectedTaskId);
	const nextStep = projectNextStep(tasks);
	const busy = input.projectSaving ? '<p role="status" class="task-meta">正在保存任务…</p>' : "";
	const feedback = input.projectFeedback
		? `<p role="${input.projectFeedback.error ? "alert" : "status"}" class="task-meta">${esc(input.projectFeedback.text)}</p>`
		: "";
	const notice = input.routeNotice
		? `<p class="notice notice-warning" role="status" data-task-route-notice>${esc(input.routeNotice)}</p>`
		: "";
	const inbox = buildTaskInbox(tasks, input.project?.runs ?? [], input.liveTargets ?? []);
	const groups = groupProjectTasks(tasks, undefined, inbox);
	const filters = [{ id: "all", label: "全部任务", tasks }, ...groups];
	const filter = filters.find(group => group.id === input.filter)?.id ?? "all";
	const navigation = `<nav class="task-filters" aria-label="任务筛选">
		${filters
			.map(
				group => `<button type="button" data-task-filter-by="${group.id}" aria-pressed="${!input.showArchived && group.id === filter}">
			<span>${group.label}</span><span>${group.tasks.length}</span></button>`,
			)
			.join("")}
	</nav>`;
	const list = `${nextStep && !selected ? `<p class="panel-note project-next-step"><strong>下一步</strong> ${esc(nextStep)}</p>` : ""}
		${tasks.length ? renderTaskGroups(tasks, { ...input, filter, inbox }) : '<p class="empty">还没有项目任务。</p>'}
		${
			input.showArchived && archived.length
				? `<section data-task-group="archived" class="task-group task-archive">
					<h3>已归档 ${archived.length}</h3>
					<p class="hint">归档只是从日常列表隐藏，不会停止仍在运行的会话；恢复不会自动派单，原阶段、依据和关联都会保留。</p>
					${taskList(archived, false, input)}
				</section>`
				: ""
		}`;
	const detail = selected
		? taskList([selected], true, input)
		: '<p class="empty">从列表选择任务，查看要求、会话和验收记录。</p>';
	const layout = input.layout ?? "single";
	const page = taskPageOf(input);
	const split = layout === "two" || layout === "three";
	return `${notice}${renderFragmentFeedback(input)}${busy}${feedback}
		<div class="task-board" data-task-layout="${layout}">
			${page === "list" || split ? `${navigation}<div class="task-list-pane" aria-label="项目任务列表">${list}</div>` : ""}
			${page !== "list" || split ? `<div class="task-detail-pane" aria-label="任务详情">${page === "edit" ? renderTaskForm(input) : detail}</div>` : ""}
		</div>`;
}
