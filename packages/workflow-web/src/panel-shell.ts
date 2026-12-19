import { escapeHtml as esc } from "./markdown";

export interface WorkbenchPanelHeader {
	title: string;
	titleId?: string;
	primary?: string;
	more?: string;
	back?: { id: string; label: string; disabled?: boolean };
	close?: { id: string; label: string; text?: string };
}

export function renderPanelHeader({
	title,
	titleId = "panel-title",
	primary,
	more,
	back,
	close = { id: "close-panel", label: "关闭右栏" },
}: WorkbenchPanelHeader): string {
	return `<header class="panel-header">
		${back ? `<button type="button" id="${back.id}" class="panel-icon-button" aria-label="${esc(back.label)}" title="${esc(back.label)}" ${back.disabled ? "disabled" : ""}>‹</button>` : ""}
		<h2 class="panel-heading" id="${titleId}" tabindex="-1">${esc(title)}</h2>
		${primary ?? ""}
		${more ? `<details class="panel-overflow"><summary id="panel-more" class="panel-icon-button" aria-label="更多操作" title="更多操作">⋯</summary><div class="panel-overflow-actions">${more}</div></details>` : ""}
		<button type="button" id="${close.id}" ${close.text ? "" : 'class="panel-icon-button"'} aria-label="${esc(close.label)}" title="${esc(close.label)}">${close.text ? esc(close.text) : "×"}</button>
	</header>`;
}

export function renderPanelDisclosure(
	id: string,
	label: string,
	content: string,
	open = false,
	status?: string,
): string {
	return `<details class="panel-disclosure" data-panel-disclosure id="${esc(id)}" ${open ? "open" : ""}>
		<summary>${esc(label)}${status ? ` <span class="badge">${esc(status)}</span>` : ""}</summary><div class="panel-disclosure-content">${content}</div>
	</details>`;
}
