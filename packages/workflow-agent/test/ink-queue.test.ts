import { beforeAll, expect, test } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TUI } from "@oh-my-pi/pi-tui";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { InkQueue } from "../src/tui/ink-queue";
import { snapshotEditorDraft } from "../src/tui/session-drafts";

beforeAll(() => initTheme());

function image(data: string): ImageContent {
	return { type: "image", mimeType: "image/png", data };
}

function pausedQueue(accepted = true) {
	const editor = new CustomEditor(new TUI(new VirtualTerminal()));
	editor.setDraft("主草稿 [Image #1] [Image #2]", [image("YQ=="), image("Yg==")]);
	editor.pendingImageLinks = ["file:///a.png", "file:///b.png"];
	editor.moveToExpandedOffset(2);
	const main = snapshotEditorDraft(editor);
	const requests: RestoredQueuedMessage[] = [];
	const session = {
		sessionManager: { getSessionId: () => "one" },
		agent: { peekSteeringQueue: () => [], peekFollowUpQueue: () => [] },
		getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
		prompt: async (text: string, options: Pick<RestoredQueuedMessage, "images"> & { onPromptAdmitted(): void }) => {
			if (!accepted) return false;
			requests.push({ text, images: options.images });
			options.onPromptAdmitted();
			return true;
		},
	};
	const mode = {
		editor,
		session,
		viewSession: session,
		compactionQueuedMessages: [],
		withLocalSubmission: (_text: string, submit: () => Promise<boolean>) => submit(),
		updatePendingMessagesDisplay() {},
		showStatus() {},
	} as unknown as InteractiveMode;
	const queue = new InkQueue(mode, () => {});
	const first = { text: "第一条 [Image #1] [Image #2]", images: [image("Yw=="), image("ZA==")] };
	const second = { text: "第二条" };
	queue.pause([first, second], []);
	const edit = async (index: number, outcome: string, change: (draft: RestoredQueuedMessage) => void) => {
		await queue.manage(
			async (_title, choices) => {
				const held = choices.filter(item => item.label.startsWith("编辑 暂存引导"));
				if (held.length) return held[index]?.value;
				return outcome;
			},
			async draft => {
				change(draft);
				return draft;
			},
		);
	};
	return { edit, main, editor, requests, first, second };
}

test("canceling a paused edit preserves both queue slots, original images and the occupied main composer", async () => {
	const { edit, main, editor, requests, first, second } = pausedQueue();
	const original = structuredClone(first);
	await edit(0, "cancel", draft => {
		draft.text = "改错了";
		draft.images![1] = image("ZQ==");
	});
	const seen: RestoredQueuedMessage[] = [];
	await edit(0, "cancel", draft => seen.push(draft));
	await edit(1, "cancel", draft => seen.push(draft));
	expect(seen).toEqual([original, second]);
	expect(snapshotEditorDraft(editor)).toEqual(main);
	expect(requests).toEqual([]);
});

test("a refused submission leaves the original pause available at the same position", async () => {
	const { edit, first, requests } = pausedQueue(false);
	await edit(0, "send", draft => {
		draft.text = "被拒绝的修改";
	});
	let restored: RestoredQueuedMessage | undefined;
	await edit(0, "cancel", draft => {
		restored = draft;
	});
	expect(restored).toEqual(first);
	expect(requests).toHaveLength(0);
});

test("saving edits in place keeps a message paused until explicit send or discard", async () => {
	const { edit, main, editor, requests, first, second } = pausedQueue();
	const revised = { text: "改好了 [Image #1] [Image #2]", images: [first.images[0]!, image("ZQ==")] };
	await edit(0, "save", draft => Object.assign(draft, revised));
	await edit(1, "cancel", draft => expect(draft).toEqual(second));
	expect(requests).toEqual([]);
	await edit(0, "send", draft => expect(draft).toEqual(revised));
	expect(requests).toEqual([revised]);
	await edit(0, "discard", draft => expect(draft).toEqual(second));
	await edit(0, "cancel", () => {
		throw new Error("discarded item still offered for editing");
	});
	expect(requests).toEqual([revised]);
	expect(snapshotEditorDraft(editor)).toEqual(main);
});
