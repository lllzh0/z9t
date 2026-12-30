import { truncateToWidth, visibleWidth, type ViewportSize } from "@oh-my-pi/pi-tui";
import type { ComposerFrameDecoration, ComposerFrameInsets } from "@oh-my-pi/pi-tui/prompt/composer";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { formatKeyHint } from "@oh-my-pi/pi-tui/app-keybindings";
import { editorKey } from "@oh-my-pi/pi-tui/chrome/keybinding-hints";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { INK_KEYS } from "./guidance";

export interface InkTaskSummary {
	label: string;
	title: string;
	stage: string;
	steps?: { done: number; total: number };
}

export interface InkSnapshot {
	workspace: string;
	session: string;
	model: string;
	status: string;
	permission: string;
	trace: boolean;
	sessions: readonly string[];
	skills: readonly string[];
	tools: number;
	queueSummary?: string;
	/** Present only while a task is running; explains stop/steer/queue effects. */
	runHint?: string;
	/** Marks the authorization rail so full access stays visibly different. */
	fullAccess?: boolean;
	/** Cached current-session project task; never loaded while painting. */
	activeTask?: InkTaskSummary;
}

/** No runtime work or I/O while painting: the owner supplies a current snapshot. */
export class InkLayout implements ComposerFrameDecoration {
	sidebar = true;
	constructor(readonly snapshot: () => InkSnapshot) {}
	measure({ columns, rows }: ViewportSize): ComposerFrameInsets {
		return { top: rows >= 10 ? 2 : 0, left: this.sidebar && columns >= 100 && rows >= 16 ? 24 : 0 };
	}
	render(viewport: ViewportSize, content: readonly string[], insets: ComposerFrameInsets): readonly string[] {
		const state = this.snapshot();
		const normalize = (value: string) => sanitizeText(value).replace(/\s+/g, " ").trim();
		const clean = (value: string, width: number) =>
			truncateToWidth(sanitizeText(value).replace(/\s+/g, " "), Math.max(1, width));
		const task = state.activeTask;
		const label = task ? normalize(task.label) : "";
		const stage = task ? normalize(task.stage) : "";
		const title = task ? normalize(task.title) : "";
		const stepsLabel =
			task?.steps && task.steps.total > 0 ? `本轮步骤 ${task.steps.done}/${task.steps.total}` : "";
		const shortSteps =
			task?.steps && task.steps.total > 0 ? `${task.steps.done}/${task.steps.total}` : "";
		const fullTaskText = task
			? [label, stage, stepsLabel, title].filter(Boolean).join(" · ")
			: "";
		const sideRail = insets.left > 0;
		// Run hints and full-access warnings outrank the task title on the header line.
		const headerShowsTask = !!task && !state.runHint && !state.fullAccess;
		const headerStatus = ` z9t / 墨线 · ${state.status}${!sideRail && state.fullAccess ? ` · ${state.permission}` : ""}${state.queueSummary ? ` · ${state.queueSummary}` : ""}   ${state.workspace} / ${state.model}`;
		const secondHeader = state.runHint
			? theme.fg("accent", clean(` ${state.runHint}`, viewport.columns))
			: !sideRail && state.fullAccess
				? theme.fg("warning", clean(` 权限警告：${state.permission}`, viewport.columns))
				: headerShowsTask
					? theme.fg("accent", clean(` ${fullTaskText}`, viewport.columns))
					: theme.fg("dim", "─".repeat(Math.max(1, viewport.columns)));
		const header = insets.top
			? [theme.fg("accent", clean(headerStatus, viewport.columns)), secondHeader]
			: [];

		if (!sideRail) {
			return [
				...header,
				...Array.from({ length: Math.max(0, viewport.rows - insets.top) }, (_, index) => content[index] ?? ""),
			];
		}

		const line = (text: string, tone: "dim" | "accent" | "warning" = "dim") => ({ text, tone });
		const critical = [
			line("工作区"),
			line(` ${state.workspace}`, "accent"),
			line(""),
			line(`${formatKeyHint(INK_KEYS.sessions)}  会话`, "accent"),
			line(`› ${state.session}`, "accent"),
			...state.sessions.slice(0, 3).map(name => line(`  ${name}`)),
			line(""),
			line(state.permission, state.fullAccess ? "warning" : "dim"),
			...(state.runHint ? [line(""), line("运行中补充"), line(` ${state.runHint}`, "accent")] : []),
		];
		const railWidth = Math.max(1, insets.left - 3);
		const railTask = (() => {
			if (!task) return "";
			const base = [label, stage].filter(Boolean).join(" · ");
			const fullSteps = stepsLabel ? ` · ${stepsLabel}` : "";
			const shortStepsPart = shortSteps ? ` · ${shortSteps}` : "";
			const withShort = `${base}${shortStepsPart}${title ? ` · ${title}` : ""}`;
			const chosen = visibleWidth(`${base}${fullSteps}`) <= railWidth ? fullTaskText : withShort;
			return truncateToWidth(chosen, railWidth);
		})();
		const taskBlock =
			task && !headerShowsTask && railTask ? [line(""), line(` ${railTask}`, "accent")] : [];
		const availableRows = Math.max(0, viewport.rows - insets.top);
		const low = [
			line(""),
			line(`${formatKeyHint(INK_KEYS.resources)}  资源与工具`),
			line(`  ${state.tools} 个工具可用`),
			line(""),
			line("$   技能"),
			...state.skills.slice(0, 3).map(name => line(`  $${name}`)),
			...(state.skills.length ? [] : [line("  暂无启用技能")]),
			line(""),
			line(`${formatKeyHint(INK_KEYS.palette)}  操作面板`),
			line(`${editorKey("app.tools.expand")}  执行记录`),
			line(""),
			line(`Trace ${state.trace ? "开启 · 本地记录" : "关闭"}`),
		];
		const rail =
			critical.length + taskBlock.length <= availableRows
				? [...critical, ...taskBlock, ...low]
				: [...critical, ...low];
		const lines = Array.from({ length: availableRows }, (_, index) => {
			const entry = rail[index];
			const value = clean(entry?.text ?? "", railWidth);
			const tone = entry?.tone ?? "dim";
			return `${theme.fg(tone, ` ${value}${" ".repeat(Math.max(0, railWidth - visibleWidth(value)))}`)}${theme.fg("dim", "│ ")}${content[index] ?? ""}`;
		});
		return [...header, ...lines];
	}
}
