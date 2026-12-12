import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { atomicJson, readJson } from "../storage";

/** One unsent composer draft, scoped by session key. */
export interface HandoffDraftEntry {
	text: string;
	images: ImageContent[];
	links: (string | undefined)[];
	cursor?: { line: number; col: number };
}

/** Every draft that must survive a preset handoff, including parked sessions. */
export interface HandoffBundle {
	version: 2;
	/** Preset that wrote the bundle. */
	sourcePreset: string;
	cwd: string;
	/** Session whose draft was in the focused editor when the switch started. */
	activeSession: string;
	createdAt: number;
	/** Keys typed while the source input was frozen; only reported, never replayed. */
	discardedDuringSwitch: boolean;
	drafts: Record<string, HandoffDraftEntry>;
}

export interface HandoffImport {
	/** Preset that wrote the bundle (for a cross-preset notice). */
	sourcePreset: string;
	/** Draft of the bundle's active session was put back into the editor. */
	restoredActive: boolean;
	discarded: boolean;
	/** Number of session slots carried, including parked sessions. */
	count: number;
	/** Delete the bundle after the target has confirmed activation. */
	commit(): Promise<void>;
}

export const HANDOFF_DRAFT_TTL_MS = 10 * 60_000;

export function handoffDraftDirectory(home: string): string {
	return path.join(home, "drafts", "handoff");
}

/** Unique per handoff request; no preset/cwd/session can overwrite another slot. */
export function newHandoffDraftFile(home: string, requestId: string): string {
	if (!/^[\da-f-]{36}$/i.test(requestId)) throw new Error("交接草稿请求 ID 无效。");
	return path.join(handoffDraftDirectory(home), `${requestId}-${Bun.randomUUIDv7()}.json`);
}

function validImage(value: unknown): value is ImageContent {
	if (!value || typeof value !== "object") return false;
	const image = value as Record<string, unknown>;
	return image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string";
}

function parseEntry(value: unknown): HandoffDraftEntry | undefined {
	if (!value || typeof value !== "object") return;
	const entry = value as Record<string, unknown>;
	// Text is the only required field. Optional attachments are normalized
	// instead of discarding the whole bundle (JSON turns undefined array slots
	// into null, which is common for an image whose file link is not ready yet).
	if (typeof entry.text !== "string") return;
	let images: ImageContent[] = [];
	if (Array.isArray(entry.images) && entry.images.every(validImage)) images = entry.images as ImageContent[];
	const rawLinks = Array.isArray(entry.links) ? entry.links : [];
	const links = images.map((_image, index) => {
		const link = rawLinks[index];
		return typeof link === "string" ? link : undefined;
	});
	let cursor: HandoffDraftEntry["cursor"];
	if (entry.cursor !== undefined && entry.cursor && typeof entry.cursor === "object") {
		const value = entry.cursor as Record<string, unknown>;
		if (
			typeof value.line === "number" &&
			Number.isInteger(value.line) &&
			value.line >= 0 &&
			typeof value.col === "number" &&
			Number.isInteger(value.col) &&
			value.col >= 0
		)
			cursor = { line: value.line, col: value.col };
	}
	return { text: entry.text, images, links, cursor };
}

function parseBundle(value: unknown): HandoffBundle | undefined {
	if (!value || typeof value !== "object") return;
	const bundle = value as Record<string, unknown>;
	if (bundle.version !== 2) return;
	if (
		typeof bundle.sourcePreset !== "string" ||
		typeof bundle.cwd !== "string" ||
		typeof bundle.activeSession !== "string" ||
		typeof bundle.createdAt !== "number" ||
		!Number.isFinite(bundle.createdAt) ||
		typeof bundle.discardedDuringSwitch !== "boolean"
	)
		return;
	if (!bundle.drafts || typeof bundle.drafts !== "object" || Array.isArray(bundle.drafts)) return;
	const drafts: Record<string, HandoffDraftEntry> = {};
	for (const [key, entry] of Object.entries(bundle.drafts as Record<string, unknown>)) {
		if (!key || key.length > 200) continue;
		const parsed = parseEntry(entry);
		// One corrupt draft slot cannot discard every other carried draft.
		if (parsed) drafts[key] = parsed;
	}
	return {
		version: 2,
		sourcePreset: bundle.sourcePreset,
		cwd: bundle.cwd,
		activeSession: bundle.activeSession,
		createdAt: bundle.createdAt,
		discardedDuringSwitch: bundle.discardedDuringSwitch,
		drafts,
	};
}

function contained(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return !!relative && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function validDraftPath(home: string, file: string): boolean {
	const root = path.resolve(handoffDraftDirectory(home));
	const target = path.resolve(file);
	return contained(root, target) && path.dirname(target) === root && target.endsWith(".json");
}

function serializeBundle(bundle: HandoffBundle): unknown {
	return {
		...bundle,
		drafts: Object.fromEntries(
			Object.entries(bundle.drafts).map(([key, entry]) => [
				key,
				{
					text: entry.text,
					images: entry.images,
					// `undefined` array slots become null in JSON; write null explicitly
					// so a pending image link is never mistaken for a corrupt bundle.
					links: entry.images.map((_image, index) => entry.links[index] ?? null),
					...(entry.cursor ? { cursor: entry.cursor } : {}),
				},
			]),
		),
	};
}

/** Write every draft (active and parked) before the handoff request leaves. */
export async function writeHandoffBundle(
	home: string,
	requestId: string,
	bundle: Omit<HandoffBundle, "version" | "createdAt">,
): Promise<string> {
	const file = newHandoffDraftFile(home, requestId);
	await atomicJson(file, serializeBundle({ ...bundle, version: 2, createdAt: Date.now() }));
	return file;
}

/** Record keys consumed by the source gate before the source exits. */
export async function finalizeHandoffBundle(file: string, discarded: boolean): Promise<void> {
	let value: unknown;
	try {
		value = await readJson(file);
	} catch {
		return;
	}
	const bundle = parseBundle(value);
	if (!bundle) return;
	await atomicJson(
		file,
		serializeBundle({ ...bundle, discardedDuringSwitch: bundle.discardedDuringSwitch || discarded }),
	);
}

export interface ClaimedHandoff {
	bundle: HandoffBundle;
	commit(): Promise<void>;
}

/**
 * Claim one bundle for one target process. A lock file prevents two live readers;
 * the bundle itself is not deleted until {@link ClaimedHandoff.commit}, so a target
 * that crashes before activation leaves it readable by the rollback process.
 */
export async function claimHandoffBundle(
	home: string,
	file: string,
	takeover = false,
	expectedCwd?: string,
	allowExpired = false,
): Promise<ClaimedHandoff | undefined> {
	if (!validDraftPath(home, file)) return;
	const target = path.resolve(file);
	const lock = `${target}.lock`;
	const acquire = async (): Promise<boolean> => {
		try {
			const handle = await fs.open(lock, "wx", 0o600);
			await handle.writeFile(String(process.pid));
			await handle.close();
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			return false;
		}
	};
	const releaseLock = () => fs.rm(lock, { force: true }).catch(() => {});
	if (!(await acquire())) {
		// Only the rollback process may take over a lock left by a crashed target.
		if (!takeover) return;
		await releaseLock();
		if (!(await acquire())) return;
	}
	let value: unknown;
	try {
		value = await readJson(target);
	} catch {
		await releaseLock();
		await fs.rm(target, { force: true });
		return;
	}
	const bundle = parseBundle(value);
	if (value === undefined || !bundle) {
		await releaseLock();
		await fs.rm(target, { force: true });
		return;
	}
	if (expectedCwd !== undefined && bundle.cwd !== expectedCwd) {
		// Another workspace owns this slot; leave it for its own target/TTL.
		await releaseLock();
		return;
	}
	const age = Date.now() - bundle.createdAt;
	if (!allowExpired && (age < -60_000 || age > HANDOFF_DRAFT_TTL_MS)) {
		await releaseLock();
		await fs.rm(target, { force: true });
		return;
	}
	return {
		bundle,
		async commit() {
			await fs.rm(target, { force: true });
			await releaseLock();
		},
	};
}

/** Remove abandoned bundles/locks so a stale draft cannot reappear much later. */
export async function cleanupExpiredHandoffBundles(
	home: string,
	now = Date.now(),
	ttl = HANDOFF_DRAFT_TTL_MS,
): Promise<void> {
	const directory = handoffDraftDirectory(home);
	const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	await Promise.all(
		entries
			.filter(entry => entry.isFile() && (entry.name.endsWith(".json") || entry.name.endsWith(".json.lock")))
			.map(async entry => {
				const file = path.join(directory, entry.name);
				try {
					const info = await fs.lstat(file);
					if (now - info.mtimeMs > ttl) await fs.rm(file, { force: true });
				} catch {
					/* A concurrent claim may have removed it. */
				}
			}),
	);
}

/** Cancellation/failure in the live source process drops only its own bundle. */
export async function discardHandoffBundle(file: string): Promise<void> {
	await fs.rm(file, { force: true });
	await fs.rm(`${file}.lock`, { force: true });
}
