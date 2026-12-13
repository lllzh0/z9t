import { expect, test } from "bun:test";
import { backdropTarget, choosePanelLayout } from "../src/layout";

test("the panel docks only while the chat keeps a usable width", () => {
	const at = (viewportWidth: number, panelOpen = true) =>
		choosePanelLayout({ narrow: false, viewportWidth, panelOpen });
	expect(at(768)).toBe("drawer");
	expect(at(855)).toBe("drawer");
	expect(at(1024)).toBe("dock");
	expect(at(1280)).toBe("dock");
	expect(at(1366)).toBe("dock");
});

test("a closed surface docks while narrow screens always use the drawer", () => {
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1366, panelOpen: false })).toBe("dock");
	expect(choosePanelLayout({ narrow: true, viewportWidth: 390, panelOpen: true })).toBe("drawer");
	expect(choosePanelLayout({ narrow: true, viewportWidth: 390, panelOpen: false })).toBe("drawer");
});

test("the backdrop closes the topmost ordinary surface, never a decision", () => {
	expect(backdropTarget({ activePanel: true, previewSession: true, sidebarOpen: true, searchOpen: true })).toBe(
		"preview",
	);
	expect(
		backdropTarget({ activePanel: true, previewSession: false, sidebarOpen: true, searchOpen: true }),
	).toBe("panel");
	expect(
		backdropTarget({ activePanel: false, previewSession: true, sidebarOpen: true, searchOpen: true }),
	).toBe("preview");
	expect(
		backdropTarget({ activePanel: false, previewSession: false, sidebarOpen: true, searchOpen: true }),
	).toBe("sidebar");
	expect(
		backdropTarget({ activePanel: false, previewSession: false, sidebarOpen: false, searchOpen: true }),
	).toBe("search");
	expect(
		backdropTarget({ activePanel: false, previewSession: false, sidebarOpen: false, searchOpen: false }),
	).toBe("none");
});
