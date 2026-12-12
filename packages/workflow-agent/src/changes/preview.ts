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
	const totalBytes = Buffer.byteLength(normalized);
	if (totalLines <= maxLines && totalBytes <= maxBytes)
		return { content: normalized, truncated: false, totalLines, shownLines: totalLines };

	// Few lines but oversized content (for example one very long command).
	// Keep the two ends of the text and name the byte size; there is no line
	// range to report, so never invent one.
	if (totalLines <= maxLines) {
		const marker = `…（内容过长，已保留首尾；共 ${totalLines} 行 / ${totalBytes} 字节）…`;
		const available = Math.max(1, maxBytes - Buffer.byteLength(marker) - 1);
		const content = `${clipTextToBytes(normalized, available)}\n${marker}`;
		return { content, truncated: true, totalLines, shownLines: totalLines };
	}

	const lineBudget = Math.max(3, maxLines);
	// Reserve one line for the marker; favor the beginning so early details
	// survive, while the final lines stay visible for "last line" checks.
	const contentLineBudget = lineBudget - 1;
	let tailCount = Math.min(
		5,
		Math.max(1, Math.floor(contentLineBudget * 0.25)),
		Math.max(1, totalLines - 2),
		Math.max(1, contentLineBudget - 1),
	);
	let headCount = Math.max(1, Math.min(contentLineBudget - tailCount, totalLines - tailCount - 1));
	for (;;) {
		const head = lines.slice(0, headCount);
		const tail = lines.slice(-tailCount);
		const omittedFrom = headCount + 1;
		const omittedTo = totalLines - tailCount;
		const marker = `…（第 ${omittedFrom}–${omittedTo} 行未显示，共 ${totalLines} 行；已保留首尾）…`;
		const content = [...head, marker, ...tail].join("\n");
		if (Buffer.byteLength(content) <= maxBytes)
			return {
				content,
				truncated: true,
				totalLines,
				shownLines: headCount + tailCount,
				omitted: { from: omittedFrom, to: omittedTo },
			};
		if (headCount + tailCount > 2) {
			if (tailCount > 1 && tailCount >= headCount) tailCount--;
			else if (headCount > 1) headCount--;
			else tailCount--;
			continue;
		}
		// Even one head line and one tail line exceed the byte budget; clip the
		// boundary lines but keep the reported omitted range exact.
		const available = Math.max(2, maxBytes - Buffer.byteLength(marker) - 2);
		const headBytes = Buffer.byteLength(head[0]!);
		const tailBytes = Buffer.byteLength(tail[0]!);
		const headShare = headBytes + tailBytes > 0 ? headBytes / (headBytes + tailBytes) : 0.5;
		let headBudget = Math.max(1, Math.min(headBytes || 1, Math.floor(available * headShare)));
		headBudget = Math.min(headBudget, Math.max(1, available - 1));
		const tailBudget = Math.max(1, Math.min(tailBytes || 1, available - headBudget));
		const headText = clipTextToBytes(head[0]!, headBudget);
		const tailText = clipTextToBytes(tail[0]!, tailBudget);
		const clipped = `${headText}\n${marker}\n${tailText}`;
		return {
			// The marker and newlines are accounted for above; the final guard
			// protects against multi-byte rounding at the boundary.
			content: Buffer.byteLength(clipped) <= maxBytes ? clipped : clipTextToBytes(clipped, maxBytes),
			truncated: true,
			totalLines,
			shownLines: 2,
			omitted: { from: omittedFrom, to: omittedTo },
		};
	}
}

/** Keep both ends of a single string within a byte budget. */
function clipTextToBytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(text) <= maxBytes) return text;
	const ellipsis = "…";
	const ellipsisBytes = Buffer.byteLength(ellipsis);
	if (maxBytes <= ellipsisBytes) return "";
	const budget = maxBytes - ellipsisBytes;
	const headBudget = Math.floor(budget * 0.55);
	const tailBudget = budget - headBudget;
	let head = "";
	let used = 0;
	for (const char of text) {
		const size = Buffer.byteLength(char);
		if (used + size > headBudget) break;
		head += char;
		used += size;
	}
	const chars = Array.from(text);
	let tail = "";
	used = 0;
	for (let index = chars.length - 1; index >= 0; index--) {
		const char = chars[index]!;
		const size = Buffer.byteLength(char);
		if (used + size > tailBudget) break;
		tail = char + tail;
		used += size;
	}
	return `${head}${ellipsis}${tail}`;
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
