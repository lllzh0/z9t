import { expect, test } from "bun:test";
import { searchEnterAction, searchHitIndex } from "../src/navigation";

test("Enter reuses next/previous navigation only for the unchanged query with loaded hits", () => {
	expect(searchEnterAction({ query: "命中", lastQuery: "命中", hasResults: true })).toBe("next");
	expect(searchEnterAction({ query: "命中", lastQuery: "命中", hasResults: true, shift: true })).toBe("prev");
	// A changed or not-yet-loaded query runs a fresh search instead.
	expect(searchEnterAction({ query: "新词", lastQuery: "命中", hasResults: true })).toBe("search");
	expect(searchEnterAction({ query: "命中", lastQuery: "命中", hasResults: false })).toBe("search");
	expect(searchEnterAction({ query: " 命中 ", lastQuery: "命中", hasResults: true })).toBe("next");
	expect(searchEnterAction({ query: "   ", lastQuery: "命中", hasResults: true })).toBe("search");
});

test("search hit navigation wraps in both directions across four hits", () => {
	expect(searchHitIndex(0, 0, 1)).toBe(-1);
	// Unlocated search: Enter starts at the first hit, Shift+Enter at the last.
	expect(searchHitIndex(-1, 4, 1)).toBe(0);
	expect(searchHitIndex(-1, 4, -1)).toBe(3);

	let index = -1;
	const forward: number[] = [];
	for (let step = 0; step < 4; step++) {
		index = searchHitIndex(index, 4, 1);
		forward.push(index);
	}
	expect(forward).toEqual([0, 1, 2, 3]);
	const backward: number[] = [];
	for (let step = 0; step < 4; step++) {
		index = searchHitIndex(index, 4, -1);
		backward.push(index);
	}
	expect(backward).toEqual([2, 1, 0, 3]);
});
