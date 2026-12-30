import { ProjectStore } from "../src/project/store";
import { ProjectStorageError } from "../src/project/types";

interface FixtureInput {
	home: string;
	cwd: string;
	taskId: string;
	title: string;
	expectedRevision: number;
	readyFile: string;
	releaseFile: string;
	resultFile: string;
}

const input = JSON.parse(process.argv[2] ?? "{}") as FixtureInput;

async function waitForFile(file: string): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() > deadline) throw new Error(`barrier timed out: ${file}`);
		await Bun.sleep(5);
	}
}

const store = await ProjectStore.open(input.home, input.cwd);
await Bun.write(input.readyFile, "ready");
await waitForFile(input.releaseFile);

try {
	const snapshot = await store.apply(
		{ type: "update", taskId: input.taskId, title: input.title },
		input.expectedRevision,
	);
	const task = snapshot.tasks.find(item => item.id === input.taskId);
	await Bun.write(
		input.resultFile,
		JSON.stringify({
			ok: true,
			revision: snapshot.revision,
			title: task?.title,
		}),
	);
} catch (error) {
	const failure = error instanceof ProjectStorageError ? error : undefined;
	const current = failure?.current && "tasks" in failure.current ? failure.current : undefined;
	await Bun.write(
		input.resultFile,
		JSON.stringify({
			ok: false,
			error: {
				name: error instanceof Error ? error.name : "Error",
				message: error instanceof Error ? error.message : String(error),
				code: failure?.code,
				currentRevision: current?.revision,
				currentTitle: current?.tasks.find(item => item.id === input.taskId)?.title,
			},
		}),
	);
}
