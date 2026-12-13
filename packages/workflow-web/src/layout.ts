/** Shared layout decisions for the browser workbench (kept DOM-free for tests). */
export type PanelLayout = "dock" | "drawer";

export const PANEL_WIDTH = 380;
export const PANEL_GUTTER = 24;
export const SIDEBAR_WIDTH = 260;
/** Below this the composer and decisions stop being comfortably reachable. */
export const MIN_CHAT_WIDTH = 360;

export interface PanelLayoutInput {
	narrow: boolean;
	viewportWidth: number;
	/** Number of fixed surfaces open at once (panel and/or preview). */
	openSurfaces: number;
}

/**
 * Choose side-by-side only when the chat keeps a practical width after the
 * sidebar and every open surface. A single breakpoint cannot cover the
 * 768-1366 range where 855px is cramped but 1280px is fine.
 */
export function choosePanelLayout(input: PanelLayoutInput): PanelLayout {
	if (input.narrow || input.openSurfaces === 0) return input.narrow ? "drawer" : "dock";
	const remaining =
		input.viewportWidth - SIDEBAR_WIDTH - input.openSurfaces * (PANEL_WIDTH + PANEL_GUTTER);
	return remaining >= MIN_CHAT_WIDTH ? "dock" : "drawer";
}

export interface BackdropState {
	activePanel: boolean;
	previewSession: boolean;
	sidebarOpen: boolean;
	searchOpen: boolean;
}

/**
 * A backdrop click closes the topmost ordinary surface. A preview renders
 * above a panel, so it goes first. Approval decisions never use the backdrop.
 */
export function backdropTarget(state: BackdropState): "panel" | "preview" | "sidebar" | "search" | "none" {
	if (state.previewSession) return "preview";
	if (state.activePanel) return "panel";
	if (state.sidebarOpen) return "sidebar";
	if (state.searchOpen) return "search";
	return "none";
}
