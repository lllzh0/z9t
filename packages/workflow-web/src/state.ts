import type {
	ApprovalMode,
	CodeMode,
	DraftKeyWire,
	GuiCommand,
	GuiEvent,
	GuiInteractionAnswer,
	GuiSnapshot,
	JobSummary,
	ModelSelection,
	ModelAccessWire,
	ModelSummaryWire,
	PresetSummary,
	PresetSwitchProgressWire,
	ProjectApplyCommandWire,
	ProjectRulesSnapshot,
	ProjectSnapshotWire,
	ProjectTaskWire,
	ResourceSummary,
	RuntimeScope,
	RuntimeSnapshot,
	SessionKey,
	SessionOrganizationAction,
	SessionSummary,
	TranscriptEntry,
	UiStateUpdateWire,
	ImageAttachmentWire,
	WorkspaceFolderWire,
	WorkspaceUiStateWire,
} from "@z9t/workflow-ui-protocol";
import { parseWorkbenchSlash } from "./slash-commands";

/** Mirrors GUI_PROTOCOL_VERSION; the client only builds commands it understands. */
const PROTOCOL_VERSION = 1 as const;
const MAX_NOTICES = 50;
/** Success and info notices are status updates, not a permanent log. */
const TRANSIENT_NOTICE_MS = 8_000;

export interface NoticeScope {
	projectId?: string;
	presetId?: string;
	sessionId?: string;
}

export interface Notice {
	/** Opaque DOM-safe id. Never contains NUL, which HTML parsing rewrites. */
	id: string;
	/** Internal dedupe key; may contain separators and is never emitted. */
	key: string;
	message: string;
	level: "info" | "warning" | "error" | "success";
	at: number;
	scope: NoticeScope;
	count: number;
	/** Success/info notices disappear on their own; unresolved warnings stay. */
	expiresAt?: number;
	/** Disconnect, unconfirmed delivery and pending decisions survive a session switch. */
	important?: boolean;
	dismissed?: boolean;
}

export interface WorkbenchState {
	status: "connecting" | "open" | "closed";
	epoch?: string;
	cursor: number;
	projectId?: string;
	cwd?: string;
	recentWorkspaces: WorkspaceFolderWire[];
	sessions: SessionSummary[];
	presets: PresetSummary[];
	resources: ResourceSummary[];
	resourceNotice?: string;
	resourcesEnabled: boolean;
	models: ModelSummaryWire[];
	modelAccess?: ModelAccessWire;
	projectRules?: ProjectRulesSnapshot;
	/** The worker is running the local simulated model (`--demo`). */
	demo?: boolean;
	session?: SessionKey;
	runtime?: RuntimeSnapshot;
	transcript: TranscriptEntry[];
	pending: NonNullable<GuiSnapshot["pending"]>;
	notices: Notice[];
	/** Project record is workspace state; a conflict keeps it visible for reload. */
	project?: ProjectSnapshotWire;
	ui?: WorkspaceUiStateWire;
	projectError?: { code: string; message: string };
	/** Latest visible phase of a preset switch, including ready/failed. */
	presetSwitch?: PresetSwitchProgressWire;
	/** Command awaiting a result, used to keep or clear the composer. */
	fanout: string[];
}

export function initialState(): WorkbenchState {
	return {
		status: "connecting",
		cursor: 0,
		sessions: [],
		recentWorkspaces: [],
		presets: [],
		resources: [],
		resourcesEnabled: false,
		models: [],
		transcript: [],
		pending: [],
		notices: [],
		fanout: [],
	};
}

export function noticeScope(state: WorkbenchState): NoticeScope {
	return {
		projectId: state.projectId,
		presetId: state.session?.presetId,
		sessionId: state.session?.sessionId,
	};
}

export function noticeScopeKey(scope: NoticeScope | undefined): string {
	return `${scope?.projectId ?? ""}\u0000${scope?.presetId ?? ""}\u0000${scope?.sessionId ?? ""}`;
}

/**
 * Unresolved conditions the user must not lose by changing sessions: a dropped
 * connection, a send whose receipt never arrived, or a decision still waiting.
 * Ordinary command errors stay dismissible and do not follow the user.
 */
export function noticeIsImportant(level: Notice["level"], message: string): boolean {
	if (level === "success" || level === "info") return false;
	return /未确认|连接已断开|待审批|等待审批|待处理|未送达|停止未确认/u.test(message);
}

/** FNV-1a over UTF-16 code units; enough to keep emitted ids short and opaque. */
function noticeHash(value: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(36);
}

function noticeId(key: string, notices: readonly Notice[]): string {
	const base = `notice-${noticeHash(key)}`;
	if (!notices.some(item => item.key !== key && item.id === base)) return base;
	let suffix = 2;
	while (notices.some(item => item.id === `${base}-${suffix}`)) suffix++;
	return `${base}-${suffix}`;
}

function noticeMustKeep(item: Notice): boolean {
	return !item.dismissed && (item.important === true || item.level === "warning" || item.level === "error");
}

/** Bound status noise, but never evict an unresolved warning behind it. */
function capNotices(notices: Notice[]): Notice[] {
	if (notices.length <= MAX_NOTICES) return notices;
	const keep = new Set(notices.filter(noticeMustKeep));
	let room = Math.max(0, MAX_NOTICES - keep.size);
	for (let index = notices.length - 1; index >= 0 && room > 0; index--) {
		const item = notices[index]!;
		if (keep.has(item)) continue;
		keep.add(item);
		room--;
	}
	return notices.filter(item => keep.has(item));
}

export function addNotice(
	state: WorkbenchState,
	level: Notice["level"],
	message: string,
	now = Date.now(),
	scope: NoticeScope = noticeScope(state),
): WorkbenchState {
	const key = `${noticeScopeKey(scope)}\u0000${level}\u0000${message}`;
	const important = noticeIsImportant(level, message);
	const expiresAt =
		!important && (level === "success" || level === "info") ? now + TRANSIENT_NOTICE_MS : undefined;
	const existing = state.notices.find(item => item.key === key);
	const next: Notice = existing
		? { ...existing, at: now, count: existing.count + 1, expiresAt, important, dismissed: false }
		: {
				id: noticeId(key, state.notices),
				key,
				message,
				level,
				at: now,
				scope,
				count: 1,
				expiresAt,
				important,
			};
	// Expired status rows are dead weight; unresolved rows remain until resolved.
	const kept = state.notices.filter(item => item.key !== key && !(item.expiresAt !== undefined && item.expiresAt <= now));
	return { ...state, notices: capNotices([...kept, next]) };
}

/** Notices for the active session, plus unresolved important ones from elsewhere. */
export function visibleNotices(state: WorkbenchState, now = Date.now()): Notice[] {
	const current = noticeScopeKey(noticeScope(state));
	return state.notices.filter(
		item =>
			!item.dismissed &&
			(item.expiresAt === undefined || item.expiresAt > now) &&
			(item.important || noticeScopeKey(item.scope) === current),
	);
}

/** Old-session, dismissed and expired rows stay reachable in a small history list. */
export function noticeHistory(state: WorkbenchState, now = Date.now()): Notice[] {
	const current = noticeScopeKey(noticeScope(state));
	return state.notices
		.filter(
			item =>
				item.dismissed ||
				(item.expiresAt !== undefined && item.expiresAt <= now) ||
				(!item.important && noticeScopeKey(item.scope) !== current),
		)
		.slice(-20)
		.reverse();
}

export function dismissNotice(state: WorkbenchState, id: string): WorkbenchState {
	return { ...state, notices: state.notices.map(item => (item.id === id ? { ...item, dismissed: true } : item)) };
}

/** Clears what is visible now. Unresolved important rows need an explicit dismiss too. */
export function clearVisibleNotices(state: WorkbenchState, now = Date.now()): WorkbenchState {
	const visible = new Set(visibleNotices(state, now).map(item => item.id));
	return {
		...state,
		notices: state.notices.map(item => (visible.has(item.id) ? { ...item, dismissed: true } : item)),
	};
}

function notice(state: WorkbenchState, level: Notice["level"], message: string): WorkbenchState {
	return addNotice(state, level, message);
}

function fromSnapshot(previous: WorkbenchState, snapshot: GuiSnapshot): WorkbenchState {
	const runtime = snapshot.runtime;
	const sessionChanged =
		previous.session !== undefined && (runtime === undefined || !sameSession(previous.session, runtime.session));
	return {
		...previous,
		status: "open",
		epoch: snapshot.serverEpoch,
		cursor: snapshot.cursor,
		projectId: snapshot.workspace.projectId,
		cwd: snapshot.workspace.cwd,
		recentWorkspaces: snapshot.workspace.recentWorkspaces ?? [],
		sessions: snapshot.workspace.sessions,
		presets: snapshot.workspace.presets,
		resources: snapshot.workspace.resources,
		resourceNotice: snapshot.workspace.resourceNotice,
		resourcesEnabled: snapshot.workspace.tracesEnabled,
		models: snapshot.workspace.models ?? [],
		modelAccess: snapshot.workspace.modelAccess,
		projectRules: snapshot.workspace.projectRules,
		demo: snapshot.workspace.demo,
		runtime,
		session: runtime?.session,
		transcript: snapshot.transcript ?? (sessionChanged ? [] : previous.transcript),
		project: snapshot.project,
		ui: snapshot.ui,
		pending: snapshot.pending,
	};
}

function mergeEntries(entries: TranscriptEntry[], updates: TranscriptEntry[]): TranscriptEntry[] {
	const merged = new Map(entries.map(entry => [entry.id, entry]));
	for (const update of updates) {
		const previous = merged.get(update.id);
		merged.set(update.id, previous ? { ...previous, ...update } : update);
	}
	return [...merged.values()];
}

/**
 * Applies one server event to the workbench. The reducer is the single place
 * that enforces ordering: a new epoch only resets state through a snapshot,
 * older or duplicate cursors are ignored, and transcripts of another session
 * never leak into the active one.
 */
export function applyEvent(state: WorkbenchState, event: GuiEvent): WorkbenchState {
	if (event.serverEpoch !== state.epoch) {
		if (event.type !== "snapshot") return state;
	}
	if (event.type !== "snapshot" && event.seq !== state.cursor + 1) return state;
	if (event.type === "snapshot" && event.serverEpoch === state.epoch && event.payload.cursor < state.cursor)
		return state;
	const next: WorkbenchState = { ...state, epoch: event.serverEpoch, cursor: event.seq };
	switch (event.type) {
		case "snapshot":
			return fromSnapshot(state, event.payload);
		case "session.deleted":
			if (state.projectId !== event.target.projectId) return next;
			return { ...next, sessions: state.sessions.filter(entry => !sameSession(entry.key, event.payload.session)) };
		case "sessions":
			return { ...next, sessions: event.payload.sessions };
		case "resources":
			return {
				...next,
				resources: event.payload.resources,
				resourceNotice: event.payload.resourceNotice,
				resourcesEnabled: event.payload.tracesEnabled,
			};
		case "transcript.append": {
			if (state.session && !sameSession(state.session, event.payload.session)) return next;
			// A finalized message updates the streamed entry with the same id.
			return {
				...next,
				transcript: mergeEntries(
					state.transcript,
					event.payload.entries.map(entry => ({ ...entry, streaming: false })),
				),
			};
		}
		case "transcript.remove": {
			if (state.session && !sameSession(state.session, event.payload.session)) return next;
			const removed = new Set(event.payload.entryIds);
			return {
				...next,
				transcript: state.transcript.filter(entry => !removed.has(entry.id)),
			};
		}
		case "transcript.delta": {
			if (state.session && !sameSession(state.session, event.payload.session)) return next;
			return {
				...next,
				transcript: mergeEntries(
					state.transcript,
					event.payload.entries.map(entry => ({ ...entry, streaming: entry.role === "assistant" })),
				),
			};
		}
		case "transcript.replace":
			if (state.runtime && !sameSession(state.runtime.session, event.payload.session)) return next;
			return {
				...next,
				session: event.payload.session,
				transcript: event.payload.entries,
			};
		case "runtime": {
			const changed = state.session !== undefined && !sameSession(state.session, event.payload.session);
			return {
				...next,
				runtime: event.payload,
				session: event.payload.session,
				...(event.payload.modelAccess ? { modelAccess: event.payload.modelAccess } : {}),
				...(changed ? { transcript: [] } : {}),
			};
		}
		case "jobs": {
			const runtime = state.runtime;
			if (!runtime || event.target.projectId !== runtime.scope.projectId) return next;
			if (
				event.target.kind === "runtime" &&
				(event.target.generation !== runtime.scope.generation || !sameSession(event.target, runtime.session))
			)
				return next;
			return { ...next, runtime: { ...runtime, jobs: event.payload.jobs } };
		}
		case "interaction": {
			const pending = state.pending.some(entry => entry.requestId === event.payload.requestId)
				? state.pending
				: [...state.pending, event.payload];
			return { ...next, pending };
		}
		case "interaction.settled":
			return {
				...next,
				pending: state.pending.filter(entry => entry.requestId !== event.payload.requestId),
			};
		case "project":
			if (state.project && event.payload.revision < state.project.revision) return next;
			return { ...next, project: event.payload, projectError: undefined };
		case "ui":
			return { ...next, ui: event.payload };
		case "notice":
			return notice(next, event.payload.level, event.payload.message);
		case "preset.switch":
			return { ...next, presetSwitch: event.payload };
		case "error":
			return notice(next, "error", event.payload.message);
	}
}

export function sameSession(left: SessionKey | undefined, right: SessionKey | undefined): boolean {
	return !!left && !!right && left.presetId === right.presetId && left.sessionId === right.sessionId;
}

export interface CommandContext {
	controllerId: string;
	commandId: string;
}

function meta(context: CommandContext): { v: typeof PROTOCOL_VERSION; controllerId: string; commandId: string } {
	return { v: PROTOCOL_VERSION, controllerId: context.controllerId, commandId: context.commandId };
}

/** The active runtime scope, or undefined when no session is bound yet. */
export function runtimeScope(state: WorkbenchState): RuntimeScope | undefined {
	return state.runtime?.scope;
}

export function submitCommand(
	state: WorkbenchState,
	text: string,
	context: CommandContext,
	delivery?: "steer",
	images?: ImageAttachmentWire[],
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	const slash = parseWorkbenchSlash(text);
	const hasImages = images !== undefined && images.length > 0;
	if (!scope || (!text.trim() && !hasImages) || (slash && slash.name !== "team")) return undefined;
	const command = {
		...meta(context),
		type: "chat.submit" as const,
		target: scope,
		text: text.trim() ? text : "[图片]",
		...(hasImages ? { images } : {}),
	};
	if (!delivery) return command;
	const steeringRunId = state.runtime?.steeringRunId;
	return steeringRunId ? { ...command, delivery, steeringRunId } : undefined;
}

export function removeQueuedCommand(
	state: WorkbenchState,
	queueId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !state.runtime?.queuedMessages?.some(item => item.id === queueId)) return;
	return { ...meta(context), type: "chat.queue.remove", target: scope, queueId };
}

/** Resume one stopped-but-undelivered message as a new submission. */
export function resumePausedCommand(
	state: WorkbenchState,
	pauseId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !state.runtime?.pausedMessages?.some(item => item.id === pauseId)) return;
	return { ...meta(context), type: "chat.paused.resume", target: scope, pauseId };
}

export function draftPausedCommand(
	state: WorkbenchState,
	pauseId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	const item = state.runtime?.pausedMessages?.find(entry => entry.id === pauseId);
	if (!scope || !item || item.imageCount) return;
	return {
		...meta(context),
		type: "chat.paused.draft",
		target: scope,
		pauseId,
		expectedRevision: state.ui?.revision ?? 0,
	};
}

/** Remove one paused message without sending it. */
export function discardPausedCommand(
	state: WorkbenchState,
	pauseId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !state.runtime?.pausedMessages?.some(item => item.id === pauseId)) return;
	return { ...meta(context), type: "chat.paused.discard", target: scope, pauseId };
}

export function stopCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "chat.stop", target: scope };
}

/**
 * Retry/continue the last failed or stopped turn; only sent after an explicit
 * click. `replayCallIds` is present only after the user separately confirmed
 * the exact tool calls shown in the replay plan.
 */
export function retryCommand(
	state: WorkbenchState,
	context: CommandContext,
	recoveryId?: string,
	replayCallIds?: readonly string[],
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return {
		...meta(context),
		type: "chat.retry",
		target: scope,
		recoveryId,
		...(replayCallIds?.length ? { replay: { callIds: [...replayCallIds] } } : {}),
	};
}

/** Ask the runtime for the exact tool batch it would replay for this failure. */
export function retryPlanCommand(
	state: WorkbenchState,
	context: CommandContext,
	recoveryId: string,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !recoveryId) return undefined;
	return { ...meta(context), type: "chat.retry.plan", target: scope, recoveryId };
}

/** Manually compact the active session through the existing session API. */
export function compactCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "chat.compact", target: scope };
}

export function dismissRecoveryCommand(
	state: WorkbenchState,
	recoveryId: string,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || !recoveryId) return undefined;
	return { ...meta(context), type: "chat.recovery.dismiss", target: scope, recoveryId };
}

export function goalCommand(
	state: WorkbenchState,
	action: "pause" | "resume" | "drop",
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: `goal.${action}` as "goal.pause" | "goal.resume" | "goal.drop", target: scope };
}

export function newSessionCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "sessions.new", target: { kind: "workspace", projectId: state.projectId } };
}

export function presetSelectCommand(
	state: WorkbenchState,
	presetId: string,
	context: CommandContext,
	sessionId?: string,
): GuiCommand | undefined {
	if (!state.projectId || !presetId) return undefined;
	return {
		...meta(context),
		type: "presets.select",
		target: { kind: "workspace", projectId: state.projectId },
		presetId,
		...(sessionId ? { sessionId } : {}),
	};
}

export function activateSessionCommand(
	state: WorkbenchState,
	key: SessionKey,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "sessions.activate",
		target: { kind: "workspace", projectId: state.projectId },
		session: { presetId: key.presetId, sessionId: key.sessionId },
	};
}

export function organizeSessionCommand(
	state: WorkbenchState,
	session: SessionKey,
	action: SessionOrganizationAction,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	if (action.kind === "delete" && sameSession(state.session, session) && state.runtime?.pausedMessages?.length)
		return undefined;
	return {
		...meta(context),
		type: "sessions.organize",
		target: { kind: "workspace", projectId: state.projectId },
		session,
		action,
	};
}

export function readSessionCommand(
	state: WorkbenchState,
	key: SessionKey,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "sessions.read",
		target: { kind: "workspace", projectId: state.projectId },
		session: key,
	};
}

export function setPlanCommand(state: WorkbenchState, plan: boolean, context: CommandContext): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "mode.setPlan", target: scope, plan };
}

export function setCodeModeCommand(
	state: WorkbenchState,
	mode: CodeMode,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope || state.runtime?.codeMode === undefined) return undefined;
	return { ...meta(context), type: "mode.setCode", target: scope, mode };
}

export function setPermissionsCommand(
	state: WorkbenchState,
	mode: ApprovalMode,
	context: CommandContext,
	confirmed = false,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "permissions.set", target: scope, mode, ...(confirmed ? { confirmed: true } : {}) };
}

export function selectModelCommand(
	state: WorkbenchState,
	model: ModelSelection,
	context: CommandContext,
): GuiCommand | undefined {
	const scope = runtimeScope(state);
	if (!scope) return undefined;
	return { ...meta(context), type: "model.select", target: scope, model };
}

export function jobsOf(state: WorkbenchState): JobSummary[] {
	return state.runtime?.jobs ?? [];
}

export function runtimePending(state: WorkbenchState): WorkbenchState["pending"] {
	const scope = state.runtime?.scope;
	if (!scope) return [];
	return state.pending.filter(
		item =>
			item.scope.generation === scope.generation &&
			item.scope.projectId === scope.projectId &&
			sameSession(item.scope, scope),
	);
}

export function isRunning(state: WorkbenchState): boolean {
	return state.runtime?.status === "running";
}

export function activeSession(state: WorkbenchState): SessionSummary | undefined {
	return state.sessions.find(session => state.session && sameSession(session.key, state.session) && session.active);
}

/** Browser answers travel as `answer` frames bound to the runtime scope they answer. */
export function answerFor(
	scope: RuntimeScope,
	requestId: string,
	answer: GuiInteractionAnswer,
): Record<string, unknown> {
	return { type: "answer", requestId, scope, answer };
}

export function projectReadCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "project.read", target: { kind: "workspace", projectId: state.projectId } };
}

export function uiReadCommand(state: WorkbenchState, context: CommandContext): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return { ...meta(context), type: "ui.read", target: { kind: "workspace", projectId: state.projectId } };
}

export function projectApplyCommand(
	state: WorkbenchState,
	command: ProjectApplyCommandWire,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId || !state.project) return undefined;
	return {
		...meta(context),
		type: "project.apply",
		target: { kind: "workspace", projectId: state.projectId },
		expectedRevision: state.project.revision,
		command,
	};
}

export function uiSaveCommand(
	state: WorkbenchState,
	update: UiStateUpdateWire,
	context: CommandContext,
): GuiCommand | undefined {
	if (!state.projectId) return undefined;
	return {
		...meta(context),
		type: "ui.save",
		target: { kind: "workspace", projectId: state.projectId },
		expectedRevision: state.ui?.revision ?? 0,
		update,
	};
}

export interface ProjectProgress {
	total: number;
	done: number;
	focused: number;
	waiting: number;
	waitingKinds: string[];
}

export function taskNeedsAttention(task: ProjectTaskWire): boolean {
	if (task.stage === "done" || task.cancelled || task.archivedAt !== undefined) return false;
	return task.stage === "review" || (task.waiting !== undefined && task.waiting.kind !== "dependency");
}

/** Archived and cancelled work never inflates the daily progress contract. */
export function projectProgress(project: ProjectSnapshotWire | undefined): ProjectProgress {
	if (!project) return { total: 0, done: 0, focused: 0, waiting: 0, waitingKinds: [] };
	const active = project.tasks.filter(task => !task.cancelled && task.archivedAt === undefined);
	const waiting = active.filter(taskNeedsAttention);
	return {
		total: active.length,
		done: active.filter(task => task.stage === "done").length,
		focused: active.filter(task => task.focused && task.stage !== "done").length,
		waiting: waiting.length,
		waitingKinds: [
			...new Set(
				waiting.flatMap(task =>
					task.waiting && task.waiting.kind !== "dependency" ? [task.waiting.kind] : [],
				),
			),
		],
	};
}

/** Focused tasks come first; done/cancelled work is folded after active/review/queued work. */
export function orderedProjectTasks(project: ProjectSnapshotWire | undefined): ProjectTaskWire[] {
	if (!project) return [];
	const rank: Record<ProjectTaskWire["stage"], number> = { active: 0, review: 1, queued: 2, done: 3 };
	const closed = (task: ProjectTaskWire) => task.stage === "done" || task.cancelled !== undefined;
	return project.tasks
		.filter(task => task.archivedAt === undefined)
		.sort((left, right) => {
			if (closed(left) !== closed(right)) return closed(left) ? 1 : -1;
			if (left.focused !== right.focused) return left.focused ? -1 : 1;
			if (rank[left.stage] !== rank[right.stage]) return rank[left.stage] - rank[right.stage];
			return right.updatedAt - left.updatedAt;
		});
}

export function mainDraftKey(session: SessionKey, channelId = "main"): DraftKeyWire {
	return { presetId: session.presetId, sessionId: session.sessionId, channelId };
}

export function draftFor(state: WorkbenchState, key: DraftKeyWire | undefined): string | undefined {
	if (!key || !state.ui) return undefined;
	return state.ui.drafts.find(
		entry =>
			entry.key.presetId === key.presetId &&
			entry.key.sessionId === key.sessionId &&
			entry.key.channelId === key.channelId,
	)?.text;
}
