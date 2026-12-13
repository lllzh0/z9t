import { expect, test } from "bun:test";
import type { ChangeFileWire, ChangesPreviewWire, ChangesViewWire } from "@z9t/workflow-ui-protocol";
import { renderChangesPanel } from "../src/changes-panel";

const invalidTime = '"><img src=x onerror=alert(1)>';

function file(action: ChangeFileWire["action"], target: string, at = invalidTime): ChangeFileWire {
	return {
		path: `/workspace/${target}`,
		relativePath: target,
		action,
		changes: 1,
		firstAt: at,
		lastAt: at,
	};
}

test("malformed journal timestamps render a safe placeholder instead of HTML", () => {
	const view: ChangesViewWire = {
		revision: "revision-1",
		boundary: "只恢复直接写入。",
		turns: [
			{
				turn: "turn-1",
				firstAt: invalidTime,
				lastAt: invalidTime,
				changes: 1,
				files: [file("overwrite", "file.txt")],
				deleteCount: 0,
				overwriteCount: 1,
				recreateCount: 0,
			},
		],
	};
	const rendered = renderChangesPanel({ view });
	expect(rendered).toContain("时间未知");
	expect(rendered).not.toContain("<img");
	expect(rendered).not.toContain("alert(1)");
});

test("the restore confirmation is destructive and names deletion, overwrite and recreate", () => {
	const preview: ChangesPreviewWire = {
		revision: "revision-1",
		turn: "turn-1",
		firstAt: invalidTime,
		lastAt: invalidTime,
		changes: 2,
		files: [file("delete", "gone.txt"), file("overwrite", "kept.txt")],
		deleteCount: 1,
		overwriteCount: 1,
		recreateCount: 0,
		boundary: "只恢复直接写入。",
	};
	const rendered = renderChangesPanel({ preview });
	expect(rendered).toContain('class="danger"');
	expect(rendered).toContain("确认恢复 2 个文件：删除 1、覆盖 1、重建 0");
	expect(rendered).not.toContain('class="primary"');
	expect(rendered).toContain("删除或覆盖");
	expect(rendered).not.toContain("<img");
});
