import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import type { TUI } from "@oh-my-pi/pi-tui";
import {
	claimHandoffBundle,
	discardHandoffBundle,
	finalizeHandoffBundle,
	type HandoffDraftEntry,
	type HandoffImport,
	writeHandoffBundle,
} from "./handoff-draft";

export interface Draft {
	text: string;
	images: ImageContent[];
	links: (string | undefined)[];
	cursor: { line: number; col: number };
}

type RestorableDraft = Omit<Draft, "cursor"> & { cursor?: { line: number; col: number } };

/** Saved coordinates refer to the expanded draft, even when setDraft recreated chips. */
function moveCursor(editor: CustomEditor, text: string, cursor: { line: number; col: number }): void {
	const lines = text.split("\n");
	const line = Math.max(0, Math.min(cursor.line, lines.length - 1));
	const col = Math.max(0, Math.min(cursor.col, lines[line]!.length));
	let offset = col;
	for (let index = 0; index < line; index++) offset += lines[index]!.length + 1;
	editor.moveToExpandedOffset(offset);
}

export function snapshotEditorDraft(editor: CustomEditor): Draft {
	// Large pastes are stored expanded: submit content stays exact, but a restored
	// draft shows the pasted body instead of a `[Paste #N]` chip (the editor has no
	// public API to restore its private paste table/counter).
	return {
		text: editor.getExpandedText(),
		images: [...editor.pendingImages],
		links: [...editor.pendingImageLinks],
		cursor: editor.getExpandedCursor(),
	};
}

function entry(draft: RestorableDraft): HandoffDraftEntry {
	return {
		text: draft.text,
		images: [...draft.images],
		links: [...draft.links],
		...(draft.cursor ? { cursor: { ...draft.cursor } } : {}),
	};
}

export function applyEditorDraft(editor: CustomEditor, draft: RestorableDraft | undefined): void {
	editor.clearDraft();
	if (!draft) return;
	editor.setDraft(draft.text, draft.images);
	editor.pendingImageLinks = [...draft.links];
	editor.imageLinks = editor.pendingImageLinks;
	if (draft.cursor) moveCursor(editor, draft.text, draft.cursor);
}

/** Process-local drafts follow the actual committed session, even when UI refresh throws. */
export class SessionDrafts {
	readonly #drafts = new Map<string, RestorableDraft>();
	constructor(
		readonly editor: () => CustomEditor,
		readonly sessionKey: () => string,
		readonly tui: TUI,
		readonly onReady: (discarded: boolean) => void = () => {},
	) {}
	/** True when this session holds non-empty text or images waiting in this process. */
	hasDraft(sessionId: string): boolean {
		const draft = this.#drafts.get(sessionId);
		return !!draft && (draft.text.trim().length > 0 || draft.images.length > 0);
	}
	/** Keep parked images and their placeholders together until the real composer opens. */
	parkedText(sessionId: string): string | undefined {
		const draft = this.#drafts.get(sessionId);
		if (sessionId === this.sessionKey() || draft?.images.length || draft?.links.length) return undefined;
		return draft?.text ?? "";
	}
	saveParkedText(sessionId: string, text: string): void {
		if (this.parkedText(sessionId) === undefined) return;
		if (text) this.#drafts.set(sessionId, { text, images: [], links: [] });
		else this.#drafts.delete(sessionId);
	}
	async switch(operation: () => Promise<void>): Promise<void> {
		const editor = this.editor();
		this.#drafts.set(this.sessionKey(), snapshotEditorDraft(editor));
		let discarded = false;
		const releaseInput = this.tui.addInputListener(() => {
			discarded = true;
			return { consume: true };
		});
		try {
			await operation();
		} finally {
			try {
				applyEditorDraft(this.editor(), this.#drafts.get(this.sessionKey()));
			} finally {
				this.tui.terminal.discardPendingInput?.();
				releaseInput();
				this.onReady(discarded);
			}
		}
	}
	/** Persist the focused draft and every parked session draft for a handoff. */
	async exportHandoff(input: {
		home: string;
		cwd: string;
		sourcePreset: string;
		activeSession: string;
		requestId: string;
	}): Promise<string> {
		const drafts: Record<string, HandoffDraftEntry> = {};
		for (const [key, draft] of this.#drafts) drafts[key] = entry(draft);
		drafts[input.activeSession] = entry(snapshotEditorDraft(this.editor()));
		return writeHandoffBundle(input.home, input.requestId, {
			sourcePreset: input.sourcePreset,
			cwd: input.cwd,
			activeSession: input.activeSession,
			discardedDuringSwitch: false,
			drafts,
		});
	}
	/** Update the flag just before the source commits and exits. */
	async finalizeHandoff(file: string, discarded: boolean): Promise<void> {
		await finalizeHandoffBundle(file, discarded);
	}
	async discardHandoff(file: string): Promise<void> {
		await discardHandoffBundle(file);
	}
	/**
	 * Claim a handoff bundle, restore the active session's draft, and park every
	 * other session's draft so a later `/resume` in this process still has it.
	 * The bundle is deleted only after {@link HandoffImport.commit}, letting a
	 * rollback process read it when the target never activates.
	 */
	async importHandoff(input: {
		home: string;
		cwd: string;
		file: string;
		activeSession: string;
		takeover: boolean;
		/** Explicit rollback/manual recovery may intentionally read an older bundle. */
		allowExpired?: boolean;
	}): Promise<HandoffImport | undefined> {
		const claimed = await claimHandoffBundle(
			input.home,
			input.file,
			input.takeover,
			input.cwd,
			input.allowExpired === true,
		);
		if (!claimed) return;
		const { bundle } = claimed;
		const keys = Object.keys(bundle.drafts);
		let restoredActive = false;
		for (const key of keys) {
			const draft = bundle.drafts[key]!;
			// Keeping the active slot in the map too means clearing the editor without
			// switching cannot silently drop the carried draft again.
			this.#drafts.set(key, draft);
			if (key === input.activeSession) {
				if (draft.text.trim() || draft.images.length) {
					applyEditorDraft(this.editor(), draft);
					restoredActive = true;
				}
			}
		}
		return {
			sourcePreset: bundle.sourcePreset,
			restoredActive,
			discarded: bundle.discardedDuringSwitch,
			count: keys.length,
			commit: claimed.commit,
		};
	}
}
