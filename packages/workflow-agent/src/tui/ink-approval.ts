import {
	matchesKey,
	replaceTabs,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
} from "@oh-my-pi/pi-tui";
import { truncateMiddleToWidth } from "@oh-my-pi/pi-tui/render/render-utils";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { Request } from "../policy/policy";
import { APPROVAL_CHOICES, approvalFacts, type ApprovalChoice } from "./operation-preview";

export type ApprovalPhase = "confirm" | "detail";

/** Split by terminal cells, not words. Spaces in a path must not push the filename off-screen. */
function targetRows(label: string, value: string, width: number): string[] {
	const prefix = `${label} · `;
	const prefixWidth = visibleWidth(prefix);
	const clean = replaceTabs(sanitizeText(value)).replaceAll("\n", " ") || "（空）";
	if (width <= prefixWidth) return [truncateMiddleToWidth(clean, width)];
	const available = width - prefixWidth;
	if (visibleWidth(clean) <= available) return [prefix + clean];
	// A wide character can straddle the line boundary. Reserve one cell only
	// when necessary so a path that fits exactly still appears in full.
	const fit = (cells: number) => {
		const size = visibleWidth(clean);
		if (label === "命令" || size <= cells) return truncateMiddleToWidth(clean, cells);
		// A long workspace prefix must leave room for both the parent and filename.
		const start = Math.floor((cells - 1) / 4);
		const end = cells - start - 1;
		return `${sliceByColumn(clean, 0, start, true)}…${sliceByColumn(clean, size - end, end, true)}`;
	};
	let text = fit(available * 2);
	let head = sliceByColumn(text, 0, available, true);
	if (visibleWidth(text.slice(head.length)) > available) {
		text = fit(available * 2 - 1);
		head = sliceByColumn(text, 0, available, true);
	}
	return [prefix + head, " ".repeat(prefixWidth) + text.slice(head.length)];
}

/**
 * Inline approval panel: a fixed header keeps action, target and impact above
 * the options, Enter starts on the read-only detail, and Esc denies only this
 * request. The detail page reuses the same header, so paging never hides what
 * is being approved.
 */
export class InkApproval implements Component, Focusable {
	#selected = 0;
	#phase: ApprovalPhase = "confirm";
	#offset = 0;
	#page = 1;
	#total = 0;
	#focused = true;

	constructor(
		readonly request: Request,
		readonly body: string,
		readonly done: (choice: ApprovalChoice | undefined) => void,
		readonly height: () => number,
		readonly onPhase?: (phase: ApprovalPhase) => void,
	) {}

	get focused(): boolean {
		return this.#focused;
	}
	set focused(value: boolean) {
		this.#focused = value;
	}

	#facts(width: number): string[] {
		const facts = approvalFacts(this.request);
		const clean = (value: string) => sanitizeText(value).replace(/\s+/g, " ");
		// Wrap between facts so the diff coverage statement stays together.
		const parts = ["影响", ...clean(facts.impact).split(" · ")];
		let split = parts.length;
		while (split > 2 && visibleWidth(parts.slice(0, split).join(" · ")) > width) split--;
		const impact = [parts.slice(0, split).join(" · "), parts.slice(split).join(" · ")].filter(Boolean);
		return [
			theme.fg(
				"accent",
				truncateToWidth(
					`批准 ${clean(facts.tool)} · ${clean(facts.action)}${facts.timeout ? ` · ${facts.timeout}` : ""}`,
					width,
				),
			),
			...targetRows(facts.targetLabel, facts.target, width),
			...impact.map(line => truncateMiddleToWidth(line, width)),
			theme.fg("dim", truncateToWidth(`审核 · ${clean(facts.review)}`, width)),
		];
	}

	#detailRows(width: number): string[] {
		return replaceTabs(sanitizeText(this.body))
			.split("\n")
			.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
	}

	handleInput(data: string): void {
		if (this.#phase === "detail") {
			if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "enter")) {
				this.#phase = "confirm";
				this.#offset = 0;
				this.onPhase?.("confirm");
				return;
			}
			const page = this.#page;
			if (matchesKey(data, "up")) this.#offset--;
			else if (matchesKey(data, "down")) this.#offset++;
			else if (matchesKey(data, "pageUp")) this.#offset -= page;
			else if (matchesKey(data, "pageDown") || data === " ") this.#offset += page;
			else if (matchesKey(data, "home")) this.#offset = 0;
			else if (matchesKey(data, "end")) this.#offset = this.#total;
			this.#offset = Math.max(0, Math.min(this.#offset, Math.max(0, this.#total - page)));
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.done("deny");
			return;
		}
		if (matchesKey(data, "enter")) {
			const choice = APPROVAL_CHOICES[this.#selected];
			if (!choice) return;
			if (choice.value === "review") {
				this.#phase = "detail";
				this.#offset = 0;
				this.onPhase?.("detail");
			} else this.done(choice.value);
			return;
		}
		if (matchesKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesKey(data, "down"))
			this.#selected = Math.min(APPROVAL_CHOICES.length - 1, this.#selected + 1);
		else if (matchesKey(data, "home")) this.#selected = 0;
		else if (matchesKey(data, "end")) this.#selected = APPROVAL_CHOICES.length - 1;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		const height = Math.max(5, this.height());
		const facts = this.#facts(w);
		if (this.#phase === "detail") {
			const rows = this.#detailRows(w);
			this.#total = rows.length;
			const page = Math.max(1, height - facts.length - 4);
			this.#page = page;
			this.#offset = Math.max(0, Math.min(this.#offset, Math.max(0, this.#total - page)));
			const start = this.#offset;
			const end = Math.min(start + page, this.#total);
			return [
				...facts,
				theme.fg("dim", "─".repeat(w)),
				theme.fg("accent", truncateToWidth("修改详情 · 只读 · 仍未批准", w)),
				...rows
					.slice(start, end)
					.map(line =>
						line.startsWith("+") ? theme.fg("success", line) : line.startsWith("-") ? theme.fg("error", line) : line,
					),
				theme.fg("dim", truncateToWidth("↑↓ / PgUp PgDn / End 滚动 · Esc 返回审批", w)),
				theme.fg("dim", truncateToWidth(`第 ${this.#total ? start + 1 : 0}–${end}/${this.#total} 行`, w)),
			];
		}
		const current = APPROVAL_CHOICES[this.#selected]!;
		const compact = APPROVAL_CHOICES.some(choice => visibleWidth(`› ${choice.label} · ${choice.description}`) > w);
		const enter = current.value === "review" ? "查看详情" : "确认";
		const divider = height > facts.length + APPROVAL_CHOICES.length + (compact ? 2 : 1);
		return [
			...facts,
			...(divider ? [theme.fg("dim", "─".repeat(w))] : []),
			...APPROVAL_CHOICES.map((choice, index) => {
				const selected = index === this.#selected;
				const label = `${selected ? "›" : " "} ${choice.label}${compact ? "" : ` · ${choice.description}`}`;
				return theme.fg(selected ? "accent" : "dim", truncateToWidth(label, w));
			}),
			...(compact ? [theme.fg("accent", truncateToWidth(`说明 · ${current.description}`, w))] : []),
			theme.fg("dim", truncateToWidth(`↑↓ 选择 · Enter ${enter} · Esc 拒绝本次（不停止任务）`, w)),
		];
	}
}
