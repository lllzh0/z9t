import { expect, test } from "bun:test";
import { backdropTarget, choosePanelLayout, chooseTaskLayout } from "../src/layout";

test("the panel docks only while the chat keeps a usable width", () => {
	const at = (viewportWidth: number, panelOpen = true) =>
		choosePanelLayout({ narrow: false, viewportWidth, panelOpen });
	expect(at(768)).toBe("drawer");
	expect(at(855)).toBe("drawer");
	expect(at(1023)).toBe("drawer");
	expect(at(1024)).toBe("dock");
	expect(at(1280)).toBe("dock");
	expect(at(1366)).toBe("dock");
});

test("no wide-screen surface reserves no dock column", () => {
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1366, panelOpen: false })).toBe("none");
	expect(choosePanelLayout({ narrow: false, viewportWidth: 1600, panelOpen: false })).toBe("none");
});

test("narrow screens always use the drawer, including the sidebar-only state", () => {
	expect(choosePanelLayout({ narrow: true, viewportWidth: 390, panelOpen: false })).toBe("drawer");
	expect(choosePanelLayout({ narrow: true, viewportWidth: 390, panelOpen: true })).toBe("drawer");
	expect(choosePanelLayout({ narrow: true, viewportWidth: 768, panelOpen: true })).toBe("drawer");
});

test("the task view chooses columns from its available content width", () => {
	expect(chooseTaskLayout(1200)).toBe("three");
	expect(chooseTaskLayout(1600)).toBe("three");
	expect(chooseTaskLayout(1199)).toBe("two");
	expect(chooseTaskLayout(960)).toBe("two");
	expect(chooseTaskLayout(959)).toBe("steps");
	expect(chooseTaskLayout(769)).toBe("steps");
	expect(chooseTaskLayout(768)).toBe("single");
	expect(chooseTaskLayout(390)).toBe("single");
	expect(chooseTaskLayout(320)).toBe("single");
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
