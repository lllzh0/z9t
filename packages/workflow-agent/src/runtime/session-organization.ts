import * as path from "node:path";
import { isEmptySession, type SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	loadArchivedSessionIds,
	loadPinnedSessionIds,
} from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { productAgentDir } from "../config/paths";

/** Preset-scoped metadata directory that stores pin/archive/title state. */
export function sessionAgentDirectory(home: string, presetId: string): string {
	return presetId === "legacy" ? productAgentDir(home) : path.join(home, "omp", "presets", presetId, "agent");
}

export interface SessionOrganization {
	pinned: ReadonlySet<string>;
	archived: ReadonlySet<string>;
}

/** Shared by the GUI history list and the terminal pickers. */
export async function loadSessionOrganization(
	agentDir: string,
): Promise<SessionOrganization> {
	const [pinned, archived] = await Promise.all([
		loadPinnedSessionIds(agentDir),
		loadArchivedSessionIds(agentDir),
	]);
	return { pinned, archived };
}

export const EMPTY_SESSION_TITLE = "未命名会话";

/**
 * One title rule for both surfaces: a user title wins, the first prompt is the
 * fallback, and a never-used session gets a localized placeholder instead of
 * the raw "(no messages)" marker.
 */
export function sessionDisplayTitle(info: Pick<SessionInfo, "title" | "firstMessage">): string {
	const title = info.title?.trim();
	if (title) return title;
	const first = info.firstMessage === "(no messages)" ? "" : info.firstMessage.trim();
	return first.slice(0, 120) || EMPTY_SESSION_TITLE;
}

/** True for a 0-turn session with no title or first prompt worth resuming. */
export function isUnusedSession(info: SessionInfo): boolean {
	return info.messageCount === 0 && isEmptySession(info);
}

/**
 * Locale-independent timestamp for terminal pickers. `toLocaleDateString`
 * changed shape and language with the host locale; the shared formatter keeps
 * both surfaces readable in tests and screenshots.
 */
export function formatSessionTime(modified: Date): string {
	const pad = (value: number): string => String(value).padStart(2, "0");
	return `${modified.getFullYear()}-${pad(modified.getMonth() + 1)}-${pad(modified.getDate())} ${pad(modified.getHours())}:${pad(modified.getMinutes())}`;
}

/** Pinned sessions first, then newest modified; stable for equal values. */
export function orderSessions<T extends SessionInfo>(sessions: readonly T[], pinned: ReadonlySet<string>): T[] {
	return [...sessions].sort((left, right) => {
		const pin = Number(pinned.has(right.id)) - Number(pinned.has(left.id));
		return pin !== 0 ? pin : right.modified.getTime() - left.modified.getTime();
	});
}
