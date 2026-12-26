/**
 * Browser-safe contract for the v1 z9t intelligent UI cards.
 *
 * Everything here is data-only: no DOM, no filesystem, no process globals and
 * no script execution. The same module runs in the Bun server and the browser
 * bundle.
 */

export type UiMode = "plain" | "auto" | "rich";

export const UI_MODES: readonly UiMode[] = ["plain", "auto", "rich"] as const;
export const UI_CARD_VERSION = 1 as const;
export const UI_FENCE_LANGUAGE = "z9t-ui";

/** Resource budget for one answer and one card (v1, see docs/workflow-agent-intelligent-ui.md). */
export const UI_MAX_JSON_CHARS = 16_384;
export const UI_MAX_CARDS_PER_ANSWER = 4;
export const UI_MAX_NODES = 64;
export const UI_MAX_DEPTH = 6;
export const UI_MAX_CHILDREN = 16;
export const UI_MAX_TITLE_CHARS = 100;
export const UI_MAX_TEXT_CHARS = 1_000;
export const UI_MAX_SHORT_TEXT_CHARS = 256;
export const UI_MAX_UNIT_CHARS = 24;
export const UI_MAX_LINE_POINTS = 120;
export const UI_MAX_BAR_ITEMS = 30;
export const UI_MAX_PIE_ITEMS = 8;
export const UI_MAX_TABLE_ROWS = 100;
export const UI_MAX_TABLE_COLUMNS = 10;
export const UI_MAX_DATA_POINTS = 1_000;
export const UI_MAX_STATE_VARS = 16;
export const UI_MAX_ABS_VALUE = 1e12;
export const UI_MAX_TABS = 6;
export const UI_MIN_TABS = 2;
export const UI_MAX_OPTIONS = 20;
export const UI_MIN_OPTIONS = 2;
export const UI_MAX_EXPR_CHARS = 160;
export const UI_MAX_EXPR_TOKENS = 64;
export const UI_MAX_EXPR_DEPTH = 12;
export const UI_MAX_EXPR_NODES = 64;

export type UiState = Readonly<Record<string, number>>;

export interface UiNodeBase {
	type: string;
	title?: string;
}

export interface UiStackNode extends UiNodeBase {
	type: "stack";
	children: UiNode[];
}

export interface UiRowNode extends UiNodeBase {
	type: "row";
	children: UiNode[];
}

export interface UiGridNode extends UiNodeBase {
	type: "grid";
	children: UiNode[];
}

export interface UiTab {
	label: string;
	children: UiNode[];
}

export interface UiTabsNode extends UiNodeBase {
	type: "tabs";
	tabs: UiTab[];
}

export interface UiCollapseNode extends UiNodeBase {
	type: "collapse";
	title: string;
	children: UiNode[];
}

export interface UiTextNode extends UiNodeBase {
	type: "text";
	text: string;
}

export interface UiMetricExpression {
	expr: string;
}

export type UiMetricValue = number | string | UiMetricExpression;

export interface UiMetricNode extends UiNodeBase {
	type: "metric";
	label: string;
	value: UiMetricValue;
	unit?: string;
}

export type UiChartPoint = [string, number];

export interface UiBarChartNode extends UiNodeBase {
	type: "barChart";
	data: UiChartPoint[];
	unit?: string;
}

export interface UiLineChartNode extends UiNodeBase {
	type: "lineChart";
	data: UiChartPoint[];
	unit?: string;
}

export interface UiPieChartNode extends UiNodeBase {
	type: "pieChart";
	data: UiChartPoint[];
	unit?: string;
}

export interface UiTableNode extends UiNodeBase {
	type: "table";
	columns: string[];
	rows: (string | number)[][];
}

export interface UiSliderNode extends UiNodeBase {
	type: "slider";
	label: string;
	bind: string;
	min: number;
	max: number;
	step?: number;
}

export interface UiNumberInputNode extends UiNodeBase {
	type: "numberInput";
	label: string;
	bind: string;
	min?: number;
	max?: number;
	step?: number;
}

export interface UiSelectOption {
	label: string;
	value: number;
}

export interface UiSelectNode extends UiNodeBase {
	type: "select";
	label: string;
	bind: string;
	options: UiSelectOption[];
}

export type UiNode =
	| UiStackNode
	| UiRowNode
	| UiGridNode
	| UiTabsNode
	| UiCollapseNode
	| UiTextNode
	| UiMetricNode
	| UiBarChartNode
	| UiLineChartNode
	| UiPieChartNode
	| UiTableNode
	| UiSliderNode
	| UiNumberInputNode
	| UiSelectNode;

export type UiCard = UiNode & { v: 1; state?: UiState };

export type UiResult =
	| { ok: true; card: UiCard }
	| { ok: false; reason: "json" | "version" | "schema" | "limit" | "binding" | "expression" };

export type UiBlock =
	| { kind: "markdown"; start: number; end: number }
	| { kind: "card"; start: number; end: number; card: UiCard }
	| { kind: "pending" | "partial" | "invalid"; start: number; end: number };

export interface SplitAnswerOptions {
	streaming: boolean;
	truncated: boolean;
	shownOffset: number;
}

/** Names that may never be used as state variables or expression identifiers. */
export const UI_FORBIDDEN_VARIABLE_NAMES: ReadonlySet<string> = new Set([
	"constructor",
	"prototype",
	"__proto__",
	"toString",
	"valueOf",
	"toLocaleString",
	"hasOwnProperty",
	"isPrototypeOf",
	"propertyIsEnumerable",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
	"eval",
	"arguments",
	"Function",
	"min",
	"max",
	"abs",
	"round",
	// JavaScript keywords and reserved words.
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"import",
	"in",
	"instanceof",
	"new",
	"null",
	"return",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield",
	"let",
	"static",
	"implements",
	"interface",
	"package",
	"private",
	"protected",
	"public",
	"await",
	"async",
]);

export const UI_VARIABLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

export type UiControlNode = UiSliderNode | UiNumberInputNode | UiSelectNode;

export function isUiControlNode(node: UiNode): node is UiControlNode {
	return node.type === "slider" || node.type === "numberInput" || node.type === "select";
}

export function isUiChartNode(
	node: UiNode,
): node is UiBarChartNode | UiLineChartNode | UiPieChartNode {
	return node.type === "barChart" || node.type === "lineChart" || node.type === "pieChart";
}
