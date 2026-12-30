import { expect, test } from "bun:test";
import { emptyProject, applyProjectCommand, reviseCriteria, type ProjectRun } from "../src";
import { buildTaskInbox, openReview, closeReview, prepareRework, type ReviewFinding } from "../src/review";
const board = applyProjectCommand(emptyProject("work", "/fixture"), { type: "create", title: "核对页面" });
const session = { presetId: "example", sessionId: "input" };
const task = {
	...board.tasks[0],
	criteriaHistory: reviseCriteria(
		[],
		Array.from({ length: 13 }, (_, i) => ({ text: "验收条款" + i })),
		0,
	),
};
const run: ProjectRun = {
	runId: "run1",
	taskId: task.id,
	requestId: "request",
	role: "implementation",
	session,
	criteriaVersion: 1,
	state: "finished",
	preparedAt: 1,
	startedAt: 2,
	endedAt: 3,
	sequence: 3,
	eventIds: ["p", "a", "complete"],
};
const basis = { kind: "commit" as const, commit: "tested" };
const reviewer = {
	newSession: true,
	readOnlyEnforced: true,
	session: { ...session, sessionId: "external" },
	modelId: "mock",
};
test("task rows dedupe while pending approvals, questions and uncertain delivery remain separate and an unlinked approval stays global", () => {
	const request = { kind: "approval" as const, requestId: "approval-a", runId: run.runId, session, live: true };
	const result = buildTaskInbox(
		[task, { ...task, id: "blocked", waiting: { kind: "dependency", reason: "待接口" } }],
		[{ ...run, state: "unverified", startedAt: null, endedAt: null }],
		[
			request,
			{ ...request, requestId: "approval-b", kind: "answer" },
			{ ...request, requestId: "foreign", session: { ...session, sessionId: "else" } },
			{ ...request, requestId: "expired", live: false },
		],
	);
	expect(result.items).toHaveLength(1);
	expect(result.items[0].targets.map(t => t.id).sort()).toEqual(["approval-a", "approval-b", "request"]);
	expect(result.host.map(t => t.requestId)).toEqual(["foreign"]);
	expect(result.dependencies.map(t => t.id)).toEqual(["blocked"]);
});
test("C-06 independent review rejects recycled, write-capable and same source sessions", () => {
	for (const actor of [
		{ ...reviewer, newSession: false },
		{ ...reviewer, session },
		{ ...reviewer, readOnlyEnforced: false },
	])
		expect(() => openReview(task, run, actor, basis)).toThrow();
});
test("C-07 thirteen criteria, three old failures, two new observations, one separate assignment and a stale revision", () => {
	const round = openReview(task, run, reviewer, basis);
	const findings: ReviewFinding[] = Array.from({ length: 5 }, (_, i) => ({
		id: "F" + i,
		kind: i < 3 ? "existing" : "new",
		criterionIds: i < 3 ? [task.criteriaHistory[0].items[i].id] : [],
		scope: "文件 " + i,
		reproduction: "调窄到 390px",
		expected: "可以保存",
		actual: "按钮遮挡",
		evidence: "截图 " + i,
		suggestion: "换行",
	}));
	const review = closeReview(round, findings, "changes", 10);
	const selected = prepareRework(
		review,
		{
			findings: ["F0", "F1", "F2"],
			discoveries: [
				{ findingId: "F3", action: "separate" },
				{ findingId: "F4", action: "pending" },
			],
		},
		basis,
	);
	expect(selected.selected.map(item => item.id)).toEqual(["F0", "F1", "F2"]);
	expect(selected.separate.map(item => item.id)).toEqual(["F3"]);
	expect(selected.pending.map(item => item.id)).toEqual(["F4"]);
	expect(review.findings).toHaveLength(5);
	expect(prepareRework(review, { findings: ["F2"], discoveries: [] }, { ...basis, commit: "edited" }).stale).toBe(
		true,
	);
	expect(() => closeReview(round, findings, "pass", 13)).toThrow();
	expect(() => prepareRework(review, { findings: ["F3"], discoveries: [] }, basis)).toThrow();
});
