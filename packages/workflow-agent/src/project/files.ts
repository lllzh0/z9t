import * as fs from "node:fs/promises";
import * as path from "node:path";
import { withFileLock } from "@oh-my-pi/pi-utils";
import { ProjectStorageError, type ProjectStoreIO } from "@z9t/tasks-core";
import { atomicJson, digest } from "../storage";

export interface SafeReadResult {
	value: unknown;
	missing: boolean;
}

/**
 * Reads a JSON document without ever deleting or overwriting a broken file:
 * a parse failure copies the original to `<name>.corrupt-<stamp>.json` and
 * surfaces the preserved path so the UI can offer a recovery entry.
 */
export async function readJsonDocument(file: string): Promise<SafeReadResult> {
	const text = await Bun.file(file)
		.text()
		.catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
	if (text === undefined) return { value: undefined, missing: true };
	try {
		return { value: JSON.parse(text), missing: false };
	} catch {
		// One preserved copy per distinct corrupt content: repeated reads (or a
		// blocked write) must not litter the directory with duplicates.
		const preserved = `${file}.corrupt-${digest(text).slice(0, 12)}.json`;
		await fs.copyFile(file, preserved).catch(() => {});
		throw new ProjectCorruptFileError(file, preserved);
	}
}

export class ProjectCorruptFileError extends Error {
	readonly file: string;
	readonly preservedPath: string;

	constructor(file: string, preservedPath: string) {
		super(`项目文件损坏且已保留原件：${path.basename(file)}`);
		this.name = "ProjectCorruptFileError";
		this.file = file;
		this.preservedPath = preservedPath;
	}
}

export async function writeJsonDocument(file: string, value: unknown): Promise<void> {
	// A Windows reader can briefly deny rename while requesting a snapshot.
	// Retry only this already-computed value while the caller still owns the
	// project lock. No command or admission callback is executed twice.
	for (let attempt = 0; ; attempt++) {
		try {
			await atomicJson(file, value);
			return;
		} catch (error) {
			if (
				process.platform !== "win32" ||
				attempt >= 5 ||
				!(error instanceof Error) ||
				!("code" in error) ||
				!["EPERM", "EBUSY", "EACCES"].includes(String(error.code)) ||
				!("syscall" in error) ||
				error.syscall !== "rename"
			)
				throw error;
			await Bun.sleep(15 * 2 ** attempt);
		}
	}
}

/** Host persistence adapter for the pure task store: lock, protected read and atomic write. */
export const projectStoreIO: ProjectStoreIO = {
	async ensureDirectory(dir: string): Promise<void> {
		await fs.mkdir(dir, { recursive: true });
	},
	exists(file: string): Promise<boolean> {
		return Bun.file(file).exists();
	},
	withFileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
		return withFileLock(file, run);
	},
	async readProtectedJson(file: string): Promise<SafeReadResult> {
		try {
			return await readJsonDocument(file);
		} catch (error) {
			if (error instanceof ProjectCorruptFileError)
				throw new ProjectStorageError("corrupt", error.message, { preservedPath: error.preservedPath });
			throw error;
		}
	},
	writeAtomicJson(file: string, value: unknown): Promise<void> {
		return writeJsonDocument(file, value);
	},
};
