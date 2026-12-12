import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import type { TUI } from "@oh-my-pi/pi-tui";
import { discardHandoffDraft, saveHandoffDraft, takeHandoffDraft } from "./handoff-draft";

interface Draft {
	text: string;
	images: ImageContent[];
	links: (string | undefined)[];
	cursor: { line: number; col: number };
}

type RestorableDraft = Omit<Draft, "cursor"> & { cursor?: { line: number; col: number } };

/** Best-effort caret restore. The editor does not expose a direct setter, but a
 *  pure caret move through its native edit path is accepted and changes no text. */
function moveCursor(editor: CustomEditor, cursor: { line: number; col: number }): void {
	const text = editor.getText();
	const lines = text.split("\n");
	const line = Math.max(0, Math.min(cursor.line, lines.length - 1));
	const col = Math.max(0, Math.min(cursor.col, lines[line]!.length));
	let offset = col;
	for (let index = 0; index < line; index++) offset += lines[index]!.length + 1;
	editor.applyHostEdit({ from: offset, to: offset, text: "", cursor: offset, len: text.length });
}

function snapshot(editor: CustomEditor): Draft {
	return {
		text: editor.getExpandedText(),
		images: [...editor.pendingImages],
		links: [...editor.pendingImageLinks],
		cursor: editor.getCursor(),
	};
}

function apply(editor: CustomEditor, draft: RestorableDraft | undefined): void {
	editor.clearDraft();
	if (!draft) return;
	editor.setDraft(draft.text, draft.images);
	editor.pendingImageLinks = [...draft.links];
	editor.imageLinks = editor.pendingImageLinks;
	if (draft.cursor) moveCursor(editor, draft.cursor);
}

/** Process-local drafts follow the actual committed session, even when UI refresh throws. */
export class SessionDrafts {
	readonly #drafts = new Map<string, Draft>();
	constructor(
		readonly editor: () => CustomEditor,
		readonly sessionKey: () => string,
		readonly tui: TUI,
		readonly onReady: (discarded: boolean) => void = () => {},
	) {}
	async switch(operation: () => Promise<void>): Promise<void> {
		const editor = this.editor();
		this.#drafts.set(this.sessionKey(), snapshot(editor));
		let discarded = false;
		const releaseInput = this.tui.addInputListener(() => {
			discarded = true;
			return { consume: true };
		});
		try {
			await operation();
		} finally {
			try {
				apply(this.editor(), this.#drafts.get(this.sessionKey()));
			} finally {
				this.tui.terminal.discardPendingInput?.();
				releaseInput();
				this.onReady(discarded);
			}
		}
	}
	/** Cross-preset handoffs replace this process, so the draft travels on disk. */
	async saveForHandoff(home: string, cwd: string, preset: string): Promise<boolean> {
		return saveHandoffDraft(home, cwd, preset, snapshot(this.editor()));
	}
	/** Restore a draft written by the previous preset process, once. */
	async restoreHandoff(home: string, cwd: string, preset: string): Promise<boolean> {
		const draft = await takeHandoffDraft(home, cwd, preset);
		if (!draft) return false;
		apply(this.editor(), draft);
		return true;
	}
	async discardHandoff(home: string, cwd: string, preset: string): Promise<void> {
		await discardHandoffDraft(home, cwd, preset);
	}
}
