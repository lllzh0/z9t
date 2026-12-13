import { expect, test } from "bun:test";
import { backdropTarget, choosePanelLayout } from "../src/layout";

test("the panel docks only while the chat keeps a usable width", () => {
	const at = (viewportWidth: number, openSurfaces = 1) =>
		choosePanelLayout({ narrow: false, viewportWidth, openSurfaces });
	expect(at(768)).toBe("drawer");
	expect(at(855)).toBe("drawer");
	expect(at(1024)).toBe("dock");
	expect(at(1280)).toBe("dock");
	expect(at(1366)).toBe("dock");
});

test("opening the preview plus the panel counts both surfaces", () => {
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1280, openSurfaces: 2 })).toBe("drawer");
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1600, openSurfaces: 2 })).toBe("dock");
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1366, openSurfaces: 0 })).toBe("dock");
	expect(choosePanelLayout({ narrow: true, viewportWidth: 390, openSurfaces: 1 })).toBe("drawer");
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
