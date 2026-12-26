/**
 * Card mounting, local interaction state, cleanup and focus restoration.
 *
 * Mounted cards never trigger a workspace render or send a message. State is
 * stored per structural key (project / preset / session / surface / message /
 * block start) in a bounded in-memory store so a forced DOM rebuild can restore
 * values, drafts, tabs, folds and sorts.
 */

import {
	checkUiNumber,
	compileUiExpression,
	evaluateCompiledUiExpression,
	formatUiInputNumber,
	formatUiNumber,
	parseUiDecimal,
	uiCardText,
	type UiCard,
	type UiCompiledExpression,
	type UiMetricNode,
	type UiNode,
	type UiNumberInputNode,
	type UiSelectNode,
	type UiSliderNode,
	type UiTableNode,
} from "@z9t/workflow-ui-protocol";
import type { MountBlock } from "./answer";
import { createBarChart, createLineChart, createPieChart } from "./charts";
import {
	buildCardShell,
	buildInvalidView,
	buildMetricView,
	buildPartialView,
	buildPendingView,
	el,
	setHidden,
	type InvalidViewRefs,
	type MetricViewRefs,
} from "./render";

export type SortDirection = "asc" | "desc" | "original";

export interface TableSortState {
	column: number;
	direction: SortDirection;
}

export interface CardInteractionState {
	values: Record<string, number>;
	drafts: Record<string, string>;
	invalidDrafts: Record<string, string>;
	/** Active tab index per tab group, keyed by structural node path. */
	activeTabs: Record<string, number>;
	collapses: Record<string, boolean>;
	sorts: Record<string, TableSortState>;
	mode: "rich" | "text";
	rawOpen: boolean;
}

interface StoredState {
	sig: string;
	state: CardInteractionState;
	modified: boolean;
	/** Keep an interrupted edit through the rebuild that detached its control. */
	interacting?: boolean;
	seq: number;
}

const MAX_STORED_CARDS = 128;

/**
 * Per-page card state with two lifecycles:
 * - Active mounted instances are owned by their live DOM node (bounded by the
 *   view itself, not by the pending cache) so restoring a large view does not
 *   evict states that are about to be restored.
 * - Pending states are unmounted, user-modified states in a bounded cache.
 *   Defaults are never cached on unmount and access never promotes an entry;
 *   eviction prefers unmodified entries, then the least-recently-modified.
 */
export class IntelligentUiStore {
	readonly #pending = new Map<string, StoredState>();
	readonly #active = new Map<string, StoredState>();
	readonly #maxEntries: number;
	#sequence = 0;

	constructor(maxEntries = MAX_STORED_CARDS) {
		this.#maxEntries = Math.max(1, maxEntries);
	}

	get size(): number {
		return this.#pending.size + this.#active.size;
	}

	has(key: string): boolean {
		return this.#active.has(key) || this.#pending.has(key);
	}

	/** Pending cache lookup/create; repeated access never promotes a default entry. */
	stateFor(key: string, sig: string, create: () => CardInteractionState): CardInteractionState {
		const existing = this.#pending.get(key);
		if (existing && existing.sig === sig) return existing.state;
		const state = create();
		this.#putPending(key, { sig, state, modified: false, seq: ++this.#sequence });
		return state;
	}

	/** Claim state for a mounted instance, moving a matching pending entry out of the cache. */
	claim(key: string, sig: string, create: () => CardInteractionState): CardInteractionState {
		const active = this.#active.get(key);
		if (active) {
			if (active.sig === sig) return active.state;
			this.#active.delete(key);
		}
		const pending = this.#pending.get(key);
		if (pending) this.#pending.delete(key);
		if (pending && pending.sig === sig) {
			pending.interacting = false;
			this.#active.set(key, pending);
			return pending.state;
		}
		const state = create();
		this.#active.set(key, { sig, state, modified: false, seq: ++this.#sequence });
		return state;
	}

	/** A deferred render may still show a field whose message has already been withdrawn. */
	owns(key: string, state: CardInteractionState): boolean {
		return this.#active.get(key)?.state === state;
	}

	/** Ignore edits from a withdrawn or replaced instance, even if the key is reused. */
	update(key: string, sig: string, state: CardInteractionState): void {
		const entry = this.#active.get(key) ?? this.#pending.get(key);
		if (entry?.state !== state || entry.sig !== sig) return;
		entry.modified = true;
		entry.seq = ++this.#sequence;
	}

	/** Release a destroyed mounted instance; only user-modified state enters the pending cache. */
	release(key: string, state: CardInteractionState, interacting = false): void {
		const active = this.#active.get(key);
		if (!active || active.state !== state) return;
		this.#active.delete(key);
		if (!active.modified) return;
		active.interacting = interacting;
		this.#putPending(key, active);
	}

	delete(key: string): void {
		this.#active.delete(key);
		this.#pending.delete(key);
	}

	clear(): void {
		this.#active.clear();
		this.#pending.clear();
	}

	/** Keep only keys still present in the current view (session switch, removal). */
	prune(keepKeys: ReadonlySet<string>): void {
		for (const key of [...this.#pending.keys()]) {
			if (!keepKeys.has(key)) this.#pending.delete(key);
		}
		for (const key of [...this.#active.keys()]) {
			if (!keepKeys.has(key)) this.#active.delete(key);
		}
	}

	/** Drop states in one message scope that no longer match a confirmed card block. */
	pruneScope(prefix: string, confirmed: ReadonlyMap<string, string>): void {
		for (const [key, entry] of [...this.#pending]) {
			if (key.startsWith(prefix) && confirmed.get(key) !== entry.sig) this.#pending.delete(key);
		}
		for (const [key, entry] of [...this.#active]) {
			if (key.startsWith(prefix) && confirmed.get(key) !== entry.sig) this.#active.delete(key);
		}
	}

	#putPending(key: string, entry: StoredState): void {
		this.#pending.delete(key);
		this.#pending.set(key, entry);
		while (this.#pending.size > this.#maxEntries) {
			let victimKey: string | undefined;
			let victimRank = Number.POSITIVE_INFINITY;
			let victimSeq = Number.POSITIVE_INFINITY;
			for (const [candidate, candidateEntry] of this.#pending) {
				const rank = candidateEntry.interacting ? 2 : candidateEntry.modified ? 1 : 0;
				if (rank < victimRank || (rank === victimRank && candidateEntry.seq < victimSeq)) {
					victimKey = candidate;
					victimRank = rank;
					victimSeq = candidateEntry.seq;
				}
			}
			if (victimKey === undefined) return;
			this.#pending.delete(victimKey);
		}
	}
}

export function createInitialState(card: UiCard, plainMode: boolean): CardInteractionState {
	const values: Record<string, number> = {};
	if (card.state) {
		for (const key of Object.keys(card.state)) values[key] = card.state[key]!;
	}
	return {
		values,
		drafts: {},
		invalidDrafts: {},
		activeTabs: {},
		collapses: {},
		sorts: {},
		mode: plainMode ? "text" : "rich",
		rawOpen: false,
	};
}

interface Handle {
	mount: HTMLElement;
	cardRoot: HTMLElement;
	key: string;
	sig: string;
	state: CardInteractionState;
	doc: Document;
	isActive: () => boolean;
	destroy: () => void;
}

const handlesByMount = new WeakMap<HTMLElement, Handle>();
const activeHandles = new Set<Handle>();
const menuOwners = new WeakMap<Element, MountedCardContext>();

/** Confirmed card blocks currently rendered under `root`, keyed by mount key with their content signature. */
export function confirmedCardStates(root: ParentNode): Map<string, string> {
	const states = new Map<string, string>();
	for (const mount of root.querySelectorAll<HTMLElement>('[data-zui-mount="card"]')) {
		const key = mount.getAttribute("data-zui-key");
		const sig = mount.getAttribute("data-zui-sig");
		if (key && sig) states.set(key, sig);
	}
	return states;
}

/** Remove trial state for cards withdrawn, invalidated or rewritten between two snapshots. */
export function reconcileConfirmedCardStates(
	store: IntelligentUiStore,
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): void {
	for (const [key, sig] of before) {
		if (after.get(key) !== sig) store.delete(key);
	}
}

interface DocumentInteractionState {
	handles: Set<Handle>;
	activeCards: number;
	onInteractionChange: (() => void) | undefined;
	pointers: Map<number, MountedCardContext>;
	disposers: (() => void)[];
}

const documentInteractions = new WeakMap<Document, DocumentInteractionState>();

function updateDocumentActivity(doc: Document, active: boolean): void {
	const state = documentInteractions.get(doc);
	if (!state) return;
	const wasActive = state.activeCards > 0;
	state.activeCards += active ? 1 : -1;
	const isActive = state.activeCards > 0;
	if (wasActive !== isActive) state.onInteractionChange?.();
}

/** Number of live mounted card instances (tests and diagnostics). */
export function intelligentUiActiveInstanceCount(): number {
	return activeHandles.size;
}

/** True while a pointer drag, text edit, IME composition or open menu belongs to any card. */
export function isIntelligentUiInteracting(): boolean {
	for (const handle of activeHandles) {
		if (handle.isActive()) return true;
	}
	return false;
}

function pointerIdOf(event: Event): number {
	const value = (event as Event & { pointerId?: unknown }).pointerId;
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isEventInsideMenu(event: Event, menu: Element): boolean {
	const path = typeof event.composedPath === "function" ? event.composedPath() : [];
	if (path.includes(menu)) return true;
	const target = event.target;
	if (!target || typeof target !== "object" || !("closest" in target)) return false;
	const element = target as Element;
	return element === menu || (typeof element.closest === "function" && element.closest("details.zui-menu") === menu);
}

function releasePointerFor(ctx: MountedCardContext, pointerId: number): void {
	ctx.pointers.delete(pointerId);
	setActiveReason(ctx, `pointer:${pointerId}`, false);
}

function trackPointer(ctx: MountedCardContext, event: Event): void {
	const pointerId = pointerIdOf(event);
	if (ctx.pointers.has(pointerId)) return;
	const state = documentInteractions.get(ctx.doc);
	if (state) {
		const previous = state.pointers.get(pointerId);
		if (previous && previous !== ctx) releasePointerFor(previous, pointerId);
		state.pointers.set(pointerId, ctx);
	}
	ctx.pointers.add(pointerId);
	setActiveReason(ctx, `pointer:${pointerId}`, true);
}

function releaseTrackedPointer(doc: Document, event: Event): void {
	const state = documentInteractions.get(doc);
	if (!state) return;
	const pointerId = pointerIdOf(event);
	const ctx = state.pointers.get(pointerId);
	if (!ctx) return;
	state.pointers.delete(pointerId);
	releasePointerFor(ctx, pointerId);
}

function releaseAllPointers(doc: Document): void {
	const state = documentInteractions.get(doc);
	if (!state) return;
	for (const [pointerId, ctx] of [...state.pointers]) {
		state.pointers.delete(pointerId);
		releasePointerFor(ctx, pointerId);
	}
}

function closeMenu(ctx: MountedCardContext, menu: HTMLElement): void {
	if (menu.hasAttribute("open")) menu.removeAttribute("open");
	setActiveReason(ctx, "menu", false);
}

function closeOpenMenus(doc: Document, outsideEvent?: Event): void {
	for (const menu of [...doc.querySelectorAll<HTMLElement>("details.zui-menu[open]")]) {
		if (outsideEvent && isEventInsideMenu(outsideEvent, menu)) continue;
		const ctx = menuOwners.get(menu);
		if (ctx) closeMenu(ctx, menu);
		else menu.removeAttribute("open");
	}
}

function retainDocumentInteractions(handle: Handle): void {
	const doc = handle.doc;
	let state = documentInteractions.get(doc);
	if (!state) {
		const handles = new Set<Handle>();
		state = { handles, activeCards: 0, onInteractionChange: undefined, pointers: new Map(), disposers: [] };
		documentInteractions.set(doc, state);
		const add = (target: EventTarget, type: string, handler: EventListener, capture = false): void => {
			target.addEventListener(type, handler, capture);
			state!.disposers.push(() => target.removeEventListener(type, handler, capture));
		};
		add(doc, "pointerup", event => releaseTrackedPointer(doc, event), true);
		add(doc, "pointercancel", event => releaseTrackedPointer(doc, event), true);
		add(doc, "lostpointercapture", event => releaseTrackedPointer(doc, event), true);
		add(doc, "click", event => closeOpenMenus(doc, event), true);
		add(
			doc,
			"keydown",
			event => {
				if ((event as KeyboardEvent).key === "Escape") closeOpenMenus(doc);
			},
			true,
		);
		const view = doc.defaultView;
		if (view) add(view, "blur", () => releaseAllPointers(doc));
		const Observer = view?.MutationObserver;
		if (typeof Observer === "function") {
			const observer = new Observer(records => {
				if (!records.some(record => record.removedNodes.length > 0)) return;
				for (const card of handles) {
					if (!card.cardRoot.isConnected) card.destroy();
				}
			});
			observer.observe(doc.documentElement ?? doc, { childList: true, subtree: true });
			state.disposers.push(() => observer.disconnect());
		}
	}
	state.handles.add(handle);
}

function releaseDocumentInteractions(handle: Handle): void {
	const doc = handle.doc;
	const state = documentInteractions.get(doc);
	if (!state) return;
	state.handles.delete(handle);
	if (state.handles.size > 0) return;
	for (const dispose of state.disposers.splice(0)) dispose();
	state.pointers.clear();
	documentInteractions.delete(doc);
}

/** Tear down every mounted card inside a subtree before its host replaces the DOM. */
export function disposeIntelligentUiWithin(root: Node): void {
	for (const handle of [...activeHandles]) {
		if (root.contains(handle.mount)) handle.destroy();
	}
}

/** Tear down all mounted cards (tests / full page disposal). */
export function disposeAllIntelligentUi(): void {
	for (const handle of [...activeHandles]) handle.destroy();
}

export interface HydrateIntelligentUiOptions {
	doc: Document;
	store: IntelligentUiStore;
	/** Resolves the parsed block info for a mount key from the host registry. */
	resolve: (key: string) => MountBlock | undefined;
	/** `answerUi === "plain"` renders historical cards as readable text only. */
	plainMode?: boolean;
	copyText?: (text: string) => Promise<boolean>;
	onInteractionChange?: () => void;
	/** Prune store entries and stale handles outside the hydrated root (full renders only). */
	pruneStore?: boolean;
}

function chartHint(raw: string): boolean {
	return /"type"\s*:\s*"(?:barChart|lineChart|pieChart)"/u.test(raw);
}

function defaultCopyText(text: string): Promise<boolean> {
	if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
		return navigator.clipboard.writeText(text).then(
			() => true,
			() => false,
		);
	}
	return Promise.resolve(false);
}

let nextInstanceId = 0;

interface MountedCardContext {
	doc: Document;
	card: UiCard;
	cardKey: string;
	sig: string;
	store: IntelligentUiStore;
	state: CardInteractionState;
	controls: ControlBinding[];
	metrics: MetricBinding[];
	tables: TableBinding[];
	collapses: CollapseBinding[];
	tabGroups: TabGroupBinding[];
	activeReasons: Set<string>;
	pointers: Set<number>;
	disposers: (() => void)[];
}

function listen(
	ctx: MountedCardContext,
	target: EventTarget,
	type: string,
	handler: EventListener,
	capture = false,
): void {
	target.addEventListener(type, handler, capture);
	ctx.disposers.push(() => target.removeEventListener(type, handler, capture));
}

interface ControlBinding {
	path: string;
	node: UiNode & { bind: string };
	element: HTMLElement;
	valueDisplay?: HTMLElement;
	errorDisplay?: HTMLElement;
	setProgrammaticValue: (value: number) => void;
	clearError: () => void;
}

interface MetricBinding {
	path: string;
	node: UiMetricNode;
	compiled?: UiCompiledExpression;
	refs: MetricViewRefs;
}

interface TableBinding {
	path: string;
	node: UiTableNode;
	tbody: HTMLElement;
	headers: { th: HTMLElement; button: HTMLElement; icon: HTMLElement; column: string }[];
}

interface CollapseBinding {
	path: string;
	details: HTMLElement;
}

interface TabGroupBinding {
	path: string;
	tabs: HTMLElement;
	panels: HTMLElement[];
}

function isPlainTextMode(card: UiCard, state: CardInteractionState, plainMode: boolean): boolean {
	return plainMode || state.mode === "text";
}

function nodeHasChangeableState(node: UiNode): boolean {
	switch (node.type) {
		case "slider":
		case "numberInput":
		case "select":
		case "tabs":
		case "table":
		case "collapse":
			return true;
		case "stack":
		case "row":
		case "grid":
			return node.children.some(nodeHasChangeableState);
		default:
			return false;
	}
}

function parseNumberDraft(node: UiNumberInputNode, raw: string): { ok: true; value: number } | { ok: false; reason: string } {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, reason: "请输入数字" };
	if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(trimmed)) return { ok: false, reason: "请输入完整的数字" };
	const value = parseUiDecimal(trimmed);
	if (value === undefined) return { ok: false, reason: "数值过大或精度过高，请减少有效数字" };
	const checked = checkUiNumber(value, {
		...(node.min === undefined ? {} : { min: node.min }),
		...(node.max === undefined ? {} : { max: node.max }),
		...(node.step === undefined ? {} : { step: node.step }),
	});
	if (checked.ok) return { ok: true, value: checked.value };
	switch (checked.reason) {
		case "invalid":
			return { ok: false, reason: "请输入有效数字" };
		case "limit":
			return { ok: false, reason: "数值超出允许范围" };
		case "min":
			return { ok: false, reason: `不能小于 ${formatUiNumber(checked.min)}` };
		case "max":
			return { ok: false, reason: `不能大于 ${formatUiNumber(checked.max)}` };
		case "step":
			return {
				ok: false,
				reason: `从 ${formatUiNumber(checked.base)} 开始，每次增加 ${formatUiNumber(checked.step)}`,
			};
	}
}

function readElementValue(element: HTMLElement): string {
	const property = (element as HTMLElement & { value?: unknown }).value;
	if (typeof property === "string") return property;
	if (typeof property === "number") return String(property);
	return element.getAttribute("value") ?? "";
}

function writeSliderValue(element: HTMLElement, value: number): void {
	(element as HTMLElement & { value?: number }).value = value;
	element.setAttribute("value", String(value));
}

function writeTextValue(element: HTMLElement, value: string): void {
	(element as HTMLElement & { value?: string }).value = value;
	element.setAttribute("value", value);
}

function setFieldError(element: HTMLElement, error: boolean): void {
	(element as HTMLElement & { error?: boolean }).error = error;
	if (error) element.setAttribute("error", "");
	else element.removeAttribute("error");
}

function setSelectValue(select: HTMLElement, value: string): void {
	(select as HTMLElement & { value?: string }).value = value;
	for (const option of [...select.querySelectorAll<HTMLElement>("md-select-option")]) {
		const selected = option.getAttribute("value") === value;
		(option as HTMLElement & { selected?: boolean }).selected = selected;
		if (selected) option.setAttribute("selected", "");
		else option.removeAttribute("selected");
	}
}

function buildNode(ctx: MountedCardContext, node: UiNode, path: string, instanceId: number, isRoot = false): HTMLElement {
	let content: HTMLElement;
	switch (node.type) {
		case "stack":
		case "row":
		case "grid": {
			const cls = node.type === "stack" ? "zui-stack" : node.type === "row" ? "zui-row" : "zui-grid";
			content = el(ctx.doc, "div", { class: cls });
			if (node.type === "grid") content.setAttribute("data-cols", String(Math.min(3, node.children.length)));
			for (const [index, child] of node.children.entries()) {
				content.append(buildNode(ctx, child, `${path}.${index}`, instanceId));
			}
			break;
		}
		case "tabs": {
			const wrapper = el(ctx.doc, "div", { class: "zui-tabs" });
			const tabBar = el(ctx.doc, "md-tabs", { class: "zui-tab-bar" });
			tabBar.setAttribute("auto-activate", "");
			const panels: HTMLElement[] = [];
			const savedTab = ctx.state.activeTabs[path];
			const activeIndex =
				typeof savedTab === "number" && Number.isInteger(savedTab) && savedTab >= 0 && savedTab < node.tabs.length
					? savedTab
					: 0;
			for (const [index, tab] of node.tabs.entries()) {
				const tabId = `zui-${instanceId}-t-${path}-${index}`.replace(/[^\w-]/gu, "_");
				const panelId = `zui-${instanceId}-p-${path}-${index}`.replace(/[^\w-]/gu, "_");
				const tabEl = el(ctx.doc, "md-secondary-tab", { class: "zui-tab", text: tab.label });
				tabEl.setAttribute("id", tabId);
				tabEl.setAttribute("aria-controls", panelId);
				tabEl.setAttribute("data-zui-tab", String(index));
				tabBar.append(tabEl);
				const panel = el(ctx.doc, "div", { class: "zui-tabpanel" });
				panel.setAttribute("id", panelId);
				panel.setAttribute("role", "tabpanel");
				panel.setAttribute("aria-labelledby", tabId);
				setHidden(panel, index !== activeIndex);
				for (const [childIndex, child] of tab.children.entries()) {
					panel.append(buildNode(ctx, child, `${path}.t${index}.${childIndex}`, instanceId));
				}
				panels.push(panel);
				wrapper.append(panel);
			}
			wrapper.prepend(tabBar);
			(tabBar as HTMLElement & { activeTabIndex?: number }).activeTabIndex = activeIndex;
			listen(ctx, tabBar, "change", () => {
				const next = (tabBar as HTMLElement & { activeTabIndex?: number }).activeTabIndex ?? 0;
				if (!Number.isInteger(next) || next < 0 || next >= panels.length) {
					const stored = ctx.state.activeTabs[path];
					const fallback =
						typeof stored === "number" && Number.isInteger(stored) && stored >= 0 && stored < panels.length
							? stored
							: 0;
					(tabBar as HTMLElement & { activeTabIndex?: number }).activeTabIndex = fallback;
					return;
				}
				ctx.state.activeTabs[path] = next;
				markStateModified(ctx);
				for (const [index, panel] of panels.entries()) setHidden(panel, index !== next);
			});
			ctx.tabGroups.push({
				path,
				tabs: tabBar,
				panels,
			});
			content = wrapper;
			break;
		}
		case "collapse": {
			const details = el(ctx.doc, "details", { class: "zui-collapse" });
			const summary = el(ctx.doc, "summary", { class: "zui-collapse-summary", text: node.title });
			const inner = el(ctx.doc, "div", { class: "zui-collapse-content" });
			for (const [index, child] of node.children.entries()) {
				inner.append(buildNode(ctx, child, `${path}.${index}`, instanceId));
			}
			if (ctx.state.collapses[path]) details.setAttribute("open", "");
			listen(ctx, details, "toggle", () => {
				ctx.state.collapses[path] = details.hasAttribute("open");
				markStateModified(ctx);
			});
			details.append(summary, inner);
			ctx.collapses.push({ path, details });
			content = details;
			break;
		}
		case "text":
			content = el(ctx.doc, "p", { class: "zui-text", text: node.text });
			break;
		case "metric":
			content = buildMetricNode(ctx, node, path);
			break;
		case "barChart":
			content = createBarChart(ctx.doc, node);
			break;
		case "lineChart":
			content = createLineChart(ctx.doc, node);
			break;
		case "pieChart":
			content = createPieChart(ctx.doc, node);
			break;
		case "table":
			content = buildTableNode(ctx, node, path);
			break;
		case "slider":
			content = buildSliderControl(ctx, node, path);
			break;
		case "numberInput":
			content = buildNumberInput(ctx, node, path);
			break;
		case "select":
			content = buildSelectControl(ctx, node, path);
			break;
	}
	if (isRoot || node.type === "collapse") return content;
	if (node.title !== undefined) {
		const wrapper = el(ctx.doc, "section", { class: "zui-node" });
		const heading = el(ctx.doc, "div", { class: "zui-node-title", text: node.title });
		heading.setAttribute("role", "heading");
		heading.setAttribute("aria-level", "4");
		wrapper.append(heading, content);
		return wrapper;
	}
	return content;
}

function buildMetricNode(ctx: MountedCardContext, node: UiMetricNode, path: string): HTMLElement {
	let compiled: UiCompiledExpression | undefined;
	let valueText: string;
	if (typeof node.value === "number") valueText = formatUiNumber(node.value);
	else if (typeof node.value === "string") valueText = node.value;
	else {
		const result = compileUiExpression(node.value.expr, new Set(Object.keys(ctx.state.values)));
		if (result.ok) {
			compiled = result.compiled;
			const value = evaluateCompiledUiExpression(compiled, ctx.state.values);
			valueText = value === undefined ? "暂时无法计算" : formatUiNumber(value);
		} else valueText = "暂时无法计算";
	}
	const refs = buildMetricView(ctx.doc, node, valueText);
	ctx.metrics.push({ path, node, compiled, refs });
	return refs.root;
}

function buildTableNode(ctx: MountedCardContext, node: UiTableNode, path: string): HTMLElement {
	const scroll = el(ctx.doc, "div", { class: "zui-table-scroll" });
	const table = el(ctx.doc, "table", { class: "zui-table zui-sortable" });
	const thead = el(ctx.doc, "thead");
	const headRow = el(ctx.doc, "tr");
	const headers: TableBinding["headers"] = [];
	for (const [column, label] of node.columns.entries()) {
		const th = el(ctx.doc, "th");
		th.setAttribute("scope", "col");
		th.setAttribute("aria-sort", "none");
		const button = el(ctx.doc, "button", { class: "zui-sort-button", attrs: { type: "button" } });
		const labelEl = el(ctx.doc, "span", { class: "zui-sort-label", text: label });
		const icon = el(ctx.doc, "span", { class: "zui-sort-icon", text: "↕" });
		icon.setAttribute("aria-hidden", "true");
		button.append(labelEl, icon);
		listen(ctx, button, "click", () => {
			const current = ctx.state.sorts[path];
			if (!current || current.column !== column || current.direction === "original") {
				ctx.state.sorts[path] = { column, direction: "asc" };
			} else if (current.direction === "asc") {
				ctx.state.sorts[path] = { column, direction: "desc" };
			} else {
				delete ctx.state.sorts[path];
			}
			markStateModified(ctx);
			applyTableSort(ctx, binding);
		});
		th.append(button);
		headRow.append(th);
		headers.push({ th, button, icon, column: label });
	}
	thead.append(headRow);
	const tbody = el(ctx.doc, "tbody");
	table.append(thead, tbody);
	scroll.append(table);
	const binding: TableBinding = { path, node, tbody, headers };
	ctx.tables.push(binding);
	applyTableSort(ctx, binding);
	return scroll;
}

function compareTableCells(left: string | number, right: string | number): number {
	if (typeof left === "number" && typeof right === "number") return left - right;
	return String(left).localeCompare(String(right));
}

function applyTableSort(ctx: MountedCardContext, binding: TableBinding): void {
	const { node, tbody, headers } = binding;
	const sort = ctx.state.sorts[binding.path];
	const rows = node.rows.map((row, index) => ({ row, index }));
	if (sort && sort.direction !== "original" && sort.column >= 0 && sort.column < node.columns.length) {
		const column = sort.column;
		rows.sort((left, right) => {
			const difference = compareTableCells(left.row[column]!, right.row[column]!);
			if (difference === 0) return left.index - right.index;
			return sort.direction === "desc" ? -difference : difference;
		});
	}
	const fragment = ctx.doc.createDocumentFragment();
	for (const item of rows) {
		const tr = el(ctx.doc, "tr");
		for (const cell of item.row) {
			tr.append(el(ctx.doc, "td", { text: typeof cell === "number" ? formatUiNumber(cell) : cell }));
		}
		fragment.append(tr);
	}
	tbody.replaceChildren(fragment);
	for (const [index, header] of headers.entries()) {
		const state =
			sort && sort.column === index && sort.direction !== "original"
				? sort.direction === "asc"
					? "ascending"
					: "descending"
				: "none";
		header.th.setAttribute("aria-sort", state);
		header.icon.textContent = state === "ascending" ? "▲" : state === "descending" ? "▼" : "↕";
	}
}

function updateControlDisplay(binding: ControlBinding, value: number): void {
	if (binding.valueDisplay) binding.valueDisplay.textContent = formatUiNumber(value);
}

function buildSliderControl(ctx: MountedCardContext, node: UiSliderNode, path: string): HTMLElement {
	const current = ctx.state.values[node.bind] ?? node.min;
	const wrapper = el(ctx.doc, "div", { class: "zui-control zui-slider" });
	const head = el(ctx.doc, "div", { class: "zui-control-head" });
	head.append(el(ctx.doc, "span", { class: "zui-control-label", text: node.label }));
	const valueDisplay = el(ctx.doc, "span", { class: "zui-control-value", text: formatUiNumber(current) });
	head.append(valueDisplay);
	const slider = el(ctx.doc, "md-slider", { class: "zui-slider-input" });
	slider.setAttribute("min", String(node.min));
	slider.setAttribute("max", String(node.max));
	slider.setAttribute("step", String(node.step ?? 1));
	writeSliderValue(slider, current);
	slider.setAttribute("aria-label", node.label);
	slider.setAttribute("data-zui-control-path", path);
	const limits = el(ctx.doc, "div", { class: "zui-control-limits" });
	limits.append(
		el(ctx.doc, "span", { text: formatUiNumber(node.min) }),
		el(ctx.doc, "span", { text: formatUiNumber(node.max) }),
	);
	wrapper.append(head, slider, limits);

	const binding: ControlBinding = {
		path,
		node,
		element: slider,
		valueDisplay,
		setProgrammaticValue: value => {
			writeSliderValue(slider, value);
			valueDisplay.textContent = formatUiNumber(value);
		},
		clearError: () => {},
	};
	ctx.controls.push(binding);

	listen(ctx, slider, "input", () => {
		const next = Number(readElementValue(slider));
		if (!Number.isFinite(next)) return;
		ctx.state.values[node.bind] = next;
		markStateModified(ctx);
		valueDisplay.textContent = formatUiNumber(next);
		slider.setAttribute("aria-valuetext", formatUiNumber(next));
		updateMetrics(ctx);
	});
	listen(ctx, slider, "change", () => {
		const next = ctx.state.values[node.bind];
		if (next !== undefined) announce(ctx, `${node.label}：${formatUiNumber(next)}`);
	});
	return wrapper;
}

function buildNumberInput(ctx: MountedCardContext, node: UiNumberInputNode, path: string): HTMLElement {
	const current = ctx.state.values[node.bind] ?? node.min ?? 0;
	const wrapper = el(ctx.doc, "div", { class: "zui-control zui-number-input" });
	const field = el(ctx.doc, "md-outlined-text-field", { class: "zui-number-field" });
	const draft = ctx.state.drafts[path];
	const invalid = ctx.state.invalidDrafts[path];
	const shown = draft ?? formatUiInputNumber(current);
	field.setAttribute("label", node.label);
	field.setAttribute("type", "text");
	field.setAttribute("inputmode", "decimal");
	field.setAttribute("autocomplete", "off");
	field.setAttribute("value", shown);
	field.setAttribute("data-zui-control-path", path);
	(field as HTMLElement & { value?: string }).value = shown;
	const errorDisplay = el(ctx.doc, "p", { class: "zui-control-error" });
	errorDisplay.setAttribute("role", "alert");
	if (invalid) {
		errorDisplay.textContent = invalid;
		setFieldError(field, true);
	} else {
		setHidden(errorDisplay, true);
	}
	wrapper.append(field, errorDisplay);

	const binding: ControlBinding = {
		path,
		node,
		element: field,
		errorDisplay,
		setProgrammaticValue: value => {
			writeTextValue(field, formatUiInputNumber(value));
			errorDisplay.textContent = "";
			setHidden(errorDisplay, true);
			setFieldError(field, false);
		},
		clearError: () => {
			errorDisplay.textContent = "";
			setHidden(errorDisplay, true);
			setFieldError(field, false);
		},
	};
	ctx.controls.push(binding);

	const applyDraft = (raw: string): void => {
		ctx.state.drafts[path] = raw;
		markStateModified(ctx);
		const parsed = parseNumberDraft(node, raw);
		if (parsed.ok) {
			delete ctx.state.invalidDrafts[path];
			ctx.state.values[node.bind] = parsed.value;
			binding.clearError();
			updateMetrics(ctx);
			return;
		}
		ctx.state.invalidDrafts[path] = parsed.reason;
		errorDisplay.textContent = parsed.reason;
		setHidden(errorDisplay, false);
		setFieldError(field, true);
		updateMetrics(ctx);
	};
	listen(ctx, field, "input", () => {
		if (ctx.activeReasons.has(`composition:${path}`)) {
			ctx.state.drafts[path] = readElementValue(field);
			markStateModified(ctx);
			return;
		}
		applyDraft(readElementValue(field));
	});
	listen(ctx, field, "change", () => {
		announce(ctx, `${node.label}：${formatUiNumber(ctx.state.values[node.bind] ?? current)}`);
	});
	listen(ctx, field, "focus", () => {
		setActiveReason(ctx, `edit:${path}`, true);
	});
	listen(ctx, field, "blur", () => {
		setActiveReason(ctx, `edit:${path}`, false);
	});
	listen(ctx, field, "compositionstart", () => {
		setActiveReason(ctx, `composition:${path}`, true);
	});
	listen(ctx, field, "compositionend", () => {
		setActiveReason(ctx, `composition:${path}`, false);
		applyDraft(readElementValue(field));
	});
	return wrapper;
}

function buildSelectControl(ctx: MountedCardContext, node: UiSelectNode, path: string): HTMLElement {
	const current = ctx.state.values[node.bind] ?? node.options[0]!.value;
	const wrapper = el(ctx.doc, "div", { class: "zui-control zui-select" });
	const select = el(ctx.doc, "md-outlined-select", { class: "zui-select-input" });
	select.setAttribute("label", node.label);
	select.setAttribute("data-zui-control-path", path);
	for (const option of node.options) {
		const optionEl = el(ctx.doc, "md-select-option");
		optionEl.setAttribute("value", String(option.value));
		// Material Web's outlined select renders its visible option through the
		// named `headline` slot (the attribute is only a docs convenience).
		const headline = el(ctx.doc, "div", { text: option.label });
		headline.setAttribute("slot", "headline");
		optionEl.append(headline);
		if (option.value === current) optionEl.setAttribute("selected", "");
		select.append(optionEl);
	}
	setSelectValue(select, String(current));
	// Material's select only exposes its menu items after the first connected
	// update; re-apply the initial selection once that render has settled so the
	// field shows the selected option's label.
	const readySelect = select as HTMLElement & { updateComplete?: Promise<unknown> };
	if (readySelect.updateComplete && typeof readySelect.updateComplete.then === "function") {
		void readySelect.updateComplete.then(() => {
			setSelectValue(select, String(ctx.state.values[node.bind] ?? current));
		});
	}
	wrapper.append(select);

	const binding: ControlBinding = {
		path,
		node,
		element: select,
		setProgrammaticValue: value => setSelectValue(select, String(value)),
		clearError: () => {},
	};
	ctx.controls.push(binding);

	listen(ctx, select, "change", () => {
		const raw = readElementValue(select);
		const matched = node.options.find(option => String(option.value) === raw);
		if (!matched) {
			setSelectValue(select, String(ctx.state.values[node.bind] ?? current));
			return;
		}
		ctx.state.values[node.bind] = matched.value;
		markStateModified(ctx);
		updateMetrics(ctx);
		announce(ctx, `${node.label}：${matched.label}`);
	});
	for (const eventName of ["opening", "opened"]) {
		listen(ctx, select, eventName, () => setActiveReason(ctx, `select:${path}`, true));
	}
	for (const eventName of ["closing", "closed"]) {
		listen(ctx, select, eventName, () => setActiveReason(ctx, `select:${path}`, false));
	}
	return wrapper;
}

function markStateModified(ctx: MountedCardContext): void {
	ctx.store.update(ctx.cardKey, ctx.sig, ctx.state);
}

function setActiveReason(ctx: MountedCardContext, reason: string, active: boolean): void {
	const had = ctx.activeReasons.size > 0;
	if (active) ctx.activeReasons.add(reason);
	else ctx.activeReasons.delete(reason);
	const has = ctx.activeReasons.size > 0;
	if (had !== has) updateDocumentActivity(ctx.doc, has);
}

function announce(ctx: MountedCardContext, message: string): void {
	const live = announcementFor.get(ctx);
	if (live) live.textContent = message;
}

// Each card context carries a reference to its live region in a WeakMap to keep
// the builder signatures small.
const announcementFor = new WeakMap<MountedCardContext, HTMLElement>();

function updateMetrics(ctx: MountedCardContext): void {
	const stale = Object.keys(ctx.state.invalidDrafts).length > 0;
	for (const metric of ctx.metrics) {
		const isStale = stale && metric.compiled !== undefined;
		setHidden(metric.refs.stale, !isStale);
		if (!metric.compiled) continue;
		const value = evaluateCompiledUiExpression(metric.compiled, ctx.state.values);
		metric.refs.number.textContent = value === undefined ? "暂时无法计算" : formatUiNumber(value);
	}
	const textPreview = textViewFor.get(ctx);
	if (textPreview && !isHidden(textPreview)) textPreview.textContent = uiCardText(ctx.card, ctx.state.values);
}

const textViewFor = new WeakMap<MountedCardContext, HTMLElement>();

function isHidden(element: HTMLElement): boolean {
	return element.hasAttribute("hidden");
}

function mountCard(
	mount: HTMLElement,
	key: string,
	sig: string,
	block: MountBlock,
	options: HydrateIntelligentUiOptions,
): Handle | undefined {
	const doc = options.doc;
	const card = block.card;
	if (!card) return undefined;
	const plainMode = options.plainMode === true;
	const store = options.store;
	const state = store.claim(key, sig, () => createInitialState(card, plainMode));
	if (plainMode) state.mode = "text";
	const instanceId = ++nextInstanceId;
	const ctx: MountedCardContext = {
		doc,
		card,
		cardKey: key,
		sig,
		store,
		state,
		controls: [],
		metrics: [],
		tables: [],
		collapses: [],
		tabGroups: [],
		activeReasons: new Set(),
		pointers: new Set(),
		disposers: [],
	};
	const showReset = nodeHasChangeableState(card);
	const shell = buildCardShell(doc, {
		key,
		...(card.title === undefined ? {} : { title: card.title }),
		showReset,
		plainMode,
	});
	announcementFor.set(ctx, shell.live);
	textViewFor.set(ctx, shell.textView);
	menuOwners.set(shell.menu, ctx);

	// Build the card body; any unexpected failure is caught by the caller's error boundary.
	const body = buildNode(ctx, card, "root", instanceId, true);
	shell.bodySlot.append(body);

	const copyText = options.copyText ?? defaultCopyText;
	const copyResult = async (feedback?: HTMLElement): Promise<void> => {
		const copied = await copyText(uiCardText(card, state.values));
		shell.live.textContent = copied ? "已复制当前结果" : "复制失败，请手动选择文字";
		if (feedback) feedback.textContent = copied ? "已复制" : "复制失败";
	};
	const applyDisplayMode = (): void => {
		const textMode = plainMode || state.mode === "text";
		setHidden(shell.bodySlot, textMode);
		setHidden(shell.textView, !textMode);
		if (textMode) shell.textView.textContent = uiCardText(card, state.values);
		if (shell.toggleTextButton) shell.toggleTextButton.textContent = textMode ? "显示为卡片" : "显示为文字";
	};
	const applyRawView = (): void => {
		shell.rawView.textContent = block.raw;
		setHidden(shell.rawView, !state.rawOpen);
		shell.rawButton.textContent = state.rawOpen ? "收起原文" : "查看原文";
	};
	const resetAll = (): void => {
		const defaults = createInitialState(card, plainMode);
		state.values = defaults.values;
		state.drafts = {};
		state.invalidDrafts = {};
		state.activeTabs = {};
		state.collapses = {};
		state.sorts = {};
		for (const control of ctx.controls) {
			const value = state.values[control.node.bind];
			if (value !== undefined) control.setProgrammaticValue(value);
			control.clearError();
		}
		for (const table of ctx.tables) applyTableSort(ctx, table);
		for (const collapse of ctx.collapses) collapse.details.removeAttribute("open");
		for (const group of ctx.tabGroups) {
			(group.tabs as HTMLElement & { activeTabIndex?: number }).activeTabIndex = 0;
			for (const [index, panel] of group.panels.entries()) setHidden(panel, index !== 0);
		}
		markStateModified(ctx);
		updateMetrics(ctx);
		if (plainMode || state.mode === "text") shell.textView.textContent = uiCardText(card, state.values);
		shell.live.textContent = "已重置为默认值";
	};

	if (shell.resetButton) {
		listen(ctx, shell.resetButton, "click", resetAll);
	}
	if (shell.toggleTextButton) {
		listen(ctx, shell.toggleTextButton, "click", () => {
			state.mode = state.mode === "text" ? "rich" : "text";
			markStateModified(ctx);
			applyDisplayMode();
			closeMenu(ctx, shell.menu);
		});
	}
	listen(ctx, shell.rawButton, "click", () => {
		state.rawOpen = !state.rawOpen;
		markStateModified(ctx);
		applyRawView();
		closeMenu(ctx, shell.menu);
	});
	listen(ctx, shell.copyMenuButton, "click", () => {
		void copyResult();
		closeMenu(ctx, shell.menu);
	});
	for (const metric of ctx.metrics) {
		listen(ctx, metric.refs.copyButton, "click", () => {
			void copyResult(metric.refs.copyButton);
		});
	}

	listen(ctx, shell.menu, "toggle", () => {
		setActiveReason(ctx, "menu", shell.menu.hasAttribute("open"));
	});

	// The document capture listener closes menus clicked outside any card; this
	// card-level capture listener also covers clicks that the card later stops
	// from bubbling (same card title, another card, menu summary/item).
	listen(ctx, shell.root, "click", event => closeOpenMenus(doc, event), true);
	// Card controls must never bubble into host shortcuts or command proxies.
	for (const eventName of ["click", "keydown", "keyup", "submit"]) {
		listen(ctx, shell.root, eventName, event => {
			event.stopPropagation();
		});
	}
	listen(ctx, shell.root, "pointerdown", event => trackPointer(ctx, event), true);
	listen(ctx, shell.root, "keydown", event => {
		if ((event as KeyboardEvent).key === "Escape" && shell.menu.hasAttribute("open")) {
			closeMenu(ctx, shell.menu);
		}
	});

	applyDisplayMode();
	applyRawView();
	updateMetrics(ctx);

	const mountRoot = shell.root;
	mount.replaceChildren(mountRoot);

	let destroyed = false;
	const handle: Handle = {
		mount,
		cardRoot: mountRoot,
		key,
		sig,
		state,
		doc,
		isActive: () => ctx.activeReasons.size > 0,
		destroy: () => {
			if (destroyed) return;
			destroyed = true;
			activeHandles.delete(handle);
			if (handlesByMount.get(mount) === handle) handlesByMount.delete(mount);
			if (shell.menu.hasAttribute("open")) shell.menu.removeAttribute("open");
			menuOwners.delete(shell.menu);
			const state = documentInteractions.get(doc);
			if (state) {
				for (const [pointerId, owner] of [...state.pointers]) {
					if (owner === ctx) state.pointers.delete(pointerId);
				}
			}
			ctx.pointers.clear();
			const wasActive = handle.isActive();
			ctx.activeReasons.clear();
			for (const dispose of ctx.disposers.splice(0)) dispose();
			mountRoot.remove();
			ctx.store.release(ctx.cardKey, ctx.state, wasActive);
			if (wasActive) updateDocumentActivity(doc, false);
			releaseDocumentInteractions(handle);
		},
	};
	activeHandles.add(handle);
	handlesByMount.set(mount, handle);
	retainDocumentInteractions(handle);
	return handle;
}

function wireCopy(element: HTMLElement, text: string, copyText: (value: string) => Promise<boolean>): void {
	element.addEventListener("click", async () => {
		const copied = await copyText(text);
		element.textContent = copied ? "已复制" : "复制失败";
	});
}

export interface HydrateResult {
	keys: Set<string>;
}

/** Mount/replace placeholders inside `root`; safe to call repeatedly. */
export function hydrateIntelligentUi(
	root: ParentNode,
	options: HydrateIntelligentUiOptions,
): HydrateResult {
	const doc = options.doc;
	const previous = documentInteractions.get(doc);
	const onInteractionChange = options.onInteractionChange ?? previous?.onInteractionChange;
	// A replacement may reuse a key before the removal observer runs. Release
	// detached owners before the new controls claim their pending state.
	if (options.pruneStore && previous) {
		for (const handle of previous.handles) {
			if (!root.contains(handle.cardRoot)) handle.destroy();
		}
	}
	const copyText = options.copyText ?? defaultCopyText;
	const keys = new Set<string>();
	const scopedAnswers: Element[] = [];
	if (typeof (root as Element).matches === "function" && (root as Element).matches("[data-zui-answer][data-zui-scope]")) {
		scopedAnswers.push(root as Element);
	}
	for (const answer of root.querySelectorAll("[data-zui-answer][data-zui-scope]")) scopedAnswers.push(answer);
	for (const answer of scopedAnswers) {
		const prefix = answer.getAttribute("data-zui-scope");
		if (prefix) options.store.pruneScope(prefix, confirmedCardStates(answer));
	}
	const mounts = [...root.querySelectorAll<HTMLElement>("[data-zui-mount]")];
	for (const mount of mounts) {
		const key = mount.getAttribute("data-zui-key") ?? "";
		const sig = mount.getAttribute("data-zui-sig") ?? "";
		const kind = mount.getAttribute("data-zui-mount") ?? "invalid";
		const existing = handlesByMount.get(mount);
		if (existing && existing.key === key && existing.sig === sig && options.store.owns(key, existing.state)) {
			keys.add(key);
			continue;
		}
		if (existing) existing.destroy();
		const block = options.resolve(key);
		if (!block) {
			mount.removeAttribute("data-zui-rendered");
			const message = el(doc, "p", {
				class: "zui-invalid zui-invalid-message",
				attrs: { role: "alert" },
				text: "卡片内容无法读取，请刷新后重试。",
			});
			mount.replaceChildren(message);
			continue;
		}
		const renderedMarker = `${kind}:${sig}`;
		if (!existing && mount.getAttribute("data-zui-rendered") === renderedMarker) continue;
		if (kind === "pending") {
			mount.replaceChildren(buildPendingView(doc));
			mount.setAttribute("data-zui-rendered", renderedMarker);
			continue;
		}
		if (kind === "partial" || block.kind === "partial") {
			mount.replaceChildren(buildPartialView(doc, chartHint(block.raw)));
			mount.setAttribute("data-zui-rendered", renderedMarker);
			continue;
		}
		if (kind === "invalid" || block.kind === "invalid") {
			const view: InvalidViewRefs = buildInvalidView(doc, block.raw);
			wireCopy(view.copyButton, block.raw, copyText);
			mount.replaceChildren(view.root);
			mount.setAttribute("data-zui-rendered", renderedMarker);
			continue;
		}
		try {
			const handle = mountCard(mount, key, sig, block, options);
			if (handle) keys.add(key);
			else {
				const view = buildInvalidView(doc, block.raw, "卡片数据不完整，请查看原文。");
				wireCopy(view.copyButton, block.raw, copyText);
				mount.replaceChildren(view.root);
			}
		} catch {
			// Error boundary: only this card degrades; surrounding content stays intact.
			if (handlesByMount.get(mount)) handlesByMount.get(mount)!.destroy();
			options.store.delete(key);
			const view = buildInvalidView(doc, block.raw, "卡片显示失败，可查看原文。");
			wireCopy(view.copyButton, block.raw, copyText);
			mount.replaceChildren(view.root);
		}
	}
	if (options.pruneStore) {
		const present = new Set<string>();
		for (const candidate of root.querySelectorAll<HTMLElement>("[data-zui-mount='card']")) {
			const key = candidate.getAttribute("data-zui-key");
			if (key) present.add(key);
		}
		options.store.prune(present);
	}
	// Replacing the last card may have disposed its entire document registration.
	const interactions = documentInteractions.get(doc);
	if (interactions) interactions.onInteractionChange = onInteractionChange;
	return { keys };
}

export interface CardFocusSnapshot {
	key: string;
	indexPath: number[];
	selectionStart?: number;
	selectionEnd?: number;
}

function indexWithin(ancestor: HTMLElement, element: Element): number[] | undefined {
	const path: number[] = [];
	let current: Element | null = element;
	while (current && current !== ancestor) {
		const parent: Element | null = current.parentElement;
		if (!parent) return undefined;
		const index = [...parent.children].indexOf(current);
		if (index < 0) return undefined;
		path.unshift(index);
		current = parent;
	}
	return current === ancestor ? path : undefined;
}

/** Capture focus and text selection inside a card about to be rebuilt. */
export function captureIntelligentUiFocus(doc: Document, root: Node): CardFocusSnapshot | undefined {
	const active = doc.activeElement as HTMLElement | null;
	if (!active || !root.contains(active)) return undefined;
	const cardRoot =
		typeof active.closest === "function" ? (active.closest("[data-zui-card]") as HTMLElement | null) : null;
	if (!cardRoot) return undefined;
	const key = cardRoot.getAttribute("data-zui-key");
	if (!key) return undefined;
	const indexPath = indexWithin(cardRoot, active);
	if (!indexPath) return undefined;
	const selectable = active as HTMLElement & { selectionStart?: number | null; selectionEnd?: number | null };
	const start = selectable.selectionStart;
	const end = selectable.selectionEnd;
	return {
		key,
		indexPath,
		...(typeof start === "number" ? { selectionStart: start } : {}),
		...(typeof end === "number" ? { selectionEnd: end } : {}),
	};
}

/** Best-effort focus/selection restore after a mounted card was rebuilt from the store. */
export function restoreIntelligentUiFocus(doc: Document, root: ParentNode, snapshot: CardFocusSnapshot | undefined): void {
	if (!snapshot) return;
	let cardRoot: HTMLElement | undefined;
	for (const candidate of root.querySelectorAll<HTMLElement>("[data-zui-card]")) {
		if (candidate.getAttribute("data-zui-key") === snapshot.key) {
			cardRoot = candidate;
			break;
		}
	}
	if (!cardRoot) return;
	let target: Element = cardRoot;
	for (const index of snapshot.indexPath) {
		const next: Element | undefined = target.children[index];
		if (!next) return;
		target = next;
	}
	const focusable = target as HTMLElement;
	if (typeof focusable.focus === "function") focusable.focus({ preventScroll: true });
	if (snapshot.selectionStart !== undefined && snapshot.selectionEnd !== undefined) {
		const selectable = focusable as HTMLElement & { setSelectionRange?: (start: number, end: number) => void };
		if (typeof selectable.setSelectionRange === "function") {
			try {
				selectable.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
			} catch {
				// Some inputs (e.g. number/select hosts) do not support selection ranges.
			}
		}
	}
}

export { isPlainTextMode };
