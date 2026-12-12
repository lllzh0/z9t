import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { atomicJson, digest, readJson } from "../storage";

/** Unsent composer content that must survive a cross-preset process handoff. */
export interface HandoffDraft {
	version: 1;
	preset: string;
	cwd: string;
	at: number;
	text: string;
	images: ImageContent[];
	links: (string | undefined)[];
	cursor?: { line: number; col: number };
}

/** A stale file from an interrupted switch must not reappear much later. */
export const HANDOFF_DRAFT_TTL_MS = 10 * 60_000;

export function handoffDraftFile(home: string, cwd: string, preset: string): string {
	return path.join(home, "drafts", "handoff", `${digest(`${preset}\0${cwd}`)}.json`);
}

function validImage(value: unknown): value is ImageContent {
	if (!value || typeof value !== "object") return false;
	const image = value as Record<string, unknown>;
	return image.type === "image" && typeof image.data === "string" && typeof image.mimeType === "string";
}

function parseDraft(value: unknown, cwd: string, preset: string): HandoffDraft | undefined {
	if (!value || typeof value !== "object") return;
	const draft = value as Record<string, unknown>;
	if (draft.version !== 1 || draft.preset !== preset || draft.cwd !== cwd) return;
	if (typeof draft.at !== "number" || !Number.isFinite(draft.at)) return;
	const age = Date.now() - draft.at;
	if (age < -60_000 || age > HANDOFF_DRAFT_TTL_MS) return;
	if (typeof draft.text !== "string") return;
	if (!Array.isArray(draft.images) || !draft.images.every(validImage)) return;
	const images = draft.images as ImageContent[];
	if (!Array.isArray(draft.links) || draft.links.length !== images.length) return;
	if (!draft.links.every(link => link === undefined || typeof link === "string")) return;
	let cursor: HandoffDraft["cursor"];
	if (draft.cursor !== undefined) {
		if (!draft.cursor || typeof draft.cursor !== "object") return;
		const value = draft.cursor as Record<string, unknown>;
		if (
			typeof value.line !== "number" ||
			!Number.isInteger(value.line) ||
			value.line < 0 ||
			typeof value.col !== "number" ||
			!Number.isInteger(value.col) ||
			value.col < 0
		)
			return;
		cursor = { line: value.line, col: value.col };
	}
	if (!draft.text.trim() && images.length === 0) return;
	return {
		version: 1,
		preset,
		cwd,
		at: draft.at,
		text: draft.text,
		images,
		links: draft.links as (string | undefined)[],
		cursor,
	};
}

/** Persist the draft before a preset handoff request leaves this process. */
export async function saveHandoffDraft(
	home: string,
	cwd: string,
	preset: string,
	draft: Pick<HandoffDraft, "text" | "images" | "links" | "cursor">,
): Promise<boolean> {
	const file = handoffDraftFile(home, cwd, preset);
	if (!draft.text.trim() && draft.images.length === 0) {
		await fs.rm(file, { force: true });
		return false;
	}
	await atomicJson(file, {
		version: 1,
		preset,
		cwd,
		at: Date.now(),
		text: draft.text,
		images: draft.images,
		links: draft.links,
		...(draft.cursor ? { cursor: draft.cursor } : {}),
	} satisfies HandoffDraft);
	return true;
}

/** Read and consume the pending draft exactly once. Invalid or stale files are removed. */
export async function takeHandoffDraft(home: string, cwd: string, preset: string): Promise<HandoffDraft | undefined> {
	const file = handoffDraftFile(home, cwd, preset);
	let value: unknown;
	try {
		value = await readJson(file);
	} catch {
		await fs.rm(file, { force: true });
		return;
	}
	if (value === undefined) return;
	const draft = parseDraft(value, cwd, preset);
	await fs.rm(file, { force: true });
	return draft;
}

/** A canceled or failed handoff keeps the draft in the live editor; drop the copy. */
export async function discardHandoffDraft(home: string, cwd: string, preset: string): Promise<void> {
	await fs.rm(handoffDraftFile(home, cwd, preset), { force: true });
}
