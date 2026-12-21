import * as fs from "node:fs/promises";
import * as path from "node:path";
import { listSessionsReadOnly, type SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	isUnusedSession,
	loadSessionOrganization,
	orderSessions,
	sessionAgentDirectory,
	withReviewTitle,
} from "../runtime/session-organization";
import { presetId } from "./presets";
import { contained } from "../policy/paths";
import { readJson, record } from "../storage";

export interface PresetSessionInfo extends SessionInfo {
	preset: string;
	pinned?: boolean;
	archived?: boolean;
}

export interface PresetHistoryOptions {
	includeArchived?: boolean;
	/** Process-local drafts keep an otherwise-unused session reachable. */
	hasDraft?: (sessionId: string) => boolean;
}

export async function presetHistory(
	home: string,
	cwd: string,
	id: string,
	exclude?: string,
	options: PresetHistoryOptions = {},
): Promise<PresetSessionInfo[]> {
	presetId(id);
	const directory = path.join(home, ...(id === "legacy" ? ["sessions"] : ["presets", id, "sessions"]));
	let root: string;
	try {
		root = await fs.realpath(directory);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	if (!contained(await fs.realpath(home), root)) throw new Error("会话目录超出当前配置目录。");
	const organization = await loadSessionOrganization(sessionAgentDirectory(home, id));
	const result: PresetSessionInfo[] = [];
	for (const info of await listSessionsReadOnly(root, new FileSessionStorage())) {
		try {
			if (
				info.id === exclude ||
				!contained(root, await fs.realpath(info.path)) ||
				(await fs.realpath(info.cwd)) !== cwd
			)
				continue;
			const manifest = record(await readJson(path.join(home, "state", info.id, "manifest.json")), "会话记录");
			if (
				manifest.sessionId !== info.id ||
				manifest.cwd !== cwd ||
				((manifest.preset as { id?: string } | undefined)?.id ?? "legacy") !== id
			)
				continue;
			const history = await withReviewTitle(info, home);
			const pinned = organization.pinned.has(info.id);
			const archived = organization.archived.has(info.id);
			// Same visibility rule as the browser: archived sessions only appear when
			// asked for, and unused stubs need an explicit pin/archive or a local draft.
			if (
				(archived && !options.includeArchived) ||
				(isUnusedSession(history) && !pinned && !archived && !options.hasDraft?.(info.id))
			)
				continue;
			result.push({
				...history,
				preset: id,
				...(pinned ? { pinned: true } : {}),
				...(archived ? { archived: true } : {}),
			});
		} catch {
			/* Foreign or incomplete histories never become handoff targets. */
		}
	}
	return orderSessions(result, organization.pinned);
}
