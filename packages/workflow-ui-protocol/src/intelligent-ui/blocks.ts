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

function splitLines(text: string, baseOffset = 0): SourceLine[] {
	const lines: SourceLine[] = [];
	let position = 0;
	while (position < text.length) {
		const newline = text.indexOf("\n", position);
		const lineEnd = newline === -1 ? text.length : newline;
		let contentEnd = lineEnd;
		if (contentEnd > position && text.charCodeAt(contentEnd - 1) === 13) contentEnd--;
		lines.push({
			start: baseOffset + position,
			contentEnd: baseOffset + contentEnd,
			end: baseOffset + (newline === -1 ? text.length : newline + 1),
			text: text.slice(position, contentEnd),
			hasNewline: newline !== -1,
		});
		position = newline === -1 ? text.length : newline + 1;
	}
	return lines;
}

const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/u;
const LIST_MARKER = /^( {0,3})([-*+]|\d{1,9}[.)])(?: +|$)/u;
const BLOCKQUOTE_PREFIX = /^ {0,3}>[ \t]?/u;
const HTML_COMMENT_START = /^ {0,3}<!--/u;
const CARD_OPENER_INFO = new RegExp(`^${UI_FENCE_LANGUAGE}[ \\t]*$`, "u");
const HEADING = /^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*$)/u;
const THEMATIC_BREAK = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const CARD_CLOSER = /^ {0,3}```[ \t]*$/u;
const HTML_RAW_TEXT_START = /^ {0,3}<(script|pre|style|textarea)(?:[ \t>]|$)/iu;
const HTML_BLOCK_TAG_NAMES =
	"address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_BLOCK_TAG_START = new RegExp(
	`^ {0,3}</?(?:${HTML_BLOCK_TAG_NAMES})(?:[ \\t>]|/?>|$)`,
	"iu",
);
const HTML_TAG_LINE =
	/^ {0,3}(?:<[a-z][a-z0-9-]*(?:[ \t]+[^<>]*)?\/?>|<\/[a-z][a-z0-9-]*[ \t]*>)[ \t]*$/iu;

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

function isCardOpener(fence: RegExpExecArray | null): boolean {
	return fence?.[2] === "```" && CARD_OPENER_INFO.test(fence[3]!);
}

function isParagraphText(line: string): boolean {
	return (
		!HEADING.test(line) &&
		!THEMATIC_BREAK.test(line) &&
		!HTML_COMMENT_START.test(line) &&
		!HTML_RAW_TEXT_START.test(line) &&
		!HTML_BLOCK_TAG_START.test(line)
	);
}

type Container = { type: "quote" } | { type: "list"; delimiter: string; markerIndent: number; markerWidth: number };

interface NormalFence {
	character: string;
	length: number;
	/** Container depth when the fence opened; ending the container ends the fence. */
	depth: number;
}

type HtmlBlockState =
	| { kind: "comment"; depth: number }
	| { kind: "rawText"; depth: number; closing: RegExp }
	| { kind: "block"; depth: number };

interface LineContextInit {
	cards?: number;
}

type LineClassification = { kind: "content" } | { kind: "card-opener" };

/**
 * Recovers the Markdown container/leaf context needed to tell a truly
 * top-level fence from one nested in a list, quote, outer fence, indented code
 * block or HTML comment. This is shared by the browser and terminal splitters.
 */
class MarkdownLineContext {
	readonly #containers: Container[] = [];
	#normalFence: NormalFence | undefined;
	#htmlBlock: HtmlBlockState | undefined;
	#paragraph = false;
	#afterBlank = false;
	#cards: number;

	constructor(init: LineContextInit = {}) {
		this.#cards = init.cards ?? 0;
	}

	get cards(): number {
		return this.#cards;
	}

	incrementCards(): void {
		this.#cards++;
	}

	#matchHtmlBlockStart(remaining: string, inParagraph: boolean): HtmlBlockState | undefined {
		const depth = this.#containers.length;
		if (HTML_COMMENT_START.test(remaining)) {
			return remaining.includes("-->") ? undefined : { kind: "comment", depth };
		}
		const rawText = HTML_RAW_TEXT_START.exec(remaining);
		if (rawText) {
			const closing = new RegExp(`</${rawText[1]!.toLowerCase()}>`, "iu");
			return closing.test(remaining) ? undefined : { kind: "rawText", depth, closing };
		}
		// A generic tag such as <br> cannot interrupt paragraph text.
		if (HTML_BLOCK_TAG_START.test(remaining) || (!inParagraph && HTML_TAG_LINE.test(remaining)))
			return { kind: "block", depth };
		return undefined;
	}

	scanLine(line: SourceLine): LineClassification {
		// pi-utils/marked expands tabs to four spaces. Normalize only the
		// context scan, never the original text or the offsets used to slice it.
		let remaining = line.text.replaceAll("\t", "    ");
		const blank = remaining.trim().length === 0;
		const afterBlank = this.#afterBlank;
		this.#afterBlank = blank;
		const inParagraph = this.#paragraph;
		this.#paragraph = false;

		let matched = 0;
		if (!blank) {
			for (; matched < this.#containers.length; matched++) {
				const container = this.#containers[matched]!;
				if (container.type === "quote") {
					const quote = BLOCKQUOTE_PREFIX.exec(remaining);
					if (!quote) break;
					remaining = remaining.slice(quote[0].length);
					continue;
				}
				const indent = leadingSpaces(remaining);
				// Match parseList in pi-utils/marked. A block indented beyond the
				// marker stays inside the list, regardless of padding after it.
				if (indent <= container.markerIndent) break;
				remaining = remaining.slice(Math.min(indent, container.markerWidth));
			}
		} else {
			matched = this.#containers.length;
			remaining = "";
		}
		// A lightly indented continuation can follow a heading inside a
		// list. A blank line ends that exception. Unindented text only
		// continues an existing paragraph.
		if (
			(inParagraph || (!afterBlank && remaining.startsWith(" "))) &&
			this.#containers[matched]?.type === "list" &&
			remaining.trim().length > 0 &&
			!FENCE_LINE.test(remaining) &&
			!LIST_MARKER.test(remaining) &&
			!BLOCKQUOTE_PREFIX.test(remaining) &&
			isParagraphText(remaining)
		) {
			this.#paragraph = true;
			return { kind: "content" };
		}
		const continuesParagraph = inParagraph && matched === this.#containers.length;
		const previous = this.#containers[matched];
		if (matched < this.#containers.length) this.#containers.length = matched;

		if (this.#normalFence) {
			const fence = this.#normalFence;
			if (this.#containers.length < fence.depth) {
				// The containing list/quote ended, so its fenced code block ended too.
				this.#normalFence = undefined;
			} else {
				if (fenceCloses(remaining, fence)) this.#normalFence = undefined;
				return { kind: "content" };
			}
		}

		if (this.#htmlBlock) {
			const block = this.#htmlBlock;
			if (this.#containers.length < block.depth) {
				// A comment/raw-HTML block cannot outlive its list or quote container.
				this.#htmlBlock = undefined;
			} else {
				const ended =
					block.kind === "comment"
						? remaining.includes("-->")
						: block.kind === "rawText"
							? block.closing.test(remaining)
							: remaining.trim().length === 0;
				if (ended) this.#htmlBlock = undefined;
				return { kind: "content" };
			}
		}

		if (blank || remaining.trim().length === 0) return { kind: "content" };
		if (leadingSpaces(remaining) >= 4) {
			// Indented code cannot interrupt a paragraph in the same container.
			this.#paragraph = continuesParagraph;
			return { kind: "content" };
		}

		let checkedDelimiter: string | undefined;
		for (;;) {
			const quote = BLOCKQUOTE_PREFIX.exec(remaining);
			if (quote) {
				checkedDelimiter = undefined;
				this.#containers.push({ type: "quote" });
				remaining = remaining.slice(quote[0].length);
				if (remaining.trim().length === 0 || leadingSpaces(remaining) >= 4) return { kind: "content" };
				continue;
			}
			const list = LIST_MARKER.exec(remaining);
			if (list) {
				const delimiter = list[2]!.at(-1)!;
				// Siblings keep the first item's indentation threshold. Each
				// item still strips its own marker width from continuation lines.
				const sibling =
					this.#containers.length === matched && previous?.type === "list" && previous.delimiter === delimiter;
				// Removing another identical marker cannot turn a failed rule
				// match into a valid one. Scan each run only once.
				if (!sibling && delimiter !== checkedDelimiter && THEMATIC_BREAK.test(remaining))
					return { kind: "content" };
				checkedDelimiter = sibling ? undefined : delimiter;
				const markerIndent = sibling ? previous.markerIndent : list[1]!.length;
				const markerWidth = list[1]!.length + list[2]!.length + 1;
				this.#containers.push({ type: "list", delimiter, markerIndent, markerWidth });
				remaining = remaining.slice(list[0].length);
				if (remaining.trim().length === 0 || leadingSpaces(remaining) >= 4) return { kind: "content" };
				continue;
			}
			break;
		}

		const htmlStart = this.#matchHtmlBlockStart(remaining, continuesParagraph && matched === this.#containers.length);
		if (htmlStart) {
			this.#htmlBlock = htmlStart;
			return { kind: "content" };
		}

		const fence = FENCE_LINE.exec(remaining);
		if (!fence) {
			this.#paragraph = isParagraphText(remaining);
			return { kind: "content" };
		}
		const depth = this.#containers.length;
		if (depth === 0 && isCardOpener(fence)) return { kind: "card-opener" };
		const marker = fence[2]!;
		this.#normalFence = { character: marker[0]!, length: marker.length, depth };
		return { kind: "content" };
	}
}

function unclosedKind(options: SplitAnswerOptions): "pending" | "partial" | "invalid" {
	return options.truncated ? "pending" : options.streaming ? "partial" : "invalid";
}

function scanBlocks(
	text: string,
	options: SplitAnswerOptions,
	startOffset: number,
	cards: number,
	onCardParse?: () => void,
): UiBlock[] {
	const lines = splitLines(text.slice(startOffset), startOffset);
	const context = new MarkdownLineContext({ cards });
	const blocks: UiBlock[] = [];
	let cursor = startOffset;

	const pushMarkdown = (start: number, end: number): void => {
		if (end > start) blocks.push({ kind: "markdown", start, end });
	};

	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const classification = context.scanLine(line);
		if (classification.kind !== "card-opener") continue;

		// During streaming an incomplete first line stays ordinary markdown until
		// its newline arrives. A complete (non-streaming) answer may still end on
		// this line, which is reported as invalid below.
		if (options.streaming && !line.hasNewline) break;

		const openerStart = line.start;
		const bodyStart = line.end;

		// Find the first closing fence. If a dedicated block never closed, recover
		// only at a later top-level dedicated block (never inside a normal code
		// fence, list, quote or indented code).
		let closingIndex = -1;
		let recoveryIndex = -1;
		const recoveryContext = new MarkdownLineContext();
		for (let scan = index + 1; scan < lines.length; scan++) {
			const candidate = lines[scan]!;
			if (CARD_CLOSER.test(candidate.text)) {
				closingIndex = scan;
				break;
			}
			if (!candidate.hasNewline) continue;
			if (recoveryContext.scanLine(candidate).kind === "card-opener") {
				recoveryIndex = scan;
				break;
			}
		}

		const closing = closingIndex >= 0 ? lines[closingIndex]! : undefined;
		// A closing fence line needs a real newline to be confirmed while the
		// message can still grow or is a truncated preview slice. Only a complete,
		// untruncated answer may confirm a closing fence at EOF without one.
		const closed = !!closing && (closing.hasNewline || (!options.streaming && !options.truncated));
		if (!closed) {
			pushMarkdown(cursor, openerStart);
			const end = recoveryIndex >= 0 ? lines[recoveryIndex]!.start : text.length;
			blocks.push({ kind: unclosedKind(options), start: openerStart, end });
			cursor = end;
			if (recoveryIndex >= 0) {
				index = recoveryIndex - 1;
				continue;
			}
			break;
		}

		const blockEnd = closing.end;
		pushMarkdown(cursor, openerStart);
		const body = text.slice(bodyStart, closing.start);
		if (context.cards >= UI_MAX_CARDS_PER_ANSWER) {
			// Over-budget cards degrade to readable raw text without repeated parsing.
			blocks.push({ kind: "invalid", start: openerStart, end: blockEnd });
		} else {
			onCardParse?.();
			const result = parseUiCard(body);
			if (result.ok) {
				context.incrementCards();
				blocks.push({ kind: "card", start: openerStart, end: blockEnd, card: result.card });
			} else {
				blocks.push({ kind: "invalid", start: openerStart, end: blockEnd });
			}
		}
		cursor = blockEnd;
		index = closingIndex;
	}

	pushMarkdown(cursor, text.length);
	return blocks;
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
	return scanBlocks(text, options, 0, 0);
}

export interface IncrementalSplitState {
	text: string;
	options: SplitAnswerOptions;
	result: UiBlock[];
	stableText: string;
	stableEnd: number;
	stableBlocks: UiBlock[];
	stableCards: number;
}

export function createIncrementalSplitState(): IncrementalSplitState {
	return {
		text: "",
		options: { streaming: false, truncated: false, shownOffset: 0 },
		result: [],
		stableText: "",
		stableEnd: 0,
		stableBlocks: [],
		stableCards: 0,
	};
}

function sameSplitOptions(a: SplitAnswerOptions, b: SplitAnswerOptions): boolean {
	return a.streaming === b.streaming && a.truncated === b.truncated && a.shownOffset === b.shownOffset;
}

function resetIncrementalState(state: IncrementalSplitState): void {
	state.text = "";
	state.options = { streaming: false, truncated: false, shownOffset: 0 };
	state.result = [];
	state.stableText = "";
	state.stableEnd = 0;
	state.stableBlocks = [];
	state.stableCards = 0;
}

/** A closed card/invalid block followed by a real newline cannot change on append. */
function isStableClosedBlock(text: string, block: UiBlock): boolean {
	if (block.kind !== "card" && block.kind !== "invalid") return false;
	const raw = text.slice(block.start, block.end);
	if (!raw.endsWith("\n")) return false;
	const beforeNewline = raw.slice(0, -1);
	const lastNewline = beforeNewline.lastIndexOf("\n");
	const lastLine = beforeNewline.slice(lastNewline + 1).replace(/\r$/u, "");
	if (!CARD_CLOSER.test(lastLine)) return false;
	const firstLineEnd = raw.indexOf("\n");
	const firstLine = (firstLineEnd === -1 ? raw : raw.slice(0, firstLineEnd)).replace(/\r$/u, "");
	return isCardOpener(FENCE_LINE.exec(firstLine));
}

/**
 * Cache only through a closed card/invalid block ending with a real newline.
 * A later closed block also fixes the boundary of any earlier broken opener
 * recovered by the scanner. Only the kind of that broken block depends on
 * the options. Trailing Markdown may still absorb a later indented line.
 */
function updateStablePrefix(
	text: string,
	blocks: readonly UiBlock[],
	state: IncrementalSplitState,
	limit = text.length,
): void {
	let stableIndex = -1;
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index]!;
		if (block.end <= limit && isStableClosedBlock(text, block)) {
			stableIndex = index;
			break;
		}
	}
	if (stableIndex < 0) {
		state.stableText = "";
		state.stableEnd = 0;
		state.stableBlocks = [];
		state.stableCards = 0;
		return;
	}
	const stableBlocks = blocks.slice(0, stableIndex + 1);
	const end = stableBlocks[stableBlocks.length - 1]!.end;
	let cards = 0;
	for (const block of stableBlocks) if (block.kind === "card") cards++;
	state.stableBlocks = stableBlocks;
	state.stableEnd = end;
	state.stableText = text.slice(0, end);
	state.stableCards = cards;
}

/**
 * Incremental split for cumulative streaming snapshots. The cached prefix is
 * identified by its exact text (never by offset or a short signature); pure
 * appends rescan only the unstable tail from the last stable closed block.
 */
export function splitAnswerIncremental(
	text: string,
	options: SplitAnswerOptions,
	state: IncrementalSplitState,
	onCardParse?: () => void,
): UiBlock[] {
	if (options.shownOffset > 0) {
		resetIncrementalState(state);
		return text.length ? [{ kind: "markdown", start: 0, end: text.length }] : [];
	}
	if (!text) {
		resetIncrementalState(state);
		return [];
	}
	if (state.text === text && sameSplitOptions(state.options, options)) return state.result;
	if (!text.startsWith(state.stableText)) {
		// On rollback or rewrite, keep closed blocks before the first difference.
		let common = 0;
		while (common < text.length && text.charCodeAt(common) === state.stableText.charCodeAt(common)) common++;
		updateStablePrefix(state.stableText, state.stableBlocks, state, common);
	}
	let blocks = state.stableBlocks;
	const kind = unclosedKind(options);
	if (unclosedKind(state.options) !== kind) {
		blocks = blocks.map(block => {
			if (block.kind === "markdown" || block.kind === "card" || isStableClosedBlock(text, block)) return block;
			return { ...block, kind };
		});
	}
	const tail = scanBlocks(text, options, state.stableEnd, state.stableCards, onCardParse);
	state.text = text;
	state.options = { ...options };
	state.result = blocks.concat(tail);
	updateStablePrefix(text, state.result, state);
	return state.result;
}
