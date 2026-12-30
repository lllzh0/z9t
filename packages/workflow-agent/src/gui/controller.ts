import type {
	ApprovalMode,
	ChangesPreviewWire,
	ChangesRestoreWire,
	ChangesViewWire,
	ChatSoul,
	CodeMode,
	CommandResult,
	GoalSnapshot,
	GuiCommand,
	ReviewScopeOptions,
	GuiInteractionAnswer,
	GuiSnapshot,
	JobSummary,
	ModelSelection,
	ModelAccessWire,
	ModelSummaryWire,
	PendingInteraction,
	AttachmentImageWire,
	ImageAttachmentWire,
	ResearchSourceDetailWire,
	ResearchSourceListWire,
	ProjectApplyCommandWire,
	ProjectMemoryCommand,
	ProjectMemorySnapshot,
	PersonalMemoryKind,
	PersonalMemoryView,
	ProjectSnapshotWire,
	ResourceSummary,
	RetryPlanWire,
	RuntimeCompactionSnapshot,
	RuntimeRetrySnapshot,
	RuntimeScope,
	TaskStartWire,
	RuntimeSnapshot,
	RuntimeStatus,
	RuntimeUsageSnapshot,
	SessionKey,
	SessionOrganizationAction,
	SessionOutcome,
	SessionSearchPage,
	TranscriptMatch,
	SessionSummary,
	SideChatReplyWire,
	SideChatHistoryWire,
	SideChatWorkWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntryText,
	TranscriptPage,
	UiStateUpdateWire,
	WorkspaceScope,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import { isReadOnlyCommand } from "./read-policy";

/** Workspace-level services the controller calls without owning their implementations. */
export interface WorkspacePort {
	cwd(): string;
	sessions(): Promise<SessionSummary[]>;
	presets(): GuiSnapshot["workspace"]["presets"];
	resources(): ResourceSummary[];
	tracesEnabled(): boolean;
	/** Local simulated model; the browser badges it instead of implying a paid model. */
	demo?(): boolean;
	newSession(review?:{taskId:string;runId:string;expectedRevision:number}): Promise<SessionKey>;
	forkSession?(session: SessionKey, sourceId?: string): Promise<SessionKey>;
	activateSession(key: SessionKey): Promise<void>;
	organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void>;
	readSession(key: SessionKey, cursor?: string, match?: TranscriptMatch, sourceId?: string): Promise<TranscriptPage>;
	readEntry(
		key: SessionKey,
		entryId: string,
		sourceId?: string,
		offset?: number,
	): Promise<TranscriptEntryText>;
	searchSessions(query: string, cursor?: string, session?: SessionKey): Promise<SessionSearchPage>;
	selectPreset(presetId: string): Promise<void>;
	jobs(): JobSummary[];
	jobOutput(jobId: string, cursor?: number): { text: string; cursor: number; truncated: boolean };
	stopJob(jobId: string): Promise<void>;
	pending(): PendingInteraction[];
	answer(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): Promise<void>;
	revokeResource(kind: "tool" | "skill" | "mcp", key: string): Promise<ResourceSummary[]>;
	research(options?: { offset?: number; limit?: number }): Promise<ResearchSourceListWire>;
	researchRead(
		id: string,
		options?: { offset?: number; limit?: number; page?: number },
	): Promise<ResearchSourceDetailWire>;
	readAttachment(session: SessionKey, sourceId: string, imageIndex: number): Promise<{ image: AttachmentImageWire }>;
	project(): Promise<ProjectSnapshotWire>;
	previewProjectTask?(taskId:string,session:SessionKey):Promise<{text:string;stamp:string;omissions:string[]}>;
	applyProject(command: ProjectApplyCommandWire, expectedRevision: number): Promise<ProjectSnapshotWire>;
	memory(): Promise<ProjectMemorySnapshot>;
	applyMemory(command: ProjectMemoryCommand, expectedRevision: number): Promise<ProjectMemorySnapshot>;
	ui(): Promise<WorkspaceUiStateWire>;
	saveUi(update: UiStateUpdateWire, expectedRevision: number): Promise<WorkspaceUiStateWire>;
	models(): ModelSummaryWire[];
	modelAccess?(): ModelAccessWire | undefined;
	traces(): Promise<TraceSummaryWire[]>;
	traceRead(id: string): Promise<TraceDetailWire>;
	traceCompare(left: string, right: string): Promise<TraceCompareWire>;
	/** Recorded direct text changes for the active session; command effects stay unknown. */
	changes?(): Promise<ChangesViewWire>;
	previewChanges?(turn: string, path?: string): Promise<ChangesPreviewWire>;
	restoreChanges?(input: {
		turn: string;
		path?: string;
		revision: string;
		confirmed: true;
	}): Promise<ChangesRestoreWire>;
}

/** Runtime-level services; absent until a runtime has been activated. */
export interface RuntimePort {
	scope(): RuntimeScope;
	status(): RuntimeStatus;
	steeringRunId?(): string | undefined;
	chatWorkRunning?(): boolean;
	reviewRunning?(): boolean;
	outcome?(): SessionOutcome | undefined;
	model(): ModelSelection | undefined;
	supportsImages?(): boolean;
	thinkingLevels?(): string[];
	runTerminal?(command: string): Promise<string>;
	writeTerminal?(jobId: string, line: string): Promise<void>;
	terminalRevision?(): number;
	resumeTerminalInput?(jobId: string, revision: number): void;
	latestPlan?(): RuntimeSnapshot["latestPlan"];
	planReplyId?(): string | undefined;
	submitPlan?(id: string): void;
	readPlan?(id: string): Record<string, unknown>;
	executePlan?(id: string): Promise<void>;
	plan(): boolean;
	codeMode?(): CodeMode | undefined;
	permissions(): ApprovalMode;
	goal(): GoalSnapshot | undefined;
	/** Token/context/cost estimate for the usage strip. */
	usage?(): RuntimeUsageSnapshot | undefined;
	/** Live compaction state, including the last completion/failure. */
	compaction?(): RuntimeCompactionSnapshot | undefined;
	/** Auto-retry countdown, if one is running. */
	retryState?(): RuntimeRetrySnapshot | undefined;
	/** Error/stopped entries whose recovery actions were dismissed. */
	dismissedRecovery?(): string[];
	submitTask?(intent: TaskStartWire, text: string, images?: ImageAttachmentWire[]): Promise<{ admitted: boolean; error?: string; needsVerification?: boolean }>;
	submit(
		text: string,
		steeringRunId?: string,
		images?: ImageAttachmentWire[],
	): Promise<{ admitted: boolean; error?: string }>;
	/**
	 * Retry/continue the last failed reply only after an explicit user action.
	 * `replayCallIds` is the separately confirmed tool replay; omitted means
	 * continue with the recorded results and no tool execution.
	 */
	retry?(
		recoveryId?: string,
		replayCallIds?: readonly string[],
	): Promise<{
		started: boolean;
		mode?: "continue" | "replay";
		calls?: readonly { callId: string; name: string }[];
	}>;
	/** Exact batch the runtime would replay for this failed turn. */
	retryPlan?(recoveryId: string): Promise<RetryPlanWire>;
	/** Manually compact the session, refusing a duplicate while one runs. */
	compact?(): Promise<{ started: boolean }>;
	projectDiff?(options: ReviewScopeOptions): Promise<unknown>;
	reviewProject?(snapshotId: string, options: ReviewScopeOptions & { comment?: string }): Promise<unknown>;
	reviewHistory?(): Promise<unknown>;
	cancelReview?(): void;
	dismissRecovery?(entryId: string): void;
	queuedMessages?(): NonNullable<RuntimeSnapshot["queuedMessages"]>;
	pauseQueuedMessage?(id: string): Promise<boolean>;
	removeQueuedMessage?(id: string): boolean;
	pausedMessages?(): NonNullable<RuntimeSnapshot["pausedMessages"]>;
	pausedCleanupPending?(): boolean;
	readPausedImages?(id: string): ImageAttachmentWire[] | undefined;
	editPausedMessage?(id: string, text: string, images?: ImageAttachmentWire[]): Promise<void>;
	/** True while the last stop could not confirm the main turn stopped. */
	stopUnconfirmed?(): boolean;
	/** Resume a paused message as a new submission; repeated calls for the same id never send twice. */
	resumePausedMessage?(
		id: string,
	): Promise<{ status: "resumed" | "missing" | "refused"; error?: string }>;
	/** Remove a paused message without sending it; repeated calls are no-ops. */
	discardPausedMessage?(id: string): { status: "discarded" | "missing" } | Promise<{ status: "discarded" | "missing" }>;
	/** Stop the turn that `scope` was validated for; a session switch makes it stale. */
	stop(scope?: RuntimeScope): Promise<void>;
	pauseGoal(): Promise<void>;
	resumeGoal?(): Promise<void>;
	dropGoal(): Promise<void>;
	setPlan(plan: boolean): void;
	setCodeMode?(mode: CodeMode): void;
	setPermissions(mode: ApprovalMode, options?: { confirmed?: boolean }): Promise<string | undefined>;
	selectModel(model: ModelSelection): Promise<void>;
	setTracesEnabled(enabled: boolean): Promise<{ enabled: boolean; warning?: string }>;
	sidechatSubmit(channelId: string, prompt: string, allowDispatch: boolean): Promise<SideChatReplyWire>;
	sidechatStop(channelId: string): Promise<void>;
	sidechatWork?(channelId: string): Promise<SideChatWorkWire[]>;
	sidechatHistory?(channelId: string): Promise<SideChatHistoryWire>;
	sidechatSetContext?(channelId: string, includeHistory: boolean): Promise<SideChatHistoryWire>;
	sidechatSoul?(channelId: string): Promise<ChatSoul>;
	setSidechatSoul?(channelId: string, soul: ChatSoul): Promise<ChatSoul>;
	personalMemory?(): Promise<PersonalMemoryView>;
	savePersonalMemory?(document: PersonalMemoryKind, text: string, revision: string): Promise<PersonalMemoryView>;
	setPersonalMemoryAccess?(destination: string, allow: boolean): Promise<PersonalMemoryView>;
}

export interface GuiControllerDeps {
	projectId: string;
	/** Monotonic per server lifetime; the browser discards older events. */
	serverEpoch(): string;
	/** Cursor of the last event the snapshot reflects. */
	cursor(): number;
	/** Control lease check; the server owns lease transitions. */
	allowsController(controllerId: string): boolean;
	workspace: WorkspacePort;
	/** Undefined before any runtime is activated. */
	runtime(): RuntimePort | undefined;
}

export type CommandFailureCode = "conflict" | "lease_lost" | "stale_scope" | "unsupported" | "refused" | "internal";

class CommandFailure extends Error {
	readonly code: CommandFailureCode;
	readonly data?: Record<string, unknown>;

	constructor(code: CommandFailureCode, message: string, data?: Record<string, unknown>) {
		super(message);
		this.name = "CommandFailure";
		this.code = code;
		this.data = data;
	}
}

function fail(code: CommandFailureCode, message: string, data?: Record<string, unknown>): never {
	throw new CommandFailure(code, message, data);
}

/**
 * Dispatches browser commands against the live product. Every command is
 * re-authorized here: the server never trusts the browser's scope, lease or
 * buttons. Unsupported methods fail explicitly instead of falling through.
 */
export class GuiController {
	#deps: GuiControllerDeps;
	readonly #pendingPaused = new Set<string>();

	constructor(deps: GuiControllerDeps) {
		this.#deps = deps;
	}

	async snapshot(): Promise<GuiSnapshot> {
		const workspace = this.#deps.workspace;
		const runtime = this.#deps.runtime();
		const modelAccess = workspace.modelAccess?.();
		return {
			v: 1,
			serverEpoch: this.#deps.serverEpoch(),
			cursor: this.#deps.cursor(),
			workspace: {
				projectId: this.#deps.projectId,
				cwd: workspace.cwd(),
				sessions: await workspace.sessions(),
				presets: workspace.presets(),
				resources: workspace.resources(),
				tracesEnabled: workspace.tracesEnabled(),
				models: workspace.models(),
				...(workspace.demo?.() ? { demo: true } : {}),
				...(modelAccess ? { modelAccess } : {}),
			},
			...(runtime
				? {
						runtime: {
							scope: runtime.scope(),
							session: { presetId: runtime.scope().presetId, sessionId: runtime.scope().sessionId },
							status: runtime.status(),
							steeringRunId: runtime.steeringRunId?.(),
							chatWorkRunning: runtime.chatWorkRunning?.(),
							reviewRunning: runtime.reviewRunning?.(),
							outcome: runtime.outcome?.(),
							...(runtime.model() ? { model: runtime.model() } : {}),
							...(runtime.thinkingLevels ? { thinkingLevels: runtime.thinkingLevels() } : {}),
							plan: runtime.plan(),
							latestPlan: runtime.latestPlan?.(),
							planReplyId: runtime.planReplyId?.(),
							codeMode: runtime.codeMode?.(),
							permissions: runtime.permissions(),
							terminalRevision: runtime.terminalRevision?.(),
							jobs: workspace.jobs(),
							...(runtime.queuedMessages ? { queuedMessages: runtime.queuedMessages() } : {}),
							...(() => {
								const paused = runtime.pausedMessages?.() ?? [];
								return paused.length ? { pausedMessages: paused } : {};
							})(),
							...(runtime.pausedCleanupPending?.() ? { pausedCleanupPending: true } : {}),
							...(runtime.stopUnconfirmed?.() ? { stopUnconfirmed: true } : {}),
							...(runtime.goal() ? { goal: runtime.goal() } : {}),
							...(() => {
								const usage = runtime.usage?.();
								return usage ? { usage } : {};
							})(),
							...(() => {
								const compaction = runtime.compaction?.();
								return compaction ? { compaction } : {};
							})(),
							...(() => {
								const retry = runtime.retryState?.();
								return retry ? { retry } : {};
							})(),
							...(() => {
								const dismissed = runtime.dismissedRecovery?.() ?? [];
								return dismissed.length ? { dismissedRecovery: dismissed } : {};
							})(),
						},
					}
				: {}),
			pending: workspace.pending(),
		};
	}

	async execute(command: GuiCommand): Promise<CommandResult> {
		const base = { commandId: command.commandId };
		try {
			// A released lease still allows the closed set of workspace reads;
			// every mutation and runtime action needs the lease. The scope checks
			// in #dispatch run afterwards either way, so a read for another
			// project or a stale runtime generation still fails.
			if (!isReadOnlyCommand(command) && !this.#deps.allowsController(command.controllerId))
				fail("lease_lost", "控制租约已失效；请先接管界面控制");
			const data = await this.#dispatch(command);
			return { ...base, ok: true, ...(data === undefined ? {} : { data }) };
		} catch (error) {
			if (error instanceof CommandFailure)
				return {
					...base,
					ok: false,
					code: error.code,
					message: error.message,
					...(error.data === undefined ? {} : { data: error.data }),
				};
			const external = (error as { code?: unknown; data?: unknown } | null)?.code;
			const data = (error as { data?: unknown } | null)?.data;
			const failureData =
				data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
			if (typeof external === "string" && ["conflict", "corrupt", "invalid", "restart_required", "stale_scope"].includes(external))
				return {
					...base,
					ok: false,
					code: external,
					message: error instanceof Error ? error.message : String(error),
					...(failureData === undefined ? {} : { data: failureData }),
				};
			return {
				...base,
				ok: false,
				code: "internal",
				message: error instanceof Error ? error.message : String(error),
				...(failureData === undefined ? {} : { data: failureData }),
			};
		}
	}

	async #dispatch(command: GuiCommand): Promise<Record<string, unknown> | undefined> {
		if (command.target.kind === "workspace") {
			this.#assertWorkspaceScope(command.target);
			if (
				this.#pendingPaused.size &&
				(command.type === "sessions.new" ||
					command.type === "sessions.activate" ||
					command.type === "sessions.fork" ||
					command.type === "sessions.organize")
			)
				fail("refused", "正在保存暂停消息，请稍后再切换。");
			return this.#dispatchWorkspace(command);
		}
		const runtime = this.#deps.runtime() ?? fail("stale_scope", "当前没有已激活的运行会话");
		this.#assertRuntimeScope(command.target, runtime.scope());
		if (
			command.type === "terminal.run" ||
			command.type === "terminal.input" ||
			command.type === "terminal.resumeInput"
		) {
			if (
				runtime.plan() ||
				!runtime.terminalRevision ||
				command.terminalRevision !== runtime.terminalRevision() ||
				(command.type === "terminal.run" &&
					(command.cwd !== this.#deps.workspace.cwd() || command.permissions !== runtime.permissions()))
			)
				fail("stale_scope", "终端目标或授权状态已变化。请先确认处于执行模式，重新核对目录和权限。");
		}
		if (
			command.type === "chat.paused.read" ||
			command.type === "chat.paused.edit" ||
			command.type === "chat.paused.draft" ||
			command.type === "chat.paused.resume" ||
			command.type === "chat.paused.discard"
		) {
			if (this.#pendingPaused.has(command.pauseId)) fail("refused", "这条暂停消息正在处理，请稍后核对。");
			this.#pendingPaused.add(command.pauseId);
			try {
				return await this.#dispatchRuntime(command, runtime);
			} finally {
				this.#pendingPaused.delete(command.pauseId);
			}
		}
		return this.#dispatchRuntime(command, runtime);
	}

	#assertWorkspaceScope(target: WorkspaceScope): void {
		if (target.projectId !== this.#deps.projectId) fail("stale_scope", "工作区已变化；请重新读取快照");
	}

	#assertRuntimeScope(target: RuntimeScope, current: RuntimeScope): void {
		if (
			target.projectId !== current.projectId ||
			target.presetId !== current.presetId ||
			target.sessionId !== current.sessionId ||
			target.generation !== current.generation
		)
			fail("stale_scope", "运行会话已变化；旧作用域不能继续操作");
	}

	async #dispatchWorkspace(command: GuiCommand): Promise<Record<string, unknown> | undefined> {
		const workspace = this.#deps.workspace;
		switch (command.type) {
			case "sessions.list":
				return { sessions: await workspace.sessions() };
			case "sessions.read":
				return {
					page: await workspace.readSession(command.session, command.cursor, command.match, command.sourceId),
				};
			case "sessions.entry":
				return {
					entry: await workspace.readEntry(
						command.session,
						command.entryId,
						command.sourceId,
						command.offset,
					),
				};
			case "sessions.search":
				return { search: await workspace.searchSessions(command.query, command.cursor, command.session) };
			case "sessions.new":
				return { session: await workspace.newSession(command.reviewTask) };
			case "sessions.fork":
				if (!workspace.forkSession) fail("unsupported", "当前运行不支持会话分支");
				return { session: await workspace.forkSession(command.session, command.sourceId) };
			case "sessions.activate":
				await workspace.activateSession(command.session);
				return undefined;
			case "sessions.organize":
				await workspace.organizeSession(command.session, command.action);
				return undefined;
			case "presets.select":
				await workspace.selectPreset(command.presetId);
				return undefined;
			case "resources.read":
				return { resources: workspace.resources() };
			case "resources.revoke":
				// Returning the updated list lets the sender keep the true state
				// even when another event is delayed.
				return { resources: await workspace.revokeResource(command.kind, command.key) };
			case "research.list":
				return {
					research: await workspace.research({
						...(command.offset === undefined ? {} : { offset: command.offset }),
						...(command.limit === undefined ? {} : { limit: command.limit }),
					}),
				};
			case "research.read":
				return {
					source: await workspace.researchRead(command.sourceId, {
						...(command.offset === undefined ? {} : { offset: command.offset }),
						...(command.limit === undefined ? {} : { limit: command.limit }),
						...(command.page === undefined ? {} : { page: command.page }),
					}),
				};
			case "attachments.read":
				return { attachment: await workspace.readAttachment(command.session, command.sourceId, command.imageIndex) };
			case "jobs.list":
				return { jobs: workspace.jobs() };
			case "jobs.output": {
				const page = workspace.jobOutput(command.jobId, command.cursor);
				return { text: page.text, cursor: page.cursor, truncated: page.truncated };
			}
			case "jobs.stop":
				await workspace.stopJob(command.jobId);
				return undefined;
			case "project.read":
				if(command.brief){
					if(!workspace.previewProjectTask)fail("unsupported","此工作台无法读取交接说明。");
					return {brief:await workspace.previewProjectTask(command.brief.taskId,command.brief.session)};
				}
				return { project: await workspace.project() };
			case "project.apply":
				return {
					project: await workspace.applyProject(command.command, command.expectedRevision),
				};
			case "memory.read":
				return { memory: await workspace.memory() };
			case "memory.apply":
				return { memory: await workspace.applyMemory(command.command, command.expectedRevision) };
			case "ui.read":
				return { ui: await workspace.ui() };
			case "ui.save":
				return { ui: await workspace.saveUi(command.update, command.expectedRevision) };
			case "traces.list":
				return { traces: await workspace.traces() };
			case "traces.read":
				return { trace: await workspace.traceRead(command.traceId) };
			case "traces.compare":
				return { comparison: await workspace.traceCompare(command.left, command.right) };
			case "changes.list":
				if (!workspace.changes) fail("unsupported", "当前运行不支持查看文件修改记录");
				return { changes: await workspace.changes() };
			case "changes.preview":
				if (!workspace.previewChanges) fail("unsupported", "当前运行不支持预览文件修改记录");
				return { preview: await workspace.previewChanges(command.turn, command.path) };
			case "changes.restore":
				if (!workspace.restoreChanges) fail("unsupported", "当前运行不支持恢复文件修改记录");
				return {
					restore: await workspace.restoreChanges({
						turn: command.turn,
						path: command.path,
						revision: command.revision,
						confirmed: true,
					}),
				};
		}
	}

	async #dispatchRuntime(command: GuiCommand, runtime: RuntimePort): Promise<Record<string, unknown> | undefined> {
		switch (command.type) {
			case "chat.submit": {
				if (command.images?.length && runtime.supportsImages?.() !== true)
					fail("unsupported", "当前模型不支持图片输入；图片未发送，仍保留在输入框。可移除图片或切换支持图片的模型。");
				if (command.taskStart) {
					if (!runtime.submitTask || command.delivery !== undefined) fail("unsupported", "当前运行端无法接收任务执行请求，请保留草稿。");
					const receipt = await runtime.submitTask(command.taskStart, command.text, command.images);
					if (receipt.needsVerification) fail("refused", receipt.error ?? "发送结果待核对，请先查看原会话。");
					if (!receipt.admitted) fail("refused", receipt.error ?? "任务说明未被接收，请核对原会话。");
					return { admitted: true };
				}
				const receipt = await runtime.submit(
					command.text,
					command.delivery === "steer" ? command.steeringRunId : undefined,
					command.images,
				);
				if (!receipt.admitted) fail("refused", receipt.error ?? "消息未被接纳；草稿已保留");
				return { admitted: true };
			}
			case "project.diff":
				if (!runtime.projectDiff) fail("unsupported", "当前运行不支持查看项目差异");
				return { diff: await runtime.projectDiff(command) };
			case "project.review.history":
				if (!runtime.reviewHistory) fail("unsupported", "当前运行不支持查看审查历史");
				return { reviews: await runtime.reviewHistory() };
			case "project.review":
				if (!runtime.reviewProject || !command.confirmed) fail("refused", "请先打开工作区差异并确认审查");
				return { review: await runtime.reviewProject(command.snapshotId, command) };
			case "project.review.cancel":
				if (!runtime.cancelReview) fail("unsupported", "无法取消审查");
				runtime.cancelReview();
				return undefined;
			case "chat.stop":
				await runtime.stop(command.target);
				return undefined;
			case "chat.retry":
				if (!runtime.retry) fail("unsupported", "当前运行不支持重试失败回答");
				return { ...(await runtime.retry(command.recoveryId, command.replay?.callIds)) };
			case "chat.retry.plan":
				if (!runtime.retryPlan) fail("unsupported", "当前运行不支持查看工具重放计划");
				return { plan: await runtime.retryPlan(command.recoveryId) };
			case "chat.compact":
				if (!runtime.compact) fail("unsupported", "当前运行不支持手动整理上下文");
				return { ...(await runtime.compact()) };
			case "chat.recovery.dismiss":
				if (!runtime.dismissRecovery) fail("unsupported", "当前运行不支持忽略失败恢复");
				runtime.dismissRecovery(command.recoveryId);
				return { dismissed: true };
			case "chat.queue.pause":
				if (!runtime.pauseQueuedMessage) fail("unsupported", "当前运行不支持暂停排队消息");
				if (!(await runtime.pauseQueuedMessage(command.queueId))) fail("refused", "这条消息已开始发送或已撤回。");
				return undefined;
			case "chat.queue.remove":
				if (!runtime.removeQueuedMessage) fail("unsupported", "当前运行不支持撤回排队消息");
				if (!runtime.removeQueuedMessage(command.queueId)) fail("refused", "这条消息已开始发送或已撤回。");
				return undefined;
			case "chat.paused.read": {
				const images = runtime.readPausedImages?.(command.pauseId);
				if (!images) fail("refused", "暂停消息已变化，请刷新后核对。");
				return { images };
			}
			case "chat.paused.edit": {
				if (!runtime.editPausedMessage) fail("unsupported", "当前运行不支持编辑暂停消息");
				await runtime.editPausedMessage(command.pauseId, command.text, command.images);
				return { status: "edited" };
			}
			case "chat.paused.draft": {
				if (!runtime.pausedMessages || !runtime.discardPausedMessage) fail("unsupported", "当前运行不支持转为草稿");
				const item = runtime.pausedMessages().find(entry => entry.id === command.pauseId);
				if (!item) return { status: "missing" };
				if (item.imageCount) fail("refused", "图片不能保存到文字草稿，请继续发送或丢弃。");
				const { presetId, sessionId } = command.target;
				const key = { presetId, sessionId, channelId: "main" };
				const workspace = this.#deps.workspace;
				const current = await workspace.ui();
				if (current.revision !== command.expectedRevision) fail("conflict", "草稿已变化，请核对后重试。");
				this.#assertRuntimeScope(command.target, runtime.scope());
				const existing = current.drafts.find(
					({ key: k }) => k.sessionId === sessionId && k.presetId === presetId && k.channelId === key.channelId,
				)?.text;
				const text = existing ? existing + "\n\n" + item.text : item.text;
				// Publish the saved draft before removing the queued copy. Losing
				// the browser reply now only requires a fresh snapshot.
				const ui = await workspace.saveUi({ drafts: [{ key, text }] }, current.revision);
				try {
					await runtime.discardPausedMessage(item.id);
				} catch (error) {
					// Keep the retry from appending the same paused text twice: roll
					// back the just-saved draft before surfacing the discard failure.
					try {
						await workspace.saveUi(
							{ drafts: [{ key, text: existing === undefined ? null : existing }] },
							ui.revision,
						);
					} catch (rollbackError) {
						throw new Error(
							`转为草稿失败（${error instanceof Error ? error.message : String(error)}），且回滚本页草稿失败（${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}）；请核对当前草稿后再重试。`,
						);
					}
					throw error;
				}
				return { status: "drafted", ui };
			}
			case "chat.paused.resume": {
				if (!runtime.resumePausedMessage) fail("unsupported", "当前运行不支持继续已暂停消息");
				const receipt = await runtime.resumePausedMessage(command.pauseId);
				if (receipt.status === "refused") fail("refused", receipt.error ?? "这条消息暂时不能继续；仍保持暂停。");
				// "missing" is the idempotent path: the id was already resumed or
				// discarded (possibly by a retried command), so nothing is sent again.
				return { status: receipt.status };
			}
			case "chat.paused.discard": {
				if (!runtime.discardPausedMessage) fail("unsupported", "当前运行不支持丢弃已暂停消息");
				return { status: (await runtime.discardPausedMessage(command.pauseId)).status };
			}
			case "goal.read": {
				const goal = runtime.goal();
				return goal ? { goal } : {};
			}
			case "goal.pause":
				await runtime.pauseGoal();
				return undefined;
			case "goal.resume":
				if (!runtime.resumeGoal) fail("unsupported", "当前运行不支持继续目标");
				await runtime.resumeGoal();
				return undefined;
			case "goal.drop":
				await runtime.dropGoal();
				return undefined;
			case "interaction.answer":
				fail("unsupported", "交互答复由服务器交互代理处理，不走控制器命令");
			case "model.select":
				await runtime.selectModel(command.model);
				return undefined;
			case "terminal.run":
				if (!runtime.runTerminal || !command.confirmed) fail("refused", "请确认运行命令");
				return { jobId: await runtime.runTerminal(command.command) };
			case "terminal.input":
				if (!runtime.writeTerminal) fail("unsupported", "终端不支持输入");
				await runtime.writeTerminal(command.jobId, command.line);
				return { written: true };
			case "terminal.resumeInput":
				if (!runtime.resumeTerminalInput || command.confirmed !== true)
					fail("refused", "请先核对原进程，再确认恢复输入。");
				runtime.resumeTerminalInput(command.jobId, command.terminalRevision);
				return { resumed: true };
			case "plan.submit":
				if (!runtime.submitPlan) fail("unsupported", "当前运行不支持提交计划");
				runtime.submitPlan(command.id);
				return { latestPlan: runtime.latestPlan?.() };
			case "plan.read":
				if (!runtime.readPlan) fail("unsupported", "当前运行不支持计划审阅");
				return runtime.readPlan(command.id);
			case "plan.execute":
				if (!runtime.executePlan || !command.confirmed) fail("refused", "请先确认计划");
				await runtime.executePlan(command.id);
				return { admitted: true };
			case "mode.setPlan":
				runtime.setPlan(command.plan);
				return undefined;
			case "mode.setCode":
				if (!runtime.setCodeMode) fail("unsupported", "当前运行不支持 Code Mode");
				runtime.setCodeMode(command.mode);
				return undefined;
			case "permissions.set": {
				const approvalModeNotice = await runtime.setPermissions(command.mode, {
					confirmed: command.confirmed === true,
				});
				return approvalModeNotice ? { approvalModeNotice } : undefined;
			}
			case "traces.setEnabled":
				// The toggle reports the worker's committed state, not the checkbox
				// the browser just changed; a failure leaves the old state in place.
				return { traces: await runtime.setTracesEnabled(command.enabled) };
			case "sidechat.submit":
				return {
					sidechat: await runtime.sidechatSubmit(
						command.channelId,
						command.prompt,
						command.allowDispatch === true,
					),
				};
			case "sidechat.work": {
				const [sidechatWork, sidechatSoul] = await Promise.all([
					runtime.sidechatWork?.(command.channelId),
					runtime.sidechatSoul?.(command.channelId),
				]);
				return { sidechatWork: sidechatWork ?? [], ...(sidechatSoul ? { sidechatSoul } : {}) };
			}
			case "sidechat.history": {
				if (!runtime.sidechatHistory) fail("unsupported", "当前运行不支持读取聊天窗历史");
				return { sidechatHistory: await runtime.sidechatHistory(command.channelId) };
			}
			case "sidechat.context": {
				if (!runtime.sidechatSetContext) fail("unsupported", "当前运行不支持调整聊天窗上下文");
				return {
					sidechatHistory: await runtime.sidechatSetContext(command.channelId, command.includeHistory),
				};
			}
			case "sidechat.soul.set":
				if (!runtime.setSidechatSoul) fail("unsupported", "当前运行不支持聊天风格切换");
				return { sidechatSoul: await runtime.setSidechatSoul(command.channelId, command.soul) };
			case "sidechat.stop":
				await runtime.sidechatStop(command.channelId);
				return undefined;
			case "personal.read":
				if (!runtime.personalMemory) fail("unsupported", "当前运行不支持个人记忆");
				return { personal: await runtime.personalMemory() };
			case "personal.save":
				if (!runtime.savePersonalMemory) fail("unsupported", "当前运行不支持个人记忆");
				return { personal: await runtime.savePersonalMemory(command.document, command.text, command.revision) };
			case "personal.access":
				if (!runtime.setPersonalMemoryAccess) fail("unsupported", "当前运行不支持个人记忆授权");
				return { personal: await runtime.setPersonalMemoryAccess(command.destinationId, command.allow) };
		}
	}
}
