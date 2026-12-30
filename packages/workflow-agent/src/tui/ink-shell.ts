import * as path from "node:path";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgComposerShape, cfgStatusLinePreset } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { matchesKey, Text, truncateToWidth, type Component } from "@oh-my-pi/pi-tui";
import { TRUNCATE_LENGTHS } from "@oh-my-pi/pi-tui/render/render-utils";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { appKey, editorKey, interruptKey } from "@oh-my-pi/pi-tui/chrome/keybinding-hints";
import { formatKeyHint } from "@oh-my-pi/pi-tui/app-keybindings";
import { isNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import { projectIntelligentUiText, runInputHint } from "@z9t/workflow-ui-protocol";
import type { RunState } from "../runtime/state";
import type { ProductSessionInfo, SessionArchiveMode } from "../runtime/sessions";
import { formatSessionTime, sessionDisplayTitle } from "../runtime/session-organization";
import { collectProductDiff } from "../review/diff";
import { permissionLabel } from "./permissions";
import { INK_KEYS } from "./guidance";
import { formatPreviewText } from "./operation-preview";
import { InkQueue } from "./ink-queue";
import { HookEditorComponent } from "@oh-my-pi/pi-tui/overlays/hook-editor";
import { compactImageMarkers, formatVisionMarker } from "@oh-my-pi/pi-tui/prompt/composer-attachments";
import { InkLayout } from "./ink-layout";
import { cachedActiveProjectTask, refreshActiveProjectTask, workflowStepsProgress } from "./project";
import { InkPicker, type InkChoice } from "./ink-picker";
import { PreviewDraftEditor } from "./preview-draft";
import type { SessionDrafts } from "./session-drafts";
import { InkDocument } from "./ink-document";
import { inkPickerHeight, showInkOverlay } from "./ink-overlay";
import { browseResearchSources } from "./research-source";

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
	restored: boolean;
	sessionId: string;
	sessionName?: string;
	presetId?: string;
	cwd: string;
	permission: string;
}

/** Time-ordered IDs share a prefix. Widen the suffix only on a collision. */
export function sessionIdWidth(ids: readonly string[]): number {
	const unique = [...new Set(ids)];
	let width = 8;
	while (new Set(unique.map(id => id.slice(-width))).size < unique.length) width++;
	return width;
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

/** Read only the requested transcript, without taking a writer lock or resolving images. */
export async function sessionPreview(info: ProductSessionInfo): Promise<string> {
	const messages = await loadSessionMessagesReadOnly(info.path, { hydrateImages: false });
	const excerpt = (role: "user" | "assistant") => {
		const message = messages.findLast(item => item.role === role);
		if (!message || message.role !== role) return "";
		const source = messageText(message.content);
		const text = (role === "assistant" ? projectIntelligentUiText(source) : source).replace(/\s+/g, " ").trim();
		return truncateToWidth(formatPreviewText(text), TRUNCATE_LENGTHS.LINE);
	};
	return [`最近提问：${excerpt("user") || "无文字"}`, `最近回复：${excerpt("assistant") || "无文字"}`].join("\n");
}

/** Only a transcript already present on entry counts as restored history. */
export function historyHeader(input: HistorySummaryInput): string | undefined {
	if (!input.messages.length) return undefined;
	const turns = input.messages.filter(message => message.role === "user").length;
	const task = input.messages
		.filter(message => message.role === "user")
		.map(message => messageText(message.content).replace(/\s+/g, " ").trim())
		.find(text => text.length > 0);
	const label = [`#${input.sessionId}`, input.sessionName?.trim()].filter(Boolean).join(" ");
	return [
		`${input.restored ? "已载入历史" : "当前会话"} · ${input.messages.length} 条消息 · ${turns} 轮对话${task ? ` · 原任务：${task.slice(0, 80)}${task.length > 80 ? "…" : ""}` : ""}`,
		`会话 ${label} · 预设 ${input.presetId ?? "legacy"} · 目录 ${input.cwd}`,
		`权限 ${input.permission} · 输入新任务继续；/new 另开空白会话 · /resume 查看历史`,
	].join("\n");
}

/** Product navigation over the existing session and permission controllers. */
export class InkShell {
	readonly #lifetime = new AbortController();
	readonly #layout: InkLayout;
	readonly #queue: InkQueue;
	readonly #header = new HistoryHeaderLine(() => this.#headerText());
	#sessions: ProductSessionInfo[] = [];
	#idWidth = 8;
	#restored = false;
	#removeInput?: () => void;
	#busy = false;
	#disposed = false;
	constructor(
		readonly mode: InteractiveMode,
		readonly state: RunState,
		readonly drafts: SessionDrafts,
	) {
		this.#queue = new InkQueue(mode, () => {
			if (!this.#busy && !this.#disposed) void this.#run("queue");
		});
		this.#layout = new InkLayout(() => ({
			activeTask: (() => {
				const active = cachedActiveProjectTask(state);
				return active
					? { ...active, steps: workflowStepsProgress(state.workflow.tasks) }
					: undefined;
			})(),
			workspace: `${path.basename(state.cwd)}${state.preset ? ` · ${state.preset.id}` : ""}`,
			session: [`#${this.#shortId()}`, mode.sessionName].filter(Boolean).join(" "),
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
			sessions: this.#sessions.slice(0, 3).map(info => this.#sessionLabel(info)),
			skills: (state.skillAccess?.effectiveSkills() ?? state.resources.skills).map(skill => skill.name),
			tools: mode.session.getActiveToolNames().length,
			queueSummary: this.#queue.summary(),
		}));
	}

	#shortId(id = this.mode.session.sessionManager.getSessionId()): string {
		return id.slice(-this.#idWidth);
	}
	#sessionLabel(info: ProductSessionInfo): string {
		return `#${this.#shortId(info.id)} ${info.pinned ? "置顶 · " : ""}${sessionDisplayTitle(info)}`;
	}
	#setSessions(sessions: ProductSessionInfo[]): void {
		const current = this.mode.session.sessionManager.getSessionId();
		this.#sessions = sessions.filter(info => info.id !== current);
		this.#idWidth = sessionIdWidth([current, ...this.#sessions.map(info => info.id)]);
	}
	/** Same wording on the placeholder, the layout and the persistent line below. */
	#runHintText(): string {
		return runInputHint({
			stop: interruptKey(),
			steer: editorKey("tui.input.submit"),
			queue: appKey(this.mode.keybindings, "app.message.followUp"),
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
				restored: this.#restored,
				sessionId: this.#shortId(),
				sessionName: this.mode.sessionName,
				presetId: this.state.preset?.id,
				cwd: this.state.cwd,
				permission,
			}) ??
			`从一个任务开始\n描述要修改的代码或需要研究的问题。\n\n${formatKeyHint(INK_KEYS.palette)} 查看操作 · $ 选择技能 · /hotkeys 快捷键`
		);
	}
	#refreshActiveTask(): void {
		refreshActiveProjectTask(this.state)
			.then(() => {
				if (!this.#disposed) this.mode.ui.requestRender();
			})
			.catch(() => {
				if (!this.#disposed) this.mode.ui.requestRender();
			});
	}
	/** The native session switches before the product state is rebound. */
	refreshHeader(): void {
		this.#restored = this.mode.session.messages.length > 0;
		this.#setSessions(this.#sessions);
		// Never paint the previous session/preset task while the new one is loading.
		this.#refreshActiveTask();
		if (!this.#disposed) this.mode.updatePendingMessagesDisplay();
		if (!this.#disposed) this.mode.ui.requestRender();
	}
	async start(): Promise<void> {
		this.#restored = this.mode.session.messages.length > 0;
		this.mode.queueControls = this.#queue;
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
		this.mode.hookWidgetContainerBelow.addChild(
			new Text(
				`${formatKeyHint(INK_KEYS.palette)} 操作  ${formatKeyHint(INK_KEYS.sessions)} 会话  ${formatKeyHint(INK_KEYS.resources)} 资源  / 命令  $ 技能`,
				0,
				0,
			),
		);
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
			const action = matchesKey(data, INK_KEYS.palette)
				? "palette"
				: matchesKey(data, INK_KEYS.sessions)
					? "sessions"
					: matchesKey(data, INK_KEYS.resources)
						? "resources"
						: undefined;
			if (!action) return;
			void this.#run(action);
			return { consume: true };
		});
		await this.refreshSessions();
		await refreshActiveProjectTask(this.state);
		if (!this.#disposed) this.mode.ui.requestRender();
	}
	async refreshSessions(mode: SessionArchiveMode = "hide"): Promise<void> {
		try {
			// The controller already applies archived/empty/pin rules and ordering;
			// re-sorting here would silently undo the shared pinned-first rule.
			this.#setSessions((await this.state.sessions?.list({ archived: mode })) ?? []);
		} catch (error) {
			if (!this.#disposed)
				this.mode.showWarning(`读取会话列表失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (!this.#disposed) this.mode.ui.requestRender();
	}
	dispose(): void {
		this.#disposed = true;
		this.mode.queueControls = undefined;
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

	#choose(title: string, items: readonly InkChoice[], initialValue?: string): Promise<string | undefined> {
		return this.#overlay<string | undefined>(
			done =>
				new InkPicker(title, items, done, () => inkPickerHeight(this.mode.ui.terminal.rows), {
					initialValue,
					requestRender: () => this.mode.ui.requestRender(),
				}),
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
	#sessionOccupied(): boolean {
		const session = this.mode.session;
		return !!(
			session.isStreaming ||
			session.isCompacting ||
			session.isRetrying ||
			session.hasAdmittedSubmission ||
			session.hasPostPromptWork ||
			session.queuedMessageCount ||
			session.getGoalModeState()?.enabled ||
			this.state.jobs.hasActiveJobs ||
			this.state.review?.busy
		);
	}

	async #parkDraft(info: ProductSessionInfo): Promise<void> {
		const preview = await sessionPreview(info);
		const initial = this.drafts.parkedText(info.id);
		if (initial === undefined) {
			await this.#document("此会话草稿含附件，请在任务结束后进入原会话编辑。", preview);
			return;
		}
		await this.#overlay(
			done =>
				new PreviewDraftEditor(
					this.#sessionLabel(info),
					preview,
					() =>
						this.#sessionOccupied()
							? "当前任务仍在运行，审批将在原会话处理。"
							: "当前任务已结束，返回后按 F2 切换到草稿。",
					() => done(undefined),
					this.mode.ui.terminal.rows,
					initial,
					value => this.drafts.saveParkedText(info.id, value),
				),
		);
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
						description: appKey(this.mode.keybindings, "app.tools.expand"),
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
					{ value: "queue", label: "管理待发消息", description: "撤回、编辑或发送" },
					{ value: "stop", label: "停止当前回答", description: "保留聊天 · Esc" },
				]);
			if (!action || this.#disposed) return;
			switch (action) {
				case "sessions": {
					let id: string | undefined;
					// Each F2 visit starts on the default (non-archived) view; the
					// archived view is an explicit, temporary inspection mode.
					let archiveMode: SessionArchiveMode = "hide";
					// Keep Enter bound to the advertised action even if the run ends while reading.
					const occupied = this.#sessionOccupied();
					for (;;) {
						await this.refreshSessions(archiveMode);
						const archivedCount =
							archiveMode === "only"
								? this.#sessions.length
								: ((await this.state.sessions?.list({ archived: "only" })) ?? []).length;
						const toggleLabel = archiveMode === "only" ? "返回未归档会话" : "查看已归档会话";
						id = await this.#choose(
							`会话 · 当前工作区 · 当前 #${this.#shortId()} · Tab 预览${occupied ? " · Enter 起草" : ""}`,
							[
								...(archiveMode === "only"
									? []
									: occupied
										? [{ value: "return", label: "返回当前任务", description: "选择下方会话可独立起草" }]
										: [{ value: "new", label: "+ 新建会话", description: "保存当前聊天与草稿" }]),
								...this.#sessions.map(info => ({
									value: info.id,
									label: (this.drafts.hasDraft(info.id) ? "草稿 · " : "") + this.#sessionLabel(info),
									preview: () => sessionPreview(info),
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
							],
						);
						if (id !== "toggle-archived") break;
						archiveMode = archiveMode === "hide" ? "only" : "hide";
					}
					if (id && id !== "return") {
						const selected = this.#sessions.find(item => item.id === id);
						if (selected && (occupied || this.#sessionOccupied())) await this.#parkDraft(selected);
						else await this.#dispatch(id === "new" ? "/new" : `/resume ${id}`);
					}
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
				case "sources":
					await browseResearchSources(
						this.state.research,
						(title, choices, initialValue) => this.#choose(title, choices, initialValue),
						(title, body) => this.#document(title, body),
					);
					break;
				case "execution":
					this.mode.setToolsExpanded(!this.mode.toolOutputExpanded);
					break;
				case "sidebar":
					this.#layout.sidebar = !this.#layout.sidebar;
					break;
				case "queue":
					await this.#queue.manage(
						(title, items) => this.#choose(title, items),
						({ text, images }) => {
							// Image-only queue entries may arrive without inline attachment markers.
							const missing = compactImageMarkers(text, images?.length ?? 0);
							if (missing && images) {
								for (const index of images.keys()) {
									if (!missing.keep.includes(index)) text += ` ${formatVisionMarker("image", index + 1)}`;
								}
							}
							return this.#overlay<RestoredQueuedMessage>(
								done =>
									new HookEditorComponent(
										this.mode.ui,
										"编辑暂停消息 · Enter 选择保存或发送 · Esc 取消编辑",
										text,
										(value, attachments) => done({ text: value, images: attachments }),
										() => done(undefined),
										{
											promptStyle: true,
											acceptImages: true,
											images,
											onPasteImage: () => this.mode.handleImagePaste(),
											onPasteImagePath: path => this.mode.handleImagePathPaste(path),
										},
									),
							);
						},
					);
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
