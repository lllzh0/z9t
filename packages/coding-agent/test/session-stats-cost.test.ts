import { expect, test } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildSessionContext } from "../src/session/session-context";
import type { SessionEntry } from "../src/session/session-entries";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";

function usage(total: number) {
	return {
		input: 100,
		output: 50,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 150,
		cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
	};
}

function assistant(provider: string, model: string, total?: number): AssistantMessage {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider,
		model,
		usage: usage(total ?? 0),
		stopReason: "stop",
		timestamp: 1,
	};
	if (total === undefined) delete (message as { usage?: unknown }).usage;
	return message;
}

test("session stats separate known accumulated cost from unpriced calls", () => {
	const models = new Map<string, unknown>([
		[
			"test/paid",
			{
				provider: "test",
				id: "paid",
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			},
		],
		[
			"test/free",
			{
				provider: "test",
				id: "free",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				pricingStatus: "free",
			},
		],
		[
			"test/included",
			{
				provider: "test",
				id: "included",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				pricingStatus: "included",
			},
		],
		[
			"test/unknown",
			{
				provider: "test",
				id: "unknown",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	]);
	const messages = [
		assistant("test", "paid", 1.25),
		assistant("test", "free", 0),
		assistant("test", "included", 0),
		assistant("test", "unknown", 0.5),
		assistant("test", "paid"),
		assistant("missing-provider", "missing-model", 0.25),
	];
	const branch = [
		{
			type: "model_usage",
			provider: "test",
			model: "paid",
			usage: usage(0.75),
		},
	];
	const agent = new Agent({
		initialState: {
			model: models.get("test/paid") as never,
			systemPrompt: ["Test"],
			tools: [],
			messages,
		},
	});
	const tracker = new SessionStatsTracker({
		session: { agent, systemPrompt: [] } as never,
		agent,
		sessionManager: {
			getBranchView: () => branch,
			getSessionFile: () => undefined,
		} as never,
		modelRegistry: {
			find: (provider: string, id: string) => models.get(`${provider}/${id}`) as never,
		} as never,
		model: () => undefined,
		sessionId: () => "session-cost",
	});
	const stats = tracker.getSessionStats();
	expect(stats.cost).toBeCloseTo(2.75, 8);
	expect(stats.knownCost).toBeCloseTo(2.0, 8);
	expect(stats.unpricedCalls).toBe(3);
});

test("task tool usage is priced per result resolved model without double-counting aggregate usage", () => {
	const models = new Map<string, unknown>([
		[
			"test/paid",
			{
				provider: "test",
				id: "paid",
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			},
		],
		[
			"test/free",
			{
				provider: "test",
				id: "free",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				pricingStatus: "free",
			},
		],
	]);
	const trackerFor = (messages: unknown[], branch: unknown[] = []) => {
		const agent = new Agent({
			initialState: {
				model: models.get("test/paid") as never,
				systemPrompt: ["Test"],
				tools: [],
				messages: messages as never,
			},
		});
		return new SessionStatsTracker({
			session: { agent, systemPrompt: [] } as never,
			agent,
			sessionManager: {
				getBranchView: () => branch,
				getSessionFile: () => undefined,
			} as never,
			modelRegistry: {
				find: (provider: string, id: string) => models.get(`${provider}/${id}`) as never,
			} as never,
			model: () => undefined,
			sessionId: () => "session-task-cost",
		});
	};
	const details = {
		usage: usage(1.0),
		results: [
			{
				resolvedModelIdentity: "test/paid@upstream",
				resolvedModel: "test/paid:high",
				requests: 2,
				usage: usage(0.4),
			},
			{ resolvedModel: "test/free", requests: 1, usage: usage(0.2) },
			{ resolvedModel: "missing/model", requests: 3, usage: usage(0.3) },
			{ requests: 2, usage: usage(0.1) },
		],
	};
	const messages = [
		{
			role: "toolResult",
			toolCallId: "task-1",
			toolName: "task",
			content: [],
			details,
			isError: false,
			timestamp: 1,
		},
	];
	const stats = trackerFor(messages).getSessionStats();
	expect(stats.cost).toBeCloseTo(1.0, 8);
	expect(stats.knownCost).toBeCloseTo(0.6, 8);
	// 3 requests from the unknown model + 2 requests from the result without a model.
	expect(stats.unpricedCalls).toBe(5);
	expect(stats.tokens.total).toBe(600);

	// Older result payloads with only aggregate usage and a single resolved model
	// still attribute that usage instead of forcing costPartial.
	const fallback = trackerFor([
		{
			role: "toolResult",
			toolCallId: "task-2",
			toolName: "task",
			content: [],
			details: { usage: usage(0.8), results: [{ resolvedModelIdentity: "test/paid", requests: 1 }] },
			isError: false,
			timestamp: 2,
		},
	]).getSessionStats();
	expect(fallback.cost).toBeCloseTo(0.8, 8);
	expect(fallback.knownCost).toBeCloseTo(0.8, 8);
	expect(fallback.unpricedCalls).toBe(0);
});

test("compaction preserves session estimates and unpriced calls without billing retained messages twice", () => {
	const model = { provider: "test", id: "paid", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } };
	const timestamp = new Date(0).toISOString();
	const branch: SessionEntry[] = [
		{ type: "message", id: "a", parentId: null, timestamp, message: assistant("test", "paid", 1.25) },
		{
			type: "model_usage",
			id: "b",
			parentId: "a",
			timestamp,
			provider: "test",
			model: "paid",
			purpose: "title",
			api: "openai-completions",
			stopReason: "stop",
			usage: usage(0.25),
		},
		{ type: "message", id: "c", parentId: "b", timestamp, message: assistant("test", "unpriced") },
		{ type: "message", id: "d", parentId: "c", timestamp, message: { role: "user", content: "next", timestamp: 4 } },
		{ type: "message", id: "e", parentId: "d", timestamp, message: assistant("test", "paid", 0.5) },
	];
	const agent = new Agent({ initialState: { model: model as never, tools: [], systemPrompt: ["Test"] } });
	const tracker = new SessionStatsTracker({
		session: { agent, systemPrompt: [] } as never,
		agent,
		sessionManager: { getBranchView: () => branch, getSessionFile: () => undefined } as never,
		modelRegistry: { find: () => model } as never,
		model: () => undefined,
		sessionId: () => "compaction",
	});
	agent.replaceMessages(buildSessionContext(branch, "e").messages);
	expect(tracker.getSessionStats()).toMatchObject({ knownCost: 2, unpricedCalls: 1 });
	branch.push({
		type: "compaction",
		id: "f",
		parentId: "e",
		timestamp,
		summary: "earlier work",
		firstKeptEntryId: "d",
		tokensBefore: 600,
	});
	agent.replaceMessages(buildSessionContext(branch, "f").messages);
	expect(tracker.getSessionStats()).toMatchObject({ knownCost: 2, unpricedCalls: 1 });
	expect(tracker.getTokenTotals().total).toBe(150);
});
