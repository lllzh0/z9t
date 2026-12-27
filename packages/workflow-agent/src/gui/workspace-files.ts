import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getEditorCommand } from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import { parseCommandArgs } from "@oh-my-pi/pi-coding-agent/utils/command-args";
import { isFullyQualifiedPath } from "@oh-my-pi/pi-utils/path";
import { $which } from "@oh-my-pi/pi-utils/which";
import { contained } from "../policy/paths";

/** One page of a directory listing; large folders stay responsive and can continue. */
export const MAX_ENTRIES = 200;
/** Budget for an unfiltered page walk. */
const MAX_SCANNED_ENTRIES = 2_000;
/** A filename search may walk further before admitting the result is partial. */
const MAX_SEARCH_SCANNED_ENTRIES = 20_000;
const MAX_PREVIEW_BYTES = 64 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_RELATIVE_PATH = 4_096;
/** Enough trailing bytes to finish a UTF-8 sequence that straddles the 64 KiB window. */
const UTF8_LOOKAHEAD = 4;
const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

export interface WorkspaceFileListing {
	path: string;
	entries: { path: string; name: string; kind: "directory" | "file" }[];
	/** More entries exist after this page, or the scan limit kept some names out. */
	truncated: boolean;
	/** True when the scan budget was exhausted before the directory was walked. */
	partial: boolean;
	/** Raw directory entries examined (invalid entries included). */
	scanned: number;
	/** Number of entries that match the current query among the scanned entries. */
	total: number;
	/** Index of the first returned entry among matching entries. */
	offset: number;
	query?: string;
	nextOffset?: number;
}

export interface WorkspaceFilePreview {
	path: string;
	size: number;
	content?: string;
	/** More bytes remain after the returned range. */
	truncated: boolean;
	/** Byte offset this range starts at. */
	offset: number;
	/** Byte offset just after the returned text (UTF-8 character boundary). */
	endOffset: number;
	/** Byte offset to request next, when `truncated` is true. */
	nextOffset?: number;
	/** Why a text preview is unavailable without guessing at the file's contents. */
	reason?: "binary" | "encoding";
	/** Filesystem modification time, kept distinct from the transcript's turn diff. */
	modifiedAt: number;
	/** Controlled inline preview for supported raster images; never a remote URL. */
	image?: { mimeType: string; dataUrl: string };
	/** Why an image could not be shown, when the extension is supported but reading failed. */
	imageNote?: string;
}

export interface WorkspaceFileListOptions {
	query?: string;
	offset?: number;
	/** Test hook; the server always uses the product budgets above. */
	scanLimit?: number;
}

/** Normalize user/link-visible relative paths without allowing a step outside the workspace. */
export function normalizeWorkspacePath(input: string): string {
	let value = input.trim().replaceAll("\\", "/");
	while (value.startsWith("./")) value = value.slice(2);
	// A trailing slash names the same directory; keep an absolute leading slash
	// so `/` and `//host` remain rejected below.
	if (!value.startsWith("/")) while (value.endsWith("/")) value = value.slice(0, -1);
	return value === "." ? "" : value;
}

function validSegment(name: string): boolean {
	if (!name || name === "." || name === ".." || name.includes("\0") || /[\\\r\n]/.test(name)) return false;
	if (process.platform !== "win32") return true;
	return (
		!/[:<>"|?*]/.test(name) &&
		!/[ .]$/.test(name) &&
		!/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
	);
}

async function resolveEntry(cwd: string, rawPath: string, kind: "directory" | "file") {
	const relativePath = normalizeWorkspacePath(rawPath);
	if (!isFullyQualifiedPath(cwd)) throw new Error("无法确定当前工作区目录。");
	const root = path.resolve(cwd);
	if (
		relativePath.length > MAX_RELATIVE_PATH ||
		/^[a-z]:/i.test(relativePath) ||
		(relativePath ? !relativePath.split("/").every(validSegment) : kind !== "directory")
	) {
		throw new Error("请使用当前工作区内的相对路径。");
	}
	const target = path.join(root, relativePath);
	try {
		// Compare with the selected canonical root, even if it has since been replaced with a link.
		const info = await fs.lstat(target);
		const canonical = await fs.realpath(target);
		if (
			contained(root, canonical) &&
			canonical === target &&
			(kind === "directory" ? info.isDirectory() : info.isFile())
		) {
			return { target, info, relativePath };
		}
	} catch {
		// Keep host paths and filesystem errors out of the browser response.
	}
	throw new Error("路径不可访问。工作区文件浏览仅支持工作区内的普通文件和目录。");
}

export async function listWorkspaceFiles(
	cwd: string,
	relativePath = "",
	options: WorkspaceFileListOptions = {},
): Promise<WorkspaceFileListing> {
	const { target, info, relativePath: normalizedPath } = await resolveEntry(cwd, relativePath, "directory");
	const query = options.query?.trim().slice(0, 200) ?? "";
	const needle = query.toLocaleLowerCase();
	const matches: WorkspaceFileListing["entries"] = [];
	const requestedOffset = Number.isSafeInteger(options.offset) && (options.offset ?? 0) > 0 ? options.offset! : 0;
	// A search gets a larger budget than a page walk, but it remains bounded and
	// reports a partial scan instead of treating the first N raw dirents as the
	// whole directory.
	const budget = Math.max(
		1,
		Math.min(
			Number.isSafeInteger(options.scanLimit) && (options.scanLimit ?? 0) > 0
				? options.scanLimit!
				: query
					? MAX_SEARCH_SCANNED_ENTRIES
					: MAX_SCANNED_ENTRIES,
			MAX_SEARCH_SCANNED_ENTRIES,
		),
	);
	let scanned = 0;
	let scanLimitReached = false;
	try {
		for await (const entry of await fs.opendir(target)) {
			if (scanned >= budget) {
				scanLimitReached = true;
				break;
			}
			scanned++;
			if (!validSegment(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
			const entryPath = normalizedPath ? `${normalizedPath}/${entry.name}` : entry.name;
			if (entryPath.length > MAX_RELATIVE_PATH || /^[a-z]:/i.test(entryPath)) continue;
			if (needle && !entry.name.toLocaleLowerCase().includes(needle)) continue;
			matches.push({ path: entryPath, name: entry.name, kind: entry.isDirectory() ? "directory" : "file" });
		}
		const current = await resolveEntry(cwd, normalizedPath, "directory");
		if (current.info.dev !== info.dev || current.info.ino !== info.ino) throw new Error();
	} catch {
		throw new Error("无法列出此工作区目录，请刷新后重试。");
	}
	matches.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
	const total = matches.length;
	const offset = Math.min(requestedOffset, total);
	const entries = matches.slice(offset, offset + MAX_ENTRIES);
	const nextOffset = offset + entries.length < total ? offset + entries.length : undefined;
	return {
		path: normalizedPath,
		entries,
		truncated: nextOffset !== undefined || scanLimitReached,
		partial: scanLimitReached,
		scanned,
		total,
		offset,
		...(query ? { query } : {}),
		...(nextOffset === undefined ? {} : { nextOffset }),
	};
}

/**
 * Trim the last (up to three) continuation bytes when a multi-byte character
 * straddles the preview window. A malformed sequence is left in place so the
 * fatal decoder reports the file as non-UTF-8 instead of silently re-encoding.
 */
function utf8SafeEnd(bytes: Uint8Array, end: number): number {
	let index = end - 1;
	for (let back = 0; back < UTF8_LOOKAHEAD && index >= 0; back++, index--) {
		const byte = bytes[index]!;
		if ((byte & 0xc0) === 0x80) continue;
		const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return index + needed <= end ? end : index;
	}
	return end;
}

export async function previewWorkspaceFile(
	cwd: string,
	relativePath: string,
	offset = 0,
): Promise<WorkspaceFilePreview> {
	if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("预览位置无效。");
	const { target, info, relativePath: normalizedPath } = await resolveEntry(cwd, relativePath, "file");
	const imageMimeType = IMAGE_MIME_TYPES[path.extname(target).toLowerCase()];
	const readLimit = imageMimeType ? MAX_IMAGE_PREVIEW_BYTES : MAX_PREVIEW_BYTES;
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
	try {
		const file = await fs.open(target, flags);
		let bytesRead = 0;
		const bytes = new Uint8Array(readLimit + (imageMimeType ? 1 : UTF8_LOOKAHEAD));
		let size: number;
		let modifiedAt: number;
		try {
			const opened = await file.stat();
			if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw new Error();
			size = opened.size;
			modifiedAt = opened.mtimeMs;
			const start = Math.min(offset, size);
			const wanted = Math.min(bytes.length, Math.max(0, size - start));
			while (bytesRead < wanted) {
				const count = (
					await file.read(bytes, bytesRead, Math.min(wanted - bytesRead, bytes.length - bytesRead), start + bytesRead)
				).bytesRead;
				if (!count) break;
				bytesRead += count;
			}
			const window = bytes.subarray(0, Math.min(bytesRead, readLimit));
			const remaining = Math.max(0, size - start);
			const truncated = remaining > readLimit;
			const result = {
				path: normalizedPath,
				size,
				truncated,
				offset: start,
				endOffset: start,
				modifiedAt,
			};
			if (imageMimeType) {
				if (truncated || start !== 0)
					return { ...result, imageNote: "图片超过工作台可预览的 8 MiB 上限，未自动显示。" };
				return {
					...result,
					image: {
						mimeType: imageMimeType,
						dataUrl: `data:${imageMimeType};base64,${Buffer.from(window).toString("base64")}`,
					},
				};
			}
			if (window.includes(0)) return { ...result, reason: "binary" };
			const safeEnd = truncated ? utf8SafeEnd(window, window.length) : window.length;
			try {
				const content = new TextDecoder("utf-8", { fatal: true }).decode(window.subarray(0, safeEnd));
				const endOffset = start + safeEnd;
				return {
					...result,
					content,
					endOffset,
					...(truncated && endOffset < size ? { nextOffset: endOffset } : { truncated: false }),
				};
			} catch {
				return { ...result, reason: "encoding" };
			}
		} finally {
			await file.close();
		}
	} catch {
		throw new Error("无法读取此工作区文件，请刷新后重试。");
	}
}

function editorArgv(): string[] | undefined {
	const windows = process.platform === "win32";
	const command = getEditorCommand();
	if (!command) return process.platform === "darwin" ? ["/usr/bin/open", "-a", "TextEdit"] : undefined;
	if (windows && command === "notepad" && process.env.SystemRoot) {
		return [path.join(process.env.SystemRoot, "System32", "notepad.exe")];
	}
	const [name, ...args] =
		windows && isFullyQualifiedPath(command) && /\.exe$/i.test(command)
			? [command]
			: parseCommandArgs(command, { strict: !windows });
	if (!name) return;
	const executable = isFullyQualifiedPath(name) ? name : $which(name, { requireAbsolutePaths: true });
	if (!executable || (windows && path.extname(executable).toLowerCase() !== ".exe")) return;
	return [executable, ...args];
}

export async function openWorkspaceFile(cwd: string, relativePath?: string): Promise<void> {
	const target = relativePath === undefined ? cwd : (await resolveEntry(cwd, relativePath, "file")).target;
	try {
		const editor = editorArgv();
		if (!editor) throw new Error();
		const child = Bun.spawn([...editor, target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		child.unref();
		const status = await Promise.race([child.exited, Bun.sleep(300)]);
		if (status !== undefined && status !== 0) throw new Error();
	} catch {
		throw new Error("无法启动本机编辑器。请将 VISUAL 或 EDITOR 设为可直接启动的图形编辑器。");
	}
}
