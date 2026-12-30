import { emptyProject } from "./project";
import { reviseCriteria } from "./acceptance";
import { parseSnapshot, type ProjectStoreIO, type ProjectStoreLocation } from "./store";
import { ProjectStorageError, type ProjectSnapshot } from "./types";
import { parseRuns, type ProjectRun } from "./runs";

export interface RunSnapshot extends Omit<ProjectSnapshot, "schemaVersion"> {
	schemaVersion: 2;
	runs: ProjectRun[];
}

function checkedBoard(value: unknown, place: ProjectStoreLocation): ProjectSnapshot | RunSnapshot {
	if (!value || typeof value !== "object" || !("schemaVersion" in value)) {
		throw new ProjectStorageError("invalid", "缺少任务文件版本");
	}
	const { schemaVersion, ...body } = value;
	if (schemaVersion !== 1 && schemaVersion !== 2)
		throw new ProjectStorageError("invalid", "未知任务版本，请先升级客户端");
	if (schemaVersion === 1 && "runs" in body)
		throw new ProjectStorageError("invalid", "v1 文件包含未标明版本的执行记录");
	// Validate the common fields with the existing v1 reader, including legacy numbering.
	const board = parseSnapshot({ ...body, schemaVersion: 1 });
	if (board.projectId !== place.projectId || board.workspace !== place.storageWorkspace)
		throw new ProjectStorageError("invalid", "项目标识或工作区与存储位置不匹配");
	if (!Number.isSafeInteger(board.revision) || board.revision < 0 || board.revision === Number.MAX_SAFE_INTEGER)
		throw new ProjectStorageError("invalid", "项目版本无效");
	if (new Set(board.tasks.map(task => task.id)).size !== board.tasks.length)
		throw new ProjectStorageError("corrupt", "任务 ID 重复，无法核对执行记录");
	if (schemaVersion === 1) return board;
	return { ...board, schemaVersion, runs: parseRuns("runs" in body ? body.runs : undefined, board.tasks) };
}

export async function readRunStorage(
	place: ProjectStoreLocation,
	io: ProjectStoreIO,
): Promise<ProjectSnapshot | RunSnapshot> {
	const read = await io.readProtectedJson(place.file);
	if (read.missing) return emptyProject(place.projectId, place.workspace);
	return { ...checkedBoard(read.value, place), workspace: place.workspace };
}

/** Only for an explicitly confirmed transition after the host has checked writer compatibility. */
export async function enableRunStorage(
	place: ProjectStoreLocation,
	io: ProjectStoreIO,
	expectedRevision: number,
): Promise<RunSnapshot> {
	return io.withFileLock(place.file, async () => {
		const read = await io.readProtectedJson(place.file);
		if (read.missing) throw new ProjectStorageError("invalid", "尚无待升级的任务文件");
		const source = checkedBoard(read.value, place);
		if (source.schemaVersion === 2) return { ...source, workspace: place.workspace };
		if (source.revision !== expectedRevision)
			throw new ProjectStorageError("conflict", "项目已被其他窗口修改，请重新核对升级范围");
		const next: RunSnapshot = {
			...source,
			revision: source.revision + 1,
			schemaVersion: 2,
			runs: [],
			tasks: source.tasks.map(task => ({
				...task,
				criteriaHistory: reviseCriteria(
					[],
					task.acceptance.map(text => ({ text })),
					task.updatedAt,
				),
			})),
		};
		const backup = place.file + ".v1.bak";
		if (!(await io.exists(backup))) await io.writeAtomicJson(backup, read.value);
		const copy = await io.readProtectedJson(backup);
		if (copy.missing || JSON.stringify(copy.value) !== JSON.stringify(read.value))
			throw new ProjectStorageError("corrupt", "原始 v1 备份与项目不一致，已保留两份文件", {
				preservedPath: backup,
			});
		await io.writeAtomicJson(place.file, next);
		return { ...next, workspace: place.workspace };
	});
}
