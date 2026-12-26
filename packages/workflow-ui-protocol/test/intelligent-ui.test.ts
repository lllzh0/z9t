import { describe, expect, test } from "bun:test";
import {
	checkUiNumber,
	formatUiInputNumber,
	formatUiNumber,
	createIncrementalSplitState,
	parseUiCard,
	projectIntelligentUiText,
	splitAnswer,
	splitAnswerIncremental,
	UI_FENCE_LANGUAGE,
	UI_MAX_JSON_CHARS,
	uiCardText,
	validateUiCard,
	type UiCard,
} from "../src/intelligent-ui";
import { parseGuiCommand, GuiProtocolError } from "../src/validation";
import type { GuiCommand } from "../src/protocol";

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

const sampleB = `{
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

const sampleC = `{
  "v": 1, "type": "grid", "title": "项目进度示例",
  "children": [
    { "type": "metric", "label": "完成率", "value": 75, "unit": "%" },
    { "type": "pieChart", "title": "任务构成", "data": [["已完成", 30], ["待处理", 10]] },
    { "type": "lineChart", "title": "累计完成", "unit": "项", "data": [["第 1 周", 3], ["第 2 周", 12], ["第 3 周", 20], ["第 4 周", 30]] },
    { "type": "collapse", "title": "统计口径", "children": [
      { "type": "text", "text": "按本月首次登记的 40 项任务计算，数据仅用于演示。" }
    ] }
  ]
}`;

function cardOf(json: string): UiCard {
	const result = parseUiCard(json);
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(result.reason);
	return result.card;
}

function fence(body: string, info = UI_FENCE_LANGUAGE): string {
	return `\`\`\`${info}\n${body}\n\`\`\`\n`;
}

describe("parseUiCard", () => {
	test("accepts the three handoff samples", () => {
		for (const sample of [sampleA, sampleB, sampleC]) {
			const result = parseUiCard(sample);
			expect(result.ok).toBe(true);
		}
		const cardA = cardOf(sampleA);
		expect(cardA.type).toBe("stack");
		if (cardA.type === "stack") {
			expect(cardA.title).toBe("月费用试算");
			expect(cardA.children).toHaveLength(3);
		}
		expect(cardOf(sampleA).state).toEqual({ requests: 1000, price: 0.02, months: 1 });
	});

	test("rejects invalid JSON, wrong version and non-object roots", () => {
		expect(parseUiCard("{")).toEqual({ ok: false, reason: "json" });
		expect(parseUiCard("[]")).toEqual({ ok: false, reason: "json" });
		expect(parseUiCard('"text"')).toEqual({ ok: false, reason: "json" });
		expect(parseUiCard("{}")).toEqual({ ok: false, reason: "version" });
		expect(parseUiCard('{"v":2,"type":"text","text":"x"}')).toEqual({ ok: false, reason: "version" });
		expect(parseUiCard('{"v":"1","type":"text","text":"x"}')).toEqual({ ok: false, reason: "version" });
	});

	test("rejects unknown types, extra fields and nested v/state", () => {
		expect(parseUiCard('{"v":1,"type":"html","text":"<script>"}')).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard('{"v":1,"type":"text","text":"x","style":"color:red"}')).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(
			parseUiCard('{"v":1,"type":"stack","children":[{"v":1,"type":"text","text":"x"}]}'),
		).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard('{"v":1,"type":"stack","state":{"a":1},"children":[{"type":"text","text":"x","state":{"a":1}}]}'),
		).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard('{"v":1,"type":"text","text":"x","onclick":"alert(1)"}')).toEqual({
			ok: false,
			reason: "schema",
		});
	});

	test("keeps HTML-looking strings as literal text", () => {
		const card = cardOf('{"v":1,"type":"text","title":"<b>标题</b>","text":"<img src=x onerror=alert(1)>"}');
		expect(uiCardText(card)).toContain("<b>标题</b>");
		expect(uiCardText(card)).toContain("<img src=x onerror=alert(1)>");
	});

	test("rejects control characters but allows newlines in plain text", () => {
		expect(parseUiCard('{"v":1,"type":"text","text":"第一行\\n第二行"}').ok).toBe(true);
		expect(parseUiCard('{"v":1,"type":"text","text":"bad\\u0000null"}')).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(parseUiCard('{"v":1,"type":"text","text":"\\u202e spoof"}')).toEqual({
			ok: false,
			reason: "schema",
		});
	});

	test("enforces the JSON size bound before parsing", () => {
		const oversized = `{"v":1,"type":"text","text":"${"a".repeat(UI_MAX_JSON_CHARS)}"}`;
		expect(oversized.length).toBeGreaterThan(UI_MAX_JSON_CHARS);
		expect(parseUiCard(oversized)).toEqual({ ok: false, reason: "limit" });
	});

	test("enforces node count and depth budgets across hidden tabs and collapse", () => {
		const leaf = { type: "text", text: "x" };
		const nested = (depth: number): Record<string, unknown> =>
			depth <= 1 ? leaf : { type: "stack", children: [nested(depth - 1)] };
		expect(parseUiCard(JSON.stringify({ v: 1, ...nested(6) })).ok).toBe(true);
		expect(parseUiCard(JSON.stringify({ v: 1, ...nested(7) }))).toEqual({ ok: false, reason: "limit" });
		// Root counts as node 1: 64 nodes total is allowed, 65 is rejected.
		const makeNodeCount = (extra: number) => ({
			v: 1,
			type: "stack",
			children: Array.from({ length: 16 }, (_, row) => ({
				type: "row",
				children: Array.from({ length: 4 }, () => ({ type: "text", text: "x" })),
			})).slice(0, extra),
		});
		expect(parseUiCard(JSON.stringify(makeNodeCount(3))).ok).toBe(true); // 1 + 3 + 12 = 16
		const wide = {
			v: 1,
			type: "stack",
			children: Array.from({ length: 16 }, () => ({
				type: "row",
				children: Array.from({ length: 16 }, () => ({ type: "text", text: "x" })),
			})),
		};
		expect(parseUiCard(JSON.stringify(wide))).toEqual({ ok: false, reason: "limit" });
		// Hidden tab content still counts toward the budget.
		const hidden = {
			v: 1,
			type: "tabs",
			tabs: [
				{ label: "一", children: Array.from({ length: 16 }, () => ({ type: "row", children: Array.from({ length: 4 }, () => ({ type: "text" as const, text: "x" })) })) },
				{ label: "二", children: [{ type: "text", text: "x" }] },
			],
		};
		expect(parseUiCard(JSON.stringify(hidden))).toEqual({ ok: false, reason: "limit" });
		// 17 children in one group is rejected.
		expect(
			parseUiCard(
				JSON.stringify({
					v: 1,
					type: "stack",
					children: Array.from({ length: 17 }, () => ({ type: "text", text: "x" })),
				}),
			),
		).toEqual({ ok: false, reason: "limit" });
	});

	test("validates required text lengths and non-empty labels", () => {
		expect(parseUiCard('{"v":1,"type":"text","text":"   "}')).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x".repeat(1_001) }))).toEqual({
			ok: false,
			reason: "limit",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", title: "t".repeat(101) }))).toEqual({
			ok: false,
			reason: "limit",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "metric", label: "值", value: "x", unit: "u".repeat(25) }))).toEqual({
			ok: false,
			reason: "limit",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "collapse", title: "标题", children: [] }))).toEqual({
			ok: false,
			reason: "schema",
		});
	});

	test("enforces chart and table shape limits", () => {
		const chart = (type: string, count: number, value = 1) => ({
			v: 1,
			type,
			data: Array.from({ length: count }, (_, index) => [`p${index}`, value]),
		});
		expect(parseUiCard(JSON.stringify(chart("barChart", 30))).ok).toBe(true);
		expect(parseUiCard(JSON.stringify(chart("barChart", 31)))).toEqual({ ok: false, reason: "limit" });
		expect(parseUiCard(JSON.stringify(chart("lineChart", 120))).ok).toBe(true);
		expect(parseUiCard(JSON.stringify(chart("lineChart", 121)))).toEqual({ ok: false, reason: "limit" });
		expect(parseUiCard(JSON.stringify(chart("pieChart", 8))).ok).toBe(true);
		expect(parseUiCard(JSON.stringify(chart("pieChart", 9)))).toEqual({ ok: false, reason: "limit" });
		expect(parseUiCard(JSON.stringify(chart("pieChart", 2, 0)))).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard(JSON.stringify({ v: 1, type: "pieChart", data: [["a", -1], ["b", 2]] })),
		).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard(JSON.stringify(chart("barChart", 1, 0))).ok).toBe(true);
		// Rejects incomplete data pairs.
		expect(parseUiCard(JSON.stringify({ v: 1, type: "barChart", data: [["only"]] }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(
			parseUiCard(JSON.stringify({ v: 1, type: "barChart", data: [["a", "1"]] })),
		).toEqual({ ok: false, reason: "schema" });

		const table = (rows: number, cols: number) => ({
			type: "table",
			columns: Array.from({ length: cols }, (_, index) => `c${index}`),
			rows: Array.from({ length: rows }, () => Array.from({ length: cols }, () => 1)),
		});
		expect(parseUiCard(JSON.stringify({ v: 1, ...table(100, 10) })).ok).toBe(true);
		expect(parseUiCard(JSON.stringify({ v: 1, ...table(101, 1) }))).toEqual({ ok: false, reason: "limit" });
		expect(parseUiCard(JSON.stringify({ v: 1, ...table(1, 11) }))).toEqual({ ok: false, reason: "limit" });
		expect(
			parseUiCard(JSON.stringify({ v: 1, type: "table", columns: ["a", "b"], rows: [[1, 2], [3]] })),
		).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard(JSON.stringify({ v: 1, type: "table", columns: ["a"], rows: [[1], ["x"]] })),
		).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard(JSON.stringify({ v: 1, type: "table", columns: ["a"], rows: [] }))).toEqual({
			ok: false,
			reason: "schema",
		});
		// Total data points + cells across the whole card is capped at 1,000.
		const bigTable = table(100, 10);
		const combined = {
			v: 1,
			type: "stack",
			children: [
				bigTable,
				{ type: "lineChart", data: [["x", 1]] },
			],
		};
		expect(parseUiCard(JSON.stringify(combined))).toEqual({ ok: false, reason: "limit" });
	});

	test("validates state names, counts and bounds", () => {
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { constructor: 1 } }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { prototype: 1 } }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { ["__proto__"]: 1 } }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { "1bad": 1 } }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { value: 1e13 } }))).toEqual({
			ok: false,
			reason: "limit",
		});
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: { value: "1" } }))).toEqual({
			ok: false,
			reason: "schema",
		});
		const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`v${index}`, 1]));
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: many }))).toEqual({
			ok: false,
			reason: "limit",
		});
		const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`v${index}`, 1]));
		expect(parseUiCard(JSON.stringify({ v: 1, type: "text", text: "x", state: sixteen })).ok).toBe(true);
		// Read-only constants are allowed without a control.
		expect(
			parseUiCard(
				JSON.stringify({
					v: 1,
					type: "metric",
					label: "结果",
					value: { expr: "round(k * 2, 2)" },
					state: { k: 1.5 },
				}),
			).ok,
		).toBe(true);
	});

	test("applies shared numeric rule to control initial values", () => {
		const numberInput = (constraints: Record<string, unknown>, state: Record<string, number>) =>
			JSON.stringify({ v: 1, type: "numberInput", label: "数量", bind: "n", ...constraints, state });
		const huge = { min: 0, max: 1_000_000_000_000, step: 1 };
		expect(parseUiCard(numberInput(huge, { n: -100 }))).toEqual({ ok: false, reason: "binding" });
		expect(parseUiCard(numberInput(huge, { n: 1_000_000_000.5 }))).toEqual({ ok: false, reason: "binding" });
		for (const n of [0, 1, 1_000_000_000_000]) {
			expect(parseUiCard(numberInput(huge, { n })).ok).toBe(true);
		}
		const decimal = { min: 0.1, max: 10, step: 0.2 };
		expect(parseUiCard(numberInput(decimal, { n: 0.3 })).ok).toBe(true);
		expect(parseUiCard(numberInput(decimal, { n: 0.2 }))).toEqual({ ok: false, reason: "binding" });
		// Normal floating-point computation noise stays inside decimal tolerance.
		expect(parseUiCard(numberInput(decimal, { n: 0.30000000000000004 })).ok).toBe(true);
		// The same rules govern slider initial values.
		const slider = (n: number) =>
			JSON.stringify({ v: 1, type: "slider", label: "数量", bind: "n", ...huge, state: { n } });
		expect(parseUiCard(slider(-100))).toEqual({ ok: false, reason: "binding" });
		expect(parseUiCard(slider(1_000_000_000.5))).toEqual({ ok: false, reason: "binding" });
		expect(parseUiCard(slider(0)).ok).toBe(true);
		// Non-finite steps are rejected explicitly rather than widening tolerance.
		expect(
			validateUiCard({
				v: 1,
				type: "numberInput",
				label: "数量",
				bind: "n",
				step: Number.POSITIVE_INFINITY,
				state: { n: 0 },
			}),
		).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard('{"v":1,"type":"numberInput","label":"数量","bind":"n","step":1e309,"state":{"n":0}}'),
		).toEqual({ ok: false, reason: "schema" });
	});

	test.each([
		{ min: -1e12, step: 0.0001, valid: 0.0001, invalid: 0.00005 },
		{ min: 0, step: 0.0002, valid: 1e12, invalid: 999_999_999_999.9999 },
		{ min: 0, step: Number.MIN_VALUE, valid: Number.MIN_VALUE, invalid: 1 },
	])("rejects misaligned or overflowing step counts for %j", ({ min, step, valid, invalid }) => {
		const initial = (n: number) =>
			parseUiCard(JSON.stringify({ v: 1, type: "numberInput", label: "数量", bind: "n", min, step, state: { n } }));
		expect(initial(valid).ok).toBe(true);
		expect(initial(invalid)).toEqual({ ok: false, reason: "binding" });
	});

	test.each([
		{ min: 0, max: 1, step: 1e-16, n: -1e-16, reason: "min" },
		{ min: -1, max: 0, step: 1e-16, n: 1e-16, reason: "max" },
		{ min: 1e12 - 1, max: 1e12, step: 0.0001, n: 999_999_999_998.9999, reason: "min" },
		{ min: 0, max: 999_999_999_999.9999, step: 0.0002, n: 1e12, reason: "max" },
	])("rejects whole and half steps beyond a close bound for %j", ({ min, max, step, n, reason }) => {
		expect(checkUiNumber(n, { min, max, step })).toMatchObject({ ok: false, reason });
	});

	test("keeps ordinary decimal arithmetic noise at both bounds", () => {
		expect(checkUiNumber(0.1 + 0.2, { min: 0, max: 0.3, step: 0.1 }).ok).toBe(true);
		expect(checkUiNumber(0.3 - 0.2, { min: 0.1, max: 1, step: 0.1 }).ok).toBe(true);
	});

	test("editable input formatting stays ungrouped and readable by its parser", () => {
		expect(formatUiInputNumber(1000)).toBe("1000");
		expect(formatUiInputNumber(1_000_000_000_000)).toBe("1000000000000");
		expect(formatUiInputNumber(0.0000001)).toBe("0.0000001");
		expect(formatUiInputNumber(0.0000005)).toBe("0.0000005");
		expect(formatUiInputNumber(-0.0000005)).toBe("-0.0000005");
		expect(formatUiInputNumber(-0)).toBe("0");
		expect(formatUiNumber(10000)).toBe("10,000");
	});

	test("validates bindings, control constraints and duplicate writers", () => {
		const card = (children: unknown[], state: Record<string, number>) =>
			JSON.stringify({ v: 1, type: "stack", state, children });
		// Missing state / undeclared bind.
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "requests", min: 0, max: 10 }], {})),
		).toEqual({ ok: false, reason: "binding" });
		// Out of range and step alignment.
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "x", min: 100, max: 10000, step: 100 }], { x: 0 })),
		).toEqual({ ok: false, reason: "binding" });
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "x", min: 0, max: 10, step: 2 }], { x: 3 })),
		).toEqual({ ok: false, reason: "binding" });
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "x", min: 0, max: 10, step: 2 }], { x: 4 })).ok,
		).toBe(true);
		// Number input without step accepts decimals; with min base alignment.
		expect(
			parseUiCard(card([{ type: "numberInput", label: "a", bind: "x", min: 0, max: 10 }], { x: 0.25 })).ok,
		).toBe(true);
		expect(
			parseUiCard(
				card([{ type: "numberInput", label: "a", bind: "x", min: 1, max: 10, step: 0.5 }], { x: 1.25 }),
			),
		).toEqual({ ok: false, reason: "binding" });
		expect(
			parseUiCard(
				card([{ type: "numberInput", label: "a", bind: "x", min: 1, max: 10, step: 0.5 }], { x: 1.5 }),
			).ok,
		).toBe(true);
		// Float tolerance: 0.1 + 0.2 style initial values still align.
		expect(
			parseUiCard(
				card([{ type: "numberInput", label: "a", bind: "x", min: 0, max: 1, step: 0.01 }], { x: 0.02 }),
			).ok,
		).toBe(true);
		// Select initial must be in the option set.
		expect(
			parseUiCard(
				card(
					[{ type: "select", label: "a", bind: "x", options: [{ label: "一", value: 1 }, { label: "二", value: 2 }] }],
					{ x: 3 },
				),
			),
		).toEqual({ ok: false, reason: "binding" });
		// One write control per variable.
		expect(
			parseUiCard(
				card(
					[
						{ type: "slider", label: "a", bind: "x", min: 0, max: 10 },
						{ type: "numberInput", label: "b", bind: "x" },
					],
					{ x: 5 },
				),
			),
		).toEqual({ ok: false, reason: "binding" });
		// Invalid bounds/steps are schema errors.
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "x", min: 10, max: 10 }], { x: 10 })),
		).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard(card([{ type: "slider", label: "a", bind: "x", min: 0, max: 10, step: 0 }], { x: 0 })),
		).toEqual({ ok: false, reason: "schema" });
	});

	test("validates tab/select option uniqueness and counts", () => {
		const contact = (label: string) => ({ label, children: [{ type: "text", text: "x" }] });
		expect(
			parseUiCard(JSON.stringify({ v: 1, type: "tabs", tabs: [contact("a"), contact("a")] })),
		).toEqual({ ok: false, reason: "schema" });
		expect(parseUiCard(JSON.stringify({ v: 1, type: "tabs", tabs: [contact("a")] }))).toEqual({
			ok: false,
			reason: "schema",
		});
		expect(
			parseUiCard(
				JSON.stringify({ v: 1, type: "tabs", tabs: Array.from({ length: 7 }, (_, index) => contact(`t${index}`)) }),
			),
		).toEqual({ ok: false, reason: "limit" });
		const select = (options: unknown[]) =>
			JSON.stringify({ v: 1, type: "select", label: "s", bind: "x", options, state: { x: 1 } });
		expect(
			parseUiCard(
				select([
					{ label: "a", value: 1 },
					{ label: "a", value: 1 },
				]),
			),
		).toEqual({ ok: false, reason: "schema" });
		expect(
			parseUiCard(
				select(Array.from({ length: 21 }, (_, index) => ({ label: `l${index}`, value: index }))),
			),
		).toEqual({ ok: false, reason: "limit" });
	});

	test("rejects bad expressions at validation but accepts runtime-fallible ones", () => {
		const metric = (expr: string, state: Record<string, number> = {}) =>
			parseUiCard(JSON.stringify({ v: 1, type: "metric", label: "m", value: { expr }, state }));
		expect(metric("1 + unknown").ok).toBe(false);
		expect(metric("1 +", {}).ok).toBe(false);
		expect(metric("min(1)", {}).ok).toBe(false);
		expect(metric("round(1, 7)", {}).ok).toBe(false);
		expect(metric("round(1, 2, 3)", {}).ok).toBe(false);
		expect(metric("eval('1')", {}).ok).toBe(false);
		expect(metric("constructor", {}).ok).toBe(false);
		expect(metric("a.b", { a: 1 }).ok).toBe(false);
		expect(metric("1 / 0", {}).ok).toBe(true);
		expect(metric(`"${"x".repeat(160)}"`, {}).ok).toBe(false);
		expect(metric(`${"1".repeat(161)}`, {}).ok).toBe(false);
	});
});

describe("splitAnswer", () => {
	const options = { streaming: false, truncated: false, shownOffset: 0 };

	function reconstruct(text: string, result = splitAnswer(text, options)): string {
		return result.map(block => text.slice(block.start, block.end)).join("");
	}

	test("returns a single markdown block when there is no card fence", () => {
		const text = "普通回答\n\n```ts\nconst a = 1;\n```\n";
		expect(splitAnswer(text, options)).toEqual([{ kind: "markdown", start: 0, end: text.length }]);
		expect(splitAnswer("", options)).toEqual([]);
	});

	test("extracts a valid card and preserves surrounding Markdown losslessly", () => {
		const text = `结论：20 美元。\n\n${fence(sampleA)}\n后续说明。\n`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "card", "markdown"]);
		const card = blocks[1]!;
		expect(card.kind).toBe("card");
		expect(reconstruct(text, blocks)).toBe(text);
		expect(text.slice(blocks[0]!.start, blocks[0]!.end)).toContain("结论：20 美元。");
		expect(text.slice(blocks[2]!.start, blocks[2]!.end)).toContain("后续说明。");
	});

	test("handles CRLF line endings and trailing whitespace on fence lines", () => {
		const text = `before\r\n\`\`\`z9t-ui   \r\n${sampleA.replaceAll("\n", "\r\n")}\r\n\`\`\`  \r\nafter\r\n`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "card", "markdown"]);
		expect(reconstruct(text, blocks)).toBe(text);
	});

	test("does not activate fences inside lists, quotes, other fences or indented code", () => {
		const body = fence(sampleA);
		const cases = [
			`- 列表项\n\n  ${body.replaceAll("\n", "\n  ")}`,
			`> ${body.replaceAll("\n", "\n> ")}`,
			`\`\`\`\`markdown\n${body}\`\`\`\`\n`,
			`    ${body.replaceAll("\n", "\n    ")}`,
			`\`\`\`\`z9t-ui\n${sampleA}\n\`\`\`\`\n`,
			`~~~z9t-ui\n${sampleA}\n~~~\n`,
			`\`\`\`z9t-ui-demo\n${sampleA}\n\`\`\`\n`,
			`\`\`\`z9t-ui extra\n${sampleA}\n\`\`\`\n`,
		];
		for (const text of cases) {
			const blocks = splitAnswer(text, options);
			expect(blocks.every(block => block.kind === "markdown")).toBe(true);
			expect(reconstruct(text, blocks)).toBe(text);
		}
	});

	test("keeps protocol examples inside nested lists, quotes, fences, code and comments as Markdown", () => {
		const body = `{"v":1,"type":"text","text":"只是代码示例"}`;
		const cases = [
			`- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  ${body}\n  \`\`\`\n`,
			`- 父项\n  - 子项\n  \`\`\`z9t-ui\n  ${body}\n  \`\`\`\n`,
			`> \`\`\`z9t-ui\n> ${body}\n> \`\`\`\n`,
			`>\`\`\`z9t-ui\n>${body}\n>\`\`\`\n`,
			`\`\`\`\`markdown\n\`\`\`z9t-ui\n${body}\n\`\`\`\n\`\`\`\`\n`,
			`~~~markdown\n\`\`\`z9t-ui\n${body}\n\`\`\`\n~~~\n`,
			`~~~z9t-ui\n${body}\n~~~\n`,
			`    \`\`\`z9t-ui\n    ${body}\n    \`\`\`\n`,
			`<!--\n\`\`\`z9t-ui\n${body}\n\`\`\`\n-->\n`,
			`- item\n  \`\`\`z9t-ui\n  ${body}\n  \`\`\`\n`,
		];
		for (const text of cases) {
			const blocks = splitAnswer(text, options);
			expect(blocks.every(block => block.kind === "markdown")).toBe(true);
			expect(reconstruct(text, blocks)).toBe(text);
		}
		// Streaming prefixes never briefly activate the nested example as a card.
		const nested = cases[0]!;
		for (let length = 1; length <= nested.length; length++) {
			const slice = nested.slice(0, length);
			const blocks = splitAnswer(slice, { streaming: true, truncated: false, shownOffset: 0 });
			expect(blocks.some(block => block.kind !== "markdown")).toBe(false);
			expect(reconstruct(slice, blocks)).toBe(slice);
		}
	});

	test.each([
		{ prefix: "  -\t# 标题\n 续行\n\n", indent: "   ", active: false },
		{ prefix: "  -\t# 标题\n\n 另起段落\n\n", indent: "   ", active: true },
		{ prefix: "- 父项\n换行\n\n", indent: "  ", active: false },
		{ prefix: "- 父项\n换行\n\n", indent: "", active: true },
		{ prefix: "-\t示例\n\n", indent: "  ", active: false },
		{ prefix: "-\t示例\n\n\t续行\n\n", indent: "  ", active: false },
		{ prefix: "-     示例\n\n", indent: "  ", active: false },
		{ prefix: "1)\t示例\n\n", indent: " ", active: false },
		{ prefix: "  -\t示例\n\n", indent: "   ", active: false },
		{ prefix: "  -\t示例\n\n", indent: "  ", active: true },
		{ prefix: "  - 父项\n-\t同列表\n\n", indent: " ", active: true },
		{ prefix: "  - 父项\n*\t新列表\n\n", indent: " ", active: false },
		{ prefix: "-\t示例\n- - -\n\n", indent: " ", active: false },
		{ prefix: "- - -\n\n", indent: " ", active: true },
		{ prefix: "- 父项\n\n另起一段\n\n", indent: "  ", active: true },
		{ prefix: "- 父项\n# 标题\n\n", indent: "  ", active: true },
		{ prefix: "段落\n<br>\n", indent: "", active: true },
		{ prefix: "正文\n    缩进\n<br>\n", indent: "", active: true },
		{ prefix: "正文\n\n    独立代码\n", indent: "    ", active: false },
		{ prefix: "正文\n\n    独立代码\n<span>\n", indent: "", active: false },
		{ prefix: "段落\n<div>\n", indent: "", active: false },
	])(
		"keeps examples inert and standalone cards visible across paragraph boundaries %j",
		({ prefix, indent, active }) => {
			const source = fence('{"v":1,"type":"text","text":"示例"}').replace(/^./gmu, character => indent + character);
			const text = prefix + source;
			const streaming = { ...options, streaming: true };
			const state = createIncrementalSplitState();
			for (let end = 1; end <= text.length; end++) {
				const slice = text.slice(0, end);
				const blocks = splitAnswerIncremental(slice, streaming, state);
				expect(blocks).toEqual(splitAnswer(slice, streaming));
				if (!active) expect(blocks.map(block => block.kind)).toEqual(["markdown"]);
			}
			const result = splitAnswerIncremental(text, options, state);
			expect(result.map(block => block.kind)).toEqual(active ? ["markdown", "card"] : ["markdown"]);
			expect(projectIntelligentUiText(text)).toBe(active ? `${prefix}示例\n` : text);
		},
	);

	test("a nested-list example dedented one level becomes a true top-level card", () => {
		const body = `{"v":1,"type":"text","text":"顶层卡片"}`;
		const text = `- 父项\n  - 子项\n\n\`\`\`z9t-ui\n${body}\n\`\`\`\n`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "card"]);
		expect(reconstruct(text, blocks)).toBe(text);
	});

	test("recovers an unclosed dedicated block only at the next top-level dedicated block", () => {
		const broken = `\`\`\`z9t-ui\n{"v":1,"type":"text","text":"first"}\n\n`;
		const text = `前文\n${broken}${fence(sampleB)}后文`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "invalid", "card", "markdown"]);
		expect(reconstruct(text, blocks)).toBe(text);
		const invalid = blocks[1]!;
		expect(text.slice(invalid.start, invalid.end)).toBe(`\`\`\`z9t-ui\n{"v":1,"type":"text","text":"first"}\n\n`);

		// An example inside a normal code block is never rescued as a card.
		const codeExample = `前文\n\`\`\`z9t-ui\nbroken\n\n\`\`\`markdown\n\`\`\`z9t-ui\n${sampleB}\n\`\`\`\n后文`;
		const codeBlocks = splitAnswer(codeExample, options);
		expect(codeBlocks.some(block => block.kind === "card")).toBe(false);
		expect(reconstruct(codeExample, codeBlocks)).toBe(codeExample);

		// An indented dedicated fence inside a list opened in the broken region is not top-level either.
		const listExample = `前文\n\`\`\`z9t-ui\nbroken\n\n- item\n  \`\`\`z9t-ui\n  ${sampleB}\n  \`\`\`\n后文`;
		const listBlocks = splitAnswer(listExample, options);
		expect(listBlocks.some(block => block.kind === "card")).toBe(false);
		expect(reconstruct(listExample, listBlocks)).toBe(listExample);
	});

	test("still parses a card after a normal fenced code block", () => {
		const text = `\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${fence(sampleB)}`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "card"]);
		expect(reconstruct(text, blocks)).toBe(text);
	});

	test("turns streaming partial JSON into a hidden partial placeholder", () => {
		const full = `正文。\n\n${fence(sampleA)}\n后续正文`;
		const openerEnd = full.indexOf("\n", full.indexOf("```z9t-ui")) + 1;
		for (let length = openerEnd; length < full.length - 8; length++) {
			const slice = full.slice(0, length);
			const blocks = splitAnswer(slice, { streaming: true, truncated: false, shownOffset: 0 });
			const kinds = blocks.map(block => block.kind);
			if (kinds.includes("card")) continue; // closing fence reached with newline
			expect(kinds).toContain("partial");
			// JSON must never leak into accessible markdown during streaming.
			const markdown = blocks
				.filter(block => block.kind === "markdown")
				.map(block => slice.slice(block.start, block.end))
				.join("");
			expect(markdown).not.toContain('"v"');
			expect(markdown).not.toContain("requests");
			expect(reconstruct(slice, blocks)).toBe(slice);
		}
	});

	test("waits for the closing fence newline while streaming", () => {
		const text = `intro\n\n\`\`\`z9t-ui\n${sampleA}\n\`\`\``;
		const blocks = splitAnswer(text, { streaming: true, truncated: false, shownOffset: 0 });
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "partial"]);
		const finished = splitAnswer(`${text}\n`, { streaming: true, truncated: false, shownOffset: 0 });
		expect(finished.map(block => block.kind)).toEqual(["markdown", "card"]);
	});

	test("requires a real newline after the closing fence unless complete and untruncated", () => {
		const body = `{"v":1,"type":"text","text":"测试"}`;
		const card = `\`\`\`z9t-ui\n${body}\n\`\`\``;
		const noNewline = `前文\n\n${card}`;
		expect(splitAnswer(noNewline, { streaming: false, truncated: true, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"pending",
		]);
		expect(splitAnswer(noNewline, { streaming: true, truncated: false, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"partial",
		]);
		expect(splitAnswer(noNewline, { streaming: false, truncated: false, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"card",
		]);
		const withNewline = `${noNewline}\n`;
		expect(splitAnswer(withNewline, { streaming: true, truncated: false, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"card",
		]);
		// CRLF counts as a real terminator; a trailing x makes the line not a closing fence.
		const crlf = `前文\r\n\r\n\`\`\`z9t-ui\r\n${body}\r\n\`\`\`\r\n`;
		expect(splitAnswer(crlf, { streaming: true, truncated: false, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"card",
		]);
		const withX = `前文\n\n${card}x`;
		expect(splitAnswer(withX, options).map(block => block.kind)).toEqual(["markdown", "invalid"]);
	});

	test("does not activate an incomplete opener line while streaming", () => {
		const text = "intro\n```z9t";
		const blocks = splitAnswer(text, { streaming: true, truncated: false, shownOffset: 0 });
		expect(blocks).toEqual([{ kind: "markdown", start: 0, end: text.length }]);
		const withNewline = splitAnswer("intro\n```z9t-ui\n", { streaming: true, truncated: false, shownOffset: 0 });
		expect(withNewline.map(block => block.kind)).toEqual(["markdown", "partial"]);
	});

	test("distinguishes truncated pending blocks from invalid closed blocks", () => {
		const truncated = `intro\n\n\`\`\`z9t-ui\n{"v":1,"type":"text"`;
		expect(splitAnswer(truncated, { streaming: true, truncated: true, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"pending",
		]);
		expect(splitAnswer(truncated, { streaming: false, truncated: true, shownOffset: 0 }).map(block => block.kind)).toEqual([
			"markdown",
			"pending",
		]);
		const invalid = `intro\n\n\`\`\`z9t-ui\nnot json\n\`\`\`\nafter`;
		expect(splitAnswer(invalid, options).map(block => block.kind)).toEqual(["markdown", "invalid", "markdown"]);
		const unclosed = `intro\n\n\`\`\`z9t-ui\n${sampleA}`;
		expect(splitAnswer(unclosed, options).map(block => block.kind)).toEqual(["markdown", "invalid"]);
	});

	test("a mid-slice view (shownOffset > 0) never activates cards", () => {
		const text = fence(sampleA);
		expect(splitAnswer(text, { streaming: false, truncated: false, shownOffset: 100 })).toEqual([
			{ kind: "markdown", start: 0, end: text.length },
		]);
	});

	test("isolates an invalid card and keeps subsequent valid cards", () => {
		const text = `before\n\`\`\`z9t-ui\n{"v":2,"type":"text","text":"x"}\n\`\`\`\n${fence(sampleB)}after`;
		const blocks = splitAnswer(text, options);
		expect(blocks.map(block => block.kind)).toEqual(["markdown", "invalid", "card", "markdown"]);
		expect(reconstruct(text, blocks)).toBe(text);
	});

	test("keeps protocol examples inside raw HTML blocks as Markdown and streaming prefixes never activate", () => {
		const body = `{"v":1,"type":"text","text":"HTML 示例"}`;
		const cases = [
			`<pre>\n\`\`\`z9t-ui\n${body}\n\`\`\`\n</pre>\n`,
			`<script>\n\`\`\`z9t-ui\n${body}\n\`\`\`\n</script>\n`,
			`<textarea>\n\`\`\`z9t-ui\n${body}\n\`\`\`\n</textarea>\n`,
			`<div>\n\`\`\`z9t-ui\n${body}\n\`\`\`\n</div>\n`,
			`<span>\n\`\`\`z9t-ui\n${body}\n\`\`\`\n</span>\n`,
		];
		for (const text of cases) {
			const blocks = splitAnswer(text, options);
			expect(blocks.every(block => block.kind === "markdown")).toBe(true);
			expect(reconstruct(text, blocks)).toBe(text);
			for (let length = 1; length <= text.length; length++) {
				const slice = text.slice(0, length);
				const streaming = splitAnswer(slice, { streaming: true, truncated: false, shownOffset: 0 });
				expect(streaming.some(block => block.kind !== "markdown")).toBe(false);
			}
		}
		const after = `<pre>\n${body}\n</pre>\n\n${fence(sampleB)}`;
		expect(splitAnswer(after, options).map(block => block.kind)).toEqual(["markdown", "card"]);
	});

	test("unterminated HTML comments stay scoped to their list or quote container", () => {
		const body = `{"v":1,"type":"text","text":"评论示例"}`;
		const cases = [
			`> <!--\n> \`\`\`z9t-ui\n> ${body}\n> \`\`\`\n\n${fence(sampleB)}`,
			`- <!--\n  \`\`\`z9t-ui\n  ${body}\n  \`\`\`\n\n${fence(sampleB)}`,
		];
		for (const text of cases) {
			const blocks = splitAnswer(text, options);
			expect(blocks.map(block => block.kind)).toEqual(["markdown", "card"]);
			expect(reconstruct(text, blocks)).toBe(text);
		}
	});

	test("appends after a recovered opener reuse both complete cards without freezing the broken block", () => {
		const first = fence('{"v":1,"type":"text","text":"A"}');
		const broken = "```z9t-ui\nbroken\n";
		const last = fence('{"v":1,"type":"text","text":"C"}');
		const text = first + broken + last;
		const streaming = { ...options, streaming: true };
		const state = createIncrementalSplitState();
		let parses = 0;
		const compare = (snapshot: string, opts = streaming) => {
			const actual = splitAnswerIncremental(snapshot, opts, state, () => parses++);
			expect(actual).toEqual(splitAnswer(snapshot, opts));
		};
		for (let count = 0; count <= 100; count++) compare(text + "文".repeat(count));
		expect(parses).toBe(2);
		compare(text, options);
		compare(text, { ...options, truncated: true });
		compare(first + broken);
		expect(parses).toBe(2);
		compare(first + broken + last.replace("C", "D"));
		compare(text.replace("broken", "改写"), options);
		expect(parses).toBe(4);
	});

	test("incremental split re-evaluates recovered unclosed block kinds across option changes", () => {
		const text = `\`\`\`z9t-ui\nbroken\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"x"}\n\`\`\`\n`;
		const state = createIncrementalSplitState();
		const opts = (streaming: boolean, truncated: boolean) => ({ streaming, truncated, shownOffset: 0 });
		const streaming = splitAnswerIncremental(text, opts(true, false), state);
		expect(streaming).toEqual(splitAnswer(text, opts(true, false)));
		expect(streaming.map(block => block.kind)).toEqual(["partial", "card"]);
		const final = splitAnswerIncremental(text, opts(false, false), state);
		expect(final).toEqual(splitAnswer(text, opts(false, false)));
		expect(final.map(block => block.kind)).toEqual(["invalid", "card"]);
		const truncated = splitAnswerIncremental(text, opts(false, true), state);
		expect(truncated).toEqual(splitAnswer(text, opts(false, true)));
		expect(truncated.map(block => block.kind)).toEqual(["pending", "card"]);
		const backToStreaming = splitAnswerIncremental(text, opts(true, false), state);
		expect(backToStreaming).toEqual(splitAnswer(text, opts(true, false)));
		expect(backToStreaming.map(block => block.kind)).toEqual(["partial", "card"]);
	});

	test("incremental split matches full parsing when an unclosed tail is rewritten into prefix context", () => {
		const listPrefix = `- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {"v":1,"type":"text","text":"示例"}\n  \`\`\`\n`;
		const listStep1 = `${listPrefix}\`\`\`z9t-ui\nbroken\n`;
		const listStep2 = `${listPrefix}  - 续子项\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"卡片"}\n\`\`\`\n`;
		const streaming = { streaming: true, truncated: false, shownOffset: 0 };
		const listState = createIncrementalSplitState();
		expect(splitAnswerIncremental(listStep1, streaming, listState)).toEqual(splitAnswer(listStep1, streaming));
		const rewritten = splitAnswerIncremental(listStep2, streaming, listState);
		expect(rewritten).toEqual(splitAnswer(listStep2, streaming));
		expect(rewritten.map(block => block.kind)).toEqual(["markdown", "card"]);
		expect(reconstruct(listStep2, rewritten)).toBe(listStep2);
		// Rollback to the unclosed tail and rewrite again still matches full parsing.
		expect(splitAnswerIncremental(listStep1, streaming, listState)).toEqual(splitAnswer(listStep1, streaming));
		expect(splitAnswerIncremental(listStep2, streaming, listState)).toEqual(splitAnswer(listStep2, streaming));

		const fenceStep1 = "```\n```\n~~~\n~~~\n```z9t-ui\nbroken\n";
		const fenceStep2 = "```\n```\n~~~\n~~~\n```z9t-ui";
		const fenceState = createIncrementalSplitState();
		expect(splitAnswerIncremental(fenceStep1, streaming, fenceState)).toEqual(splitAnswer(fenceStep1, streaming));
		const fenceRewritten = splitAnswerIncremental(fenceStep2, streaming, fenceState);
		expect(fenceRewritten).toEqual(splitAnswer(fenceStep2, streaming));
		expect(fenceRewritten.map(block => block.kind)).toEqual(["markdown"]);
		expect(reconstruct(fenceStep2, fenceRewritten)).toBe(fenceStep2);
	});

	test("incremental split matches full parsing across rewrite, rollback and option transitions", () => {
		const listPrefix = `- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {"v":1,"type":"text","text":"示例"}\n  \`\`\`\n`;
		const listStep1 = `${listPrefix}\`\`\`z9t-ui\nbroken\n`;
		const listStep2 = `${listPrefix}  - 续子项\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"卡片"}\n\`\`\`\n尾文。`;
		const listStep3 = `${listPrefix}  - 续子项\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"新卡片"}\n\`\`\`\n尾文。`;
		const fenceStep1 = "```\n```\n~~~\n~~~\n```z9t-ui\nbroken\n";
		const fenceStep2 = "```\n```\n~~~\n~~~\n```z9t-ui";
		const sequences = [
			[listStep1, listStep2, listStep1, listStep3, listStep2],
			[fenceStep1, fenceStep2, fenceStep1, `${fenceStep2}\n尾文。`],
		];
		const optionPairs = [
			[true, false],
			[true, true],
			[false, false],
			[false, true],
		] as const;
		for (const sequence of sequences) {
			const state = createIncrementalSplitState();
			for (const [stepIndex, text] of sequence.entries()) {
				for (const [streaming, truncated] of optionPairs) {
					const opts = { streaming, truncated, shownOffset: 0 };
					const incremental = splitAnswerIncremental(text, opts, state);
					expect(incremental).toEqual(splitAnswer(text, opts));
					expect(reconstruct(text, incremental)).toBe(text);
				}
				if (stepIndex === sequence.length - 1) {
					for (const [streaming, truncated] of optionPairs) {
						const opts = { streaming, truncated, shownOffset: 0 };
						expect(splitAnswerIncremental(text, opts, state)).toEqual(splitAnswer(text, opts));
					}
				}
			}
		}
	});

	test("incremental split matches full parsing across mixed option sequences", () => {
		const recovered = `\`\`\`z9t-ui\nbroken\n\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"x"}\n\`\`\`\n`;
		const samples = [
			recovered,
			`结论。\r\n\r\n\`\`\`z9t-ui\r\n{"v":1,"type":"text","text":"CRLF"}\r\n\`\`\`\r\n尾文。`,
			`- 父项\n  - 子项\n\n  \`\`\`z9t-ui\n  {"v":1,"type":"text","text":"示例"}\n  \`\`\`\n\n${fence(sampleA)}尾文。`,
			`<pre>\n\`\`\`z9t-ui\n{"v":1,"type":"text","text":"HTML"}\n\`\`\`\n</pre>\n\n${fence(sampleB)}尾文。`,
		];
		const optionPairs = [
			[true, false],
			[true, true],
			[false, false],
			[false, true],
			[true, false],
			[false, true],
			[false, false],
		] as const;
		for (const sample of samples) {
			const state = createIncrementalSplitState();
			for (const [streaming, truncated] of optionPairs) {
				const opts = { streaming, truncated, shownOffset: 0 };
				const incremental = splitAnswerIncremental(sample, opts, state);
				expect(incremental).toEqual(splitAnswer(sample, opts));
				expect(reconstruct(sample, incremental)).toBe(sample);
			}
			const stateWithAppends = createIncrementalSplitState();
			for (let length = 1; length <= sample.length; length++) {
				const [streaming, truncated] = optionPairs[length % optionPairs.length]!;
				const opts = { streaming, truncated, shownOffset: 0 };
				const slice = sample.slice(0, length);
				expect(splitAnswerIncremental(slice, opts, stateWithAppends)).toEqual(splitAnswer(slice, opts));
			}
		}
	});

	test("incremental split matches full parsing across appends, rewrites, rollbacks and context", () => {
		const state = createIncrementalSplitState();
		const prefix = `参考[文档][docs]。\n\n- 列表\n\n${fence(sampleA)}\n\n[docs]: https://example.com/reference\n\n`;
		const full = `${prefix}后续正文。\n\n\`\`\`ts\nconst a = 1;\n\`\`\`\n\n${fence(sampleB)}结尾。`;
		const compare = (text: string, opts = options) => {
			const incremental = splitAnswerIncremental(text, opts, state);
			expect(incremental).toEqual(splitAnswer(text, opts));
			expect(reconstruct(text, incremental)).toBe(text);
		};
		for (let length = 1; length <= full.length; length++) {
			const streaming = { streaming: true, truncated: false, shownOffset: 0 };
			compare(full.slice(0, length), streaming);
		}
		compare(full);
		compare(full, { streaming: false, truncated: true, shownOffset: 0 });
		// Rollback after a stable closed card re-confirms only the tail.
		const beforeTail = full.slice(0, full.indexOf("后续正文"));
		compare(beforeTail);
		compare(full);
		// Rewriting card content invalidates the stable prefix and reparses.
		const rewritten = full.replace("月费用试算", "新方案试算");
		compare(rewritten);
		// Slice-boundary changes fall back to the safe Markdown path.
		const shifted = splitAnswerIncremental(rewritten, { streaming: false, truncated: false, shownOffset: 100 }, state);
		expect(shifted).toEqual([{ kind: "markdown", start: 0, end: rewritten.length }]);
		compare(rewritten);
		// Recovering from an unclosed block still matches full parsing.
		const broken = `\`\`\`z9t-ui\nbroken\n\n${fence(sampleB)}`;
		compare(broken);
	});

	test("caps activation at four cards per answer without repeated parsing", () => {
		const text = Array.from({ length: 6 }, () => fence(sampleC)).join("\n");
		const blocks = splitAnswer(text, options);
		expect(blocks.filter(block => block.kind === "card")).toHaveLength(4);
		expect(blocks.filter(block => block.kind === "invalid")).toHaveLength(2);
		expect(reconstruct(text, blocks)).toBe(text);
	});
});

describe("uiCardText", () => {
	test("projects sample A inputs and the default result", () => {
		const card = cardOf(sampleA);
		const text = uiCardText(card);
		expect(text).toContain("月费用试算");
		expect(text).toContain("每月请求次数：1,000");
		expect(text).toContain("单价（美元）：0.02");
		expect(text).toContain("周期：每月");
		expect(text).toContain("预计费用：20 USD");
	});

	test("projects trial values from a state override", () => {
		const card = cardOf(sampleA);
		expect(uiCardText(card, { requests: 5000, price: 0.02, months: 1 })).toContain("预计费用：100 USD");
		expect(uiCardText(card, { requests: 5000, price: 0.02, months: 12 })).toContain("预计费用：1,200 USD");
		expect(uiCardText(card, { requests: 5000, price: 0.03, months: 12 })).toContain("预计费用：1,800 USD");
		expect(uiCardText(card, { requests: 5000, price: 0.03, months: 12 })).toContain("周期：每年");
		expect(uiCardText(card, { requests: 5000, price: 0.03, months: 12 })).toContain("每月请求次数：5,000");
	});

	test("includes unselected tabs, collapsed sections, table headers and rows", () => {
		const tabs = uiCardText(cardOf(sampleB));
		expect(tabs).toContain("三种方案耗时");
		expect(tabs).toContain("【对比】");
		expect(tabs).toContain("方案 A：120 ms");
		expect(tabs).toContain("【数据】");
		expect(tabs).toContain("方案 | 耗时（ms）");
		expect(tabs).toContain("A | 120");
		const grid = uiCardText(cardOf(sampleC));
		expect(grid).toContain("完成率：75 %");
		expect(grid).toContain("任务构成");
		expect(grid).toContain("已完成：30");
		expect(grid).toContain("待处理：10");
		expect(grid).toContain("合计：40");
		expect(grid).toContain("第 1 周：3 项");
		expect(grid).toContain("第 4 周：30 项");
		expect(grid).toContain("统计口径");
		expect(grid).toContain("按本月首次登记的 40 项任务计算");
	});

	test("marks runtime expression failures without throwing", () => {
		const card = cardOf(
			JSON.stringify({ v: 1, type: "metric", label: "商", value: { expr: "a / b" }, state: { a: 1, b: 0 } }),
		);
		expect(uiCardText(card)).toContain("商：暂时无法计算");
		expect(uiCardText(card, { a: 6, b: 2 })).toContain("商：3");
		const literal = cardOf(
			JSON.stringify({ v: 1, type: "metric", label: "字面", value: "[链接](https://example.com)" }),
		);
		expect(uiCardText(literal)).toContain("字面：[链接](https://example.com)");
	});

	test("rounds tiny decimal values consistently in card text and keeps unrelated metrics", () => {
		const card = cardOf(
			JSON.stringify({
				v: 1,
				type: "grid",
				state: { tiny: 0.0000005 },
				children: [
					{ type: "metric", label: "上舍", value: { expr: "round(0.0000005, 6)" } },
					{ type: "metric", label: "负舍", value: { expr: "round(-0.0000005, 6)" } },
					{ type: "metric", label: "零", value: { expr: "round(0.0000001, 2)" } },
					{ type: "metric", label: "变量", value: { expr: "round(tiny, 6)" } },
					{ type: "metric", label: "除法", value: { expr: "round(1 / 2000000, 6)" } },
					{ type: "metric", label: "失败", value: { expr: "1 / 0" } },
					{ type: "metric", label: "无关", value: 42 },
					{ type: "text", text: "其余内容正常" },
				],
			}),
		);
		const text = uiCardText(card);
		expect(text).toContain("上舍：0.000001");
		expect(text).toContain("负舍：-0.000001");
		expect(text).toContain("零：0");
		expect(text).not.toContain("零：-0");
		expect(text).toContain("变量：0.000001");
		expect(text).toContain("除法：0.000001");
		expect(text).toContain("失败：暂时无法计算");
		expect(text).toContain("无关：42");
		expect(text).toContain("其余内容正常");
	});
});

describe("projectIntelligentUiText", () => {
	test("replaces valid cards with readable text and leaves ordinary Markdown alone", () => {
		const plain = "普通回答，没有卡片。\n\n```ts\nconst a = 1;\n```\n";
		expect(projectIntelligentUiText(plain)).toBe(plain);
		const rich = `开头结论。\n\n${fence(sampleA)}\n结尾。`;
		const projected = projectIntelligentUiText(rich);
		expect(projected).toContain("开头结论。");
		expect(projected).toContain("预计费用：20 USD");
		expect(projected).toContain("结尾。");
		expect(projected).not.toContain("```z9t-ui");
		expect(projected).not.toContain('"requests"');
		const broken = "前\n```z9t-ui\n{broken}\n```\n后";
		expect(projectIntelligentUiText(broken)).toBe(broken);
	});

	test("restores the newline consumed by the closing fence for LF and CRLF", () => {
		const metric = '{"v":1,"type":"metric","label":"件数","value":12}';
		const lf = `\`\`\`z9t-ui\n${metric}\n\`\`\``;
		expect(projectIntelligentUiText(lf)).toBe("件数：12");
		expect(projectIntelligentUiText(`${lf}\n34 人参加`)).toBe("件数：12\n34 人参加");
		expect(projectIntelligentUiText(`${lf}\n34 人参加\n`)).toBe("件数：12\n34 人参加\n");
		const crlf = `\`\`\`z9t-ui\r\n${metric}\r\n\`\`\``;
		expect(projectIntelligentUiText(`${crlf}\r\n34 人参加`)).toBe("件数：12\r\n34 人参加");
		expect(projectIntelligentUiText(`${crlf}\r\n34 人参加\r\n`)).toBe("件数：12\r\n34 人参加\r\n");
	});

	test("keeps adjacent cards, headings, lists and empty segments separated", () => {
		const card = (value: number) =>
			`\`\`\`z9t-ui\n{"v":1,"type":"metric","label":"件数","value":${value}}\n\`\`\``;
		const first = card(12);
		const second = card(34);
		expect(projectIntelligentUiText(`${first}\n${second}`)).toBe("件数：12\n件数：34");
		expect(projectIntelligentUiText(`${first}\n# 标题\n- 列表`)).toBe("件数：12\n# 标题\n- 列表");
		expect(projectIntelligentUiText(`${first}\n\n${second}\n`)).toBe("件数：12\n\n件数：34\n");
		expect(projectIntelligentUiText(`${first}\n`)).toBe("件数：12\n");
	});

	test("leaves protocol examples in lists and outer fences untouched", () => {
		const metric = '{"v":1,"type":"metric","label":"件数","value":12}';
		const cases = [
			`- 父项\n\n  \`\`\`z9t-ui\n  ${metric}\n  \`\`\`\n`,
			`\`\`\`\`markdown\n\`\`\`z9t-ui\n${metric}\n\`\`\`\n\`\`\`\`\n`,
			`    \`\`\`z9t-ui\n    ${metric}\n    \`\`\`\n`,
		];
		for (const text of cases) expect(projectIntelligentUiText(text)).toBe(text);
	});
});

describe("settings.save answerUi", () => {
	const command = (values: Record<string, unknown>) =>
		parseGuiCommand({
			v: 1,
			type: "settings.save",
			commandId: "c1",
			controllerId: "w1",
			target: { kind: "workspace", projectId: "p" },
			revision: "r",
			values: { approval: "auto", searchLimit: 5, ...values },
		}) as Extract<GuiCommand, { type: "settings.save" }>;
	test("accepts each mode and old clients without the field", () => {
		for (const answerUi of ["plain", "auto", "rich"] as const)
			expect(command({ answerUi }).values.answerUi).toBe(answerUi);
		expect(command({}).values.answerUi).toBeUndefined();
	});
	test("rejects an invalid mode before saving", () => {
		expect(() => command({ answerUi: "rich2" })).toThrow(GuiProtocolError);
	});
});
