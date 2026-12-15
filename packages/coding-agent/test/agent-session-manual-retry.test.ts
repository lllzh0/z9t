import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TempDir } from "@oh-my-pi/pi-utils";

function lastAgentMessage(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.at(-1);
	if (message?.role !== "assistant") {
		throw new Error("Expected trailing assistant message");
	}
	return message as AssistantMessage;
}

describe("AgentSession manual retry", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-manual-retry-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	it("removes the failed assistant turn and continues with a fresh attempt", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const mock = createMockModel({
			responses: [
				{ throw: "manual retry test failure" },
				{ content: ["recovered after manual retry"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		await session.prompt("fail once");
		await session.waitForIdle();
		expect(lastAgentMessage(session).stopReason).toBe("error");

		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		expect(mock.calls.length).toBe(2);
		expect(lastAgentMessage(session).stopReason).toBe("stop");
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "recovered after manual retry" });
	});

	it("default continue keeps a partially failed batch and runs no tool again", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const executed: string[] = [];
		const schema = type({ value: type("string") });
		const probe: AgentTool<typeof schema, { value: string }> = {
			name: "probe",
			label: "Probe",
			description: "Counts every execution and fails one value after a partial write",
			parameters: schema,
			async execute(_id, { value }) {
				executed.push(value);
				if (value === "partial") throw new Error("write failed after a partial side effect");
				return { content: [{ type: "text", text: `ok:${value}` }] };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call_partial", name: "probe", arguments: { value: "partial" } },
						{ type: "toolCall", id: "call_ok", name: "probe", arguments: { value: "ok" } },
					],
					stopReason: "toolUse",
				},
				{ content: [], stopReason: "error", errorMessage: "network interrupted after the tool batch" },
				{ content: ["continuing with the recorded results"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			convertToLlm,
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [probe], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([["probe", probe]]),
		});
		session.subscribe(() => {});

		await session.prompt("run the mixed batch");
		await session.waitForIdle();
		expect(executed).toEqual(["partial", "ok"]);

		const before = session.agent.state.messages.length;
		expect(session.retryPlan()).toEqual({ retryable: true, mode: "continue", calls: [] });
		// Planning is read-only: nothing runs or changes until retry is called.
		expect(session.agent.state.messages.length).toBe(before);
		expect(executed).toEqual(["partial", "ok"]);

		const receipt = await session.retryDetailed();
		expect(receipt).toMatchObject({ started: true, mode: "continue", calls: [] });
		await session.waitForIdle();

		expect(executed).toEqual(["partial", "ok"]);
		expect(mock.calls.length).toBe(3);
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "continuing with the recorded results",
		});
	});

	it("replays a fully failed batch once only after an exact, explicit confirmation", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const executed: string[] = [];
		const schema = type({ value: type("string") });
		const probe: AgentTool<typeof schema, { value: string }> = {
			name: "probe",
			label: "Probe",
			description: "Counts every execution and always fails",
			parameters: schema,
			async execute(_id, { value }) {
				executed.push(value);
				throw new Error(`failed:${value}`);
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "call_fail_a", name: "probe", arguments: { value: "a" } },
						{ type: "toolCall", id: "call_fail_b", name: "probe", arguments: { value: "b" } },
					],
					stopReason: "toolUse",
				},
				{ content: [], stopReason: "error", errorMessage: "the next model request failed" },
				{ content: ["done after the approved replay"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			convertToLlm,
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [probe], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([["probe", probe]]),
		});
		session.subscribe(() => {});

		await session.prompt("run the failing batch");
		await session.waitForIdle();
		expect(executed).toEqual(["a", "b"]);

		const plan = session.retryPlan();
		expect(plan.retryable).toBe(true);
		expect(plan.mode).toBe("replay");
		expect(plan.calls.map(call => call.callId)).toEqual(["call_fail_a", "call_fail_b"]);

		// A replay must name the approved calls; an unbound request is refused.
		const unbound = await session.retryDetailed({ toolReplay: true });
		expect(unbound).toMatchObject({ started: false, refusal: "replay-call-ids-required" });
		expect(executed).toEqual(["a", "b"]);

		// A confirmation that names only part of the batch is refused untouched.
		const rejected = await session.retryDetailed({
			toolReplay: true,
			replayCallIds: ["call_fail_a"],
		});
		expect(rejected).toMatchObject({ started: false, refusal: "replay-plan-changed" });
		expect(executed).toEqual(["a", "b"]);

		const receipt = await session.retryDetailed({
			toolReplay: true,
			replayCallIds: plan.calls.map(call => call.callId),
		});
		expect(receipt).toMatchObject({ started: true, mode: "replay" });
		expect(receipt.calls.map(call => call.callId)).toEqual(["call_fail_a", "call_fail_b"]);
		await session.waitForIdle();

		// Exactly one replay per approved call; the continuation itself runs no tool.
		expect(executed).toEqual(["a", "b", "a", "b"]);
		expect(mock.calls.length).toBe(3);
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "done after the approved replay",
		});
	});

	it("plans and replays only the trailing failed batch after an earlier failed batch", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const executed: string[] = [];
		const schema = type({ value: type("string") });
		const probe: AgentTool<typeof schema, { value: string }> = {
			name: "probe",
			label: "Probe",
			description: "Counts every execution and always fails",
			parameters: schema,
			async execute(_id, { value }) {
				executed.push(value);
				throw new Error(`failed:${value}`);
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", id: "call_batch_a", name: "probe", arguments: { value: "a" } }],
					stopReason: "toolUse",
				},
				{
					content: [{ type: "toolCall", id: "call_batch_b", name: "probe", arguments: { value: "b" } }],
					stopReason: "toolUse",
				},
				{ content: [], stopReason: "error", errorMessage: "the next model request failed" },
				{ content: ["done after the trailing batch"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			convertToLlm,
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [probe], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([["probe", probe]]),
		});
		session.subscribe(() => {});

		await session.prompt("run two failing batches");
		await session.waitForIdle();
		expect(executed).toEqual(["a", "b"]);

		const plan = session.retryPlan();
		expect(plan.mode).toBe("replay");
		expect(plan.calls.map(call => call.callId)).toEqual(["call_batch_b"]);

		const receipt = await session.retryDetailed({
			toolReplay: true,
			replayCallIds: plan.calls.map(call => call.callId),
		});
		expect(receipt).toMatchObject({ started: true, mode: "replay" });
		expect(receipt.calls.map(call => call.callId)).toEqual(["call_batch_b"]);
		await session.waitForIdle();

		// Only the trailing call ran a second time.
		expect(executed).toEqual(["a", "b", "b"]);
		const persistedResults = session.sessionManager
			.buildSessionContext({ transcript: true })
			.messages.filter(
				(message): message is Extract<typeof message, { role: "toolResult" }> => message.role === "toolResult",
			);
		expect(persistedResults.filter(message => message.toolCallId === "call_batch_a")).toHaveLength(1);
		expect(persistedResults.filter(message => message.toolCallId === "call_batch_b")).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "done after the trailing batch",
		});
	});

	it("keeps an interrupted result when no replay is confirmed and continue is chosen", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const executed: string[] = [];
		const schema = type({ value: type("string") });
		const probe: AgentTool<typeof schema, { value: string }> = {
			name: "probe",
			label: "Probe",
			description: "Must not run while the replay is unconfirmed",
			parameters: schema,
			async execute(_id, { value }) {
				executed.push(value);
				return { content: [{ type: "text", text: `ok:${value}` }] };
			},
		};
		const mock = createMockModel({
			responses: [{ content: ["answered from the recorded results"], stopReason: "stop" }],
		});
		const zeroUsage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const toolTurn: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_interrupted", name: "probe", arguments: { value: "maybe" } }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const agent = new Agent({
			convertToLlm,
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [probe],
				messages: [
					{ role: "user", content: "run the probe", timestamp: Date.now() },
					toolTurn,
					{
						role: "toolResult",
						toolCallId: "call_interrupted",
						toolName: "probe",
						content: [{ type: "text", text: "Interrupted by user." }],
						isError: true,
						timestamp: Date.now(),
					},
					{
						role: "assistant",
						content: [{ type: "text", text: "" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: zeroUsage,
						stopReason: "aborted",
						errorMessage: "Interrupted by user",
						timestamp: Date.now(),
					},
				],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([["probe", probe]]),
		});
		session.subscribe(() => {});

		// The user opens the replay plan but cancels: no retry command is sent.
		const plan = session.retryPlan();
		expect(plan.mode).toBe("replay");
		expect(executed).toEqual([]);

		// The ordinary continue action keeps the interrupted result.
		const receipt = await session.retryDetailed();
		expect(receipt).toMatchObject({ started: true, mode: "continue" });
		await session.waitForIdle();

		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(
			session.agent.state.messages.some(message => message.role === "toolResult" && message.isError === true),
		).toBe(true);
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "answered from the recorded results",
		});
	});

	it.each(["retry", "new", "clear", "tree", "switch"])("handles a pruned terminal failure before %s", async action => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const mock = createMockModel({
			responses: [
				{ content: ["previous answer"], stopReason: "stop" },
				{
					stopReason: "error",
					stopDetails: { type: "refusal", explanation: "Fixture refused the request." },
					errorMessage: "Fixture refused the request.",
				},
				{ content: ["retried answer"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager:
				action === "switch" ? SessionManager.create(tempDir.path(), tempDir.path()) : SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
			}),
			modelRegistry,
		});

		await session.prompt("first prompt");
		await session.waitForIdle();
		const previousLeaf = session.sessionManager.getLeafId();
		if (!previousLeaf) throw new Error("Expected the previous answer to be persisted");

		await session.prompt("second prompt");
		await session.waitForIdle();
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(
			session.sessionManager
				.buildSessionContext({ transcript: true })
				.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);

		if (action === "retry") {
			await expect(session.retry({ skipCustomTypes: ["file-undo"] })).resolves.toBe(true);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(3);
			const request = mock.calls[2]!.context.messages;
			expect(request.filter(message => message.role === "user").map(message => message.content)).toEqual([
				[{ type: "text", text: "first prompt" }],
				[{ type: "text", text: "second prompt" }],
			]);
			expect(request.filter(message => message.role === "assistant").map(message => message.content)).toEqual([
				[{ type: "text", text: "previous answer" }],
			]);
			expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "retried answer" }]);
		} else {
			if (action === "new") await session.newSession();
			else if (action === "clear") await session.resetSessionContext();
			else if (action === "tree") await session.navigateTree(previousLeaf, { summarize: false });
			else {
				const other = SessionManager.create(tempDir.path(), tempDir.path());
				other.appendMessage({ role: "user", content: "another session", timestamp: Date.now() });
				await other.flush();
				const file = other.getSessionFile();
				await other.close();
				if (!file) throw new Error("Expected the other session to be persisted");
				await expect(session.switchSession(file)).resolves.toBe(true);
			}
			expect(session.getLastAssistantMessage()?.stopReason).not.toBe("error");
		}

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls).toHaveLength(action === "retry" ? 3 : 2);
	});

	it("prunes a refused turn together with the synthetic results of its unrun tool calls", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const executed: string[] = [];
		const schema = type({ value: type("string") });
		const tool: AgentTool<typeof schema> = {
			name: "probe",
			label: "Probe",
			description: "Records the value of a tool that actually runs",
			parameters: schema,
			async execute(_id, { value }) {
				executed.push(value);
				return { content: [{ type: "text", text: value }] };
			},
		};
		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", id: "completed-call", name: "probe", arguments: { value: "completed" } }],
					stopReason: "toolUse",
				},
				{
					content: [{ type: "toolCall", id: "refused-call", name: "probe", arguments: { value: "unrun" } }],
					stopReason: "error",
					stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
					errorMessage: "Refusal (cyber): Declined.",
				},
				{ content: ["next answer"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
			}),
			modelRegistry,
		});

		await session.prompt("refused prompt");
		await session.waitForIdle();
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "completed-call" });

		await session.prompt("next prompt");
		await session.waitForIdle();
		expect(mock.calls[2].context.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
		expect(executed).toEqual(["completed"]);
	});

	it("returns false when the trailing assistant turn succeeded", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const mock = createMockModel({
			responses: [{ content: ["already done"], stopReason: "stop" }],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		await session.prompt("succeed");
		await session.waitForIdle();

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls.length).toBe(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "already done" });
	});

	it("retries past synthetic tool results left by a mid-tool-call stream stall", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		// First turn stalls mid-tool-call: the assistant emits a `write` tool call
		// but the stream ends with an error before it runs, so `stopReason: "error"`.
		// The agent loop then appends a synthetic tool_result for the un-run call,
		// which trails the failed assistant turn in agent state.
		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", name: "write", arguments: { path: "plan.md", content: "x" } }],
					stopReason: "error",
					errorMessage: "OpenAI completions stream stalled while waiting for the next event",
				},
				{ content: ["recovered after stalled tool call"], stopReason: "stop" },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		await session.prompt("write the plan");
		await session.waitForIdle();

		// The failed assistant turn is shadowed by a trailing synthetic tool_result.
		const messages = session.agent.state.messages;
		expect(messages.at(-1)?.role).toBe("toolResult");
		const failedAssistant = messages.findLast(m => m.role === "assistant") as AssistantMessage;
		expect(failedAssistant.stopReason).toBe("error");
		expect(session.hasAbortedToolCallTail).toBe(true);

		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		expect(mock.calls.length).toBe(2);
		expect(lastAgentMessage(session).stopReason).toBe("stop");
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "recovered after stalled tool call",
		});
	});

	it("reports an aborted tool-call tail only when the failed turn ended on a tool call", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const mock = createMockModel({ responses: [] });
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		const zeroUsage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const user = { role: "user", content: "run the tool", timestamp: Date.now() } as const;
		const toolTurn: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage,
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const abortedBoundary: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage,
			stopReason: "aborted",
			errorMessage: "Stopped before model call",
			timestamp: Date.now(),
		};
		const toolResult = (isError: boolean) => ({
			role: "toolResult" as const,
			toolCallId: "call_1",
			toolName: "bash",
			content: [{ type: "text" as const, text: isError ? "aborted" : "ok" }],
			isError,
			timestamp: Date.now(),
		});

		// Esc landed during tool execution: errored result right before the boundary.
		agent.replaceMessages([user, toolTurn, toolResult(true), abortedBoundary]);
		expect(session.hasAbortedToolCallTail).toBe(true);

		// The tool completed; the abort only killed the next model call.
		agent.replaceMessages([user, toolTurn, toolResult(false), abortedBoundary]);
		expect(session.hasAbortedToolCallTail).toBe(false);

		// Abort with no tool activity in the turn at all.
		agent.replaceMessages([user, abortedBoundary]);
		expect(session.hasAbortedToolCallTail).toBe(false);
	});

	for (const withNotice of [false, true])
		it(
			withNotice
				? "keeps changed-context notices after retry cancellation and asks the model before repeating tools"
				: "re-executes an explicitly approved aborted tool call instead of re-issuing it via the model",
			async () => {
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				if (!model) {
					throw new Error("Expected bundled Anthropic test model to exist");
				}

				const toolSchema = type({ value: type("string") });
				const executed: string[] = [];
				const probeTool: AgentTool<typeof toolSchema, { value: string }> = {
					name: "probe",
					label: "Probe",
					description: "Probe tool",
					parameters: toolSchema,
					async execute(_toolCallId, params) {
						executed.push(params.value);
						return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
					},
				};
				// One response only: the retry must re-run the tool directly, spending the
				// single model call on the continuation after the fresh result.
				const mock = createMockModel({ responses: [{ content: ["done after replay"], stopReason: "stop" }] });
				const zeroUsage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				// Esc landed during tool execution: complete tool-calling turn, errored
				// result, aborted boundary.
				const toolTurn: AssistantMessage = {
					role: "assistant",
					content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: { value: "again" } }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage,
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				const agent = new Agent({
					getApiKey: model => `${model.provider}-test-key`,
					initialState: {
						model,
						systemPrompt: ["Test"],
						tools: [probeTool],
						messages: [
							{ role: "user", content: "run the probe", timestamp: Date.now() },
							toolTurn,
							{
								role: "toolResult",
								toolCallId: "call_1",
								toolName: "probe",
								content: [{ type: "text", text: "Execution interrupted" }],
								isError: true,
								timestamp: Date.now(),
							},
							{
								role: "assistant",
								content: [{ type: "text", text: "" }],
								api: model.api,
								provider: model.provider,
								model: model.id,
								usage: zeroUsage,
								stopReason: "aborted",
								errorMessage: "Interrupted by user",
								timestamp: Date.now(),
							},
						],
					},
					convertToLlm,
					streamFn: mock.stream,
				});
				const manager = SessionManager.create(tempDir.path(), tempDir.join("notice-retry-sessions"));
				for (const message of agent.state.messages)
					if (message.role === "user" || message.role === "assistant" || message.role === "toolResult")
						manager.appendMessage(message);
				session = new AgentSession({
					agent,
					sessionManager: manager,
					settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
					modelRegistry,
				});
				session.subscribe(() => {});

				if (withNotice)
					await session.sendCustomMessage({
						customType: "file-undo",
						content: "Restored files; read again.",
						display: true,
					});
				const approve = session.retryPlan().calls.map(call => call.callId);
				await expect(
					session.retry(
						withNotice ? { skipCustomTypes: ["file-undo"] } : { toolReplay: true, replayCallIds: approve },
					),
				).resolves.toBe(true);
				if (withNotice) {
					session.clearQueue({ forInterrupt: true });
					await session.abort();
					await manager.flush();
					expect(await Bun.file(manager.getSessionFile()!).text()).toContain("file-undo");
					expect(
						manager
							.buildSessionContext({ transcript: true })
							.messages.filter(message => message.role === "custom" && message.customType === "file-undo"),
					).toHaveLength(1);
					expect(mock.calls).toHaveLength(0);
					await expect(session.retry({ skipCustomTypes: ["file-undo"] })).resolves.toBe(true);
				}
				await session.waitForIdle();

				expect(executed).toEqual(withNotice ? [] : ["again"]);
				expect(mock.calls.length).toBe(1);
				const messages = session.agent.state.messages;
				expect(messages.map(message => message.role)).toEqual(
					withNotice
						? ["user", "assistant", "toolResult", "custom", "assistant"]
						: ["user", "assistant", "toolResult", "assistant"],
				);
				const replayResult = messages[2];
				if (replayResult.role !== "toolResult") throw new Error("Expected replayed tool result");
				if (withNotice) {
					expect(replayResult.isError).toBe(true);
					expect(JSON.stringify(mock.calls[0].context.messages)).toContain("Restored files; read again.");
				} else {
					expect(replayResult.isError).not.toBe(true);
					expect(replayResult.content).toContainEqual({ type: "text", text: "ok:again" });
				}
				expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after replay" });
			},
		);

	it("retries a persisted failed turn after rebuilding provider context", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", name: "write", arguments: { path: "plan.md", content: "x" } }],
					stopReason: "error",
					errorMessage: "stream stalled before the tool ran",
				},
				{ content: ["recovered after session reopen"], stopReason: "stop" },
			],
		});
		const sessionManager = SessionManager.inMemory();
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		await session.prompt("write before reopen");
		await session.waitForIdle();
		const failedAssistant = session.agent.state.messages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(failedAssistant?.stopReason).toBe("error");

		const reopenedManager = SessionManager.inMemory();
		reopenedManager.restoreState(sessionManager.captureState());
		await session.dispose();
		session = undefined;

		const restoredMessages = reopenedManager.buildSessionContext().messages;
		// The failed tool-call turn AND its paired synthetic tool result are both
		// dropped from provider context — leaving a stranded tool result with no
		// preceding tool_use would be rejected by provider converters.
		expect(restoredMessages.map(message => message.role)).toEqual(["user"]);
		const transcriptMessages = reopenedManager.buildSessionContext({ transcript: true }).messages;
		expect(transcriptMessages.at(-1)?.role).toBe("toolResult");
		const transcriptAssistant = transcriptMessages.findLast(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(transcriptAssistant?.stopReason).toBe("error");

		const reopenedAgent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: restoredMessages,
			},
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent: reopenedAgent,
			sessionManager: reopenedManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
		});
		session.subscribe(() => {});

		// Provider context dropped the failed turn, so the tail predicate must
		// fall back to the persisted display transcript (mirrors retry()).
		expect(session.hasAbortedToolCallTail).toBe(true);
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);

		expect(mock.calls.length).toBe(2);
		expect(lastAgentMessage(session).stopReason).toBe("stop");
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "recovered after session reopen",
		});
	});

	it("lets an idle aside start a turn after the user resumes an interrupted run with retry", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected bundled Anthropic test model to exist");
		}

		const toolSchema = type({});
		const firstRunStarted = Promise.withResolvers<void>();
		let probeRuns = 0;
		const probeTool: AgentTool<typeof toolSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: toolSchema,
			async execute(_toolCallId, _params, signal) {
				probeRuns++;
				if (probeRuns === 1) {
					// Blocks until the user interrupt aborts it, like a pending `ask`.
					const aborted = Promise.withResolvers<never>();
					signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
					firstRunStarted.resolve();
					await aborted.promise;
				}
				return { content: [{ type: "text", text: "probed" }] };
			},
		};
		const mock = createMockModel({
			handler: context => {
				const transcript = JSON.stringify(context.messages);
				if (transcript.includes("LATE_ASIDE")) return { content: ["handled late aside"] };
				if (context.messages.at(-1)?.role === "user") {
					return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				}
				if (transcript.includes("probed")) return { content: ["done after retry"] };
				// The interrupted run's follow-up call after the aborted tool; the abort cancels it.
				return { content: ["unreachable"], delayMs: 60_000 };
			},
		});
		const agent = new Agent({
			convertToLlm,
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [probeTool], messages: [] },
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			toolRegistry: new Map([[probeTool.name, probeTool]]),
		});
		session.subscribe(() => {});

		// The user presses Esc while the tool runs, then explicitly approves the
		// replay while resuming with /retry.
		const run = session.prompt("run the probe");
		await firstRunStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		const approvedReplay = session.retryPlan().calls.map(call => call.callId);
		expect(approvedReplay).toHaveLength(1);
		await expect(session.retry({ toolReplay: true, replayCallIds: approvedReplay })).resolves.toBe(true);
		await session.waitForIdle();
		expect(probeRuns).toBe(2);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after retry" });

		// The resumed run finished; a late aside must wake the agent, not stay folded
		// as if the earlier interrupt were still in effect.
		const dispatched = await session.sendCustomMessage(
			{ customType: "ext-aside", content: "LATE_ASIDE", display: false, attribution: "agent" },
			{ deliverAs: "aside" },
		);
		await session.waitForIdle();

		expect(dispatched).toBe(true);
		expect(mock.calls.filter(call => JSON.stringify(call.context.messages).includes("LATE_ASIDE"))).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "handled late aside" });
	});
});
