import { Input, matchesKey, truncateToWidth, type Component, type Focusable } from "@oh-my-pi/pi-tui";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";

export interface InkChoice {
	value: string;
	label: string;
	/** Optional section heading; consecutive choices with the same group render once. */
	group?: string;
	description?: string;
	/** Longer explanation shown for the highlighted choice only. */
	detail?: string;
	/** Load a read-only excerpt only when the user presses Tab. */
	preview?: () => Promise<string>;
}

export interface InkPickerOptions {
	/** Always-visible footer note (for example the offline demo entry). */
	notice?: string;
	/** Choice value highlighted on open, used to keep a failed choice in place. */
	initialValue?: string;
	requestRender?: () => void;
}

/** A keyboard-only overlay: its draft is separate from the conversation editor. */
export class InkPicker implements Component, Focusable {
	readonly #input = new Input();
	readonly #options: InkPickerOptions;
	#selected = 0;
	#preview?: { choice: InkChoice; text: string };
	constructor(
		readonly title: string,
		readonly choices: readonly InkChoice[],
		readonly done: (value: string | undefined) => void,
		readonly height: () => number,
		options: InkPickerOptions = {},
	) {
		this.#input.prompt = "搜索 › ";
		this.#options = options;
		const initial = options.initialValue ? choices.findIndex(choice => choice.value === options.initialValue) : -1;
		this.#selected = initial >= 0 ? initial : 0;
	}
	get focused(): boolean {
		return this.#input.focused;
	}
	set focused(value: boolean) {
		this.#input.focused = value;
	}
	setUseTerminalCursor(value: boolean): void {
		this.#input.setUseTerminalCursor(value);
	}
	#matches(): readonly InkChoice[] {
		const words = this.#input.getValue().trim().toLocaleLowerCase().split(/\s+/);
		return this.choices.filter(item =>
			words.every(word =>
				`${item.label} ${item.group ?? ""} ${item.description ?? ""} ${item.detail ?? ""} ${item.value}`
					.toLocaleLowerCase()
					.includes(word),
			),
		);
	}
	async #showPreview(choice: InkChoice): Promise<void> {
		if (!choice.preview || choice === this.#preview?.choice) return;
		const preview = { choice, text: "正在读取预览…" };
		this.#preview = preview;
		try {
			preview.text = await choice.preview();
		} catch {
			preview.text = "无法读取预览，请重新打开列表。";
		}
		if (preview === this.#preview) this.#options.requestRender?.();
	}
	handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.#preview = undefined;
			this.done(undefined);
			return;
		}
		const items = this.#matches();
		const choice = items[this.#selected];
		if (matchesKey(data, "tab") && choice?.preview) {
			void this.#showPreview(choice);
			return;
		}
		this.#preview = undefined;
		if (matchesKey(data, "enter")) {
			if (choice) this.done(choice.value);
			return;
		}
		if (matchesKey(data, "up")) this.#selected = Math.max(0, this.#selected - 1);
		else if (matchesKey(data, "down")) this.#selected = Math.min(Math.max(0, items.length - 1), this.#selected + 1);
		else {
			this.#input.handleInput(data);
			this.#selected = 0;
		}
	}
	render(width: number): string[] {
		const clean = (value: string) => truncateToWidth(sanitizeText(value).replace(/\s+/g, " "), Math.max(1, width));
		const matches = this.#matches();
		const selected = Math.min(this.#selected, Math.max(0, matches.length - 1));
		// Group headings consume list lines too; build real rows first so the
		// selection window never hides the highlighted choice.
		const rows: { text: string; choice?: number }[] = [];
		let selectedRow = 0;
		let previousGroup: string | undefined;
		for (const [index, item] of matches.entries()) {
			if (item.group && item.group !== previousGroup) rows.push({ text: item.group });
			previousGroup = item.group;
			if (index === selected) selectedRow = rows.length;
			rows.push({
				text: `${index === selected ? "›" : " "} ${item.label}${item.description ? `  · ${item.description}` : ""}`,
				choice: index,
			});
		}
		const choice = matches[selected];
		const detail = choice && this.#preview?.choice === choice ? this.#preview.text : choice?.detail;
		const detailLines = detail ? detail.split("\n").slice(0, 3) : [];
		const notice = this.#options.notice;
		const count = Math.max(1, this.height() - 7 - detailLines.length - (notice ? 1 : 0));
		const start = Math.max(0, Math.min(Math.max(0, rows.length - count), selectedRow - count + 1));
		const visible = rows.slice(start, start + count).map((row, offset) => {
			const label = clean(row.text);
			if (row.choice === undefined) return theme.fg("dim", label);
			return start + offset === selectedRow ? theme.fg("accent", label) : label;
		});
		return [
			theme.fg("accent", clean(` ${this.title}`)),
			theme.fg("dim", "─".repeat(Math.max(1, width))),
			...this.#input.render(Math.max(1, width)),
			"",
			...(visible.length ? visible : [theme.fg("dim", clean("无匹配项"))]),
			"",
			...(detailLines.length
				? detailLines.map((line, index) =>
						theme.fg("dim", clean(`${index === 0 ? "说明 › " : "      "}${line}`)),
					)
				: []),
			theme.fg(
				"dim",
				clean(
					`↑↓ 选择 · Enter 确认 · Esc 返回  ${matches.length ? selected + 1 : 0}/${matches.length}`,
				),
			),
			...(notice ? [theme.fg("dim", clean(notice))] : []),
		];
	}
}
