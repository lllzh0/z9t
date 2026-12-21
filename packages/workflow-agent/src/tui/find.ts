import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { matchesKey, replaceTabs } from "@oh-my-pi/pi-tui";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { transcriptEntriesFromMessages } from "../gui/projection";
import { InkDocument } from "./ink-document";

/** Keep the same per-entry bound as the workbench's scoped search. */
const MAX_ENTRY_OCCURRENCES = 500;

export async function findFromCommand(session: AgentSession, ctx: ExtensionContext, args: string): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("请在交互终端使用 /find [关键词]。");
	const input = args || (await ctx.ui.input("查找当前会话的消息", "输入关键词", { signal: ctx.signal }));
	if (input === undefined || ctx.signal?.aborted) return;
	const query = replaceTabs(sanitizeText(input)).trim();
	if (!query || query.length > 200) throw new Error("请输入 1 到 200 字的搜索词");
	const pattern = new RegExp(RegExp.escape(query), "giu");
	// The live viewport omits compacted history. Search a read-only snapshot of
	// the current branch, using the workbench's redacted, unclipped message text.
	const { messages } = session.buildTranscriptSessionContext({ collapseCompactedHistory: false });
	const entries = transcriptEntriesFromMessages(messages, true);
	const hits: { text: string; role: string; start: number; end: number }[] = [];
	let truncated = false;
	for (const entry of entries.reverse()) {
		const text = replaceTabs(sanitizeText(entry.text));
		const role = entry.role === "user" ? "你" : "助手";
		let count = 0;
		for (const match of text.matchAll(pattern)) {
			if (++count > MAX_ENTRY_OCCURRENCES) {
				truncated = true;
				break;
			}
			hits.push({ text, role, start: match.index, end: match.index + match[0].length });
		}
	}
	if (!hits.length) {
		ctx.ui.notify("当前会话没有找到匹配的消息。", "info");
		return;
	}
	await ctx.ui.custom<void>(
		(tui, _theme, _keys, done) => {
			const limit = truncated ? ` · 每条仅列前 ${MAX_ENTRY_OCCURRENCES} 处` : "";
			const open = (index: number) => {
				const hit = hits[index]!;
				return new InkDocument(
					`查找 ${index + 1}/${hits.length}${truncated ? "+" : ""} · ${hit.role} · ← → 切换匹配${limit}`,
					hit.text,
					() => Math.max(5, tui.terminal.rows - 2),
					() => done(),
					hit,
				);
			};
			let index = 0;
			let document = open(index);
			return {
				render: width => document.render(width),
				handleInput(data) {
					if (matchesKey(data, "left")) index = (index + hits.length - 1) % hits.length;
					else if (matchesKey(data, "right") || matchesKey(data, "enter")) index = (index + 1) % hits.length;
					else return document.handleInput(data);
					document = open(index);
				},
			};
		},
		{
			overlay: true,
			overlayOptions: { fullscreen: true, width: "100%", maxHeight: "100%", margin: 1, mouseTracking: false },
			signal: ctx.signal,
		},
	);
}
