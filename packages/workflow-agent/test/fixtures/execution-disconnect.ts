import * as path from "node:path";
import { ProjectExecution } from "../../src/project/execution";

// This is an isolated executor, started by project-execution-recovery.test.ts.
// Its only observable external effect is an append in the test workspace.
const [root, taskId, projectId, revision, proof] = process.argv.slice(2);
const runtime = await ProjectExecution.open(path.join(root, "home"), path.join(root, "workspace"));
const session = { presetId: "local", sessionId: "fixture" };
await runtime.submitOnce(
	{
		projectId,
		taskId,
		session,
		expectedRevision: Number(revision),
		requestId: "original-request",
		text: "执行隔离检查",
		confirmed: true,
		delivery: "direct",
		role: "implementation",
		criteriaVersion: null,
	},
	async ({ requestId }) => {
		const prepared = await runtime.read();
		if (prepared.schemaVersion !== 2 || prepared.runs.length !== 1 || prepared.runs[0].state !== "preparing")
			throw new Error("宿主调用前缺少持久化准备记录");
		const receipt = {
			projectId,
			taskId,
			requestId,
			session,
			event: { type: "accepted", eventId: "executor-ack", sequence: 2, at: Date.now() },
		};
		await Bun.write(path.join(root, "received.json"), JSON.stringify([requestId]));
		if (proof === "receipt") await Bun.write(path.join(root, "executor.json"), JSON.stringify(receipt));
		// Simulate host exit before the acknowledgement can reach project storage.
		process.exit(73);
	},
);
