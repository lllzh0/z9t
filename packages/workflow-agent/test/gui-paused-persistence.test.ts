import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { GUI_PROTOCOL_VERSION, type GuiCommand, type RuntimeScope } from "@z9t/workflow-ui-protocol";
import { WorkerRuntime } from "../src/gui/worker";
import { GuiWorkerClient } from "../src/gui/worker-client";
import {
	MAX_PAUSED_FILE_BYTES,
	loadPausedEntries,
	pauseScopeKey,
	pausedMessagesFile,
	savePausedEntries,
	type PausedEntry,
} from "../src/gui/paused-messages";
import { atomicJson } from "../src/storage";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function latestText(request: { messages: { role: string; content: unknown }[] }): string | undefined {
	const content = request.messages.findLast(message => message.role === "user")?.content;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(part => (part as { text?: string }).text ?? "").join("\n")
				: undefined;
	return text?.split("\n").at(-1);
}

test(
	"paused messages and images survive a worker restart and require an explicit session-scoped resume or discard",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		try {
			await using cleanup = new AsyncDisposableStack();
			process.env.PRODUCT_TEST_KEY = "local-fixture-key";
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const original = "PAUSE_PERSIST_ORIGINAL";
			const followUp = "PAUSE_PERSIST_IMAGE";
			const steer = "PAUSE_PERSIST_STEER";
			f.respond(request =>
				latestText(request) === original
					? {
							timedStream: [{ delayMs: 0, delta: { role: "assistant", content: "正在处理" } }],
							finishDelayMs: 4_000,
						}
					: { text: "已收到" },
			);
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			cleanup.defer(() => client.close());
			const firstScope = await client.waitReady();
			const target = firstScope.runtime;
			const sessionId = target.sessionId;
			const submit = (value: Record<string, unknown>) =>
				client.execute({
					v: GUI_PROTOCOL_VERSION,
					commandId: Bun.randomUUIDv7(),
					controllerId: "paused-persist",
					type: "chat.submit",
					target,
					...value,
				} as GuiCommand);
			expect((await submit({ text: original })).ok).toBe(true);
			for (let n = 0; n < 400 && !f.requests.length; n++) await Bun.sleep(10);
			expect(f.requests).toHaveLength(1);
			const running = (await client.snapshot()).runtime!;
			expect((await submit({ text: followUp, images: [{ mimeType: "image/png", data: PNG }] })).ok).toBe(true);
			expect((await submit({ text: steer, delivery: "steer", steeringRunId: running.steeringRunId })).ok).toBe(true);
			for (let n = 0; n < 400; n++) {
				const queued = (await client.snapshot()).runtime?.queuedMessages ?? [];
				if (queued.length === 2) break;
				await Bun.sleep(10);
			}
			expect(
				(
					await client.execute({
						v: GUI_PROTOCOL_VERSION,
						commandId: Bun.randomUUIDv7(),
						controllerId: "paused-persist",
						type: "chat.stop",
						target,
					})
				).ok,
			).toBe(true);
			for (let n = 0; n < 500; n++) {
				const runtime = (await client.snapshot()).runtime;
				if (runtime?.status === "idle" && runtime.pausedMessages?.length === 2) break;
				await Bun.sleep(10);
			}
			const paused = (await client.snapshot()).runtime?.pausedMessages ?? [];
			expect(paused.map(item => item.text).sort()).toEqual([followUp, steer].sort());
			expect(paused.find(item => item.text === followUp)).toMatchObject({ imageCount: 1 });
			expect(JSON.stringify(paused)).not.toContain(PNG);
			const file = pausedMessagesFile(f.home, sessionId);
			const stored = (await Bun.file(file).json()) as {
				entries: { text: string; images?: { data: string; mimeType: string }[] }[];
			};
			expect(stored.entries.map(entry => entry.text)).toEqual(expect.arrayContaining([followUp, steer]));
			const storedImage = stored.entries.find(entry => entry.text === followUp)?.images?.[0];
			expect(storedImage?.data.length).toBeGreaterThan(0);
			expect(storedImage?.mimeType).toMatch(/^image\//);
			if (process.platform !== "win32") expect((await fs.stat(file)).mode & 0o077).toBe(0);

			await client.close();
			const restarted = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				resumeSessionId: sessionId,
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			cleanup.defer(() => restarted.close());
			const secondScope = await restarted.waitReady();
			let nextTarget = secondScope.runtime;
			expect(nextTarget.sessionId).toBe(sessionId);
			const afterRestart = (await restarted.snapshot()).runtime!;
			expect(afterRestart.pausedMessages?.map(item => item.text).sort()).toEqual([followUp, steer].sort());
			expect(afterRestart.pausedMessages?.find(item => item.text === followUp)).toMatchObject({ imageCount: 1 });
			// Restart alone never sends a model request.
			await Bun.sleep(350);
			expect(f.requests).toHaveLength(1);

			// Editing keeps the item paused and invalidates pre-edit resume buttons.
			const oldId = afterRestart.pausedMessages!.find(item => item.text === followUp)!.id;
			const metadata = { v: GUI_PROTOCOL_VERSION, controllerId: "paused-persist", target: nextTarget } as const;
			const read = await restarted.execute({
				...metadata,
				commandId: Bun.randomUUIDv7(),
				type: "chat.paused.read",
				pauseId: oldId,
			});
			expect(read.data?.images).toMatchObject([{ data: storedImage!.data }]);
			const edited = await restarted.execute({
				...metadata,
				commandId: Bun.randomUUIDv7(),
				type: "chat.paused.edit",
				pauseId: oldId,
				text: followUp + "_EDIT",
				images: [{ data: PNG, mimeType: "image/png" }],
			});
			expect(edited.ok, edited.message).toBe(true);
			const stale = await restarted.execute({
				...metadata,
				commandId: Bun.randomUUIDv7(),
				type: "chat.paused.resume",
				pauseId: oldId,
			});
			expect(stale.data?.status).toBe("missing");
			const switched = await restarted.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-persist",
				type: "sessions.new",
				target: secondScope.workspace,
			});
			expect(switched.ok, switched.message).toBe(true);
			const foreignRuntime = (await restarted.snapshot()).runtime!;
			expect(foreignRuntime.pausedMessages ?? []).toEqual([]);
			const foreignRead = await restarted.execute({
				...metadata,
				commandId: Bun.randomUUIDv7(),
				type: "chat.paused.read",
				pauseId: oldId,
				target: foreignRuntime.scope,
			});
			expect(foreignRead.ok).toBe(false);
			expect(foreignRead.data).toBeUndefined();
			const back = await restarted.execute({
				...metadata,
				commandId: Bun.randomUUIDv7(),
				type: "sessions.activate",
				target: secondScope.workspace,
				session: afterRestart.session,
			});
			expect(back.ok, back.message).toBe(true);
			const restored = (await restarted.snapshot()).runtime!;
			expect(restored.pausedMessages?.map(item => [item.text, item.imageCount])).toEqual([
				[steer, undefined],
				[followUp + "_EDIT", 1],
			]);
			expect(JSON.stringify(restored)).not.toContain(PNG);
			nextTarget = restored.scope;
			const foreignTarget = foreignRuntime.scope;
			const foreignResume = await restarted.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-persist",
				type: "chat.paused.resume",
				target: foreignTarget,
				pauseId: afterRestart.pausedMessages!.find(item => item.text === followUp)!.id,
			});
			expect(foreignResume.ok).toBe(false);
			expect(f.requests).toHaveLength(1);

			const pause = (text: string) =>
				restarted
					.snapshot()
					.then(snapshot => snapshot.runtime?.pausedMessages?.find(item => item.text === text)!.id);
			const followUpId = await pause(followUp + "_EDIT");
			const resumed = await restarted.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-persist",
				type: "chat.paused.resume",
				target: nextTarget,
				pauseId: followUpId!,
			});
			expect(resumed).toMatchObject({ ok: true, data: { status: "resumed" } });
			for (let n = 0; n < 400 && f.requests.length < 2; n++) await Bun.sleep(10);
			expect(f.requests).toHaveLength(2);
			const userContent = JSON.stringify(
				f.requests[1]!.messages.findLast(message => message.role === "user")?.content,
			);
			expect(userContent).toContain(followUp + "_EDIT");
			expect(userContent.match(/data:image\/(?:png|webp|jpeg);base64,/g) ?? []).toHaveLength(1);

			const steerId = await pause(steer);
			const discarded = await restarted.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-persist",
				type: "chat.paused.discard",
				target: nextTarget,
				pauseId: steerId!,
			});
			expect(discarded).toMatchObject({ ok: true, data: { status: "discarded" } });
			expect((await restarted.snapshot()).runtime?.pausedMessages ?? []).toEqual([]);
			for (let n = 0; n < 200; n++) {
				if (!(await fs.stat(file).catch(() => undefined))) break;
				await Bun.sleep(10);
			}
			await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
			await Bun.sleep(200);
			expect(f.requests).toHaveLength(2);

			// Once decided, the session is switchable again and the new session has
			// no leaked paused items or replayable old id.
			const created = await restarted.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-persist",
				type: "sessions.new",
				target: secondScope.workspace,
			});
			expect(created.ok, created.message).toBe(true);
			const newRuntime = (await restarted.snapshot()).runtime!;
			expect(newRuntime.session.sessionId).not.toBe(sessionId);
			expect(newRuntime.pausedMessages ?? []).toEqual([]);
		} finally {
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

test(
	"corrupt or foreign persisted paused files are ignored without crashing the worker",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		try {
			await using cleanup = new AsyncDisposableStack();
			process.env.PRODUCT_TEST_KEY = "local-fixture-key";
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			f.respond(() => ({ text: "SEED_OK" }));
			const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
			cleanup.defer(() => client.close());
			const scope = await client.waitReady();
			const target = scope.runtime;
			const seeded = await client.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-corrupt",
				type: "chat.submit",
				target,
				text: "SEED_SESSION",
			});
			expect(seeded.ok, seeded.message).toBe(true);
			for (let n = 0; n < 400 && !f.requests.length; n++) await Bun.sleep(10);
			await client.close();
			const file = pausedMessagesFile(f.home, target.sessionId);
			await Bun.write(file, "{not valid json");

			const reopened = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				resumeSessionId: target.sessionId,
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			cleanup.defer(() => reopened.close());
			const second = await reopened.waitReady();
			expect((await reopened.snapshot()).runtime?.pausedMessages ?? []).toEqual([]);
			expect(f.requests).toHaveLength(1);
			expect(
				(
					await reopened.execute({
						v: GUI_PROTOCOL_VERSION,
						commandId: Bun.randomUUIDv7(),
						controllerId: "paused-corrupt",
						type: "sessions.new",
						target: second.workspace,
					})
				).ok,
			).toBe(true);
			const deletion = await reopened.execute({
				v: GUI_PROTOCOL_VERSION,
				commandId: Bun.randomUUIDv7(),
				controllerId: "paused-corrupt",
				type: "sessions.organize",
				target: second.workspace,
				session: { presetId: target.presetId, sessionId: target.sessionId },
				action: { kind: "delete", confirmed: true },
			});
			expect(deletion.ok).toBe(false);
			expect(deletion.message).toContain("暂停记录");
			expect(await Bun.file(file).text()).toBe("{not valid json");
			await reopened.close();

			// Valid JSON whose metadata or entry belongs to another session is
			// ignored instead of becoming resumable here.
			const foreign = {
				version: 1,
				projectId: second.runtime.projectId,
				presetId: second.runtime.presetId,
				sessionId: target.sessionId,
				savedAt: 1,
				entries: [
					{
						id: "foreign-entry",
						text: "FOREIGN_PAUSED_TEXT",
						queue: "steer",
						pausedAt: 1,
						sessionKey: `${second.runtime.projectId}\u0000${second.runtime.presetId}\u0000other-session`,
					},
				],
			};
			await Bun.write(file, JSON.stringify(foreign));
			const foreignClient = GuiWorkerClient.spawn({
				home: f.home,
				cwd: f.cwd,
				resumeSessionId: target.sessionId,
				readyTimeoutMs: HOST_TEST_TIMEOUT,
			});
			cleanup.defer(() => foreignClient.close());
			await foreignClient.waitReady();
			expect((await foreignClient.snapshot()).runtime?.pausedMessages ?? []).toEqual([]);
			expect(await Bun.file(file).exists()).toBe(true);
		} finally {
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 2,
);

function pausedEntry(scope: RuntimeScope, id: string, text: string): PausedEntry {
	return {
		id,
		text,
		queue: "steer",
		pausedAt: 1,
		sessionKey: pauseScopeKey(scope),
	};
}

function pausedRuntime(
	home: string,
	current: () => RuntimeScope,
	notices: { level: string; message: string }[],
	receipt: () => { admitted: boolean; error?: string } = () => ({ admitted: true }),
	queued: PausedEntry[] = [],
): WorkerRuntime {
	const host = {
		session: { clearQueue: () => ({ steering: queued.splice(0), followUp: [] }) },
		state: {
			home,
			ui: { notify: (notice: { level: string; message: string }) => notices.push(notice) },
			resources: { skills: [] },
		},
	} as never;
	const actions = {
		submit: async () => receipt(),
		stop: async (beforeAbort: () => boolean) => ({ mainStopped: beforeAbort() }),
	} as never;
	return new WorkerRuntime(host, current, actions, {} as never, {} as never, () => undefined);
}

test("a stale paused restore is discarded when the session or generation changes while reading", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-paused-restore-race-"));
	try {
		const scopeA: RuntimeScope = {
			kind: "runtime",
			projectId: "project",
			presetId: "default",
			sessionId: "session-a",
			generation: 1,
		};
		const scopeB: RuntimeScope = { ...scopeA, sessionId: "session-b" };
		await savePausedEntries(home, scopeA, [pausedEntry(scopeA, "pause-a", "A_PAUSED")]);
		await savePausedEntries(home, scopeB, [pausedEntry(scopeB, "pause-b", "B_PAUSED")]);
		let current = scopeA;
		const notices: { level: string; message: string }[] = [];
		const runtime = pausedRuntime(home, () => current, notices);
		const restoringA = runtime.sessionActivated();
		current = scopeB;
		const restoringB = runtime.sessionActivated();
		await Promise.all([restoringA, restoringB]);
		expect(runtime.pausedMessages().map(item => item.text)).toEqual(["B_PAUSED"]);
		expect(notices.filter(item => item.level === "info")).toHaveLength(1);
		expect(notices[0]?.message).toMatch(/恢复.*1.*不会自动/);
		// The discarded A result must not be lurking in memory.
		current = scopeA;
		expect(runtime.pausedMessages()).toEqual([]);

		// Same session id, newer generation: also stale.
		const sameSession: RuntimeScope = { ...scopeA, generation: 1 };
		let currentGeneration = sameSession;
		await savePausedEntries(home, sameSession, [pausedEntry(sameSession, "pause-gen", "GEN_PAUSED")]);
		const noticesGen: { level: string; message: string }[] = [];
		const generationRuntime = pausedRuntime(home, () => currentGeneration, noticesGen);
		const restoringOld = generationRuntime.sessionActivated();
		currentGeneration = { ...sameSession, generation: 2 };
		const restoringNew = generationRuntime.sessionActivated();
		await Promise.all([restoringOld, restoringNew]);
		expect(generationRuntime.pausedMessages().map(item => item.text)).toEqual(["GEN_PAUSED"]);
		expect(noticesGen.filter(item => item.level === "info")).toHaveLength(1);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("stop cannot erase unreadable paused data and reactivation after repair can restore it", async () => {
	await using home = await TempDir.create("@z9t-paused-unreadable-");
	const scope = capacityScope;
	const file = pausedMessagesFile(home.path(), scope.sessionId);
	const notices: { level: string; message: string }[] = [];
	await savePausedEntries(home.path(), scope, [pausedEntry(scope, "kept", "secret")]);
	const saved = await Bun.file(file).text();
	await Bun.write(file, "{broken");
	const queued: PausedEntry[] = [];
	const runtime = pausedRuntime(home.path(), () => scope, notices, undefined, queued);
	await runtime.sessionActivated();
	await runtime.stop();
	expect(await Bun.file(file).text()).toBe("{broken");
	queued.push(pausedEntry(scope, "later", "memory only"));
	await runtime.stop();
	const [later] = runtime.pausedMessages();
	expect(later?.memoryOnly).toBe(true);
	expect(await runtime.discardPausedMessage(later!.id)).toEqual({ status: "discarded" });
	expect(runtime.pausedMessagesPending()).toBe(0);
	expect(await Bun.file(file).text()).toBe("{broken");
	expect(notices.some(item => item.message.includes("暂停记录"))).toBe(true);
	await Bun.write(file, saved);
	await runtime.sessionActivated();
	expect(runtime.pausedMessages().map(item => item.id)).toEqual(["kept"]);
	await runtime.discardPausedMessage("kept");
	expect(await Bun.file(file).exists()).toBe(false);
});

test("paused resume keeps the durable copy until admission and warns when cleanup fails", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "z9t-paused-write-"));
	try {
		const scope: RuntimeScope = {
			kind: "runtime",
			projectId: "project",
			presetId: "default",
			sessionId: "session-write",
			generation: 1,
		};
		const file = pausedMessagesFile(home, scope.sessionId);
		await savePausedEntries(home, scope, [pausedEntry(scope, "pause-write", "KEEP_DURABLE")]);
		let receipt: { admitted: boolean; error?: string } = { admitted: false, error: "busy now" };
		const notices: { level: string; message: string }[] = [];
		const runtime = pausedRuntime(
			home,
			() => scope,
			notices,
			() => receipt,
		);
		expect(await runtime.restorePausedMessages()).toBe(1);

		// A refused submission leaves both memory and the durable entry intact.
		expect(await runtime.resumePausedMessage("pause-write")).toMatchObject({
			status: "refused",
			error: "busy now",
		});
		expect(runtime.pausedMessages().map(item => item.text)).toEqual(["KEEP_DURABLE"]);
		expect((await Bun.file(file).json()).entries).toHaveLength(1);

		// Make the durable file impossible to remove, then accept the send: the
		// message is still reported as sent, but the stale-copy warning is visible.
		await fs.rm(file, { force: true });
		await fs.mkdir(file);
		receipt = { admitted: true };
		expect(await runtime.resumePausedMessage("pause-write")).toEqual({ status: "resumed" });
		expect(runtime.pausedMessages()).toEqual([]);
		expect(notices.some(item => item.message.includes("本地暂停记录未能删除"))).toBe(true);

		expect(runtime.pausedMessagesPending()).toBe(1);
		await fs.rmdir(file);
		await savePausedEntries(home, scope, [pausedEntry(scope, "pause-write", "KEEP_DURABLE")]);
		await runtime.sessionActivated();
		expect(runtime.pausedMessages()).toEqual([]);
		for (let i = 0; runtime.pausedCleanupPending() && i < 100; i++) await Bun.sleep(30);
		expect(runtime.pausedMessagesPending()).toBe(0);
		expect(await Bun.file(file).exists()).toBe(false);

		// Discard persistence failure rolls back the in-memory removal and throws.
		const discardScope: RuntimeScope = { ...scope, sessionId: "session-discard-write" };
		const discardFile = pausedMessagesFile(home, discardScope.sessionId);
		await savePausedEntries(home, discardScope, [pausedEntry(discardScope, "pause-discard", "KEEP_DISCARD")]);
		const discardRuntime = pausedRuntime(home, () => discardScope, notices);
		expect(await discardRuntime.restorePausedMessages()).toBe(1);
		await fs.rm(discardFile, { force: true });
		await fs.mkdir(discardFile);
		await expect(discardRuntime.discardPausedMessage("pause-discard")).rejects.toThrow("丢弃未完成");
		expect(discardRuntime.pausedMessages().map(item => item.text)).toEqual(["KEEP_DISCARD"]);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

const capacityScope: RuntimeScope = {
	kind: "runtime",
	projectId: "项目",
	presetId: "default",
	sessionId: "session-capacity",
	generation: 1,
};

test(
	"near-limit image queues survive both the old indented file and a new save without auto-send",
	async () => {
		await using home = await TempDir.create("@z9t-paused-limit-");
		const scope = capacityScope;
		const file = pausedMessagesFile(home.path(), scope.sessionId);
		const bytes = Buffer.alloc(314_400);
		Buffer.from(PNG, "base64").copy(bytes);
		const image = { type: "image" as const, data: bytes.toString("base64"), mimeType: "image/png" };
		const entries = Array.from({ length: 20 }, (_, index) => ({
			...pausedEntry(scope, String(index), "暂停"),
			images: [image, image, image, image],
		}));
		const payload = {
			version: 1,
			projectId: scope.projectId,
			presetId: scope.presetId,
			sessionId: scope.sessionId,
			savedAt: Date.now(),
			entries,
		};
		// The old 4096-byte allowance could not cover the indentation of 80 images.
		entries[0]!.text += "x".repeat(MAX_PAUSED_FILE_BYTES - 5000 - Buffer.byteLength(JSON.stringify(payload)) - 1);
		await atomicJson(file, payload);
		expect((await fs.stat(file)).size).toBeGreaterThan(MAX_PAUSED_FILE_BYTES);
		const sends: string[] = [];
		const runtime = pausedRuntime(
			home.path(),
			() => scope,
			[],
			() => {
				sends.push("sent");
				return { admitted: true };
			},
		);
		await runtime.sessionActivated();
		expect(runtime.pausedMessages().map(item => item.imageCount)).toEqual(Array(20).fill(4));
		expect(sends).toEqual([]);

		entries[0]!.text += "x".repeat(5000);
		await savePausedEntries(home.path(), scope, entries);
		expect((await fs.stat(file)).size).toBe(MAX_PAUSED_FILE_BYTES);
		expect((await loadPausedEntries(home.path(), scope)).map(item => item.id)).toEqual(entries.map(item => item.id));

		// One extra byte must drop just the oldest item, not the entire file.
		entries[0]!.text += "x";
		await savePausedEntries(home.path(), scope, entries);
		expect((await fs.stat(file)).size).toBeLessThan(MAX_PAUSED_FILE_BYTES);
		expect((await loadPausedEntries(home.path(), scope)).map(item => item.id)).toEqual(
			entries.slice(1).map(item => item.id),
		);
	},
	HOST_TEST_TIMEOUT,
);

test("stop identifies memory-only pauses without disclosing text and saves the newest 20", async () => {
	await using home = await TempDir.create("@z9t-paused-overflow-");
	const scope = capacityScope;
	const notices: { level: string; message: string }[] = [];
	const queued = Array.from({ length: 21 }, (_, index) => pausedEntry(scope, String(index), "PRIVATE_" + index));
	const runtime = pausedRuntime(home.path(), () => scope, notices, undefined, queued);
	await runtime.stop();
	const paused = runtime.pausedMessages();
	expect(paused).toHaveLength(21);
	expect((await loadPausedEntries(home.path(), scope)).map(item => item.id)).toEqual(
		paused.slice(1).map(item => item.id),
	);
	const warning = notices.find(item => item.level === "warning");
	expect(warning?.message).toMatch(/第 1 条.*内存.*重启/);
	expect(warning?.message).not.toContain("PRIVATE_");
	await runtime.discardPausedMessage(paused.at(-1)!.id);
	expect((await loadPausedEntries(home.path(), scope))[0]?.id).toBe(paused[0]!.id);
});

test("paused restore skips undecodable and oversized rasters without dropping adjacent valid messages", async () => {
	await using home = await TempDir.create("@z9t-paused-validate-");
	const scope = capacityScope;
	const withImage = (id: string, data: string) => ({
		...pausedEntry(scope, id, "message"),
		images: [{ type: "image", data, mimeType: "image/png" }],
	});
	// PNG with 12,000 x 12,000 pixels in its header and a tiny data chunk.
	const oversized = "iVBORw0KGgoAAAANSUhEUgAALuAAAC7gCAYAAABRRYzxAAAAC0lEQVR4nGNggAEAAAoAAX+AdF4AAAAASUVORK5CYII=";
	await atomicJson(pausedMessagesFile(home.path(), scope.sessionId), {
		version: 1,
		...scope,
		savedAt: Date.now(),
		entries: [
			pausedEntry(scope, "before", "text"),
			withImage("oversized", oversized),
			withImage("truncated", PNG.slice(0, 48)),
			withImage("after", PNG),
		],
	});
	expect((await loadPausedEntries(home.path(), scope)).map(item => item.id)).toEqual(["before", "after"]);
});
