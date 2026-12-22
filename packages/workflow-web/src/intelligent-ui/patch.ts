/**
 * In-place patching for streaming assistant entries that contain cards.
 * Keeps an existing `.entry-answer` element (and therefore any mounted card
 * node being dragged, edited or holding pointer capture) in the document while
 * replacing only changed Markdown segments or genuinely changed cards.
 */

import {
	confirmedCardStates,
	disposeIntelligentUiWithin,
	intelligentUiStoreForDocument,
	reconcileConfirmedCardStates,
	type IntelligentUiStore,
} from "./runtime";

function directChildBy(element: ParentNode, predicate: (node: Element) => boolean): HTMLElement | undefined {
	for (const child of element.children) {
		if (predicate(child)) return child as HTMLElement;
	}
	return undefined;
}

function answerContainer(element: ParentNode): HTMLElement | undefined {
	return directChildBy(element, child => child.hasAttribute("data-zui-answer"));
}

function isMountElement(element: Element): boolean {
	return element.classList.contains("zui-mount");
}

function sameMount(existing: Element, fresh: Element): boolean {
	if (!isMountElement(existing) || !isMountElement(fresh)) return false;
	if (existing.getAttribute("data-zui-key") !== fresh.getAttribute("data-zui-key")) return false;
	const kind = fresh.getAttribute("data-zui-mount");
	if (existing.getAttribute("data-zui-mount") !== kind) return false;
	// A streaming placeholder is identical while it stays open; keep the same
	// lightweight node instead of recreating (and re-announcing) it every delta.
	if (kind === "partial") return true;
	return existing.getAttribute("data-zui-sig") === fresh.getAttribute("data-zui-sig");
}

function syncAnswerChildren(oldAnswer: HTMLElement, newAnswer: HTMLElement): void {
	const oldChildren = [...oldAnswer.children] as HTMLElement[];
	const newChildren = [...newAnswer.children] as HTMLElement[];
	for (const [index, fresh] of newChildren.entries()) {
		const existing = oldChildren[index];
		if (isMountElement(fresh)) {
			if (existing && sameMount(existing, fresh)) continue;
			if (existing) {
				if (isMountElement(existing)) disposeIntelligentUiWithin(existing);
				existing.replaceWith(fresh);
			} else {
				oldAnswer.append(fresh);
			}
			continue;
		}
		if (existing && !isMountElement(existing)) {
			if (existing.innerHTML !== fresh.innerHTML) existing.innerHTML = fresh.innerHTML;
			const dataIndex = fresh.getAttribute("data-zui-md");
			if (dataIndex !== null) existing.setAttribute("data-zui-md", dataIndex);
			continue;
		}
		if (existing) {
			disposeIntelligentUiWithin(existing);
			existing.replaceWith(fresh);
		} else {
			oldAnswer.append(fresh);
		}
	}
	for (let index = newChildren.length; index < oldChildren.length; index++) {
		const extra = oldChildren[index]!;
		if (isMountElement(extra)) disposeIntelligentUiWithin(extra);
		extra.remove();
	}
}

/**
 * Patch `current` toward `next` when both contain `.entry-answer`.
 * Returns the preserved answer container (caller re-hydrates new mounts), or
 * undefined when the caller must fall back to a full replacement.
 */
export function patchAnswerEntry(
	current: HTMLElement,
	next: HTMLElement,
	store: IntelligentUiStore | undefined = intelligentUiStoreForDocument(current.ownerDocument),
): HTMLElement | undefined {
	if (store) reconcileConfirmedCardStates(store, confirmedCardStates(current), confirmedCardStates(next));
	const oldAnswer = answerContainer(current);
	const newAnswer = answerContainer(next);
	if (!oldAnswer || !newAnswer) return undefined;
	syncAnswerChildren(oldAnswer, newAnswer);
	const scope = newAnswer.getAttribute("data-zui-scope");
	if (scope !== null) oldAnswer.setAttribute("data-zui-scope", scope);
	else oldAnswer.removeAttribute("data-zui-scope");

	const before: Node[] = [];
	const after: Node[] = [];
	let seenAnswer = false;
	for (const child of [...next.children]) {
		if (child === newAnswer || child.hasAttribute("data-zui-answer")) {
			seenAnswer = true;
			continue;
		}
		(seenAnswer ? after : before).push(child);
	}
	for (const child of [...current.children]) {
		if (child !== oldAnswer) child.remove();
	}
	for (const node of before) current.insertBefore(node, oldAnswer);
	for (const node of after) current.append(node);
	current.className = next.className;
	if (next.hasAttribute("data-entry-truncated")) current.setAttribute("data-entry-truncated", "");
	else current.removeAttribute("data-entry-truncated");
	return oldAnswer;
}
