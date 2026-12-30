import { MAX_CHAT_MESSAGE_CHARS, type SessionKey, type SessionSummary } from "@z9t/workflow-ui-protocol";
import { insertFileReference } from "./attachments";
import { escapeHtml as esc } from "./markdown";

export interface DraftReference {
	label: string;
	literal: string;
	file?: { path: string; modifiedAt: number; size: number; offset?: number; start?: number; excerpt?: string };
	session?: SessionKey;
}
interface AnchoredReference extends DraftReference {
	start: number;
}

export function pathReference(path: string): DraftReference {
	return {
		label: (path.endsWith("/") ? "目录 · " : "文件 · ") + path,
		literal: insertFileReference("", path).trimEnd(),
	};
}

export function quoteReference(label: string, excerpt: string): DraftReference {
	// A plain JSON string keeps newlines, quotes and @file syntax inert in model input.
	return {
		label: "摘录 · " + label,
		literal: "【摘录 " + insertFileReference("", label).trimEnd() + "】" + insertFileReference("", excerpt).trimEnd(),
	};
}

export function sessionReference(item: SessionSummary): DraftReference {
	return {
		label: "会话 · " + item.title,
		literal:
			"【会话 " +
			insertFileReference("", item.title) +
			insertFileReference("", item.key.presetId + "/" + item.key.sessionId).trimEnd() +
			"】",
		session: item.key,
	};
}

export function selectionIn(host: Element | undefined | null): string | undefined {
	const selection = window.getSelection?.();
	if (!host || !selection || selection.isCollapsed) return;
	if (!host.contains(selection.anchorNode) || !host.contains(selection.focusNode)) return;
	const text = selection.toString();
	return text.trim() ? text : undefined;
}

function validReference(value: unknown): value is AnchoredReference {
	if (!value || typeof value !== "object") return false;
	const { label, literal, start, file, session } = value as AnchoredReference;
	return (
		typeof label === "string" &&
		typeof literal === "string" &&
		literal.length > 0 &&
		Number.isSafeInteger(start) &&
		start >= 0 &&
		(file === undefined ||
			(typeof file?.path === "string" &&
				Number.isFinite(file.size) &&
				Number.isFinite(file.modifiedAt) &&
				(file.offset === undefined || (Number.isSafeInteger(file.offset) && file.offset >= 0)) &&
				(file.start === undefined ||
					(Number.isSafeInteger(file.start) && file.start >= 0 && file.start <= file.size)) &&
				(file.excerpt === undefined ||
					(typeof file.excerpt === "string" && file.excerpt.length <= MAX_CHAT_MESSAGE_CHARS)))) &&
		(session === undefined || (typeof session?.sessionId === "string" && typeof session.presetId === "string"))
	);
}

// Metadata anchors removal and revalidation to the exact inserted span.
// The textarea remains the sole send payload. User edits detach the span.
export class ComposerReferences {
	readonly #drafts = new Map<string, AnchoredReference[]>();
	// Fresh source text is only for the current comparison. Never cache it in session storage.
	readonly #changed = new WeakMap<NonNullable<DraftReference["file"]>, { replacement?: DraftReference }>();

	forDraft(key: string | undefined, text: string): AnchoredReference[] {
		if (!key) return [];
		if (!this.#drafts.has(key)) {
			// A tab reload should preserve stale-file checks as well as the text.
			// Never reconstruct the message from stored metadata.
			let items: AnchoredReference[] = [];
			try {
				const raw = sessionStorage.getItem("z9t.draft-references." + key);
				const parsed: unknown = raw && JSON.parse(raw);
				if (Array.isArray(parsed)) items = parsed.filter(validReference);
			} catch {
				// Storage can be unavailable or the previous write interrupted.
			}
			this.#drafts.set(key, items);
		}
		return this.#drafts.get(key)!.filter(item => text.startsWith(item.literal, item.start));
	}

	clear(key: string | undefined): void {
		if (key) this.#save(key, []);
	}

	#save(key: string, items: AnchoredReference[]): void {
		if (items.length) this.#drafts.set(key, items);
		else this.#drafts.delete(key);
		try {
			const name = "z9t.draft-references." + key;
			if (items.length) sessionStorage.setItem(name, JSON.stringify(items));
			else sessionStorage.removeItem(name);
		} catch {
			// Keep references in memory if the tab storage quota is exhausted.
		}
	}

	edit(key: string | undefined, before: string, after: string): void {
		if (!key || !this.#drafts.has(key) || before === after) return;
		let start = 0;
		while (start < before.length && before[start] === after[start]) start++;
		let end = before.length;
		const delta = after.length - before.length;
		while (end > start && end + delta > start && before[end - 1] === after[end + delta - 1]) end--;
		const kept = this.forDraft(key, before).flatMap(item => {
			if (item.start + item.literal.length <= start) return [item];
			if (item.start >= end) return [{ ...item, start: item.start + delta }];
			return [];
		});
		this.#save(key, kept);
	}

	insert(
		key: string,
		text: string,
		reference: DraftReference,
		range?: { start: number; end: number },
	): { text: string; caret: number } {
		const prefix = text.slice(0, range?.start ?? text.length).replace(/[ \t]+$/u, "");
		const suffix = range ? text.slice(range.end) : "";
		const before = prefix && !/\s$/u.test(prefix) ? prefix + " " : prefix;
		const part = before + reference.literal + " ";
		const next = part + suffix;
		this.edit(key, text, next);
		this.#save(
			key,
			[...this.forDraft(key, next), { ...reference, start: before.length }].sort((a, b) => a.start - b.start),
		);
		return { text: next, caret: part.length };
	}

	flagChange(file: NonNullable<DraftReference["file"]>, replacement?: DraftReference): void {
		this.#changed.set(file, { replacement });
	}

	resolve(key: string, text: string, index: number, keep: boolean): string {
		const items = this.forDraft(key, text);
		const item = items[index];
		if (!item?.file) return text;
		const change = this.#changed.get(item.file);
		if (!change) return text;
		const replacement = keep
			? { label: "历史摘录 · " + item.file.path, literal: "【历史摘录】" + item.literal }
			: change.replacement;
		if (!replacement) return text;
		const delta = replacement.literal.length - item.literal.length;
		if (text.length + delta > MAX_CHAT_MESSAGE_CHARS) return text;
		const next = text.slice(0, item.start) + replacement.literal + text.slice(item.start + item.literal.length);
		items[index] = { ...replacement, start: item.start };
		for (const shifted of items.slice(index + 1)) shifted.start += delta;
		this.#save(key, items);
		return next;
	}

	remove(key: string, text: string, index: number): string {
		const items = this.forDraft(key, text);
		const item = items[index];
		if (!item) return text;
		const next = text.slice(0, item.start) + text.slice(item.start + item.literal.length).replace(/^ /u, "");
		// Unlike a free-form edit, this range is known even for two identical
		// adjacent literals. Never use the longest shared prefix to guess it.
		const removed = text.length - next.length;
		items.splice(index, 1);
		for (const shifted of items.slice(index)) shifted.start -= removed;
		this.#save(key, items);
		return next;
	}

	render(key: string | undefined, text: string, disabled: boolean): string {
		const items = this.forDraft(key, text);
		if (!items.length) return "";
		return `<section class="composer-references" aria-label="核对引用">
			${items
				.map((item, index) => {
					const change = item.file && this.#changed.get(item.file);
					const lock = disabled ? "disabled" : "";
					return `<details ${change ? "open" : ""}><summary>${esc(item.label)}</summary>
						<pre>${esc(item.literal)}</pre>
						${
							change
								? `<p role="alert">原文已变化或无法核对，请选择如何处理这条摘录。</p>
							${
								change.replacement
									? `<strong>当前位置的内容</strong><pre>${esc(change.replacement.literal)}</pre>
								<button type="button" data-update-reference="${index}" ${lock}>替换为上方内容</button>`
									: ""
							}
							<button type="button" data-keep-reference="${index}" ${lock}>保留为历史摘录</button>`
								: ""
						}
						<button type="button" data-remove-reference="${index}" ${lock}>移除此引用</button>
					</details>`;
				})
				.join("")}
			<small>只发送输入框中的路径、会话标识或摘录。引用不改变读取权限。</small>
		</section>`;
	}
}

export function mentionRange(text: string, cursor: number): { start: number; end: number; query: string } | undefined {
	const prefix = text.slice(0, cursor);
	const match = /(?:^|\s)@([^\s@]*)$/u.exec(prefix);
	if (!match || (cursor < text.length && !/\s/u.test(text[cursor]!))) return;
	return { start: prefix.lastIndexOf("@"), end: cursor, query: match[1] ?? "" };
}

export function referenceMenu(items: SessionSummary[], query: string, index: number): string {
	const results = items
		.filter(item => (item.title + " " + item.key.sessionId).toLowerCase().includes(query.toLowerCase()))
		.slice(0, 7);
	return `<div class="skill-menu reference-menu">
		<ul id="reference-list" role="listbox" aria-label="引用文件、目录或会话">
			<li role="option" aria-selected="${index === 0}"><button type="button" data-reference-files><strong>文件或目录</strong><span>只插入相对路径，也可打开文件后选中一段引用</span></button></li>
			${results.map((item, i) => `<li role="option" aria-selected="${index === i + 1}"><button type="button" data-reference-session="${esc(item.key.sessionId)}" data-reference-preset="${esc(item.key.presetId)}"><strong>${esc(item.title || "未命名会话")}</strong><span>${esc(item.key.presetId)} · #${esc(item.key.sessionId.slice(-8))} · 只插入标题和编号</span></button></li>`).join("")}
		</ul>
	</div>`;
}
