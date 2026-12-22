/**
 * Locates top-level `z9t-ui` fences in assistant Markdown without touching the
 * rest of the document. The returned blocks always cover `[0, text.length)`
 * exactly once, in order, so their slices concatenate back to the original.
 */

import {
	UI_FENCE_LANGUAGE,
	UI_MAX_CARDS_PER_ANSWER,
	type SplitAnswerOptions,
	type UiBlock,
} from "./contract";
import { parseUiCard } from "./validate";

interface SourceLine {
	/** UTF-16 offset of the first character of the line. */
	start: number;
	/** UTF-16 offset just past the line content (before CR/LF). */
	contentEnd: number;
	/** UTF-16 offset just past the line's terminator (or text.length). */
	end: number;
	/** Line content without CR/LF. */
	text: string;
	hasNewline: boolean;
}

function splitLines(text: string): SourceLine[] {
	const lines: SourceLine[] = [];
	let position = 0;
	while (position < text.length) {
		const newline = text.indexOf("\n", position);
		const lineEnd = newline === -1 ? text.length : newline;
		let contentEnd = lineEnd;
		if (contentEnd > position && text.charCodeAt(contentEnd - 1) === 13) contentEnd--;
		lines.push({
			start: position,
			contentEnd,
			end: newline === -1 ? text.length : newline + 1,
			text: text.slice(position, contentEnd),
			hasNewline: newline !== -1,
		});
		position = newline === -1 ? text.length : newline + 1;
	}
	return lines;
}

const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/u;
const LIST_MARKER = /^( *)([-*+]|\d{1,9}[.)])( +|$)/u;
const BLOCKQUOTE_LINE = /^ {0,3}>/u;
const CARD_OPENER_INFO = /^z9t-ui[ \t]*$/u;
const CARD_CLOSER = /^ {0,3}```[ \t]*$/u;

function leadingSpaces(text: string): number {
	let count = 0;
	while (count < text.length && text.charCodeAt(count) === 32) count++;
	return count;
}

function fenceCloses(line: string, fence: { character: string; length: number }): boolean {
	const match = /^( {0,3})(`{3,}|~{3,})([ \t]*)$/u.exec(line);
	if (!match) return false;
	const marker = match[2]!;
	return marker[0] === fence.character && marker.length >= fence.length;
}

/**
 * Split a complete or streaming assistant answer into Markdown and card blocks.
 *
 * - `card`: a closed, valid v1 block (the fence + trailing newline is consumed).
 * - `partial`: still streaming and unclosed; the UI shows a lightweight placeholder
 *   and never paints the raw JSON.
 * - `pending`: the entry is truncated mid-block; the user must load more first.
 * - `invalid`: closed with bad JSON/validation, or unclosed after completion.
 */
export function splitAnswer(text: string, options: SplitAnswerOptions): UiBlock[] {
	if (options.shownOffset > 0) {
		return text.length ? [{ kind: "markdown", start: 0, end: text.length }] : [];
	}
	if (!text) return [];
	const lines = splitLines(text);
	const blocks: UiBlock[] = [];
	let cursor = 0;
	let normalFence: { character: string; length: number } | undefined;
	let listIndent: number | undefined;
	let cards = 0;

	const pushMarkdown = (start: number, end: number): void => {
		if (end > start) blocks.push({ kind: "markdown", start, end });
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;

		if (normalFence) {
			if (fenceCloses(line.text, normalFence)) normalFence = undefined;
			continue;
		}

		if (line.text.trim().length === 0) continue;

		const indent = leadingSpaces(line.text);

		if (listIndent !== undefined) {
			const marker = LIST_MARKER.exec(line.text);
			if (marker) {
				const markerIndent = marker[1]!.length;
				const spacing = Math.max(1, marker[3]!.length);
				const contentIndent = markerIndent + marker[2]!.length + spacing;
				listIndent = markerIndent < listIndent ? contentIndent : contentIndent;
				continue;
			}
			if (indent >= listIndent) {
				// A fence inside a list item is list content, never a top-level card.
				const fence = FENCE_LINE.exec(line.text);
				if (fence) {
					const marker = fence[2]!;
					normalFence = { character: marker[0]!, length: marker.length };
				}
				continue;
			}
			listIndent = undefined;
		}

		const listMarker = LIST_MARKER.exec(line.text);
		if (listMarker) {
			const markerIndent = listMarker[1]!.length;
			const spacing = Math.max(1, listMarker[3]!.length);
			listIndent = markerIndent + listMarker[2]!.length + spacing;
			continue;
		}

		if (BLOCKQUOTE_LINE.test(line.text)) continue;
		if (indent >= 4) continue;

		const fence = FENCE_LINE.exec(line.text);
		if (!fence) continue;
		const marker = fence[2]!;
		const markerCharacter = marker[0]!;
		const info = fence[3]!;

		if (
			markerCharacter === "`" &&
			marker.length === 3 &&
			info !== undefined &&
			CARD_OPENER_INFO.test(info) &&
			info.startsWith(UI_FENCE_LANGUAGE)
		) {
			// During streaming an incomplete first line stays ordinary markdown until
			// its newline arrives. A complete (non-streaming) answer may still end on
			// this line, which is reported as invalid below.
			if (options.streaming && !line.hasNewline) break;

			const openerStart = line.start;
			const bodyStart = line.end;
			let closingIndex = -1;
			for (let scan = index + 1; scan < lines.length; scan++) {
				if (CARD_CLOSER.test(lines[scan]!.text)) {
					closingIndex = scan;
					break;
				}
			}
			const closed = closingIndex >= 0 && (!options.streaming || lines[closingIndex]!.hasNewline);
			if (!closed) {
				pushMarkdown(cursor, openerStart);
				const kind = options.truncated ? "pending" : options.streaming ? "partial" : "invalid";
				blocks.push({ kind, start: openerStart, end: text.length });
				cursor = text.length;
				break;
			}

			const closing = lines[closingIndex]!;
			const blockEnd = closing.end;
			pushMarkdown(cursor, openerStart);
			const body = text.slice(bodyStart, closing.start);
			if (cards >= UI_MAX_CARDS_PER_ANSWER) {
				// Over-budget cards degrade to readable raw text without repeated parsing.
				blocks.push({ kind: "invalid", start: openerStart, end: blockEnd });
			} else {
				const result = parseUiCard(body);
				if (result.ok) {
					cards++;
					blocks.push({ kind: "card", start: openerStart, end: blockEnd, card: result.card });
				} else {
					blocks.push({ kind: "invalid", start: openerStart, end: blockEnd });
				}
			}
			cursor = blockEnd;
			index = closingIndex;
			continue;
		}

		normalFence = { character: markerCharacter, length: marker.length };
	}

	pushMarkdown(cursor, text.length);
	return blocks;
}
