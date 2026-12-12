import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import type { Message } from "@oh-my-pi/pi-ai";
import { presetHistory } from "../src/presets/history";
import {
	EMPTY_SESSION_TITLE,
	formatSessionTime,
	isUnusedSession,
	orderSessions,
	sessionAgentDirectory,
	sessionDisplayTitle,
} from "../src/runtime/session-organization";

function info(overrides: Partial<SessionInfo>): SessionInfo {
	return {
		path: "/fixture/session.jsonl",
		id: "session",
		cwd: "/fixture",
		created: new Date("2026-12-01T00:00:00Z"),
		modified: new Date("2026-12-01T00:00:00Z"),
		messageCount: 2,
		size: 10,
		firstMessage: "first prompt",
		allMessagesText: "first prompt",
		...overrides,
	};
}

function userMessage(text: string, timestamp: number): Message {
	return { role: "user", content: text, timestamp };
}

test("both surfaces share the title and empty-session fallback", () => {
	expect(sessionDisplayTitle(info({ title: " 用户标题 ", firstMessage: "问题" }))).toBe("用户标题");
	expect(sessionDisplayTitle(info({ firstMessage: "第一个问题" }))).toBe("第一个问题");
	expect(sessionDisplayTitle(info({ firstMessage: "(no messages)" }))).toBe(EMPTY_SESSION_TITLE);
	expect(sessionDisplayTitle(info({ firstMessage: "  " }))).toBe(EMPTY_SESSION_TITLE);
	expect(isUnusedSession(info({ messageCount: 0, firstMessage: "(no messages)", assistantTurns: 0 }))).toBe(true);
	expect(isUnusedSession(info({ messageCount: 1, firstMessage: "问题", assistantTurns: 0 }))).toBe(false);
	expect(isUnusedSession(info({ messageCount: 0, firstMessage: "(no messages)", title: "有标题" }))).toBe(false);
});

test("terminal date formatting does not follow the host locale", () => {
	const formatted = formatSessionTime(new Date(2026, 0, 2, 3, 4));
	expect(formatted).toBe("2026-01-02 03:04");
	expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test("pinned sessions sort first and keep recency inside each group", () => {
	const older = info({ id: "older", modified: new Date(1) });
	const newer = info({ id: "newer", modified: new Date(3) });
	const middle = info({ id: "middle", modified: new Date(2) });
	expect(orderSessions([newer, older, middle], new Set()).map(item => item.id)).toEqual([
		"newer",
		"middle",
		"older",
	]);
	expect(orderSessions([newer, older, middle], new Set(["older"])).map(item => item.id)).toEqual([
		"older",
		"newer",
		"middle",
	]);
});

test("the agent directory matches the GUI preset layout", () => {
	expect(sessionAgentDirectory("/home", "legacy")).toBe(path.join("/home", "omp", "agent"));
	expect(sessionAgentDirectory("/home", "coding")).toBe(path.join("/home", "omp", "presets", "coding", "agent"));
});

async function seedSession(home: string, cwd: string, messageCount: number): Promise<{ id: string; path: string }> {
	const sessionDir = path.join(home, "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir);
	for (let index = 0; index < messageCount; index++) manager.appendMessage(userMessage(`问题 ${index}`, index + 1));
	await manager.ensureOnDisk();
	const id = manager.getSessionId();
	const sessionPath = manager.getSessionFile();
	if (!sessionPath) throw new Error("fixture session file was not created");
	await manager.close();
	const stateDir = path.join(home, "state", id);
	await fs.mkdir(stateDir, { recursive: true });
	await Bun.write(
		path.join(stateDir, "manifest.json"),
		JSON.stringify({ sessionId: id, cwd: await fs.realpath(cwd), preset: { id: "legacy" } }),
	);
	return { id, path: sessionPath };
}

test("cross-preset history reads the same pinned/archived metadata as the GUI", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "session-organization-"));
	const cwd = path.join(home, "workspace");
	await fs.mkdir(cwd);
	try {
		// Created in order: older, newer, then an unused header-only session.
		const older = await seedSession(home, cwd, 2);
		await Bun.sleep(5);
		const newer = await seedSession(home, cwd, 2);
		const empty = await seedSession(home, cwd, 0);
		const agentDir = sessionAgentDirectory(home, "legacy");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(path.join(agentDir, "session-pins.json"), JSON.stringify([older.id]));
		await Bun.write(path.join(agentDir, "session-archives.json"), JSON.stringify([newer.id]));

		const visible = await presetHistory(home, await fs.realpath(cwd), "legacy");
		expect(visible.map(session => session.id)).toEqual([older.id]);
		expect(visible[0]).toMatchObject({ pinned: true, preset: "legacy" });
		expect(visible[0]!.title).toBeUndefined();

		const withArchived = await presetHistory(home, await fs.realpath(cwd), "legacy", undefined, {
			includeArchived: true,
		});
		expect(withArchived.map(session => session.id)).toEqual([older.id, newer.id]);
		expect(withArchived.find(session => session.id === newer.id)).toMatchObject({ archived: true });
		// The unused session is still hidden until the user pins it.
		expect(withArchived.some(session => session.id === empty.id)).toBe(false);

		await Bun.write(path.join(agentDir, "session-pins.json"), JSON.stringify([older.id, empty.id]));
		const pinnedEmpty = await presetHistory(home, await fs.realpath(cwd), "legacy");
		expect(pinnedEmpty.some(session => session.id === empty.id)).toBe(true);
		expect(sessionDisplayTitle(pinnedEmpty.find(session => session.id === empty.id)!)).toBe(EMPTY_SESSION_TITLE);

		// A process-local draft keeps an unpinned empty session reachable.
		await Bun.write(path.join(agentDir, "session-pins.json"), JSON.stringify([older.id]));
		const drafted = await presetHistory(home, await fs.realpath(cwd), "legacy", undefined, {
			hasDraft: sessionId => sessionId === empty.id,
		});
		expect(drafted.some(session => session.id === empty.id)).toBe(true);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});
