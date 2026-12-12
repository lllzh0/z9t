import { formatPatch, structuredPatch } from "diff";
import { PREVIEW_LIMITS } from "@oh-my-pi/pi-tui/render/render-utils";

export interface BoundedPreview {
	content: string;
	truncated: boolean;
	totalLines: number;
	shownLines: number;
	omitted?: { from: number; to: number };
}

/**
 * Bound a preview by keeping both ends. A head-only cut can hide the last line
 * of a change the user is being asked to approve, so the middle goes instead
 * and the marker names the exact hidden range.
 */
export function boundPreview(text: string, maxLines: number, maxBytes: number): BoundedPreview {
	const normalized = text.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const totalLines = lines.length;
	const byteLength = (value: readonly string[]) =>
		value.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
	if (totalLines <= maxLines && byteLength(lines) <= maxBytes)
		return { content: normalized, truncated: false, totalLines, shownLines: totalLines };
	const lineBudget = Math.max(5, maxLines);
	// Favor the beginning so early details (kind, action) survive, while the
	// final lines stay visible for "last line" checks.
	const tailCount = Math.min(5, Math.max(1, Math.floor(lineBudget * 0.25)));
	let headCount = Math.max(1, lineBudget - tailCount - 1);
	let head = lines.slice(0, headCount);
	let tail = lines.slice(-tailCount);
	let omittedFrom = 0;
	let omittedTo = 0;
	let marker = "";
	for (;;) {
		omittedFrom = head.length + 1;
		omittedTo = totalLines - tail.length;
		marker = `…（第 ${omittedFrom}–${omittedTo} 行未显示，共 ${totalLines} 行；已保留首尾）…`;
		const size = byteLength(head) + byteLength(tail) + Buffer.byteLength(marker) + 1;
		if (size <= maxBytes || head.length + tail.length <= 2) break;
		if (tail.length > head.length) tail = tail.slice(1);
		else if (head.length > 1) head = head.slice(0, -1);
		else tail = tail.slice(0, -1);
		if (head.length + tail.length <= 2) break;
	}
	return {
		content: [...head, marker, ...tail].join("\n"),
		truncated: true,
		totalLines,
		shownLines: head.length + tail.length,
		omitted: { from: omittedFrom, to: omittedTo },
	};
}

/** Diff before bounding, so a long unchanged prefix cannot hide the change. */
export function changePreview(target: string, before: string | null, after: string, fragment = false) {
	const previewKind = fragment ? "replace" : before === null ? "create" : "overwrite";
	const beforeBytes = before === null ? 0 : Buffer.byteLength(before);
	const afterBytes = Buffer.byteLength(after);
	const patch = structuredPatch(target, target, before ?? "", after, "修改前", "修改后", { context: 3, timeout: 100 });
	if (!patch)
		return {
			previewKind,
			diff: "差异计算达到时间上限，请缩小本次修改后重试。",
			previewTruncated: true,
			beforeBytes,
			afterBytes,
		};
	let addedLines = 0;
	let removedLines = 0;
	for (const hunk of patch.hunks)
		for (const line of hunk.lines) {
			if (line.startsWith("+")) addedLines++;
			if (line.startsWith("-")) removedLines++;
		}
	const complete = patch.hunks.length ? formatPatch(patch) : "内容未改变。";
	const preview = boundPreview(complete, PREVIEW_LIMITS.OUTPUT_EXPANDED * 10, 8_000);
	return {
		previewKind,
		diff: preview.content,
		addedLines,
		removedLines,
		previewTruncated: preview.truncated,
		beforeBytes,
		afterBytes,
	};
}
