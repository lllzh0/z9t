/**
 * Plain-text projection of a card, shared by the text view, copy/export and
 * terminal history. No DOM access. Every node's title, labels, units, data
 * points, table headers and complete rows are included, even for tabs that are
 * not selected or collapsible sections that are closed.
 */

import { evaluateUiExpression } from "./expression";
import { splitAnswer } from "./blocks";
import type { UiCard, UiMetricNode, UiNode, UiState } from "./contract";

/** Deterministic number text: trims binary noise and groups integer digits. */
export function formatUiNumber(value: number): string {
	if (!Number.isFinite(value)) return "—";
	const safe = Object.is(value, -0) ? 0 : value;
	const text = String(Number(safe.toPrecision(15)));
	const match = /^(-?)(\d+)(\.\d+)?(e[+-]?\d+)?$/iu.exec(text);
	if (!match) return text;
	const [, sign, integer, fraction = "", exponent = ""] = match;
	if (exponent) return text;
	const grouped = integer!.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
	return `${sign}${grouped}${fraction}`;
}

export const UNAVAILABLE_METRIC_TEXT = "暂时无法计算";

function metricValueText(node: UiMetricNode, state: UiState): string {
	if (typeof node.value === "number") return formatUiNumber(node.value);
	if (typeof node.value === "string") return node.value;
	const evaluated = evaluateUiExpression(node.value.expr, state);
	if (evaluated === undefined) return UNAVAILABLE_METRIC_TEXT;
	return formatUiNumber(evaluated);
}

function nodeBodyLines(node: UiNode, state: UiState): string[] {
	switch (node.type) {
		case "stack":
		case "row":
		case "grid":
			return node.children.flatMap(child => nodeLines(child, state));
		case "tabs":
			return node.tabs.flatMap(tab => [`【${tab.label}】`, ...tab.children.flatMap(child => nodeLines(child, state))]);
		case "collapse":
			return node.children.flatMap(child => nodeLines(child, state));
		case "text":
			return [node.text];
		case "metric": {
			const unit = node.unit ? ` ${node.unit}` : "";
			return [`${node.label}：${metricValueText(node, state)}${unit}`];
		}
		case "barChart":
		case "lineChart":
		case "pieChart": {
			const unit = node.unit ? ` ${node.unit}` : "";
			const lines = node.data.map(([label, value]) => `${label}：${formatUiNumber(value)}${unit}`);
			if (node.type === "pieChart") {
				const total = node.data.reduce((sum, [, value]) => sum + value, 0);
				lines.push(`合计：${formatUiNumber(total)}${unit}`);
			}
			return lines;
		}
		case "table": {
			const lines = [node.columns.join(" | ")];
			for (const row of node.rows) {
				lines.push(
					row
						.map(cell => (typeof cell === "number" ? formatUiNumber(cell) : cell))
						.join(" | "),
				);
			}
			return lines;
		}
		case "slider":
		case "numberInput": {
			const value = effectiveValue(node.bind, state);
			return [`${node.label}：${value === undefined ? "—" : formatUiNumber(value)}`];
		}
		case "select": {
			const value = effectiveValue(node.bind, state);
			const option = value === undefined ? undefined : node.options.find(item => item.value === value);
			return [`${node.label}：${option ? option.label : value === undefined ? "—" : formatUiNumber(value)}`];
		}
	}
}

function effectiveValue(bind: string, state: UiState): number | undefined {
	if (Object.hasOwn(state, bind)) return state[bind];
	return undefined;
}

function nodeLines(node: UiNode, state: UiState): string[] {
	const lines: string[] = [];
	if (node.title !== undefined) lines.push(node.title);
	lines.push(...nodeBodyLines(node, state));
	return lines;
}

/**
 * Terminal / plain-text projection of an answer: top-level valid cards become
 * their readable text, while surrounding Markdown and any unreadable fences
 * stay as written.
 */
export function projectIntelligentUiText(text: string): string {
	const blocks = splitAnswer(text, { streaming: false, truncated: false, shownOffset: 0 });
	if (!blocks.some(block => block.kind === "card")) return text;
	return blocks
		.map(block => {
			if (block.kind !== "card") return text.slice(block.start, block.end);
			const raw = text.slice(block.start, block.end);
			// `splitAnswer` consumes the closing fence line's own terminator; restore
			// it so following prose never joins the projected card text.
			const terminator = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
			return `${uiCardText(block.card)}${terminator}`;
		})
		.join("");
}

/**
 * Render a card as readable plain text. `state` defaults to the card's initial
 * state; pass a newer state to project a local trial calculation.
 */
export function uiCardText(card: UiCard, state?: UiState): string {
	const effective: Record<string, number> = Object.create(null) as Record<string, number>;
	if (card.state) for (const key of Object.keys(card.state)) effective[key] = card.state[key]!;
	if (state) for (const key of Object.keys(state)) effective[key] = state[key]!;
	const lines: string[] = [];
	if (card.title !== undefined) lines.push(card.title);
	lines.push(...nodeBodyLines(card, effective));
	return lines.join("\n");
}
