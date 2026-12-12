import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { replaceTabs } from "@oh-my-pi/pi-tui";
import { InkDocument } from "./ink-document";

export interface ProductDocumentContext {
	mode?: ExtensionContext["mode"];
	hasUI?: boolean;
	supportsEditor?: boolean;
	signal?: AbortSignal;
}

/** Read-only product output: paged from the top in a real TUI, editor fallback elsewhere. */
export async function showProductDocument(
	ui: Pick<ExtensionContext["ui"], "editor"> & { custom?: ExtensionContext["ui"]["custom"] },
	title: string,
	body: string,
	context: ProductDocumentContext = {},
): Promise<void> {
	const text = replaceTabs(body);
	if (context.mode === "tui" && context.hasUI && context.supportsEditor === true && ui.custom) {
		await ui.custom<void>(
			(tui, _theme, _keys, done) =>
				new InkDocument(
					title,
					text,
					() => Math.max(5, tui.terminal.rows - 2),
					() => done(),
				),
			{
				overlay: true,
				overlayOptions: { fullscreen: true, width: "100%", maxHeight: "100%", margin: 1, mouseTracking: false },
				signal: context.signal,
			},
		);
		return;
	}
	await ui.editor(title, text);
}
