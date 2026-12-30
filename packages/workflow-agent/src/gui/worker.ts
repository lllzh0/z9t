import { latestPlan, readPlan, executionPrompt, markStarted, planReplyId, submitPlan } from "../runtime/plan-documents";
/**
 * GUI worker: the process that owns the product Host and the SDK.
 *
 * The server/supervisor parent never imports the SDK; it talks to this worker
 * over node-style IPC with a one-shot token. The browser reaches these commands
 * only through the server, which re-validates every message.
 */
import { realpath } from "node:fs/promises";
import * as fs from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { collectProductDiff } from "../review/diff";
import { reviewRecord, reviewHistory } from "../review/history";
import { codeMode, setCodeMode } from "../code-mode/control";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import chatWorkRequest from "../prompts/chat-work-request.md" with { type: "text" };
import chatWorkDelivery from "../prompts/chat-work-delivery.md" with { type: "text" };
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import type { RestoredQueuedMessage } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SKILL_PROMPT_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setSessionArchived, setSessionPinned } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import {
	approvalModeLabel,
	MAX_INTERACTION_DETAIL_CHARS,
	SIDE_CHAT_DISPATCH,
	steeringAuthorizationNotice,
	latestRecoveryEntry,
	type ImageAttachmentWire,
	type ResearchSourceDetailWire,
	type ResearchSourceListWire,
} from "@z9t/workflow-ui-protocol";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { MODEL_LOGIN_REQUIRED_EXIT, ModelLoginRequiredError } from "../models/login-required";
import type {
	ApprovalSummary,
	ChatSoul,
	CommandResult,
	FileApprovalPreview,
	GoalSnapshot,
	GuiEvent,
	GuiInteractionAnswer,
	ModelAccessWire,
	ModelLogoutResultWire,
	ModelSelection,
	ModelSummaryWire,
	PausedMessage,
	ProjectApplyCommandWire,
	ProjectMemoryCommand,
	PersonalMemoryKind,
	PresetSummary,
	ProjectSnapshotWire,
	QueuedMessage,
	ResourceSummary,
	RetryPlanWire,
	ReviewScopeOptions,
	RuntimeScope,
	TaskStartWire,
	RuntimeSnapshot,
	RuntimeUsageSnapshot,
	CodeMode,
	RuntimeStatus,
	SessionKey,
	SessionOrganizationAction,
	SessionOutcome,
	TranscriptMatch,
	SessionSummary,
	SideChatReplyWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntry,
	UiStateUpdateWire,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import { ProjectStore, type TaskBoard } from "../project/store";
import { dispatchTask, type TaskAdmission } from "../project/dispatch";
import { observeTaskTurn } from "../project/turn-observer";
import { ProjectExecution } from "../project/execution";
import { startIsolatedReview, isReviewSession } from "../project/review-lease";
import { prepareProjectBrief } from "../project/brief";
import { workspaceVersion } from "../project/version";
import { UiStateStore } from "../project/ui-state";
import { resolveProjectLocation } from "../project/location";
import { ProjectStorageError } from "../project/types";
import type { ProjectCommand, UiStateUpdate, WorkspaceUiState } from "../project/types";
import { SideChatService, type SideChatSession } from "./sidechat";
import {
	CHAT_WORK_MESSAGE_TYPE,
	chatReceipt,
	sameChatScope,
	type ChatWorkInput,
	type ChatWorkOutcome,
} from "./chat-work";
import { runChatPersona } from "./chat-persona";
import { savePersonalMemory } from "./personal-memory";
import { authorizedPersonalMemory, personalMemoryView, setPersonalMemoryAccess } from "./personal-memory-access";
import { runTeamHumanCommand } from "../collaboration/human-command";
import { TraceService } from "./trace";
import { listPresets, presetBaseConfig } from "../presets/store";
import { builtinPreset, presetId as validatePresetId, readPreset } from "../presets/presets";
import { presetCapabilities } from "../presets/capabilities";
import { PRODUCT_TOOL_NAMES } from "../runtime/tool-catalog";
import { authorizationSnapshot, authorizationTransition } from "../runtime/authorization";
import { projectRulesSnapshot } from "../project/rules";
import { resourceNotice, resourceSummaries, revokeResource as revokeResourceState } from "./resources";
import { ProductActions } from "../control/actions";
import { assertSurfaceAccepting, classifyProductInput } from "../control/input";
import { applyApprovalMode, approvalModeNotice } from "../control/permissions";
import {
	approvalAnswerToPolicy,
	approvalFallbackDetail,
	approvalSummary,
	temporaryToolDetail,
	type ApprovalContext,
} from "./approval-summary";
import type { Request } from "../policy/policy";
import { openHost, type Host } from "../runtime/host";
import { isProjectTasksEnabled, readWorkbenchSettings, saveWorkbenchSettings } from "./workbench-settings";
import { sessionStateDirectory } from "../runtime/session-state";
import type { ModelBinding } from "../models/controller";
import { redact, readJson } from "../storage";
import type { PreparedSkill } from "../skills/temporary";
import { GuiController, type RuntimePort, type WorkspacePort } from "./controller";
import {
	changesPreview,
	changesView,
	restoreChanges as restoreJournalChanges,
	type RestoreChangeInput,
} from "./changes";
import { imageContentsFromWire } from "./image-attachments";
import {
	loadPausedEntries,
	pauseScopeKey,
	savePausedEntries,
	type PausedEntry,
} from "./paused-messages";
import {
	listSessions,
	readSessionAttachment,
	readTaskFragment,
	readTranscriptEntry,
	readTranscriptPage,
	resolveSessionFile,
	workspaceSessionAgentDir,
	workspaceSessionRoot,
	type SessionRoot,
} from "./history";
import { researchSourceDetail, researchSourceList } from "./research";
import { SessionSearch } from "./search";
import { InteractionBroker, type InteractionRequest } from "./interaction-broker";
import { describeRetryPlan, jobSummaries, transcriptEntriesFromMessages } from "./projection";
import { classifyCompactionFailure, RuntimeActivityTracker, runtimeStatus } from "./runtime-activity";
import {
	GUI_WORKER_TOKEN_ENV,
	parseWorkerMessage,
	type WorkerMessage,
	type WorkerReplyPayload,
	type WorkerScopeInfo,
} from "./worker-protocol";

const chatWorkOrigin = new AsyncLocalStorage<string>();

/** Adds the persisted source id to linkable entries, leaving notices/customs alone. */
function sourcedEntries(entries: TranscriptEntry[], sourceId: string): TranscriptEntry[] {
	return entries.map(entry =>
		entry.role === "notice" || entry.role === "custom" ? entry : { ...entry, sourceId },
	);
}

/**
 * A deferred persistence callback must not resurrect an entry another message
 * removed (e.g. an earlier stopped card replaced by a parallel interrupted
 * result), nor an entry already dropped from the bounded live window.
 */
export function lateSourceEntries(
	projected: readonly TranscriptEntry[],
	sourceId: string,
	completedEntries: readonly TranscriptEntry[],
): TranscriptEntry[] {
	const current = new Set(completedEntries.map(entry => entry.id));
	return sourcedEntries([...projected], sourceId).filter(entry => current.has(entry.id));
}

function sameRuntimeScope(left: RuntimeScope, right: RuntimeScope): boolean {
	return (
		left.projectId === right.projectId &&
		left.presetId === right.presetId &&
		left.sessionId === right.sessionId &&
		left.generation === right.generation
	);
}

export const GUI_WORKER_READY_TIMEOUT_MS = process.platform === "win32" ? 240_000 : 60_000;

export interface WorkerSettings {
	token: string;
	home: string;
	cwd: string;
	preset?: string;
	resume?: string;
	resumeSessionId?: string;
	light: boolean;
	demo: boolean;
	permissions?: "manual" | "auto" | "full";
	plan: boolean;
}

export function settingsFromEnvironment(): WorkerSettings {
	const token = process.env[GUI_WORKER_TOKEN_ENV]?.trim();
	if (!token) throw new Error(`缺少 ${GUI_WORKER_TOKEN_ENV}；GUI worker 只能由服务进程启动`);
	const home = process.env.Z9T_HOME ?? process.env.MY_AGENT_HOME;
	const cwd = process.env.Z9T_CWD ?? process.env.MY_AGENT_CWD;
	if (!home || !cwd) throw new Error("GUI worker 缺少数据目录或工作目录");
	const preset = process.env.MY_AGENT_GUI_PRESET?.trim() || undefined;
	const permissions = process.env.MY_AGENT_GUI_PERMISSIONS?.trim();
	const resumeSessionId = process.env.MY_AGENT_GUI_RESUME_SESSION_ID?.trim();
	return {
		token,
		home: path.resolve(home),
		cwd: path.resolve(cwd),
		...(preset ? { preset } : {}),
		...(process.env.MY_AGENT_GUI_RESUME?.trim() ? { resume: process.env.MY_AGENT_GUI_RESUME.trim() } : {}),
		...(resumeSessionId ? { resumeSessionId } : {}),
		light: process.env.MY_AGENT_GUI_LIGHT === "1",
		demo: process.env.MY_AGENT_GUI_DEMO === "1",
		...(permissions === "manual" || permissions === "auto" || permissions === "full" ? { permissions } : {}),
		plan: process.env.MY_AGENT_GUI_PLAN === "1",
	};
}

function projectWire(
	snapshot: TaskBoard,
	titles: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ProjectSnapshotWire {
	return {
		v: 1,
		projectId: snapshot.projectId,
		workspace: snapshot.workspace,
		revision: snapshot.revision,
		updatedAt: snapshot.updatedAt,
		...(snapshot.schemaVersion === 2 ? { runs: snapshot.runs.map(({runId,taskId,requestId,session,state,sequence,preparedAt,startedAt,endedAt,manualCheck,manualEnd,role,criteriaVersion,modelId})=>({runId,taskId,requestId,session,state,sequence,preparedAt,startedAt,endedAt,manualCheck,manualEnd,role,criteriaVersion,modelId})) } : {}),
		tasks: snapshot.tasks.map(task => ({
			id: task.id,
			number: task.number,
			title: task.title,
			...(task.description === undefined ? {} : { description: task.description }),
			...(task.nextStep === undefined ? {} : { nextStep: task.nextStep }),
			stage: task.stage,
			focused: task.focus,
			acceptance: task.acceptance,
			...(snapshot.schemaVersion===2?{criteriaHistory:task.criteriaHistory,checks:task.checks,reviews:task.reviews?.map(review=>({
				...review,checked:review.checked.kind==="working"?{kind:"working" as const,base:review.checked.base,digest:review.checked.digest}:review.checked,
			})),rework:task.rework}:{}),
			evidence: task.evidence.map(item => ({ kind: item.kind, summary: item.summary, at: item.at })),
			sessions: task.sessions.map(({ presetId, sessionId }) => ({
				presetId,
				sessionId,
				title: titles.get(presetId)?.get(sessionId),
			})),
			fragments: task.fragments?.map(({ session, sourceId, role, snippet, at }) => ({
				session: { presetId: session.presetId, sessionId: session.sessionId },
				sourceId,
				role,
				snippet,
				at,
			})),
			...(task.waiting ? { waiting: { kind: task.waiting.kind, reason: task.waiting.reason } } : {}),
			...(task.acceptances?.length
				? {
						acceptances: task.acceptances.map(({ version, at, criteria, evidence, legacy, atUnknown,review }) => ({
							...(review?{review}:{}),
							version,
							at,
							criteria,
							evidence,
							...(legacy === undefined ? {} : { legacy }),
							...(atUnknown === undefined ? {} : { atUnknown }),
						})),
					}
				: {}),
			...(task.cancelled ? { cancelled: { reason: task.cancelled.reason, at: task.cancelled.at } } : {}),
			...(task.cancellationHistory?.length
				? {
						cancellationHistory: task.cancellationHistory.map(({ reason, at, reopenedAt }) => ({
							reason,
							at,
							...(reopenedAt === undefined ? {} : { reopenedAt }),
						})),
					}
				: {}),
			...(task.archivedAt === undefined ? {} : { archivedAt: task.archivedAt }),
			updatedAt: task.updatedAt,
			revision: task.revision,
		})),
	};
}

function uiWire(state: WorkspaceUiState): WorkspaceUiStateWire {
	return {
		v: 1,
		revision: state.revision,
		view: state.view,
		drafts: state.drafts.map(entry => ({ key: entry.key, text: entry.text, updatedAt: entry.updatedAt })),
		updatedAt: state.updatedAt,
	};
}

function uiUpdateOf(update: UiStateUpdateWire): UiStateUpdate {
	return structuredClone(update) as UiStateUpdate;
}

/**
 * True only when the session file is absent. Permission errors are treated as
 * "still present": without proof the file is gone, deleting companion copies
 * would claim a session was removed while it can still be opened.
 */
async function sessionFileRemoved(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/**
 * Removes the per-session runtime state directory (jobs, traces, collaboration
 * data, journal members, etc.) after its session file was deleted. A manifest
 * that names another preset/session is treated as foreign and left alone; a
 * missing manifest is treated as owned because the directory path is keyed by
 * the globally unique session ID.
 */
export async function removeSessionStateDirectory(home: string, key: SessionKey): Promise<void> {
	const directory = sessionStateDirectory(home, key.sessionId);
	let manifest: unknown;
	try {
		manifest = await readJson(path.join(directory, "manifest.json"));
	} catch (error) {
		throw new Error(
			`会话状态清单不可读，未删除 ${directory}：${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (manifest !== undefined) {
		if (typeof manifest !== "object" || manifest === null)
			throw new Error(`会话状态清单结构无效，未删除 ${directory}`);
		const record = manifest as Record<string, unknown>;
		if (record.sessionId !== undefined && record.sessionId !== key.sessionId)
			throw new Error(`会话状态清单属于其他会话，未删除 ${directory}`);
		const preset = record.preset;
		if (preset && typeof preset === "object" && (preset as { id?: unknown }).id !== key.presetId)
			throw new Error(`会话状态清单属于其他预设，未删除 ${directory}`);
	}
	await fs.rm(directory, { recursive: true, force: true });
}

/** Sends validated envelopes to the supervising parent and assigns event seqs. */
class WorkerChannel {
	readonly #token: string;
	readonly #epoch = Bun.randomUUIDv7();
	#seq = 0;

	constructor(token: string) {
		this.#token = token;
	}

	get epoch(): string {
		return this.#epoch;
	}

	get seq(): number {
		return this.#seq;
	}

	send(reply: WorkerReplyPayload): void {
		process.send?.({ ...reply, v: 1, token: this.#token });
	}

	event<T extends string, P>(target: GuiEvent["target"], type: T, payload: P): void {
		this.#seq++;
		const event = { v: 1, serverEpoch: this.#epoch, seq: this.#seq, target, type, payload } as unknown as GuiEvent;
		this.send({ type: "event", event });
	}
}

/**
 * Turns headless product surfaces (approvals, ask_user, notices) into pending
 * browser interactions. It waits for the host's runtime scope before accepting
 * the first request.
 */
class WorkerInteractions {
	readonly #channel: WorkerChannel;
	readonly #waiting: Promise<void>;
	#resolveReady!: () => void;
	#broker?: InteractionBroker;
	#lastPending = new Set<string>();

	constructor(channel: WorkerChannel) {
		this.#channel = channel;
		this.#waiting = new Promise(resolve => {
			this.#resolveReady = resolve;
		});
	}

	attach(scope: RuntimeScope): InteractionBroker {
		if (this.#broker) this.#broker.close("stale");
		const broker = new InteractionBroker(scope);
		this.#broker = broker;
		broker.subscribe(() => this.#emitPending(scope));
		this.#resolveReady();
		this.#emitPending(scope);
		return broker;
	}

	get broker(): InteractionBroker | undefined {
		return this.#broker;
	}

	async request(input: InteractionRequest, signal?: AbortSignal): Promise<GuiInteractionAnswer | undefined> {
		await this.#waiting;
		const broker = this.#broker;
		if (!broker) return undefined;
		const outcome = await broker.request(input, signal);
		return outcome.status === "answered" ? outcome.answer : undefined;
	}

	#emitPending(scope: RuntimeScope): void {
		const pending = this.#broker?.pending() ?? [];
		const now = new Set(pending.map(item => item.requestId));
		for (const requestId of this.#lastPending) {
			if (!now.has(requestId)) this.#channel.event(scope, "interaction.settled", { requestId });
		}
		for (const item of pending) {
			if (!this.#lastPending.has(item.requestId)) this.#channel.event(item.scope, "interaction", item);
		}
		this.#lastPending = now;
	}
}

export class WorkerRuntime implements RuntimePort {
	readonly #host: Host;
	readonly #scope: () => RuntimeScope;
	readonly #actions: ProductActions;
	readonly #queued = new WeakMap<AgentMessage, { view: QueuedMessage; messages: readonly AgentMessage[] }>();
	/** Stopped-but-undelivered user messages; never part of the agent queues. */
	readonly #paused: PausedEntry[] = [];
	readonly #durablePaused = new WeakSet<PausedEntry>();
	readonly #unreadablePaused = new Set<string>();
	readonly #pendingPausedCleanup = new Set<string>();
	/** Ids whose explicit resume is still awaiting admission; they stay paused until admitted. */
	readonly #pausedResuming = new Set<string>();
	#pausedPersistTail: Promise<void> = Promise.resolve();
	#stopTask?: Promise<void>;
	#stopTaskScope?: RuntimeScope;
	#stopUnconfirmed = false;
	#inputPreparation?: AbortController;
	#steeringRun?: { signal: AbortSignal; user?: AgentMessage; id: string };
	#chatWorkRunning = false;
	/** Invalidates dispatches already waiting for this session or refreshing its policy. */
	#chatWorkGeneration = 0;
	readonly #sidechat: SideChatService;
	readonly #activity: RuntimeActivityTracker;
	#manualCompaction?: { since: number };
	#usageCache?: { key: string; value: RuntimeUsageSnapshot };
	#goalResumePending = false;
	/** Recovery actions the user gave up on, keyed by runtime session scope. */
	readonly #dismissedRecovery = new Map<string, Set<string>>();
	#changed: () => void = () => {};

	constructor(
		host: Host,
		scope: () => RuntimeScope,
		actions: ProductActions,
		sidechat: SideChatService,
		activity: RuntimeActivityTracker,
		readonly latestRecoveryId: () => string | undefined,
	) {
		this.#host = host;
		this.#scope = scope;
		this.#actions = actions;
		this.#sidechat = sidechat;
		this.#activity = activity;
	}

	/** Lets the worker owner refresh runtime/workspace projections after mutations. */
	set onChanged(listener: () => void) {
		this.#changed = listener;
	}

	scope(): RuntimeScope {
		return this.#scope();
	}

	status(): RuntimeStatus {
		// Compaction and the auto-retry wait own the session: reporting idle
		// would re-enable send/switch while the runtime still refuses them.
		return runtimeStatus({
			chatWorkRunning: this.#chatWorkRunning,
			streaming: this.#host.session.isStreaming,
			compacting: this.#host.session.isCompacting || this.#manualCompaction !== undefined,
			retrying: this.#host.session.isRetrying,
		});
	}

	steeringRunId(): string | undefined {
		const agent = this.#host.session.agent;
		const signal = agent.activeRunSignal;
		if (!signal || this.#chatWorkRunning) return undefined;
		const user = agent.state.messages.findLast(message => message.role === "user" && !message.steering);
		if (this.#steeringRun?.signal !== signal || this.#steeringRun.user !== user)
			this.#steeringRun = { signal, user, id: Bun.randomUUIDv7() };
		return this.#steeringRun.id;
	}

	chatWorkRunning(): boolean {
		return this.#chatWorkRunning;
	}

	outcome(): SessionOutcome | undefined {
		const message = this.#host.session.messages.findLast(item => item.role === "assistant");
		if (message?.role !== "assistant") return;
		switch (message.stopReason) {
			case "error":
				return "error";
			case "aborted":
				return "aborted";
			case "length":
				return "interrupted";
			default:
				return "complete";
		}
	}

	model(): ModelSelection | undefined {
		const choice = this.#host.state.models?.current();
		const thinkingLevel = this.#host.session.configuredThinkingLevel();
		return choice ? { provider: choice.provider, id: choice.id, key: choice.key, thinkingLevel } : undefined;
	}

	supportsImages(): boolean {
		return this.#host.state.models?.activeModel()?.input.includes("image") === true;
	}

	thinkingLevels(): string[] {
		return this.#host.session.getAvailableEffortSelectors();
	}

	async runTerminal(command: string): Promise<string> {
		const state = this.#host.state;
		if (this.status() !== "idle" || this.#inputPreparation || this.#stopTask || this.reviewRunning())
			throw new Error("请等待当前任务完成后再运行命令。");
		state.sessions?.assertSubmissionAllowed();
		return (await state.jobs.start(command, { interactive: true, timeoutMs: 1_200_000 })).id;
	}

	async writeTerminal(jobId: string, line: string): Promise<void> {
		return this.#host.state.jobs.input(jobId, line);
	}

	terminalRevision(): number {
		return this.#host.state.policy.terminalRevision;
	}

	resumeTerminalInput(jobId: string, revision: number): void {
		this.#host.state.jobs.resumeInput(jobId, revision);
	}

	latestPlan() {
		return latestPlan(this.#host.session.sessionManager);
	}

	planReplyId() {
		return this.plan() ? planReplyId(this.#host.session.sessionManager) : undefined;
	}

	submitPlan(id: string): void {
		this.#assertPlanReady();
		submitPlan(this.#host.session.sessionManager, id, this.plan());
	}

	readPlan(id: string) {
		return readPlan(this.#host.session.sessionManager, id);
	}

	#assertPlanReady(): void {
		if (!this.plan() || this.status() !== "idle" || this.#inputPreparation || this.#stopTask || this.reviewRunning())
			throw new Error("请先进入计划模式并等待当前工作完成。");
	}

	async executePlan(id: string): Promise<void> {
		this.#assertPlanReady();
		const manager = this.#host.session.sessionManager;
		const origin = this.scope();
		const text = executionPrompt(manager, id);
		this.setPlan(false);
		try {
			const receipt = await this.submit(text);
			if (!receipt.admitted) throw new Error(receipt.error ?? "未能发送计划");
		} catch (error) {
			if (sameRuntimeScope(origin, this.scope())) this.setPlan(true);
			throw error;
		}
		if (sameRuntimeScope(origin, this.scope())) markStarted(manager, id);
		this.#changed();
	}

	plan(): boolean {
		return this.#host.state.policy.mode === "plan";
	}

	codeMode(): CodeMode | undefined {
		return codeMode(this.#host.state);
	}

	permissions(): "manual" | "auto" | "full" {
		return this.#host.state.policy.approvalMode;
	}

	goal(): GoalSnapshot | undefined {
		const state = this.#host.session.getGoalModeState();
		if (!state?.goal) return undefined;
		const raw = String(state.goal.status);
		const status: GoalSnapshot["status"] =
			raw === "complete"
				? "completed"
				: raw === "paused"
					? "paused"
					: raw === "dropped"
						? "dropped"
						: raw === "budget-limited"
							? "budget-limited"
							: "active";
		// Completed/dropped goals stay in the session record but no longer govern
		// any controls; paused goals must remain visible so they can be resumed.
		if (status === "completed" || status === "dropped") return undefined;
		return {
			objective: state.goal.objective,
			status,
			tokensUsed: state.goal.tokensUsed,
			...(state.goal.tokenBudget === undefined ? {} : { tokenBudget: state.goal.tokenBudget }),
		};
	}

	/**
	 * Session usage for the lightweight strip. Context numbers are local
	 * estimates. The active model's pricing status is reported separately from
	 * the session's accumulated cost, which is priced per historical call so
	 * switching models cannot hide earlier spending. Calls without pricing or
	 * usage are counted as partial instead of being presented as $0.
	 */
	usage(): RuntimeUsageSnapshot | undefined {
		const session = this.#host.session;
		const model = this.#host.state.models?.activeModel();
		const branch = session.sessionManager.getBranchView().length;
		const pricing = model ? getModelPricingStatus(model) : "unknown";
		const key = `${this.scope().sessionId}:${session.agent.state.messages.length}:${branch}:${session.contextUsageRevision}:${model?.provider ?? ""}/${model?.id ?? ""}:${pricing}`;
		if (this.#usageCache?.key === key) return this.#usageCache.value;
		let value: RuntimeUsageSnapshot;
		try {
			const stats = session.getSessionStats();
			const context = session.getContextUsage();
			const accumulatedCostUsd = stats.knownCost;
			const unpricedCalls = stats.unpricedCalls;
			const costPartial = unpricedCalls > 0;
			value = {
				...(context
					? {
							context: {
								tokens: context.tokens,
								contextWindow: context.contextWindow,
								percent: context.percent,
								estimated: true as const,
							},
						}
					: {}),
				inputTokens: stats.tokens.input,
				outputTokens: stats.tokens.output,
				cacheReadTokens: stats.tokens.cacheRead,
				cacheWriteTokens: stats.tokens.cacheWrite,
				totalTokens: stats.tokens.total,
				...(costPartial ? {} : { costUsd: accumulatedCostUsd }),
				pricing,
				accumulatedCostUsd,
				unpricedCalls,
				costPartial,
			};
		} catch {
			return undefined;
		}
		this.#usageCache = { key, value };
		return value;
	}

	compactionState() {
		return this.#activity.compactionState(
			this.scope().generation,
			this.#host.session.isCompacting || this.#manualCompaction !== undefined,
		);
	}

	retryState() {
		return this.#activity.retryState(this.scope().generation);
	}

	dismissedRecovery(): string[] {
		return [...(this.#dismissedRecovery.get(pauseScopeKey(this.scope())) ?? [])];
	}

	dismissRecovery(recoveryId: string): void {
		const key = pauseScopeKey(this.scope());
		let entries = this.#dismissedRecovery.get(key);
		if (!entries) {
			entries = new Set();
			this.#dismissedRecovery.set(key, entries);
		}
		entries.add(recoveryId);
		this.#changed();
	}

	/**
	 * Report the exact batch the runtime would replay for this failed turn.
	 * The browser renders only these calls; a later confirmation is re-checked
	 * against the same plan before anything is stripped.
	 */
	async retryPlan(recoveryId: string): Promise<RetryPlanWire> {
		if (recoveryId !== this.latestRecoveryId())
			throw new Error("待重试的回答已变化，请重新核对最近消息。");
		if (this.#manualCompaction) throw new Error("正在整理上下文；请等待完成后再重试。");
		if (this.status() !== "idle")
			throw new Error("回答仍在运行或正在自动重试；先停止或等待完成后再重试。");
		const session = this.#host.session;
		return describeRetryPlan(session.agent.state.messages, session.retryPlan({ skipCustomTypes: ["file-undo"] }));
	}

	/**
	 * Retry/continue the last failed or interrupted reply after an explicit
	 * click. Without `replayCallIds` this is continue: recorded tool results are
	 * kept and no tool runs again. A replay is only accepted when the browser
	 * echoes the exact call ids it showed, and the underlying batch still
	 * qualifies; otherwise nothing is executed.
	 */
	async retry(
		recoveryId?: string,
		replayCallIds?: readonly string[],
	): Promise<{ started: true; mode: "continue" | "replay"; calls: { callId: string; name: string }[] }> {
		if (this.#host.state.answerUiRestorePending) await this.#restoreMainPrompt();
		if (recoveryId !== undefined && recoveryId !== this.latestRecoveryId())
			throw new Error("待重试的回答已变化，请重新核对最近消息。");
		if (this.#manualCompaction) throw new Error("正在整理上下文；请等待完成后再重试。");
		if (this.status() !== "idle")
			throw new Error("回答仍在运行或正在自动重试；先停止或等待完成后再重试。");
		if (replayCallIds !== undefined) {
			if (!recoveryId) throw new Error("重新执行工具必须指定待恢复的失败回合；未执行任何操作。");
			if (!replayCallIds.length) throw new Error("重放确认没有指定工具调用；未执行任何操作。");
			const plan = this.#host.session.retryPlan({ skipCustomTypes: ["file-undo"] });
			if (!plan.retryable) throw new Error("没有可重试的失败或中断回答。");
			if (plan.mode !== "replay")
				throw new Error(
					"底层恢复计划已变化：这一批工具不再满足整批重放条件，未重新执行；请改用继续回答。",
				);
			const planned = plan.calls.map(call => call.callId);
			const approved = [...replayCallIds];
			if (planned.length !== approved.length || planned.some(id => !approved.includes(id)))
				throw new Error("待重放的工具操作已变化，请重新核对后再确认。");
			const receipt = await this.#host.session.retryDetailed({
				skipCustomTypes: ["file-undo"],
				toolReplay: true,
				replayCallIds: approved,
			});
			if (!receipt.started) throw new Error("重放没有被接纳；未执行工具，请重新核对恢复列表。");
			this.#clearStopUnconfirmed();
			this.#changed();
			return { started: true, mode: receipt.mode, calls: receipt.calls };
		}
		const receipt = await this.#host.session.retryDetailed({ skipCustomTypes: ["file-undo"] });
		if (!receipt.started) throw new Error("没有可重试的失败或中断回答。");
		this.#clearStopUnconfirmed();
		this.#changed();
		return { started: true, mode: receipt.mode, calls: receipt.calls };
	}

	/** Manually compact the session; a second request while running is refused. */
	async compact(): Promise<{ started: true }> {
		if (this.#manualCompaction || this.#host.session.isCompacting)
			throw new Error("正在整理上下文；完成前不会重复执行。");
		if (this.status() !== "idle") throw new Error("回答仍在运行；先停止或等待完成再整理上下文。");
		if (
			this.#host.session.hasAdmittedSubmission ||
			this.#host.session.hasPostPromptWork ||
			this.#host.session.queuedMessageCount
		)
			throw new Error("还有排队或未完成的消息；先处理后再整理上下文。");
		const since = Date.now();
		const generation = this.scope().generation;
		this.#manualCompaction = { since };
		this.#activity.markManualCompactionStart(since, generation);
		this.#changed();
		void this.#host.session
			.compact()
			.then(
				() => {
					this.#activity.markManualCompactionEnd({ ok: true }, Date.now(), generation);
					this.#notify("info", "上下文已整理。");
				},
				(error: unknown) => {
					const outcome = classifyCompactionFailure(error);
					const message = String(redact(outcome.message)).slice(0, 500);
					this.#activity.markManualCompactionEnd({ ...outcome, message }, Date.now(), generation);
					if (outcome.aborted) this.#notify("info", "整理上下文已中止。");
					else if (outcome.skipped) this.#notify("info", "没有需要整理的上下文。");
					else this.#notify("error", `整理上下文失败：${message}`);
				},
			)
			.finally(() => {
				if (this.#manualCompaction?.since === since) this.#manualCompaction = undefined;
				this.#changed();
			});
		return { started: true };
	}

	async submitTask(intent: TaskStartWire, text: string, images?: ImageAttachmentWire[]): Promise<TaskAdmission> {
		const origin=this.scope();
		const state=this.#host.state;
		if (!(await isProjectTasksEnabled(state.home)) || !sameRuntimeScope(origin,this.scope()) || this.#host.session.isStreaming)
			return {admitted:false,error:"请保持原会话空闲，并开启任务集成。"};
		const selected=await (await ProjectStore.open(state.home,state.cwd)).readBoard();
		if(selected.schemaVersion===2 && selected.runs.some(run=>run.requestId===intent.requestId))
			return {admitted:false,error:"该请求已登记，请核对原会话。"};
		if(selected.schemaVersion===2) {
		const view=await prepareProjectBrief(state,intent.projectId,intent.taskId,{presetId:origin.presetId,sessionId:origin.sessionId});
		if(!intent.briefStamp) return {admitted:false,error:"尚未预览，先核对交接说明与目标会话。"};
		if(intent.briefStamp!==view.stamp || !sameRuntimeScope(origin,this.scope()))return {admitted:false,error:"条件、片段、会话或目标已变化，请重新预览。"};
		}
		return dispatchTask({
			home:state.home,workspace:state.cwd,intent,text,modelId:this.model()?.key??(state.models?.mode==="demo"?"demo":undefined),readOnly:isReviewSession(this.#host.session),session:{presetId:origin.presetId,sessionId:origin.sessionId},
		},async () => {
			if (!sameRuntimeScope(origin,this.scope()) || this.#host.session.isStreaming)
				return {admitted:false,error:"会话已切换或正在工作，已保留草稿。"};
			return observeTaskTurn(this.#host.session,()=>this.submit(text,undefined,images));
		});
	}

	async submit(
		text: string,
		steeringRunId?: string,
		images?: ImageAttachmentWire[],
	): Promise<{ admitted: boolean; error?: string }> {
		let imageContents: ImageContent[] = [];
		if (images?.length) {
			if (!this.supportsImages())
				return { admitted: false, error: "当前模型不支持图片输入；图片未发送，仍保留在输入框。" };
			try {
				imageContents = await imageContentsFromWire(images);
			} catch (error) {
				return { admitted: false, error: error instanceof Error ? error.message : String(error) };
			}
		}
		return this.#submitContent(text, imageContents, steeringRunId);
	}

	/** The SDK cannot cancel a retry that has not reached its submission guard yet. */
	async #restoreMainPrompt(): Promise<void> {
		if (this.#chatWorkRunning || this.#inputPreparation || this.#stopTask)
			throw new Error("正在处理其他任务，消息未发送。");
		const origin = this.scope();
		const preparation = new AbortController();
		this.#inputPreparation = preparation;
		try {
			await this.#host.setAnswerUiSuppressed(false);
			preparation.signal.throwIfAborted();
			if (!sameRuntimeScope(origin, this.scope())) throw new Error("会话已切换，消息未发送。");
		} finally {
			this.#inputPreparation = undefined;
		}
	}

	/** A resumed message already has validated image blocks from the agent queue. */
	async #submitContent(
		text: string,
		imageContents: ImageContent[],
		steeringRunId?: string,
	): Promise<{ admitted: boolean; error?: string }> {
		const promptText = text.trim() ? text : imageContents.length ? "[图片]" : text;
		const isSteerTargetCurrent =
			steeringRunId === undefined ? undefined : () => steeringRunId === this.steeringRunId();
		if (isSteerTargetCurrent && !isSteerTargetCurrent())
			return { admitted: false, error: "这一轮任务已结束或停止，草稿已保留。" };
		const teamCommand = /^\/team(?:\s+([\s\S]*))?$/u.exec(text.trim());
		if (teamCommand && imageContents.length)
			return {
				admitted: false,
				error: "协作命令不能附加图片；图片未发送，草稿已保留。请移除图片后重试。",
			};
		if (teamCommand && !isSteerTargetCurrent) {
			try {
				this.#host.state.sessions?.assertSubmissionAllowed();
				const message = runTeamHumanCommand(this.#host.state, teamCommand[1] ?? "");
				this.#host.state.ui?.notify({ level: "info", message: String(redact(message)) });
				return { admitted: true };
			} catch (error) {
				return { admitted: false, error: String(redact(error instanceof Error ? error.message : error)) };
			}
		}
		if (this.#chatWorkRunning) return { admitted: false, error: "正在处理聊天窗派来的任务；这个输入已保留。" };
		if (this.#inputPreparation) return { admitted: false, error: "正在准备输入，请等本次操作完成。" };
		if (this.#host.state.answerUiRestorePending) {
			try {
				await this.#restoreMainPrompt();
			} catch (error) {
				return { admitted: false, error: String(redact(error instanceof Error ? error.message : error)) };
			}
		}
		const decision = classifyProductInput(
			{ text: promptText, source: "interactive" },
			{
				commands: new Set<string>(),
				selectedSkills: this.#host.state.resources.skills.map(item => item.name),
				availableSkills: (this.#host.state.skillAccess?.list() ?? [])
					.filter(item => !item.error)
					.map(item => item.name),
			},
		);
		if (isSteerTargetCurrent && decision.kind !== "prompt")
			return { admitted: false, error: "引导仅接收普通文字。命令和技能请从原入口执行。" };
		// The skill and command branches never forward attachments. Reject before
		// admission instead of dispatching a request without the image the user saw.
		if (imageContents.length && decision.kind === "skill")
			return {
				admitted: false,
				error: "技能消息不能附加图片；图片未发送，草稿已保留。请移除图片或改为普通文字后重试。",
			};
		if (imageContents.length && decision.kind !== "prompt")
			return {
				admitted: false,
				error: "命令或菜单消息不能附加图片；图片未发送，草稿已保留。",
			};
		switch (decision.kind) {
			case "handled":
				return { admitted: false, error: decision.notice?.message ?? "该命令只在终端可用；输入已保留" };
			case "menu":
				return { admitted: false, error: "终端菜单只能在终端界面打开；输入已保留" };
			case "command":
				return {
					admitted: false,
					error: `命令 /${decision.command.name} 只在终端可用；输入已保留，未发送模型请求。`,
				};
			case "skill": {
				const state = this.#host.state;
				const origin = this.scope();
				const preparation = new AbortController();
				this.#inputPreparation = preparation;
				let prepared: PreparedSkill | undefined;
				let accepted = false;
				try {
					assertSurfaceAccepting(state);
					state.sessions?.assertIdle();
					const access = state.skillAccess;
					const { name, args } = decision.skill;
					const selected = state.resources.skills.find(item => item.name === name);
					if (!selected)
						prepared = await access?.prepareInvocation(name, args, "用户手动调用已登记技能", preparation.signal);
					const skill = selected ?? prepared?.skill;
					if (!skill) throw new Error("技能未启用");
					const built = await buildSkillPromptMessage(skill, { args, prompt: decision.text }, "user");
					preparation.signal.throwIfAborted();
					if (this.scope().generation !== origin.generation) throw new Error("会话已切换，请重新调用技能");
					assertSurfaceAccepting(state);
					state.sessions?.assertIdle();
					if (!selected && !access?.effectiveSkills().some(item => item.filePath === skill.filePath))
						throw new Error("技能授权已失效，请重新调用");
					const receipt = await this.#actions.submitPrompt(decision.text, onPromptDispatched =>
						this.#host.session.promptCustomMessage(
							{
								customType: SKILL_PROMPT_MESSAGE_TYPE,
								content: built.message,
								display: true,
								details: built.details,
								attribution: "user",
							},
							{ queueChipText: decision.text, onPromptDispatched },
						),
					);
					accepted = receipt.admitted;
					// Only an admitted skill switches the task later approvals are judged
					// against; a refused submission keeps the previous review basis.
					if (accepted && decision.userTask) state.policy.setUserTask(decision.userTask);
					if (accepted) this.#clearStopUnconfirmed();
					return receipt;
				} catch (error) {
					return { admitted: false, error: error instanceof Error ? error.message : String(error) };
				} finally {
					if (!accepted) prepared?.releaseOnce?.();
					if (this.#inputPreparation === preparation) this.#inputPreparation = undefined;
				}
			}
			case "prompt": {
				const receipt = await this.#actions.submit({
					text: decision.text,
					source: "gui",
					...(imageContents.length ? { images: imageContents } : {}),
					isSteerTargetCurrent,
					onQueued: messages => {
						const user = messages.findLast(message => message.role === "user");
						if (user)
							this.#queued.set(user, {
								view: {
									id: crypto.randomUUID(),
									text: String(redact(decision.text)).slice(0, 1_000),
									...(isSteerTargetCurrent ? { delivery: "steer" as const } : {}),
								},
								messages,
							});
					},
				});
				// A deliberate new run resets the last stop's unconfirmed banner.
				if (receipt.admitted) this.#clearStopUnconfirmed();
				if (receipt.admitted && isSteerTargetCurrent)
					this.#notify("info", steeringAuthorizationNotice(authorizationSnapshot(this.#host.state, this.#host.session)));
				return receipt;
			}
		}
	}

	async runChatWork(input: ChatWorkInput): Promise<ChatWorkOutcome> {
		const { scope, mode, approvalMode } = input;
		const { state, session } = this.#host;
		const generation = this.#chatWorkGeneration;
		const current = () =>
			generation === this.#chatWorkGeneration &&
			sameChatScope(scope, this.scope()) &&
			!state.sessions?.closed &&
			!state.sessions?.busy &&
			!state.handoff?.busy;
		const busy = () =>
			this.#stopTask !== undefined ||
			this.#inputPreparation !== undefined ||
			session.isStreaming ||
			session.isRetrying ||
			session.isCompacting ||
			session.isSessionTransitioning ||
			session.hasPendingAsyncWork() ||
			session.hasAdmittedSubmission ||
			session.hasPostPromptWork ||
			session.queuedMessageCount > 0;
		while (current() && (this.#chatWorkRunning || busy())) await Bun.sleep(150);
		if (!current()) return { status: "interrupted" };
		// A queued proposal was reviewed under a specific policy. Never start it under a new one.
		const allowed = () =>
			state.policy.mode === mode &&
			state.policy.approvalMode === approvalMode &&
			!state.light &&
			!session.getGoalModeState()?.enabled;
		if (!allowed()) return { status: "failed" };
		assertSurfaceAccepting(state);
		state.sessions?.assertSubmissionAllowed();
		this.#chatWorkRunning = true;
		try {
			this.#changed();
			// The session cannot abort a submission it has not received yet.
			await this.#host.setAnswerUiSuppressed(true);
			let result: ChatWorkOutcome;
			try {
				if (!current() || busy()) return { status: "interrupted" };
				result = allowed() ? await this.#dispatchChatWork(input) : { status: "failed" };
			} finally {
				// The host blocks main requests until recovery. Cleanup must not
				// replace the dispatch outcome or hide its original error.
				await this.#host.setAnswerUiSuppressed(false).catch(() => {
					this.#notify("error", "未能恢复主会话的回答展示策略，下次发送前会重新尝试。");
				});
			}
			return current() ? result : { status: "interrupted" };
		} catch (error) {
			if (!current()) return { status: "interrupted" };
			throw error;
		} finally {
			this.#chatWorkRunning = false;
			this.#changed();
		}
	}

	async #dispatchChatWork({ id, channelId, task, onStarted }: ChatWorkInput): Promise<ChatWorkOutcome> {
		const { state, session } = this.#host;
		let started = false;
		let answer: AssistantMessage | undefined;
		const unsubscribe = session.subscribe(event => {
			if (started && event.type === "agent_end" && event.isTerminal !== false)
				answer = event.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
		});
		try {
			const accepted = await chatWorkOrigin.run(channelId, () =>
				session.promptCustomMessage(
					{
						customType: CHAT_WORK_MESSAGE_TYPE,
						content: prompt.render(chatWorkRequest, { task }),
						display: true,
						attribution: "user",
						// The dispatch id gives the transcript a stable execution boundary;
						// without it the browser can only merge every dispatch into "本轮".
						details: { chatWork: { id, channelId } },
					},
					{
						onPromptDispatched: () => {
							started = true;
							state.policy.setUserTask(task);
							onStarted();
						},
					},
				),
			);
			await session.waitForIdle();
			if (!accepted || !started || answer?.stopReason === "aborted") return { status: "interrupted" };
			if (answer?.stopReason !== "stop") return { status: "failed" };
			const text = answer.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			return { status: "completed", receipt: chatReceipt(text) };
		} finally {
			unsubscribe();
		}
	}

	queuedMessages(): QueuedMessage[] {
		const agent = this.#host.session.agent;
		return [...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()].flatMap(message => {
			const queued = this.#queued.get(message);
			return queued ? [queued.view] : [];
		});
	}

	async projectDiff({ base, excludedPaths }: ReviewScopeOptions) {
		return collectProductDiff(this.#host.state, base, undefined, { excludedPaths });
	}

	async reviewHistory() {
		return reviewHistory(this.#host.state.stateDir);
	}

	reviewRunning(): boolean {
		return this.#host.state.review?.busy ?? false;
	}

	async reviewProject(
		snapshotId: string,
		{ base, excludedPaths, comment }: ReviewScopeOptions & { comment?: string },
	) {
		const review = this.#host.state.review;
		if (!review) throw new Error("代码审查尚未初始化。");
		const operation = review.run(base, AbortSignal.timeout(105_000), snapshotId, { excludedPaths, comment });
		this.#changed();
		try {
			return reviewRecord(await operation);
		} finally {
			this.#changed();
		}
	}

	cancelReview(): void {
		this.#host.state.review?.cancel();
	}

	async pauseQueuedMessage(id: string): Promise<boolean> {
		const scope = this.scope();
		const session = this.#host.session;
		for (const message of [...session.agent.peekSteeringQueue(), ...session.agent.peekFollowUpQueue()]) {
			const queued = this.#queued.get(message);
			if (queued?.view.id !== id) continue;
			const queue = queued.view.delivery === "steer" ? "steer" : "followUp";
			const entry = session.takeQueuedMessage(message, queue === "steer" ? "steering" : "followUp");
			if (!entry) return false;
			this.#paused.push({
				id: crypto.randomUUID(),
				text: entry.text,
				images: entry.images,
				queue,
				pausedAt: Date.now(),
				sessionKey: pauseScopeKey(scope),
			});
			this.#changed();
			try {
				await this.#persistPausedScopeWithRetry(scope);
			} catch {
				this.#notify("warning", "暂停消息仅保留在本次运行中，未能写入本地存储。");
			}
			return true;
		}
		return false;
	}

	removeQueuedMessage(id: string): boolean {
		const agent = this.#host.session.agent;
		for (const message of [...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]) {
			const queued = this.#queued.get(message);
			if (queued?.view.id !== id) continue;
			if (queued.view.delivery === "steer") agent.removeQueuedSteering(queued.messages);
			else agent.removeQueuedFollowUp(queued.messages);
			return true;
		}
		return false;
	}

	pausedMessages(): PausedMessage[] {
		const scopeKey = pauseScopeKey(this.scope());
		return this.#paused
			.filter(item => item.sessionKey === scopeKey)
			.map(item => ({
				id: item.id,
				text: item.text,
				queue: item.queue,
				pausedAt: item.pausedAt,
				...(!this.#durablePaused.has(item) ? { memoryOnly: true } : {}),
				...(item.images?.length ? { imageCount: item.images.length } : {}),
			}));
	}

	/**
	 * Stop takes every still-undelivered steer/follow-up out of the agent queue
	 * before aborting. `clearQueue({ forInterrupt: true })` also withdraws input
	 * the run dequeued but never recorded, so a stopped steer cannot later surface
	 * as a delivered user/assistant turn or context for the next prompt.
	 *
	 * Capture happens twice: once immediately (the old queue is saved even if a
	 * session switch races the goal pause), and again synchronously before the
	 * abort (input queued during the pause is withdrawn atomically with it). Both
	 * captures are keyed to the scope this stop command was validated for, so a
	 * switch that lands mid-stop can never make them resumable in the new session.
	 */
	async stop(expected?: RuntimeScope): Promise<void> {
		const target = expected ?? this.scope();
		// Validate before deduplicating: a stop for a new scope must not reuse an
		// older stop's teardown and report success without aborting the new turn.
		const assertCurrent = () => {
			if (!sameRuntimeScope(target, this.scope()))
				throw Object.assign(new Error("运行会话已变化；停止未执行。"), { code: "stale_scope" });
		};
		assertCurrent();
		while (this.#stopTask) {
			if (this.#stopTaskScope && sameRuntimeScope(target, this.#stopTaskScope)) return this.#stopTask;
			// A stop for another scope is still tearing down; let it finish, then
			// stop the turn this command was validated for (if it is still current).
			await this.#stopTask.catch(() => {});
			assertCurrent();
		}
		const task = (async () => {
			this.#chatWorkGeneration++;
			this.#inputPreparation?.abort(new Error("输入已取消"));
			this.#capturePausedMessages(target);
			let overtaken = false;
			const result = await this.#actions.stop(() => {
				if (!sameRuntimeScope(target, this.scope())) {
					overtaken = true;
					return false;
				}
				this.#capturePausedMessages(target);
				return true;
			});
			try {
				await this.#persistPausedScopeWithRetry(target);
			} catch (error) {
				this.#notify(
					"warning",
					`暂停消息未能写入本地存储：${error instanceof Error ? error.message : String(error)}；本次运行内仍可继续或丢弃。`,
				);
			}
			if (overtaken) {
				this.#stopUnconfirmed = false;
				this.#notify("warning", "会话已切换，停止未执行；原会话排队消息已暂停，不会在新会话执行。");
			} else {
				this.#stopUnconfirmed = !result.mainStopped;
				if (!result.mainStopped) {
					const reason = result.error ? `（${String(redact(result.error)).slice(0, 300)}）` : "";
					this.#notify("error", `停止未确认：回答可能仍在运行${reason}；排队消息已暂停，不会自动执行。`);
				}
			}
			this.#changed();
		})();
		this.#stopTask = task;
		this.#stopTaskScope = target;
		try {
			await task;
		} finally {
			if (this.#stopTask === task) {
				this.#stopTask = undefined;
				this.#stopTaskScope = undefined;
			}
		}
	}

	stopUnconfirmed(): boolean {
		return this.#stopUnconfirmed;
	}

	#clearStopUnconfirmed(): void {
		if (!this.#stopUnconfirmed) return;
		this.#stopUnconfirmed = false;
		this.#changed();
	}

	#capturePausedMessages(target: RuntimeScope): void {
		const scopeKey = pauseScopeKey(target);
		const captured = this.#host.session.clearQueue({ forInterrupt: true });
		const pausedAt = Date.now();
		const add = ({ text, images }: RestoredQueuedMessage, queue: PausedMessage["queue"]): void => {
			if (!text.trim() && !images?.length) return;
			this.#paused.push({ id: crypto.randomUUID(), text, images, queue, pausedAt, sessionKey: scopeKey });
		};
		for (const message of captured.steering) add(message, "steer");
		for (const message of captured.followUp) add(message, "followUp");
	}

	readPausedImages(id: string): ImageAttachmentWire[] | undefined {
		const key = pauseScopeKey(this.scope());
		const item = this.#paused.find(entry => entry.id === id && entry.sessionKey === key);
		if (!item) return;
		return (item.images ?? []).map(({ data, mimeType }) => ({ data, mimeType }));
	}

	async editPausedMessage(id: string, text: string, images?: ImageAttachmentWire[]): Promise<void> {
		const scope = this.scope();
		const key = pauseScopeKey(scope);
		const original = this.#paused.find(item => item.id === id && item.sessionKey === key);
		if (!original || this.#pausedResuming.has(id)) throw new Error("暂停消息已变化，请刷新后核对。");
		const contents = await imageContentsFromWire(images);
		if (!text.trim() && !contents.length) throw new Error("请输入消息或选择图片。");
		const replacement: PausedEntry = {
			...original,
			// A delayed resume/discard targeting the old version must not touch the edit.
			id: crypto.randomUUID(),
			text: text.trim() ? text : "[图片]",
			images: contents.length ? contents : undefined,
		};
		await this.#persistPausedScope(scope, { original, replacement });
	}

	#persistPausedScope(scope: RuntimeScope, edit?: { original: PausedEntry; replacement: PausedEntry }): Promise<void> {
		const scopeKey = pauseScopeKey(scope);
		const task = this.#pausedPersistTail
			.catch(() => {})
			.then(async () => {
				if (this.#unreadablePaused.has(scopeKey))
					throw new Error("原有暂停记录无法读取，未覆盖原文件。请检查文件和权限，修复后重新打开会话。");
				const entries = this.#paused.filter(entry => entry.sessionKey === scopeKey);
				if (edit) {
					const index = entries.indexOf(edit.original);
					if (index < 0 || !sameRuntimeScope(scope, this.scope()) || this.#pausedResuming.has(edit.original.id))
						throw new Error("暂停消息已变化，请刷新后核对。");
					entries[index] = edit.replacement;
				}
				const unsaved = await savePausedEntries(this.#host.state.home, scope, entries, !!edit);
				if (edit) {
					const index = this.#paused.indexOf(edit.original);
					if (index >= 0) this.#paused[index] = edit.replacement;
				}
				for (const [index, entry] of entries.entries()) {
					if (unsaved.includes(index + 1)) this.#durablePaused.delete(entry);
					else this.#durablePaused.add(entry);
				}
				const cleaned = this.#pendingPausedCleanup.delete(scopeKey);
				if (cleaned || entries.length) this.#changed();
				if (unsaved.length) {
					this.#notify(
						"warning",
						`暂停列表第 ${unsaved.join("、")} 条因超出存储上限或内容无效仅保留在内存中，重启后会丢失。请在退出前处理。`,
					);
				}
			});
		this.#pausedPersistTail = task.catch(() => {});
		return task;
	}

	async #persistPausedScopeWithRetry(scope: RuntimeScope): Promise<void> {
		let lastError: unknown;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				await this.#persistPausedScope(scope);
				return;
			} catch (error) {
				lastError = error;
				if (attempt === 0) await Bun.sleep(50);
			}
		}
		throw lastError instanceof Error ? lastError : new Error(String(lastError));
	}

	/**
	 * Loads paused entries for the active project/preset/session from its state
	 * directory. They stay paused and never run until an explicit resume.
	 * A switch while the file read is in flight discards the stale result.
	 */
	async restorePausedMessages(): Promise<number> {
		const scope = this.scope();
		const scopeKey = pauseScopeKey(scope);
		// An admitted message may still be on disk. The in-memory queue is
		// authoritative until its cleanup succeeds.
		if (this.#pendingPausedCleanup.has(scopeKey)) return 0;
		let loaded: PausedEntry[];
		try {
			loaded = await loadPausedEntries(this.#host.state.home, scope);
		} catch {
			if (sameRuntimeScope(scope, this.scope())) {
				this.#unreadablePaused.add(scopeKey);
				this.#notify("warning", "无法读取本地暂停记录，已保护原文件。请检查文件和权限，修复后重新打开会话。");
			}
			return 0;
		}
		if (!sameRuntimeScope(scope, this.scope()) || pauseScopeKey(this.scope()) !== scopeKey) return 0;
		this.#unreadablePaused.delete(scopeKey);
		if (!loaded.length) return 0;
		const ids = new Set(this.#paused.map(entry => entry.id));
		let restored = 0;
		for (const entry of loaded) {
			if (entry.sessionKey !== scopeKey || ids.has(entry.id)) continue;
			this.#paused.push(entry);
			this.#durablePaused.add(entry);
			ids.add(entry.id);
			restored++;
		}
		if (restored > 0) this.#changed();
		return restored;
	}

	#notify(level: "info" | "warning" | "error", message: string): void {
		this.#host.state.ui?.notify({ level, message });
	}

	/**
	 * Resume sends the paused message as a normal new submission (never a mid-turn
	 * steer). The entry is removed before the first await so a repeated or
	 * retried command cannot send the same text twice; a refused submission puts
	 * the entry back unchanged. Only messages paused in the current session are
	 * addressable.
	 */
	async resumePausedMessage(id: string): Promise<{ status: "resumed" | "missing" | "refused"; error?: string }> {
		// A stop may still be aborting the old turn; resuming into that teardown
		// could strand the message again.
		await this.#stopTask;
		const scope = this.scope();
		const scopeKey = pauseScopeKey(scope);
		const index = this.#paused.findIndex(item => item.id === id && item.sessionKey === scopeKey);
		if (index < 0) return { status: "missing" };
		if (this.#pausedResuming.has(id))
			return { status: "refused", error: "这条暂停消息正在继续；请稍候核对，不会重复发送。" };
		const entry = this.#paused[index]!;
		if (entry.images?.length && !this.supportsImages())
			return { status: "refused", error: "当前模型不支持图片输入，消息和图片仍保持暂停。请先切换支持图片的模型。" };
		this.#pausedResuming.add(id);
		try {
			// Keep the entry and its durable copy until the submission is
			// admitted; a refusal/crash therefore leaves it paused, not lost.
			let receipt: { admitted: boolean; error?: string };
			try {
				receipt = await this.#submitContent(entry.text, entry.images ?? []);
			} catch (error) {
				return { status: "refused", error: error instanceof Error ? error.message : String(error) };
			}
			if (!receipt.admitted)
				return { status: "refused", error: receipt.error ?? "消息未被接纳；仍保持暂停。" };
			const currentIndex = this.#paused.findIndex(item => item.id === id && item.sessionKey === scopeKey);
			if (currentIndex >= 0) this.#paused.splice(currentIndex, 1);
			this.#changed();
			if (this.#unreadablePaused.has(scopeKey) && !this.#durablePaused.has(entry)) return { status: "resumed" };
			try {
				await this.#persistPausedScopeWithRetry(scope);
			} catch (error) {
				// Admission cannot be undone. Keep this worker alive and retry the
				// queue write without ever replaying the submitted message.
				if (!this.#pendingPausedCleanup.has(scopeKey)) {
					this.#pendingPausedCleanup.add(scopeKey);
					this.#retryPausedCleanup(scope);
					this.#changed();
				}
				this.#notify(
					"warning",
					`消息已发送，但本地暂停记录未能删除（${error instanceof Error ? error.message : String(error)}）。正在重试，清理完成前暂不能切换。若此时退出，重启后请核对并丢弃重复消息。`,
				);
			}
			return { status: "resumed" };
		} finally {
			this.#pausedResuming.delete(id);
		}
	}

	/** Drop a paused message without sending anything; repeated calls are no-ops. */
	async discardPausedMessage(id: string): Promise<{ status: "discarded" | "missing" }> {
		if (this.#pausedResuming.has(id))
			throw new Error("这条暂停消息正在继续；请稍候核对后再决定。");
		const scope = this.scope();
		const scopeKey = pauseScopeKey(scope);
		const index = this.#paused.findIndex(item => item.id === id && item.sessionKey === scopeKey);
		if (index < 0) return { status: "missing" };
		const entry = this.#paused[index]!;
		this.#paused.splice(index, 1);
		this.#changed();
		if (this.#unreadablePaused.has(scopeKey) && !this.#durablePaused.has(entry)) return { status: "discarded" };
		try {
			await this.#persistPausedScopeWithRetry(scope);
		} catch (error) {
			this.#paused.splice(index, 0, entry);
			this.#changed();
			throw new Error(
				`丢弃未完成：无法更新本地暂停记录（${error instanceof Error ? error.message : String(error)}）；消息仍保持暂停。`,
			);
		}
		return { status: "discarded" };
	}

	pausedCleanupPending(): boolean {
		return this.#pendingPausedCleanup.has(pauseScopeKey(this.scope()));
	}

	#retryPausedCleanup(scope: RuntimeScope, delay = 1_000): void {
		setTimeout(() => {
			if (!this.pausedCleanupPending() || !sameRuntimeScope(scope, this.scope())) return;
			void this.#persistPausedScope(scope).catch(() => this.#retryPausedCleanup(scope, Math.min(delay * 2, 30_000)));
		}, delay).unref();
	}

	/** Switching requires a fully saved queue; deletion protects all pauses. */
	pausedMessagesPending(key?: SessionKey): number {
		const scope = this.scope();
		const scopeKey = key
			? `${scope.projectId}\u0000${key.presetId}\u0000${key.sessionId}`
			: pauseScopeKey(scope);
		if (this.#pendingPausedCleanup.has(scopeKey)) return 1;
		return this.#paused.filter(item => item.sessionKey === scopeKey && (key || !this.#durablePaused.has(item)))
			.length;
	}

	/** Release inactive image bytes. A different worker may edit that session before we return. */
	async sessionActivated(): Promise<void> {
		const scopeKey = pauseScopeKey(this.scope());
		for (let i = this.#paused.length - 1; i >= 0; i--) {
			const item = this.#paused[i]!;
			if (item.sessionKey !== scopeKey && this.#durablePaused.has(item)) this.#paused.splice(i, 1);
		}
		const restored = await this.restorePausedMessages();
		if (scopeKey !== pauseScopeKey(this.scope())) return;
		const stale = this.#paused.filter(item => item.sessionKey !== scopeKey).length;
		if (restored > 0)
			this.#notify("info", `已恢复 ${restored} 条暂停消息；不会自动发送，请继续或丢弃。`);
		if (stale > 0)
			this.#notify(
				"warning",
				`切换会话期间收到停止：原会话还有 ${stale} 条已暂停消息，不能在新会话继续；切回原会话可继续或丢弃。`,
			);
	}

	async pauseGoal(): Promise<void> {
		await this.#host.session.goalRuntime.pauseGoal();
		this.#changed();
	}

	async resumeGoal(): Promise<void> {
		if (this.#host.state.answerUiRestorePending) await this.#restoreMainPrompt();
		if (this.#goalResumePending) throw new Error("目标正在继续处理中；请勿重复点击。");
		const session = this.#host.session;
		const current = session.getGoalModeState();
		if (current?.enabled && current.goal?.status === "active")
			throw new Error("目标已在运行，无需重复继续。");
		if (this.status() !== "idle")
			throw new Error("回答仍在运行或正在整理上下文；先停止或等待完成后再继续目标。");
		if (
			this.#inputPreparation ||
			session.queuedMessageCount > 0 ||
			session.hasAdmittedSubmission ||
			session.hasPostPromptWork ||
			session.hasPendingAsyncWork() ||
			session.hasActiveEphemeralTurns ||
			session.isSessionTransitioning ||
			this.#host.state.sessions?.busy === true ||
			this.#host.state.models?.busy === true
		)
			throw new Error("当前会话仍在准备、排队或等待后台工作完成；请先处理后再继续目标。");
		if (this.plan() || session.getPlanModeState()?.enabled)
			throw new Error("计划模式不能恢复持续目标；请先切回执行模式（不会自动切换模式）。");
		if (!current?.goal) throw new Error("没有可继续的暂停目标。");
		if (
			current.goal.status === "budget-limited" ||
			(current.goal.tokenBudget !== undefined && current.goal.tokensUsed >= current.goal.tokenBudget)
		)
			throw new Error("目标预算已耗尽；请先增加预算或放弃目标后再继续。");
		if (current.goal.status !== "paused")
			throw new Error(`目标当前状态为 ${String(current.goal.status)}，不能继续。`);
		this.#goalResumePending = true;
		try {
			await session.goalRuntime.resumeGoal();
			const rollbackPaused = async (reason: string): Promise<never> => {
				try {
					await session.goalRuntime.pauseGoal();
				} catch (rollbackError) {
					throw new Error(
						`${reason}；回滚目标为暂停状态失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
					);
				}
				throw new Error(`${reason}；目标已恢复为暂停状态。`);
			};
			const prompt = session.goalRuntime.buildContinuationPrompt();
			if (!prompt) return await rollbackPaused("目标没有生成可继续的内容");
			const started = Promise.withResolvers<{ ok: true } | { ok: false; error: string }>();
			let dispatched = false;
			const submission = session.promptCustomMessage(
				{ customType: "goal-continuation", content: prompt, display: false },
				{
					onPromptDispatched: () => {
						dispatched = true;
						started.resolve({ ok: true });
					},
				},
			);
			void submission.then(
				ok => {
					if (!ok) started.resolve({ ok: false, error: "目标续跑请求未被接纳。" });
					else started.resolve({ ok: true });
				},
				(error: unknown) => {
					const message = error instanceof Error ? error.message : String(error);
					if (dispatched) this.#notify("error", `目标续跑失败：${message}`);
					started.resolve({ ok: false, error: message });
				},
			);
			const outcome = await started.promise;
			if (!outcome.ok) return await rollbackPaused(`目标续跑请求未被接纳：${outcome.error}`);
			this.#changed();
		} finally {
			this.#goalResumePending = false;
		}
	}

	async dropGoal(): Promise<void> {
		await this.#host.session.goalRuntime.dropGoal();
		this.#changed();
	}

	setPlan(plan: boolean): void {
		if (plan === this.plan()) return;
		if (this.#chatWorkRunning) throw new Error("派单正在执行，请先停止或等待完成再切换计划模式。");
		// A goal owns the objective across turns; switching the plan boundary
		// mid-goal would let it silently bypass the read-only contract.
		const goal = this.#host.session.getGoalModeState();
		if (goal?.enabled) throw new Error("目标仍启用；先暂停或完成目标再切换计划模式");
		this.#host.state.policy.mode = plan ? "plan" : "execute";
		this.#changed();
	}

	setCodeMode(mode: CodeMode): void {
		setCodeMode(this.#host.state, mode);
		this.#changed();
	}

	async setPermissions(
		mode: "manual" | "auto" | "full",
		options: { confirmed?: boolean } = {},
	): Promise<string | undefined> {
		const changed = await applyApprovalMode(this.#host.state, mode, {
			ensureIdle: () => {
				if (this.status() !== "idle") throw new Error("回答仍在运行；先停止或等待完成再切换授权方式");
			},
			// The browser shows the effects before sending; a programmatic caller
			// that skipped that step is refused here.
			fullAccessConfirmed: options.confirmed === true,
		});
		this.#changed();
		return changed ? approvalModeNotice(mode) : undefined;
	}

	async selectModel(model: ModelSelection): Promise<void> {
		const models = this.#host.state.models;
		if (!models) throw new Error("当前运行没有模型控制器");
		const key = model.key ?? `${model.provider}/${model.id}`;
		if (model.thinkingLevel !== undefined) {
			if (key !== models.current().key) throw new Error("模型已切换，请重新选择思考强度");
			const session = this.#host.session;
			const level = session.getAvailableEffortSelectors().find(value => value === model.thinkingLevel);
			if (!level) throw new Error("当前模型不支持该思考强度");
			this.#host.state.sessions?.assertIdle();
			session.setThinkingLevel(level, false);
		} else {
			const choice = models.list().find(item => item.key === key);
			if (!choice || choice.provider !== model.provider || choice.id !== model.id)
				throw new Error("模型连接已变化，请重新选择");
			const before = authorizationSnapshot(this.#host.state, this.#host.session);
			try {
				await models.select(key, undefined, { remember: true });
			} finally {
				this.#changed();
			}
			this.#notify(
				"info",
				authorizationTransition(
					"model",
					before,
					authorizationSnapshot(this.#host.state, this.#host.session),
					`当前模型 ${models.current().key}。`,
				),
			);
			return;
		}
		this.#changed();
	}

	async setTracesEnabled(enabled: boolean): Promise<{ enabled: boolean; warning?: string }> {
		const traces = this.#host.state.traces;
		if (!traces) throw new Error("当前运行没有轨迹记录器，开关未改变。");
		traces.setEnabled(enabled);
		// Report the state the recorder actually committed. The live resources
		// event publishes the same value to every open window.
		if (traces.enabled !== enabled) throw new Error("轨迹记录状态未能切换；开关保持原值。");
		this.#changed();
		const warning = traces.consumeWarning();
		return { enabled: traces.enabled, ...(warning ? { warning } : {}) };
	}

	sidechatSubmit(channelId: string, prompt: string, allowDispatch: boolean): Promise<SideChatReplyWire> {
		return this.#sidechat.submit(this.#scope(), channelId, prompt, AbortSignal.timeout(115_000), allowDispatch);
	}

	sidechatWork(channelId: string) {
		return this.#sidechat.work(this.#scope(), channelId);
	}

	sidechatHistory(channelId: string) {
		return this.#sidechat.history(this.#scope(), channelId);
	}

	sidechatSetContext(channelId: string, includeHistory: boolean) {
		return this.#sidechat.setContext(this.#scope(), channelId, includeHistory);
	}

	sidechatSoul(channelId: string) {
		return this.#sidechat.soul(this.#scope(), channelId);
	}

	setSidechatSoul(channelId: string, soul: ChatSoul) {
		return this.#sidechat.setSoul(this.#scope(), channelId, soul);
	}

	sidechatStop(channelId: string): Promise<void> {
		return this.#sidechat.stop(this.scope(), channelId);
	}

	personalMemory() {
		const { home, models } = this.#host.state;
		return personalMemoryView(home, this.scope().presetId, models?.rootBinding());
	}

	async savePersonalMemory(document: PersonalMemoryKind, text: string, revision: string) {
		await savePersonalMemory(this.#host.state.home, this.scope().presetId, document, text, revision);
		return this.personalMemory();
	}

	async setPersonalMemoryAccess(destination: string, allow: boolean) {
		const { home, models } = this.#host.state;
		await setPersonalMemoryAccess(home, models?.rootBinding(), destination, allow);
		return this.personalMemory();
	}
}

class WorkerWorkspace implements WorkspacePort {
	readonly deletedSessions: SessionKey[] = [];
	readonly #host: Host;
	readonly #channel: WorkerChannel;
	readonly #projectId: string;
	readonly #presetId: () => string;
	readonly #interactions: WorkerInteractions;
	readonly #onActivated: () => void;
	readonly #traceService: TraceService;
	readonly #sidechat: () => SideChatService;
	readonly #search = new SessionSearch();
	#storesReady?: Promise<{ project: ProjectStore; ui: UiStateStore }>;
	#generation = 0;
	#changed: () => void = () => {};
	#notifyWorkspace(level: "info" | "warning" | "error", message: string): void {
		this.#channel.event(this.workspaceScope(), "notice", { message, level });
	}
	/** Installed once the runtime exists; paused messages pin their session. */
	pausedMessagesPending: (key?: SessionKey) => number = () => 0;
	/** Installed once the runtime exists; loads owned pauses and warns about stranded ones. */
	onSessionActivated: () => void | Promise<void> = () => {};

	constructor(
		host: Host,
		channel: WorkerChannel,
		projectId: string,
		presetId: () => string,
		interactions: WorkerInteractions,
		onActivated: () => void,
		traceService: TraceService,
		sidechat: () => SideChatService,
	) {
		this.#host = host;
		this.#channel = channel;
		this.#projectId = projectId;
		this.#presetId = presetId;
		this.#interactions = interactions;
		this.#onActivated = onActivated;
		this.#traceService = traceService;
		this.#sidechat = sidechat;
	}

	get generation(): number {
		return this.#generation;
	}

	set onChanged(listener: () => void) {
		this.#changed = listener;
	}

	workspaceScope(): { kind: "workspace"; projectId: string } {
		return { kind: "workspace", projectId: this.#projectId };
	}

	scope(): RuntimeScope {
		return {
			kind: "runtime",
			projectId: this.#projectId,
			presetId: this.#presetId(),
			sessionId: this.#host.state.sessionId,
			generation: this.#generation,
		};
	}

	#root(presetId = this.#presetId()): SessionRoot {
		const { home, cwd, sessionDirectory } = this.#host.state;
		return workspaceSessionRoot(home, cwd, presetId, presetId === this.#presetId() ? sessionDirectory : undefined);
	}

	async #activateGeneration(): Promise<void> {
		this.#generation++;
		this.#interactions.attach(this.scope());
		await this.onSessionActivated();
		this.#onActivated();
	}

	/** Switching must not strand unsaved entries. Deleting must not discard any entry. */
	#assertNoPausedMessages(key?: SessionKey): void {
		if (this.pausedMessagesPending(key) > 0)
			throw new Error(
				key
					? "该会话还有已暂停的消息；请先切回该会话继续或丢弃，再删除。"
					: "当前会话还有已暂停的消息未保存；请先处理，再切换会话。",
			);
	}

	cwd(): string {
		return this.#host.state.cwd;
	}

	async projectTasksEnabled(): Promise<boolean> {
		return isProjectTasksEnabled(this.#host.state.home);
	}

	async sessions(): Promise<SessionSummary[]> {
		const presetId = this.#presetId();
		const root = this.#root(presetId);
		const active = this.#host.state.sessionId;
		const projectTasks = await this.projectTasksEnabled();
		const { project, ui } = await this.#stores();
		const [projectState, uiState, sideChats] = await Promise.all([
			projectTasks ? this.#openTaskBoard(project).catch(() => undefined) : Promise.resolve(undefined),
			ui.read().catch(() => undefined),
			this.#sidechat().list(),
		]);
		const retained = new Set<string>();
		const retain = (session: SessionKey | undefined) => {
			if (session?.presetId === presetId) retained.add(session.sessionId);
		};
		for (const task of projectState?.tasks ?? []) {
			for (const session of task.sessions) retain(session);
			for (const fragment of task.fragments ?? []) retain(fragment.session);
			for (const evidence of task.evidence) retain(evidence.session);
		}
		for (const draft of uiState?.drafts ?? []) if (draft.text.trim()) retain(draft.key);
		for (const chat of sideChats) retain(chat.scope);
		return listSessions(root, presetId, active, retained);
	}

	presets(): { id: string; label: string; light: boolean }[] {
		const current = this.#presetId();
		return [{ id: current, label: current, light: this.#host.state.light }];
	}

	resources(): ResourceSummary[] {
		// Use the same live objects as the next request so "可用" cannot mean
		// merely "saved in config".
		return resourceSummaries(this.#host.state, this.#host.session.getEnabledToolNames());
	}

	tracesEnabled(): boolean {
		return this.#host.state.traces?.enabled ?? false;
	}

	demo(): boolean {
		return this.#host.state.models?.mode === "demo";
	}

	async newSession(review?: {taskId:string;runId:string;expectedRevision:number}): Promise<SessionKey> {
		if(review){
			if(!await this.projectTasksEnabled())throw new Error("项目任务已关闭");
			const state=this.#host.state;
			const result=await startIsolatedReview(state,review,async()=>{
				const key=await this.newSession();
				return {key,session:this.#host.session};
			});
			const project=await this.#projectWithSessionTitles(result.board);
			this.#channel.event(this.workspaceScope(),"project",project);
			return result.key;
		}
		this.#assertNoPausedMessages();
		const sessions = this.#host.state.sessions;
		if (!sessions) throw new Error("当前运行没有会话控制器");
		const before = authorizationSnapshot(this.#host.state, this.#host.session);
		await this.#sidechat().cancelActive();
		await sessions.startNew();
		// A new session owns no paused entries. Pauses captured while the switch
		// awaited stay keyed to the old session and are surfaced by
		// onSessionActivated instead of failing this already-committed switch.
		await this.#activateGeneration();
		this.#changed();
		this.#notifyWorkspace(
			"info",
			authorizationTransition(
				"new",
				before,
				authorizationSnapshot(this.#host.state, this.#host.session),
				"旧聊天和记录仍可通过会话列表恢复。",
			),
		);
		return { presetId: this.#presetId(), sessionId: this.#host.state.sessionId };
	}

	async forkSession(key: SessionKey, sourceId?: string): Promise<SessionKey> {
		this.#assertNoPausedMessages();
		if (key.presetId !== this.#presetId()) throw new Error("请先切换到该会话的预设。");
		const sessions = this.#host.state.sessions;
		if (!sessions) throw new Error("当前运行没有会话控制器");
		const source = await resolveSessionFile(this.#root(), key.sessionId);
		await this.#sidechat().cancelActive();
		await sessions.fork(source, key.sessionId, sourceId);
		// The fork is a new session; old-session pauses stay keyed to the source.
		await this.#activateGeneration();
		this.#changed();
		return { presetId: this.#presetId(), sessionId: this.#host.state.sessionId };
	}

	async activateSession(key: SessionKey): Promise<void> {
		this.#assertNoPausedMessages();
		if (key.presetId !== this.#presetId()) throw new Error("会话不属于当前预设；请使用终端交接切换预设");
		const states = this.#host.state.sessions;
		if (!states) throw new Error("当前运行没有会话控制器");
		const target = this.#root();
		const file = await resolveSessionFile(target, key.sessionId);
		const before = authorizationSnapshot(this.#host.state, this.#host.session);
		await this.#sidechat().cancelActive();
		await states.resume(file);
		// The target may own paused entries (the recovery path for a stop that
		// raced an earlier switch); the keyed view shows them after activation.
		// Do not re-assert here: the switch has committed and must emit its
		// generation/snapshot.
		await this.#activateGeneration();
		this.#changed();
		this.#notifyWorkspace(
			"info",
			authorizationTransition(
				"resume",
				before,
				authorizationSnapshot(this.#host.state, this.#host.session),
				"聊天、任务、来源和文件修改记录已切换。",
			),
		);
	}

	async #readableSessionRoot(presetId: string): Promise<SessionRoot> {
		if (
			presetId !== this.#presetId() &&
			!(await listPresets(this.#host.state.home)).some(
				preset => preset.id === presetId && preset.status !== "invalid",
			)
		)
			throw new Error("会话不属于有效预设");
		return this.#root(presetId);
	}

	async organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void> {
		if (
			action.kind === "rename" &&
			key.presetId === this.#presetId() &&
			key.sessionId === this.#host.state.sessionId
		) {
			if (!(await this.#host.session.setSessionName(action.title, "user"))) throw new Error("无法重命名当前会话");
			return;
		}
		const root = await this.#readableSessionRoot(key.presetId);
		const file = await resolveSessionFile(root, key.sessionId);
		const agentDir = workspaceSessionAgentDir(this.#host.state.home, key.presetId);
		switch (action.kind) {
			case "rename": {
				const storage = new FileSessionStorage(path.dirname(agentDir));
				const manager = await SessionManager.open(file, root.sessionDir, storage, {
					throwIfMissing: true,
					suppressBreadcrumb: true,
				});
				try {
					if (
						manager.getSessionId() !== key.sessionId ||
						(await realpath(manager.getCwd())) !== this.#host.state.cwd
					)
						throw new Error("会话已发生变化，请重新打开会话列表");
					manager.requireExclusiveWriter();
					if (!(await manager.setSessionName(action.title, "user"))) throw new Error("无法重命名会话");
				} finally {
					await manager.close();
				}
				break;
			}
			case "pin":
				await setSessionPinned(key.sessionId, action.pinned, agentDir);
				break;
			case "archive":
				await setSessionArchived(key.sessionId, action.archived, agentDir);
				break;
			case "delete":
				await this.#deleteSession(key, file, path.dirname(agentDir));
				break;
		}
	}

	async #deleteSession(key: SessionKey, file: string, configRoot: string): Promise<void> {
		this.#assertNoPausedMessages(key);
		const matches = (session: SessionKey | undefined) =>
			session?.presetId === key.presetId && session.sessionId === key.sessionId;
		const { project } = await this.#stores();
		await project.withSessionDeletionGuard(key, async () => {
			if (matches(this.scope())) {
				this.#host.state.sessions?.assertIdle();
				await this.newSession();
			}
			const storage = new FileSessionStorage(configRoot);
			const release = storage.claimSession(key.sessionId, file);
			if (!release) throw new Error("会话正在其他窗口中使用，或已经变化。关闭该会话后可重试。");
			let storageFailure: string | undefined;
			try {
				// Re-check after the lock/claim awaits: a stop landing during them may
				// have just paused messages in the session we are about to delete.
				this.#assertNoPausedMessages(key);
				const persisted = await loadPausedEntries(this.#host.state.home, { ...this.scope(), ...key });
				if (persisted.length) throw new Error("该会话还有已暂停的消息；请先切回该会话继续或丢弃，再删除。");
				this.#assertNoPausedMessages(key);
				await storage.deleteSessionWithArtifacts(file);
			} catch (error) {
				// A refusal (paused messages, unlink permission) must leave every
				// companion copy untouched while the session file still exists.
				// deleteSessionWithArtifacts only throws after removal for artifacts
				// cleanup, which is safe to follow with the companion cleanup below.
				if (!(await sessionFileRemoved(file))) throw error;
				storageFailure = `会话文件或附件：${error instanceof Error ? error.message : String(error)}`;
			} finally {
				release();
			}
			// Companion cleanup only ever runs once the session file is gone. This
			// keeps a failed unlink from destroying drafts/side chats/state/.bak
			// while the session can still be opened.
			// The file is gone even if companion cleanup fails or the issuing
			// tab disconnects before it receives the command result.
			this.deletedSessions.push(key);
			if (this.deletedSessions.length > 128) this.deletedSessions.shift();
			this.#channel.event(this.workspaceScope(), "session.deleted", { session: key });
			const failures = await this.#cleanupDeletedSessionCopies(key, file);
			this.#changed();
			const all = [...(storageFailure ? [storageFailure] : []), ...failures];
			if (all.length)
				throw new Error(`会话删除未完成，以下本地副本可能仍在：${all.join("；")}`);
		});
	}

	/** Purges UI drafts, side-chat copies, state and leftover session backups. */
	async #cleanupDeletedSessionCopies(key: SessionKey, file: string): Promise<string[]> {
		const failures: string[] = [];
		try {
			const { ui } = await this.#stores();
			const cleaned = await ui.removeSessionDrafts(key.presetId, key.sessionId);
			if (cleaned.removed)
				this.#channel.event(this.workspaceScope(), "ui", uiWire(cleaned.state));
		} catch (error) {
			failures.push(`工作台草稿：${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			await this.#sidechat().purgeSession({
				projectId: this.#projectId,
				presetId: key.presetId,
				sessionId: key.sessionId,
			});
		} catch (error) {
			failures.push(`聊天窗记录：${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			// A trace writer that started for this session must not recreate the
			// state directory after it is removed.
			await this.#host.state.traces?.discardSession(key.sessionId);
		} catch (error) {
			failures.push(`轨迹写入：${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			await removeSessionStateDirectory(this.#host.state.home, key);
		} catch (error) {
			failures.push(`会话状态目录：${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			// deleteSessionWithArtifacts already tries to remove these, but a
			// failed artifacts cleanup can leave a stale session backup behind.
			const directory = path.dirname(file);
			const base = path.basename(file);
			const names = await fs.readdir(directory).catch(() => [] as string[]);
			for (const name of names) {
				if (!name.startsWith(`${base}.`) || !name.endsWith(".bak")) continue;
				await fs.unlink(path.join(directory, name));
			}
		} catch (error) {
			failures.push(`会话备份文件：${error instanceof Error ? error.message : String(error)}`);
		}
		return failures;
	}

	async readSession(key: SessionKey, cursor?: string, match?: TranscriptMatch, sourceId?: string) {
		return readTranscriptPage({ root: await this.#readableSessionRoot(key.presetId), key, cursor, match, sourceId });
	}

	async readEntry(key: SessionKey, entryId: string, sourceId?: string, offset?: number) {
		return readTranscriptEntry({
			root: await this.#readableSessionRoot(key.presetId),
			key,
			entryId,
			sourceId,
			offset,
		});
	}

	async searchSessions(query: string, cursor?: string, session?: SessionKey) {
		const activePreset = this.#presetId();
		if (session) {
			const root = await this.#readableSessionRoot(session.presetId);
			return this.#search.search(
				[
					{
						root,
						presetId: session.presetId,
						activeSessionId: session.presetId === activePreset ? this.#host.state.sessionId : undefined,
					},
				],
				query,
				cursor,
				session,
			);
		}
		const presets = (await listPresets(this.#host.state.home)).filter(preset => preset.status !== "invalid");
		const ids = new Set([activePreset, ...presets.map(preset => preset.id)]);
		return this.#search.search(
			[...ids].map(presetId => ({
				presetId,
				root: this.#root(presetId),
				activeSessionId: presetId === activePreset ? this.#host.state.sessionId : undefined,
			})),
			query,
			cursor,
		);
	}

	async selectPreset(): Promise<void> {
		throw Object.assign(new Error("预设切换需要终端交接；请用终端或重新启动 --gui 切换预设"), {
			code: "restart_required",
		});
	}

	models(): ModelSummaryWire[] {
		return (
			this.#host.state.models?.list().map(choice => ({
				key: choice.key,
				provider: choice.provider,
				id: choice.id,
				label: choice.label,
				configured: choice.configured,
				supportsImages: choice.supportsImages === true,
			})) ?? []
		);
	}

	modelAccess(): ModelAccessWire | undefined {
		return this.#host.state.models?.access();
	}

	async refreshModels(provider?: string): Promise<void> {
		const models = this.#host.state.models;
		if (!models) throw new Error("当前运行没有模型控制器。");
		await models.refreshCredentials(provider);
		this.#changed();
	}

	async logoutModel(provider: string): Promise<ModelLogoutResultWire> {
		const models = this.#host.state.models;
		if (!models) throw new Error("当前运行没有模型控制器。");
		return models.logoutProvider(provider);
	}

	traces(): Promise<TraceSummaryWire[]> {
		return this.#traceService.list();
	}

	traceRead(id: string): Promise<TraceDetailWire> {
		return this.#traceService.read(id);
	}

	traceCompare(left: string, right: string): Promise<TraceCompareWire> {
		return this.#traceService.compare(left, right);
	}

	async changes() {
		const state = this.#host.state;
		return changesView(state.journal, state.cwd);
	}

	async previewChanges(turn: string, path?: string) {
		const state = this.#host.state;
		return changesPreview(state.journal, turn, state.cwd, path);
	}

	async restoreChanges(input: RestoreChangeInput) {
		const state = this.#host.state;
		const ensureIdle = () => {
			state.sessions?.assertIdle();
			if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行；先停止任务再恢复文件。");
			state.policy.checkMode({ tool: "file-restore", kind: "write", target: state.cwd, parameters: {} });
		};
		const validatePath = async (path: string) => {
			if ((await state.policy.resolvePath(path, "write")) !== path) throw new Error("恢复路径发生变化");
		};
		const restored = await restoreJournalChanges(state.journal, input, state.cwd, { ensureIdle, validatePath });
		this.#changed();
		return restored;
	}

	jobs() {
		return jobSummaries(this.#host.state.jobs.list());
	}

	jobOutput(jobId: string, cursor?: number) {
		return this.#host.state.jobs.output(jobId, cursor);
	}

	async stopJob(jobId: string): Promise<void> {
		await this.#host.state.jobs.stop(jobId);
		this.#changed();
	}
	pending() {
		return this.#interactions.broker?.pending() ?? [];
	}

	async answer(requestId: string, scope: RuntimeScope, answer: GuiInteractionAnswer): Promise<void> {
		const broker = this.#interactions.broker;
		if (!broker) throw new Error("当前没有待处理的交互请求");
		broker.answer(requestId, scope, answer);
	}

	async cancelInteraction(requestId: string): Promise<void> {
		const broker = this.#interactions.broker;
		if (!broker) return;
		broker.cancel(requestId);
	}

	async research(options: { offset?: number; limit?: number } = {}): Promise<ResearchSourceListWire> {
		return researchSourceList(this.#host.state.research, options);
	}

	async researchRead(
		id: string,
		options: { offset?: number; limit?: number; page?: number } = {},
	): Promise<ResearchSourceDetailWire> {
		const research = this.#host.state.research;
		const source = await research.inspectSource(id, options);
		return researchSourceDetail(source, research);
	}

	async readAttachment(session: SessionKey, sourceId: string, imageIndex: number) {
		const root = await this.#readableSessionRoot(session.presetId);
		return readSessionAttachment(root, session, sourceId, imageIndex);
	}

	async revokeResource(kind: "tool" | "skill" | "mcp", key: string): Promise<ResourceSummary[]> {
		let next: ResourceSummary[];
		try {
			next = await revokeResourceState(
				this.#host.state,
				kind,
				key,
				this.#host.session.getEnabledToolNames(),
			);
		} catch (error) {
			// The grant may already be gone even when disconnecting the server
			// failed. Publish the true list before surfacing the explanation.
			this.#changed();
			throw error;
		}
		this.#changed();
		return next;
	}

	async #stores(): Promise<{
		project: ProjectStore;
		ui: UiStateStore;
	}> {
		this.#storesReady ??= Promise.all([
			ProjectStore.open(this.#host.state.home, this.#host.state.cwd),
			UiStateStore.open(this.#host.state.home, this.#host.state.cwd),
		]).then(([project, ui]) => ({ project, ui }));
		return this.#storesReady;
	}

	async previewProjectTask(taskId:string,session:SessionKey){
		if(!await this.projectTasksEnabled())throw new ProjectStorageError("invalid","任务集成已关闭");
		const source=this.workspaceScope();
		const result=await prepareProjectBrief(this.#host.state,source.projectId,taskId,session);
		if(this.workspaceScope().projectId!==source.projectId)throw new ProjectStorageError("invalid","工作区已切换");
		return result;
	}

	async #openTaskBoard(project:ProjectStore):Promise<TaskBoard>{
		const board=await project.readBoard();
		if(board.schemaVersion===2 && board.runs.some(run=>run.endedAt===null)) {
			const execution=await ProjectExecution.open(this.#host.state.home,this.#host.state.cwd);
			await execution.recoverSavedReceipts();
			return project.readBoard();
		}
		return board;
	}

	async project(): Promise<ProjectSnapshotWire> {
		if (!(await this.projectTasksEnabled()))
			throw new ProjectStorageError("invalid", "项目任务已关闭；请在设置中开启“显示项目任务”后再读取。");
		return this.#projectWithSessionTitles(await this.#openTaskBoard((await this.#stores()).project));
	}

	async #projectWithSessionTitles(project: TaskBoard): Promise<ProjectSnapshotWire> {
		const links = project.tasks.flatMap(task => task.sessions);
		const presetIds = new Set(links.map(link => link.presetId));
		const titles = await Promise.all(
			[...presetIds].map(async id => {
				const retained = new Set(links.filter(link => link.presetId === id).map(link => link.sessionId));
				const sessions = await this.#readableSessionRoot(id)
					.then(root =>
						listSessions(root, id, id === this.#presetId() ? this.#host.state.sessionId : undefined, retained),
					)
					.catch(() => []);
				return [id, new Map(sessions.map(item => [item.key.sessionId, item.title]))] as const;
			}),
		);
		const snapshot=projectWire(project,new Map(titles));
		if(project.schemaVersion===2 && project.tasks.some(task=>task.checks?.length)){
			const ref=await workspaceVersion(this.#host.state.cwd,this.#host.state);
			snapshot.checkedRevision=ref.kind==="working"?{kind:"working",base:ref.base,digest:ref.digest}:ref;
		}
		return snapshot;
	}

	async applyProject(command: ProjectApplyCommandWire, expectedRevision: number): Promise<ProjectSnapshotWire> {
		if (!(await this.projectTasksEnabled()))
			throw new ProjectStorageError("invalid", "项目任务已关闭；无法修改任务，请在设置中重新开启。");
		if(command.type==="finishReview"||command.type==="planRework"){
			const {project}=await this.#stores();
			const state=this.#host.state;
			const version=await workspaceVersion(state.cwd,state);
			if(this.workspaceScope().projectId!==project.projectId)throw new ProjectStorageError("invalid","工作区已切换");
			const board=command.type==="finishReview"?
				await project.finishReview(command.taskId,command.reviewId,command.findings,command.verdict,expectedRevision,version):
				await project.planRework(command.taskId,command.reviewId,command.selection,expectedRevision,version);
			const snapshot=await this.#projectWithSessionTitles(board);
			this.#channel.event(this.workspaceScope(),"project",snapshot);
			return snapshot;
		}
		if(command.type==="recordCheck"){
			const {project}=await this.#stores();
			const state=this.#host.state;
			const version=await workspaceVersion(state.cwd,state);
			if(this.workspaceScope().projectId!==project.projectId)throw new ProjectStorageError("invalid","工作区已切换");
			const board=await project.saveCheck(command,expectedRevision,version);
			const snapshot=await this.#projectWithSessionTitles(board);
			this.#channel.event(this.workspaceScope(),"project",snapshot);
			return snapshot;
		}
		if (command.type === "reconcileRun") {
			const origin=this.workspaceScope();
			const {home,cwd}=this.#host.state;
			if(!command.confirmed)throw new ProjectStorageError("invalid","需确认已经查看原会话");
			const execution=await ProjectExecution.open(home,cwd);
			if (this.workspaceScope().projectId!==origin.projectId)throw new ProjectStorageError("invalid","项目已变化");
			if(command.observed==="interrupted"){
				const current=await execution.read();
				const active=current.schemaVersion===2&&current.runs.find(row=>row.requestId===command.requestId&&row.taskId===command.taskId);
				if(!active||active.session.sessionId!==this.#host.state.sessionId||active.session.presetId!==this.#presetId()||this.#host.session.isStreaming||this.#host.session.hasAdmittedSubmission)
					throw new ProjectStorageError("conflict","请先切回执行时的原会话，确认本轮已结束且会话空闲。");
			}
			const board=await execution.verifyByUser(command.taskId,command.requestId,command.observed,command.note,expectedRevision);
			const project=await this.#projectWithSessionTitles(board);
			if(this.workspaceScope().projectId===origin.projectId)this.#channel.event(origin,"project",project);
			return project;
		}
		const prepare = async (): Promise<ProjectCommand> => {
			if (command.type === "attachFragment") {
				const { session, sourceId } = command.fragment;
				const root = await this.#readableSessionRoot(session.presetId);
				return { ...command, fragment: await readTaskFragment(root, session, sourceId) };
			}
			if (command.type === "linkSession" || command.type === "startSession")
				await resolveSessionFile(
					await this.#readableSessionRoot(command.session.presetId),
					command.session.sessionId,
				);
			return command;
		};
		const {project}=await this.#stores();
		const version=command.type==="accept"&&command.signOff?await workspaceVersion(this.#host.state.cwd,this.#host.state):undefined;
		const snapshot = await this.#projectWithSessionTitles(
			await project.editBoard(prepare, expectedRevision,version),
		);
		this.#channel.event(this.workspaceScope(), "project", snapshot);
		return snapshot;
	}

	async memory() {
		return this.#host.state.projectMemory.read();
	}

	async applyMemory(command: ProjectMemoryCommand, expectedRevision: number) {
		return this.#host.state.projectMemory.apply(command, expectedRevision);
	}

	async ui(): Promise<WorkspaceUiStateWire> {
		return uiWire(await (await this.#stores()).ui.read());
	}

	async saveUi(update: UiStateUpdateWire, expectedRevision: number): Promise<WorkspaceUiStateWire> {
		const state = uiWire(await (await this.#stores()).ui.save(uiUpdateOf(update), expectedRevision));
		this.#channel.event(this.workspaceScope(), "ui", state);
		return state;
	}

	async presetsAvailable(): Promise<PresetSummary[]> {
		const state = this.#host.state;
		const items = await listPresets(state.home);
		return Promise.all(
			items.map(async item => {
				const label = item.name ?? item.id;
				if (item.status === "invalid")
					return { id: item.id, label, light: false, description: "预设定义无效；请先在终端修复或删除。" };
				try {
					const definition =
						item.id === "legacy"
							? undefined
							: item.id === "chat" || item.id === "bare"
								? builtinPreset(item.id)
								: await readPreset(state.home, item.id);
					// legacy is the shared config.json entry, not the active preset's
					// frozen config. Reading state.config here would preview the current
					// preset's capabilities under legacy's name.
					const legacyConfig = definition
						? undefined
						: state.preset
							? await presetBaseConfig(state.home)
							: state.config;
					const capabilities = definition
						? presetCapabilities(definition.tools, definition.mcpServers, definition.resources)
						: presetCapabilities(
								PRODUCT_TOOL_NAMES.filter(
									name => !legacyConfig!.resources.disabled?.includes(`tool:${name}`),
								),
								Object.keys(legacyConfig!.mcpServers),
								legacyConfig!.resources,
							);
					return {
						id: item.id,
						label,
						light: definition?.mode === "chat",
						...(item.description ?? definition?.description
							? { description: item.description ?? definition?.description }
							: {}),
						capabilities,
					};
				} catch {
					return { id: item.id, label, light: false, description: "无法读取预设能力；切换前请先在终端检查。" };
				}
			}),
		);
	}
}

function fileApprovalPreview(request: Request): FileApprovalPreview | undefined {
	if (request.kind !== "write" || !["write", "edit", "write_report"].includes(request.tool)) return;
	const fields = request.parameters;
	const operation = fields?.previewKind;
	if (!fields || typeof fields.diff !== "string") return;
	if (operation !== "create" && operation !== "overwrite" && operation !== "replace") return;
	const cleanTarget = sanitizeText(request.target);
	const cleanDiff = sanitizeText(fields.diff);
	const target = String(redact(cleanTarget));
	const diff = String(redact(cleanDiff));
	return {
		target,
		operation,
		diff,
		...(typeof fields.addedLines === "number" ? { addedLines: fields.addedLines } : {}),
		...(typeof fields.removedLines === "number" ? { removedLines: fields.removedLines } : {}),
		...(operation === "replace" ? { replaceAll: fields.replaceAll === true } : {}),
		truncated: fields.previewTruncated === true,
		...(target !== cleanTarget || diff !== cleanDiff ? { redacted: true } : {}),
		...(cleanTarget !== request.target || cleanDiff !== fields.diff ? { hiddenControls: true } : {}),
	};
}

/** File approvals already show the diff; do not duplicate the file body in JSON. */
function withoutApprovalParameters(summary: ApprovalSummary): ApprovalSummary {
	const copy = { ...summary };
	delete copy.parameters;
	return copy;
}

export async function startGuiWorker(settings: WorkerSettings = settingsFromEnvironment()): Promise<void> {
	const channel = new WorkerChannel(settings.token);
	const interactions = new WorkerInteractions(channel);
	// Start from the launch settings so even a pre-Host approval has a summary;
	// replace it with the live Host state as soon as that exists.
	let approvalContext: ApprovalContext = {
		cwd: settings.cwd,
		sandbox: { fullAccess: settings.permissions === "full" },
		policy: { settings: { allowNetwork: false } },
	};

	const approve = async (request: Request, signal?: AbortSignal) => {
		const filePreview = fileApprovalPreview(request);
		const detailedSummary = approvalSummary(request, approvalContext);
		const summary = filePreview ? withoutApprovalParameters(detailedSummary) : detailedSummary;
		const exactTarget = String(redact(request.target));
		// Only label this "complete" when the detail itself is not truncated.
		const targetDetail =
			exactTarget !== summary.target && exactTarget.length <= MAX_INTERACTION_DETAIL_CHARS
				? exactTarget
				: undefined;
		const title =
			request.kind === "execute"
				? "允许运行命令？"
				: request.kind === "write"
					? "允许修改文件？"
					: `允许 ${summary.tool}？`;
		const answer = await interactions.request(
			{
				kind: "approval",
				sideChannelId: chatWorkOrigin.getStore(),
				title,
				...(summary
					? { approvalSummary: summary, ...(targetDetail ? { detail: targetDetail } : {}) }
					: { detail: approvalFallbackDetail(request) }),
				...(filePreview ? { filePreview } : {}),
			},
			signal,
		);
		return answer?.kind === "approval" ? approvalAnswerToPolicy(answer) : "deny";
	};
	const approveTool = async (
		request: { tool: string; reason: string; arguments: Record<string, unknown> },
		signal?: AbortSignal,
	) => {
		const answer = await interactions.request(
			{
				kind: "tool-access",
				sideChannelId: chatWorkOrigin.getStore(),
				title: `临时使用工具 ${request.tool}？`,
				detail: temporaryToolDetail(request.reason, request.arguments),
			},
			signal,
		);
		return answer?.kind === "tool-access" ? answer.decision : "deny";
	};
	const approveResource = async (request: { label: string; kind: string; reason: string }, signal?: AbortSignal) => {
		const answer = await interactions.request(
			{
				kind: "resource-access",
				sideChannelId: chatWorkOrigin.getStore(),
				title: `临时授权 ${request.label}？`,
				detail: temporaryToolDetail(request.reason, { kind: request.kind, label: request.label }),
			},
			signal,
		);
		return answer?.kind === "resource-access" ? answer.decision : "deny";
	};

	let emitRuntime: () => void = () => {};
	let emitSessions: () => Promise<void> = async () => {};
	let emitResources: () => void = () => {};
	let workspaceProjectId = "";

	const resume = settings.resumeSessionId
		? await resolveSessionFile(
				workspaceSessionRoot(
					settings.home,
					await realpath(settings.cwd),
					validatePresetId(settings.preset ?? "legacy"),
				),
				settings.resumeSessionId,
			)
		: settings.resume;
	const answerUi = (await readWorkbenchSettings(settings.home).catch(() => undefined))?.answerUi ?? "auto";
	const host = await openHost({
		home: settings.home,
		cwd: settings.cwd,
		collaboration: true,
		answerUi,
		...(settings.preset ? { preset: settings.preset } : {}),
		...(resume ? { resume } : {}),
		...(settings.light ? { light: true } : {}),
		...(settings.demo ? { demo: true, demoSurface: "gui" as const } : {}),
		...(settings.permissions ? { permissions: settings.permissions } : {}),
		...(settings.plan ? { plan: true } : {}),
		ui: {
			async askQuestion(input, signal) {
				const answer = await interactions.request(
					{
						kind: "question",
						sideChannelId: chatWorkOrigin.getStore(),
						title: input.question,
						...(input.options ? { options: input.options.map(value => ({ value, label: value })) } : {}),
					},
					signal,
				);
				if (answer?.kind === "question" && answer.status === "answered")
					return { status: "answered", value: answer.value };
				return { status: "cancelled", reason: "cancelled" };
			},
			notify(notice) {
				channel.event({ kind: "workspace", projectId: workspaceProjectId }, "notice", {
					message: notice.message,
					level: notice.level,
				});
			},
		},
		approve,
		approveTool,
		approveResource,
	});
	approvalContext = host.state;

	const actions = new ProductActions(host.state, host.session);
	const location = await resolveProjectLocation(host.state.home, host.state.cwd);
	const projectId = location.projectId;
	workspaceProjectId = projectId;
	const traceService = new TraceService(
		host.state.traces ?? {
			list: async () => [],
			get: async () => {
				throw new Error("轨迹未启用");
			},
		},
	);
	const presetId = () => host.state.preset?.id ?? "legacy";
	const watchJobs = (): void => {
		const supervisor = host.state.jobs;
		supervisor.onJobsChanged = () => {
			if (!process.connected || host.state.jobs !== supervisor) return;
			channel.event(workspace.scope(), "jobs", { jobs: workspace.jobs() });
		};
	};
	const workspace = new WorkerWorkspace(
		host,
		channel,
		projectId,
		presetId,
		interactions,
		() => {
			watchJobs();
			emitRuntime();
			const scope = workspace.scope();
			channel.event(scope, "transcript.replace", {
				v: 1,
				session: { presetId: scope.presetId, sessionId: scope.sessionId },
				cursor: null,
				entries: liveTranscript(),
			});
			void emitSessions();
		},
		traceService,
		() => sidechat,
	);
	watchJobs();
	const chatModel = () => {
		const models = host.state.models;
		if (!models) throw new Error("聊天模型不可用");
		models.assertSubmissionAllowed();
		return models.rootBinding();
	};
	const chatPersonalMemory = (preset: string, binding: ModelBinding, soul: ChatSoul) =>
		authorizedPersonalMemory(host.state.home, preset, binding, soul === "default").catch(() => {
			channel.event(workspace.workspaceScope(), "notice", {
				level: "warning",
				message: "个人记忆读取失败。聊天仍可继续，可在「记忆 → 个人与人设」查看。",
			});
			return undefined;
		});
	const chatDispatchMode = () => {
		const mode = host.state.policy.approvalMode;
		if (!host.state.light && mode !== "full" && !host.session.getGoalModeState()?.enabled) return mode;
	};
	const sidechat = new SideChatService({
		session: host.session as unknown as SideChatSession,
		scope: () => workspace.scope(),
		dir: location.dir,
		persona: async ({ scope, text, history, signal, soul, allowDispatch }) => {
			const binding = chatModel();
			const { assistant, replyText, task } = await runChatPersona(binding, {
				text,
				history: history as readonly Message[],
				soul,
				authorizedPersonal: await chatPersonalMemory(scope.presetId, binding, soul),
				dispatch: allowDispatch && !!chatDispatchMode(),
				signal,
			});
			return { replyText, assistantMessage: assistant, task };
		},
		confirmWork: async ({ scope, channelId, task, signal }) => {
			const mode = chatDispatchMode();
			const policyMode = host.state.policy.mode;
			if (!mode || !sameChatScope(scope, workspace.scope())) return;
			const answer = await interactions.request(
				{
					kind: "question",
					sideChannelId: channelId,
					title: "将这条任务交给工作区？",
					detail: [
						`工作目录：${host.state.cwd}`,
						`当前授权：${approvalModeLabel(mode)}（${policyMode === "plan" ? "计划模式，只读" : mode === "auto" ? "普通操作可自动执行" : "有副作用的操作需逐项批准"}）`,
						`目标会话：${scope.presetId} · ${scope.sessionId}`,
						"仅派发下方任务。聊天回复停止后，已派出的工作会继续。",
						"",
						task,
					].join("\n"),
					options: [{ value: SIDE_CHAT_DISPATCH, label: "确认派单" }],
				},
				signal,
			);
			if (answer?.kind !== "question" || answer.status !== "answered" || answer.value !== SIDE_CHAT_DISPATCH) return;
			if (chatDispatchMode() !== mode || host.state.policy.mode !== policyMode)
				throw new Error("授权或运行模式已变化，未派单。请重新核对。");
			return { approvalMode: mode, mode: policyMode };
		},
		runWork: input => runtime.runChatWork(input),
		formatWork: async ({ scope, channelId, receipt }) => {
			if (!sameChatScope(scope, workspace.scope())) return receipt;
			const binding = chatModel();
			const soul = await sidechat.soul(scope, channelId);
			return (
				await runChatPersona(binding, {
					text: prompt.render(chatWorkDelivery, { receipt }),
					history: [],
					soul,
					authorizedPersonal: await chatPersonalMemory(scope.presetId, binding, soul),
					signal: AbortSignal.timeout(15_000),
				})
			).replyText;
		},
	});
	const activity = new RuntimeActivityTracker();
	const runtime = new WorkerRuntime(
		host,
		() => workspace.scope(),
		actions,
		sidechat,
		activity,
		() => latestRecoveryEntry(liveTranscript())?.recovery?.key,
	);
	workspace.pausedMessagesPending = key => runtime.pausedMessagesPending(key);
	workspace.onSessionActivated = () => runtime.sessionActivated();
	// Restore this session's paused queue before the first snapshot; loaded
	// entries stay paused and require an explicit resume command.
	await runtime.restorePausedMessages();
	const runtimeSnapshot = (): RuntimeSnapshot => {
		const usage = runtime.usage();
		const compaction = runtime.compactionState();
		const retry = runtime.retryState();
		const modelAccess = workspace.modelAccess();
		return {
			scope: workspace.scope(),
			session: { presetId: presetId(), sessionId: host.state.sessionId },
			status: runtime.status(),
			steeringRunId: runtime.steeringRunId(),
			chatWorkRunning: runtime.chatWorkRunning(),
			reviewRunning: runtime.reviewRunning(),
			activity: activity.get(workspace.generation),
			outcome: runtime.outcome(),
			...(runtime.model() ? { model: runtime.model() } : {}),
			thinkingLevels: runtime.thinkingLevels(),
			plan: runtime.plan(),
			latestPlan: runtime.latestPlan(),
			planReplyId: runtime.planReplyId(),
			codeMode: runtime.codeMode(),
			permissions: runtime.permissions(),
			terminalRevision: runtime.terminalRevision(),
			authorization: authorizationSnapshot(host.state, host.session),
			jobs: workspace.jobs(),
			queuedMessages: runtime.queuedMessages(),
			pausedMessages: runtime.pausedMessages(),
			...(runtime.pausedCleanupPending() ? { pausedCleanupPending: true } : {}),
			stopUnconfirmed: runtime.stopUnconfirmed(),
			...(modelAccess ? { modelAccess } : {}),
			...(runtime.goal() ? { goal: runtime.goal() } : {}),
			...(host.state.answerUi ? { answerUi: host.state.answerUi } : {}),
			...(usage ? { usage } : {}),
			...(compaction ? { compaction } : {}),
			...(retry ? { retry } : {}),
			...(() => {
				const dismissed = runtime.dismissedRecovery();
				return dismissed.length ? { dismissedRecovery: dismissed } : {};
			})(),
		};
	};
	emitRuntime = () => channel.event(workspace.scope(), "runtime", runtimeSnapshot());
	emitSessions = async () =>
		channel.event(workspace.workspaceScope(), "sessions", { sessions: await workspace.sessions() });
	emitResources = () => {
		const notice = resourceNotice(host.state);
		channel.event(workspace.workspaceScope(), "resources", {
			resources: workspace.resources(),
			tracesEnabled: host.state.traces?.enabled ?? false,
			...(notice ? { resourceNotice: notice } : {}),
		});
	};
	// Grants can change while a turn runs (request_tool/request_skill/
	// request_mcp) without a session/runtime mutation. The shared access store
	// notifies every grant/revoke so the browser sees the new rows and buttons.
	host.state.access?.subscribe(() => {
		emitRuntime();
		emitResources();
	});
	const emitAll = () => {
		emitRuntime();
		emitResources();
		void emitSessions();
	};
	runtime.onChanged = emitAll;
	workspace.onChanged = emitAll;

	interactions.attach(workspace.scope());

	const controller = new GuiController({
		projectId,
		serverEpoch: () => channel.epoch,
		cursor: () => channel.seq,
		allowsController: () => true,
		workspace,
		runtime: () => runtime,
	});

	/**
	 * One message may be streamed as many partial updates and then finalized.
	 * Entry ids must stay unique across the whole transcript while the partial and
	 * final frames keep the same id, otherwise the browser would dedupe a later
	 * assistant message as if it were an earlier one.
	 */
	const messageKeys = new WeakMap<AgentMessage, string>();
	let nextMessageKey = 0;
	const messageKey = (message: AgentMessage): string => {
		let key = messageKeys.get(message);
		if (!key) {
			key = `m${++nextMessageKey}`;
			messageKeys.set(message, key);
		}
		return key;
	};
	const remapEntries = (entries: TranscriptEntry[], key: string): TranscriptEntry[] =>
		entries.map(entry => ({ ...entry, id: entry.id.replace(/^\d+:/, `${key}:`) }));
	/**
	 * The persisted entry id is what lets the browser request a long message's
	 * remaining text later. `message_end` listeners run before the queued
	 * persistence commit, so read the leaf again after settling.
	 */
	const persistedSourceId = (message: AgentMessage): string | undefined => {
		const leaf = host.session.sessionManager.getLeafEntry();
		if (!leaf || leaf.type !== "message") return undefined;
		if (leaf.message === message) return leaf.id;
		const persisted = leaf.message as { role?: unknown; timestamp?: unknown; toolCallId?: unknown };
		const live = message as { role?: unknown; timestamp?: unknown; toolCallId?: unknown };
		if (persisted.role !== live.role || persisted.timestamp !== live.timestamp) return undefined;
		if (live.role === "toolResult" && persisted.toolCallId !== live.toolCallId) return undefined;
		return leaf.id;
	};

	/**
	 * A live failed/stopped reply must be projected with the whole turn, not
	 * just its own message: completed and unknown tool operations live in the
	 * preceding messages of the same prompt.
	 */
	const projectMessage = (message: AgentMessage, key: string): TranscriptEntry[] => {
		let messages: readonly AgentMessage[] = [message];
		let prefix: string | undefined;
		const interruptedToolResult = (() => {
			if (message.role !== "toolResult" || message.isError !== true) return false;
			const content: unknown = message.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.map(block => {
									if (typeof block !== "object" || block === null) return "";
									const typed = block as { type?: unknown; text?: unknown };
									return typed.type === "text" && typeof typed.text === "string" ? typed.text : "";
								})
								.join("\n")
						: "";
			return text.includes(USER_INTERRUPT_LABEL);
		})();
		if (
			(message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) ||
			interruptedToolResult
		) {
			const stateMessages = host.session.agent.state.messages;
			const index = stateMessages.lastIndexOf(message);
			if (index >= 0) {
				messages = stateMessages;
				prefix = `${index}:`;
			} else {
				messages = [...stateMessages, message];
				prefix = `${messages.length - 1}:`;
			}
		}
		const projected = transcriptEntriesFromMessages(messages);
		const entries = remapEntries(prefix ? projected.filter(entry => entry.id.startsWith(prefix)) : projected, key);
		// Live entries get their source ids in a second pass after persistence.
		// Preserve the same completed-turn eligibility as the history projection.
		if (isTerminalTextAssistantAnswer(message)) {
			for (const entry of entries) if (entry.role === "assistant") entry.forkable = true;
		}
		return entries;
	};
	let partial: { generation: number; key: string; entries: TranscriptEntry[] } | undefined;
	let completedEntries: TranscriptEntry[] = [];
	let transcriptGeneration = -1;
	const ensureTranscript = () => {
		if (transcriptGeneration === workspace.generation) return;
		transcriptGeneration = workspace.generation;
		const sources = new Map<number, string>();
		const all = host.session.buildTranscriptSessionContext({
			collapseCompactedHistory: true,
			onTranscriptSource: (index, id) => sources.set(index, id),
		}).messages;
		const offset = Math.max(0, all.length - 100);
		const messages = all.slice(offset);
		// onTranscriptSource reports indices into the complete message list; the
		// live surface keeps only the last 100 but ids stay globally addressable.
		const localSources = new Map<number, string>();
		for (const [index, id] of sources) if (index >= offset) localSources.set(index - offset, id);
		completedEntries = transcriptEntriesFromMessages(messages, false, localSources, {
			// Recovery identity must be computed before the display trim: a long
			// turn's prompt may sit outside the last 100 messages, and a key based
			// on the clipped slice would never match the full history read.
			recovery: { messages: all, offset },
		}).map(entry => {
			const [base, ...rest] = entry.id.split(":");
			return { ...entry, id: `history:${Number(base) + offset}:${rest.join(":")}` };
		});
	};
	const liveTranscript = (): TranscriptEntry[] => {
		ensureTranscript();
		const current = partial?.generation === workspace.generation ? partial.entries : [];
		return [...completedEntries, ...current].slice(-100);
	};
	let pendingDelta: { session: { presetId: string; sessionId: string }; entries: TranscriptEntry[] } | undefined;
	let deltaTimer: Timer | undefined;
	const flushDelta = (): void => {
		if (deltaTimer) clearTimeout(deltaTimer);
		deltaTimer = undefined;
		if (!pendingDelta) return;
		channel.event(workspace.scope(), "transcript.delta", pendingDelta);
		pendingDelta = undefined;
	};

	const unsubscribe = host.session.subscribe(event => {
		const activityChanged = activity.observe(event, workspace.generation, Date.now());
		if (
			activityChanged ||
			event.type === "agent_start" ||
			event.type === "agent_end" ||
			event.type === "tool_execution_end" ||
			event.type === "goal_updated" ||
			event.type === "auto_compaction_end" ||
			event.type === "auto_retry_end"
		)
			emitRuntime();
		switch (event.type) {
			case "agent_end":
				flushDelta();
				void emitSessions();
				break;
			case "message_update": {
				const delta = event.assistantMessageEvent;
				// The partial message already contains the accumulated text. text_start
				// and text_end also carry it, so all three update the same entry id.
				if (delta?.type !== "text_start" && delta?.type !== "text_delta" && delta?.type !== "text_end") break;
				ensureTranscript();
				const message = event.message;
				const key = partial?.generation === workspace.generation ? partial.key : messageKey(message);
				const entries = remapEntries(transcriptEntriesFromMessages([message]), key);
				if (!entries.length) break;
				const streaming = entries.map(entry => ({ ...entry, streaming: entry.role === "assistant" }));
				partial = { generation: workspace.generation, key, entries: streaming };
				pendingDelta = {
					session: { presetId: presetId(), sessionId: host.state.sessionId },
					entries: streaming,
				};
				deltaTimer ??= setTimeout(flushDelta, 60);
				break;
			}
			case "message_end": {
				flushDelta();
				ensureTranscript();
				const message = event.message;
				const generation = workspace.generation;
				if (message.role === "user") emitRuntime();
				const key =
					message.role === "assistant" && partial?.generation === workspace.generation
						? partial.key
						: messageKey(message);
				if (message.role === "assistant") partial = undefined;
				const projected = projectMessage(message, key);
				if (!projected.length) break;
				let removedStopped: string[] = [];
				if (projected.some(entry => entry.id.endsWith(":stopped"))) {
					// Parallel interrupted results each end with their own message:
					// keep one stopped card for the current turn. The browser already
					// rendered the earlier card, so it must be told to remove it.
					let lastUser = -1;
					for (let index = completedEntries.length - 1; index >= 0; index--) {
						if (completedEntries[index]?.role === "user") {
							lastUser = index;
							break;
						}
					}
					removedStopped = completedEntries
						.filter((entry, index) => index > lastUser && entry.id.endsWith(":stopped"))
						.map(entry => entry.id);
					completedEntries = completedEntries.filter(
						(entry, index) => index <= lastUser || !entry.id.endsWith(":stopped"),
					);
				}
				const sourceId = persistedSourceId(message);
				const entries = sourceId ? sourcedEntries(projected, sourceId) : projected;
				if (removedStopped.length)
					channel.event(workspace.scope(), "transcript.remove", {
						session: { presetId: presetId(), sessionId: host.state.sessionId },
						entryIds: removedStopped,
					});
				completedEntries = [...completedEntries, ...entries].slice(-100);
				channel.event(workspace.scope(), "transcript.append", {
					session: { presetId: presetId(), sessionId: host.state.sessionId },
					entries,
				});
				if (!sourceId) {
					// Persistence is queued behind the event fan-out; once it settles the
					// leaf carries the stable id, which long-message reads need. Emitting
					// the same entry ids merges the source id into the browser state.
					void host.session
						.settleInFlightMessagePersistence()
						.then(() => {
							if (closing || workspace.generation !== generation) return;
							const late = persistedSourceId(message);
							if (!late) return;
							const updated = lateSourceEntries(projected, late, completedEntries);
							if (!updated.length) return;
							completedEntries = completedEntries.map(
								entry => updated.find(candidate => candidate.id === entry.id) ?? entry,
							);
							if (partial && partial.key === key) partial = { ...partial, entries: updated };
							channel.event(workspace.scope(), "transcript.append", {
								session: { presetId: presetId(), sessionId: host.state.sessionId },
								entries: updated,
							});
						})
						.catch(() => undefined);
				}
				break;
			}
		}
	});
	const unsubscribeQueue = host.session.agent.onQueueChange(() =>
		queueMicrotask(() => {
			if (!closing) emitRuntime();
		}),
	);

	let closing = false;
	const shutdown = async (code = 0): Promise<void> => {
		if (closing) return;
		closing = true;
		unsubscribe();
		unsubscribeQueue();
		interactions.broker?.close("closed");
		try {
			await host.dispose();
		} finally {
			await host.closed.catch(() => {});
			process.exit(code);
		}
	};

	const handle = async (message: WorkerMessage): Promise<void> => {
		switch (message.type) {
			case "command": {
				let result: CommandResult;
				if (message.command.type === "settings.read" || message.command.type === "settings.save") {
					const command = message.command;
					if (command.target.projectId !== workspaceProjectId) {
						result = {
							commandId: command.commandId,
							ok: false,
							code: "stale_scope",
							message: "工作区已变化，请重试。",
						};
					} else {
						try {
							const workbenchSettings =
								command.type === "settings.read"
									? await readWorkbenchSettings(settings.home)
									: await saveWorkbenchSettings(settings.home, command.revision, command.values);
							result = { commandId: command.commandId, ok: true, data: { settings: workbenchSettings } };
						} catch (error) {
							const code = (error as { code?: unknown } | null)?.code;
							result = {
								commandId: command.commandId,
								ok: false,
								code: typeof code === "string" ? code : "invalid",
								message: error instanceof Error ? error.message : String(error),
							};
						}
					}
				} else {
					result = await controller.execute(message.command);
				}
				channel.send({ type: "result", id: message.id, result });
				if (
					(message.command.type === "settings.save" && result.ok) ||
					(message.command.type === "permissions.set" && result.ok) ||
					message.command.type === "plan.submit" ||
					message.command.type === "plan.execute" ||
					message.command.type === "mode.setPlan" ||
					message.command.type === "model.select" ||
					message.command.type === "chat.stop" ||
					message.command.type === "chat.submit" ||
					message.command.type === "chat.retry" ||
					message.command.type === "chat.compact" ||
					message.command.type === "chat.recovery.dismiss" ||
					message.command.type === "goal.pause" ||
					message.command.type === "goal.resume" ||
					message.command.type === "goal.drop"
				)
					emitRuntime();
				if (
					message.command.type === "sessions.new" ||
					message.command.type === "sessions.activate" ||
					message.command.type === "sessions.list" ||
					message.command.type === "sessions.organize" ||
					(message.command.type === "settings.save" && result.ok) ||
					(result.ok && (message.command.type === "project.apply" || message.command.type === "sidechat.submit"))
				)
					await emitSessions();
				if (message.command.type === "chat.submit" && message.command.taskStart && await workspace.projectTasksEnabled()) {
					const updated=await workspace.project().catch(()=>undefined);
					if(updated && updated.projectId === message.command.taskStart.projectId)channel.event(workspace.workspaceScope(),"project",updated);
				}
				break;
			}
			case "snapshot": {
				const projectTasks = await workspace.projectTasksEnabled();
				const [snapshot, project, ui, availablePresets] = await Promise.all([
					controller.snapshot(),
					projectTasks ? workspace.project().catch(() => undefined) : Promise.resolve(undefined),
					workspace.ui().catch(() => undefined),
					workspace.presetsAvailable().catch(() => []),
				]);
				// The selector must offer every preset, including the active one:
				// listPresets skips the built-in legacy workspace, so merge it in.
				const current = workspace.presets()[0];
				const presets = availablePresets.some(item => item.id === current.id)
					? availablePresets
					: [current, ...availablePresets];
				const resourceStateNotice = resourceNotice(host.state);
				channel.send({
					type: "snapshot",
					id: message.id,
					snapshot: {
						...snapshot,
						workspace: {
							...snapshot.workspace,
							projectTasks,
							...(workspace.deletedSessions.length ? { deletedSessions: [...workspace.deletedSessions] } : {}),
							presets,
							projectRules: projectRulesSnapshot(host.state),
							...(resourceStateNotice ? { resourceNotice: resourceStateNotice } : {}),
						},
						runtime: runtimeSnapshot(),
						pending: workspace.pending(),
						transcript: liveTranscript(),
						project,
						ui,
					},
				});
				break;
			}
			case "models.refresh":
				try {
					await workspace.refreshModels(message.provider);
					channel.send({
						type: "result",
						id: message.id,
						result: { commandId: `models-refresh-${message.id}`, ok: true },
					});
				} catch (error) {
					channel.send({
						type: "result",
						id: message.id,
						result: {
							commandId: `models-refresh-${message.id}`,
							ok: false,
							code: "internal",
							message: error instanceof Error ? error.message : String(error),
						},
					});
				}
				break;
			case "models.logout":
				try {
					const data = await workspace.logoutModel(message.provider);
					channel.send({
						type: "result",
						id: message.id,
						result: { commandId: `models-logout-${message.id}`, ok: true, data: { ...data } },
					});
					emitRuntime();
				} catch (error) {
					channel.send({
						type: "result",
						id: message.id,
						result: {
							commandId: `models-logout-${message.id}`,
							ok: false,
							code: "refused",
							message: error instanceof Error ? error.message : String(error),
						},
					});
				}
				break;
			case "interaction.answer":
				try {
					await workspace.answer(message.requestId, message.scope, message.answer);
				} catch (error) {
					channel.event(workspace.workspaceScope(), "notice", {
						message: error instanceof Error ? error.message : String(error),
						level: "error",
					});
				}
				break;
			case "interaction.cancel":
				try {
					await workspace.cancelInteraction(message.requestId);
				} catch {
					// The prompt may already be settled; cancellation is best effort.
				}
				break;
			case "shutdown":
				await shutdown(0);
				break;
		}
	};

	process.on("message", value => {
		try {
			const message = parseWorkerMessage(value, settings.token);
			void handle(message).catch((error: unknown) => {
				channel.send({ type: "fatal", message: error instanceof Error ? error.message : String(error) });
			});
		} catch (error) {
			channel.send({ type: "fatal", message: error instanceof Error ? error.message : String(error) });
		}
	});
	process.on("SIGTERM", () => void shutdown(0));
	process.on("SIGINT", () => void shutdown(0));

	const scope: WorkerScopeInfo = { workspace: workspace.workspaceScope(), runtime: workspace.scope() };
	ensureTranscript();
	channel.send({ type: "ready", scope });
	emitRuntime();
	await emitSessions();

	// Keep the process alive while the parent holds the IPC channel.
	await new Promise<void>(() => {});
}

export { GUI_WORKER_READY_TIMEOUT_MS as WORKER_READY_TIMEOUT };

if (import.meta.main) {
	void startGuiWorker().catch(error => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(error instanceof ModelLoginRequiredError ? MODEL_LOGIN_REQUIRED_EXIT : 1);
	});
}
