/** Shared layout decisions for the browser workbench (kept DOM-free for tests). */
export type PanelLayout = "none" | "dock" | "drawer";

export const NAVIGATION_WIDTH = 80;
export const PANEL_WIDTH = 336;
export const PANEL_GUTTER = 16;
export const SIDEBAR_WIDTH = 232;
/** Below this the composer and decisions stop being comfortably reachable. */
export const MIN_CHAT_WIDTH = 360;

export interface PanelLayoutInput {
	narrow: boolean;
	viewportWidth: number;
	/** A panel or preview is open; both never coexist. */
	panelOpen: boolean;
}

/**
 * Choose side-by-side only when the chat keeps a practical width after the
 * sidebar and the open surface. A single breakpoint cannot cover the
 * 768-1366 range where 855px is cramped but 1280px is fine.
 */
export function choosePanelLayout(input: PanelLayoutInput): PanelLayout {
	// A narrow sidebar is also a modal drawer, so narrow is not a no-surface state.
	if (input.narrow) return "drawer";
	if (!input.panelOpen) return "none";
	const remaining = input.viewportWidth - NAVIGATION_WIDTH - SIDEBAR_WIDTH - PANEL_WIDTH - PANEL_GUTTER;
	return remaining >= MIN_CHAT_WIDTH ? "dock" : "drawer";
}

export type TaskLayout = "three" | "two" | "steps" | "single";

/**
 * Task columns follow the measured content area, not viewport breakpoints or
 * the session panel arithmetic. Narrow widths fall back to step navigation so
 * detail and edit actions keep the full content width.
 */
export function chooseTaskLayout(availableWidth: number): TaskLayout {
	if (availableWidth >= 1200) return "three";
	if (availableWidth >= 960) return "two";
	if (availableWidth >= 769) return "steps";
	return "single";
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
