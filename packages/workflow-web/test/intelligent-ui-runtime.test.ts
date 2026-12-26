import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseUiCard } from "@z9t/workflow-ui-protocol";
import { parseHTML } from "linkedom";
import {
	renderAssistantAnswer,
	type AnswerRenderResult,
	type AnswerScope,
	type MountBlock,
} from "../src/intelligent-ui/answer";
import { patchAnswerEntry } from "../src/intelligent-ui/patch";
import {
	captureIntelligentUiFocus,
	createInitialState,
	disposeAllIntelligentUi,
	disposeIntelligentUiWithin,
	hydrateIntelligentUi,
	IntelligentUiStore,
	intelligentUiActiveInstanceCount,
	isIntelligentUiInteracting,
	restoreIntelligentUiFocus,
	type HydrateIntelligentUiOptions,
} from "../src/intelligent-ui/runtime";

const sampleA = `{
  "v": 1,
  "type": "stack",
  "title": "月费用试算",
  "state": { "requests": 1000, "price": 0.02, "months": 1 },
  "children": [
    { "type": "slider", "label": "每月请求次数", "bind": "requests", "min": 100, "max": 10000, "step": 100 },
    { "type": "row", "children": [
      { "type": "numberInput", "label": "单价（美元）", "bind": "price", "min": 0, "max": 10, "step": 0.01 },
      { "type": "select", "label": "周期", "bind": "months", "options": [
        { "label": "每月", "value": 1 }, { "label": "每年", "value": 12 }
      ] }
    ] },
    { "type": "metric", "label": "预计费用", "unit": "USD", "value": { "expr": "round(requests * price * months, 2)" } }
  ]
}`;

const sampleTabs = `{
  "v": 1,
  "type": "tabs",
  "title": "三种方案耗时",
  "tabs": [
    { "label": "对比", "children": [
      { "type": "barChart", "unit": "ms", "data": [["方案 A", 120], ["方案 B", 95], ["方案 C", 80]] }
    ] },
    { "label": "数据", "children": [
      { "type": "table", "columns": ["方案", "耗时（ms）"], "rows": [["A", 120], ["B", 95], ["C", 80]] }
    ] }
  ]
}`;

const sampleSort = `{
  "v": 1,
  "type": "table",
  "columns": ["项", "值"],
  "rows": [["甲", 2], ["乙", 10], ["丙", 1]]
}`;

interface TestEnv {
	window: Window & { Event: typeof Event };
	document: Document;
	root: HTMLElement;
	store: IntelligentUiStore;
}

function createEnv(maxEntries?: number): TestEnv {
	const parsed = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const document = parsed.document as unknown as Document;
	const root = document.querySelector("#root") as HTMLElement;
	return {
		window: parsed.window as unknown as Window & { Event: typeof Event },
		document,
		root,
		store: new IntelligentUiStore(maxEntries),
	};
}

function fire(env: TestEnv, target: EventTarget, type: string, init?: EventInit): void {
	target.dispatchEvent(new env.window.Event(type, { bubbles: true, ...init }));
}

function firePointer(env: TestEnv, target: EventTarget, type: string, pointerId: number): void {
	const event = new env.window.Event(type, { bubbles: true });
	Object.defineProperty(event, "pointerId", { value: pointerId });
	Object.defineProperty(event, "button", { value: 0 });
	target.dispatchEvent(event);
}

function fireKey(env: TestEnv, target: EventTarget, key: string): void {
	const event = new env.window.Event("keydown", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "key", { value: key });
	target.dispatchEvent(event);
}

const defaultScope: AnswerScope = {
	projectId: "project-1",
	presetId: "legacy",
	sessionId: "session-1",
	surface: "main",
	entryId: "1:text:0",
};

interface MountOptions {
	scope?: Partial<AnswerScope>;
	plainMode?: boolean;
	copyText?: (text: string) => Promise<boolean>;
	pruneStore?: boolean;
	onInteractionChange?: () => void;
}

function renderText(text: string, scope: AnswerScope) {
	return renderAssistantAnswer(text, { ...scope, streaming: false, truncated: false, shownOffset: 0 });
}

function mount(
	env: TestEnv,
	text: string,
	options: MountOptions = {},
): { rendered: AnswerRenderResult; registry: Map<string, MountBlock> } {
	const scope = { ...defaultScope, ...options.scope };
	const rendered = renderText(text, scope);
	env.root.innerHTML = rendered.html;
	const registry = new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block]));
	const hydrateOptions: HydrateIntelligentUiOptions = {
		doc: env.document,
		store: env.store,
		resolve: key => registry.get(key),
		...(options.plainMode ? { plainMode: true } : {}),
		...(options.copyText ? { copyText: options.copyText } : {}),
		...(options.pruneStore ? { pruneStore: true } : {}),
		...(options.onInteractionChange ? { onInteractionChange: options.onInteractionChange } : {}),
	};
	hydrateIntelligentUi(env.root, hydrateOptions);
	return { rendered, registry };
}

function fence(body: string): string {
	return `\`\`\`z9t-ui\n${body}\n\`\`\`\n`;
}

const numberCard = `{"v":1,"type":"stack","state":{"n":1000},"children":[{"type":"numberInput","label":"数量","bind":"n"},{"type":"metric","label":"数量","value":{"expr":"n"}}]}`;

interface ArticleEntry {
	article: HTMLElement;
	html: string;
	registry: Map<string, MountBlock>;
	mountBlocks: MountBlock[];
}

function renderArticle(env: TestEnv, text: string, scope: AnswerScope, streaming = true): ArticleEntry {
	const rendered = renderAssistantAnswer(text, { ...scope, streaming, truncated: false, shownOffset: 0 });
	const holder = env.document.createElement("div");
	const html = `<article data-entry-id="${scope.entryId}" class="entry role-assistant" tabindex="-1">${rendered.html}<div class="entry-actions"></div></article>`;
	holder.innerHTML = html;
	const registry = new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block]));
	return {
		article: holder.firstElementChild as HTMLElement,
		html,
		registry,
		mountBlocks: rendered.mountBlocks,
	};
}

/** Mirrors main.ts' local entry refresh: patch when possible, otherwise dispose and replace. */
function updateArticleEntry(
	env: TestEnv,
	current: HTMLElement,
	text: string,
	scope: AnswerScope,
	registry: Map<string, MountBlock>,
	streaming = true,
): HTMLElement {
	const rendered = renderAssistantAnswer(text, { ...scope, streaming, truncated: false, shownOffset: 0 });
	for (const block of rendered.mountBlocks) registry.set(block.key, block);
	const holder = env.document.createElement("div");
	holder.innerHTML = `<article data-entry-id="${scope.entryId}" class="entry role-assistant" tabindex="-1">${rendered.html}<div class="entry-actions"></div></article>`;
	const nextEntry = holder.firstElementChild as HTMLElement;
	const cardFocus = captureIntelligentUiFocus(env.document, current);
	const answer = patchAnswerEntry(current, nextEntry, env.store);
	if (answer) {
		hydrateIntelligentUi(answer, {
			doc: env.document,
			store: env.store,
			resolve: key => registry.get(key),
		});
		restoreIntelligentUiFocus(env.document, answer, cardFocus);
		return current;
	}
	disposeIntelligentUiWithin(current);
	current.replaceWith(nextEntry);
	hydrateIntelligentUi(nextEntry, {
		doc: env.document,
		store: env.store,
		resolve: key => registry.get(key),
	});
	restoreIntelligentUiFocus(env.document, nextEntry, cardFocus);
	return nextEntry;
}

function setField(env: TestEnv, field: HTMLElement & { value?: string }, value: string): void {
	field.value = value;
	fire(env, field, "input");
}

function setActiveElement(doc: Document, element: Element | undefined): () => void {
	const descriptor = Object.getOwnPropertyDescriptor(doc, "activeElement");
	Object.defineProperty(doc, "activeElement", { configurable: true, get: () => element ?? null });
	return () => {
		if (descriptor) Object.defineProperty(doc, "activeElement", descriptor);
		else Reflect.deleteProperty(doc, "activeElement");
	};
}

interface MultiCardView {
	html: string;
	keys: string[];
	registry: Map<string, MountBlock>;
	hydrate: () => void;
	rebuild: () => void;
}

function mountIndependentCards(env: TestEnv, count: number, store: IntelligentUiStore, prefix = "multi"): MultiCardView {
	const registry = new Map<string, MountBlock>();
	const keys: string[] = [];
	let html = "";
	for (let index = 0; index < count; index++) {
		const scope: AnswerScope = { ...defaultScope, entryId: `${prefix}-${index}` };
		const rendered = renderArticle(env, fence(numberCard), scope, false);
		for (const block of rendered.mountBlocks) {
			registry.set(block.key, block);
			keys.push(block.key);
		}
		html += rendered.html;
	}
	const hydrate = () => {
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store,
			resolve: key => registry.get(key),
			pruneStore: true,
		});
	};
	const rebuild = () => {
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = html;
		hydrate();
	};
	env.root.innerHTML = html;
	hydrate();
	return { html, keys, registry, hydrate, rebuild };
}

function multiFields(root: ParentNode): (HTMLElement & { value?: string })[] {
	return [...root.querySelectorAll<HTMLElement>("md-outlined-text-field")];
}

function metricText(root: ParentNode, index = 0): string {
	const metric = root.querySelectorAll(".zui-metric")[index]!;
	return metric.querySelector(".zui-metric-number")!.textContent ?? "";
}

function slider(root: ParentNode): HTMLElement & { value?: number } {
	return root.querySelector("md-slider") as HTMLElement & { value?: number };
}

function numberField(root: ParentNode): HTMLElement & { value?: string } {
	return root.querySelector("md-outlined-text-field") as HTMLElement & { value?: string };
}

function select(root: ParentNode): HTMLElement & { value?: string } {
	return root.querySelector("md-outlined-select") as HTMLElement & { value?: string };
}

afterEach(() => {
	disposeAllIntelligentUi();
});

describe("intelligent UI runtime", () => {
	test("sample A trial calculation, error recovery and reset", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		expect(metricText(env.root)).toBe("20");
		expect(
			[...env.root.querySelectorAll('md-select-option [slot="headline"]')].map(node => node.textContent),
		).toEqual(["每月", "每年"]);

		// UI-04: 1,000 -> 5,000 -> 每年 -> 单价 0.03 -> 重置.
		slider(env.root).value = 5000;
		fire(env, slider(env.root), "input");
		expect(metricText(env.root)).toBe("100");
		expect(select(env.root).value).toBe("1");
		select(env.root).value = "12";
		fire(env, select(env.root), "change");
		expect(metricText(env.root)).toBe("1,200");
		numberField(env.root).value = "0.03";
		fire(env, numberField(env.root), "input");
		expect(metricText(env.root)).toBe("1,800");

		const reset = env.root.querySelector(".zui-reset") as HTMLElement;
		fire(env, reset, "click");
		expect(metricText(env.root)).toBe("20");
		expect(slider(env.root).value).toBe(1000);
		expect(numberField(env.root).value).toBe("0.02");
		expect(select(env.root).value).toBe("1");
	});

	test("number drafts keep the last valid value and explain errors (UI-05)", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		const field = numberField(env.root);
		const stale = env.root.querySelector(".zui-metric-stale") as HTMLElement;
		const error = env.root.querySelector(".zui-control-error") as HTMLElement;
		expect(stale.hasAttribute("hidden")).toBe(true);
		expect(error.hasAttribute("hidden")).toBe(true);

		for (const draft of ["", "-", "0.", "abc"]) {
			field.value = draft;
			fire(env, field, "input");
			expect(metricText(env.root)).toBe("20");
			expect(stale.hasAttribute("hidden")).toBe(false);
			expect(error.hasAttribute("hidden")).toBe(false);
			expect(error.textContent?.length).toBeGreaterThan(0);
			expect(field.getAttribute("error")).not.toBeNull();
		}
		// Range and step constraints are reported with a reason.
		field.value = "11";
		fire(env, field, "input");
		expect(error.textContent).toContain("不能大于");
		field.value = "0.015";
		fire(env, field, "input");
		expect(error.textContent).toContain("0.01");
		expect(metricText(env.root)).toBe("20");

		// Completing a valid input recalculates and clears the stale note.
		field.value = "0.03";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("30");
		expect(stale.hasAttribute("hidden")).toBe(true);
		expect(error.hasAttribute("hidden")).toBe(true);
		expect(field.getAttribute("error")).toBeNull();

		// IME composition keeps the draft until composition end.
		fire(env, field, "compositionstart");
		field.value = "0.05";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("30");
		fire(env, field, "compositionend");
		expect(metricText(env.root)).toBe("50");

		// Blur/change keeps the draft string untouched.
		field.value = "0.04";
		fire(env, field, "input");
		expect(field.value).toBe("0.04");
		expect(metricText(env.root)).toBe("40");
	});

	test("numberInput keeps an editable ungrouped draft through rebuild and reset (F04)", () => {
		const env = createEnv();
		const card = `{"v":1,"type":"stack","state":{"n":1000},"children":[{"type":"numberInput","label":"数量","bind":"n"},{"type":"metric","label":"数量","value":{"expr":"n"}}]}`;
		const first = mount(env, fence(card));
		const field = numberField(env.root);
		const error = env.root.querySelector(".zui-control-error") as HTMLElement;
		const stale = env.root.querySelector(".zui-metric-stale") as HTMLElement;
		expect(field.value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");

		// Appending 0 to the ungrouped initial value computes 10000 and displays 10,000.
		field.value = "10000";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("10,000");

		// Incomplete drafts keep the raw string, last valid value, error and stale hint.
		for (const draft of ["", "-", "0."]) {
			field.value = draft;
			fire(env, field, "input");
			expect(field.value).toBe(draft);
			expect(metricText(env.root)).toBe("10,000");
			expect(error.hasAttribute("hidden")).toBe(false);
			expect(stale.hasAttribute("hidden")).toBe(false);
			expect(field.getAttribute("error")).not.toBeNull();
		}

		// Completing 0.030 updates the value while keeping the raw typed string.
		field.value = "0.030";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.03");
		expect(field.value).toBe("0.030");
		expect(error.hasAttribute("hidden")).toBe(true);
		expect(stale.hasAttribute("hidden")).toBe(true);
		expect(field.getAttribute("error")).toBeNull();

		// Undo typing to 0.03 keeps the new raw text and clears any prior error state.
		field.value = "0.0a";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.03");
		expect(error.hasAttribute("hidden")).toBe(false);
		field.value = "0.03";
		fire(env, field, "input");
		expect(field.value).toBe("0.03");
		expect(metricText(env.root)).toBe("0.03");
		expect(error.hasAttribute("hidden")).toBe(true);

		// IME composition postpones validation until composition end.
		field.value = "0.030";
		fire(env, field, "input");
		fire(env, field, "compositionstart");
		field.value = "0.05";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.03");
		fire(env, field, "compositionend");
		expect(metricText(env.root)).toBe("0.05");

		// A full-page rebuild restores the raw draft string instead of reformatting it.
		field.value = "0.030";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.03");
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = first.rendered.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const rebuilt = numberField(env.root);
		expect(rebuilt.value).toBe("0.030");
		expect(metricText(env.root)).toBe("0.03");

		// Reset clears draft, error and stale hint back to the editable default.
		rebuilt.value = "abc";
		fire(env, rebuilt, "input");
		expect(rebuilt.getAttribute("error")).not.toBeNull();
		expect(env.root.querySelector(".zui-metric-stale")!.hasAttribute("hidden")).toBe(false);
		const reset = env.root.querySelector(".zui-reset") as HTMLElement;
		fire(env, reset, "click");
		expect(numberField(env.root).value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");
		expect(env.root.querySelector(".zui-control-error")!.hasAttribute("hidden")).toBe(true);
		expect(env.root.querySelector(".zui-metric-stale")!.hasAttribute("hidden")).toBe(true);
		expect(env.root.querySelector("md-outlined-text-field")!.getAttribute("error")).toBeNull();
	});

	test("numberInput initializes and resets tiny decimals without exponent notation (F04)", () => {
		const env = createEnv();
		const card = `{"v":1,"type":"stack","state":{"n":0.0000001},"children":[{"type":"numberInput","label":"极小","bind":"n"},{"type":"metric","label":"极小","value":{"expr":"n"}}]}`;
		const first = mount(env, fence(card));
		expect(numberField(env.root).value).toBe("0.0000001");
		expect(numberField(env.root).value).not.toContain("e");
		const field = numberField(env.root);
		field.value = "0.0000002";
		fire(env, field, "input");
		expect(field.value).toBe("0.0000002");
		expect(metricText(env.root)).toBe("2e-7");
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = first.rendered.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		expect(numberField(env.root).value).toBe("0.0000002");
		const reset = env.root.querySelector(".zui-reset") as HTMLElement;
		fire(env, reset, "click");
		expect(numberField(env.root).value).toBe("0.0000001");
	});

	test("numberInput shares protocol bounds and step rules for manual input (F05/S03)", async () => {
		const env = createEnv();
		const huge = `{"v":1,"type":"stack","state":{"n":0},"children":[{"type":"numberInput","label":"数量","bind":"n","min":0,"max":1000000000000,"step":1},{"type":"metric","label":"数量","value":{"expr":"n"}}]}`;
		const copied: string[] = [];
		mount(env, fence(huge), {
			copyText: async text => {
				copied.push(text);
				return true;
			},
		});
		const field = numberField(env.root);
		const error = env.root.querySelector(".zui-control-error") as HTMLElement;
		expect(field.value).toBe("0");
		for (const [draft, shown] of [
			["1", "1"],
			["1000000000000", "1,000,000,000,000"],
		] as const) {
			field.value = draft;
			fire(env, field, "input");
			expect(metricText(env.root)).toBe(shown);
			expect(error.hasAttribute("hidden")).toBe(true);
		}

		// A huge max must not widen the lower-bound or step tolerance.
		field.value = "-100";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("1,000,000,000,000");
		expect(error.hasAttribute("hidden")).toBe(false);
		expect(error.textContent).toContain("不能小于 0");
		expect(field.value).toBe("-100");
		field.value = "1000000000.5";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("1,000,000,000,000");
		expect(error.textContent).toBe("从 0 开始，每次增加 1");

		// Copying and linked metrics keep the last valid value, never the invalid draft.
		const copy = env.root.querySelector(".zui-copy-button") as HTMLElement;
		fire(env, copy, "click");
		await Promise.resolve();
		await Promise.resolve();
		expect(copied.at(-1)).toContain("数量：1,000,000,000,000");
		expect(copied.at(-1)).not.toContain("1000000000.5");
		expect(copied.at(-1)).not.toContain("-100");
	});

	for (const { min, max, step, draft } of [
		{ min: -1e12, max: 1, step: 0.0001, draft: "0.00005" },
		{ min: 0, max: 1e12, step: 0.0002, draft: "999999999999.9999" },
		{ min: 0, max: 1e12, step: 0.0001, draft: "999999999999.99995" },
		{ min: 0, max: 1e12, step: 0.0001, draft: "1000000000000.00005" },
	]) {
		test(`half step ${draft} cannot change the displayed or copied calculation (F05)`, () => {
			const env = createEnv();
			const body = JSON.stringify({
				v: 1,
				type: "stack",
				state: { n: 0 },
				children: [
					{ type: "numberInput", label: "数量", bind: "n", min, max, step },
					{ type: "metric", label: "结果", value: { expr: "n" } },
				],
			});
			const copies: string[] = [];
			mount(env, fence(body), {
				copyText: async text => {
					copies.push(text);
					return true;
				},
			});
			const field = numberField(env.root);
			const copy = env.root.querySelector(".zui-copy-button")!;
			setField(env, field, "1");
			expect(metricText(env.root)).toBe("1");
			fire(env, copy, "click");
			setField(env, field, draft);
			expect(env.root.querySelector(".zui-control-error")!.hasAttribute("hidden")).toBe(false);
			expect(metricText(env.root)).toBe("1");
			fire(env, copy, "click");
			expect(copies).toHaveLength(2);
			expect(copies[0]).toContain("结果：1");
			expect(copies[1]).toBe(copies[0]);
		});
	}

	test("numberInput uses min as the decimal step base and tolerates float noise (F05/S03)", () => {
		const env = createEnv();
		const card = `{"v":1,"type":"stack","state":{"n":0.1},"children":[{"type":"numberInput","label":"小数","bind":"n","min":0.1,"max":10,"step":0.2},{"type":"metric","label":"小数","value":{"expr":"n"}}]}`;
		mount(env, fence(card));
		const field = numberField(env.root);
		const error = env.root.querySelector(".zui-control-error") as HTMLElement;
		expect(field.value).toBe("0.1");
		field.value = "0.3";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.3");
		expect(error.hasAttribute("hidden")).toBe(true);
		field.value = "0.2";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.3");
		expect(error.textContent).toBe("从 0.1 开始，每次增加 0.2");
		field.value = "0.30000000000000004";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("0.3");
		expect(error.hasAttribute("hidden")).toBe(true);
		setField(env, field, ".500000000000000000");
		expect(metricText(env.root)).toBe("0.5");
		expect(error.hasAttribute("hidden")).toBe(true);
	});

	test("tiny round values agree across metrics, text view and copy while 1/0 stays isolated (F06)", async () => {
		const env = createEnv();
		const card = `{"v":1,"type":"grid","state":{"tiny":0.0000005},"children":[
			{"type":"metric","label":"上舍","value":{"expr":"round(0.0000005, 6)"}},
			{"type":"metric","label":"负舍","value":{"expr":"round(-0.0000005, 6)"}},
			{"type":"metric","label":"零","value":{"expr":"round(0.0000001, 2)"}},
			{"type":"metric","label":"变量","value":{"expr":"round(tiny, 6)"}},
			{"type":"metric","label":"失败","value":{"expr":"1 / 0"}},
			{"type":"text","text":"其余内容正常"}
		]}`;
		const copied: string[] = [];
		mount(env, fence(card), {
			copyText: async text => {
				copied.push(text);
				return true;
			},
		});
		const metrics = [...env.root.querySelectorAll(".zui-metric")].map(metric => [
			metric.querySelector(".zui-metric-label")?.textContent,
			metric.querySelector(".zui-metric-number")?.textContent,
		]);
		expect(metrics).toEqual([
			["上舍", "0.000001"],
			["负舍", "-0.000001"],
			["零", "0"],
			["变量", "0.000001"],
			["失败", "暂时无法计算"],
		]);
		expect(env.root.querySelector(".zui-text")?.textContent).toBe("其余内容正常");
		const toggle = env.root.querySelector('[data-zui-action="toggle-text"]') as HTMLElement;
		fire(env, toggle, "click");
		const textView = env.root.querySelector(".zui-text-output") as HTMLElement;
		expect(textView.hasAttribute("hidden")).toBe(false);
		expect(textView.textContent).toContain("上舍：0.000001");
		expect(textView.textContent).toContain("负舍：-0.000001");
		expect(textView.textContent).toContain("零：0");
		expect(textView.textContent).not.toContain("零：-0");
		expect(textView.textContent).toContain("变量：0.000001");
		expect(textView.textContent).toContain("失败：暂时无法计算");
		expect(textView.textContent).toContain("其余内容正常");
		const copy = env.root.querySelector(".zui-copy-button") as HTMLElement;
		fire(env, copy, "click");
		await Promise.resolve();
		await Promise.resolve();
		expect(copied).toHaveLength(1);
		expect(copied[0]).toBe(textView.textContent);
	});

	test("tracks active interaction so host renders can be deferred without losing drags", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		const card = env.root.querySelector("[data-zui-card]") as HTMLElement;
		expect(isIntelligentUiInteracting()).toBe(false);
		fire(env, card, "pointerdown");
		expect(isIntelligentUiInteracting()).toBe(true);
		fire(env, card, "pointerup");
		expect(isIntelligentUiInteracting()).toBe(false);

		fire(env, numberField(env.root), "focus");
		expect(isIntelligentUiInteracting()).toBe(true);
		fire(env, numberField(env.root), "blur");
		expect(isIntelligentUiInteracting()).toBe(false);

		fire(env, select(env.root), "opening");
		expect(isIntelligentUiInteracting()).toBe(true);
		fire(env, select(env.root), "closed");
		expect(isIntelligentUiInteracting()).toBe(false);

		const menu = env.root.querySelector("details.zui-menu") as HTMLElement;
		menu.setAttribute("open", "");
		fire(env, menu, "toggle");
		expect(isIntelligentUiInteracting()).toBe(true);
		menu.removeAttribute("open");
		fire(env, menu, "toggle");
		expect(isIntelligentUiInteracting()).toBe(false);
	});

	test("releasing a pointer outside the card clears interaction and runs a deferred render", () => {
		const env = createEnv();
		let deferred = false;
		const notifications: boolean[] = [];
		let executions = 0;
		const render = () => {
			if (isIntelligentUiInteracting()) {
				deferred = true;
				return;
			}
			executions++;
		};
		mount(env, fence(sampleA), {
			onInteractionChange: () => {
				notifications.push(isIntelligentUiInteracting());
				if (deferred && !isIntelligentUiInteracting()) {
					deferred = false;
					executions++;
				}
			},
		});
		render();
		expect(executions).toBe(1);

		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		const outside = env.document.createElement("div");
		env.root.append(outside);

		firePointer(env, title, "pointerdown", 1);
		expect(isIntelligentUiInteracting()).toBe(true);
		render();
		expect(deferred).toBe(true);
		expect(executions).toBe(1);

		firePointer(env, outside, "pointerup", 1);
		expect(isIntelligentUiInteracting()).toBe(false);
		expect(notifications).toEqual([true, false]);
		expect(deferred).toBe(false);
		expect(executions).toBe(2);

		// Pressing and releasing an outside sibling never registers interaction.
		firePointer(env, outside, "pointerdown", 2);
		expect(isIntelligentUiInteracting()).toBe(false);
		firePointer(env, outside, "pointerup", 2);
		expect(isIntelligentUiInteracting()).toBe(false);
		expect(notifications).toEqual([true, false]);
	});

	for (const scenario of ["same mount", "sibling", "replacement", "active mount"]) {
		test(`interaction transitions survive remounting a card with ${scenario} (N03)`, () => {
			const env = createEnv();
			const changes: boolean[] = [];
			const onInteractionChange = () => changes.push(isIntelligentUiInteracting());
			const sibling = scenario === "sibling" ? "\n" + fence(sampleSort) : "";
			const { registry } = mount(env, fence(numberCard) + sibling, { onInteractionChange });
			const first = numberField(env.root);
			firePointer(env, first, "pointerdown", 71);
			if (scenario !== "active mount") firePointer(env, first, "pointerup", 71);
			const next = fence(numberCard.replace("1000", "2000")) + sibling;
			if (scenario === "replacement") {
				disposeIntelligentUiWithin(env.root);
				mount(env, next, { onInteractionChange });
			} else {
				const changed = renderText(next, defaultScope).mountBlocks[0]!;
				registry.set(changed.key, changed);
				env.root.querySelector("[data-zui-mount]")!.setAttribute("data-zui-sig", changed.sig);
				hydrateIntelligentUi(env.root, {
					doc: env.document,
					store: env.store,
					resolve: key => registry.get(key),
					onInteractionChange,
				});
			}
			const second = numberField(env.root);
			expect(second.value).toBe("2000");
			expect(changes).toEqual([true, false]);
			firePointer(env, second, "pointerdown", 72);
			firePointer(env, env.document.body, "pointerup", 72);
			disposeIntelligentUiWithin(env.root);
			expect(changes).toEqual([true, false, true, false]);
		});
	}

	test("a same-key replacement before the removal observer fires keeps new edits live (N03)", async () => {
		const env = createEnv();
		const changes: boolean[] = [];
		const onInteractionChange = () => changes.push(isIntelligentUiInteracting());
		const multi = mountIndependentCards(env, 1, env.store);
		const first = numberField(env.root);
		setField(env, first, "42");
		env.root.innerHTML = multi.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => multi.registry.get(key),
			onInteractionChange,
			pruneStore: true,
		});
		await Bun.sleep(0);
		const replacement = numberField(env.root);
		expect(replacement.value).toBe("42");
		fire(env, replacement, "focus");
		setField(env, replacement, "43");
		multi.hydrate();
		expect(replacement.isConnected).toBe(true);
		expect(numberField(env.root).value).toBe("43");
		fire(env, replacement, "blur");
		expect(changes).toEqual([true, false]);
	});

	test("a full render in another document leaves the first page's controls live", () => {
		const env = createEnv();
		mountIndependentCards(env, 1, env.store);
		const field = numberField(env.root);
		const other = createEnv();
		mountIndependentCards(other, 1, other.store);
		setField(env, field, "42");
		expect(metricText(env.root)).toBe("42");
		expect(metricText(other.root)).toBe("1,000");
	});

	test("two pointers keep interaction active until the last one releases", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		const outside = env.document.createElement("div");
		env.root.append(outside);

		firePointer(env, title, "pointerdown", 11);
		firePointer(env, title, "pointerdown", 12);
		expect(isIntelligentUiInteracting()).toBe(true);
		firePointer(env, outside, "pointerup", 11);
		expect(isIntelligentUiInteracting()).toBe(true);
		firePointer(env, title, "pointerup", 12);
		expect(isIntelligentUiInteracting()).toBe(false);

		// Release order does not matter, and cancel/lost capture also clear their pointer.
		firePointer(env, title, "pointerdown", 21);
		firePointer(env, title, "pointerdown", 22);
		firePointer(env, title, "pointerup", 22);
		expect(isIntelligentUiInteracting()).toBe(true);
		firePointer(env, outside, "pointerup", 21);
		expect(isIntelligentUiInteracting()).toBe(false);

		firePointer(env, title, "pointerdown", 31);
		firePointer(env, outside, "pointercancel", 31);
		expect(isIntelligentUiInteracting()).toBe(false);

		firePointer(env, title, "pointerdown", 41);
		firePointer(env, title, "lostpointercapture", 41);
		expect(isIntelligentUiInteracting()).toBe(false);
	});

	test("menu outside click closes the current menu on capture while preserving edits and drafts", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		const menu = env.root.querySelector("details.zui-menu") as HTMLElement;
		const field = numberField(env.root);
		const rawButton = env.root.querySelector('[data-zui-action="toggle-raw"]') as HTMLButtonElement;
		const outside = env.document.createElement("div");
		env.root.append(outside);

		field.value = "0.03";
		fire(env, field, "input");
		fire(env, field, "focus");
		menu.setAttribute("open", "");
		fire(env, menu, "toggle");
		expect(isIntelligentUiInteracting()).toBe(true);

		// Clicking the card title must close the menu (the card still stops host bubbling).
		fire(env, title, "click");
		expect(menu.hasAttribute("open")).toBe(false);
		// Editing is an independent reason and the draft is untouched.
		expect(isIntelligentUiInteracting()).toBe(true);
		expect(field.value).toBe("0.03");
		expect(metricText(env.root)).toBe("30");
		fire(env, field, "blur");
		expect(isIntelligentUiInteracting()).toBe(false);

		// A menu item still runs its action and closes the menu.
		menu.setAttribute("open", "");
		fire(env, menu, "toggle");
		fire(env, rawButton, "click");
		expect(menu.hasAttribute("open")).toBe(false);
		expect(isIntelligentUiInteracting()).toBe(false);
		expect((env.root.querySelector(".zui-raw-text") as HTMLElement).hasAttribute("hidden")).toBe(false);

		// Blank workspace click and Escape both end menu interaction.
		menu.setAttribute("open", "");
		fire(env, menu, "toggle");
		fire(env, outside, "click");
		expect(menu.hasAttribute("open")).toBe(false);
		expect(isIntelligentUiInteracting()).toBe(false);

		menu.setAttribute("open", "");
		fire(env, menu, "toggle");
		fireKey(env, title, "Escape");
		expect(menu.hasAttribute("open")).toBe(false);
		expect(isIntelligentUiInteracting()).toBe(false);
	});

	test("menu outside click on another card closes the open menu", () => {
		const env = createEnv();
		mount(env, `${fence(sampleA)}\n\n${fence(sampleA)}`);
		const menus = [...env.root.querySelectorAll<HTMLElement>("details.zui-menu")];
		const titles = [...env.root.querySelectorAll<HTMLElement>(".zui-card-title")];
		expect(menus).toHaveLength(2);
		menus[0]!.setAttribute("open", "");
		fire(env, menus[0]!, "toggle");
		expect(isIntelligentUiInteracting()).toBe(true);
		fire(env, titles[1]!, "click");
		expect(menus[0]!.hasAttribute("open")).toBe(false);
		expect(isIntelligentUiInteracting()).toBe(false);
	});

	test("window blur releases pointers without discarding drafts", () => {
		const env = createEnv();
		mount(env, fence(sampleA));
		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		const field = numberField(env.root);
		field.value = "0.03";
		fire(env, field, "input");
		expect(metricText(env.root)).toBe("30");

		firePointer(env, title, "pointerdown", 7);
		expect(isIntelligentUiInteracting()).toBe(true);
		env.window.dispatchEvent(new env.window.Event("blur"));
		expect(isIntelligentUiInteracting()).toBe(false);
		expect(field.value).toBe("0.03");
		expect(metricText(env.root)).toBe("30");
	});

	test("destroying or removing a mounted card clears interaction and releases document listeners", async () => {
		const env = createEnv();
		let notifications = 0;
		const callback = () => {
			notifications++;
		};
		mount(env, fence(sampleA), { onInteractionChange: callback });
		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		const outside = env.document.createElement("div");
		env.root.append(outside);
		firePointer(env, title, "pointerdown", 51);
		expect(isIntelligentUiInteracting()).toBe(true);
		disposeAllIntelligentUi();
		expect(isIntelligentUiInteracting()).toBe(false);
		const settled = notifications;
		firePointer(env, outside, "pointerup", 51);
		fire(env, outside, "click");
		expect(notifications).toBe(settled);

		// Unmounting the node directly also releases the interaction.
		mount(env, fence(sampleA), { onInteractionChange: callback, scope: { entryId: "removed" } });
		const removedTitle = env.root.querySelector(".zui-card-title") as HTMLElement;
		firePointer(env, removedTitle, "pointerdown", 52);
		expect(isIntelligentUiInteracting()).toBe(true);
		env.root.querySelector("[data-zui-card]")!.remove();
		await Bun.sleep(0);
		expect(isIntelligentUiInteracting()).toBe(false);
		expect(intelligentUiActiveInstanceCount()).toBe(0);
	});

	test("a page shares removal observation until the last live card is gone", async () => {
		const env = createEnv();
		const prototype = env.document.defaultView!.MutationObserver.prototype;
		const observe = spyOn(prototype, "observe");
		const disconnect = spyOn(prototype, "disconnect");
		try {
			const changes: boolean[] = [];
			mount(env, fence(numberCard) + "\n" + fence(numberCard), {
				onInteractionChange: () => changes.push(isIntelligentUiInteracting()),
			});
			expect(observe).toHaveBeenCalledTimes(1);
			const [first, second] = multiFields(env.root);
			firePointer(env, first!, "pointerdown", 91);
			firePointer(env, second!, "pointerdown", 92);
			first!.closest("[data-zui-mount]")!.remove();
			await Bun.sleep(0);
			expect(intelligentUiActiveInstanceCount()).toBe(1);
			expect(changes).toEqual([true]);
			expect(disconnect).not.toHaveBeenCalled();
			env.root.replaceChildren();
			await Bun.sleep(0);
			expect(intelligentUiActiveInstanceCount()).toBe(0);
			expect(changes).toEqual([true, false]);
			expect(disconnect).toHaveBeenCalledTimes(1);
		} finally {
			observe.mockRestore();
			disconnect.mockRestore();
		}
	});

	test("tabs and table sort keep state across a DOM rebuild and reset restores defaults", () => {
		const env = createEnv();
		const first = mount(env, fence(sampleTabs));
		const tabBar = env.root.querySelector("md-tabs") as HTMLElement & { activeTabIndex?: number };
		const panels = [...env.root.querySelectorAll<HTMLElement>(".zui-tabpanel")];
		expect(panels).toHaveLength(2);
		expect(panels[0]!.hasAttribute("hidden")).toBe(false);
		expect(panels[1]!.hasAttribute("hidden")).toBe(true);
		tabBar.activeTabIndex = 1;
		fire(env, tabBar, "change");
		expect(panels[0]!.hasAttribute("hidden")).toBe(true);
		expect(panels[1]!.hasAttribute("hidden")).toBe(false);

		// Simulate a host rebuild: dispose old nodes, re-render the same HTML.
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = first.rendered.html;
		const registry = first.registry;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => registry.get(key),
			pruneStore: true,
		});
		const restoredPanels = [...env.root.querySelectorAll<HTMLElement>(".zui-tabpanel")];
		expect(restoredPanels[0]!.hasAttribute("hidden")).toBe(true);
		expect(restoredPanels[1]!.hasAttribute("hidden")).toBe(false);
		expect((env.root.querySelector("md-tabs") as HTMLElement & { activeTabIndex?: number }).activeTabIndex).toBe(1);

		const reset = env.root.querySelector(".zui-reset") as HTMLElement;
		fire(env, reset, "click");
		expect([...env.root.querySelectorAll<HTMLElement>(".zui-tabpanel")][1]!.hasAttribute("hidden")).toBe(true);
	});

	test("table headers cycle ascending, descending and original with aria-sort", () => {
		const env = createEnv();
		mount(env, fence(sampleSort));
		const buttons = [...env.root.querySelectorAll<HTMLButtonElement>(".zui-sort-button")];
		expect(buttons).toHaveLength(2);
		const valueButton = buttons[1]!;
		const headers = [...env.root.querySelectorAll<HTMLElement>("th")];
		const values = () =>
			[...env.root.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]!.textContent);
		const firstColumn = () =>
			[...env.root.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[0]!.textContent);
		expect(values()).toEqual(["2", "10", "1"]);

		fire(env, valueButton, "click");
		expect(values()).toEqual(["1", "2", "10"]);
		expect(firstColumn()).toEqual(["丙", "甲", "乙"]);
		expect(headers[1]!.getAttribute("aria-sort")).toBe("ascending");
		expect(headers[0]!.getAttribute("aria-sort")).toBe("none");

		fire(env, valueButton, "click");
		expect(values()).toEqual(["10", "2", "1"]);
		expect(headers[1]!.getAttribute("aria-sort")).toBe("descending");

		fire(env, valueButton, "click");
		expect(values()).toEqual(["2", "10", "1"]);
		expect(headers[1]!.getAttribute("aria-sort")).toBe("none");

		// Equal values keep their original order in both directions.
		const equal = `{"v":1,"type":"table","columns":["组","值"],"rows":[["a",1],["b",2],["c",3]]}`;
		mount(env, fence(equal), { scope: { entryId: "equal" } });
		const sortButtons = [...env.root.querySelectorAll<HTMLButtonElement>(".zui-sort-button")];
		const firstColButton = sortButtons[0]!;
		fire(env, firstColButton, "click");
		fire(env, firstColButton, "click");
		expect(
			[...env.root.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]!.textContent),
		).toEqual(["3", "2", "1"]);
		fire(env, firstColButton, "click");
		expect(
			[...env.root.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]!.textContent),
		).toEqual(["1", "2", "3"]);
	});

	test("two cards with the same variable names stay isolated and survive a rebuild", () => {
		const env = createEnv();
		const text = `${fence(sampleA)}\n中间文字\n\n${fence(sampleA)}`;
		const { rendered, registry } = mount(env, text);
		expect(rendered.mountBlocks).toHaveLength(2);
		const cards = env.root.querySelectorAll("[data-zui-card]");
		expect(cards).toHaveLength(2);
		const sliders = [...env.root.querySelectorAll("md-slider")] as (HTMLElement & { value?: number })[];
		sliders[0]!.value = 5000;
		fire(env, sliders[0]!, "input");
		const metrics = [...env.root.querySelectorAll(".zui-metric-number")].map(node => node.textContent);
		expect(metrics).toEqual(["100", "20"]);
		expect(env.store.size).toBe(2);

		// Rebuild: dispose old DOM, render again and hydrate from the store.
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = rendered.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => registry.get(key),
			pruneStore: true,
		});
		const rebuiltCards = env.root.querySelectorAll("[data-zui-card]");
		expect(rebuiltCards).toHaveLength(2);
		const rebuiltMetrics = [...env.root.querySelectorAll(".zui-metric-number")].map(node => node.textContent);
		expect(rebuiltMetrics).toEqual(["100", "20"]);
		expect((env.root.querySelector("md-slider") as HTMLElement & { value?: number }).value).toBe(5000);
	});

	test("same key with changed card content destroys the old instance and resets state", () => {
		const env = createEnv();
		const first = mount(env, fence(sampleA));
		const sliderEl = slider(env.root);
		sliderEl.value = 5000;
		fire(env, sliderEl, "input");
		expect(metricText(env.root)).toBe("100");
		const firstKey = first.rendered.mountBlocks[0]!.key;

		const changed = sampleA.replace("月费用试算", "月费用试算（新）").replace('"requests": 1000', '"requests": 2000');
		disposeIntelligentUiWithin(env.root);
		const second = mount(env, fence(changed));
		expect(second.rendered.mountBlocks[0]!.key).toBe(firstKey);
		expect(second.rendered.mountBlocks[0]!.sig).not.toBe(first.rendered.mountBlocks[0]!.sig);
		expect(metricText(env.root)).toBe("40");
		expect(env.root.querySelector(".zui-card-title")?.textContent).toBe("月费用试算（新）");
	});

	test("removing a card releases its listeners and pruning clears old sessions", () => {
		const env = createEnv();
		const { rendered } = mount(env, fence(sampleA));
		const field = numberField(env.root);
		const cardRoot = env.root.querySelector("[data-zui-card]")!;
		const block = rendered.mountBlocks[0]!;
		field.value = "0.05";
		fire(env, field, "input");
		expect(metricText(cardRoot)).toBe("50");
		disposeIntelligentUiWithin(env.root);
		expect(isIntelligentUiInteracting()).toBe(false);
		// Detached controls no longer respond.
		field.value = "0.09";
		fire(env, field, "input");
		const saved = env.store.stateFor(block.key, block.sig, () => {
			throw new Error("must keep stored state");
		});
		expect(saved.values.price).toBe(0.05);
		expect(metricText(cardRoot)).toBe("50");

		// A new render that no longer contains the card prunes its stored state.
		env.root.innerHTML = renderText("no cards here", defaultScope).html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: () => undefined,
			pruneStore: true,
		});
		expect(env.store.size).toBe(0);
	});

	test("the store is bounded and evicts the oldest card", () => {
		const store = new IntelligentUiStore(2);
		const card = parseUiCard(sampleA);
		if (!card.ok) throw new Error("fixture invalid");
		const initial = () => createInitialState(card.card, false);
		store.stateFor("a", "s1", initial);
		store.stateFor("b", "s1", initial);
		store.stateFor("c", "s1", initial);
		expect(store.size).toBe(2);
		expect(store.has("a")).toBe(false);
		expect(store.has("c")).toBe(true);
	});

	test("plain mode and the local text toggle keep the result readable", async () => {
		const env = createEnv();
		mount(env, fence(sampleA), { plainMode: true });
		const body = env.root.querySelector(".zui-card-body") as HTMLElement;
		const textView = env.root.querySelector(".zui-text-output") as HTMLElement;
		expect(body.hasAttribute("hidden")).toBe(true);
		expect(textView.hasAttribute("hidden")).toBe(false);
		expect(textView.textContent).toContain("预计费用：20 USD");
		expect(env.root.querySelector('[data-zui-action="toggle-text"]')).toBeNull();

		disposeAllIntelligentUi();
		const copied: string[] = [];
		mount(env, fence(sampleA), {
			scope: { entryId: "copy" },
			copyText: async text => {
				copied.push(text);
				return true;
			},
		});
		const sliderEl = slider(env.root);
		sliderEl.value = 5000;
		fire(env, sliderEl, "input");
		const toggle = env.root.querySelector('[data-zui-action="toggle-text"]') as HTMLButtonElement;
		fire(env, toggle, "click");
		expect(env.root.querySelector(".zui-card-body")!.hasAttribute("hidden")).toBe(true);
		expect(env.root.querySelector(".zui-text-output")!.textContent).toContain("预计费用：100 USD");
		fire(env, toggle, "click");
		expect(env.root.querySelector(".zui-card-body")!.hasAttribute("hidden")).toBe(false);

		const copy = env.root.querySelector(".zui-copy-button") as HTMLElement;
		fire(env, copy, "click");
		await Promise.resolve();
		await Promise.resolve();
		expect(copied).toHaveLength(1);
		expect(copied[0]).toContain("预计费用：100 USD");
		expect(copied[0]).toContain("每月请求次数：5,000");
	});

	test("raw source view is readable and model strings never become DOM elements", () => {
		const env = createEnv();
		const hostile = `{"v":1,"type":"stack","title":"<img src=x onerror=alert(1)>","children":[{"type":"text","text":"</div><script>alert(1)</script>"}]}`;
		mount(env, fence(hostile), { scope: { entryId: "hostile" } });
		expect(env.root.querySelector("img")).toBeNull();
		expect(env.root.querySelector("script")).toBeNull();
		const title = env.root.querySelector(".zui-card-title") as HTMLElement;
		expect(title.textContent).toBe("<img src=x onerror=alert(1)>");
		expect(env.root.querySelector(".zui-text")?.textContent).toBe("</div><script>alert(1)</script>");

		const rawButton = env.root.querySelector('[data-zui-action="toggle-raw"]') as HTMLButtonElement;
		fire(env, rawButton, "click");
		const raw = env.root.querySelector(".zui-raw-text") as HTMLElement;
		expect(raw.hasAttribute("hidden")).toBe(false);
		expect(raw.textContent).toContain('"type":"stack"');
		expect(raw.textContent).toContain("```z9t-ui");

		// Invalid raw content is shown as text, not parsed as HTML.
		const bad = `前文\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"<img src=x onerror=alert(1)>"\n\`\`\`\n`;
		disposeIntelligentUiWithin(env.root);
		const rendered = renderText(bad, { ...defaultScope, entryId: "bad" });
		env.root.innerHTML = rendered.html;
		const registry = new Map(rendered.mountBlocks.map(block => [block.key, block]));
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => registry.get(key),
		});
		expect(env.root.querySelector("img")).toBeNull();
		expect(env.root.querySelector(".zui-invalid-message")?.textContent).toContain("无法显示");
		expect(env.root.querySelector(".zui-invalid .zui-raw-text")?.textContent).toContain("<img src=x");
	});

	test("a missing block offers no empty source or copy action and recovers when rehydrated", () => {
		const env = createEnv();
		const entry = renderArticle(env, fence(numberCard), defaultScope);
		env.root.append(entry.article);
		const options = { doc: env.document, store: env.store };
		hydrateIntelligentUi(env.root, { ...options, resolve: () => undefined });
		expect(env.root.querySelector('[role="alert"]')?.textContent).toContain("刷新");
		expect(env.root.querySelectorAll("details, .zui-copy-raw")).toHaveLength(0);
		hydrateIntelligentUi(env.root, { ...options, resolve: key => entry.registry.get(key) });
		expect(metricText(env.root)).toBe("1,000");
		expect(env.root.querySelector(".zui-invalid-message")).toBeNull();
	});

	test("a card render failure stays inside its own error boundary", () => {
		const env = createEnv();
		const sorted = `{"v":1,"type":"table","columns":["a"],"rows":[[1]]}`;
		const rendered = renderText(
			`${fence(sampleA)}\n${fence(sorted)}`,
			{ ...defaultScope, entryId: "boundary" },
		);
		env.root.innerHTML = rendered.html;
		const registry = new Map(rendered.mountBlocks.map(block => [block.key, block]));
		const first = rendered.mountBlocks[0]!;
		const broken = Object.defineProperty({}, "type", {
			get() {
				throw new Error("boom");
			},
		});
		registry.set(first.key, { ...first, card: broken as unknown as NonNullable<MountBlock["card"]> });
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => registry.get(key),
		});
		const messages = [...env.root.querySelectorAll(".zui-invalid-message")].map(node => node.textContent);
		expect(messages).toContain("卡片显示失败，可查看原文。");
		// The sibling valid card still mounted.
		expect(env.root.querySelectorAll("[data-zui-card]")).toHaveLength(1);
	});

	test("streaming patches keep mounted card nodes in place and reset only replaced cards", () => {
		const env = createEnv();
		const scope = { ...defaultScope, entryId: "patch-entry" };
		const articleFor = (text: string) => {
			const rendered = renderText(text, scope);
			const holder = env.document.createElement("div");
			holder.innerHTML = `<article data-entry-id="${scope.entryId}" class="entry role-assistant">${rendered.html}<div class="entry-actions"></div></article>`;
			return {
				article: holder.firstElementChild as HTMLElement,
				rendered,
				registry: new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block])),
			};
		};
		const intro = "引言。\n\n";
		const first = articleFor(`${intro}${fence(sampleA)}`);
		env.root.append(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const originalCard = env.root.querySelector("[data-zui-card]") as HTMLElement;
		const sliderEl = slider(env.root);
		sliderEl.value = 5000;
		fire(env, sliderEl, "input");
		expect(metricText(env.root)).toBe("100");

		// Append text after the finished card: the answer container and card node stay in place.
		const second = articleFor(`${intro}${fence(sampleA)}\n后续文本继续增长。`);
		const answer = patchAnswerEntry(first.article, second.article, env.store);
		expect(answer).toBeDefined();
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => second.registry.get(key) ?? first.registry.get(key),
		});
		expect(env.root.querySelector("[data-zui-card]")).toBe(originalCard);
		expect(slider(env.root).value).toBe(5000);
		expect(metricText(env.root)).toBe("100");
		expect(answer!.textContent).toContain("后续文本继续增长");

		// A genuinely changed block at the same key destroys the old instance.
		const changed = sampleA.replace("月费用试算", "月费用试算（替换）").replace('"requests": 1000', '"requests": 2000');
		const third = articleFor(`${intro}${fence(changed)}`);
		patchAnswerEntry(first.article, third.article, env.store);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => third.registry.get(key) ?? first.registry.get(key),
		});
		const replacedCard = env.root.querySelector("[data-zui-card]") as HTMLElement;
		expect(replacedCard).not.toBe(originalCard);
		expect(replacedCard.querySelector(".zui-card-title")?.textContent).toBe("月费用试算（替换）");
		expect(metricText(env.root)).toBe("40");

		// Switching to a plain Markdown answer has no answer container: caller replaces the entry.
		const plain = articleFor("只有普通文字。");
		expect(patchAnswerEntry(first.article, plain.article, env.store)).toBeUndefined();
	});

	test("charts, collapse and nested titles render controlled SVG without NaN", () => {
		const env = createEnv();
		const charts = `{
  "v": 1,
  "type": "grid",
  "children": [
    { "type": "barChart", "unit": "件", "data": [["正", 5], ["负", -3], ["零", 0]] },
    { "type": "lineChart", "data": [["单点", 0]] },
    { "type": "lineChart", "data": [["甲", 5], ["乙", 5], ["丙", 5]] },
    { "type": "pieChart", "data": [["甲", 30], ["乙", 10]] },
    { "type": "collapse", "title": "说明", "children": [{ "type": "text", "text": "隐藏内容" }] },
    { "type": "text", "title": "小标题", "text": "正文" }
  ]
}`;
		mount(env, fence(charts));
		expect(env.root.querySelectorAll(".zui-bar-row")).toHaveLength(3);
		expect(env.root.querySelector(".zui-bar-positive")).not.toBeNull();
		expect(env.root.querySelector(".zui-bar-negative")).not.toBeNull();
		expect(env.root.querySelector(".zui-bar-zero")).not.toBeNull();
		expect(env.root.querySelector(".zui-bar-row")?.textContent).toContain("正");
		expect(env.root.querySelectorAll(".zui-bar-value")[2]?.textContent).toBe("0 件");
		expect(env.root.querySelectorAll(".zui-line-point")).toHaveLength(4);
		expect(env.root.querySelectorAll(".zui-data-table")).toHaveLength(4);
		const legend = [...env.root.querySelectorAll(".zui-legend-item")].map(item => item.textContent);
		expect(legend).toHaveLength(2);
		expect(legend[0]).toContain("甲");
		expect(legend[0]).toContain("75%");
		expect(legend[1]).toContain("25%");
		expect(env.root.querySelector(".zui-chart-total")?.textContent).toBe("合计：40");
		const details = env.root.querySelector(".zui-collapse") as HTMLElement;
		expect(details.hasAttribute("open")).toBe(false);
		expect(details.querySelector("summary")?.textContent).toBe("说明");
		expect(details.querySelector(".zui-text")?.textContent).toBe("隐藏内容");
		expect(env.root.querySelector(".zui-node-title")?.textContent).toBe("小标题");
		const html = env.root.innerHTML;
		expect(html).not.toContain("NaN");
		expect(html).not.toContain("Infinity");
		expect(env.root.querySelectorAll("svg *").length).toBeGreaterThan(0);
	});

	test("50 session switches and 100 cumulative updates stay bounded without leaking instances", () => {
		const env = createEnv();
		// 50 session switches: each switch drops the previous session's state.
		for (let index = 0; index < 50; index++) {
			disposeIntelligentUiWithin(env.root);
			const scope = { ...defaultScope, sessionId: `stress-${index}`, entryId: `entry-${index}` };
			const rendered = renderText(fence(sampleA), scope);
			env.root.innerHTML = rendered.html;
			const registry = new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block]));
			hydrateIntelligentUi(env.root, {
				doc: env.document,
				store: env.store,
				resolve: key => registry.get(key),
				pruneStore: true,
			});
			const sliderEl = slider(env.root);
			sliderEl.value = 5000;
			fire(env, sliderEl, "input");
			expect(metricText(env.root)).toBe("100");
			expect(env.store.size).toBe(1);
			expect(intelligentUiActiveInstanceCount()).toBe(1);
		}
		// Removing the card releases the live instance and its stored state.
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = renderText("普通回答", { ...defaultScope, sessionId: "stress-end" }).html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: () => undefined,
			pruneStore: true,
		});
		expect(env.store.size).toBe(0);
		expect(intelligentUiActiveInstanceCount()).toBe(0);

		// 100 cumulative streaming snapshots reuse the same card node and compute once per change.
		const scope = { ...defaultScope, entryId: "stress-updates" };
		let text = `引言。\n\n${fence(sampleA)}`;
		const buildArticle = (source: string) => {
			const rendered = renderText(source, scope);
			const holder = env.document.createElement("div");
			holder.innerHTML = `<article data-entry-id="${scope.entryId}" class="entry role-assistant">${rendered.html}<div class="entry-actions"></div></article>`;
			return {
				article: holder.firstElementChild as HTMLElement,
				registry: new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block])),
			};
		};
		const first = buildArticle(text);
		env.root.replaceChildren(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const cardNode = env.root.querySelector("[data-zui-card]")!;
		const sliderEl = slider(env.root);
		sliderEl.value = 5000;
		fire(env, sliderEl, "input");
		expect(metricText(env.root)).toBe("100");
		const currentArticle = first.article;
		for (let index = 0; index < 100; index++) {
			text += `第${index}段。`;
			const next = buildArticle(text);
			const answer = patchAnswerEntry(currentArticle, next.article, env.store);
			expect(answer).toBeDefined();
			hydrateIntelligentUi(answer!, {
				doc: env.document,
				store: env.store,
				resolve: key => next.registry.get(key) ?? first.registry.get(key),
			});
			expect(env.root.querySelector("[data-zui-card]")).toBe(cardNode);
		}
		expect(metricText(env.root)).toBe("100");
		expect(slider(env.root).value).toBe(5000);
		slider(env.root).value = 4000;
		fire(env, slider(env.root), "input");
		expect(metricText(env.root)).toBe("80");
		expect(intelligentUiActiveInstanceCount()).toBe(1);
		disposeAllIntelligentUi();
		env.store.clear();
		expect(intelligentUiActiveInstanceCount()).toBe(0);
	});

	test("multiple tab groups keep independent structural state across rebuild, focus and reset (F03)", () => {
		const env = createEnv();
		const multiTabs = `{
  "v": 1, "type": "stack", "title": "多组标签",
  "children": [
    { "type": "tabs", "tabs": [
      { "label": "共享", "children": [
        { "type": "tabs", "tabs": [
          { "label": "甲", "children": [{ "type": "text", "text": "内层一" }] },
          { "label": "共享", "children": [{ "type": "text", "text": "内层二" }] },
          { "label": "第三", "children": [{ "type": "text", "text": "内层三" }] }
        ] }
      ] },
      { "label": "乙", "children": [{ "type": "text", "text": "外层乙" }] }
    ] },
    { "type": "tabs", "tabs": [
      { "label": "共享", "children": [{ "type": "text", "text": "第二组一" }] },
      { "label": "第二", "children": [{ "type": "text", "text": "第二组二" }] }
    ] }
  ]
}`;
		const first = mount(env, fence(multiTabs));
		const bars = () => [...env.root.querySelectorAll<HTMLElement>("md-tabs")];
		const groupPanels = (bar: HTMLElement) =>
			[...(bar.parentElement as HTMLElement).children].filter(child =>
				child.classList.contains("zui-tabpanel"),
			) as HTMLElement[];
		const activeIndexes = () =>
			bars().map(bar => (bar as HTMLElement & { activeTabIndex?: number }).activeTabIndex);
		const activate = (bar: HTMLElement, index: number) => {
			(bar as HTMLElement & { activeTabIndex?: number }).activeTabIndex = index;
			fire(env, bar, "change");
		};
		expect(bars()).toHaveLength(3);
		expect(bars().map(bar => groupPanels(bar).length)).toEqual([2, 3, 2]);

		activate(bars()[0]!, 1);
		activate(bars()[2]!, 1);
		activate(bars()[1]!, 2);
		// A stored out-of-range index for this group is ignored and cannot affect other groups.
		activate(bars()[1]!, 99);

		const assertTabs = (expected: number[]) => {
			const currentBars = bars();
			expect(activeIndexes()).toEqual(expected);
			const ids: string[] = [];
			for (const [index, bar] of currentBars.entries()) {
				const panels = groupPanels(bar);
				const tabs = [...bar.querySelectorAll<HTMLElement>("md-secondary-tab")];
				expect(tabs).toHaveLength(panels.length);
				for (const [panelIndex, panel] of panels.entries()) {
					expect(panel.hasAttribute("hidden")).toBe(panelIndex !== expected[index]);
					const tab = tabs[panelIndex]!;
					expect(tab.id.length).toBeGreaterThan(0);
					expect(panel.id.length).toBeGreaterThan(0);
					expect(tab.getAttribute("aria-controls")).toBe(panel.id);
					expect(panel.getAttribute("role")).toBe("tabpanel");
					expect(panel.getAttribute("aria-labelledby")).toBe(tab.id);
					ids.push(tab.id, panel.id);
				}
			}
			expect(new Set(ids).size).toBe(ids.length);
		};
		assertTabs([1, 2, 1]);
		const visibleText = (barIndex: number) => {
			const panels = groupPanels(bars()[barIndex]!);
			const expected = [1, 2, 1][barIndex]!;
			return panels[expected]!.textContent ?? "";
		};
		expect(visibleText(0)).toBe("外层乙");
		expect(visibleText(1)).toBe("内层三");
		expect(visibleText(2)).toBe("第二组二");

		// Keyboard focus restoration targets the selected tab after rebuilding the page.
		const selectedSecondTab = [...bars()[2]!.querySelectorAll<HTMLElement>("md-secondary-tab")][1]!;
		const restoreActive = setActiveElement(env.document, selectedSecondTab);
		const focusSnapshot = captureIntelligentUiFocus(env.document, env.root);
		restoreActive();
		expect(focusSnapshot).toBeDefined();

		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = first.rendered.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		assertTabs([1, 2, 1]);
		const rebuiltSecondTab = [...bars()[2]!.querySelectorAll<HTMLElement>("md-secondary-tab")][1]!;
		let focusedTarget: Element | undefined;
		(rebuiltSecondTab as HTMLElement & { focus: (options?: unknown) => void }).focus = () => {
			focusedTarget = rebuiltSecondTab;
		};
		restoreIntelligentUiFocus(env.document, env.root, focusSnapshot);
		expect(focusedTarget).toBe(rebuiltSecondTab);

		const reset = env.root.querySelector(".zui-reset") as HTMLElement;
		fire(env, reset, "click");
		assertTabs([0, 0, 0]);
		expect(groupPanels(bars()[1]!)[0]!.textContent).toBe("内层一");
		expect(groupPanels(bars()[2]!)[0]!.textContent).toBe("第二组一");

		// The rebuilt group handlers still only update their own group.
		activate(bars()[0]!, 1);
		expect(activeIndexes()).toEqual([1, 0, 0]);
		expect(groupPanels(bars()[0]!)[1]!.hasAttribute("hidden")).toBe(false);
		expect(groupPanels(bars()[2]!)[0]!.hasAttribute("hidden")).toBe(false);
	});

	test("patch refresh keeps card state through 100 trailing appends and identical snapshots (F10)", () => {
		const env = createEnv();
		const scope: AnswerScope = { ...defaultScope, entryId: "f10-append" };
		const first = renderArticle(env, fence(numberCard), scope);
		env.root.append(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const key = first.mountBlocks[0]!.key;
		const initialField = numberField(env.root);
		setField(env, initialField, "42");
		expect(metricText(env.root)).toBe("42");
		const cardNode = env.root.querySelector("[data-zui-card]") as HTMLElement;
		let current = first.article;
		let text = fence(numberCard);
		for (let index = 0; index < 100; index++) {
			text += `后续第${index}段。`;
			current = updateArticleEntry(env, current, text, scope, first.registry, true);
			expect(env.root.querySelector("[data-zui-card]")).toBe(cardNode);
			expect(numberField(env.root).value).toBe("42");
			expect(metricText(env.root)).toBe("42");
			expect(env.root.textContent).toContain(`后续第${index}段。`);
		}
		// Identical snapshot resend (with sourceId added by the host) keeps the same instance and value.
		const resent = renderArticle(env, text, scope);
		resent.article.setAttribute("data-source-id", "source-1");
		for (const block of resent.mountBlocks) first.registry.set(block.key, block);
		const answer = patchAnswerEntry(current, resent.article, env.store);
		expect(answer).toBeDefined();
		hydrateIntelligentUi(answer!, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
		});
		expect(env.root.querySelector("[data-zui-card]")).toBe(cardNode);
		expect(numberField(env.root).value).toBe("42");
		expect(env.store.has(key)).toBe(true);
	});

	test("full-page rebuild restores trial value, draft, focus and table sort (F10)", () => {
		const env = createEnv();
		const richCard = `{
  "v": 1, "type": "stack", "state": { "n": 1000, "p": 0.02 },
  "children": [
    { "type": "numberInput", "label": "数量", "bind": "n", "min": 0, "max": 10000, "step": 1 },
    { "type": "numberInput", "label": "单价", "bind": "p", "min": 0, "max": 10, "step": 0.01 },
    { "type": "table", "columns": ["项", "值"], "rows": [["甲", 2], ["乙", 10], ["丙", 1]] },
    { "type": "metric", "label": "数量", "value": { "expr": "n" } }
  ]
}`;
		const first = mount(env, fence(richCard));
		const fields = () => multiFields(env.root);
		fields()[0]!.value = "42";
		fire(env, fields()[0]!, "input");
		fields()[1]!.value = "0.030";
		fire(env, fields()[1]!, "input");
		const sortButtons = [...env.root.querySelectorAll<HTMLButtonElement>(".zui-sort-button")];
		fire(env, sortButtons[1]!, "click");
		expect(metricText(env.root)).toBe("42");
		expect(fields()[1]!.value).toBe("0.030");
		const sortedValues = () =>
			[...env.root.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]!.textContent);
		expect(sortedValues()).toEqual(["1", "2", "10"]);

		const restoreActive = setActiveElement(env.document, fields()[1]!);
		const focusSnapshot = captureIntelligentUiFocus(env.document, env.root);
		restoreActive();
		expect(focusSnapshot).toBeDefined();

		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = first.rendered.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		expect(fields()[0]!.value).toBe("42");
		expect(fields()[1]!.value).toBe("0.030");
		expect(metricText(env.root)).toBe("42");
		expect(sortedValues()).toEqual(["1", "2", "10"]);
		expect([...env.root.querySelectorAll<HTMLElement>("th")][1]!.getAttribute("aria-sort")).toBe("ascending");
		const rebuiltPrice = fields()[1]!;
		let focusedTarget: Element | undefined;
		(rebuiltPrice as HTMLElement & { focus: (options?: unknown) => void }).focus = () => {
			focusedTarget = rebuiltPrice;
		};
		restoreIntelligentUiFocus(env.document, env.root, focusSnapshot);
		expect(focusedTarget).toBe(rebuiltPrice);
	});

	test("withdrawn, invalid or rewritten cards drop trial state before regenerating (F10)", () => {
		const env = createEnv();
		const scope: AnswerScope = { ...defaultScope, entryId: "f10-regenerate" };
		const first = renderArticle(env, fence(numberCard), scope);
		env.root.append(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const key = first.mountBlocks[0]!.key;
		setField(env, numberField(env.root), "42");
		expect(metricText(env.root)).toBe("42");
		let current = first.article;

		// Legal block withdrawn to an unclosed streaming fence at the same offset.
		const unclosed = "```z9t-ui\n" + numberCard;
		current = updateArticleEntry(env, current, unclosed, scope, first.registry, true);
		expect(env.root.querySelector("[data-zui-card]")).toBeNull();
		expect(env.root.querySelector('[data-zui-mount="partial"]')).not.toBeNull();
		expect(env.store.has(key)).toBe(false);
		expect(env.store.size).toBe(0);

		// Closing the identical card again starts from its initial value.
		current = updateArticleEntry(env, current, fence(numberCard), scope, first.registry, true);
		expect(numberField(env.root).value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");

		// Rewriting the closed block as invalid drops the trial value too.
		setField(env, numberField(env.root), "42");
		current = updateArticleEntry(env, current, "```z9t-ui\n{not json\n```\n", scope, first.registry, true);
		expect(env.root.querySelector("[data-zui-card]")).toBeNull();
		expect(env.root.querySelector(".zui-invalid")).not.toBeNull();
		expect(env.store.has(key)).toBe(false);
		current = updateArticleEntry(env, current, fence(numberCard), scope, first.registry, true);
		expect(numberField(env.root).value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");

		// Rewriting the card content at the same key invalidates the old state;
		// returning to the original content must not resurrect the old trial.
		setField(env, numberField(env.root), "42");
		const rewritten = numberCard.replace('"n":1000', '"n":2000');
		current = updateArticleEntry(env, current, fence(rewritten), scope, first.registry, true);
		expect(numberField(env.root).value).toBe("2000");
		expect(metricText(env.root)).toBe("2,000");
		current = updateArticleEntry(env, current, fence(numberCard), scope, first.registry, true);
		expect(numberField(env.root).value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");
	});

	test("removing only one card preserves the sibling card's state (F10)", () => {
		const env = createEnv();
		const scope: AnswerScope = { ...defaultScope, entryId: "f10-siblings" };
		const prefix = `${fence(numberCard)}\n\n中间文字\n\n`;
		const fullText = `${prefix}${fence(numberCard)}`;
		const first = renderArticle(env, fullText, scope, true);
		env.root.append(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
		});
		const blocks = first.mountBlocks;
		expect(blocks).toHaveLength(2);
		const keyA = blocks[0]!.key;
		const keyB = blocks[1]!.key;
		const fields = () => multiFields(env.root);
		expect(fields()).toHaveLength(2);
		setField(env, fields()[0]!, "42");
		setField(env, fields()[1]!, "77");
		expect(metricText(env.root, 0)).toBe("42");
		expect(metricText(env.root, 1)).toBe("77");
		const cardNodes = [...env.root.querySelectorAll<HTMLElement>("[data-zui-card]")];
		const cardA = cardNodes[0]!;

		let current = updateArticleEntry(env, first.article, prefix, scope, first.registry, true);
		expect(env.root.querySelectorAll("[data-zui-card]")).toHaveLength(1);
		expect(env.root.querySelector("[data-zui-card]")).toBe(cardA);
		expect(env.root.textContent).toContain("中间文字");
		expect(multiFields(env.root)[0]!.value).toBe("42");
		expect(metricText(env.root)).toBe("42");
		expect(env.store.has(keyA)).toBe(true);
		expect(env.store.has(keyB)).toBe(false);

		current = updateArticleEntry(env, current, fullText, scope, first.registry, true);
		expect(env.root.querySelectorAll("[data-zui-card]")).toHaveLength(2);
		expect(env.root.querySelectorAll("[data-zui-card]")[0]).toBe(cardA);
		expect(multiFields(env.root)[0]!.value).toBe("42");
		expect(metricText(env.root, 0)).toBe("42");
		expect(multiFields(env.root)[1]!.value).toBe("1000");
		expect(metricText(env.root, 1)).toBe("1,000");
	});

	test("removed messages and project or session switches clear stale state and callbacks (F10)", () => {
		const env = createEnv();
		let notifications = 0;
		const onInteractionChange = () => {
			notifications++;
		};
		const scope: AnswerScope = { ...defaultScope, entryId: "f10-scope" };
		const first = renderArticle(env, fence(numberCard), scope);
		env.root.append(first.article);
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => first.registry.get(key),
			pruneStore: true,
			onInteractionChange,
		});
		const key = first.mountBlocks[0]!.key;
		const field = numberField(env.root);
		setField(env, field, "42");
		const oldNumber = env.root.querySelector(".zui-metric-number") as HTMLElement;
		const oldCard = env.root.querySelector("[data-zui-card]") as HTMLElement;
		expect(oldNumber.textContent).toBe("42");

		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = renderText("普通回答", scope).html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: () => undefined,
			pruneStore: true,
			onInteractionChange,
		});
		expect(env.store.size).toBe(0);
		expect(env.store.has(key)).toBe(false);
		expect(intelligentUiActiveInstanceCount()).toBe(0);
		expect(isIntelligentUiInteracting()).toBe(false);
		const settled = notifications;
		field.value = "99";
		fire(env, field, "input");
		fire(env, field, "focus");
		fire(env, oldCard, "click");
		firePointer(env, oldCard, "pointerdown", 61);
		fireKey(env, oldCard, "Escape");
		expect(oldNumber.textContent).toBe("42");
		expect(isIntelligentUiInteracting()).toBe(false);
		expect(notifications).toBe(settled);

		// Project switch with the same message text starts from the card's initial value.
		const firstProject = renderArticle(env, fence(numberCard), scope);
		env.root.innerHTML = firstProject.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => firstProject.registry.get(key),
			pruneStore: true,
			onInteractionChange,
		});
		const projectField = numberField(env.root);
		setField(env, projectField, "42");
		const projectKey = firstProject.mountBlocks[0]!.key;

		const otherProject: AnswerScope = { ...scope, projectId: "project-2" };
		const nextProject = renderArticle(env, fence(numberCard), otherProject);
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = nextProject.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => nextProject.registry.get(key),
			pruneStore: true,
			onInteractionChange,
		});
		expect(numberField(env.root).value).toBe("1000");
		expect(env.store.has(projectKey)).toBe(false);
		expect(env.store.size).toBe(1);
		setField(env, numberField(env.root), "43");
		const secondProjectKey = nextProject.mountBlocks[0]!.key;

		const otherSession: AnswerScope = { ...otherProject, sessionId: "session-2" };
		const nextSession = renderArticle(env, fence(numberCard), otherSession);
		disposeIntelligentUiWithin(env.root);
		env.root.innerHTML = nextSession.html;
		hydrateIntelligentUi(env.root, {
			doc: env.document,
			store: env.store,
			resolve: key => nextSession.registry.get(key),
			pruneStore: true,
			onInteractionChange,
		});
		expect(numberField(env.root).value).toBe("1000");
		expect(env.store.has(secondProjectKey)).toBe(false);
		expect(env.store.size).toBe(1);
	});

	test("a withdrawn live field cannot restore its old trial during deferred rendering (F10)", () => {
		const env = createEnv();
		const multi = mountIndependentCards(env, 1, env.store);
		const field = numberField(env.root);
		fire(env, field, "focus");
		setField(env, field, "42");
		const key = multi.keys[0]!;
		env.store.delete(key);
		setField(env, field, "43");
		fire(env, field, "blur");
		expect(env.store.has(key)).toBe(false);
		multi.hydrate();
		expect(numberField(env.root).value).toBe("1000");
		expect(metricText(env.root)).toBe("1,000");
	});

	test("cache eviction follows edits across remounts, regardless of disposal order (F11)", () => {
		const env = createEnv(2);
		const multi = mountIndependentCards(env, 3, env.store);
		const fields = multiFields(env.root);
		setField(env, fields[2]!, "3");
		setField(env, fields[1]!, "2");
		setField(env, fields[0]!, "1");
		multi.rebuild();
		expect(multiFields(env.root).map(field => field.value)).toEqual(["1", "2", "1000"]);
		setField(env, multiFields(env.root)[2]!, "4");
		multi.rebuild();
		expect(multiFields(env.root).map(field => field.value)).toEqual(["1", "1000", "4"]);
	});

	test("a forced rebuild keeps the focused draft even if more recent edits fill the cache (F11)", () => {
		const env = createEnv(2);
		const multi = mountIndependentCards(env, 3, env.store);
		const fields = multiFields(env.root);
		fields.forEach((field, index) => setField(env, field, String(index + 1)));
		fire(env, fields[0]!, "focus");
		multi.rebuild();
		expect(multiFields(env.root).map(field => field.value)).toEqual(["1", "1000", "3"]);
	});

	test("store pending cache keeps modified entries without promoting defaults (F11 capacity 3)", () => {
		const store = new IntelligentUiStore(3);
		const card = parseUiCard(numberCard);
		if (!card.ok) throw new Error("fixture invalid");
		const create = () => createInitialState(card.card, false);
		const a = store.stateFor("a", "s1", create);
		store.stateFor("b", "s1", create);
		store.stateFor("c", "s1", create);
		// Repeatedly reading a default entry must not refresh its eviction priority.
		expect(store.stateFor("a", "s1", create)).toBe(a);
		store.update("a", "s1", a);
		store.stateFor("d", "s1", create);
		expect(store.size).toBe(3);
		// The oldest unmodified default ("b") is evicted; modified "a" survives.
		expect(store.has("b")).toBe(false);
		expect(store.has("a")).toBe(true);
		expect(store.has("c")).toBe(true);
		expect(store.has("d")).toBe(true);

		const untouched = new IntelligentUiStore(3);
		untouched.stateFor("a", "s1", create);
		untouched.stateFor("b", "s1", create);
		untouched.stateFor("c", "s1", create);
		// Accessing an unchanged default does not promote it: "a" stays the oldest victim.
		untouched.stateFor("a", "s1", create);
		untouched.stateFor("d", "s1", create);
		expect(untouched.has("a")).toBe(false);
		expect(untouched.has("b")).toBe(true);

		// Active mounted instances live outside the bounded pending cache.
		const active = store.claim("active", "s1", create);
		store.update("active", "s1", active);
		expect(store.size).toBe(4);
		store.release("active", active);
		// Releasing moves the modified active state into the bounded pending cache,
		// evicting the oldest modified cached entry instead of dropping the new one.
		expect(store.size).toBe(3);
		expect(store.has("active")).toBe(true);
	});

	test("capacity 3 restores all cached modified cards without chain eviction (F11)", () => {
		const env = createEnv(3);
		const multi = mountIndependentCards(env, 4, env.store, "cap3");
		const fields = multiFields(env.root);
		fields.forEach((field, index) => setField(env, field, String(11 + index)));
		expect(multiFields(env.root).map(field => field.value)).toEqual(["11", "12", "13", "14"]);

		disposeIntelligentUiWithin(env.root);
		const cached = multi.keys.filter(key => env.store.has(key));
		expect(cached).toHaveLength(3);
		expect(env.store.size).toBe(3);
		env.root.innerHTML = multi.html;
		multi.hydrate();
		expect(multiFields(env.root).map(field => field.value)).toEqual(["1000", "12", "13", "14"]);
		expect(env.store.size).toBe(4);
	});

	test("127, 128 and 129 cards rebuild without losing cached trial values (F11)", () => {
		for (const count of [127, 128]) {
			const env = createEnv();
			const multi = mountIndependentCards(env, count, env.store, `cards-${count}`);
			const fields = multiFields(env.root);
			expect(fields).toHaveLength(count);
			setField(env, fields[count - 1]!, "42");
			multi.rebuild();
			const rebuilt = multiFields(env.root);
			expect(rebuilt).toHaveLength(count);
			expect(rebuilt[count - 1]!.value).toBe("42");
			expect(rebuilt[count - 2]!.value).toBe("1000");
			expect(intelligentUiActiveInstanceCount()).toBe(count);
			disposeIntelligentUiWithin(env.root);
		}

		// Only the 129th card modified: it must survive the rebuild.
		{
			const env = createEnv();
			const multi = mountIndependentCards(env, 129, env.store, "cards-129-last");
			const fields = multiFields(env.root);
			setField(env, fields[128]!, "42");
			multi.rebuild();
			const rebuilt = multiFields(env.root);
			expect(rebuilt[128]!.value).toBe("42");
			expect(rebuilt[0]!.value).toBe("1000");
			expect(intelligentUiActiveInstanceCount()).toBe(129);
			disposeIntelligentUiWithin(env.root);
		}

		// All 129 modified with a 128-item pending cache: the 128 cached entries
		// all restore (no chain eviction), and one card falls back to its default.
		{
			const env = createEnv();
			const multi = mountIndependentCards(env, 129, env.store, "cards-129-all");
			const fields = multiFields(env.root);
			fields.forEach((field, index) => setField(env, field, String(200 + index)));
			const expected = fields.map((_, index) => String(200 + index));
			fire(env, fields[0]!, "focus");
			setField(env, fields[0]!, "42");
			expected[0] = "42";
			expected[1] = "1000";
			disposeIntelligentUiWithin(env.root);
			expect(env.store.size).toBe(128);
			env.root.innerHTML = multi.html;
			multi.hydrate();
			const rebuilt = multiFields(env.root);
			expect(rebuilt.map(field => field.value)).toEqual(expected);
			expect(env.store.size).toBe(129);
		}
	});

	test("50 rebuilds and project/session switches stay bounded with inert destroyed controls", () => {
		const env = createEnv();
		const notifications: boolean[] = [];
		const onInteractionChange = () => {
			notifications.push(isIntelligentUiInteracting());
		};
		let baseline: number[] | undefined;
		let documentAdds = 0;
		let documentRemoves = 0;
		let windowAdds = 0;
		let windowRemoves = 0;
		const documentTarget = env.document as Document;
		const windowTarget = env.window;
		const originalDocumentAdd = documentTarget.addEventListener.bind(documentTarget);
		const originalDocumentRemove = documentTarget.removeEventListener.bind(documentTarget);
		const originalWindowAdd = windowTarget.addEventListener.bind(windowTarget);
		const originalWindowRemove = windowTarget.removeEventListener.bind(windowTarget);
		documentTarget.addEventListener = ((...args: Parameters<Document["addEventListener"]>) => {
			documentAdds++;
			return originalDocumentAdd(...args);
		}) as Document["addEventListener"];
		documentTarget.removeEventListener = ((...args: Parameters<Document["removeEventListener"]>) => {
			documentRemoves++;
			return originalDocumentRemove(...args);
		}) as Document["removeEventListener"];
		windowTarget.addEventListener = ((...args: Parameters<Window["addEventListener"]>) => {
			windowAdds++;
			return originalWindowAdd(...args);
		}) as Window["addEventListener"];
		windowTarget.removeEventListener = ((...args: Parameters<Window["removeEventListener"]>) => {
			windowRemoves++;
			return originalWindowRemove(...args);
		}) as Window["removeEventListener"];

		try {
			let scope: AnswerScope = { ...defaultScope, projectId: "stress-project-0", sessionId: "stress-session-0", entryId: "stress-f11" };
			let expected = "1000";
			let previousField: (HTMLElement & { value?: string }) | undefined;
			for (let index = 0; index < 50; index++) {
				const kind = index % 3;
				if (index > 0) {
					if (kind === 1) scope = { ...scope, projectId: `stress-project-${index}` };
					else if (kind === 2) scope = { ...scope, sessionId: `stress-session-${index}` };
				}
				const rendered = renderArticle(env, fence(numberCard), scope, true);
				const registry = new Map<string, MountBlock>(rendered.mountBlocks.map(block => [block.key, block]));
				disposeIntelligentUiWithin(env.root);
				env.root.innerHTML = rendered.html;
				hydrateIntelligentUi(env.root, {
					doc: env.document,
					store: env.store,
					resolve: key => registry.get(key),
					pruneStore: true,
					onInteractionChange,
				});
				const field = numberField(env.root);
				if (index > 0) expect(field.value).toBe(kind === 0 ? expected : "1000");
				expect(env.store.size).toBe(1);
				expect(intelligentUiActiveInstanceCount()).toBe(1);
				expect(isIntelligentUiInteracting()).toBe(false);

				const nextValue = String(300 + index);
				setField(env, field, nextValue);
				expected = nextValue;
				expect(field.value).toBe(nextValue);

				if (previousField) {
					previousField.value = "999";
					fire(env, previousField, "input");
					fire(env, previousField, "focus");
					fire(env, previousField, "blur");
					expect(numberField(env.root).value).toBe(nextValue);
					expect(env.store.size).toBe(1);
					expect(notifications).toEqual([]);
					expect(isIntelligentUiInteracting()).toBe(false);
				}
				const cardRoot = env.root.querySelector("[data-zui-card]") as HTMLElement;
				firePointer(env, cardRoot, "pointerdown", index + 1);
				expect(isIntelligentUiInteracting()).toBe(true);
				firePointer(env, cardRoot, "pointerup", index + 1);
				expect(isIntelligentUiInteracting()).toBe(false);
				expect(notifications.splice(0)).toEqual([true, false]);
				const counts = [documentAdds - documentRemoves, windowAdds - windowRemoves];
				if (baseline) expect(counts).toEqual(baseline);
				else {
					expect(counts.every(count => count > 0)).toBe(true);
					baseline = counts;
				}
				previousField = numberField(env.root);
			}

			disposeIntelligentUiWithin(env.root);
			env.root.innerHTML = renderText("普通回答", scope).html;
			hydrateIntelligentUi(env.root, {
				doc: env.document,
				store: env.store,
				resolve: () => undefined,
				pruneStore: true,
				onInteractionChange,
			});
			expect(env.store.size).toBe(0);
			expect(intelligentUiActiveInstanceCount()).toBe(0);
			expect(documentAdds - documentRemoves).toBe(0);
			expect(windowAdds - windowRemoves).toBe(0);
			previousField!.value = "888";
			fire(env, previousField!, "input");
			fire(env, previousField!, "focus");
			expect(isIntelligentUiInteracting()).toBe(false);
			expect(notifications).toEqual([]);
		} finally {
			documentTarget.addEventListener = originalDocumentAdd as Document["addEventListener"];
			documentTarget.removeEventListener = originalDocumentRemove as Document["removeEventListener"];
			windowTarget.addEventListener = originalWindowAdd as Window["addEventListener"];
			windowTarget.removeEventListener = originalWindowRemove as Window["removeEventListener"];
		}
	});
});
