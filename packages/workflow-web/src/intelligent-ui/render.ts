/**
 * Trusted node factory and card shell for the intelligent UI. Model data only
 * ever enters through `textContent` (or fixed, validated numeric attributes).
 * No template goal, no innerHTML, no model-provided attributes, classes, URLs
 * or event handlers.
 */

import type { UiMetricNode } from "@z9t/workflow-ui-protocol";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface ElementOptions {
	class?: string;
	text?: string;
	attrs?: Record<string, string | undefined>;
}

function appendChildren(element: Element, doc: Document, children: readonly (Node | string | null | undefined)[]): void {
	for (const child of children) {
		if (child === null || child === undefined) continue;
		element.append(typeof child === "string" ? doc.createTextNode(child) : child);
	}
}

export function el<K extends keyof HTMLElementTagNameMap>(
	doc: Document,
	tag: K,
	options?: ElementOptions,
	...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K];
export function el(
	doc: Document,
	tag: string,
	options?: ElementOptions,
	...children: (Node | string | null | undefined)[]
): HTMLElement;
export function el(
	doc: Document,
	tag: string,
	options: ElementOptions = {},
	...children: (Node | string | null | undefined)[]
): HTMLElement {
	const element = doc.createElement(tag);
	if (options.class) element.setAttribute("class", options.class);
	if (options.attrs) {
		for (const [name, value] of Object.entries(options.attrs)) {
			if (value !== undefined) element.setAttribute(name, value);
		}
	}
	if (options.text !== undefined) element.textContent = options.text;
	appendChildren(element, doc, children);
	return element;
}

export function svgEl(doc: Document, tag: string, attrs: Record<string, string>): Element {
	const element = doc.createElementNS(SVG_NS, tag);
	for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
	return element;
}

export function setHidden(element: HTMLElement, hidden: boolean): void {
	if (hidden) element.setAttribute("hidden", "");
	else element.removeAttribute("hidden");
}

export interface CardShellRefs {
	root: HTMLElement;
	bodySlot: HTMLElement;
	textView: HTMLElement;
	rawView: HTMLElement;
	resetButton: HTMLElement | null;
	toggleTextButton: HTMLButtonElement | null;
	rawButton: HTMLButtonElement;
	copyMenuButton: HTMLButtonElement;
	menu: HTMLElement;
	live: HTMLElement;
}

export interface CardShellOptions {
	key: string;
	title?: string;
	showReset: boolean;
	plainMode: boolean;
}

/**
 * One root card shares a single Material 3 outlined surface. Nested layouts
 * stay borderless. `showReset` is only true when the card owns changeable state.
 */
export function buildCardShell(doc: Document, options: CardShellOptions): CardShellRefs {
	const root = el(doc, "article", { class: "zui-card" });
	root.setAttribute("data-zui-card", "");
	root.setAttribute("data-zui-key", options.key);
	root.setAttribute("aria-label", options.title ?? "交互卡片");

	const actions = el(doc, "div", { class: "zui-card-actions" });
	let resetButton: HTMLElement | null = null;
	if (options.showReset) {
		resetButton = el(doc, "md-text-button", { class: "zui-reset", text: "重置" });
		resetButton.setAttribute("type", "button");
		actions.append(resetButton);
	}

	const menu = el(doc, "details", { class: "zui-menu" });
	const summary = el(doc, "summary", { class: "zui-menu-summary" });
	summary.setAttribute("aria-label", "更多操作");
	summary.append(el(doc, "md-icon", { text: "more_vert" }));
	const panel = el(doc, "div", { class: "zui-menu-panel" });
	panel.setAttribute("role", "menu");
	let toggleTextButton: HTMLButtonElement | null = null;
	if (!options.plainMode) {
		toggleTextButton = el(doc, "button", {
			class: "zui-menu-item",
			text: "显示为文字",
			attrs: { type: "button", role: "menuitem", "data-zui-action": "toggle-text" },
		});
		panel.append(toggleTextButton);
	}
	const rawButton = el(doc, "button", {
		class: "zui-menu-item",
		text: "查看原文",
		attrs: { type: "button", role: "menuitem", "data-zui-action": "toggle-raw" },
	});
	const copyMenuButton = el(doc, "button", {
		class: "zui-menu-item",
		text: "复制结果",
		attrs: { type: "button", role: "menuitem", "data-zui-action": "copy" },
	});
	panel.append(rawButton, copyMenuButton);
	menu.append(summary, panel);
	actions.append(menu);

	const header = el(doc, "header", { class: "zui-card-head" });
	if (options.title) header.append(el(doc, "h3", { class: "zui-card-title", text: options.title }));
	header.append(actions);

	const bodySlot = el(doc, "div", { class: "zui-card-body" });
	const textView = el(doc, "pre", { class: "zui-text-output" });
	textView.setAttribute("aria-label", "卡片文字版");
	textView.setAttribute("role", "note");
	setHidden(textView, true);
	const rawView = el(doc, "pre", { class: "zui-raw-text" });
	rawView.setAttribute("aria-label", "卡片原文");
	setHidden(rawView, true);
	const live = el(doc, "div", { class: "zui-live" });
	live.setAttribute("role", "status");
	live.setAttribute("aria-live", "polite");

	root.append(header, bodySlot, textView, rawView, live);
	return {
		root,
		bodySlot,
		textView,
		rawView,
		resetButton,
		toggleTextButton,
		rawButton,
		copyMenuButton,
		menu,
		live,
	};
}

export interface MetricViewRefs {
	root: HTMLElement;
	number: HTMLElement;
	unit: HTMLElement | null;
	stale: HTMLElement;
	copyButton: HTMLElement;
}

export function buildMetricView(doc: Document, node: UiMetricNode, valueText: string): MetricViewRefs {
	const root = el(doc, "div", { class: "zui-metric" });
	root.setAttribute("role", "group");
	root.setAttribute("aria-label", node.label);
	const head = el(doc, "div", { class: "zui-metric-head" });
	head.append(el(doc, "span", { class: "zui-metric-label", text: node.label }));
	const copyButton = el(doc, "md-text-button", { class: "zui-copy-button", text: "复制结果" });
	copyButton.setAttribute("type", "button");
	copyButton.setAttribute("data-zui-copy", "");
	head.append(copyButton);
	const valueRow = el(doc, "div", { class: "zui-metric-value" });
	const number = el(doc, "span", { class: "zui-metric-number", text: valueText });
	valueRow.append(number);
	let unit: HTMLElement | null = null;
	if (node.unit) {
		unit = el(doc, "span", { class: "zui-metric-unit", text: node.unit });
		valueRow.append(unit);
	}
	const stale = el(doc, "p", { class: "zui-metric-stale", text: "按上次有效值计算" });
	setHidden(stale, true);
	root.append(head, valueRow, stale);
	return { root, number, unit, stale, copyButton };
}

export function buildPartialView(doc: Document, chartHint: boolean): HTMLElement {
	const wrapper = el(doc, "div", { class: "zui-placeholder zui-partial" });
	wrapper.setAttribute("role", "status");
	wrapper.setAttribute("aria-live", "polite");
	const label = el(doc, "span", {
		class: "zui-placeholder-text",
		text: chartHint ? "正在生成图表…" : "正在生成卡片…",
	});
	wrapper.append(el(doc, "md-linear-progress", { class: "zui-progress", attrs: { indeterminate: "" } }), label);
	return wrapper;
}

export function buildPendingView(doc: Document): HTMLElement {
	const wrapper = el(doc, "div", { class: "zui-placeholder zui-pending" });
	wrapper.setAttribute("role", "status");
	wrapper.append(el(doc, "span", { class: "zui-placeholder-text", text: "加载后续内容后查看卡片" }));
	return wrapper;
}

export interface InvalidViewRefs {
	root: HTMLElement;
	rawView: HTMLElement;
	copyButton: HTMLElement;
}

export function buildInvalidView(doc: Document, raw: string, message?: string): InvalidViewRefs {
	const root = el(doc, "div", { class: "zui-invalid" });
	root.setAttribute("role", "group");
	root.setAttribute("aria-label", "卡片内容无法显示");
	const paragraph = el(doc, "p", {
		class: "zui-invalid-message",
		attrs: { role: "alert" },
		text: message ?? "这张卡片无法显示：内容格式无效或超出限制。",
	});
	const details = el(doc, "details", { class: "zui-invalid-details" });
	const summary = el(doc, "summary", { text: "查看原文" });
	const rawView = el(doc, "pre", { class: "zui-raw-text" });
	rawView.setAttribute("aria-label", "卡片原文");
	rawView.textContent = raw;
	details.append(summary, rawView);
	const copyButton = el(doc, "md-text-button", { class: "zui-copy-raw", text: "复制原文" });
	copyButton.setAttribute("type", "button");
	root.append(paragraph, details, copyButton);
	return { root, rawView, copyButton };
}
