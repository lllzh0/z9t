import { expect, test } from "bun:test";
import type {
	ChangeFileWire,
	ChangesPreviewWire,
	ChangesRestoreWire,
	ChangesViewWire,
} from "@z9t/workflow-ui-protocol";
import { renderChangesPanel } from "../src/changes-panel";
import { renderGitInspection } from "../src/git-review";

test("finished Git reviews need a fresh preview before another request", () => {
	const output = renderGitInspection(
		{
			diff: { id: "first", patch: "+hello", capturedAt: new Date(0).toISOString(), note: "", excluded: [] },
			review: { output: "建议 <b>检查</b>", requests: 1, tokens: 5, cost: 0.2, partial: false, cancelled: false },
		},
		"fixture",
		true,
		true,
	);
	expect(output).toContain("建议 &lt;b&gt;检查&lt;/b&gt;");
	expect(output).toContain("refresh-git-diff");
	expect(output).not.toContain("review-confirm");
});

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
	const rendered = renderChangesPanel({ preview, previewMode: "restore" });
	expect(rendered).toContain("将删除新建文件");
	expect(rendered).toContain("将覆盖");
	expect(rendered).toContain('class="danger"');
	expect(rendered).toContain("确认恢复 2 个文件：删除 1、覆盖 1、重建 0");
	expect(rendered).not.toContain('class="primary"');
	expect(rendered).toContain("删除、覆盖或重建");
	expect(rendered).not.toContain("<img");
});

test("a diff shows the recorded change, including deletions and net-zero turns, without a restore action", () => {
	const rendered = renderChangesPanel({
		previewMode: "diff",
		preview: {
			revision: "rev",
			turn: "turn",
			firstAt: invalidTime,
			lastAt: invalidTime,
			changes: 4,
			files: [
				{ ...file("delete", "new.txt"), diff: "+added" },
				{ ...file("recreate", "gone.txt"), diff: "-removed" },
				{ ...file("delete", "temporary.txt"), unchanged: true },
			],
			deleteCount: 1,
			overwriteCount: 0,
			recreateCount: 1,
			boundary: "只恢复直接写入。",
		},
	});
	expect(rendered).toMatch(/新增<\/span>\s*<code[^>]*>new.txt/);
	expect(rendered).toMatch(/删除<\/span>\s*<code[^>]*>gone.txt/);
	expect(rendered).toMatch(/无变化<\/span>\s*<code[^>]*>temporary.txt/);
	expect(rendered).not.toContain("data-changes-restore-turn");
});

test("a turn back at its starting state only closes its records without claiming a deletion", () => {
	const rendered = renderChangesPanel({
		previewMode: "restore",
		preview: {
			revision: "rev",
			turn: "turn",
			firstAt: invalidTime,
			lastAt: invalidTime,
			changes: 2,
			files: [{ ...file("delete", "temp.txt"), unchanged: true }],
			deleteCount: 0,
			overwriteCount: 0,
			recreateCount: 0,
			boundary: "只恢复直接写入。",
		},
	});
	expect(rendered).toContain("不会改动文件");
	expect(rendered).not.toContain("确认恢复 1 个文件");
	expect(rendered).not.toContain("将删除");
});

test("restore results separate files that needed no change", () => {
	const restore: ChangesRestoreWire = {
		revision: "revision-1",
		turn: "turn-1",
		files: [
			{
				path: "/workspace/ephemeral.txt",
				relativePath: "ephemeral.txt",
				action: "delete",
				status: "unchanged",
				message: "已处于本轮开始时的状态",
			},
		],
		restored: 0,
		unchanged: 1,
		conflict: 0,
		pending: 0,
		complete: true,
		boundary: "只恢复直接写入。",
	};
	const rendered = renderChangesPanel({ restore });
	expect(rendered).toContain("已恢复 0 个文件，1 个无需恢复。");
	expect(rendered).toContain("无需恢复 · 已处于本轮开始时的状态");
	expect(rendered).not.toContain('data-action="delete"');
	expect(rendered).not.toContain("已恢复 · 无需恢复");
});
