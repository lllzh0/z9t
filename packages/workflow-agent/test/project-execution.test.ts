import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectExecution } from "../src/project/execution";
import { ProjectStore } from "../src/project/store";

test("concurrent receipts across clients persist once, survive restart and keep old clients from dropping run history", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "execution-fixture-"));
	try {
		const workspace = path.join(root, "workspace");
		const home = path.join(root, "home");
		await fs.mkdir(workspace);
		const store = await ProjectStore.open(home, workspace);
		const board = await store.apply({ type: "create", title: "断线恢复" }, 0);
		const taskId = board.tasks[0].id;
		const session = { presetId: "fixture", sessionId: "isolated" };
		const linked = await store.apply({ type: "startSession", taskId, session }, board.revision);
		const left = await ProjectExecution.open(home, workspace);
		const right = await ProjectExecution.open(home, workspace);
		const prepare = {
			type: "prepare" as const,
			eventId: "prepare",
			sequence: 1,
			at: Date.now(),
			role: "implementation" as const,
			session,
			criteriaVersion: null,
		};
		await expect(left.recordRunEvent(taskId, "r1", prepare, linked.revision)).rejects.toThrow("升级");
		expect(await store.read()).toEqual(linked);
		const upgraded = await left.enable(linked.revision, { confirmed: true, compatibleWriters: true });
		const initial = await left.recordRunEvent(taskId, "r1", prepare, upgraded.revision);
		const restarted = await ProjectExecution.open(home, workspace);
		expect(await restarted.reconcile(taskId, "r1")).toMatchObject({ kind: "unverified", session });
		expect(await restarted.read()).toEqual(initial);
		const receipt = { type: "accepted" as const, eventId: "ack", sequence: 2, at: prepare.at + 3 };
		const proof = { projectId: initial.projectId, taskId, requestId: "r1", session, event: receipt };
		expect(
			await restarted.reconcile(taskId, "r1", { ...proof, session: { ...session, sessionId: "unrelated" } }),
		).toMatchObject({ kind: "unverified" });
		expect(await restarted.read()).toEqual(initial);
		const accept = (client: ProjectExecution) => client.recordRunEvent(taskId, "r1", receipt, initial.revision);
		const [first, retry] = await Promise.all([accept(left), accept(right)]);
		expect(first).toEqual(retry);
		expect(first.revision).toBe(initial.revision + 1);
		let deletions = 0;
		const remove = async () => {
			deletions++;
		};
		const savedFile = JSON.parse(await Bun.file(store.file).text()) as typeof first;
		// The ordinary session link may already be gone when an older run is still referenced.
		await Bun.write(
			store.file,
			JSON.stringify({ ...savedFile, tasks: savedFile.tasks.map(task => ({ ...task, sessions: [] })) }),
		);
		await expect(store.withSessionDeletionGuard(session, remove)).rejects.toThrow("执行记录");
		expect(deletions).toBe(0);
		await store.withSessionDeletionGuard({ ...session, presetId: "another" }, remove);
		expect(deletions).toBe(1);
		await Bun.write(store.file, JSON.stringify(savedFile));
		const reopened = await ProjectExecution.open(home, workspace);
		expect(await reopened.read()).toEqual(first);
		expect(first.runs).toHaveLength(1);
		expect(await reopened.reconcile(taskId, "r1", proof)).toMatchObject({ kind: "verified", run: first.runs[0] });
		expect(await reopened.read()).toEqual(first);
		const retryPrepare = { ...prepare, at: prepare.at + 5, eventId: "prepare-new" };
		const pending = await left.recordRunEvent(taskId, "r2", retryPrepare, first.revision);
		const recovered = await reopened.reconcile(taskId, "r2", {
			...proof,
			requestId: "r2",
			event: { ...receipt, at: retryPrepare.at + 1 },
		});
		expect(recovered).toMatchObject({ kind: "verified", run: { state: "running", requestId: "r2" } });
		const final = await right.read();
		expect(final.revision).toBe(pending.revision + 1);
		expect(first.tasks[0].stage).toBe("active");
		await expect(store.apply({ type: "create", title: "旧版命令" }, first.revision)).rejects.toThrow("schemaVersion");
		expect(await reopened.read()).toEqual(final);
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});
