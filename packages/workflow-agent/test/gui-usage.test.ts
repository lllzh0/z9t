import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { Host } from "../src/runtime/host";
import type { ProductActions } from "../src/control/actions";
import type { RuntimeActivityTracker } from "../src/gui/runtime-activity";
import type { SideChatService } from "../src/gui/sidechat";
import { WorkerRuntime } from "../src/gui/worker";
import type { SessionStats } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

const paid = {
	provider: "test",
	id: "paid",
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
} as unknown as Model;
const free = {
	provider: "test",
	id: "free",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	pricingStatus: "free",
} as unknown as Model;

function stats(knownCost: number, unpricedCalls: number, cost = knownCost): SessionStats {
	return {
		sessionFile: undefined,
		sessionId: "usage-session",
		userMessages: 1,
		assistantMessages: 2,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 3,
		tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost,
		knownCost,
		unpricedCalls,
		premiumRequests: 0,
	};
}

test("worker usage keeps accumulated known cost across model switches and flags partial sessions", () => {
	let activeModel = paid;
	let current = stats(2.0, 1, 2.75);
	let revision = 0;
	const session = {
		agent: { state: { messages: [{}] } },
		contextUsageRevision: revision,
		sessionManager: { getBranchView: () => [] },
		getSessionStats: () => current,
		getContextUsage: () => undefined,
	};
	const host = {
		session,
		state: {
			models: { activeModel: () => activeModel },
			policy: { mode: "execute", approvalMode: "manual" },
		},
	} as unknown as Host;
	const runtime = new WorkerRuntime(
		host,
		() => ({
			kind: "runtime",
			projectId: "project",
			presetId: "legacy",
			sessionId: "usage-session",
			generation: 1,
		}),
		{} as ProductActions,
		{} as SideChatService,
		{} as RuntimeActivityTracker,
		() => undefined,
	);

	const first = runtime.usage()!;
	expect(first.pricing).toBe("fixed");
	expect(first.accumulatedCostUsd).toBe(2.0);
	expect(first.unpricedCalls).toBe(1);
	expect(first.costPartial).toBe(true);
	expect(first.costUsd).toBeUndefined();

	activeModel = free;
	const switched = runtime.usage()!;
	expect(switched.pricing).toBe("free");
	expect(switched.accumulatedCostUsd).toBe(2.0);
	expect(switched.unpricedCalls).toBe(1);
	expect(switched.costPartial).toBe(true);

	current = stats(2.0, 0, 2.0);
	session.contextUsageRevision = ++revision;
	const complete = runtime.usage()!;
	expect(complete.pricing).toBe("free");
	expect(complete.accumulatedCostUsd).toBe(2.0);
	expect(complete.costPartial).toBe(false);
	expect(complete.costUsd).toBe(2.0);

	// Same provider/model id and unchanged transcript: a catalog pricing status
	// change must still invalidate the usage cache.
	const catalogModel = {
		provider: "test",
		id: "catalog",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		pricingStatus: "included",
	} as unknown as Model & { pricingStatus?: string };
	activeModel = catalogModel;
	const beforeCatalog = runtime.usage()!;
	expect(beforeCatalog.pricing).toBe("included");
	expect(beforeCatalog.accumulatedCostUsd).toBe(2.0);
	delete catalogModel.pricingStatus;
	const afterCatalog = runtime.usage()!;
	expect(afterCatalog.pricing).toBe("unknown");
	expect(afterCatalog.accumulatedCostUsd).toBe(2.0);
});
