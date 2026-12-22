import { afterEach, describe, expect, test } from "bun:test";
import { parseUiCard } from "@z9t/workflow-ui-protocol";
import { parseHTML } from "linkedom";
import { renderAssistantAnswer, type AnswerScope, type MountBlock } from "../src/intelligent-ui/answer";
import { patchAnswerEntry } from "../src/intelligent-ui/patch";
import {
	createInitialState,
	disposeAllIntelligentUi,
	disposeIntelligentUiWithin,
	hydrateIntelligentUi,
	IntelligentUiStore,
	intelligentUiActiveInstanceCount,
	isIntelligentUiInteracting,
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

function createEnv(): TestEnv {
	const parsed = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
	const document = parsed.document as unknown as Document;
	const root = document.querySelector("#root") as HTMLElement;
	return {
		window: parsed.window as unknown as Window & { Event: typeof Event },
		document,
		root,
		store: new IntelligentUiStore(),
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
): { rendered: ReturnType<typeof renderText>; registry: Map<string, MountBlock> } {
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
		let notifications = 0;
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
				notifications++;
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
		expect(notifications).toBeGreaterThan(0);
		expect(deferred).toBe(false);
		expect(executions).toBe(2);

		// Pressing and releasing an outside sibling never registers interaction.
		firePointer(env, outside, "pointerdown", 2);
		expect(isIntelligentUiInteracting()).toBe(false);
		firePointer(env, outside, "pointerup", 2);
		expect(isIntelligentUiInteracting()).toBe(false);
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
		const answer = patchAnswerEntry(first.article, second.article);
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
		patchAnswerEntry(first.article, third.article);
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
		expect(patchAnswerEntry(first.article, plain.article)).toBeUndefined();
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
			const answer = patchAnswerEntry(currentArticle, next.article);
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
});



