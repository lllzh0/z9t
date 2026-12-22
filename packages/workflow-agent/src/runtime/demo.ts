import guiReply from "../prompts/demo-gui.md" with { type: "text" };
import tuiReply from "../prompts/demo.md" with { type: "text" };
import intelligentUiReply from "../prompts/demo-intelligent-ui.md" with { type: "text" };

export type DemoSurface = "gui" | "tui";

/** Exact phrase a local --demo user can send to replay the scripted v1 card answer. */
export const DEMO_INTELLIGENT_UI_TRIGGER = "演示智能卡片";
/** Chunk size keeps the streaming placeholder visible while JSON arrives. */
export const DEMO_SCRIPT_CHUNK_CHARS = 48;

export function scriptedDemoChunks(reply = intelligentUiReply, size = DEMO_SCRIPT_CHUNK_CHARS): string[] {
	const chunks: string[] = [];
	for (let offset = 0; offset < reply.length; offset += size) chunks.push(reply.slice(offset, offset + size));
	return chunks;
}

/**
 * The demo reply must only recommend actions the current surface understands.
 * The browser has no /agent; the terminal keeps its product menu.
 */
export function demoReplyFor(surface: DemoSurface = "tui"): string {
	return surface === "gui" ? guiReply : tuiReply;
}

export function startDemo(surface: DemoSurface = "tui") {
	const reply = demoReplyFor(surface);
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (new URL(request.url).pathname !== "/v1/chat/completions")
				return new Response("Unknown path", { status: 404 });
			const input = (await request.json()) as {
				model: string;
				messages?: { role?: string; content?: unknown }[];
			};
			const base = { id: "offline", object: "chat.completion.chunk", created: 1, model: input.model };
			const lastUser = input.messages?.findLast(message => message.role === "user");
			const userText =
				typeof lastUser?.content === "string"
					? lastUser.content
					: Array.isArray(lastUser?.content)
						? lastUser.content
								.map(part =>
									part && typeof part === "object" && (part as { type?: unknown }).type === "text"
										? String((part as { text?: unknown }).text ?? "")
										: "",
								)
								.join("\n")
						: "";
			if (surface === "gui" && userText.includes(DEMO_INTELLIGENT_UI_TRIGGER)) {
				// The scripted answer arrives in delayed chunks: prose, card JSON, then the tail.
				const chunks = scriptedDemoChunks();
				const encoder = new TextEncoder();
				let index = 0;
				return new Response(
					new ReadableStream<Uint8Array>({
						async pull(controller) {
							if (index < chunks.length) {
								if (index > 0) await Bun.sleep(25);
								const delta = {
									role: "assistant",
									reasoning_content: "",
									content: chunks[index],
								};
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
									),
								);
								index++;
								return;
							}
							if (index === chunks.length) {
								controller.enqueue(
									encoder.encode(
										`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
									),
								);
								index++;
								return;
							}
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			const frames = [
				{
					...base,
					choices: [
						{
							index: 0,
							delta: { role: "assistant", reasoning_content: "", content: reply },
							finish_reason: null,
						},
					],
				},
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
			];
			return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
}
