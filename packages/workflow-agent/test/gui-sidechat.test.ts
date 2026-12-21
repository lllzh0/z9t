import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { RuntimeScope } from "@z9t/workflow-ui-protocol";
import { ChatWorkQueue, chatGroupKey } from "../src/gui/chat-work";
import { SideChatService, type SideChatSession } from "../src/gui/sidechat";

const scope: RuntimeScope = {
	kind: "runtime",
	projectId: "project-1",
	presetId: "default",
	sessionId: "session-1",
	generation: 2,
};

interface Call {
	promptText: string;
	tools?: false;
	history: readonly unknown[];
	conversationKey?: string;
	signal?: AbortSignal;
}

class FakeSession implements SideChatSession {
	calls: Call[] = [];
	reply = "侧聊回答";
	fail?: Error;
	hold = false;
	async runEphemeralTurn(options: Call): Promise<{ replyText: string; assistantMessage: unknown }> {
		this.calls.push({ ...options, history: [...(options.history ?? [])] });
		if (this.fail) throw this.fail;
		options.signal?.throwIfAborted();
		if (this.hold) {
			await new Promise((_, reject) => {
				options.signal?.addEventListener("abort", () => reject(new Error("aborted by side chat")), { once: true });
			});
		}
		return { replyText: this.reply, assistantMessage: { role: "assistant", side: true } };
	}
}

async function fixture(overrides: { scope?: RuntimeScope; scopeRef?: { current: RuntimeScope } } = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-sidechat-"));
	const session = new FakeSession();
	const ref = overrides.scopeRef ?? { current: overrides.scope ?? scope };
	const service = new SideChatService({ session, scope: () => ref.current, dir });
	return { dir, session, service, ref, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

test("side chat runs without tools and keeps one conversation key per channel", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		const first = await service.submit(scope, "main", "解释一下", new AbortController().signal);
		expect(first).toMatchObject({ channelId: "main", replyText: "侧聊回答", scope });
		expect(session.calls[0]).toMatchObject({ promptText: "解释一下", tools: false });
		const firstKey = session.calls[0]?.conversationKey;
		expect(firstKey).toBeString();
		expect(session.calls[0]?.history).toEqual([]);

		await service.submit(scope, "main", "继续", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).toBe(firstKey);
		expect(session.calls[1]?.history).toHaveLength(2);
		expect(session.calls[1]?.history[0]).toMatchObject({ role: "user", content: "解释一下" });
	} finally {
		await cleanup();
	}
});

test("another channel and stale scopes never share context", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		await service.submit(scope, "channel-a", "A 的问题", new AbortController().signal);
		await service.submit(scope, "channel-b", "B 的问题", new AbortController().signal);
		expect(session.calls[0]?.conversationKey).not.toBe(session.calls[1]?.conversationKey);
		expect(session.calls[1]?.history).toEqual([]);
		const stale = { ...scope, generation: scope.generation - 1 };
		await expect(service.submit(stale, "channel-a", "旧会话", new AbortController().signal)).rejects.toMatchObject({
			code: "stale_scope",
		});
		expect(session.calls).toHaveLength(2);
	} finally {
		await cleanup();
	}
});

test("a Soul choice survives reopening the same chat group and stays out of other groups", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.setSoul(scope, "channel-a", "radio");
		await service.setSoul(scope, "channel-b", "direct");
		// Soul-only groups have no records yet but still belong in the picker.
		const groups = await service.history(scope, "channel-a");
		expect(groups.groups.map(group => group.channelId)).toEqual(["channel-a", "channel-b"]);
		const reopened = { ...scope, generation: scope.generation + 1 };
		const restored = new SideChatService({ session, scope: () => reopened, dir });
		expect(await restored.soul(reopened, "channel-a")).toBe("radio");
		expect(await restored.soul(reopened, "channel-b")).toBe("direct");
		expect(await restored.soul(reopened, "main")).toBe("default");
		await expect(restored.setSoul(scope, "channel-a", "dry-humor")).rejects.toMatchObject({ code: "stale_scope" });
		await restored.setSoul(reopened, "channel-a", "default");
		expect(await restored.soul(reopened, "channel-a")).toBe("default");
	} finally {
		await cleanup();
	}
});

test("stop aborts the in-flight turn and rotates the conversation key", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		const pending = service.submit(scope, "main", "慢问题", new AbortController().signal);
		await Bun.sleep(10);
		await service.stop(scope, "main");
		await expect(pending).rejects.toThrow();
		session.hold = false;
		const keyBefore = session.calls[0]?.conversationKey;
		await service.submit(scope, "main", "重试", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).not.toBe(keyBefore);
	} finally {
		await cleanup();
	}
});

test("a failed turn is not persisted and rotates the conversation key", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.fail = new Error("该模型不支持 tools:false");
		await expect(service.submit(scope, "main", "会失败", new AbortController().signal)).rejects.toThrow(
			"tools:false",
		);
		session.fail = undefined;
		await service.submit(scope, "main", "重试", new AbortController().signal);
		expect(await service.list("main")).toHaveLength(1);
		expect((await service.list("main"))[0]?.prompt).toBe("重试");
	} finally {
		await cleanup();
	}
});

test("a channel label reused after activation starts a new conversation", async () => {
	const ref = { current: scope };
	const { service, session, cleanup } = await fixture({ scopeRef: ref });
	try {
		await service.submit(scope, "main", "A 的问题", new AbortController().signal);
		const aKey = session.calls[0]?.conversationKey;
		const bScope = { ...scope, sessionId: "session-2", generation: 3 };
		ref.current = bScope;
		await service.submit(bScope, "main", "B 的问题", new AbortController().signal);
		expect(session.calls[1]?.conversationKey).not.toBe(aKey);
		expect(session.calls[1]?.history).toEqual([]);
		ref.current = scope;
		await service.submit(scope, "main", "A 继续", new AbortController().signal);
		expect(session.calls[2]?.history).toHaveLength(2);
	} finally {
		await cleanup();
	}
});

test("only one side-chat request runs at a time across channels", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		const pending = service.submit(scope, "channel-a", "慢问题", new AbortController().signal);
		await Bun.sleep(10);
		await expect(service.submit(scope, "channel-b", "另一个", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		await service.stop(scope, "channel-a");
		await expect(pending).rejects.toThrow();
	} finally {
		await cleanup();
	}
});

test("completed replies persist and reload for a restarted service", async () => {
	const { dir, service, session, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "第一问", new AbortController().signal);
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		const records = await restarted.list("main");
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ channelId: "main", prompt: "第一问", replyText: "侧聊回答" });
		await expect(
			restarted.submit({ ...scope, sessionId: "session-2" }, "main", "x", new AbortController().signal),
		).rejects.toMatchObject({ code: "stale_scope" });
	} finally {
		await cleanup();
	}
});

test("an empty prompt and concurrent submits are rejected before inference", async () => {
	const { service, session, cleanup } = await fixture();
	try {
		session.hold = true;
		await expect(service.submit(scope, "main", "  ", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		const first = service.submit(scope, "main", "进行中", new AbortController().signal);
		await expect(service.submit(scope, "main", "又一个", new AbortController().signal)).rejects.toMatchObject({
			code: "invalid",
		});
		await service.stop(scope, "main");
		await expect(first).rejects.toThrow();
		expect(session.calls).toHaveLength(1);
	} finally {
		await cleanup();
	}
});

test("side chat ignores unsolicited dispatches and cancellation cannot enqueue model-proposed work", async () => {
	const { dir, session, cleanup } = await fixture();
	const proposals: string[] = [];
	const service = new SideChatService({
		session,
		scope: () => scope,
		dir,
		persona: async ({ text }) => ({ task: text, replyText: "已开始", assistantMessage: {} }),
		confirmWork: async ({ task }) => {
			proposals.push(task);
			return undefined;
		},
	});
	try {
		await service.submit(scope, "main", "旧版请求");
		await service.submit(scope, "main", "仅讨论", undefined, false);
		expect(await service.work(scope, "main")).toEqual([]);
		const cancelled = await service.submit(scope, "main", "派单申请", undefined, true);
		expect(proposals).toEqual(["派单申请"]);
		expect(cancelled.replyText).not.toContain("已开始");
		expect(await service.work(scope, "main")).toEqual([]);
	} finally {
		await cleanup();
	}
});

test("chat can keep talking while dispatched work runs and its result stays in the originating channel", async () => {
	const { dir, session, cleanup } = await fixture();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<{ status: "completed"; receipt: string }>();
	const delivered = Promise.withResolvers<void>();
	let runId: string | undefined;
	const service = new SideChatService({
		session,
		scope: () => scope,
		dir,
		persona: async ({ text }) => ({
			replyText: text === "帮我查构建" ? "我让后台看看。" : "继续聊。",
			assistantMessage: { role: "assistant" },
			...(text === "帮我查构建" ? { task: "查构建" } : {}),
		}),
		confirmWork: async () => ({ mode: "execute", approvalMode: "manual" }),
		runWork: async ({ id, task, mode, approvalMode, onStarted }) => {
			runId = id;
			expect([task, mode, approvalMode]).toEqual(["查构建", "execute", "manual"]);
			onStarted();
			started.resolve();
			return finish.promise;
		},
		formatWork: async ({ receipt }) => {
			expect(receipt).toBe("依赖下载失败");
			delivered.resolve();
			return "查到了，依赖下载失败。";
		},
	});
	try {
		const first = await service.submit(scope, "personal", "帮我查构建", undefined, true);
		expect(first.work?.status).toBe("queued");
		await started.promise;
		expect(runId).toBe(first.work!.id);
		await expect(service.submit(scope, "personal", "说点别的")).resolves.toMatchObject({ replyText: "继续聊。" });
		expect(await service.work(scope, "another")).toEqual([]);
		finish.resolve({ status: "completed", receipt: "依赖下载失败" });
		await delivered.promise;
		for (
			let attempt = 0;
			attempt < 40 && (await service.work(scope, "personal"))[0]?.status !== "completed";
			attempt++
		)
			await Bun.sleep(5);
		expect(await service.work(scope, "personal")).toEqual([
			expect.objectContaining({ id: first.work!.id, status: "completed", replyText: "查到了，依赖下载失败。" }),
		]);
		const reopened = new SideChatService({ session, scope: () => scope, dir });
		expect(await reopened.work(scope, "personal")).toMatchObject([{ id: first.work!.id, status: "completed" }]);
	} finally {
		await cleanup();
	}
});

test("permanent delete purges only that session's records, souls and work receipts", async () => {
	const ref = { current: scope };
	const { dir, service, cleanup } = await fixture({ scopeRef: ref });
	try {
		await service.submit(scope, "main", "A 的旁问", new AbortController().signal);
		await service.submit(scope, "extra", "A 另一個频道", new AbortController().signal);
		await service.setSoul(scope, "main", "radio");
		await service.setSoul(scope, "extra", "radio");
		// A custom channel needs no record to keep a soul choice or a work receipt.
		await service.setSoul(scope, "soul-only", "radio");
		const queue = new ChatWorkQueue({
			dir,
			scope: () => scope,
			run: async () => ({ status: "completed" as const }),
		});
		await queue.enqueue({ scope, channelId: "work-only", task: "执行任务", mode: "execute", approvalMode: "manual" });
		for (let attempt = 0; attempt < 100; attempt++) {
			if ((await queue.list(scope, "work-only"))[0]?.status === "completed") break;
			await Bun.sleep(5);
		}
		const otherSession = { ...scope, sessionId: "session-2" };
		ref.current = otherSession;
		await service.submit(otherSession, "main", "B 的旁问", new AbortController().signal);
		await service.setSoul(otherSession, "main", "direct");
		await service.setSoul(otherSession, "soul-only", "direct");
		ref.current = scope;
		const groupA = chatGroupKey(scope, "main");
		const groupExtra = chatGroupKey(scope, "extra");
		const groupSoulOnly = chatGroupKey(scope, "soul-only");
		const groupWorkOnly = chatGroupKey(scope, "work-only");
		const groupB = chatGroupKey(otherSession, "main");
		const groupBSoulOnly = chatGroupKey(otherSession, "soul-only");
		await fs.mkdir(path.join(dir, "chat-work", groupA), { recursive: true });
		await Bun.write(path.join(dir, "chat-work", groupA, "receipt.json"), "SIDE_WORK_A");
		await fs.mkdir(path.join(dir, "chat-work", groupB), { recursive: true });
		await Bun.write(path.join(dir, "chat-work", groupB, "receipt.json"), "SIDE_WORK_B");

		const purged = await service.purgeSession({
			projectId: scope.projectId,
			presetId: scope.presetId,
			sessionId: scope.sessionId,
		});
		expect(purged.records).toBe(2);
		expect(await service.list("main", scope)).toEqual([]);
		expect(await service.list("extra", scope)).toEqual([]);
		expect(await service.list("main", otherSession)).toHaveLength(1);
		expect(await Bun.file(service.file).text()).not.toContain("A 的旁问");
		expect(await Bun.file(service.file).text()).toContain("B 的旁问");
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupA}.json`)).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupExtra}.json`)).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupSoulOnly}.json`)).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupSoulOnly}.meta.json`)).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupB}.json`)).exists()).toBe(true);
		expect(await Bun.file(path.join(dir, "chat-souls", `${groupBSoulOnly}.json`)).exists()).toBe(true);
		expect(await Bun.file(path.join(dir, "chat-work", groupA, "receipt.json")).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-work", groupWorkOnly, "meta.json")).exists()).toBe(false);
		expect(await Bun.file(path.join(dir, "chat-work", groupB, "receipt.json")).exists()).toBe(true);
		// A restart sees the same purged file: deleted side chats do not return.
		const reopened = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
		expect(await reopened.list(undefined, scope)).toEqual([]);
		expect(await reopened.list(undefined, otherSession)).toHaveLength(1);
	} finally {
		await cleanup();
	}
});

test("a restarted or re-activated service replays exactly the visible group records", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "第一问", new AbortController().signal);
		await service.submit(scope, "main", "第二问", new AbortController().signal);
		const visible = await service.history(scope, "main");
		expect(visible.includeHistory).toBe(true);
		expect(visible.records.map(record => [record.prompt, record.replyText])).toEqual([
			["第一问", "侧聊回答"],
			["第二问", "侧聊回答"],
		]);
		// A restart (as after the worker is replaced) sees the same records and
		// sends them as the mock model's history on the next ask.
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		const reloaded = await restarted.history(scope, "main");
		expect(reloaded.records).toEqual(visible.records);
		session.calls.length = 0;
		await restarted.submit(scope, "main", "第三问", new AbortController().signal);
		const sent = session.calls.at(-1)?.history as { role: string; content: unknown }[];
		expect(sent).toHaveLength(4);
		expect(sent[0]).toMatchObject({ role: "user", content: "第一问" });
		expect(sent[1]).toMatchObject({ role: "assistant" });
		expect(JSON.stringify(sent)).toContain("侧聊回答");
		expect(JSON.stringify(sent)).toContain("第二问");

		// A new activation generation (switch away and back) keeps this session's
		// own group history without inheriting another session's.
		const reactivated = { ...scope, generation: scope.generation + 1 };
		const switched = new SideChatService({ session, scope: () => reactivated, dir });
		const afterSwitch = await switched.history(reactivated, "main");
		expect(afterSwitch.records).toHaveLength(3);
		session.calls.length = 0;
		await switched.submit(reactivated, "main", "回来继续", new AbortController().signal);
		const afterHistory = session.calls.at(-1)?.history as { content: unknown }[];
		expect(afterHistory).toHaveLength(6);
		expect(JSON.stringify(afterHistory)).toContain("第三问");
	} finally {
		await cleanup();
	}
});

test("resetting the context keeps old turns readable but sends none of them", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "旧问题", new AbortController().signal);
		const reset = await service.setContext(scope, "main", false);
		expect(reset.includeHistory).toBe(false);
		expect(reset.records.map(record => record.prompt)).toEqual(["旧问题"]);
		// The reset is persistent: a restarted service starts from the same place.
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		expect((await restarted.history(scope, "main")).includeHistory).toBe(false);
		session.calls.length = 0;
		await restarted.submit(scope, "main", "新上下文", new AbortController().signal);
		expect(session.calls.at(-1)?.history).toEqual([]);

		// The old turn is still shown, and choosing to include it replays both
		// recorded turns exactly once.
		const included = await restarted.setContext(scope, "main", true);
		expect(included.includeHistory).toBe(true);
		expect(included.records.map(record => record.prompt)).toEqual(["旧问题", "新上下文"]);
		session.calls.length = 0;
		await restarted.submit(scope, "main", "带入后继续", new AbortController().signal);
		const history = session.calls.at(-1)?.history as { role: string; content: unknown }[];
		expect(history).toHaveLength(4);
		expect(JSON.stringify(history)).toContain("旧问题");
		expect(JSON.stringify(history)).toContain("新上下文");
	} finally {
		await cleanup();
	}
});

test("a reset watermark keeps post-reset turns in context across refresh and restart", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "Q1", new AbortController().signal);
		const reset = await service.setContext(scope, "main", false);
		expect(reset).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		// A same-worker refresh between reset and the next ask reports the same
		// watermark instead of pretending nothing is excluded.
		const refreshed = await service.history(scope, "main");
		expect(refreshed).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		expect(refreshed.records.map(record => record.prompt)).toEqual(["Q1"]);

		session.calls.length = 0;
		await service.submit(scope, "main", "Q2", new AbortController().signal);
		expect(session.calls.at(-1)?.history).toEqual([]);
		const afterQ2 = await service.history(scope, "main");
		expect(afterQ2.records.map(record => record.prompt)).toEqual(["Q1", "Q2"]);
		expect(afterQ2).toMatchObject({ includeHistory: false, excludedRecords: 1 });

		// Q2 happened after the reset, so Q3 must replay Q2/A2 (never Q1).
		session.calls.length = 0;
		await service.submit(scope, "main", "Q3", new AbortController().signal);
		const q3History = session.calls.at(-1)?.history as { role: string; content: unknown }[];
		expect(q3History).toHaveLength(2);
		expect(JSON.stringify(q3History)).toContain("Q2");
		expect(JSON.stringify(q3History)).not.toContain("Q1");

		// A restart keeps the same split: Q2/Q3 remain context, Q1 stays history.
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		const restartedHistory = await restarted.history(scope, "main");
		expect(restartedHistory).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		expect(restartedHistory.records.map(record => record.prompt)).toEqual(["Q1", "Q2", "Q3"]);
		session.calls.length = 0;
		await restarted.submit(scope, "main", "Q4", new AbortController().signal);
		const q4History = session.calls.at(-1)?.history as { role: string; content: unknown }[];
		expect(q4History).toHaveLength(4);
		expect(JSON.stringify(q4History)).toContain("Q2");
		expect(JSON.stringify(q4History)).toContain("Q3");
		expect(JSON.stringify(q4History)).not.toContain("Q1");

		// Bringing history back removes the watermark for all visible turns.
		const included = await restarted.setContext(scope, "main", true);
		expect(included).toMatchObject({ includeHistory: true, excludedRecords: 0 });
		session.calls.length = 0;
		await restarted.submit(scope, "main", "Q5", new AbortController().signal);
		expect((session.calls.at(-1)?.history as unknown[]).length).toBe(8);
	} finally {
		await cleanup();
	}
});

test("groups are scoped by project, preset and session, and a purged session leaves none", async () => {
	const ref = { current: scope };
	const { dir, session, service, cleanup } = await fixture({ scopeRef: ref });
	try {
		await service.submit(scope, "alpha", "A 组", new AbortController().signal);
		await service.submit(scope, "beta", "B 组", new AbortController().signal);
		const groups = await service.history(scope, "alpha");
		expect(groups.groups.map(group => group.channelId).sort()).toEqual(["alpha", "beta"]);
		expect(groups.groups.find(group => group.channelId === "beta")?.records).toBe(1);

		const otherPreset = { ...scope, presetId: "other" };
		ref.current = otherPreset;
		const other = new SideChatService({ session, scope: () => otherPreset, dir });
		expect((await other.history(otherPreset, "alpha")).groups).toEqual([]);
		expect((await other.history(otherPreset, "alpha")).records).toEqual([]);

		ref.current = scope;
		await service.purgeSession({
			projectId: scope.projectId,
			presetId: scope.presetId,
			sessionId: scope.sessionId,
		});
		const reopened = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
		const purged = await reopened.history(scope, "alpha");
		expect(purged.records).toEqual([]);
		expect(purged.groups).toEqual([]);
	} finally {
		await cleanup();
	}
});

test("a group list reflects each session separately and never resurrects deleted records", async () => {
	const ref = { current: scope };
	const { dir, session, service, cleanup } = await fixture({ scopeRef: ref });
	try {
		await service.submit(scope, "main", "保留的会话", new AbortController().signal);
		await service.setContext(scope, "reset-only", false);
		const otherSession = { ...scope, sessionId: "session-2" };
		ref.current = otherSession;
		await service.submit(otherSession, "main", "另一个会话", new AbortController().signal);
		ref.current = scope;
		const first = await service.history(scope, "reset-only");
		// Resetting an empty group records intent but excludes nothing yet; the
		// group still appears because its context marker is a local artifact.
		expect(first.includeHistory).toBe(true);
		expect(first.excludedRecords).toBe(0);
		expect(first.records).toEqual([]);
		expect(first.groups.map(group => group.channelId)).toEqual(["main", "reset-only"]);
		// Purging the first session also removes the context decision and the
		// reset-only group that had no records.
		await service.purgeSession({
			projectId: scope.projectId,
			presetId: scope.presetId,
			sessionId: scope.sessionId,
		});
		const purged = new SideChatService({ session, scope: () => otherSession, dir });
		const after = await purged.history(otherSession, "main");
		expect(after.records.map(record => record.prompt)).toEqual(["另一个会话"]);
		expect(after.groups.map(group => group.channelId)).toEqual(["main"]);
		expect((await purged.history(otherSession, "reset-only")).includeHistory).toBe(true);
	} finally {
		await cleanup();
	}
});
test("a warmed cache in another worker cannot resurrect a purged record", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-sidechat-cache-"));
	const serviceA = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
	const otherSession = { ...scope, sessionId: "session-2" };
	const serviceB = new SideChatService({ session: new FakeSession(), scope: () => otherSession, dir });
	try {
		await serviceA.submit(scope, "main", "A_MUST_STAY_DELETED", new AbortController().signal);
		// Warm its cache with A's record before the other worker purges it.
		expect(await serviceB.list()).toHaveLength(1);
		await serviceA.purgeSession({
			projectId: scope.projectId,
			presetId: scope.presetId,
			sessionId: scope.sessionId,
		});
		await serviceB.submit(otherSession, "main", "B_AFTER_PURGE", new AbortController().signal);
		const stored = await Bun.file(serviceA.file).text();
		expect(stored).not.toContain("A_MUST_STAY_DELETED");
		expect(stored).toContain("B_AFTER_PURGE");
		const reopened = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
		expect(await reopened.list(undefined, scope)).toEqual([]);
		expect(await reopened.list(undefined, otherSession)).toHaveLength(1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("purge serializes with a concurrent submit from another worker", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gui-sidechat-lock-"));
	const serviceA = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
	const otherSession = { ...scope, sessionId: "session-2" };
	const serviceB = new SideChatService({ session: new FakeSession(), scope: () => otherSession, dir });
	try {
		await serviceA.submit(scope, "main", "A_OLD_RECORD", new AbortController().signal);
		await Promise.all([
			serviceA.purgeSession({
				projectId: scope.projectId,
				presetId: scope.presetId,
				sessionId: scope.sessionId,
			}),
			serviceB.submit(otherSession, "main", "B_CONCURRENT_RECORD", new AbortController().signal),
		]);
		const stored = await Bun.file(serviceA.file).text();
		expect(stored).not.toContain("A_OLD_RECORD");
		expect(stored).toContain("B_CONCURRENT_RECORD");
		const reopened = new SideChatService({ session: new FakeSession(), scope: () => scope, dir });
		expect(await reopened.list(undefined, scope)).toEqual([]);
		expect(await reopened.list(undefined, otherSession)).toHaveLength(1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("a v1 reset upgrades once so later turns enter the context", async () => {
	const { dir, session, service, cleanup } = await fixture();
	try {
		await service.submit(scope, "main", "Q1", new AbortController().signal);
		// Simulate the previous release's boolean file, which has no watermark.
		const contextFile = path.join(dir, "chat-context", `${chatGroupKey(scope, "main")}.json`);
		await fs.mkdir(path.dirname(contextFile), { recursive: true });
		await Bun.write(contextFile, JSON.stringify({ version: 1, includeHistory: false }));

		const refreshed = await service.history(scope, "main");
		expect(refreshed).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		expect(refreshed.records.map(record => record.prompt)).toEqual(["Q1"]);
		expect(JSON.parse(await Bun.file(contextFile).text())).toEqual({ version: 2, resetAfter: 1 });

		session.calls.length = 0;
		await service.submit(scope, "main", "Q2", new AbortController().signal);
		expect(session.calls.at(-1)?.history).toEqual([]);
		const afterQ2 = await service.history(scope, "main");
		// The pre-upgrade record stays excluded; Q2 is context, not a new exclusion.
		expect(afterQ2).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		expect(afterQ2.records.map(record => record.prompt)).toEqual(["Q1", "Q2"]);

		session.calls.length = 0;
		await service.submit(scope, "main", "Q3", new AbortController().signal);
		const q3History = session.calls.at(-1)?.history as { role: string; content: unknown }[];
		expect(q3History).toHaveLength(2);
		expect(JSON.stringify(q3History)).toContain("Q2");
		expect(JSON.stringify(q3History)).not.toContain("Q1");

		// Restarting after the migration keeps Q2/Q3 as context instead of
		// collapsing back to "exclude everything".
		const restarted = new SideChatService({ session, scope: () => scope, dir });
		const restartedHistory = await restarted.history(scope, "main");
		expect(restartedHistory).toMatchObject({ includeHistory: false, excludedRecords: 1 });
		session.calls.length = 0;
		await restarted.submit(scope, "main", "Q4", new AbortController().signal);
		const q4History = session.calls.at(-1)?.history as { content: unknown }[];
		expect(q4History).toHaveLength(4);
		expect(JSON.stringify(q4History)).toContain("Q2");
		expect(JSON.stringify(q4History)).toContain("Q3");
		expect(JSON.stringify(q4History)).not.toContain("Q1");
	} finally {
		await cleanup();
	}
});
