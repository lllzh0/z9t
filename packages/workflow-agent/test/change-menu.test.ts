import { expect, test } from "bun:test";
import type { PendingTurnChanges } from "../src/changes/journal";
import { restoreMenuChoices } from "../src/changes/undo";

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
