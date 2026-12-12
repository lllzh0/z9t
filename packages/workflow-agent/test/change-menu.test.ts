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

test("the restore menu is bounded and keeps a stable selection value", () => {
	const choices = restoreMenuChoices(turns, "/work", 3);
	expect(choices).toHaveLength(3);
	// Labels are unique so a stale terminal selection maps to one turn/path.
	expect(new Set(choices.map(choice => choice.label)).size).toBe(choices.length);
});
