/**
 * Splits one assistant answer into Markdown segments and host-generated
 * placeholders. Only top-level `z9t-ui` fences become placeholders; every
 * other document takes the unchanged Markdown path.
 */

import {
	createIncrementalSplitState,
	splitAnswerIncremental,
	type IncrementalSplitState,
	type UiCard,
} from "@z9t/workflow-ui-protocol";
import { escapeHtml, renderMarkdown, renderStreamingMarkdown } from "../markdown";

export type MountKind = "card" | "pending" | "partial" | "invalid";

export interface MountBlock {
	key: string;
	kind: MountKind;
	card?: UiCard;
	raw: string;
	sig: string;
}

export interface AnswerScope {
	projectId: string;
	presetId: string;
	sessionId: string;
	surface: "main" | "preview";
	entryId: string;
}

export interface AnswerRenderOptions extends AnswerScope {
	streaming: boolean;
	truncated: boolean;
	shownOffset: number;
	/** Optional local diagnostic hook for tests; called when a card body is parsed. */
	onCardParse?: () => void;
}

export interface AnswerRenderResult {
	html: string;
	cardAnswer: boolean;
	mountBlocks: MountBlock[];
}

/**
 * Stable, printable structural key: project / preset / session / surface /
 * entry / block start. Components are URI-encoded so the key is safe inside an
 * HTML attribute (no NUL or quotes) and collision-free.
 */
export function intelligentUiKeyPrefix(scope: AnswerScope): string {
	return (
		[scope.projectId, scope.presetId, scope.sessionId, scope.surface, scope.entryId]
			.map(component => encodeURIComponent(component))
			.join("/") + "/"
	);
}

export function intelligentUiMountKey(prefix: string, start: number): string {
	return `${prefix}${start}`;
}

/**
 * Reference-style link definitions are document-global in Markdown, so when a
 * reply is split at card boundaries each segment must still see the shared
 * definitions. Definitions inside fences or indented code are ignored.
 */
function collectReferenceDefinitions(segments: readonly string[]): string[] {
	const definitions: string[] = [];
	for (const segment of segments) {
		let fence: { character: string; length: number } | undefined;
		for (const line of segment.split("\n")) {
			const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
			if (marker) {
				const chars = marker[1]!;
				if (!fence) fence = { character: chars[0]!, length: chars.length };
				else if (chars[0] === fence.character && chars.length >= fence.length && /^\s*$/u.test(marker[2]!)) fence = undefined;
				continue;
			}
			if (fence) continue;
			if (/^(?: {4}|\t)/u.test(line)) continue;
			if (/^ {0,3}\[[^\]]+\]:\s*\S/u.test(line)) definitions.push(line.trim());
		}
	}
	return definitions;
}

function fnv(value: string, seed: number, prime: number): number {
	let hash = seed;
	for (let index = 0; index < value.length; index++) {
		hash = Math.imul(hash ^ value.charCodeAt(index), prime) >>> 0;
	}
	return hash >>> 0;
}

/** Content signature used to destroy an instance when the complete block changes. */
export function intelligentUiSignature(kind: MountKind, raw: string): string {
	const first = fnv(raw, 0x811c9dc5, 0x01000193).toString(36);
	const second = fnv(raw, 0x9e3779b1, 0x85ebca6b).toString(36);
	return `${fnv(kind, 0x811c9dc5, 0x01000193).toString(36)}-${first}${second}-${raw.length.toString(36)}`;
}

/** Bounded incremental parse state keyed by project / preset / session / surface / entry. */
const MAX_ANSWER_CACHES = 128;
const answerCaches = new Map<string, IncrementalSplitState>();

function answerCacheFor(scopeKey: string): IncrementalSplitState {
	const existing = answerCaches.get(scopeKey);
	if (existing) {
		answerCaches.delete(scopeKey);
		answerCaches.set(scopeKey, existing);
		return existing;
	}
	const state = createIncrementalSplitState();
	answerCaches.set(scopeKey, state);
	if (answerCaches.size > MAX_ANSWER_CACHES) {
		const oldest = answerCaches.keys().next().value;
		if (oldest !== undefined) answerCaches.delete(oldest);
	}
	return state;
}

/** Drop incremental parse state when the message/scope is withdrawn or switched. */
export function forgetIntelligentUiAnswer(scope: AnswerScope): void {
	answerCaches.delete(intelligentUiKeyPrefix(scope));
}

/** Drop every cached incremental parse state (project/session switch or tests). */
export function clearIntelligentUiAnswerCache(): void {
	answerCaches.clear();
}

/** Keep only caches whose answer container is still present in the rendered page. */
export function pruneIntelligentUiAnswerCache(activeScopes: ReadonlySet<string>): void {
	for (const key of [...answerCaches.keys()]) {
		if (!activeScopes.has(key)) answerCaches.delete(key);
	}
}

/**
 * Render an assistant entry body. Returns the unchanged Markdown path when the
 * answer has no top-level card fence.
 */
export function renderAssistantAnswer(text: string, options: AnswerRenderOptions): AnswerRenderResult {
	const scopeKey = intelligentUiKeyPrefix(options);
	const hasMarker = text.includes("```z9t-ui");
	if (!hasMarker || options.shownOffset > 0) {
		// Plain replies keep the original Markdown path and never allocate parse state.
		answerCaches.delete(scopeKey);
		const html = options.streaming ? renderStreamingMarkdown(text) : renderMarkdown(text);
		return { html, cardAnswer: false, mountBlocks: [] };
	}
	const blocks = splitAnswerIncremental(
		text,
		{
			streaming: options.streaming,
			truncated: options.truncated,
			shownOffset: options.shownOffset,
		},
		answerCacheFor(scopeKey),
		options.onCardParse,
	);
	const hasCards = blocks.some(block => block.kind !== "markdown");
	if (!hasCards) {
		const html = options.streaming ? renderStreamingMarkdown(text) : renderMarkdown(text);
		return { html, cardAnswer: false, mountBlocks: [] };
	}
	const prefix = intelligentUiKeyPrefix(options);
	const segments: string[] = [];
	const mountBlocks: MountBlock[] = [];
	const referenceDefinitions = collectReferenceDefinitions(
		blocks.filter(block => block.kind === "markdown").map(block => text.slice(block.start, block.end)),
	);
	for (const [index, block] of blocks.entries()) {
		if (block.kind === "markdown") {
			const segment = text.slice(block.start, block.end);
			const missingDefinitions = referenceDefinitions.filter(definition => !segment.includes(definition));
			const source = missingDefinitions.length ? `${segment}\n\n${missingDefinitions.join("\n")}` : segment;
			const html = options.streaming ? renderStreamingMarkdown(source) : renderMarkdown(source);
			segments.push(`<div class="entry-text markdown zui-md" data-zui-md="${index}">${html}</div>`);
			continue;
		}
		const key = intelligentUiMountKey(prefix, block.start);
		const raw = text.slice(block.start, block.end);
		const sig = intelligentUiSignature(block.kind, raw);
		mountBlocks.push({
			key,
			kind: block.kind,
			...(block.kind === "card" ? { card: block.card } : {}),
			raw,
			sig,
		});
		segments.push(
			`<div class="zui-mount" data-zui-mount="${block.kind}" data-zui-key="${escapeHtml(key)}" data-zui-sig="${sig}" data-zui-start="${block.start}" data-zui-end="${block.end}"></div>`,
		);
	}
	return {
		html: `<div class="entry-answer" data-zui-answer data-zui-scope="${escapeHtml(prefix)}">${segments.join("")}</div>`,
		cardAnswer: true,
		mountBlocks,
	};
}
