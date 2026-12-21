import { matchesKey, truncateToWidth, wrapTextWithAnsi, type Component } from "@oh-my-pi/pi-tui";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";

/** Read-only inspection panel; copying never edits a diff or source record. */
export class InkDocument implements Component {
	#offset = 0;
	#total = 0;
	#highlighted?: { width: number; rows: string[] };
	constructor(
		readonly title: string,
		readonly body: string,
		readonly height: () => number,
		readonly close: () => void,
		/** Range in the sanitized display text, after expanding tabs. */
		readonly highlight?: { start: number; end: number },
	) {}
	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.close();
			return;
		}
		const page = Math.max(1, this.height() - 4);
		if (matchesKey(data, "up")) this.#offset--;
		if (matchesKey(data, "down")) this.#offset++;
		if (matchesKey(data, "pageUp")) this.#offset -= page;
		if (matchesKey(data, "pageDown") || data === " ") this.#offset += page;
		if (matchesKey(data, "home")) this.#offset = 0;
		if (matchesKey(data, "end")) this.#offset = this.#total;
		this.#offset = Math.max(0, Math.min(this.#offset, Math.max(0, this.#total - page)));
	}
	#rows(width: number, page: number): string[] {
		if (this.#highlighted?.width === width) return this.#highlighted.rows;
		const wrap = (text: string) => text.split("\n").flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
		const body = sanitizeText(this.body).replaceAll("\t", "    ");
		if (!this.highlight) return wrap(body);
		const { start, end } = this.highlight;
		const before = body.slice(0, start);
		// Count visual rows only on opening or reflow. Scrolling must not
		// re-wrap a long reply or jump back to the selected occurrence.
		this.#offset = wrap(before).length - 1 - Math.floor(page / 2);
		const match = body
			.slice(start, end)
			.split("\n")
			.map(line => theme.inverse(line))
			.join("\n");
		const rows = wrap(before + match + body.slice(end));
		this.#highlighted = { width, rows };
		return rows;
	}
	render(width: number): string[] {
		const page = Math.max(1, this.height() - 4);
		const rows = this.#rows(width, page);
		this.#total = rows.length;
		this.#offset = Math.max(0, Math.min(this.#offset, Math.max(0, rows.length - page)));
		return [
			theme.fg("accent", truncateToWidth(sanitizeText(this.title).replace(/\s+/g, " "), width)),
			theme.fg("dim", "─".repeat(width)),
			...rows
				.slice(this.#offset, this.#offset + page)
				.map(line =>
					line.startsWith("+") ? theme.fg("success", line) : line.startsWith("-") ? theme.fg("error", line) : line,
				),
			"",
			theme.fg(
				"dim",
				truncateToWidth(
					`↑↓ / PgUp PgDn 滚动 · Esc 返回   ${this.#offset + 1}–${Math.min(this.#offset + page, rows.length)}/${rows.length}`,
					width,
				),
			),
		];
	}
}
