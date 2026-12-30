import { escapeHtml as esc } from "./markdown";
import type { MainView, TaskPageView } from "./navigation";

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

export interface WorkbenchPanelShell {
	/** Legacy panel id kept for existing selectors and saved views. */
	panel: string;
	mainView: MainView;
	taskPage?: TaskPageView;
	projectId?: string;
	taskId?: string;
	taskFilter?: string;
	detail?: boolean;
	triggerId?: string;
	header: WorkbenchPanelHeader;
	content: string;
}

export function renderPanelShell(shell: WorkbenchPanelShell): string {
	return `<aside class="project-panel" aria-labelledby="panel-title" data-panel-view="${esc(shell.panel)}" data-main-view="${esc(shell.mainView)}"${shell.taskPage ? ` data-task-page="${esc(shell.taskPage)}"` : ""} data-panel-project="${esc(shell.projectId ?? "")}" data-panel-detail="${shell.detail === true}" data-task-id="${esc(shell.taskId ?? "")}" data-task-filter="${esc(shell.taskFilter ?? "")}" data-panel-trigger="${esc(shell.triggerId ?? "")}">
		${renderPanelHeader(shell.header)}${shell.content}
	</aside>`;
}
