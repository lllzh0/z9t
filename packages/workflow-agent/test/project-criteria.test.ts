import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectExecution } from "../src/project/execution";
import { ProjectStore } from "../src/project/store";
import { workspaceVersion } from "../src/project/version";

test("changing a condition while its execution is open keeps results and an older manual sign-off on their tested version", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "criteria-regression-"));
	try {
		const home = path.join(root, "home"),
			workspace = path.join(root, "workspace");
		await fs.mkdir(workspace);
		await Bun.write(path.join(workspace, "original.txt"), "first");
		const store = await ProjectStore.open(home, workspace);
		const board = await store.apply({ type: "create", title: "相同标题", acceptance: ["输入", "输入"] }, 0);
		const taskId = board.tasks[0].id;
		const session = { presetId: "fixture", sessionId: "criteria" };
		const linked = await store.apply({ type: "startSession", taskId, session }, board.revision);
		const client = await ProjectExecution.open(home, workspace);
		const upgraded = await client.enable(linked.revision, { confirmed: true, compatibleWriters: true });
		const conditions = upgraded.tasks[0].criteriaHistory![0].items;
		expect(conditions[0].id).not.toEqual(conditions[1].id);
		const input = {
			projectId: upgraded.projectId,
			session,
			taskId,
			requestId: "first",
			expectedRevision: upgraded.revision,
			text: "fixture",
			confirmed: true,
			delivery: "direct" as const,
			role: "implementation" as const,
			criteriaVersion: 1,
		};
		await client.submitOnce(input, async () => ({ admitted: true }));
		const initial = await client.read();
		if (initial.schemaVersion !== 2) throw new Error("执行信息丢失");
		const runId = initial.runs[0].runId;
		const scope = { taskId, runId, criteriaVersion: 1 };
		const signOff = { runId, confirmed: true as const, criteriaVersion: 1, exceptions: [] };
		const evidence = { kind: "user" as const, summary: "人工验收" };
		const revisionRef = await workspaceVersion(workspace);
		const opening = await store.saveCheck(
			{ ...scope, criterionIds: [conditions[0].id], verdict: "pass", summary: "检查第一项" },
			initial.revision,
			revisionRef,
		);
		await expect(
			store.editBoard({ type: "accept", taskId, evidence, signOff }, opening.revision, revisionRef),
		).rejects.toThrow("例外");
		const verified = await store.editBoard(
			{
				type: "accept",
				taskId,
				evidence,
				signOff: { ...signOff, exceptions: [{ criterionId: conditions[1].id, reason: "第二项手动接受风险" }] },
			},
			opening.revision,
			revisionRef,
		);
		expect(verified.tasks[0].acceptances?.at(-1)?.review?.conditions.map(item => item.state)).toEqual([
			"pass",
			"untested",
		]);
		const reopened = await store.editBoard({ type: "reopen", taskId }, verified.revision);
		const renamed = await store.editBoard({ type: "update", taskId, title: "用例改名" }, reopened.revision);
		expect(renamed.tasks[0].criteriaHistory).toHaveLength(1);
		const changed = await store.editBoard(
			{ type: "update", taskId, acceptance: ["输入", "输入", "补一项"] },
			renamed.revision,
		);
		expect(changed.tasks[0].criteriaHistory).toHaveLength(2);
		expect(changed.tasks[0].acceptances).toEqual(verified.tasks[0].acceptances);
		await expect(
			store.editBoard({ type: "accept", taskId, evidence, signOff }, changed.revision, revisionRef),
		).rejects.toThrow("版本");
		const recalled = await client.read();
		expect(recalled.tasks[0].checks).toHaveLength(1);
		expect(recalled.tasks[0].acceptances?.at(-1)?.review?.criteriaVersion).toBe(1);
		await Bun.write(path.join(workspace, "original.txt"), "other");
		expect(await workspaceVersion(workspace)).not.toEqual(revisionRef);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
