/**
 * Controlled SVG charts and sortable tables. Every visual attribute is derived
 * from validated numbers; labels and cells only ever become text nodes.
 */

import { formatUiNumber, type UiBarChartNode, type UiLineChartNode, type UiPieChartNode } from "@z9t/workflow-ui-protocol";
import { el, svgEl } from "./render";

const SVG_NS = "http://www.w3.org/2000/svg";

function dataTable(
	doc: Document,
	columns: readonly string[],
	rows: readonly (readonly (string | number)[])[],
): HTMLElement {
	const details = el(doc, "details", { class: "zui-data-table" });
	const summary = el(doc, "summary", { text: "查看数据" });
	const table = el(doc, "table", { class: "zui-table" });
	const thead = el(doc, "thead");
	const headRow = el(doc, "tr");
	for (const column of columns) {
		const th = el(doc, "th", { attrs: { scope: "col" }, text: column });
		headRow.append(th);
	}
	thead.append(headRow);
	const tbody = el(doc, "tbody");
	for (const row of rows) {
		const tr = el(doc, "tr");
		for (const cell of row) {
			const td = el(doc, "td", { text: typeof cell === "number" ? formatUiNumber(cell) : cell });
			tr.append(td);
		}
		tbody.append(tr);
	}
	table.append(thead, tbody);
	details.append(summary, table);
	return details;
}

function unitSuffix(unit: string | undefined): string {
	return unit ? ` ${unit}` : "";
}

function chartUnitNote(doc: Document, unit: string | undefined): HTMLElement | undefined {
	if (!unit) return undefined;
	return el(doc, "p", { class: "zui-chart-unit", text: `单位：${unit}` });
}

function finite(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

/** Horizontal bars from zero; negative values extend left of the shared zero axis. */
export function createBarChart(doc: Document, node: UiBarChartNode): HTMLElement {
	const figure = el(doc, "figure", { class: "zui-chart zui-bar-chart" });
	if (node.title) figure.setAttribute("aria-label", node.title);
	const values = node.data.map(([, value]) => finite(value));
	const minValue = Math.min(0, ...values);
	const maxValue = Math.max(0, ...values);
	const span = maxValue - minValue;
	const zeroX = span > 0 ? ((0 - minValue) / span) * 100 : 0;
	const scale = (value: number): number => (span > 0 ? ((value - minValue) / span) * 100 : zeroX);

	const list = el(doc, "div", { class: "zui-bars" });
	for (const [index, [label, rawValue]] of node.data.entries()) {
		const value = finite(rawValue);
		const row = el(doc, "div", { class: "zui-bar-row" });
		row.setAttribute("role", "listitem");
		const labelEl = el(doc, "span", { class: "zui-bar-label", text: label });
		const track = el(doc, "div", { class: "zui-bar-track" });
		const svg = svgEl(doc, "svg", {
			viewBox: "0 0 100 20",
			preserveAspectRatio: "none",
			"aria-hidden": "true",
			focusable: "false",
		});
		const start = Math.min(scale(0), scale(value));
		const width = Math.abs(scale(value) - scale(0));
		svg.append(
			svgEl(doc, "line", {
				class: "zui-chart-axis",
				x1: String(zeroX),
				x2: String(zeroX),
				y1: "0",
				y2: "20",
			}),
		);
		if (width > 0) {
			svg.append(
				svgEl(doc, "rect", {
					class: `zui-bar ${value < 0 ? "zui-bar-negative" : "zui-bar-positive"}`,
					x: String(start),
					y: "3",
					width: String(width),
					height: "14",
					"data-index": String(index),
				}),
			);
		} else {
			// Zero values still carry a visible zero marker on the axis.
			svg.append(
				svgEl(doc, "line", {
					class: "zui-bar-zero",
					x1: String(zeroX),
					x2: String(zeroX),
					y1: "3",
					y2: "17",
					"data-index": String(index),
				}),
			);
		}
		track.append(svg);
		const valueEl = el(doc, "span", {
			class: "zui-bar-value",
			text: `${formatUiNumber(value)}${unitSuffix(node.unit)}`,
		});
		row.append(labelEl, track, valueEl);
		list.append(row);
	}
	figure.append(list);
	const note = chartUnitNote(doc, node.unit);
	if (note) figure.append(note);
	figure.append(
		dataTable(
			doc,
			["项目", `数值${node.unit ? `（${node.unit}）` : ""}`],
			node.data.map(([label, value]) => [label, finite(value)]),
		),
	);
	return figure;
}

/** Line chart in input order (no guessed time spacing); single/equal/cross-zero safe. */
export function createLineChart(doc: Document, node: UiLineChartNode): HTMLElement {
	const figure = el(doc, "figure", { class: "zui-chart zui-line-chart" });
	if (node.title) figure.setAttribute("aria-label", node.title);
	const values = node.data.map(([, value]) => finite(value));
	const minValue = Math.min(0, ...values);
	const maxValue = Math.max(0, ...values);
	const domainMin = minValue === maxValue ? 0 : minValue;
	const domainMax = minValue === maxValue ? (maxValue === 0 ? 1 : maxValue) : maxValue;
	const span = domainMax - domainMin;
	const pointX = (count: number, index: number): number => {
		if (count <= 1) return 160;
		return 12 + (index / (count - 1)) * 296;
	};
	const pointY = (value: number): number => 12 + (1 - (value - domainMin) / span) * 116;

	const svg = svgEl(doc, "svg", {
		class: "zui-line-svg",
		viewBox: "0 0 320 140",
		role: "img",
		"aria-label": `${node.title ?? "折线图"}${node.unit ? `，单位 ${node.unit}` : ""}`,
	});
	const zeroY = pointY(0);
	svg.append(
		svgEl(doc, "line", {
			class: "zui-chart-axis",
			x1: "8",
			x2: "312",
			y1: String(zeroY),
			y2: String(zeroY),
		}),
	);
	const points = node.data.map(([, value], index) => `${pointX(node.data.length, index)},${pointY(finite(value))}`);
	if (points.length > 1) {
		svg.append(
			svgEl(doc, "polyline", {
				class: "zui-line-path",
				points: points.join(" "),
				fill: "none",
			}),
		);
	}
	for (const [index, [label, rawValue]] of node.data.entries()) {
		const cx = pointX(node.data.length, index);
		const cy = pointY(finite(rawValue));
		svg.append(
			svgEl(doc, "circle", {
				class: "zui-line-point",
				cx: String(cx),
				cy: String(cy),
				r: "3.5",
				"data-index": String(index),
				"data-label": label,
			}),
		);
	}
	figure.append(svg);

	// Direct x labels (wrapping HTML text). Long series sample evenly to stay legible;
	// the data table below still lists every point.
	const step = node.data.length <= 8 ? 1 : Math.ceil(node.data.length / 8);
	const labels = el(doc, "div", { class: "zui-line-labels" });
	for (const [index, [label]] of node.data.entries()) {
		if (index % step !== 0 && index !== node.data.length - 1) continue;
		labels.append(el(doc, "span", { class: "zui-line-label", text: label }));
	}
	figure.append(labels);
	const note = chartUnitNote(doc, node.unit);
	if (note) figure.append(note);
	figure.append(
		dataTable(
			doc,
			["项目", `数值${node.unit ? `（${node.unit}）` : ""}`],
			node.data.map(([label, value]) => [label, finite(value)]),
		),
	);
	return figure;
}

/** Percentage shown without noisy binary noise; at most one decimal place. */
function formatPercent(value: number): string {
	const rounded = Math.round(value * 10) / 10;
	return formatUiNumber(Object.is(rounded, -0) ? 0 : rounded);
}

/** Donut chart with numbered legend, raw values, percentages, total and data table. */
export function createPieChart(doc: Document, node: UiPieChartNode): HTMLElement {
	const figure = el(doc, "figure", { class: "zui-chart zui-pie-chart" });
	if (node.title) figure.setAttribute("aria-label", node.title);
	const values = node.data.map(([, value]) => Math.max(0, finite(value)));
	const total = values.reduce((sum, value) => sum + value, 0);
	const unit = unitSuffix(node.unit);

	if (total <= 0) {
		// Defensive fallback; validation rejects all-zero pie data before this point.
		figure.append(el(doc, "p", { class: "zui-chart-empty", text: "数据总和为 0，无法绘制环形图。" }));
		return figure;
	}

	const radius = 39;
	const circumference = 2 * Math.PI * radius;
	const svg = svgEl(doc, "svg", {
		class: "zui-donut",
		viewBox: "0 0 120 120",
		"aria-hidden": "true",
		focusable: "false",
	});
	let offset = 0;
	for (const [index, value] of values.entries()) {
		if (value <= 0) continue;
		const length = (value / total) * circumference;
		svg.append(
			svgEl(doc, "circle", {
				class: `zui-slice zui-slice-${index % 8}`,
				cx: "60",
				cy: "60",
				r: String(radius),
				fill: "none",
				"stroke-width": "18",
				"stroke-dasharray": `${length} ${circumference - length}`,
				"stroke-dashoffset": String(-offset),
				transform: "rotate(-90 60 60)",
				"data-index": String(index),
			}),
		);
		offset += length;
	}
	const totalText = svgEl(doc, "text", {
		class: "zui-donut-total",
		x: "60",
		y: "65",
		"text-anchor": "middle",
	});
	totalText.textContent = formatUiNumber(total);
	svg.append(totalText);
	figure.append(svg);

	const legend = el(doc, "ul", { class: "zui-legend" });
	for (const [index, [label, rawValue]] of node.data.entries()) {
		const value = Math.max(0, finite(rawValue));
		const percent = formatPercent((value / total) * 100);
		const item = el(doc, "li", { class: "zui-legend-item" });
		const swatch = el(doc, "span", {
			class: `zui-legend-swatch zui-slice-${index % 8}`,
			text: String(index + 1),
		});
		swatch.setAttribute("aria-hidden", "true");
		item.append(
			swatch,
			el(doc, "span", { class: "zui-legend-label", text: label }),
			el(doc, "span", {
				class: "zui-legend-value",
				text: `${formatUiNumber(value)}${unit} · ${percent}%`,
			}),
		);
		legend.append(item);
	}
	figure.append(legend);
	const totalLine = el(doc, "p", {
		class: "zui-chart-total",
		text: `合计：${formatUiNumber(total)}${unit}`,
	});
	figure.append(totalLine);
	figure.append(
		dataTable(
			doc,
			["项目", "数值", "占比"],
			node.data.map(([label, rawValue]) => [
				label,
				Math.max(0, finite(rawValue)),
				`${formatPercent((Math.max(0, finite(rawValue)) / total) * 100)}%`,
			]),
		),
	);
	return figure;
}

export { SVG_NS };
