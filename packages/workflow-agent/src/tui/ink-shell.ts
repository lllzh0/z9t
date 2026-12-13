import * as path from "node:path";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgComposerShape, cfgStatusLinePreset } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { matchesKey, Text, truncateToWidth, type Component } from "@oh-my-pi/pi-tui";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { appKey, editorKey } from "@oh-my-pi/pi-tui/chrome/keybinding-hints";
import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import { isNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import { runInputHint } from "@z9t/workflow-ui-protocol";
import type { RunState } from "../runtime/state";
import type { ProductSessionInfo, SessionArchiveMode } from "../runtime/sessions";
import { formatSessionTime, sessionDisplayTitle } from "../runtime/session-organization";
import { collectProductDiff } from "../review/diff";
import { permissionLabel } from "./permissions";
import { InkLayout } from "./ink-layout";
import { InkPicker, type InkChoice } from "./ink-picker";
import { InkDocument } from "./ink-document";
import { inkPickerHeight, showInkOverlay } from "./ink-overlay";
import {
	sourceChoiceDescription,
	sourceChoiceLabel,
	sourceDetail,
	sourceOpenTarget,
	sourcePageChoices,
} from "./research-source";
import { SOURCE_RECENT_LIMIT, type SourceReadResult } from "../research/types";

/** Persistent while running: the same three effects the placeholder names. */
class RunInputHintLine implements Component {
	constructor(readonly text: () => string | undefined) {}
	render(width: number): readonly string[] {
		const value = this.text();
		if (!value) return [];
		return [theme.fg("accent", truncateToWidth(value, Math.max(1, width)))];
	}
}

/** Composer header that follows the live session (cold resume, in-process resume,
 *  /new) instead of freezing the first frame's summary. */
class HistoryHeaderLine implements Component {
	#cache?: { value: string; width: number; lines: readonly string[] };
	constructor(readonly text: () => string) {}
	render(width: number): readonly string[] {
		const value = this.text();
		if (this.#cache?.value === value && this.#cache.width === width) return this.#cache.lines;
		const lines = new Text(value, 1, 1).render(width);
		this.#cache = { value, width, lines };
		return lines;
	}
}

/** The header owns Esc while a dialog is open; it must not promise a task stop. */
export function taskStatus(input: {
	approval?: "confirm" | "detail";
	switching: boolean;
	compacting: boolean;
	streaming: boolean;
}): string {
	if (input.approval === "detail") return "查看修改详情 · Esc 返回审批（不会停止任务）";
	if (input.approval === "confirm") return "等待确认 · Esc 拒绝本次（不会停止任务）";
	if (input.switching) return "切换会话";
	if (input.compacting) return "整理上下文";
	if (input.streaming) return "执行中 · Esc 停止";
	return "就绪";
}

export function approvalHint(detail: boolean): string {
	return detail
		? "查看详情 · ↑↓ / PgUp PgDn / End 滚动 · Esc 返回审批（不会停止任务）"
		: "安全确认 · ↑↓ 选择 · Enter 查看详情 · Esc 拒绝本次（不会停止任务）";
}

export interface HistorySummaryInput {
	messages: readonly { role: string; content?: unknown }[];
	sessionId: string;
	sessionName?: string;
	presetId?: string;
	cwd: string;
	permission: string;
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			part =>
				part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map(part => (part as { text: string }).text)
		.join(" ");
}

/** First screen of a restored session: what is loaded, what the next request
 *  already carries, and where the user is. Keeps "start from a task" only for
 *  genuinely empty conversations. */
export function historyHeader(input: HistorySummaryInput): string | undefined {
	if (!input.messages.length) return undefined;
	const turns = input.messages.filter(message => message.role === "user").length;
	const task = input.messages
		.filter(message => message.role === "user")
		.map(message => messageText(message.content).replace(/\s+/g, " ").trim())
		.find(text => text.length > 0);
	const label = input.sessionName?.trim() || input.sessionId.slice(0, 8);
	return [
		`已载入历史 · ${input.messages.length} 条消息 · ${turns} 轮对话${task ? ` · 原任务：${task.slice(0, 80)}${task.length > 80 ? "…" : ""}` : ""}`,
		`会话 ${label} · 预设 ${input.presetId ?? "legacy"} · 目录 ${input.cwd}`,
		`权限 ${input.permission} · 输入新任务继续；/new 另开空白会话 · /resume 查看历史`,
	].join("\n");
}

/** Product navigation over the existing session and permission controllers. */
export class InkShell {
	readonly #lifetime = new AbortController();
	readonly #layout: InkLayout;
	readonly #header = new HistoryHeaderLine(() => this.#headerText());
	#sessions: ProductSessionInfo[] = [];
	#removeInput?: () => void;
	#busy = false;
	#disposed = false;
	constructor(
		readonly mode: InteractiveMode,
		readonly state: RunState,
	) {
		this.#layout = new InkLayout(() => ({
			workspace: `${path.basename(state.cwd)}${state.preset ? ` · ${state.preset.id}` : ""}`,
			session: mode.sessionName ?? state.sessionId.slice(0, 8),
			model: mode.session.model?.name ?? "模型未连接",
			status: taskStatus({
				approval:
					(state.approvalUi?.pending ?? 0) > 0
						? (state.approvalUi?.detail ?? 0) > 0
							? "detail"
							: "confirm"
						: undefined,
				switching: state.sessions?.busy === true,
				compacting: mode.session.isCompacting,
				streaming: mode.session.isStreaming,
			}),
			permission: `${state.policy.mode === "plan" ? "计划 · " : ""}${permissionLabel(state.policy.approvalMode)}${state.policy.approvalMode === "full" ? " · 仅本会话" : ""}`,
			fullAccess: state.policy.approvalMode === "full",
			runHint: this.#activeHint(),
			trace: state.traces?.enabled === true,
			sessions: this.#sessions.map(info => `${info.pinned ? "置顶 · " : ""}${sessionDisplayTitle(info)}`),
			skills: (state.skillAccess?.effectiveSkills() ?? state.resources.skills).map(skill => skill.name),
			tools: mode.session.getActiveToolNames().length,
			queued: mode.session.queuedMessageCount,
		}));
	}

	/** Same wording on the placeholder, the layout and the persistent line below. */
	#runHintText(): string {
		return runInputHint({
			stop: "Esc",
			steer: editorKey("tui.input.submit") ?? "Enter",
			queue: appKey(this.mode.keybindings, "app.message.followUp") ?? "Ctrl+Q",
		});
	}

	/** An open approval dialog owns Esc; never advertise a task stop beside it. */
	#activeHint(): string | undefined {
		if ((this.state.approvalUi?.pending ?? 0) > 0)
			return approvalHint((this.state.approvalUi?.detail ?? 0) > 0);
		return this.mode.session.isStreaming ? this.#runHintText() : undefined;
	}
	#headerText(): string {
		const permission = `${this.state.policy.mode === "plan" ? "计划 · " : ""}${permissionLabel(this.state.policy.approvalMode)}${this.state.policy.approvalMode === "full" ? " · 仅本会话" : ""}`;
		return (
			historyHeader({
				messages: this.mode.session.messages,
				sessionId: this.state.sessionId,
				sessionName: this.mode.sessionName,
				presetId: this.state.preset?.id,
				cwd: this.state.cwd,
				permission,
			}) ?? "从一个任务开始\n描述要修改的代码或需要研究的问题。\n\nCtrl+P 查看操作 · $ 选择技能"
		);
	}
	/** Session switches and cold resumes replace the transcript; the header that
	 *  says whether anything was loaded is dynamic, so a repaint is enough. */
	refreshHeader(): void {
		if (!this.#disposed) this.mode.ui.requestRender();
	}
	async start(): Promise<void> {
		cfgComposerShape.override(this.mode.settings, "rule");
		cfgStatusLinePreset.override(this.mode.settings, "compact");
		this.mode.syncComposerShape();
		this.mode.editor.placeholder = () => {
			const hint = this.#activeHint();
			return hint ?? "输入任务 · / 命令 · $ 技能";
		};
		this.mode.editor.setPromptGutter("› ");
		this.mode.composer.setPreferences({ quiet: true });
		this.mode.composer.setHeaderExtras([this.#header], []);
		if (!isNativeRendering()) this.mode.composer.setFrameDecoration(this.#layout);
		this.mode.hookWidgetContainerBelow.addChild(new Text("Ctrl+P 操作  F2 会话  F3 资源  / 命令  $ 技能", 0, 0));
		this.mode.hookWidgetContainerBelow.addChild(
			new RunInputHintLine(() => this.#activeHint()),
		);
		this.mode.setToolsExpanded(false);
		this.#removeInput = this.mode.ui.addInputListener(data => {
			// Never steal keys from an approval dialog, completion overlay or another editor.
			if (
				this.#busy ||
				this.state.sessions?.busy ||
				this.mode.ui.hasOverlay() ||
				this.mode.ui.getFocused() !== this.mode.editor
			)
				return;
			const action = matchesKey(data, "ctrl+p")
				? "palette"
				: matchesKey(data, "f2")
					? "sessions"
					: matchesKey(data, "f3")
						? "resources"
						: undefined;
			if (!action) return;
			void this.#run(action);
			return { consume: true };
		});
		await this.refreshSessions();
	}
	async refreshSessions(mode: SessionArchiveMode = "hide"): Promise<void> {
		try {
			// The controller already applies archived/empty/pin rules and ordering;
			// re-sorting here would silently undo the shared pinned-first rule.
			this.#sessions = (await this.state.sessions?.list({ archived: mode })) ?? [];
		} catch (error) {
			if (!this.#disposed)
				this.mode.showWarning(`读取会话列表失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (!this.#disposed) this.mode.ui.requestRender();
	}
	dispose(): void {
		this.#disposed = true;
		this.#lifetime.abort();
		this.#removeInput?.();
	}
	#overlay<T>(
		factory: (done: (value: T | undefined) => void) => Component,
		fullscreen = false,
	): Promise<T | undefined> {
		return showInkOverlay(
			this.mode.ui,
			this.mode.editorContainer,
			this.mode.editor,
			this.#lifetime.signal,
			factory,
			fullscreen,
		);
	}

	#choose(title: string, items: readonly InkChoice[]): Promise<string | undefined> {
		return this.#overlay<string | undefined>(
			done => new InkPicker(title, items, done, () => inkPickerHeight(this.mode.ui.terminal.rows)),
		);
	}
	async #document(title: string, body: string): Promise<void> {
		await this.#overlay(
			done =>
				new InkDocument(
					title,
					body,
					() => Math.max(5, this.mode.ui.terminal.rows - 2),
					() => done(undefined),
				),
			true,
		);
	}
	async #dispatch(command: string): Promise<void> {
		// Exactly the interactive input hook used by typed commands; never fall back to a model prompt.
		const result = await this.mode.session.extensionRunner?.emitInput(command, undefined, "interactive");
		if (!result?.handled) throw new Error("此操作尚未接入产品命令，请返回输入区操作。");
	}
	async #run(initial: string): Promise<void> {
		this.#busy = true;
		try {
			let action: string | undefined = initial;
			if (action === "palette")
				action = await this.#choose("操作面板", [
					{ value: "sessions", label: "会话", description: "切换 / 新建 · F2" },
					{ value: "skills", label: "调用技能", description: "$brainstorming 等已启用技能" },
					{ value: "resources", label: "资源与工具", description: "选择 / 导入外部技能 · F3" },
					{ value: "diff", label: "文件差异", description: "查看工作区实际修改" },
					{ value: "sources", label: "研究来源", description: "区分摘要与已取得正文" },
					{
						value: "execution",
						label: this.mode.toolOutputExpanded ? "折叠执行记录" : "展开执行记录",
						description: "Ctrl+O",
					},
					{ value: "trace", label: "模型请求轨迹", description: "查看 / 对比本地记录" },
					{ value: "model", label: "模型连接", description: "选择或切换本会话模型" },
					{
						value: "permissions",
						label: "授权方式",
						description: permissionLabel(this.state.policy.approvalMode),
					},
					{ value: "plan", label: "切换计划 / 执行", description: "计划模式只读" },
					{ value: "sidebar", label: this.#layout.sidebar ? "收起侧栏" : "展开侧栏" },
					{ value: "stop", label: "停止当前回答", description: "保留聊天 · Esc" },
				]);
			if (!action || this.#disposed) return;
			switch (action) {
				case "sessions": {
					let id: string | undefined;
					// Each F2 visit starts on the default (non-archived) view; the
					// archived view is an explicit, temporary inspection mode.
					let archiveMode: SessionArchiveMode = "hide";
					for (;;) {
						await this.refreshSessions(archiveMode);
						const archivedCount =
							archiveMode === "only"
								? this.#sessions.length
								: ((await this.state.sessions?.list({ archived: "only" })) ?? []).length;
						const toggleLabel =
							archiveMode === "only" ? "返回未归档会话" : "查看已归档会话";
						id = await this.#choose("会话 · 当前工作区", [
							...(archiveMode === "only"
								? []
								: [{ value: "new", label: "+ 新建会话", description: "保存当前聊天与草稿" }]),
							...this.#sessions.map(info => ({
								value: info.id,
								label: `${info.pinned ? "置顶 · " : ""}${sessionDisplayTitle(info)}`,
								description: `${info.archived ? "已归档 · " : ""}${info.messageCount} 条消息 · ${formatSessionTime(info.modified)}`,
							})),
							{
								value: "toggle-archived",
								label: toggleLabel,
								description:
									archiveMode === "hide"
										? archivedCount
											? `列出 ${archivedCount} 个已归档会话`
											: "没有已归档会话"
										: "回到未归档列表",
							},
						]);
						if (id !== "toggle-archived") break;
						archiveMode = archiveMode === "hide" ? "only" : "hide";
					}
					if (id) await this.#dispatch(id === "new" ? "/new" : `/resume ${id}`);
					await this.refreshSessions();
					break;
				}
				case "skills": {
					const skill = await this.#choose(
						"技能 · 选择后填入输入框",
						(this.state.skillAccess?.effectiveSkills() ?? this.state.resources.skills).map(item => ({
							value: item.name,
							label: `$${item.name}`,
							description: item.description,
						})),
					);
					if (skill) {
						const draft = this.mode.editor.getExpandedText().replace(/^\$[^\s]*\s*/, "");
						this.mode.editor.setCollapsedText(`$${skill} ${draft}`);
					}
					break;
				}
				case "diff": {
					const diff = await collectProductDiff(this.state, undefined, this.#lifetime.signal);
					await this.#document(
						"文件差异 · 只读",
						[
							diff.note,
							`${diff.files.length} 个文件 · ${diff.complete ? "本次采集完整" : "存在省略"}`,
							...diff.excluded.map(item => `省略 ${item.path}: ${item.reason}`),
							"",
							diff.patch || "没有可显示的文本差异。",
						].join("\n"),
					);
					break;
				}
				case "sources": {
					const limit = SOURCE_RECENT_LIMIT;
					let sourcePage = await this.state.research.listSources(0, limit);
					if (!sourcePage.sources.length) {
						await this.#document("研究来源", "当前会话尚无来源记录。");
						break;
					}
					let source;
					for (;;) {
						const first = sourcePage.offset + 1;
						const last = sourcePage.offset + sourcePage.sources.length;
						const id = await this.#choose(
							`研究来源 · 第 ${first}–${last} 条 / 共 ${sourcePage.total} 条`,
							sourcePageChoices(sourcePage),
						);
						if (id === "older" && sourcePage.nextOffset !== undefined) {
							sourcePage = await this.state.research.listSources(sourcePage.nextOffset, limit);
							continue;
						}
						if (id === "newer") {
							sourcePage = await this.state.research.listSources(Math.max(0, sourcePage.offset - limit), limit);
							continue;
						}
						source = sourcePage.sources.find(item => item.id === id);
						break;
					}
					if (!source) break;
					let offset: number | undefined;
					let page: number | undefined;
					for (;;) {
						let current = source as SourceReadResult;
						if (offset !== undefined || page !== undefined) {
							try {
								current = await this.state.research.inspectSource(source.id, { offset, page });
							} catch (error) {
								await this.#document(
									"研究来源读取失败",
									error instanceof Error ? error.message : String(error),
								);
								break;
							}
						}
						await this.#document(
							`${current.id} · ${current.title}`,
							sourceDetail(current, this.state.research.reportReferences(current.id)),
						);
						const range = current.range;
						const next = await this.#choose("来源操作 · 不请求模型", [
							...(range.page === undefined && (current.coverage.totalPages ?? 0) > 1
								? [
										{
											value: "firstPage",
											label: "按页读取第 1 页",
											description: "PDF 分页读取本机记录",
										},
									]
								: []),
							...(range.nextOffset !== undefined
								? [
										{
											value: "continue",
											label: `继续读下一段（从第 ${range.nextOffset} 字符）`,
											description: "读取本机已保存的来源正文",
										},
									]
								: []),
							...(range.nextPage !== undefined
								? [
										{
											value: "page",
											label: `读取第 ${range.nextPage} 页`,
											description: "PDF 分页读取本机记录",
										},
									]
								: []),
							...(sourceOpenTarget(current)
								? [
										{
											value: "open",
											label: "打开原文",
											description: "用系统浏览器或编辑器打开来源地址",
										},
									]
								: []),
							{ value: "done", label: "完成", description: "返回来源列表" },
						]);
						if (next === "continue" && range.nextOffset !== undefined) {
							offset = range.nextOffset;
							// A page read may also have a character continuation; keep
							// the page so offsets stay relative to that page's text.
							page = range.page;
							continue;
						}
						if (next === "page" && range.nextPage !== undefined) {
							page = range.nextPage;
							offset = undefined;
							continue;
						}
						if (next === "firstPage") {
							page = 1;
							offset = undefined;
							continue;
						}
						if (next === "open") {
							const location = sourceOpenTarget(current);
							if (location) openPath(location);
						}
						break;
					}
					break;
				}
				case "execution":
					this.mode.setToolsExpanded(!this.mode.toolOutputExpanded);
					break;
				case "sidebar":
					this.#layout.sidebar = !this.#layout.sidebar;
					break;
				case "stop":
					// Use the same queue recovery and user-interrupt reason as Esc.
					// A bare session abort leaves queued input eligible for automatic delivery.
					if (this.mode.session.isStreaming || this.mode.session.isCompacting || this.mode.session.isRetrying)
						this.mode.editor.onEscape?.();
					break;
				default:
					await this.#dispatch(`/${action}`);
			}
		} catch (error) {
			if (!this.#disposed) this.mode.showError(error instanceof Error ? error.message : String(error));
		} finally {
			this.#busy = false;
			if (!this.#disposed) this.mode.ui.requestRender();
		}
	}
}
