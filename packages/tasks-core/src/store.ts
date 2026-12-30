import { applyProjectCommand, emptyProject, isProjectFragment, parseTaskNextStep } from "./project";
import {
	MAX_TASK_FRAGMENTS,
	PROJECT_SCHEMA_VERSION,
	ProjectStorageError,
	type ProjectCommand,
	type ProjectSnapshot,
	type ProjectTask,
} from "./types";

export const PROJECT_FILE = "project.json";

export interface ProjectJsonReadResult {
	readonly value: unknown;
	readonly missing: boolean;
}

/** Host-provided persistence primitives; the core never touches the filesystem directly. */
export interface ProjectStoreIO {
	ensureDirectory(dir: string): Promise<void>;
	exists(file: string): Promise<boolean>;
	withFileLock<T>(file: string, run: () => Promise<T>): Promise<T>;
	readProtectedJson(file: string): Promise<ProjectJsonReadResult>;
	writeAtomicJson(file: string, value: unknown): Promise<void>;
}

export interface ProjectStoreLocation {
	readonly projectId: string;
	readonly dir: string;
	readonly file: string;
	readonly workspace: string;
	readonly storageWorkspace: string;
}

function isAcceptance(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const record = value as {
		version?: unknown;
		at?: unknown;
		criteria?: unknown;
		evidence?: unknown;
		legacy?: unknown;
		atUnknown?: unknown;
	};
	return (
		Number.isSafeInteger(record.version) &&
		(record.version as number) >= 1 &&
		typeof record.at === "number" &&
		Number.isFinite(record.at) &&
		Array.isArray(record.criteria) &&
		record.criteria.every(item => typeof item === "string") &&
		typeof record.evidence === "string" &&
		record.evidence.length > 0 &&
		(record.legacy === undefined || typeof record.legacy === "boolean") &&
		(record.atUnknown === undefined || typeof record.atUnknown === "boolean")
	);
}

function isCancellation(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	const record = value as { reason?: unknown; at?: unknown };
	return (
		typeof record.reason === "string" &&
		record.reason.trim().length > 0 &&
		typeof record.at === "number" &&
		Number.isFinite(record.at)
	);
}

function isCancellationHistoryEntry(value: unknown): boolean {
	if (!isCancellation(value)) return false;
	const record = value as { reopenedAt?: unknown };
	return (
		record.reopenedAt === undefined || (typeof record.reopenedAt === "number" && Number.isFinite(record.reopenedAt))
	);
}

export function parseTask(value: unknown, index: number): ProjectTask {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务结构无效`);
	const task = value as Partial<ProjectTask>;
	if (typeof task.id !== "string" || !task.id || typeof task.title !== "string" || !task.title)
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务缺少 id 或标题`);
	if (task.stage !== "queued" && task.stage !== "active" && task.stage !== "review" && task.stage !== "done")
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务阶段无效`);
	if (!Array.isArray(task.acceptance) || !task.acceptance.every(item => typeof item === "string"))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务验收条件无效`);
	if (!Array.isArray(task.evidence) || !Array.isArray(task.sessions))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务记录无效`);
	if (typeof task.focus !== "boolean" || typeof task.createdAt !== "number" || typeof task.updatedAt !== "number")
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务字段无效`);
	if (task.number !== undefined && (!Number.isSafeInteger(task.number) || task.number < 1))
		throw new ProjectStorageError("corrupt", `任务 ${index + 1} 的编号无效`);
	if (
		task.fragments !== undefined &&
		(!Array.isArray(task.fragments) ||
			task.fragments.length > MAX_TASK_FRAGMENTS ||
			!task.fragments.every(isProjectFragment))
	)
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务片段无效`);
	if (task.nextStep !== undefined) parseTaskNextStep(task.nextStep);
	if (task.acceptances !== undefined && (!Array.isArray(task.acceptances) || !task.acceptances.every(isAcceptance)))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务验收记录无效`);
	if (task.acceptances !== undefined) {
		const versions = new Set<number>();
		for (const record of task.acceptances) {
			if (versions.has(record.version))
				throw new ProjectStorageError("corrupt", `项目文件第 ${index + 1} 个任务验收版本重复`);
			versions.add(record.version);
		}
	}
	if (task.cancelled !== undefined && !isCancellation(task.cancelled))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务取消记录无效`);
	if (
		task.cancellationHistory !== undefined &&
		(!Array.isArray(task.cancellationHistory) || !task.cancellationHistory.every(isCancellationHistoryEntry))
	)
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务取消历史无效`);
	if (task.archivedAt !== undefined && (typeof task.archivedAt !== "number" || !Number.isFinite(task.archivedAt)))
		throw new ProjectStorageError("invalid", `项目文件第 ${index + 1} 个任务归档时间无效`);
	return {
		...(task as ProjectTask),
		focus: task.stage !== "done" && !task.cancelled && task.archivedAt === undefined && task.focus,
	};
}

export function parseSnapshot(value: unknown): ProjectSnapshot {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new ProjectStorageError("invalid", "项目文件结构无效");
	const record = value as Partial<ProjectSnapshot>;
	if (record.schemaVersion !== PROJECT_SCHEMA_VERSION)
		throw new ProjectStorageError("invalid", "项目文件 schemaVersion 不受支持");
	if (typeof record.projectId !== "string" || typeof record.workspace !== "string")
		throw new ProjectStorageError("invalid", "项目文件缺少工作区身份");
	if (typeof record.revision !== "number" || !Array.isArray(record.tasks))
		throw new ProjectStorageError("invalid", "项目文件缺少 revision 或 tasks");
	const tasks = record.tasks.map((task, index) => parseTask(task, index));
	const numbers = new Set<number>();
	for (const { number } of tasks) {
		if (number === undefined) continue;
		if (numbers.has(number)) throw new ProjectStorageError("corrupt", "项目任务编号重复");
		numbers.add(number);
	}
	let next = 1;
	for (const task of tasks) {
		if (task.number !== undefined) continue;
		while (numbers.has(next)) next++;
		task.number = next++;
	}
	return { ...(record as ProjectSnapshot), tasks };
}

export class ProjectStore {
	readonly #location: ProjectStoreLocation;
	readonly #io: ProjectStoreIO;

	constructor(location: ProjectStoreLocation, io: ProjectStoreIO) {
		this.#location = location;
		this.#io = io;
	}

	get projectId(): string {
		return this.#location.projectId;
	}

	get dir(): string {
		return this.#location.dir;
	}

	get file(): string {
		return this.#location.file;
	}

	/** Distinguishes "no project file yet" from an existing board with no tasks. */
	async exists(): Promise<boolean> {
		return this.#io.exists(this.#location.file);
	}

	async #readFile(): Promise<ProjectSnapshot> {
		const read = await this.#io.readProtectedJson(this.#location.file);
		if (read.missing) return emptyProject(this.#location.projectId, this.#location.workspace);
		const snapshot = parseSnapshot(read.value);
		if (snapshot.projectId !== this.#location.projectId)
			throw new ProjectStorageError("invalid", "项目文件的项目身份与当前工作区不匹配");
		if (snapshot.workspace !== this.#location.storageWorkspace)
			throw new ProjectStorageError("invalid", "项目文件的工作区路径与存储位置不匹配");
		if (this.#location.workspace === this.#location.storageWorkspace) return snapshot;
		return { ...snapshot, workspace: this.#location.workspace };
	}

	async read(): Promise<ProjectSnapshot> {
		return this.#readFile();
	}

	/** Keep decisions based on session references atomic with concurrent task edits. */
	async withLockedSnapshot<T>(use: (snapshot: ProjectSnapshot) => Promise<T>): Promise<T> {
		await this.#io.ensureDirectory(this.#location.dir);
		return this.#io.withFileLock(this.#location.file, async () => use(await this.#readFile()));
	}

	/** Applies a user command under the file lock; a stale revision never overwrites another page. */
	async apply(
		command: ProjectCommand | (() => Promise<ProjectCommand>),
		expectedRevision: number,
	): Promise<ProjectSnapshot> {
		return this.withLockedSnapshot(async current => {
			if (current.revision !== expectedRevision)
				throw new ProjectStorageError("conflict", "项目已被其他窗口修改", { current });
			const resolved = typeof command === "function" ? await command() : command;
			const next = applyProjectCommand(current, resolved);
			if (next !== current) {
				if (next.projectId !== this.#location.projectId)
					throw new ProjectStorageError("invalid", "不能把其他项目的快照写入当前项目");
				if (next.schemaVersion !== PROJECT_SCHEMA_VERSION)
					throw new ProjectStorageError("invalid", "项目文件 schemaVersion 不受支持");
				await this.#io.writeAtomicJson(
					this.#location.file,
					this.#location.workspace === this.#location.storageWorkspace
						? next
						: { ...next, workspace: this.#location.storageWorkspace },
				);
			}
			return next;
		});
	}
}
