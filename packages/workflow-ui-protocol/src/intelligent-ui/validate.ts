/**
 * Strict v1 card validation. Every value enters as `unknown`; unknown fields,
 * unknown node types, dangerous keys, control characters, incomplete arrays
 * and every resource overrun reject the whole card with a typed reason.
 */

import {
	UI_CARD_VERSION,
	UI_FORBIDDEN_VARIABLE_NAMES,
	UI_MAX_ABS_VALUE,
	UI_MAX_BAR_ITEMS,
	UI_MAX_CHILDREN,
	UI_MAX_DATA_POINTS,
	UI_MAX_DEPTH,
	UI_MAX_JSON_CHARS,
	UI_MAX_LINE_POINTS,
	UI_MAX_NODES,
	UI_MAX_OPTIONS,
	UI_MAX_PIE_ITEMS,
	UI_MAX_SHORT_TEXT_CHARS,
	UI_MAX_STATE_VARS,
	UI_MAX_TABLE_COLUMNS,
	UI_MAX_TABLE_ROWS,
	UI_MAX_TABS,
	UI_MAX_TEXT_CHARS,
	UI_MAX_TITLE_CHARS,
	UI_MAX_UNIT_CHARS,
	UI_MIN_OPTIONS,
	UI_MIN_TABS,
	UI_VARIABLE_NAME_PATTERN,
	type UiCard,
	type UiChartPoint,
	type UiNode,
	type UiResult,
	type UiSelectOption,
	type UiState,
	type UiTab,
} from "./contract";
import { compileUiExpression } from "./expression";

type FailureReason = Extract<UiResult, { ok: false }>["reason"];

class UiValidationError extends Error {
	readonly reason: FailureReason;
	constructor(reason: FailureReason) {
		super(reason);
		this.reason = reason;
	}
}

function fail(reason: FailureReason): never {
	throw new UiValidationError(reason);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) fail("schema");
	}
}

/** Plain text may contain newlines/tabs but no other control or bidi-override characters. */
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

function boundedText(value: unknown, maxChars: number, options: { allowEmpty?: boolean } = {}): string {
	if (typeof value !== "string") fail("schema");
	if (!UNSAFE_TEXT.test(value)) {
		if (value.length > maxChars) fail("limit");
		if (!options.allowEmpty && value.trim().length === 0) fail("schema");
		return value;
	}
	fail("schema");
}

function optionalBoundedText(
	value: Record<string, unknown>,
	key: string,
	maxChars: number,
	options: { allowEmpty?: boolean } = {},
): string | undefined {
	const raw = value[key];
	if (raw === undefined) return undefined;
	return boundedText(raw, maxChars, options);
}

function boundedNumber(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) fail("schema");
	if (Math.abs(value) > UI_MAX_ABS_VALUE) fail("limit");
	return value;
}

function optionalBoundedNumber(value: Record<string, unknown>, key: string): number | undefined {
	const raw = value[key];
	if (raw === undefined) return undefined;
	return boundedNumber(raw);
}

function arrayOf(value: unknown, min: number, max: number): unknown[] {
	if (!Array.isArray(value)) fail("schema");
	if (value.length < min) fail("schema");
	if (value.length > max) fail("limit");
	for (const item of value) if (item === undefined) fail("schema");
	return value;
}

const NODE_KEYS: Record<UiNode["type"], readonly string[]> = {
	stack: ["type", "title", "children"],
	row: ["type", "title", "children"],
	grid: ["type", "title", "children"],
	tabs: ["type", "title", "tabs"],
	collapse: ["type", "title", "children"],
	text: ["type", "title", "text"],
	metric: ["type", "title", "label", "value", "unit"],
	barChart: ["type", "title", "data", "unit"],
	lineChart: ["type", "title", "data", "unit"],
	pieChart: ["type", "title", "data", "unit"],
	table: ["type", "title", "columns", "rows"],
	slider: ["type", "title", "label", "bind", "min", "max", "step"],
	numberInput: ["type", "title", "label", "bind", "min", "max", "step"],
	select: ["type", "title", "label", "bind", "options"],
};

const NODE_TYPES = new Set<string>(Object.keys(NODE_KEYS));

interface ValidationContext {
	variables: ReadonlySet<string>;
	state: UiState;
	writers: Set<string>;
	nodes: number;
	dataPoints: number;
}

function closeEnough(left: number, right: number): boolean {
	const scale = Math.max(1, Math.abs(left), Math.abs(right));
	return Math.abs(left - right) <= 1e-9 * scale;
}

function alignedToStep(value: number, base: number, step: number): boolean {
	const quotient = (value - base) / step;
	return closeEnough(quotient, Math.round(quotient));
}

function validateLabel(node: Record<string, unknown>, key = "label"): string {
	const label = boundedText(node[key], UI_MAX_TITLE_CHARS);
	return label;
}

function validateBind(node: Record<string, unknown>, ctx: ValidationContext): { bind: string; initial: number } {
	const bind = boundedText(node.bind, 64);
	if (!UI_VARIABLE_NAME_PATTERN.test(bind) || UI_FORBIDDEN_VARIABLE_NAMES.has(bind)) fail("binding");
	if (!ctx.variables.has(bind) || !Object.hasOwn(ctx.state, bind)) fail("binding");
	if (ctx.writers.has(bind)) fail("binding");
	ctx.writers.add(bind);
	const initial = ctx.state[bind]!;
	return { bind, initial };
}

function validateChildren(
	input: unknown,
	ctx: ValidationContext,
	depth: number,
): UiNode[] {
	const children = arrayOf(input, 1, UI_MAX_CHILDREN);
	return children.map(child => validateNode(child, ctx, depth + 1, false));
}

function validateData(
	input: unknown,
	ctx: ValidationContext,
	maxItems: number,
	nonNegative: boolean,
): UiChartPoint[] {
	const raw = arrayOf(input, 1, maxItems);
	ctx.dataPoints += raw.length;
	if (ctx.dataPoints > UI_MAX_DATA_POINTS) fail("limit");
	const points: UiChartPoint[] = [];
	let total = 0;
	for (const item of raw) {
		if (!Array.isArray(item) || item.length !== 2) fail("schema");
		const label = boundedText(item[0], UI_MAX_TITLE_CHARS);
		const value = boundedNumber(item[1]);
		if (nonNegative && value < 0) fail("schema");
		total += value;
		points.push([label, value]);
	}
	if (nonNegative && total <= 0) fail("schema");
	return points;
}

function validateMetricValue(
	raw: unknown,
	ctx: ValidationContext,
): number | string | { expr: string } {
	if (typeof raw === "number") return boundedNumber(raw);
	if (typeof raw === "string") return boundedText(raw, UI_MAX_SHORT_TEXT_CHARS);
	if (!isPlainObject(raw)) fail("schema");
	onlyKeys(raw, ["expr"]);
	const expr = raw.expr;
	if (typeof expr !== "string" || expr.trim().length === 0) fail("expression");
	const compiled = compileUiExpression(expr, ctx.variables);
	if (!compiled.ok) fail("expression");
	return { expr };
}

function validateNode(
	input: unknown,
	ctx: ValidationContext,
	depth: number,
	root: boolean,
): UiNode {
	if (!isPlainObject(input)) fail("schema");
	ctx.nodes++;
	if (ctx.nodes > UI_MAX_NODES) fail("limit");
	if (depth > UI_MAX_DEPTH) fail("limit");
	const type = input.type;
	if (typeof type !== "string" || !NODE_TYPES.has(type)) fail("schema");
	const allowed = [...NODE_KEYS[type as UiNode["type"]]];
	if (root) allowed.push("v", "state");
	onlyKeys(input, allowed);
	const title = optionalBoundedText(input, "title", UI_MAX_TITLE_CHARS);
	const withTitle = <T extends object>(node: T): T => (title === undefined ? node : { ...node, title });

	switch (type) {
		case "stack":
		case "row":
		case "grid":
			return withTitle({
				type,
				children: validateChildren(input.children, ctx, depth),
			} as UiNode);
		case "tabs": {
			const rawTabs = arrayOf(input.tabs, UI_MIN_TABS, UI_MAX_TABS);
			const seen = new Set<string>();
			const tabs: UiTab[] = [];
			for (const rawTab of rawTabs) {
				if (!isPlainObject(rawTab)) fail("schema");
				onlyKeys(rawTab, ["label", "children"]);
				const label = boundedText(rawTab.label, UI_MAX_TITLE_CHARS);
				if (seen.has(label)) fail("schema");
				seen.add(label);
				tabs.push({ label, children: validateChildren(rawTab.children, ctx, depth) });
			}
			return withTitle({ type: "tabs", tabs } as UiNode);
		}
		case "collapse": {
			if (title === undefined) fail("schema");
			return {
				type: "collapse",
				title,
				children: validateChildren(input.children, ctx, depth),
			} as UiNode;
		}
		case "text":
			return withTitle({
				type: "text",
				text: boundedText(input.text, UI_MAX_TEXT_CHARS),
			} as UiNode);
		case "metric": {
			const label = validateLabel(input);
			const value = validateMetricValue(input.value, ctx);
			const unit = optionalBoundedText(input, "unit", UI_MAX_UNIT_CHARS);
			return withTitle({
				type: "metric",
				label,
				value,
				...(unit === undefined ? {} : { unit }),
			} as UiNode);
		}
		case "barChart":
		case "lineChart":
		case "pieChart": {
			const data = validateData(
				input.data,
				ctx,
				type === "barChart" ? UI_MAX_BAR_ITEMS : type === "lineChart" ? UI_MAX_LINE_POINTS : UI_MAX_PIE_ITEMS,
				type === "pieChart",
			);
			const unit = optionalBoundedText(input, "unit", UI_MAX_UNIT_CHARS);
			return withTitle({
				type,
				data,
				...(unit === undefined ? {} : { unit }),
			} as UiNode);
		}
		case "table": {
			const rawColumns = arrayOf(input.columns, 1, UI_MAX_TABLE_COLUMNS);
			const columns = rawColumns.map(column => boundedText(column, UI_MAX_TITLE_CHARS));
			const rawRows = arrayOf(input.rows, 1, UI_MAX_TABLE_ROWS);
			if (columns.length * rawRows.length > UI_MAX_DATA_POINTS - ctx.dataPoints) fail("limit");
			ctx.dataPoints += columns.length * rawRows.length;
			const columnTypes: (string | undefined)[] = new Array(columns.length).fill(undefined);
			const rows: (string | number)[][] = [];
			for (const rawRow of rawRows) {
				if (!Array.isArray(rawRow)) fail("schema");
				if (rawRow.length !== columns.length) fail("schema");
				const row: (string | number)[] = [];
				for (let column = 0; column < columns.length; column++) {
					const cell = rawRow[column];
					const cellType = typeof cell;
					if (cellType !== "string" && cellType !== "number") fail("schema");
					if (columnTypes[column] === undefined) columnTypes[column] = cellType;
					else if (columnTypes[column] !== cellType) fail("schema");
					row.push(
						cellType === "number"
							? boundedNumber(cell)
							: boundedText(cell, UI_MAX_SHORT_TEXT_CHARS, { allowEmpty: true }),
					);
				}
				rows.push(row);
			}
			return withTitle({ type: "table", columns, rows } as UiNode);
		}
		case "slider": {
			const label = validateLabel(input);
			const min = boundedNumber(input.min);
			const max = boundedNumber(input.max);
			if (!(min < max)) fail("schema");
			const step = optionalBoundedNumber(input, "step") ?? 1;
			if (!(step > 0)) fail("schema");
			const { bind, initial } = validateBind(input, ctx);
			const tolerance = 1e-9 * Math.max(1, Math.abs(min), Math.abs(max), Math.abs(step));
			if (initial < min - tolerance || initial > max + tolerance || !alignedToStep(initial, min, step))
				fail("binding");
			return withTitle({
				type: "slider",
				label,
				bind,
				min,
				max,
				step,
			} as UiNode);
		}
		case "numberInput": {
			const label = validateLabel(input);
			const min = optionalBoundedNumber(input, "min");
			const max = optionalBoundedNumber(input, "max");
			if (min !== undefined && max !== undefined && !(min < max)) fail("schema");
			const step = optionalBoundedNumber(input, "step");
			if (step !== undefined && !(step > 0)) fail("schema");
			const { bind, initial } = validateBind(input, ctx);
			const tolerance = 1e-9 * Math.max(1, Math.abs(min ?? 0), Math.abs(max ?? 0), Math.abs(step ?? 0));
			if (min !== undefined && initial < min - tolerance) fail("binding");
			if (max !== undefined && initial > max + tolerance) fail("binding");
			if (step !== undefined && !alignedToStep(initial, min ?? 0, step)) fail("binding");
			return withTitle({
				type: "numberInput",
				label,
				bind,
				...(min === undefined ? {} : { min }),
				...(max === undefined ? {} : { max }),
				...(step === undefined ? {} : { step }),
			} as UiNode);
		}
		case "select": {
			const label = validateLabel(input);
			const rawOptions = arrayOf(input.options, UI_MIN_OPTIONS, UI_MAX_OPTIONS);
			const seen = new Set<number>();
			const options: UiSelectOption[] = [];
			for (const rawOption of rawOptions) {
				if (!isPlainObject(rawOption)) fail("schema");
				onlyKeys(rawOption, ["label", "value"]);
				const optionLabel = boundedText(rawOption.label, UI_MAX_TITLE_CHARS);
				const optionValue = boundedNumber(rawOption.value);
				if (seen.has(optionValue)) fail("schema");
				seen.add(optionValue);
				options.push({ label: optionLabel, value: optionValue });
			}
			const { bind, initial } = validateBind(input, ctx);
			if (!options.some(option => option.value === initial)) fail("binding");
			return withTitle({ type: "select", label, bind, options } as UiNode);
		}
	}
	// Exhaustive: every known type returns above.
	fail("schema");
}

function parseState(input: unknown): { state: UiState; variables: ReadonlySet<string> } {
	if (input === undefined) return { state: {}, variables: new Set() };
	if (!isPlainObject(input)) fail("schema");
	const keys = Object.keys(input);
	if (keys.length > UI_MAX_STATE_VARS) fail("limit");
	const entries: [string, number][] = [];
	for (const key of keys) {
		if (key.length === 0 || key.length > 32 || !UI_VARIABLE_NAME_PATTERN.test(key)) fail("schema");
		if (UI_FORBIDDEN_VARIABLE_NAMES.has(key)) fail("schema");
		const raw = input[key];
		if (typeof raw !== "number" || !Number.isFinite(raw)) fail("schema");
		if (Math.abs(raw) > UI_MAX_ABS_VALUE) fail("limit");
		entries.push([key, raw]);
	}
	const state: Record<string, number> = Object.create(null) as Record<string, number>;
	for (const [key, value] of entries) state[key] = value;
	return { state: Object.freeze(state), variables: new Set(keys) };
}

/** Validate an already-parsed JSON value (mainly for tests and internal reuse). */
export function validateUiCard(input: unknown): UiResult {
	if (!isPlainObject(input)) return { ok: false, reason: "json" };
	try {
		if (input.v !== UI_CARD_VERSION) fail("version");
		const { state, variables } = parseState(input.state);
		const ctx: ValidationContext = { variables, state, writers: new Set(), nodes: 0, dataPoints: 0 };
		const node = validateNode(input, ctx, 1, true);
		const card: UiCard = {
			...node,
			v: UI_CARD_VERSION,
			...(input.state === undefined ? {} : { state }),
		};
		return { ok: true, card };
	} catch (error) {
		if (error instanceof UiValidationError) return { ok: false, reason: error.reason };
		return { ok: false, reason: "schema" };
	}
}

/**
 * Parse and validate one v1 card JSON body. The length bound is checked before
 * JSON.parse so an oversized answer is never tokenized.
 */
export function parseUiCard(json: string): UiResult {
	if (typeof json !== "string") return { ok: false, reason: "json" };
	if (json.length > UI_MAX_JSON_CHARS) return { ok: false, reason: "limit" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		return { ok: false, reason: "json" };
	}
	if (!isPlainObject(parsed)) return { ok: false, reason: "json" };
	return validateUiCard(parsed);
}
