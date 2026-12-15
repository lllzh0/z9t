import { expect, test } from "bun:test";
import type { PendingTurnChanges } from "../src/changes/journal";
import {
	filterRestoreMenuChoices,
	paginateRestoreMenuChoices,
	resolveRestoreMenuChoice,
	restoreMenuChoices,
	restoreMenuPathLabel,
} from "../src/changes/undo";

const turns: PendingTurnChanges[] = [
	{
		turn: "raw-turn-uuid-1111",
		changes: 3,
		firstAt: "2026-12-13T08:00:00.000Z",
		lastAt: "2026-12-13T08:05:00.000Z",
		files: [
			{
				path: "/work/src/created.ts",
				changes: 2,
				firstAt: "2026-12-13T08:00:00.000Z",
				lastAt: "2026-12-13T08:05:00.000Z",
				created: true,
				deleted: false,
			},
			{
				path: "/work/docs/existing.md",
				changes: 1,
				firstAt: "2026-12-13T08:01:00.000Z",
				lastAt: "2026-12-13T08:01:00.000Z",
				created: false,
				deleted: false,
			},
		],
	},
	{
		turn: "raw-turn-uuid-2222",
		changes: 1,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		files: [
			{
				path: "/outside/removed.txt",
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: true,
			},
		],
	},
];

test("the restore menu lists human paths, actions, counts and turn time instead of raw change IDs", () => {
	const choices = restoreMenuChoices(turns, "/work");
	expect(choices.map(choice => choice.label)).toEqual([
		expect.stringContaining("整轮 · 2 个文件 · 删除 1、覆盖 1、重建 0"),
		expect.stringContaining("文件 · src/created.ts · 删除 · 2 次修改"),
		expect.stringContaining("文件 · docs/existing.md · 覆盖 · 1 次修改"),
		expect.stringContaining("整轮 · 1 个文件 · 删除 0、覆盖 0、重建 1"),
		expect.stringContaining("文件 · /outside/removed.txt · 重建 · 1 次修改"),
	]);
	for (const choice of choices) {
		expect(choice.label).toContain("轮次 ");
		// The opaque journal turn id is a value, not a displayed label.
		expect(choice.label).not.toContain("raw-turn-uuid");
		expect(choice.label).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
	}
	expect(choices[1]).toEqual({
		label: expect.stringContaining("src/created.ts"),
		turn: "raw-turn-uuid-1111",
		path: "/work/src/created.ts",
	});
	expect(choices[3]).toMatchObject({ turn: "raw-turn-uuid-2222" });
	expect(choices[3]?.path).toBeUndefined();
});

test("the restore menu is bounded and reports hidden entries instead of truncating silently", () => {
	const choices = restoreMenuChoices(turns, "/work", 3);
	expect(choices).toHaveLength(3);
	// Labels are unique so a stale terminal selection maps to one turn/path.
	expect(new Set(choices.map(choice => choice.label)).size).toBe(choices.length);
	expect(choices.at(-1)).toMatchObject({ hiddenCount: 3, turn: "" });
	expect(choices.at(-1)?.label).toContain("更多 · 已隐藏 3 项");
	expect(choices.at(-1)?.path).toBeUndefined();
	expect(restoreMenuChoices(turns, "/work", 0)).toEqual([]);
});

test("pagination and search reach a target beyond the 60-entry bound", () => {
	const files = Array.from({ length: 65 }, (_, index) => ({
		path: `/work/src/file-${String(index).padStart(2, "0")}.txt`,
		changes: 1,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		created: false,
		deleted: false,
	}));
	const largeTurn: PendingTurnChanges = {
		turn: "raw-turn-large",
		changes: files.length,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		files,
	};
	const all = restoreMenuChoices([largeTurn], "/work", Number.MAX_SAFE_INTEGER);
	expect(all).toHaveLength(66);
	expect(all.every(choice => choice.hiddenCount === undefined)).toBe(true);
	const last = all.at(-1)!;
	expect(last.path).toBe("/work/src/file-64.txt");
	// The default bounded pure helper stays compatible with older callers.
	const bounded = restoreMenuChoices([largeTurn], "/work");
	expect(bounded).toHaveLength(60);
	expect(bounded.at(-1)).toMatchObject({ hiddenCount: 7, turn: "" });
	expect(filterRestoreMenuChoices(bounded, "更多")).toEqual([]);

	const firstPage = paginateRestoreMenuChoices(all, 0, 20);
	expect(firstPage).toMatchObject({ page: 0, pageCount: 4, start: 0, end: 20 });
	expect(firstPage.choices).toHaveLength(20);
	const lastPage = paginateRestoreMenuChoices(all, 99, 20);
	expect(lastPage).toMatchObject({ page: 3, start: 60, end: 66 });
	expect(lastPage.choices.at(-1)).toBe(last);
	expect(paginateRestoreMenuChoices(all, -5, 20).page).toBe(0);
	expect(paginateRestoreMenuChoices([], 4, 20)).toMatchObject({
		page: 0,
		pageCount: 1,
		choices: [],
		start: 0,
		end: 0,
	});

	const matches = filterRestoreMenuChoices(all, "FILE-64.TXT");
	expect(matches).toEqual([last]);
	const resolved = resolveRestoreMenuChoice(all, matches[0]!.label);
	expect(resolved).toMatchObject({ turn: "raw-turn-large", path: "/work/src/file-64.txt" });
	expect(filterRestoreMenuChoices(all, "src/file-0")).toHaveLength(10);
	expect(filterRestoreMenuChoices(all, "")).toHaveLength(all.length);
});

test("shortened paths preserve the filename tail without splitting wide characters", () => {
	expect(restoreMenuPathLabel("目录/副本/报告.txt", 12)).toBe("…/报告.txt");
	expect(restoreMenuPathLabel("文件名很长📄.txt", 9)).toBe("…/📄.txt");
	expect(restoreMenuPathLabel("很长的文件名.txt", 1)).toBe("…");
});

test("search matches the full stored path even when the displayed label is shortened", () => {
	const deep = `/work/OMITTED_MARKER/${"filler/".repeat(40)}target/report.md`;
	const turn: PendingTurnChanges = {
		turn: "raw-turn-deep",
		changes: 1,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		files: [
			{
				path: deep,
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
		],
	};
	const choices = restoreMenuChoices([turn], "/work", Number.MAX_SAFE_INTEGER);
	const file = choices.find(choice => choice.path === deep)!;
	expect(file.label).not.toContain("OMITTED_MARKER");
	expect(filterRestoreMenuChoices(choices, "omitted_marker")).toEqual([file]);
	expect(resolveRestoreMenuChoice(choices, file.label)).toMatchObject({ turn: "raw-turn-deep", path: deep });
});

test("an invalid journal timestamp cannot inject terminal control sequences", () => {
	const unsafe: PendingTurnChanges[] = [
		{
			turn: "raw-turn-bad-time",
			changes: 1,
			firstAt: "\u001b[31m<img src=x onerror=alert(1)>",
			lastAt: "\u001b[31m<img src=x onerror=alert(1)>\nline",
			files: [
				{
					path: "/work/file.txt",
					changes: 1,
					firstAt: "not-a-date",
					lastAt: "not-a-date",
					created: false,
					deleted: false,
				},
			],
		},
	];
	const [choice] = restoreMenuChoices(unsafe, "/work");
	expect(choice?.label).toContain("<img src=x onerror=alert(1)>");
	expect(choice?.label).not.toContain("\u001b");
	expect(choice?.label).not.toContain("\n");
	expect(choice?.label).toContain("覆盖");
});

test("control and format characters in journal paths never reach the menu label", () => {
	const unsafe: PendingTurnChanges[] = [
		{
			turn: "raw-turn-bad-path",
			changes: 1,
			firstAt: "2026-12-13T09:00:00.000Z",
			lastAt: "2026-12-13T09:00:00.000Z",
			files: [
				{
					path: "/work/evil\u001b[31m/\u202efile\n.txt",
					changes: 1,
					firstAt: "2026-12-13T09:00:00.000Z",
					lastAt: "2026-12-13T09:00:00.000Z",
					created: false,
					deleted: false,
				},
			],
		},
	];
	const label = restoreMenuChoices(unsafe, "/work")[1]?.label ?? "";
	expect(label).toContain("evil[31m/file.txt");
	expect(label).not.toContain("\u001b");
	expect(label).not.toContain("\u202e");
	expect(label).not.toContain("\n");
});

test("long shared prefixes and same-named files in different folders resolve to distinct targets", () => {
	const longPrefix = `/work/${"p".repeat(220)}`;
	const sameNamePrefix = `/work/${"q".repeat(220)}`;
	const turn: PendingTurnChanges = {
		turn: "raw-turn-long-paths",
		changes: 4,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		files: [
			{
				path: `${longPrefix}/one.txt`,
				changes: 2,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
			{
				path: `${longPrefix}/two.txt`,
				changes: 2,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
			{
				path: `${sameNamePrefix}/alpha/report.md`,
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
			{
				path: `${sameNamePrefix}/beta/report.md`,
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
		],
	};
	const choices = restoreMenuChoices([turn], "/work");
	const files = choices.filter(choice => choice.path !== undefined);
	expect(new Set(files.map(choice => choice.label)).size).toBe(files.length);
	// Short labels keep the file name and the trailing folder that distinguishes
	// the two same-named files.
	expect(files.map(choice => choice.label)).toEqual([
		expect.stringContaining("one.txt"),
		expect.stringContaining("two.txt"),
		expect.stringContaining("alpha/report.md"),
		expect.stringContaining("beta/report.md"),
	]);
	const one = resolveRestoreMenuChoice(choices, files[0]!.label);
	const two = resolveRestoreMenuChoice(choices, files[1]!.label);
	expect(one?.path).toBe(`${longPrefix}/one.txt`);
	expect(two?.path).toBe(`${longPrefix}/two.txt`);
	// Choosing the second row must never resolve to the first one.
	expect(two?.path).not.toBe(one?.path);
	expect(resolveRestoreMenuChoice(choices, files[0]!.label)?.path).toBe(`${longPrefix}/one.txt`);
	expect(resolveRestoreMenuChoice(choices, files[2]!.label)?.path).toBe(`${sameNamePrefix}/alpha/report.md`);
	expect(resolveRestoreMenuChoice(choices, files[3]!.label)?.path).toBe(`${sameNamePrefix}/beta/report.md`);
});

test("the same path in two pending turns stays two selectable choices", () => {
	const turns: PendingTurnChanges[] = ["turn-early", "turn-late"].map((turn, index) => ({
		turn,
		changes: 1,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: `2026-12-13T10:0${index}:00.000Z`,
		files: [
			{
				path: "/work/src/a.txt",
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: `2026-12-13T10:0${index}:00.000Z`,
				created: false,
				deleted: false,
			},
		],
	}));
	const choices = restoreMenuChoices(turns, "/work");
	const files = choices.filter(choice => choice.path !== undefined);
	expect(files).toHaveLength(2);
	expect(files.every(choice => choice.conflict !== true)).toBe(true);
	expect(files[0]!.label).not.toBe(files[1]!.label);
	expect(files[0]!.label).toContain("轮次 1");
	expect(files[1]!.label).toContain("轮次 2");
	const early = resolveRestoreMenuChoice(choices, files[0]!.label);
	const late = resolveRestoreMenuChoice(choices, files[1]!.label);
	expect(early).toMatchObject({ turn: "turn-early", path: "/work/src/a.txt" });
	expect(late).toMatchObject({ turn: "turn-late", path: "/work/src/a.txt" });
	expect(early?.turn).not.toBe(late?.turn);
});

test("a display-name collision that survives full-path sanitizing is marked and cannot resolve to one target", () => {
	const turn: PendingTurnChanges = {
		turn: "raw-turn-collision",
		changes: 2,
		firstAt: "2026-12-13T09:00:00.000Z",
		lastAt: "2026-12-13T09:00:00.000Z",
		files: [
			{
				path: "/work/a\u0001b.txt",
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
			{
				path: "/work/ab.txt",
				changes: 1,
				firstAt: "2026-12-13T09:00:00.000Z",
				lastAt: "2026-12-13T09:00:00.000Z",
				created: false,
				deleted: false,
			},
		],
	};
	const choices = restoreMenuChoices([turn], "/work");
	const files = choices.filter(choice => choice.path !== undefined);
	expect(files).toHaveLength(2);
	expect(files.every(choice => choice.conflict === true)).toBe(true);
	expect(files.map(choice => choice.label)).toEqual([
		expect.stringContaining("显示名冲突"),
		expect.stringContaining("显示名冲突"),
	]);
	// Each row still resolves to exactly itself, but the conflict flag blocks it.
	expect(resolveRestoreMenuChoice(choices, files[0]!.label)?.conflict).toBe(true);
	expect(resolveRestoreMenuChoice(choices, files[1]!.label)?.conflict).toBe(true);

	// Two identical labels cannot identify a target even if a stale caller tries.
	expect(
		resolveRestoreMenuChoice(
			[
				{ label: "same", turn: "turn-a", path: "/a" },
				{ label: "same", turn: "turn-b", path: "/b" },
			],
			"same",
		),
	).toBeUndefined();
});
