import {
	ProjectStorageError,
	type ProjectJsonReadResult,
	type ProjectStoreIO,
	type ProjectStoreLocation,
} from "../src";

export class MemoryIO implements ProjectStoreIO {
	readonly files = new Map<string, string>();
	readonly dirs = new Set<string>();
	readonly writes: string[] = [];
	failWrites: Error | undefined;
	readonly #locks = new Map<string, Promise<void>>();

	async ensureDirectory(dir: string): Promise<void> {
		this.dirs.add(dir);
	}

	async exists(file: string): Promise<boolean> {
		return this.files.has(file);
	}

	async withFileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
		const previous = this.#locks.get(file) ?? Promise.resolve();
		const gate = Promise.withResolvers<void>();
		const current = previous.then(() => gate.promise);
		this.#locks.set(file, current);
		await previous;
		try {
			return await run();
		} finally {
			gate.resolve();
			if (this.#locks.get(file) === current) this.#locks.delete(file);
		}
	}

	async readProtectedJson(file: string): Promise<ProjectJsonReadResult> {
		const text = this.files.get(file);
		if (text === undefined) return { missing: true, value: undefined };
		try {
			return { missing: false, value: JSON.parse(text) };
		} catch {
			throw new ProjectStorageError("corrupt", "项目文件损坏且已保留原件", {
				preservedPath: `${file}.corrupt-test.json`,
			});
		}
	}

	async writeAtomicJson(file: string, value: unknown): Promise<void> {
		this.writes.push(file);
		if (this.failWrites) {
			const error = this.failWrites;
			this.failWrites = undefined;
			throw error;
		}
		this.files.set(file, JSON.stringify(value));
	}
}

export function location(overrides: Partial<ProjectStoreLocation> = {}): ProjectStoreLocation {
	return {
		projectId: "project-a",
		dir: "/data/projects/project-a",
		file: "/data/projects/project-a/project.json",
		workspace: "/workspace",
		storageWorkspace: "/workspace",
		...overrides,
	};
}
