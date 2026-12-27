import { Editor, matchesKey, truncateToWidth } from "@oh-my-pi/pi-tui";
import { getEditorTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { sanitizeText } from "@oh-my-pi/pi-utils";

/** A parked editor has no submit route. Each edit is saved before an inline approval can replace the panel. */
export class PreviewDraftEditor extends Editor {
	constructor(
		readonly target: string,
		readonly preview: string,
		readonly ownerStatus: () => string,
		readonly close: () => void,
		rows: number,
		initial: string,
		save: (value: string) => void,
	) {
		super(getEditorTheme());
		this.disableSubmit = true;
		this.setMaxHeight(Math.max(2, rows - 12));
		this.setScrollbarVisible(true);
		this.setText(initial);
		this.onChange = () => save(this.getExpandedText());
	}

	override handleInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "ctrl+c")) {
			this.close();
			return;
		}
		super.handleInput(data);
	}

	override render(width: number): readonly string[] {
		const line = (value: string) => truncateToWidth(sanitizeText(value), width);
		return [
			theme.fg("accent", line("起草 · " + this.target)),
			...this.preview.split("\n").map(line),
			...super.render(width),
			line("仅在本次终端暂存 · 不会发送 · Enter/Esc 返回 · Shift+Enter 换行"),
			line(this.ownerStatus()),
		];
	}
}
