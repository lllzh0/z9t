import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectExecution } from "../src/project/execution";
import { ProjectStore } from "../src/project/store";
import { implementationSession } from "@z9t/tasks-core";
import { prepareProjectBrief } from "../src/project/brief";
import type { RunState } from "../src/runtime/state";
import { dispatchTask } from "../src/project/dispatch";
import { workspaceVersion } from "../src/project/version";

test("a fresh review has its own receipt and cannot replace the author, sign off, or accept a stale rework scope", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "review-board-"));
	try {
		const home = path.join(root, "home"),
			workspace = path.join(root, "workspace");
		await fs.mkdir(workspace);
		await Bun.write(path.join(workspace, "file.txt"), "baseline");
		const store = await ProjectStore.open(home, workspace);
		const initial = await store.apply(
			{
				type: "create",
				title: "独立复审",
				acceptance: Array.from({ length: 13 }, (_, index) => "导出条件 " + (index + 1)),
			},
			0,
		);
		const taskId = initial.tasks[0].id;
		const author = { presetId: "demo", sessionId: "author" };
		const reviewer = { presetId: "demo", sessionId: "new-review" };
		const linked = await store.apply({ type: "startSession", taskId, session: author }, initial.revision);
		const client = await ProjectExecution.open(home, workspace);
		const enabled = await client.enable(linked.revision, { confirmed: true, compatibleWriters: true });
		const message = {
			home,
			workspace,
			session: author,
			text: "任务说明",
			modelId: "local",
			intent: { projectId: enabled.projectId, taskId, expectedRevision: enabled.revision, requestId: "build" },
		};
		let calls = 0;
		const model = async () => {
			calls++;
			return { admitted: true };
		};
		await dispatchTask(message, model);
		const running = await client.read();
		if (running.schemaVersion !== 2) throw new Error("缺少执行表");
		const run = running.runs[0];
		const stopped = await client.finishObservedTurn(run, "finished");
		const ref = await workspaceVersion(workspace);
		const trial = await store.beginReview(
			taskId,
			run.runId,
			{ ...reviewer, sessionId: "preview-cancelled" },
			"local",
			ref,
			stopped.revision,
		);
		const unused = trial.tasks[0].reviews![0];
		await expect(store.finishReview(taskId, unused.reviewId, [], "pass", trial.revision, ref)).rejects.toThrow();
		await expect(
			store.editBoard(
				{ type: "accept", taskId, evidence: { kind: "user", summary: "独立复审仍然开放" } },
				trial.revision,
				ref,
			),
		).rejects.toThrow("结束独立复审");
		const skipped = await store.finishReview(taskId, unused.reviewId, [], "unknown", trial.revision, ref);
		expect(skipped.runs).toHaveLength(1);
		expect(calls).toBe(1);
		const withReview = await store.beginReview(taskId, run.runId, reviewer, "local", ref, skipped.revision);
		const scope = withReview.tasks[0].reviews!.at(-1)!;
		expect(scope.sameModel).toBe(true);
		expect(implementationSession(withReview.tasks[0])).toMatchObject(author);
		const reviewMessage = {
			...message,
			session: reviewer,
			intent: { ...message.intent, expectedRevision: withReview.revision, requestId: "inspect" },
		};
		await expect(dispatchTask(reviewMessage, model)).rejects.toThrow("只读");
		expect(calls).toBe(1);
		await dispatchTask({ ...reviewMessage, readOnly: true }, model);
		const inspecting = await client.read();
		if (inspecting.schemaVersion !== 2) throw new Error("缺少复审执行");
		expect(inspecting.runs.map(item => item.role)).toEqual(["implementation", "review"]);
		expect(calls).toBe(2);
		const reviewed = await client.finishObservedTurn(inspecting.runs[1], "finished");
		const item = {
			id: "r1",
			kind: "existing" as const,
			criterionIds: scope.criteriaIds,
			scope: "导出",
			reproduction: "空输入",
			expected: "文件",
			actual: "空白",
			evidence: "复现记录",
			suggestion: "修正导出",
		};
		const findings = Array.from({ length: 5 }, (_, index) => ({
			...item,
			id: "r" + (index + 1),
			scope: "导出范围 " + index,
			kind: index < 3 ? ("existing" as const) : ("new" as const),
			criterionIds: index < 3 ? [scope.criteriaIds[index]] : [],
		}));
		const saved = await store.finishReview(taskId, scope.reviewId, findings, "changes", reviewed.revision, ref);
		expect(saved.tasks[0].acceptances ?? []).toEqual([]);
		await expect(store.finishReview(taskId, scope.reviewId, [], "pass", saved.revision, ref)).rejects.toThrow();
		const selection = {
			findings: ["r1", "r2", "r3"],
			discoveries: [
				{ findingId: "r4", action: "separate" as const },
				{ findingId: "r5", action: "pending" as const },
			],
		};
		await expect(
			store.planRework(taskId, scope.reviewId, selection, saved.revision, { kind: "unknown" }),
		).rejects.toThrow();
		const ready = await store.planRework(taskId, scope.reviewId, selection, saved.revision, ref);
		expect(ready.tasks[0].stage).toBe("queued");
		expect(implementationSession(ready.tasks[0])).toMatchObject(author);
		expect(ready.tasks.map(task => task.title)).toEqual(["独立复审", "导出范围 3"]);
		expect(ready.tasks[0].criteriaHistory?.at(-1)?.items).toHaveLength(13);
		expect(ready.tasks[0].rework?.selection).toEqual(selection);
		expect(ready.tasks[1].criteriaHistory?.at(-1)?.version).toBe(1);
		const context = {
			home,
			cwd: workspace,
			preset: { id: author.presetId },
			models: { current: () => ({ key: "local" }) },
		} as unknown as RunState;
		const brief = () => prepareProjectBrief(context, enabled.projectId, taskId, author);
		const prepared = await brief();
		expect(prepared.text).toContain("导出范围 0");
		expect(prepared.text).toContain("导出范围 2");
		expect(prepared.text).not.toContain("导出范围 3");
		expect(prepared.text).not.toContain("导出范围 4");
		await Bun.write(path.join(workspace, "file.txt"), "sameSize");
		await expect(brief()).rejects.toThrow("核对返工范围");
		await Bun.write(path.join(workspace, "file.txt"), "baseline");
		expect((await brief()).stamp).toEqual(prepared.stamp);
		expect(calls).toBe(2);
		const retry = {
			...message,
			intent: { ...message.intent, expectedRevision: ready.revision, requestId: "rework" },
		};
		await dispatchTask(retry, model);
		const updated = await store.readBoard();
		if (updated.schemaVersion !== 2) throw new Error("缺少返工记录");
		expect(updated.runs.map(item => item.role)).toEqual(["implementation", "review", "rework"]);
		expect(updated.runs[2].rework?.selection).toEqual(selection);
		expect(updated.tasks[0].rework).toBeUndefined();
		const ended = await client.finishObservedTurn(updated.runs[2], "failed");
		const next = await store.editBoard({ type: "stage", taskId, stage: "queued" }, ended.revision);
		await Bun.write(path.join(workspace, "file.txt"), "newFiles");
		const followup = await brief();
		expect(followup.text).not.toContain("导出范围 0");
		expect(next.tasks[0].reviews).toHaveLength(2);
		expect(calls).toBe(3);
		expect(updated.tasks[0].reviews).toHaveLength(2);
		expect(updated.tasks[0].reviews?.[0]).toMatchObject({ reviewId: unused.reviewId, verdict: "unknown" });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
