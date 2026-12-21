import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Message } from "@oh-my-pi/pi-ai";
import { listSessions, readTaskFragment, readTranscriptEntry, readTranscriptPage } from "../src/gui/history";
import { MAX_ENTRY_CHARS, transcriptEntriesFromMessages, TRUNCATION_MARKER } from "../src/gui/projection";
import { SessionSearch } from "../src/gui/search";

interface SeededSession {
	rootDir: string;
	sessionDir: string;
	sessionId: string;
	file: string;
}

function userMessage(text: string, timestamp: number): Message {
	return { role: "user", content: text, timestamp };
}

function assistantMessage(text: string, timestamp: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "deepseek-v4.1-flash",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

async function seedSession(messages: () => Message[]): Promise<SeededSession> {
	const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-history-"));
	const cwd = path.join(rootDir, "workspace");
	const sessionDir = path.join(rootDir, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });
	const manager = SessionManager.create(cwd, sessionDir);
	for (const message of messages()) manager.appendMessage(message);
	await manager.ensureOnDisk();
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	if (!file) throw new Error("fixture session file was not created");
	await manager.close();
	return { rootDir, sessionDir, sessionId, file };
}

async function cleanup(seeded: SeededSession | undefined): Promise<void> {
	if (!seeded) return;
	await fs.rm(seeded.rootDir, { recursive: true, force: true });
}

test("read-only history lists seeded sessions and marks the active one", async () => {
	const seeded = await seedSession(() => [userMessage("你好", 1), assistantMessage("你好，有什么可以帮你？", 2)]);
	try {
		const sessions = await listSessions(
			{ sessionDir: seeded.sessionDir, blobRoots: [] },
			"default",
			seeded.sessionId,
		);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.key).toEqual({ presetId: "default", sessionId: seeded.sessionId });
		expect(sessions[0]?.active).toBe(true);
	} finally {
		await cleanup(seeded);
	}
});

test("GUI history reads the same pin/archive metadata and hides unused stubs", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gui-history-organization-"));
	const cwd = path.join(root, "workspace");
	const sessionDir = path.join(root, "sessions");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(sessionDir, { recursive: true });
	const seed = async (messages: Message[]) => {
		const manager = SessionManager.create(cwd, sessionDir);
		for (const message of messages) manager.appendMessage(message);
		await manager.ensureOnDisk();
		const id = manager.getSessionId();
		if (!manager.getSessionFile()) throw new Error("fixture session file was not created");
		await manager.close();
		const stateDirectory = path.join(root, "state", id);
		await fs.mkdir(stateDirectory, { recursive: true });
		await fs.writeFile(
			path.join(stateDirectory, "manifest.json"),
			JSON.stringify({ cwd: await fs.realpath(cwd), sessionId: id, preset: { id: "chat" } }),
		);
		return id;
	};
	try {
		const pinned = await seed([userMessage("置顶会话", 1), assistantMessage("回答", 2)]);
		const archived = await seed([userMessage("归档会话", 3), assistantMessage("回答", 4)]);
		const unused = await seed([]);
		const agentDir = path.join(root, "omp", "presets", "chat", "agent");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(path.join(agentDir, "session-pins.json"), JSON.stringify([pinned]));
		await fs.writeFile(path.join(agentDir, "session-archives.json"), JSON.stringify([archived]));

		const scope = { home: root, cwd: await fs.realpath(cwd), presetId: "chat" };
		const sessions = await listSessions({ sessionDir, blobRoots: [], scope }, "chat");
		// The browser keeps archived sessions (its own filter hides them by
		// default), marks both states, and drops the unused stub.
		expect(sessions.map(session => session.key.sessionId)).toEqual([pinned, archived]);
		expect(sessions[0]).toMatchObject({ pinned: true, title: "置顶会话" });
		expect(sessions[1]).toMatchObject({ archived: true, title: "归档会话" });
		expect(sessions.some(session => session.key.sessionId === unused)).toBe(false);

		const reviewed = await seed([]);
		await Bun.write(path.join(root, "state", reviewed, "review-usage.json"), JSON.stringify({ reviews: 1 }));
		const withReview = await listSessions({ sessionDir, blobRoots: [], scope }, "chat");
		expect(withReview.find(session => session.key.sessionId === reviewed)?.title).toBe("代码审查");

		// Pinning the unused session makes it visible with the shared fallback.
		await fs.writeFile(path.join(agentDir, "session-pins.json"), JSON.stringify([pinned, unused]));
		const withPinnedEmpty = await listSessions({ sessionDir, blobRoots: [], scope }, "chat");
		expect(withPinnedEmpty.find(session => session.key.sessionId === unused)).toMatchObject({
			pinned: true,
			title: "未命名会话",
		});
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
});

test("a transcript page follows the persisted leaf and matches the pure projection", async () => {
	const seeded = await seedSession(() => [userMessage("第一个问题", 10), assistantMessage("第一个回答", 20)]);
	try {
		const page = await readTranscriptPage({
			root: { sessionDir: seeded.sessionDir, blobRoots: [] },
			key: { presetId: "default", sessionId: seeded.sessionId },
		});
		expect(page.v).toBe(1);
		expect(page.cursor).toBeNull();
		expect(page.entries.map(entry => [entry.role, entry.text])).toEqual([
			["user", "第一个问题"],
			["assistant", "第一个回答"],
		]);
	} finally {
		await cleanup(seeded);
	}
});

test("older pages are requested with an opaque cursor and reject a changed file", async () => {
	const seeded = await seedSession(() => [
		userMessage("问题一", 1),
		assistantMessage("回答一", 2),
		userMessage("问题二", 3),
		assistantMessage("回答二", 4),
		userMessage("问题三", 5),
	]);
	const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
	const key = { presetId: "default", sessionId: seeded.sessionId };
	try {
		const newest = await readTranscriptPage({ root, key, limit: 2 });
		expect(newest.entries.map(entry => entry.text)).toEqual(["回答二", "问题三"]);
		expect(newest.cursor).not.toBeNull();
		const older = await readTranscriptPage({ root, key, limit: 2, cursor: newest.cursor ?? undefined });
		expect(older.entries.map(entry => entry.text)).toEqual(["回答一", "问题二"]);

		// A changed revision must invalidate the old cursor instead of stitching pages.
		await fs.appendFile(seeded.file, " ");
		await expect(readTranscriptPage({ root, key, limit: 2, cursor: newest.cursor ?? undefined })).rejects.toThrow(
			"会话已变化",
		);
	} finally {
		await cleanup(seeded);
	}
});

test("unknown sessions are rejected before any read", async () => {
	const seeded = await seedSession(() => [userMessage("你好", 1)]);
	try {
		await expect(
			readTranscriptPage({
				root: { sessionDir: seeded.sessionDir, blobRoots: [] },
				key: { presetId: "default", sessionId: "missing-session" },
			}),
		).rejects.toThrow("会话不存在");
	} finally {
		await cleanup(seeded);
	}
});

test("history search does not match the generated title of a session that was never used", async () => {
	const seeded = await seedSession(() => []);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const search = new SessionSearch();
		expect((await search.search([{ root, presetId: "default" }], "no messages")).hits).toEqual([]);
	} finally {
		await cleanup(seeded);
	}
});

test("workspace history finds terminal short IDs and full IDs, while in-session search only finds messages", async () => {
	const seeded = await seedSession(() => [userMessage("查找测试", 1), assistantMessage("回答", 2)]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const roots = [{ root, presetId: "default" }];
		const search = new SessionSearch();
		const key = { presetId: "default", sessionId: seeded.sessionId };
		for (const query of [seeded.sessionId, `#${seeded.sessionId.slice(-8)}`]) {
			const result = await search.search(roots, query);
			expect(result.hits.map(hit => hit.session)).toEqual([key]);
			expect((await search.search(roots, query, undefined, key)).hits).toHaveLength(0);
		}
	} finally {
		await cleanup(seeded);
	}
});

test("literal body search opens the saved hit without clipping a match near the end of a long message", async () => {
	const seeded = await seedSession(() => [
		userMessage("标题中没有关键词", 1),
		assistantMessage(`${"前文".repeat(4_500)} [needle.*] 结尾`, 2),
	]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const query = "[NEEDLE.*]";
		const results = await new SessionSearch().search([{ root, presetId: "default" }], query);
		expect(results.hits).toHaveLength(1);
		const hit = results.hits[0]!;
		expect(hit.snippet.slice(hit.matchStart, hit.matchEnd)).toBe("[needle.*]");
		const page = await readTranscriptPage({
			root,
			key: hit.session,
			match: { entryId: hit.entryId!, revision: hit.revision, query },
		});
		expect(page.entries.find(entry => entry.id === hit.entryId)?.text).toContain("[needle.*]");
		await fs.appendFile(seeded.file, "\n");
		await expect(
			readTranscriptPage({
				root,
				key: hit.session,
				match: { entryId: hit.entryId!, revision: hit.revision, query },
			}),
		).rejects.toThrow("重新搜索");
	} finally {
		await cleanup(seeded);
	}
});

test("search across presets requires both workspace and manifest ownership", async () => {
	const seeded = await seedSession(() => [userMessage("共享标题", 1), assistantMessage("私有正文", 2)]);
	try {
		const cwd = await fs.realpath(path.join(seeded.rootDir, "workspace"));
		const scope = { home: seeded.rootDir, cwd, presetId: "chat" };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [], scope };
		const sessionState = path.join(seeded.rootDir, "state", seeded.sessionId);
		await fs.mkdir(sessionState, { recursive: true });
		const manifest = path.join(sessionState, "manifest.json");
		const search = new SessionSearch();
		const searchBody = () => search.search([{ root, presetId: "chat" }], "私有正文");
		await fs.writeFile(manifest, JSON.stringify({ cwd, sessionId: seeded.sessionId, preset: { id: "bare" } }));
		expect((await searchBody()).hits).toEqual([]);
		await fs.writeFile(manifest, JSON.stringify({ cwd, sessionId: seeded.sessionId, preset: { id: "chat" } }));
		const result = await searchBody();
		expect(result.hits[0]?.session).toEqual({ presetId: "chat", sessionId: seeded.sessionId });
		await fs.writeFile(
			manifest,
			JSON.stringify({ cwd: seeded.rootDir, sessionId: seeded.sessionId, preset: { id: "chat" } }),
		);
		expect((await searchBody()).hits).toEqual([]);
	} finally {
		await cleanup(seeded);
	}
});

test("scoped search finds saved body matches only in the selected session", async () => {
	const first = await seedSession(() => [userMessage("交叉命中 第一份", 1)]);
	const other = await seedSession(() => [userMessage("交叉命中 另一份", 2)]);
	try {
		await fs.copyFile(other.file, path.join(first.sessionDir, path.basename(other.file)));
		const root = { sessionDir: first.sessionDir, blobRoots: [] };
		const search = new SessionSearch();
		const roots = [{ root, presetId: "default" }];
		const key = { presetId: "default", sessionId: first.sessionId };
		expect((await search.search(roots, "交叉命中")).hits).toHaveLength(2);
		const result = await search.search(roots, "交叉命中", undefined, key);
		expect(result.hits).toHaveLength(1);
		expect(result.hits[0]).toMatchObject({ session: key, snippet: "交叉命中 第一份" });
		expect((await search.search(roots, "另一份", undefined, key)).hits).toEqual([]);
	} finally {
		await Promise.all([cleanup(first), cleanup(other)]);
	}
});

test("task fragments distinguish timestamps and survive transcript appends and compaction", async () => {
	const seeded = await seedSession(() => [
		userMessage("需求", 100),
		assistantMessage("无关消息", 101),
		userMessage("验收依据", 100),
	]);
	try {
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const page = await readTranscriptPage({ root, key });
		const sourceId = page.entries[0]?.sourceId;
		expect(sourceId).toBeTruthy();
		expect(page.entries[2]?.sourceId).not.toBe(sourceId);
		const manager = await SessionManager.open(seeded.file);
		try {
			const retained = manager.appendMessage(assistantMessage("后来追加的回复", 102));
			manager.appendCompaction("更早的对话摘要", undefined, retained, 200);
			await manager.ensureOnDisk();
		} finally {
			await manager.close();
		}
		const latest = await readTranscriptPage({ root, key });
		expect(latest.entries.some(entry => entry.sourceId === sourceId)).toBe(false);
		const original = await readTranscriptPage({ root, key, sourceId, limit: 1 });
		expect(original.entries.map(entry => entry.text)).toEqual(["需求"]);
		expect(original.focus?.entryId).toBe(original.entries[0]?.id);
		await expect(readTranscriptPage({ root, key, sourceId: "missing" })).rejects.toThrow("找不到片段原文");
	} finally {
		await cleanup(seeded);
	}
});

test("legacy read-only history does not offer temporary IDs as permanent fragment links", async () => {
	const seeded = await seedSession(() => [userMessage("早期会话", 1)]);
	try {
		const timestamp = new Date().toISOString();
		const header = {
			type: "session",
			version: 1,
			id: seeded.sessionId,
			cwd: path.join(seeded.rootDir, "workspace"),
			timestamp,
		};
		const message = { type: "message", timestamp, message: userMessage("早期会话", 1) };
		await fs.writeFile(seeded.file, [header, message].map(entry => JSON.stringify(entry)).join("\n") + "\n");
		const page = await readTranscriptPage({
			root: { sessionDir: seeded.sessionDir, blobRoots: [] },
			key: { presetId: "default", sessionId: seeded.sessionId },
		});
		expect(page.entries[0]?.text).toBe("早期会话");
		expect(page.entries[0]?.sourceId).toBeUndefined();
	} finally {
		await cleanup(seeded);
	}
});

test("a fragment captures every text block in the saved assistant message", async () => {
	const base = assistantMessage("第一段", 2);
	if (base.role !== "assistant") throw new Error("assistant fixture required");
	base.content.push({ type: "text", text: "第二段" });
	const seeded = await seedSession(() => [userMessage("请回答", 1), base]);
	try {
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const page = await readTranscriptPage({ root, key });
		const sourceId = page.entries[1]?.sourceId;
		expect(page.entries[2]?.sourceId).toBe(sourceId);
		expect(await readTaskFragment(root, key, sourceId!)).toMatchObject({ snippet: "第一段 第二段" });
		const original = await readTranscriptPage({ root, key, sourceId });
		expect(original.focus?.sourceId).toBe(sourceId);
		expect(original.entries.filter(entry => entry.sourceId === sourceId).map(entry => entry.text)).toEqual([
			"第一段",
			"第二段",
		]);
	} finally {
		await cleanup(seeded);
	}
});

test("the first transcript page stays bounded at 7,999, 8,000 and 8,001 characters", async () => {
	const lengths = [7_999, 8_000, 8_001, 12_345];
	const texts = lengths.map(length => "x".repeat(length));
	const seeded = await seedSession(() =>
		texts.flatMap((text, index) => [userMessage(text, index * 2 + 1), assistantMessage(text, index * 2 + 2)]),
	);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const page = await readTranscriptPage({ root, key, limit: 40 });
		expect(page.entries).toHaveLength(8);
		const marker = "\n…（已截断）";
		const exactly = [page.entries[0]!, page.entries[2]!];
		for (const entry of exactly) {
			const slice = await readTranscriptEntry({
				root,
				key,
				entryId: entry.id,
				sourceId: entry.sourceId,
			});
			expect(slice.length).toBe(entry.text.length);
			expect(slice.text).toHaveLength(entry.text.length);
			expect(slice.nextOffset).toBeUndefined();
		}
		for (const [index, entry] of page.entries.entries()) {
			const fullLength = lengths[Math.floor(index / 2)]!;
			if (fullLength <= MAX_ENTRY_CHARS) {
				expect(entry.truncated).toBeUndefined();
				expect(entry.text).toHaveLength(fullLength);
				continue;
			}
			// Initial payload is bounded even for very long messages.
			expect(entry.truncated).toBe(true);
			expect(entry.totalLength).toBe(fullLength);
			expect(entry.shownOffset).toBe(0);
			expect(entry.shownLength).toBe(MAX_ENTRY_CHARS);
			expect(entry.text).toHaveLength(MAX_ENTRY_CHARS + marker.length);
			const slices: string[] = [];
			let offset = 0;
			for (;;) {
				const slice = await readTranscriptEntry({
					root,
					key,
					entryId: entry.id,
					sourceId: entry.sourceId,
					offset,
				});
				expect(slice.length).toBe(fullLength);
				expect(slice.offset).toBe(offset);
				slices.push(slice.text);
				if (slice.nextOffset === undefined) break;
				expect(slice.nextOffset).toBe(offset + slice.text.length);
				offset = slice.nextOffset;
			}
			const full = slices.join("");
			expect(full).toHaveLength(fullLength);
			expect(full).toBe(texts[Math.floor(index / 2)]);
		}
	} finally {
		await cleanup(seeded);
	}
});

test("search reports every occurrence and can focus one beyond 8,000 characters", async () => {
	const report = `${"前文".repeat(4_001)} a.txt 中间 a.txt 结尾 a.txt`;
	expect(report.indexOf("a.txt")).toBeGreaterThan(MAX_ENTRY_CHARS);
	const other = userMessage("只有一处 a.txt", 3);
	const seeded = await seedSession(() => [assistantMessage(report, 2), other]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const search = new SessionSearch();
		const scoped = await search.search([{ root, presetId: "default" }], "a.txt", undefined, key);
		expect(scoped.messageCount).toBe(2);
		expect(scoped.matchCount).toBe(4);
		expect(scoped.hits).toHaveLength(4);
		// Later messages are listed first; occurrences inside one message keep text order.
		expect(scoped.hits.map(hit => hit.occurrence)).toEqual([1, 1, 2, 3]);
		expect(scoped.hits.map(hit => hit.occurrences)).toEqual([1, 3, 3, 3]);
		const longHits = scoped.hits.filter(hit => hit.entryId?.includes(":text:0"));
		expect(longHits).toHaveLength(3);
		const first = report.indexOf("a.txt");
		const second = report.indexOf("a.txt", first + 1);
		const third = report.indexOf("a.txt", second + 1);
		expect(first).toBeGreaterThan(MAX_ENTRY_CHARS);
		expect(longHits.map(hit => hit.entryOffset)).toEqual([first, second, third]);

		// Cross-session search keeps one preview per message but still counts occurrences.
		const cross = await search.search([{ root, presetId: "default" }], "a.txt");
		expect(cross.hits).toHaveLength(2);
		expect(cross.messageCount).toBe(2);
		expect(cross.matchCount).toBe(4);
		expect(cross.hits.map(hit => hit.occurrences).sort()).toEqual([1, 3]);

		// Each occurrence can be centered in a page, including the tail after 8,000.
		for (const hit of longHits) {
			const page = await readTranscriptPage({
				root,
				key,
				match: {
					entryId: hit.entryId!,
					revision: hit.revision,
					query: "a.txt",
					occurrence: hit.occurrence,
				},
			});
			const focused = page.entries.find(entry => entry.id === hit.entryId);
			expect(focused).toBeDefined();
			const focus = page.focus!;
			expect(focused!.text.slice(focus.start, focus.end)).toBe("a.txt");
			expect(focused!.truncated).toBe(true);
			expect(focused!.shownLength).toBeLessThan(focused!.totalLength!);
		}

		// A fresh search after a reload still resolves the same full text by source id.
		const refreshed = await new SessionSearch().search([{ root, presetId: "default" }], "a.txt", undefined, key);
		const last = refreshed.hits.at(-1)!;
		const freshPage = await readTranscriptPage({ root, key });
		const freshEntry = freshPage.entries.find(entry => entry.id === last.entryId);
		expect(freshEntry?.truncated).toBe(true);
		const full = await readTranscriptEntry({
			root,
			key,
			entryId: `history:${last.entryId!}`,
			sourceId: freshEntry?.sourceId,
		});
		expect(full.length).toBe(report.length);
		expect(full.text).toBe(report.slice(0, MAX_ENTRY_CHARS));
		const tail = await readTranscriptEntry({
			root,
			key,
			entryId: `history:${last.entryId!}`,
			sourceId: freshEntry?.sourceId,
			offset: last.entryOffset,
		});
		expect(tail.text.startsWith("a.txt")).toBe(true);

		// A live row id without its source id (or with another message's source)
		// must not resolve to a different entry.
		await expect(
			readTranscriptEntry({ root, key, entryId: `history:${last.entryId!}` }),
		).rejects.toThrow("找不到完整消息");
		await expect(
			readTranscriptEntry({
				root,
				key,
				entryId: `history:${last.entryId!}`,
				sourceId: freshPage.entries.find(entry => entry.id !== last.entryId && entry.sourceId)!.sourceId!,
			}),
		).rejects.toThrow("找不到完整消息");
	} finally {
		await cleanup(seeded);
	}
});

test("live projection and full-history slices agree after redaction at the clip boundary", async () => {
	const secretBefore = "sk-live-secret-123456";
	const secretAfter = "Bearer boundary-token-654321";
	const raw = `${"a".repeat(7_900)} ${secretBefore} ${"b".repeat(100)} ${secretAfter} ${"c".repeat(400)}`;
	expect(raw.indexOf(secretBefore)).toBeLessThan(MAX_ENTRY_CHARS);
	expect(raw.indexOf(secretAfter)).toBeGreaterThan(MAX_ENTRY_CHARS);
	const live = transcriptEntriesFromMessages([{ role: "user", content: raw, timestamp: 1 } as Message], false);
	const entry = live[0]!;
	expect(entry.truncated).toBe(true);
	expect(entry.text).not.toContain(secretBefore);
	expect(entry.text).not.toContain(secretAfter);
	expect(entry.text).toContain("[REDACTED]");

	const seeded = await seedSession(() => [userMessage(raw, 1)]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const key = { presetId: "default", sessionId: seeded.sessionId };
		// The client expands by keeping the already displayed slice and appending
		// server slices from the same redacted offset.
		const shown = entry.text.endsWith(TRUNCATION_MARKER)
			? entry.text.slice(0, -TRUNCATION_MARKER.length)
			: entry.text;
		let offset = entry.shownLength!;
		let rest = "";
		for (;;) {
			const slice = await readTranscriptEntry({ root, key, entryId: entry.id, sourceId: entry.sourceId, offset });
			rest += slice.text;
			if (slice.nextOffset === undefined) break;
			offset = slice.nextOffset;
		}
		const combined = shown + rest;
		let fullOffset = 0;
		let full = "";
		for (;;) {
			const slice = await readTranscriptEntry({
				root,
				key,
				entryId: entry.id,
				sourceId: entry.sourceId,
				offset: fullOffset,
			});
			full += slice.text;
			if (slice.nextOffset === undefined) break;
			fullOffset = slice.nextOffset;
		}
		expect(combined).toBe(full);
		expect(combined).toHaveLength(entry.totalLength!);
		expect(combined).toContain("[REDACTED]");
		expect(combined).not.toContain(secretBefore);
		expect(combined).not.toContain(secretAfter);
		// The initial screen is still a prefix of the same redacted text.
		expect(full.startsWith(shown)).toBe(true);
	} finally {
		await cleanup(seeded);
	}
});

test("slicing never splits a surrogate pair at the 8,000 boundary", async () => {
	const raw = `${"a".repeat(7_999)}😀${"b".repeat(20)}`;
	const seeded = await seedSession(() => [userMessage(raw, 1)]);
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const key = { presetId: "default", sessionId: seeded.sessionId };
		const page = await readTranscriptPage({ root, key });
		const entry = page.entries[0]!;
		expect(entry.truncated).toBe(true);
		expect(entry.shownLength).toBe(7_999);
		expect(entry.text).not.toContain("😀");
		expect(entry.text).not.toMatch(/[\uD800-\uDBFF]$/u);
		expect(entry.text.endsWith(TRUNCATION_MARKER)).toBe(true);
		const slices: string[] = [];
		let offset = 0;
		for (;;) {
			const slice = await readTranscriptEntry({
				root,
				key,
				entryId: entry.id,
				sourceId: entry.sourceId,
				offset,
			});
			slices.push(slice.text);
			if (slice.nextOffset === undefined) break;
			offset = slice.nextOffset;
		}
		const full = slices.join("");
		expect(full).toBe(raw);
		expect(Array.from(full).at(-21)).toBe("😀");
		expect(slices[0]).toHaveLength(7_999);
		expect(slices[1]!.startsWith("😀")).toBe(true);
	} finally {
		await cleanup(seeded);
	}
});

function longFailedTurn(total: number): Message[] {
	const model = {
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "deepseek-v4.1-flash",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const out: Message[] = [userMessage("ORIGINAL_LONG_REQUIREMENT", 1)];
	let call = 0;
	while (out.length < total - 2) {
		if ((total - 2 - out.length) % 2 === 1) {
			out.push({
				role: "developer",
				content: [{ type: "text", text: `notice ${out.length}` }],
				timestamp: 2,
			} as Message);
			continue;
		}
		out.push({
			role: "assistant",
			content: [{ type: "toolCall", id: `call-${call}`, name: "read", arguments: { path: `file-${call}.txt` } }],
			stopReason: "toolUse",
			...model,
			timestamp: 3 + call * 2,
		} as Message);
		out.push({
			role: "toolResult",
			toolCallId: `call-${call}`,
			toolName: "read",
			content: [{ type: "text", text: `result ${call}` }],
			timestamp: 4 + call * 2,
		} as Message);
		call++;
	}
	out.push({
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "network interrupted before the reply",
		...model,
		timestamp: 10_000,
	} as Message);
	return out;
}

test("a 102-message failed turn keeps one recovery key across live trim, refresh and restart", async () => {
	const seeded = await seedSession(() => longFailedTurn(102));
	try {
		const root = { sessionDir: seeded.sessionDir, blobRoots: [] };
		const key = { presetId: "default", sessionId: seeded.sessionId };
		// Refresh / restart both go through the persisted file with no in-memory
		// state, so two independent reads must agree with each other.
		const first = await readTranscriptPage({ root, key, limit: 100 });
		const second = await readTranscriptPage({ root, key, limit: 100 });
		const expected = transcriptEntriesFromMessages(longFailedTurn(102)).findLast(
			entry => entry.recovery,
		)?.recovery?.key;
		expect(expected).toBeDefined();
		expect(first.entries.findLast(entry => entry.recovery)?.recovery?.key).toBe(expected);
		expect(second.entries.findLast(entry => entry.recovery)?.recovery?.key).toBe(expected);

		// The live worker projects only the last 100 messages but must compute
		// recovery identity from the complete turn.
		const all = longFailedTurn(102);
		const live = transcriptEntriesFromMessages(all.slice(2), false, undefined, {
			recovery: { messages: all, offset: 2 },
		});
		expect(live.findLast(entry => entry.recovery)?.recovery?.key).toBe(expected);
		expect(live.findLast(entry => entry.recovery)?.recovery?.prompt).toBe("ORIGINAL_LONG_REQUIREMENT");
	} finally {
		await cleanup(seeded);
	}
});
