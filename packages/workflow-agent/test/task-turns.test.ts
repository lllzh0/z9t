import { expect, test } from "bun:test";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent";
import { observeTaskTurn } from "../src/project/turn-observer";
import { enforceReviewIsolation, isReviewSession, requiresReviewBlock } from "../src/project/review-lease";

test("only the corresponding terminal reply can record a real stop and a finished turn cannot complete acceptance", async () => {
	let emit: ((event: AgentSessionEvent) => void) | undefined;
	const session = {
		subscribe: (handler: (e: AgentSessionEvent) => void) => {
			emit = handler;
			return () => {
				emit = undefined;
			};
		},
		isStreaming: false,
	} as unknown as AgentSession;
	const admitted = await observeTaskTurn(session, async () => ({ admitted: true }));
	const end = (stopReason: string) =>
		emit?.({ type: "agent_end", messages: [{ role: "assistant", stopReason }] } as unknown as AgentSessionEvent);
	end("stop");
	expect(emit).toBeDefined();
	emit?.({ type: "agent_start" } as AgentSessionEvent);
	end("aborted");
	expect(await admitted.turnEnd).toBe("stopped");
	expect(emit).toBeUndefined();
	const refused = await observeTaskTurn(session, async () => ({ admitted: false }));
	expect(emit).toBeUndefined();
	expect(refused.turnEnd).toBeUndefined();
});
test("the review lease removes executable tools and the execution guard rejects a mutating tool even after reopening the session", async () => {
	const record: { type: "custom"; customType: string; data: unknown }[] = [];
	const writer = {
		getSessionId: () => "isolated",
		getBranchView: () => record,
		appendCustomEntry: (customType: string, data: unknown) => record.push({ type: "custom", customType, data }),
	};
	let enabled = ["read", "write", "bash"];
	const fresh = {
		sessionManager: writer,
		isStreaming: false,
		agent: { state: { messages: [] } },
		setActiveToolsByName: async (names: string[]) => {
			enabled = [...names];
		},
	} as unknown as AgentSession;
	await enforceReviewIsolation(fresh, "review-attempt", "isolation-run");
	expect(enabled).toEqual([]);
	expect(isReviewSession(fresh)).toBe(true);
	const reopened = { ...fresh, sessionManager: writer } as unknown as AgentSession;
	for (const tool of ["write", "bash", "edit", "apply_patch", "javascript", "memory", "task", "mcp-custom"])
		expect(requiresReviewBlock(reopened, tool)).toBe(true);
	expect(
		requiresReviewBlock(
			{ ...fresh, sessionManager: { getBranchView: () => [] } } as unknown as AgentSession,
			"write",
		),
	).toBe(false);
	await expect(
		enforceReviewIsolation({ ...fresh, isStreaming: true } as unknown as AgentSession, "other", "original"),
	).rejects.toThrow();
});
