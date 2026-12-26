import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model, StreamOptions } from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamOpenAIAnthropicShim } from "../src/providers/openai-anthropic-shim";

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const chat = getBundledModel("groq", "llama-3.3-70b-versatile") as Model<"openai-completions">;
const responses = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
const azure = getBundledModel("azure", "gpt-5-mini") as Model<"azure-openai-responses">;
type Run = (options: StreamOptions) => Promise<AssistantMessage>;

const streams: [string, Run][] = [
	["Chat Completions", options => streamOpenAICompletions(chat, context, options).result()],
	["Responses", options => streamOpenAIResponses(responses, context, options).result()],
	[
		"Azure Responses",
		options =>
			streamAzureOpenAIResponses(azure, context, {
				...options,
				azureBaseUrl: "https://example.openai.azure.com/openai/v1",
				azureApiVersion: "v1",
			}).result(),
	],
	[
		"OpenAI-compatible shim",
		options =>
			streamOpenAIAnthropicShim(chat, context, options, {
				defaultFormat: "openai",
				anthropicBaseUrl: "https://example.test",
			}).result(),
	],
];

describe("OpenAI transport retry delay cap", () => {
	it.each(streams)("%s surfaces a 429 over the cap without another POST", async (_name, run) => {
		let attempts = 0;
		const fetch: FetchImpl = async () => {
			attempts++;
			if (attempts > 1) return new Response("unexpected second POST", { status: 400 });
			return Response.json(
				{ error: { message: "rate limited", type: "rate_limit_error" } },
				{ status: 429, headers: { "retry-after": "1" } },
			);
		};
		const result = await run({ apiKey: "test-key", fetch, maxRetryDelayMs: 100, providerRetryWait: async () => {} });
		expect(attempts).toBe(1);
		expect(result.errorStatus).toBe(429);
		expect(extractProviderRetryHint(result.provider, result.errorMessage)).toBe(1_000);
	});

	it("leaves the original 429 with the session when a proxy explicitly refuses transport retry", async () => {
		let attempts = 0;
		const result = await streamOpenAICompletions(chat, context, {
			apiKey: "test-key",
			fetch: async () => {
				attempts++;
				return Response.json(
					{ error: { message: "busy", rate_limit_type: "max_parallel_requests" } },
					{ status: 429 },
				);
			},
			providerRetryWait: async () => {},
		}).result();
		expect(result.errorStatus).toBe(429);
		expect(attempts).toBe(1);
	});

	it("preserves one pre-output replay for a server_error inside HTTP 200", async () => {
		let attempts = 0;
		const result = await streamOpenAICompletions(chat, context, {
			apiKey: "test-key",
			fetch: async () => {
				attempts++;
				return new Response('data: {"error":{"type":"server_error","message":"Upstream failed"}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				});
			},
			providerRetryWait: async () => {},
		}).result();
		expect(attempts).toBe(2);
		expect(result.errorStatus).toBe(500);
	});

	it.each([
		[0, 61_000],
		[50, 50],
	])("honors a disabled or exactly met cap (%dms) before retrying", async (maxRetryDelayMs, delayMs) => {
		using wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let attempts = 0;
		const result = await streamOpenAICompletions(chat, context, {
			apiKey: "test-key",
			maxRetryDelayMs,
			fetch: async () => {
				attempts++;
				return attempts === 1
					? new Response("busy", { status: 429, headers: { "retry-after-ms": String(delayMs) } })
					: new Response("invalid request", { status: 400 });
			},
		}).result();
		expect(wait.mock.calls[0]?.[0]).toBe(delayMs);
		expect(attempts).toBe(2);
		expect(result.errorStatus).toBe(400);
	});
});
