import {
	previewLocalPage,
	renderTerminal,
	terminalInputState,
	type TerminalReview,
	type TerminalState,
} from "./user-terminal";
import { renderPlanReview, type PlanReview } from "./plan-review";
import {
	MAX_CHAT_MESSAGE_CHARS,
	APPROVAL_DURATION_LABELS,
	APPROVAL_KIND_LABELS,
	APPROVAL_RISK_LABELS,
	approvalModeLabel,
	CHAT_SOULS,
	SIDE_CHAT_DISPATCH,
	formatApprovalTimeout,
	fullAccessConfirmation,
	isChatSoul,
	latestRecoveryEntry,
	MAX_APPROVAL_REASON_CHARS,
	MAX_PERSONAL_MEMORY_CHARS,
	MAX_PROJECT_MEMORY_CHARS,
	MAX_SESSION_TITLE_CHARS,
	PERSONAL_MEMORY_KINDS,
	PROJECT_MEMORY_MODES,
	PRESET_SWITCH_LIFETIME,
	formatAuthorizationLayers,
	formatPresetCapabilities,
	formatProjectRules,
	resourceStateLabel,
	runInputHint,
} from "@z9t/workflow-ui-protocol";
import type {
	ApprovalSummary,
	AttachmentImageWire,
	ChangesPreviewWire,
	ChangesRestoreWire,
	ChangesViewWire,
	ChatSoul,
	CommandResult,
	DraftKeyWire,
	FileApprovalPreview,
	GuiCommand,
	GuiInteractionAnswer,
	ImageAttachmentWire,
	JobSummary,
	ModelAccessWire,
	ModelLoginView,
	ModelSelection,
	ModelSummaryWire,
	PersonalMemoryKind,
	PersonalMemoryView,
	PresetSwitchProgressWire,
	ProjectApplyCommandWire,
	ProjectFragmentWire,
	ProjectMemoryCommand,
	ProjectMemoryEntry,
	ProjectMemoryMode,
	ProjectMemorySnapshot,
	ProjectTaskWire,
	ResearchSourceDetailWire,
	ResearchSourceListWire,
	ResourceSummary,
	RetryPlanWire,
	RuntimeScope,
	RuntimeUsageSnapshot,
	SessionKey,
	SessionOrganizationAction,
	SessionSearchHit,
	SessionSearchPage,
	TranscriptMatch,
	UiMode,
	SideChatGroupWire,
	SideChatHistoryWire,
	SideChatRecordWire,
	SideChatReplyWire,
	SideChatWorkWire,
	TraceCompareWire,
	TraceDetailWire,
	TraceSummaryWire,
	TranscriptEntry,
	TranscriptEntryText,
	TranscriptPage,
	WorkbenchSettingsValues,
	WorkbenchSettingsWire,
	WorkspaceBrowseWire,
} from "@z9t/workflow-ui-protocol";
import {
	activateSessionCommand,
	addNotice,
	applyEvent,
	answerFor,
	compactCommand,
	discardPausedCommand,
	draftPausedCommand,
	dismissRecoveryCommand,
	clearVisibleNotices,
	dismissNotice,
	draftFor,
	goalCommand,
	initialState,
	isRunning,
	mainDraftKey,
	newSessionCommand,
	noticeHistory,
	noticeScope,
	noticeScopeKey,
	organizeSessionCommand,
	orderedProjectTasks,
	presetSelectCommand,
	projectApplyCommand,
	projectProgress,
	projectReadCommand,
	readSessionCommand,
	removeQueuedCommand,
	resumePausedCommand,
	retryCommand,
	retryPlanCommand,
	runtimePending,
	sameSession,
	selectModelCommand,
	setPermissionsCommand,
	setCodeModeCommand,
	setPlanCommand,
	stopCommand,
	submitCommand,
	uiReadCommand,
	uiSaveCommand,
	visibleNotices,
	type Notice,
	type WorkbenchState,
} from "./state";
import {
	failureKindLabel,
	failureNextSteps,
	promptForRecovery,
	recoveryCanRequestReplay,
	recoveryDiagnostic,
	recoveryNeedsConfirmation,
	recoveryPromptTruncated,
	recoveryReplayPlan,
	recoveryRetryNotice,
} from "./failure-recovery";
import {
	restoreSavedNavigation,
	searchEnterAction,
	searchHitIndex,
	sessionBadge,
	skillOptions,
	taskActionBlockReason,
	taskBackRoute,
	taskDetailRoute,
	taskListRoute,
	tasksForSession,
	type TaskBackFocus,
	type TaskPageView,
	type WorkbenchRoute,
} from "./navigation";
import {
	acceptDraftUiRevision,
	compositionTarget,
	decideDraftTakeover,
	draftKeyForSession,
	mainDraftEditAccess,
	parseStoredDraft,
	sameDraftKey,
	serializeStoredDraft,
	syncDraftWithServer,
	type CompositionOwner,
	type DraftCheckpoint,
	type MainDraftEditDecision,
	type StoredDraft,
} from "./draft-ownership";
import { ProjectScopedForm } from "./project-scoped-form";
import { renderPreviewDraft } from "./preview-draft";
import { escapeHtml as esc, renderMarkdown, renderStreamingMarkdown } from "./markdown";
import { PausedEditor } from "./paused-editor";
import {
	ComposerReferences,
	type DraftReference,
	mentionRange,
	pathReference,
	quoteReference,
	referenceMenu,
	selectionIn,
	sessionReference,
} from "./composer-references";
import { showFirstLogin } from "./first-login";
import { openConnections } from "./connection-dialog";
import { ModelLoginPanel } from "./model-login-panel";
import { ModelPicker, modelSelectionKey, shortModelName, thinkingLabel } from "./model-picker";
import { accountScopeText, modelsSurvivingProviderLogout } from "./provider-catalog";
import {
	folderName,
	renderWorkspaceGroups,
	renderWorkspaceSwitcher,
	type WorkspaceSessionGroup,
} from "./workspace-switcher";
import { renderWorkspaceFiles, type WorkspaceFilePreviewView, type WorkspaceFilesView } from "./workspace-files";
import { type GitInspection, renderGitInspection, validGitBase } from "./git-review";
import { renderChangesPanel, type ChangesPanelState } from "./changes-panel";
import {
	composerAttachmentsSummary,
	composerImageAddError,
	formatAttachmentBytes,
	imageAttachmentWire,
	readComposerImage,
	supportsImageInput,
	type ComposerImage,
} from "./attachments";
import {
	COMPOSER_DRAFT_LIMIT_NOTE,
	ComposerAttachmentDraftStore,
	composerDraftKey,
	type ComposerAttachment,
} from "./composer-attachment-drafts";
import { parseWorkbenchSlash, slashSuggestions, WORKBENCH_COMMANDS, type WorkbenchCommand } from "./slash-commands";
import { HistoryImageStore } from "./image-cache";
import { renderSessionStart, sessionStarters, sideChatExplanation } from "./onboarding";
import { backdropTarget, choosePanelLayout, chooseTaskLayout, type PanelLayout } from "./layout";
import { renderPanelDisclosure, renderPanelHeader, renderPanelShell, type WorkbenchPanelHeader } from "./panel-shell";
import {
	renderTaskPanel,
	renderTaskPanelHeading,
	taskChipId,
	taskEditTriggerId,
	implementationSession,
	taskLabel,
	taskSessionTitle,
	taskStartScopeKey,
	taskStatusLabel,
	taskStatusTooltip,
	waitingLabels,
	type TaskDraftAvailability,
	type TaskForm,
	type TaskViewInput,
} from "./task-view";
import { renderTranscript } from "./transcript-tools";
import {
	TaskDraftBook,
	sameTaskDraftScope,
	taskDraftChoiceLabels,
	taskDraftSubmitAccess,
	type TaskDraftRecord,
	type TaskDraftScopeKey,
	type TaskDraftVersion,
} from "./task-draft";
import {
	clearIntelligentUiAnswerCache,
	forgetIntelligentUiAnswer,
	hasCardMarker,
	intelligentUiKeyPrefix,
	pruneIntelligentUiAnswerCache,
	renderAssistantAnswer,
	type AnswerRenderOptions,
	type MountBlock,
} from "./intelligent-ui/answer";
import { patchAnswerEntry } from "./intelligent-ui/patch";
import {
	captureIntelligentUiFocus,
	confirmedCardStates,
	disposeIntelligentUiWithin,
	hydrateIntelligentUi,
	IntelligentUiStore,
	isIntelligentUiInteracting,
	reconcileConfirmedCardStates,
	restoreIntelligentUiFocus,
} from "./intelligent-ui/runtime";

type PanelId =
	| "project"
	| "memory"
	| "sidechat"
	| "trace"
	| "runtime"
	| "jobs"
	| "workspaces"
	| "files"
	| "changes"
	| "sources";

interface TaskReadingPosition {
	projectId?: string;
	taskId?: string;
	page: TaskPageView;
	filter?: string;
	sourceSession?: SessionKey;
	sourceId?: string;
	scrollTop: number;
	triggerId: string;
}

type SideChatItem =
	| { role: "user" | "assistant"; text: string; historyOnly?: boolean }
	| { role: "work"; work: SideChatWorkWire };

interface SideChatView {
	allowDispatch?: boolean;
	draft: string;
	items: SideChatItem[];
	error?: string;
	soul?: ChatSoul;
	soulWrite?: { pending: boolean };
	soulError?: string;
	/** Persisted turns for this group; `items` mirrors them plus work receipts. */
	records?: SideChatRecordWire[];
	/** Leading records excluded by a context reset. */
	excludedRecords?: number;
	historyKey?: string;
	historyState?: "loading" | "ready" | "failed";
	historyError?: string;
	contextPending?: boolean;
	/** Bumped by submit/context changes so an older history read cannot land late. */
	historyToken?: number;
}

interface SideChatPoll {
	key: string;
	scope: RuntimeScope;
	channelId: string;
	view: SideChatView;
	timer?: Timer;
	reading?: boolean;
}

/**
 * A local draft that diverged from the server draft when another window last
 * saved. Both texts stay available until the user picks one or archives one.
 */
interface DraftConflict {
	key: DraftKeyWire;
	projectId: string | undefined;
	localText: string;
	serverText: string;
	serverRevision: number;
	baseText: string;
	baseRevision: number;
}

/** Result of re-reading the server draft after a stale save. */
type DraftRefreshOutcome = "unchanged" | "resolved" | "conflict" | "failed";

const root = document.getElementById("app");
if (!root) throw new Error("缺少 #app 容器");
const controllerId = crypto.randomUUID();
const appRoot: HTMLElement = root;
const permissionNotice = document.getElementById("permission-notice")!;
const terminalKeysKey = "z9t.workbench.terminalKeys";
let terminalKeys = false;
const themeKey = "z9t.workbench.theme";
const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)");
try {
	terminalKeys = window.localStorage?.getItem(terminalKeysKey) === "true";
	const saved = window.localStorage?.getItem(themeKey);
	if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
} catch {
	// The system theme still works if the browser blocks storage.
}

function isDarkTheme(): boolean {
	const theme = document.documentElement.dataset.theme;
	return theme === undefined ? systemDark?.matches === true : theme === "dark";
}

function toggleTheme(): void {
	const theme = isDarkTheme() ? "light" : "dark";
	document.documentElement.dataset.theme = theme;
	try {
		window.localStorage?.setItem(themeKey, theme);
	} catch {
		// Keep the selected theme in the current tab.
	}
	updateThemeButton();
}

function updateThemeButton(): void {
	document.getElementById("theme-toggle")?.toggleAttribute("selected", isDarkTheme());
}
let permissionNoticeTimer: number | undefined;
/** Pre-decision confirmation for switching to full access; nothing is sent while set. */
let permissionConfirm: { mode: "full"; busy?: boolean } | undefined;
let permissionChangePending = false;
/** Deny-with-reason drafts survive re-renders and are dropped when the request settles. */
const denyReasonDrafts = new Map<string, string>();
const denyReasonOpen = new Set<string>();

let state: WorkbenchState = initialState();
let socket: WebSocket | undefined;
/** Session credential used by the account-management HTTP endpoint. */
let sessionToken = "";
let draft = "";
let showArchivedSessions = false;
let sessionMenu: SessionKey | undefined;
let sessionForm: { kind: "rename"; title: string } | { kind: "delete" } | undefined;
let sessionOrganizationPending = false;
let slashHelpOpen = false;
let slashHidden = false;
let slashIndex = 0;
let submitPending:
	| {
			commandId: string;
			text: string;
			key: DraftKeyWire | undefined;
			projectId: string | undefined;
			imageIds?: string[];
			edited?: PausedEditor;
			/** Only an explicit task start may move this task to active. */
			taskId?: string;
	  }
	| undefined;
let modelChangePending = false;
let workspaceDirectoryView: WorkspaceBrowseWire | undefined;
let workspacePathInput = "";
let workspaceLoading = false;
let workspaceFeedback: string | undefined;
const openWorkspaceGroups = new Set<string>();
const workspaceSessionGroups = new Map<string, WorkspaceSessionGroup>();
let settings: WorkbenchSettingsWire | undefined;
let settingsDraft: WorkbenchSettingsValues | undefined;
let settingsBusy = false;
let settingsFeedback: { text: string; error?: boolean } | undefined;
const intelligentUiStore = new IntelligentUiStore();
// Only the current render owns these descriptors. Hydration consumes them
// synchronously, so even a large transcript needs no long-lived registry.
const intelligentUiBlocks = new Map<string, MountBlock>();
let intelligentUiDeferredRender = false;
let intelligentUiDeferredUrgency = "";
let intelligentUiFlushTimer: number | undefined;
let intelligentUiStopPending = false;

/** Display mode comes from the running worker; old workers omit it and keep card rendering. */
function intelligentUiDisplayMode(): "plain" | "auto" | "rich" {
	return state.runtime?.answerUi ?? "auto";
}

function answerUiModeLabel(mode: UiMode | undefined): string {
	switch (mode) {
		case "plain":
			return "纯文本（不生成卡片）";
		case "rich":
			return "丰富交互（有数据和交互时优先卡片）";
		default:
			return "自动（适合时使用卡片）";
	}
}

/** Permission requests, an active stop, control loss, disconnects and new error notices still render during card interaction. */
function intelligentUiUrgency(): string {
	const pending = state.pending.map(item => item.requestId).join(",");
	const errors = state.notices.filter(item => !item.dismissed && item.level === "error").length;
	// Completion (running -> idle) is not urgent: it can wait until the drag/edit ends.
	// A stop outcome is urgent even when the server reports running -> idle directly.
	const outcome =
		state.runtime?.outcome === "aborted" || state.runtime?.outcome === "interrupted" ? state.runtime.outcome : "";
	const stopping = intelligentUiStopPending
		? `stop-pending:${state.runtime?.status ?? "unknown"}`
		: state.runtime?.status === "stopping"
			? "stopping"
			: state.runtime?.stopUnconfirmed
				? `${outcome}-unconfirmed`
				: outcome;
	const connection = state.status === "open" ? "" : state.status;
	const readonly = control === false ? "readonly" : "";
	return `${pending}|${errors}|${stopping}|${connection}|${readonly}`;
}

function intelligentUiInteractionChanged(): void {
	if (!intelligentUiDeferredRender || isIntelligentUiInteracting() || intelligentUiFlushTimer !== undefined) return;
	// Let the current pointerup/click sequence finish on the still-attached card
	// before the deferred full render replaces the shell.
	intelligentUiFlushTimer = window.setTimeout(() => {
		intelligentUiFlushTimer = undefined;
		if (intelligentUiDeferredRender && !isIntelligentUiInteracting()) {
			intelligentUiDeferredRender = false;
			render();
		}
	}, 0);
}

function hydrateIntelligentUiRoot(root: ParentNode, pruneStore: boolean): void {
	hydrateIntelligentUi(root, {
		doc: document,
		store: intelligentUiStore,
		resolve: key => intelligentUiBlocks.get(key),
		plainMode: intelligentUiDisplayMode() === "plain",
		copyText: text => copyText(text),
		onInteractionChange: intelligentUiInteractionChanged,
		pruneStore,
	});
	intelligentUiBlocks.clear();
}
/** Capability preview selected from the preset dropdown but not yet switched. */
let presetPreview: string | undefined;
let accountConfirm:
	| {
			busy: boolean;
			provider: string;
			account?: string;
			accounts?: string[];
			credentialCount: number;
			modelKey: string;
			title: string;
	  }
	| undefined;
let accountFeedback: { text: string; error?: boolean } | undefined;
let refreshPending = false;
let providerLoginDialog: HTMLDialogElement | undefined;
let providerLoginPanel: ModelLoginPanel | undefined;
let filesView: WorkspaceFilesView = {};
let fileRequest = 0;
let changesPanel: ChangesPanelState = {};
let changesRequest = 0;
let changesPreviewRequest = 0;
let planReview: PlanReview | undefined;
let gitInspection: GitInspection = {};
let showGitDiff = false;
let fileReferenceMode = false;
const references = new ComposerReferences();
let checkingReferences = false;
let referenceIndex = 0;
let referenceHidden = false;
let composerAttachments: ComposerAttachment[] = [];
let composerAttachmentsDraftKey: string | undefined;
const composerAttachmentDrafts = new ComposerAttachmentDraftStore();
function currentComposerAttachmentKey(): string | undefined {
	return composerDraftKey(state.projectId, state.session);
}
function saveCurrentComposerAttachments(): void {
	if (composerAttachmentsDraftKey) composerAttachmentDrafts.setKey(composerAttachmentsDraftKey, composerAttachments);
}
function setComposerAttachments(attachments: ComposerAttachment[]): void {
	composerAttachments = attachments;
	saveCurrentComposerAttachments();
}
function syncComposerAttachments(): void {
	const nextKey = currentComposerAttachmentKey();
	if (nextKey === composerAttachmentsDraftKey) return;
	composerAttachmentsDraftKey = nextKey;
	composerAttachments = nextKey ? composerAttachmentDrafts.getKey(nextKey) : [];
}
function removeComposerAttachment(attachment: ComposerAttachment): boolean {
	const key = composerDraftKey(attachment.projectId, attachment.session);
	if (!key) return false;
	let removed = false;
	if (key === currentComposerAttachmentKey()) {
		const next = composerAttachments.filter(item => item.id !== attachment.id);
		if (next.length !== composerAttachments.length) {
			removed = true;
			if (composerAttachmentsDraftKey === key) setComposerAttachments(next);
			else {
				composerAttachments = next;
				composerAttachmentDrafts.removeAttachment(key, attachment);
			}
		}
	}
	return composerAttachmentDrafts.removeAttachment(key, attachment) || removed;
}
function clearSentComposerAttachments(projectId: string, session: SessionKey, imageIds: readonly string[]): void {
	const key = composerDraftKey(projectId, session);
	if (!key || !imageIds.length) return;
	if (key === currentComposerAttachmentKey() && key === composerAttachmentsDraftKey) {
		const sent = new Set(imageIds);
		setComposerAttachments(composerAttachments.filter(attachment => !sent.has(attachment.id)));
		return;
	}
	composerAttachmentDrafts.removeIds(key, imageIds);
}
function readyComposerImages(): ComposerImage[] {
	return composerAttachments.flatMap(attachment => (attachment.image ? [attachment.image] : []));
}
function pendingComposerImages(): number {
	return composerAttachments.reduce((count, attachment) => count + (attachment.image ? 0 : 1), 0);
}
let researchList: ResearchSourceListWire | undefined;
let researchDetail: ResearchSourceDetailWire | undefined;
let researchLoading = false;
let researchError: string | undefined;
let researchRequest = 0;
const historyImages = new HistoryImageStore(32 * 1024 * 1024);
// Receipts belong to one project/session. Losing a second receipt in a
// different session must not release the first one.
const unconfirmedSubmits = new Map<string, string>();

function unconfirmedSubmit(): string | undefined {
	return draftKey ? unconfirmedSubmits.get(draftStorageKey(draftKey, draftProjectId)) : undefined;
}
let readerCommand: string | undefined;
let reconnectAttempts = 0;
let commandSeq = 0;
let control: boolean | undefined;
/** Control-lease nonce from the latest hello; required for account mutations. */
let controlToken = "";
let activePanel: PanelId | undefined;
let sidebarOpen = false;
let moreNavigationOpen = false;
let panelOpener: string | undefined;
let panelDetailOpener: string | undefined;
const panelListScroll = new Map<string, number>();
const panelDisclosures = new Map<string, boolean>();
let previewOpener: string | undefined;
/** Ordinary panels dock beside the chat only while the chat keeps a usable width. */
let panelLayout: PanelLayout = "none";
let noticeHistoryOpen = false;
let usageExpanded = false;
let sideChannelId = "main";
let sideNewChannelOpen = false;
let sideNewChannelDraft = "";
/** Groups with persisted records in the current project/preset/session. */
let sideGroups: SideChatGroupWire[] = [];
let sideGroupsScope: string | undefined;
let sideHistoryRequest = 0;
const sideChats = new Map<string, SideChatView>();
let sideRequest: { scope: RuntimeScope; channelId: string; view: SideChatView; stopping: boolean } | undefined;
let sidePoll: SideChatPoll | undefined;
let mainSelection: readonly [number, number] | undefined;
const answerDrafts = new Map<string, string>();
/** Request ids whose answer frame is in flight; a second click/Enter must not resend it. */
const submittingAnswers = new Set<string>();
/** The approval card currently shown as a full-screen detail, if any. */
let approvalExpanded: string | undefined;
let terminalView: TerminalState = {};
let jobLog: { id: string; text?: string; truncated?: boolean; loading: boolean; error?: string } | undefined;
const stoppingJobs = new Set<string>();
let hasNewMessages = false;
let replyClock: Timer | undefined;
let traceList: TraceSummaryWire[] = [];
let traceDetail: TraceDetailWire | undefined;
let traceCompareResult: TraceCompareWire | undefined;
let compareSelection: string[] = [];
/** Monotonic token: every project/preset/session/generation/epoch change invalidates late replies. */
let traceScopeToken = 0;
let traceListRequest = 0;
let traceDetailRequest = 0;
let traceCompareRequest = 0;
let traceListLoading = false;
let traceTogglePending: { enabled: boolean } | undefined;
/** The privacy confirmation is open; enabling is not sent until it is accepted. */
let traceConsent = false;
const TRACE_DETAIL_CHAR_LIMIT = 20_000;
let draftKey: DraftKeyWire | undefined;
let draftProjectId: string | undefined;
let draftBase = "";
let draftBaseRevision = 0;
let draftDirty = false;
let draftStatus: "idle" | "saving" | "saved" | "failed" = "idle";
let draftTimer: Timer | undefined;
let draftSave: Promise<boolean> | undefined;
let draftSavingText: string | undefined;
let draftSavingKey: DraftKeyWire | undefined;
let draftConflictRead: Promise<DraftRefreshOutcome> | undefined;
let draftConflictReadKey: DraftKeyWire | undefined;
let draftNeedsServer = false;
let draftConflict: DraftConflict | undefined;
let heldControl = false;
let compositionOwner: CompositionOwner | undefined;
const unsavedDrafts = new Map<string, StoredDraft>();
let projectReader: string | undefined;
let uiReader: string | undefined;
let workspaceRefreshNeeded = false;
let composing = false;
let renderPending = false;
let previewSession: SessionKey | undefined;
const previewSaves = new Set<string>();
let previewFeedback: { key: string; message: string } | undefined;
let previewPage: TranscriptPage | undefined;
let previewTitle: string | undefined;
let navigationVersion = 0;
let switchingSession = false;
/** Draft target of the in-flight switch; only that recipient may apply a queued task brief. */
let sessionSwitchTargetKey: DraftKeyWire | undefined;
/** Pre-switch summary; non-empty `risks` requires the explicit confirm step. */
let presetSwitchReview:
	| {
			presetId: string;
			label: string;
			previousPresetId?: string;
			previousSessionId?: string;
			targetSessionId?: string;
			permissions: string;
			risks: string[];
			key?: SessionKey;
			onSwitched?: () => void;
	  }
	| undefined;
/**
 * A preset switch whose command result never arrived. Retrying before the
 * actual worker state is reconciled could activate a second time.
 */
let presetSwitchUnknown:
	| { presetId: string; previousPresetId?: string; previousSessionId?: string }
	| undefined;
let presetSwitchChecking = false;
let taskStartPending = false;
const unlinkedTaskSessions = new Map<string, SessionKey>();
const unclearTaskStarts = new Set<string>();
let selectedTask: string | undefined;
let taskDetailTrigger: string | undefined;
let taskRouteNotice: string | undefined;
let taskFilter = "all";
let restoredViewKey: string | undefined;
const projectScroll = new Map<string, number>();
const taskPaneScroll = new Map<string, number>();
const expandedTaskGroups = new Set<string>();
let showArchivedTasks = false;
/** Prepared task drafts wait for their session to become active; text is never sent. */
interface PreparedTaskDraft {
	projectId: string;
	taskId: string;
	key: DraftKeyWire;
	text: string;
	version: TaskDraftVersion;
}
const pendingTaskDrafts = new Map<string, PreparedTaskDraft>();
/** Per-task page copies. Extra versions hold unrelated server edits without displacing either original. */
const taskDraftCopies = new Map<string, Map<TaskDraftVersion, PreparedTaskDraft>>();
/** Explicit intent to start one task with the prepared brief in one draft key. */
interface TaskStartIntent {
	projectId: string;
	taskId: string;
	key: DraftKeyWire;
	/** The task-brief heading that must still be in the submitted text. */
	briefMarker: string;
	briefStamp?:string;
}
const taskPreviews=new Map<string,{stamp:string;text:string;key:DraftKeyWire}>();
let taskStartIntent: TaskStartIntent | undefined;
/** Stage writes already in flight so duplicate receipts cannot activate twice. */

/** Which copy is currently in the editor for this task/session. */
let taskDraftVisible:
	| { projectId: string; taskId: string; key: DraftKeyWire; version: TaskDraftVersion }
	| undefined;
let taskDraftChoice:
	| {
			projectId: string;
			taskId: string;
			key: DraftKeyWire;
			/** The copy the switch button will load. */
			prepared: string;
			preparedVersion: TaskDraftVersion;
			preparedBase: string;
			preparedRevision: number;
			/** The copy currently in the editor. */
			existing: string;
			existingVersion: TaskDraftVersion;
			/** The server text this existing draft started from. */
			existingBase: string;
			existingRevision: number;
			preparedTitle: string;
			existingTitle: string;
			preparedAction: string;
			existingAction: string;
			/** Which copy auto-saves and which is only in this page. */
			note: string;
	  }
	| undefined;
const taskForms = new ProjectScopedForm<TaskForm>();
let taskEdits = new TaskDraftBook();
let projectSaving = false;
let projectFeedback: { text: string; error?: boolean } | undefined;
let memory: ProjectMemorySnapshot | undefined;
let memoryPending = false;
let memoryFeedback: { text: string; error?: boolean } | undefined;
let memoryDraft = "";
let memoryEditingId: string | undefined;
let memoryEditorOpen = false;
let memoryView: "project" | "personal" = "project";
let personalMemory: PersonalMemoryView | undefined;
let personalRequestId: string | undefined;
let personalFeedback: { text: string; error?: boolean } | undefined;
let personalConsentId: string | undefined;
const personalDrafts: Partial<Record<PersonalMemoryKind, { text: string; revision: string }>> = {};
let searchQuery = "";
let searchOpen = false;
let searchSession: SessionKey | undefined;
let searchResult: SessionSearchPage | undefined;
let searchError: string | undefined;
let searchLoading = false;
let searchVersion = 0;
let searchTimer: Timer | undefined;
let searchRequest: { id: string; more: boolean; query: string } | undefined;
/** Query whose hits are loaded into searchResult; used to reuse navigation. */
let searchResultQuery: string | undefined;
/** Zero-based index among loaded hits; -1 means the query has not been located yet. */
let searchIndex = -1;
/** Live-transcript reading position that closing search should restore. */
let searchOrigin: TranscriptScrollOrigin | undefined;
let pendingTranscriptRestore: TranscriptScrollOrigin | undefined;
let searchMoreJump: "keyboard" | "button" | undefined;
/** Highlight angle for an in-place hit in the live transcript. */
let liveSearchFocus: { entryId: string; start: number; end: number } | undefined;
interface TranscriptScrollOrigin {
	session: SessionKey;
	scrollTop: number;
	atBottom: boolean;
}
interface EntryRead {
	source: TranscriptEntry;
}
interface ExpandedEntryState extends EntryRead {
	offset: number;
	text: string;
	totalLength: number;
	complete: boolean;
	loading?: boolean;
}
/** Clipboard and download reads do not create a visible expansion. */
const liveTextReads = new Set<EntryRead>();
/** Full text loaded on demand for one entry, keyed by session, surface and entry id. */
const expandedEntries = new Map<string, ExpandedEntryState>();
/** Clears cached full text; a scope switch must never paint another session's text. */
function clearExpandedEntries(session?: SessionKey, surface?: EntrySurface): void {
	if (!session) {
		liveTextReads.clear();
		expandedEntries.clear();
		return;
	}
	if (surface !== "preview" && sameSession(session, state.session)) liveTextReads.clear();
	const prefix = entryPrefix(session, surface);
	for (const key of expandedEntries.keys()) if (key.startsWith(prefix)) expandedEntries.delete(key);
}
let expandedScopeProject: string | undefined;
let expandedScopeSession: string | undefined;
function syncExpandedScope(): void {
	const session = state.session ? `${state.session.presetId}\u0000${state.session.sessionId}` : undefined;
	if (state.projectId === expandedScopeProject && session === expandedScopeSession) return;
	clearExpandedEntries();
	clearIntelligentUiAnswerCache();
	expandedScopeProject = state.projectId;
	expandedScopeSession = session;
}
let skillIndex = 0;
let skillCursor = 0;
let skillHidden = false;
let skillExpanded = false;
let previewCommand:
	| {
			id: string;
			/** The project the read belongs to; a late result in another project is stale. */
			projectId: string;
			recoveryCheck?: string;
			submitCheck?: string;
			session: SessionKey;
			direction?: "older" | "newer";
			title?: string;
			returnToTask?: TaskReadingPosition;
	  }
	| undefined;
let taskReadingPosition: TaskReadingPosition | undefined;
let fragmentSelection: { sourceId: string; taskId: string } | undefined;
let fragmentBusy = false;
let fragmentFeedback: { text: string; error?: boolean } | undefined;
let compactPending = false;
let retryPending: string | undefined;
let recoveryConfirm: string | undefined;
/** Recovery whose runtime-supplied replay plan is open. */
let recoveryReplay: { recoveryId: string; calls: { callId: string; name: string }[] } | undefined;
/** Recovery currently asking the runtime for its exact replay plan. */
let recoveryReplayPending: string | undefined;
let goalActionPending: "pause" | "resume" | "drop" | undefined;
/** Failures whose history was checked before resending. */
const recoveryChecked = new Set<string>();
/** Local echo of chat.recovery.dismiss before the runtime snapshot catches up. */
const dismissedRecoveryLocal = new Set<string>();
const pendingResults = new Map<string, (result: CommandResult | undefined) => void>();
const WORKBENCH_TITLE = "z9t · 本地工作台";
const modelPicker = new ModelPicker(model => void chooseModel(model));
let pickModelAfterLogin = false;
let firstLoginVisible = false;

function nextCommandId(): string {
	return `web-${++commandSeq}`;
}

function context(): { controllerId: string; commandId: string } {
	return { controllerId, commandId: nextCommandId() };
}

function fatal(message: string): void {
	appRoot.innerHTML = `<div class="fatal"><h1>无法打开工作台</h1><p>${esc(message)}</p><p class="hint">确认 <code>bun run z9t --gui</code> 正在运行，并刷新此页面。</p></div>`;
}

let replay: { through: number; timer: Timer } | undefined;

function finishReplay(): void {
	if (!replay) return;
	clearTimeout(replay.timer);
	replay = undefined;
}

function requestReplay(seq: number): void {
	const current = socket;
	if (!current || current.readyState !== WebSocket.OPEN) return;
	if (replay) {
		replay.through = Math.max(replay.through, seq);
		return;
	}
	replay = { through: seq, timer: setTimeout(() => current.close(4000, "事件恢复超时"), 5_000) };
	try {
		current.send(JSON.stringify({ type: "resume", epoch: state.epoch ?? "", cursor: state.cursor }));
	} catch {
		current.close(4000, "事件恢复失败");
	}
	render();
}

async function connect(): Promise<void> {
	state = { ...state, status: "connecting" };
	render();
	let token: string;
	try {
		const response = await fetch("/api/session", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ mode: "local" }),
		});
		if (!response.ok) throw new Error(`无法建立本地连接（HTTP ${response.status}）`);
		const bootstrap = (await response.json()) as { token: string; modelLoginRequired?: boolean };
		token = bootstrap.token;
		sessionToken = token;
		if (bootstrap.modelLoginRequired) {
			firstLoginVisible = true;
			showFirstLogin(appRoot, token, () => {
				firstLoginVisible = false;
				pickModelAfterLogin = true;
				void connect();
			});
			return;
		}
	} catch (error) {
		if (!reconnectAttempts) {
			fatal(error instanceof Error ? error.message : String(error));
			return;
		}
		state = { ...state, status: "closed" };
		render();
		scheduleReconnect();
		return;
	}
	const resume = state.epoch ? `?epoch=${encodeURIComponent(state.epoch)}&cursor=${state.cursor}` : "";
	const current = new WebSocket(`ws://${location.host}/ws${resume}`, ["gui.v1", token]);
	socket = current;
	current.onopen = () => {
		reconnectAttempts = 0;
	};
	current.onmessage = message => {
		if (socket === current) receive(message.data);
	};
	current.onerror = () => {
		// onclose handles reconnect; an error before that has no extra state.
	};
	current.onclose = () => {
		if (socket !== current) return;
		finishReplay();
		clearPermissionNotice();
		if (taskEdits.currentKey) taskEdits.takeover(taskEdits.currentKey);
		control = undefined;
		traceConsent = false;
		delete appRoot.dataset.readonly;
		for (const resolve of pendingResults.values()) resolve(undefined);
		pendingResults.clear();
		state = { ...state, status: "closed" };
		const lostSubmitReceipt = submitPending !== undefined;
		if (submitPending?.key)
			unconfirmedSubmits.set(draftStorageKey(submitPending.key, submitPending.projectId), submitPending.commandId);
		if (submitPending?.edited) submitPending.edited.busy = undefined;
		submitPending = undefined;
		taskStartIntent = undefined;
		previewCommand = undefined;
		searchRequest = undefined;
		presetSwitchChecking = false;
		if (searchLoading) searchError = "连接已断开，请重新搜索";
		searchLoading = false;
		if (lostSubmitReceipt)
			pushNotice("warning", "发送结果未确认，草稿已保留。请先查看会话历史，再决定是否重新发送。");
		else render();
		scheduleReconnect();
	};
}

function scheduleReconnect(): void {
	reconnectAttempts++;
	const delay = Math.min(5_000, 400 * 2 ** Math.min(reconnectAttempts, 5));
	setTimeout(() => void connect(), delay);
}

function receive(raw: unknown): void {
	let frame: Record<string, unknown>;
	try {
		frame = JSON.parse(typeof raw === "string" ? raw : String(raw)) as Record<string, unknown>;
	} catch {
		return;
	}
	if (frame.type === "event") {
		const event = frame.event as Parameters<typeof applyEvent>[1];
		if (event.type !== "snapshot" && (event.serverEpoch !== state.epoch || event.seq > state.cursor + 1)) {
			requestReplay(event.seq);
			return;
		}
		const eventType = event.type;
		const previousState = state;
		const next = applyEvent(state, event);
		if (terminalView.confirm && !matchesTerminalReview(terminalView.confirm, next)) terminalView.confirm = undefined;
		const changed = next !== state;
		const projectChanged = next.projectId !== state.projectId;
		const becameIdle = state.runtime?.status !== "idle" && next.runtime?.status === "idle";
		const modelChanged = modelSelectionKey(next.runtime?.model) !== modelSelectionKey(state.runtime?.model);
		if (accountConfirm && (modelChanged || next.modelAccess?.key !== state.modelAccess?.key)) {
			accountConfirm = undefined;
			accountFeedback = { text: "模型连接或预设已变化，退出确认已取消。", error: true };
		}
		if (
			next.runtime?.scope.generation !== state.runtime?.scope.generation ||
			next.projectId !== state.projectId ||
			next.epoch !== state.epoch ||
			next.runtime?.scope.sessionId !== state.runtime?.scope.sessionId ||
			next.runtime?.scope.presetId !== state.runtime?.scope.presetId
		) {
			const previousKey = currentComposerAttachmentKey();
			const nextKey = composerDraftKey(next.projectId, next.session);
			const fork =
				pendingForkEditor &&
				pendingForkEditor.projectId === next.projectId &&
				sameSession(pendingForkEditor.destination, next.session);
			if (pausedEditor && previousKey && (!pausedEditor.busy || pausedEditor.busy === "attaching")) {
				localMessageEdits.set(previousKey, pausedEditor);
			}
			pausedEditor = fork ? pendingForkEditor?.editor : nextKey ? localMessageEdits.get(nextKey) : undefined;
			if (nextKey) localMessageEdits.delete(nextKey);
			pendingForkEditor = undefined;
			planReview = undefined;
			terminalView = {};
			document.getElementById("local-preview")?.remove();
			gitInspection = {};
			showGitDiff = false;
		}
		const memoryContextChanged =
			next.runtime?.scope.generation !== state.runtime?.scope.generation ||
			next.projectId !== state.projectId ||
			next.runtime?.scope.presetId !== state.runtime?.scope.presetId ||
			next.epoch !== state.epoch;
		const recovered = !!replay && changed && (event.type === "snapshot" || next.cursor >= replay.through);
		if (recovered) finishReplay();
		const transcriptChanged = next.transcript !== previousState.transcript;
		if (previousState.session) {
			const sameScope = !memoryContextChanged && sameSession(previousState.session, next.session);
			if (transcriptChanged) {
				const incoming = new Map(sameScope ? next.transcript.map(entry => [entry.id, entry]) : []);
				// Check the displayed text before dropping any expanded suffix.
				invalidateWithdrawnCards(previousState, incoming);
				if (sameScope && (expandedEntries.size || liveTextReads.size))
					pruneLiveExpansions(previousState.session, incoming);
			}
			if (!sameScope) clearExpandedEntries(previousState.session, "main");
		}
		const traceScopeChanged = traceScopeKey(next) !== traceScopeKey(state);
		if (next.runtime?.scope.generation !== state.runtime?.scope.generation || next.epoch !== state.epoch) {
			clearPermissionNotice();
			// A confirmation belongs to the runtime it described.
			permissionConfirm = undefined;
			presetPreview = undefined;
			if (searchSession && !sameSession(searchSession, next.session)) closeSearch();
			jobLog = undefined;
			stoppingJobs.clear();
			hasNewMessages = false;
			if (activePanel === "jobs") activePanel = undefined;
			// File records belong to the runtime/session that produced them.
			changesPanel = {};
			changesRequest++;
			changesPreviewRequest++;
		}
		if (memoryContextChanged) {
			// Sources and image bytes belong to the active runtime session; a switch
			// must never leave the previous session's records addressable in the page.
			researchList = undefined;
			researchDetail = undefined;
			researchError = undefined;
			researchRequest++;
			researchLoading = false;
			historyImages.clear();
		}
		if (next.projectId !== state.projectId) {
			// The draft storage key embeds the project id; retain the outgoing
			// project's unsaved text before state switches to the new workspace.
			if (draftDirty && draftKey) cacheDraft(draftKey, draft);
			projectFeedback = undefined;
			if (state.projectId) {
				// Attachment drafts are keyed by projectId and stay in the bounded
				// in-memory store, so returning to the project restores them.
				closePreview();
				closeSearch();
				activePanel = undefined;
				sidebarOpen = false;
				selectedTask = undefined;
				taskDetailTrigger = undefined;
				taskRouteNotice = undefined;
				taskFilter = "all";
				taskReadingPosition = undefined;
				expandedTaskGroups.clear();
				projectScroll.clear();
	taskPaneScroll.clear();
				showArchivedTasks = false;
				restoredViewKey = undefined;
				panelOpener = undefined;
				panelDetailOpener = undefined;
				previewOpener = undefined;
				sessionMenu = undefined;
				sessionForm = undefined;
				projectReader = undefined;
				uiReader = undefined;
				filesView = {};
				fileRequest++;
				changesPanel = {};
				changesRequest++;
				changesPreviewRequest++;
				openWorkspaceGroups.clear();
				workspaceSessionGroups.clear();
			}
			memory = undefined;
			memoryPending = false;
			memoryFeedback = undefined;
			memoryDraft = "";
			memoryEditingId = undefined;
			memoryEditorOpen = false;
			panelListScroll.clear();
			panelDisclosures.clear();
			panelDetailOpener = undefined;
			pendingTaskDrafts.clear();
			taskDraftCopies.clear();
		taskPreviews.clear();
			taskDraftChoice = undefined;
			taskDraftVisible = undefined;
			taskStartIntent = undefined;
			showArchivedTasks = false;
		}
		if (memoryContextChanged) {
			personalMemory = undefined;
			personalRequestId = undefined;
			personalFeedback = undefined;
			personalConsentId = undefined;
			if (next.runtime?.scope.presetId !== state.runtime?.scope.presetId && personalDrafts.soul)
				delete personalDrafts.soul;
		}
		// Closing a task cancels pending starts, while page copies survive a restore.
		const externallyClosed: string[] = [];
		if ((event.type === "project" || event.type === "snapshot") && state.project && next.project) {
			const previous = new Map(state.project.tasks.map(task => [task.id, task]));
			for (const task of next.project.tasks) {
				const before = previous.get(task.id);
				if (
					(task.cancelled !== undefined && before?.cancelled === undefined) ||
					(task.archivedAt !== undefined && before?.archivedAt === undefined)
				)
					externallyClosed.push(task.id);
			}
		}
		state = next;
		if (next.projectTasks !== previousState.projectTasks)
			applyProjectTasksChange(previousState.projectTasks, next.projectTasks);
		if ((event.type === "snapshot" || event.type === "ui" || event.type === "project") && canRead())
			restoreSavedWorkspaceView();
		if (changed && event.type === "session.deleted") {
			if (!forgetLocalSessionCopies(event.target.projectId, event.payload.session))
				pushNotice("warning", "会话已删除，但本标签页无法清理浏览器草稿。");
		}
		if (changed && event.type === "snapshot") {
			for (const key of event.payload.workspace.deletedSessions ?? [])
				forgetLocalSessionCopies(event.payload.workspace.projectId, key);
		}
		for (const taskId of externallyClosed) cancelPendingTaskDraft(taskId);
		if (taskStartIntent) {
			const bound = next.project?.tasks.find(task => task.id === taskStartIntent?.taskId);
			if (
				next.projectId !== taskStartIntent.projectId ||
				!bound ||
				!canPrepareForSession(bound,taskStartIntent.key) ||
				bound.cancelled ||
				bound.archivedAt !== undefined
			)
				taskStartIntent = undefined;
		}
		if (
			presetSwitchUnknown &&
			event.type === "preset.switch" &&
			(event.payload.phase === "ready" || event.payload.phase === "failed") &&
			event.payload.presetId === presetSwitchUnknown.presetId
		) {
			// The worker reported the outcome itself, so a late success/failure is
			// not a reason to retry an in-flight activation anymore.
			presetSwitchUnknown = undefined;
			presetSwitchChecking = false;
		} else if (presetSwitchUnknown && event.type === "snapshot") reconcilePresetSwitch();
		if (activePanel === "changes" && changesPanel.view === undefined && !changesPanel.loading) void loadChanges();
		if (traceScopeChanged) {
			resetTraceScope();
			// The panel may stay open across a session switch; its old list/detail
			// is gone, so fetch the new scope explicitly instead of showing A's.
			if (activePanel === "trace" && canSend()) void loadTraces();
		}
		if (memoryContextChanged && activePanel === "sources" && canRead()) void loadResearchList();
		if (projectChanged) {
			presetSwitchReview = undefined;
			presetSwitchUnknown = undefined;
			presetSwitchChecking = false;
			state = { ...state, presetSwitch: undefined };
			taskForms.switchProject(next.projectId);
		}
		if (!changed) return;
		if (eventType === "project" || eventType === "snapshot") refreshTaskForm();
		if (recovered && draftDirty && canSend()) resumeOwnDraftSafely();
		if (event.type === "interaction.settled") {
			answerDrafts.delete(event.payload.requestId);
			submittingAnswers.delete(event.payload.requestId);
			if (approvalExpanded === event.payload.requestId) approvalExpanded = undefined;
		}
		if (event.type === "snapshot") {
			const pendingIds = new Set(state.pending.map(item => item.requestId));
			for (const id of answerDrafts.keys()) if (!pendingIds.has(id)) answerDrafts.delete(id);
			for (const id of submittingAnswers) if (!pendingIds.has(id)) submittingAnswers.delete(id);
			if (approvalExpanded && !pendingIds.has(approvalExpanded)) approvalExpanded = undefined;
		}
		if (eventType === "snapshot") {
			workspaceRefreshNeeded = true;
			// A read-only tab still hydrates project, UI and transcript reads so
			// the visible history matches the project it is looking at.
			if (canRead()) hydrateSnapshot();
			if (activePanel === "memory" && canRead()) refreshMemoryPanel();
			syncDraftFromServer();
			if (draftDirty) noteServerDraftChange();
		}
		if (eventType === "runtime") {
			syncDraftFromServer();
			if (draftDirty) noteServerDraftChange();
			if (activePanel === "memory" && canRead()) {
				if (memoryView === "personal" && canSend() && (memoryContextChanged || modelChanged))
					void requestPersonalMemory();
				else if (becameIdle && memoryView !== "personal") void requestMemory();
			}
		}
		if (eventType === "ui") {
			// A previous controller's save can land after this tab took over. A
			// dirty draft must compare against the new server text instead of
			// ignoring the event and later overwriting it.
			if (draftDirty) noteServerDraftChange();
			else syncDraftFromServer();
		}
		if (!recovered && (event.type === "transcript.delta" || event.type === "transcript.append")) {
			if (!transcriptChanged) return;
			const sourceChanged = pausedEditor?.kind === "sent" && !pausedEditor.sourceMatches();
			if (!sourceChanged && renderLiveEntries(event.payload.entries)) return;
		}
		render();
		return;
	}
	if (frame.type === "hello") {
		state = { ...state, status: "open" };
		// A timer armed while read-only or before a takeover must not submit the
		// draft by itself; only an explicit post-takeover edit or choice may.
		if (draftTimer) {
			clearTimeout(draftTimer);
			draftTimer = undefined;
		}
		const gainedControl = frame.control !== false;
		const wasController = heldControl;
		const record = visibleFormDraft();
		if (record && !gainedControl) taskEdits.takeover(record.key);
		control = gainedControl;
		heldControl = gainedControl;
		controlToken = gainedControl && typeof frame.controlToken === "string" ? frame.controlToken : "";
		terminalView.confirm = undefined;
		// A fresh hello reopens the answer buttons. A frame already in flight is
		// still rejected by the server when this window no longer controls.
		submittingAnswers.clear();
		if (!gainedControl) {
			previewCommand = undefined;
			approvalExpanded = undefined;
			taskStartIntent = undefined;
			// A privacy decision belongs to the controller that opened it.
			traceConsent = false;
			// A confirmation describes the former controller's pending action;
			// it must not stay clickable and send a doomed permissions.set.
			permissionConfirm = undefined;
			// Account mutations follow the same lease; a former controller must
			// not keep a logout confirmation or login dialog alive.
			accountConfirm = undefined;
			if (providerLoginDialog) providerLoginDialog.close();
			appRoot.dataset.readonly = "1";
			// Keep the local edit for a later takeover, but never treat it as a
			// formal draft while another window owns the session.
			if (draftDirty && draftKey) {
				cacheDraft(draftKey, draft);
				pushNotice(
					"warning",
					"另一窗口已接管控制；本页转为只读，未保存的草稿仅保留在本标签页，尚未写入服务器。",
				);
			} else if (wasController) {
				pushNotice(
					"warning",
					"另一窗口已接管控制；本页转为只读。历史、搜索和文件预览仍可查看，输入与审批需先接管控制。",
				);
			}
		} else {
			delete appRoot.dataset.readonly;
			if (record && taskEdits.regainControl(record.key)) {
				// Ignore replies started by a previous controller, even after a rapid round trip.
				projectReader = undefined;
				if (!workspaceRefreshNeeded) reloadProject();
			}
			if (workspaceRefreshNeeded) hydrateSnapshot();
			if (activePanel === "memory" && state.projectId) refreshMemoryPanel();
			if (activePanel === "runtime" && !settings) void readOrSaveSettings();
			if (wasController) {
				// The same controller may retry its own interrupted save, but only
				// when the server draft still matches the version this edit began
				// from. Otherwise another window may have saved a newer draft
				// while this tab was away, so keep both and ask.
				if (draftDirty) resumeOwnDraftSafely();
			} else reconcileDraftAfterTakeover();
		}
		render();
		if (pickModelAfterLogin && canChangeModel()) {
			pickModelAfterLogin = false;
			openModelPicker("choose-model");
		}
		return;
	}
	if (frame.type === "result") {
		handleResult(frame.result as CommandResult);
		return;
	}
	if (frame.type === "error") {
		if (frame.code === "read_only") {
			if (taskEdits.currentKey) taskEdits.takeover(taskEdits.currentKey);
			control = false;
			previewCommand = undefined;
			permissionConfirm = undefined;
			traceConsent = false;
			submittingAnswers.clear();
			taskStartIntent = undefined;
			appRoot.dataset.readonly = "1";
			if (typeof frame.commandId !== "string")
				pushNotice(
					"warning",
					"控制权已在另一窗口；这次审批/回答没有提交。可继续查阅历史，处理待办前请先接管控制。",
				);
			render();
		} else if (frame.code === "bad_answer" || frame.code === "bad_json" || frame.code === "internal")
			submittingAnswers.clear();
		if (frame.code === "snapshot_failed" && presetSwitchChecking) {
			// The reconcile snapshot failed; keep the unresolved state visible and
			// let the user retry instead of leaving the button stuck on "checking".
			presetSwitchChecking = false;
			pushNotice("warning", "未能读取当前预设状态；连接保持，可再次核对或刷新页面。");
			render();
			return;
		}
		if (typeof frame.commandId === "string") {
			handleResult({
				commandId: frame.commandId,
				ok: false,
				code: String(frame.code ?? "error"),
				message: String(frame.message ?? "未知错误"),
			});
			return;
		}
		pushNotice("error", String(frame.message ?? "未知错误"));
	}
}

function pushNotice(level: "info" | "warning" | "error" | "success", message: string): void {
	state = addNotice(state, level, message);
	render();
}

/**
 * Read-only windows keep the socket open so they can consult the current
 * project's history, search, files and project metadata. Control is only
 * needed to mutate anything or answer an approval/question.
 */
function canRead(): boolean {
	return !replay && state.status === "open" && socket?.readyState === WebSocket.OPEN;
}

function canSend(): boolean {
	return canRead() && control === true;
}

function mainDraftEdit(
	options: {
		allowConflict?: boolean;
		allowTaskChoice?: boolean;
		allowUnclaimed?: boolean;
		allowSwitching?: boolean;
	} = {},
): MainDraftEditDecision {
	// Before the first hello a tab may keep a local-only draft (it is never
	// written to the server until control is granted); control === false is a
	// confirmed read-only window and stays locked.
	const canEdit = options.allowUnclaimed ? canRead() && control !== false : canSend();
	return mainDraftEditAccess({
		canSend: canEdit,
		switchingSession: !options.allowSwitching && switchingSession,
		draftConflict: !options.allowConflict && !!draftConflict,
		draftConflictRead: !options.allowConflict && !!draftConflictRead,
		draftNeedsServer: !options.allowConflict && draftNeedsServer,
		taskDraftChoicePending: !options.allowTaskChoice && taskDraftChoicePending(),
	});
}

function pushMainDraftBlocked(access: MainDraftEditDecision, readonlyMessage?: string): void {
	if (!access.allowed)
		pushNotice(
			"warning",
			access.reason === "readonly" && readonlyMessage ? readonlyMessage : (access.message ?? "当前不能修改主草稿。"),
		);
}

function send(command: unknown): boolean {
	if (replay) {
		pushNotice("warning", "正在恢复消息，请稍后再操作。");
		return false;
	}
	if (!socket || socket.readyState !== WebSocket.OPEN) {
		pushNotice("error", "连接尚未就绪，命令未发送。");
		return false;
	}
	try {
		const commandType = (command as { type?: unknown } | undefined)?.type;
		const isTerminal = typeof commandType === "string" && commandType.startsWith("terminal.");
		socket.send(JSON.stringify({ type: "command", command, ...(isTerminal ? { controlToken } : {}) }));
		if (
			typeof command === "object" &&
			command !== null &&
			(command as { type?: unknown }).type === "chat.stop"
		)
			intelligentUiStopPending = true;
		return true;
	} catch {
		pushNotice("error", "连接已断开，命令未发送。");
		return false;
	}
}

function clearPermissionNotice(): void {
	window.clearTimeout(permissionNoticeTimer);
	permissionNoticeTimer = undefined;
	permissionNotice.textContent = "";
}

/**
 * Every GUI entry point (composer select, `/permissions full`, or a programmatic
 * command) passes through here. Full access is confirmed before anything is
 * sent; cancel leaves the policy and the select exactly as they were.
 */
function requestPermissionChange(mode: "manual" | "auto" | "full"): void {
	if (permissionChangePending || switchingSession) return;
	if (!state.runtime) {
		pushNotice("warning", "当前没有可切换授权方式的运行。");
		return;
	}
	if (mode === state.runtime.permissions) return;
	if (isRunning(state)) {
		pushNotice("warning", "回答仍在运行；先停止或等待完成再切换授权方式。");
		return;
	}
	if (mode === "full") {
		permissionConfirm = { mode: "full" };
		render();
		appRoot.querySelector<HTMLButtonElement>("#permission-confirm-cancel")?.focus({ preventScroll: true });
		return;
	}
	void sendPermissionCommand(mode, false);
}

async function sendPermissionCommand(mode: "manual" | "auto" | "full", confirmed: boolean): Promise<void> {
	if (permissionChangePending) return;
	const command = setPermissionsCommand(state, mode, context(), confirmed);
	if (!command) {
		pushNotice("warning", "当前会话无法切换授权方式。");
		return;
	}
	permissionChangePending = true;
	permissionConfirm = confirmed ? { mode: "full", busy: true } : undefined;
	render();
	try {
		const result = await awaitCommand(command, 15_000);
		if (!result) pushNotice("warning", "授权切换结果未确认；请在重新连接后核对输入框旁显示的实际权限。");
	} finally {
		permissionChangePending = false;
		permissionConfirm = undefined;
		render();
		if (document.activeElement === document.body)
			document.getElementById("permissions")?.focus({ preventScroll: true });
	}
}

function confirmFullAccessSwitch(): void {
	if (!permissionConfirm || permissionConfirm.busy || !canSend()) return;
	void sendPermissionCommand("full", true);
}

function cancelPermissionConfirm(): void {
	if (!permissionConfirm || permissionConfirm.busy) return;
	permissionConfirm = undefined;
	render();
	appRoot.querySelector<HTMLSelectElement>("#permissions")?.focus({ preventScroll: true });
}

function handleResult(result: CommandResult): void {
	pendingResults.get(result.commandId)?.(result);
	pendingResults.delete(result.commandId);
	const approvalModeNotice = result.data?.approvalModeNotice;
	if (result.ok && typeof approvalModeNotice === "string") {
		window.clearTimeout(permissionNoticeTimer);
		permissionNotice.textContent = approvalModeNotice;
		permissionNoticeTimer = window.setTimeout(clearPermissionNotice, 6_000);
	}
	if (result.commandId.startsWith("memory-") || result.commandId.startsWith("personal-")) return;
	if (result.commandId.startsWith("entry-")) return;
	if (/^(?:workspaces|settings|files|fork|changes)-/.test(result.commandId)) return;
	if (result.commandId.startsWith("attachment-") || result.commandId.startsWith("research-")) return;
	if (projectReader && result.commandId === projectReader) {
		projectReader = undefined;
		if (!state.projectTasks) {
			render();
			return;
		}
		if (result.ok) {
			const project = (result.data as { project?: WorkbenchState["project"] } | undefined)?.project;
			if (project && project.revision >= (state.project?.revision ?? 0))
				state = { ...state, project, projectError: undefined };
			refreshTaskForm();
		} else {
			state = {
				...state,
				projectError: { code: result.code ?? "error", message: result.message ?? "读取项目失败" },
			};
		}
		render();
		return;
	}
	if (result.commandId.startsWith("project-apply-")) return;
	if (uiReader && result.commandId === uiReader) {
		uiReader = undefined;
		if (result.ok) {
			const ui = (result.data as { ui?: WorkbenchState["ui"] } | undefined)?.ui;
			if (ui && ui.revision >= (state.ui?.revision ?? 0)) {
				state = { ...state, ui };
				restoreSavedWorkspaceView();
				if (draftDirty) noteServerDraftChange();
				else syncDraftFromServer();
			}
		}
		render();
		return;
	}
	if (searchRequest && result.commandId === searchRequest.id) {
		const { more, query } = searchRequest;
		searchRequest = undefined;
		searchLoading = false;
		const page = result.ok ? (result.data as { search?: SessionSearchPage } | undefined)?.search : undefined;
		if (page) {
			const previous = more ? (searchResult?.hits ?? []) : [];
			const hits = more ? [...previous, ...page.hits] : page.hits;
			searchResult = { ...page, hits };
			searchResultQuery = query;
			if (!more) searchIndex = -1;
			if (searchIndex >= hits.length) searchIndex = -1;
			if (more && searchMoreJump && page.hits.length) {
				const keyboard = searchMoreJump === "keyboard";
				searchMoreJump = undefined;
				activateSearchHit(previous.length, keyboard);
			} else {
				searchMoreJump = undefined;
				render();
			}
		} else {
			searchMoreJump = undefined;
			searchError = result.message ?? "搜索失败，请重试";
			render();
		}
		return;
	}
	if (readerCommand && result.commandId === readerCommand) {
		readerCommand = undefined;
		if (result.ok) {
			const page = (result.data as { page?: TranscriptPage } | undefined)?.page;
			if (page && sameSession(state.session, page.session) && !state.transcript.length)
				state = { ...state, transcript: page.entries };
		} else {
			pushNotice("error", result.message ?? "读取历史失败");
		}
		render();
		return;
	}
	if (previewCommand && result.commandId === previewCommand.id) {
		const { direction, returnToTask, title, projectId, recoveryCheck, submitCheck } = previewCommand;
		previewCommand = undefined;
		// A read issued before the project changed must not paint into the new
		// project's preview. The snapshot/project handlers already reset the
		// state; this closes the window between reset and a late result.
		if (projectId !== state.projectId) return;
		const page = result.ok ? (result.data as { page?: TranscriptPage } | undefined)?.page : undefined;
		if (page) {
			if (submitCheck) {
				if (!draftKey || !sameSession(draftKey, page.session) || unconfirmedSubmit() !== submitCheck) return;
				unconfirmedSubmits.delete(draftStorageKey(draftKey, projectId));
			}
			if (recoveryCheck) {
				const latest = latestRecoveryEntry(state.transcript);
				const shown = latestRecoveryEntry(page.entries);
				if (
					!sameSession(state.session, page.session) ||
					!latest ||
					!shown ||
					recoveryKeyOf(shown) !== recoveryKeyOf(latest) ||
					recoveryStorageKey(recoveryKeyOf(latest)) !== recoveryCheck
				) {
					pushNotice("warning", "会话或待恢复消息已变化，请重新查看最近消息。");
					return;
				}
				recoveryChecked.add(recoveryCheck);
			}
			const current = previewPage;
			const oldTop = appRoot.querySelector(".preview-transcript")?.scrollTop ?? 0;
			const anchor = appRoot.querySelector(".preview-transcript")?.scrollHeight ?? 0;
			if (direction && current && sameSession(page.session, current.session)) {
				previewPage =
					direction === "older"
						? { ...current, cursor: page.cursor, entries: [...page.entries, ...current.entries] }
						: { ...current, newerCursor: page.newerCursor, entries: [...current.entries, ...page.entries] };
			} else {
				if (previewSession) clearExpandedEntries(previewSession, "preview");
				previewSession = page.session;
				previewPage = page;
				previewTitle = title;
				fragmentSelection = undefined;
				fragmentFeedback = undefined;
				taskReadingPosition = returnToTask;
				// A preview is the surface the user just asked for; it replaces an
				// open project panel instead of hiding underneath it.
				activePanel = undefined;
				// Keep the search panel and query alive behind the preview so closing
				// it returns to the same result list and reading position.
			}
			render();
			const scroller = appRoot.querySelector(".preview-transcript");
			if (direction === "older" && scroller) scroller.scrollTop = oldTop + scroller.scrollHeight - anchor;
			if (page.focus)
				appRoot
					.querySelector(".preview-transcript mark, .preview-transcript .entry-focused")
					?.scrollIntoView?.({ block: "center" });
			if (!direction) {
				const next = previewOpener === "conversation-search" && appRoot.querySelector<HTMLButtonElement>("#preview-search-next");
				(next || appRoot.querySelector<HTMLButtonElement>("#close-preview"))?.focus({ preventScroll: true });
			}
		} else {
			if (returnToTask) fragmentFeedback = { text: result.message ?? "找不到片段原文", error: true };
			else if (searchOpen) searchError = result.message ?? "读取会话预览失败";
			else pushNotice("error", result.message ?? "读取会话预览失败");
			render();
		}
		return;
	}
	// A superseded read must not reopen a preview or replace current errors.
	if (result.commandId.startsWith("navigation-")) return;
	if (result.commandId.startsWith("sidechat-")) return;
	// Trace commands report their own failures; a late reply must not add a
	// generic notice after the scope was reset.
	if (result.commandId.startsWith("traces-")) return;
	if (submitPending && result.commandId === submitPending.commandId) {
		const { text, key, projectId, imageIds, taskId, edited } = submitPending;
		submitPending = undefined;
		if (taskId && (result.ok || result.code === "unconfirmed" || result.code === "conflict" || result.code === "refused")) reloadProject();
		if (key && result.code === "unconfirmed")
			unconfirmedSubmits.set(draftStorageKey(key, projectId), result.commandId);
		if (edited) {
			// This message did not come from the main draft. Never consume that
			// draft, even if it happens to have the same text as the edit.
			if (pausedEditor === edited) {
				edited.busy = undefined;
				if (result.ok) pausedEditor = undefined;
				else edited.error = result.message ?? "发送未确认，请先检查最近消息。";
			}
			render();
			return;
		}
		if (result.ok && projectId && key && imageIds?.length)
			clearSentComposerAttachments(projectId, { presetId: key.presetId, sessionId: key.sessionId }, imageIds);
		if (state.projectId !== projectId || !sameSession(key, draftKey)) {
			// The sent brief is no longer the draft being edited in its original
			// session either; release its copy attribution before leaving.
			if (result.ok && key) releaseTaskDraftVisible(key);
			render();
			return;
		}
		if (result.ok) {
			// Only clear the box when the user has not typed something newer while
			// the turn was being admitted.
			if (draft === text) {
				references.clear(currentComposerAttachmentKey());
				// The sent brief is no longer being edited; a follow-up message must
				// not be written into its page copy.
				if (key) releaseTaskDraftVisible(key);
				draft = "";
				draftDirty = true;
				void flushDraft();
			}
			if (key) unconfirmedSubmits.delete(draftStorageKey(key, projectId));
		} else {
			if (result.code === "unconfirmed") {
				pushNotice("warning", "发送结果未确认，草稿已保留。请先查看会话历史，再决定是否重新发送。");
			} else pushNotice("error", result.message ?? "消息未被接纳，草稿已保留");
			return;
		}
		render();
		return;
	}
	if (!result.ok) {
		if (result.code === "conflict" || result.code === "corrupt") refreshWorkspace();
		else if (result.code === "invalid") pushNotice("error", result.message ?? "操作被拒绝");
		else pushNotice("error", result.message ?? "命令失败");
	}
}

function hydrateSnapshot(): void {
	workspaceRefreshNeeded = false;
	hydrateTranscript();
	hydrateWorkspace();
}

function hydrateWorkspace(): void {
	if (state.projectTasks && !state.project) reloadProject();
	const uiCommand = state.ui ? undefined : uiReadCommand(state, context());
	if (uiCommand) {
		uiReader = uiCommand.commandId;
		send(uiCommand);
	}
}

function reloadProject(): void {
	if (!state.projectTasks || projectReader) return;
	const command = projectReadCommand(state, context());
	if (!command) return;
	projectReader = command.commandId;
	void awaitCommand(command).then(result => {
		if (!result && projectReader === command.commandId)
			handleResult({ commandId: command.commandId, ok: false, message: "未收到项目记录，请重新读取" });
	});
}

function refreshWorkspace(): void {
	state = { ...state, project: undefined, ui: undefined };
	taskStartIntent = undefined;
	if (state.projectTasks) {
		const projectCommand = projectReadCommand(state, context());
		if (projectCommand) {
			projectReader = projectCommand.commandId;
			send(projectCommand);
		}
	}
	const uiCommand = uiReadCommand(state, context());
	if (uiCommand) {
		uiReader = uiCommand.commandId;
		send(uiCommand);
	}
}

function resetDraftTarget(): void {
	// Cache the old target's text before dropping the key (project switched to a
	// workspace with no active session, or the session disappeared).
	if (draftDirty && draftKey) cacheDraft(draftKey, draft, undefined, draftProjectId);
	// No draft target means no task brief can still be pending for submission.
	taskStartIntent = undefined;
	draftKey = undefined;
	draftProjectId = state.projectId;
	draft = "";
	draftBase = "";
	draftBaseRevision = 0;
	draftDirty = false;
	draftStatus = "idle";
	draftConflict = undefined;
	draftNeedsServer = false;
	draftSavingText = undefined;
	draftSavingKey = undefined;
	// An IME can stay open across a temporary "no active session" snapshot.
	// Only compositionend or explicit deletion may release its original key.
	if (draftTimer) {
		clearTimeout(draftTimer);
		draftTimer = undefined;
	}
}

function applyPendingTaskDraftAfterSync(): void {
	if (draftConflict) return;
	const allowSwitching = switchingSession && !!sessionSwitchTargetKey && !!draftKey && sameDraftKey(draftKey, sessionSwitchTargetKey);
	maybeApplyTaskDraft({ allowSwitching });
}

function syncDraftFromServer(): void {
	const key = draftKeyForSession(state.session);
	if (!key) {
		// A project can be loaded before its first session exists. Do not keep
		// the previous project's key/text in the composer.
		resetDraftTarget();
		return;
	}
	const changedKey =
		draftProjectId !== state.projectId ||
		!sameDraftKey(draftKey, key);
	if (changedKey) {
		mainSelection = undefined;
		// An explicit task start belongs to the draft target it was prepared in.
		if (
			taskStartIntent &&
			(taskStartIntent.projectId !== state.projectId || !sameDraftKey(taskStartIntent.key, key))
		)
			taskStartIntent = undefined;
		// Preserve the outgoing key's text before switching the draft target.
		if (draftTimer) {
			clearTimeout(draftTimer);
			draftTimer = undefined;
		}
		if (draftDirty && draftKey) cacheDraft(draftKey, draft, undefined, draftProjectId);
		const unsaved = localDraft(key);
		const stored = draftFor(state, key) ?? "";
		const revision = state.ui?.revision ?? 0;
		draftKey = key;
		draftProjectId = state.projectId;
		draftConflict = undefined;
		draftNeedsServer = false;
		// A comparison belongs to the textarea that was on screen. Switching
		// sessions invalidates it instead of leaving a snapshot that no longer
		// matches the draft being edited.
		taskDraftChoice = undefined;
		draftBase = stored;
		draftBaseRevision = revision;
		const decision = decideDraftTakeover({ local: unsaved, serverText: stored, serverRevision: revision });
		switch (decision.kind) {
			case "no-local":
				draft = stored;
				draftDirty = false;
				draftStatus = "idle";
				break;
			case "adopt-server":
				draft = stored;
				draftDirty = false;
				draftStatus = "idle";
				cacheDraft(key);
				break;
			case "keep-local":
				draft = decision.text;
				draftDirty = true;
				draftStatus = "failed";
				draftBase = decision.baseText;
				draftBaseRevision = decision.baseRevision;
				break;
			case "conflict":
				draft = stored;
				draftDirty = false;
				draftStatus = "idle";
				draftConflict = {
					key,
					projectId: state.projectId,
					localText: decision.local.text,
					serverText: decision.serverText,
					serverRevision: decision.serverRevision,
					baseText: decision.local.baseText,
					baseRevision: decision.local.baseRevision,
				};
				cacheDraft(key, decision.local.text, {
					text: decision.local.baseText,
					revision: decision.local.baseRevision,
				});
				pushNotice(
					"warning",
					"本页草稿与服务器上另一窗口保存的草稿不同；服务器草稿已载入，本页草稿保留在本机，请比较后选择。",
				);
				break;
		}
		skillHidden = true;
		// The loaded text may be the other version from a previous visit, or a
		// newer server text. Keep taskDraftVisible only when a slot still matches.
		alignTaskDraftVisibleToText(draft);
		// A queued task brief may be for this newly loaded session. maybeApply
		// only applies it to an empty/equal draft and otherwise compares against
		// the textarea text just loaded, including a kept local draft.
		// During a switch, a real worker emits runtime before the command result;
		// allow only when this draft is the explicit switch recipient.
		applyPendingTaskDraftAfterSync();
		return;
	}
	if (!draftDirty) {
		const stored = draftFor(state, key) ?? "";
		const revision = state.ui?.revision ?? draftBaseRevision;
		const choice = taskDraftChoice;
		if (choice && choice.projectId === state.projectId && sameDraftKey(choice.key, key)) {
			if (stored !== draft) {
				// Do not silently keep a comparison whose existing side no longer
				// matches the server. Close it and let the user re-open the task card.
				taskDraftChoice = undefined;
				pushNotice("warning", "服务器草稿已更新；任务说明对比已关闭，请重新打开任务卡确认。");
			} else {
				// The textarea already shows the newest server text. Both sides of
				// the comparison now replace that same text, so both baselines move.
				syncTaskDraftChoiceBase(key, stored, revision);
			}
		}
		draft = stored;
		draftBase = stored;
		draftBaseRevision = revision;
		alignTaskDraftVisibleToText(draft);
		if (draftConflict && sameDraftKey(draftConflict.key, key))
			draftConflict = { ...draftConflict, serverText: draft, serverRevision: draftBaseRevision };
		applyPendingTaskDraftAfterSync();
	}
}

/**
 * Runs only when this tab gains control without having held it before (initial
 * load or an explicit takeover). It never writes: a differing server draft is
 * preserved beside the local edit until the user chooses.
 */
function reconcileDraftAfterTakeover(): void {
	if (!draftKey) return;
	const key = draftKey;
	const serverText = draftFor(state, key) ?? "";
	const serverRevision = state.ui?.revision ?? 0;
	if (draftConflict && sameDraftKey(draftConflict.key, key)) {
		// The conflict was already surfaced when this key loaded; keep the user's
		// choice intact and only refresh the server side.
		draft = serverText;
		draftDirty = false;
		draftBase = serverText;
		draftBaseRevision = serverRevision;
		alignTaskDraftVisibleToText(draft);
		syncTaskDraftChoiceBase(key, draft, draftBaseRevision);
		if (draftConflict.serverText !== serverText)
			draftConflict = { ...draftConflict, serverText, serverRevision };
		return;
	}
	const local = localDraft(key);
	const decision = decideDraftTakeover({ local, serverText, serverRevision });
	draftConflict = undefined;
	draftBase = serverText;
	draftBaseRevision = serverRevision;
	switch (decision.kind) {
		case "no-local":
			draft = serverText;
			draftDirty = false;
			draftStatus = "idle";
			break;
		case "adopt-server":
			draft = serverText;
			draftDirty = false;
			draftStatus = "idle";
			cacheDraft(key);
			break;
		case "keep-local":
			draft = decision.text;
			draftBase = decision.baseText;
			draftBaseRevision = decision.baseRevision;
			draftDirty = true;
			// Keep the unsaved state visible and expose the retry affordance;
			// otherwise closing the tab would be the only way to persist it.
			draftStatus = "failed";
			pushNotice("info", "已接管控制；本页未保存的草稿保留在输入框，可用“重试保存”写入服务器。");
			break;
		case "conflict":
			draft = serverText;
			draftDirty = false;
			draftStatus = "idle";
			// A draft conflict owns the composer; a task-version comparison from
			// before it is no longer safe to apply.
			taskDraftChoice = undefined;
			draftConflict = {
				key,
				projectId: state.projectId,
				localText: decision.local.text,
				serverText: decision.serverText,
				serverRevision: decision.serverRevision,
				baseText: decision.local.baseText,
				baseRevision: decision.local.baseRevision,
			};
			// Keep both versions: the server draft stays on disk, the local one
			// stays in this tab until the user adopts, keeps or archives it.
			cacheDraft(key, decision.local.text, {
				text: decision.local.baseText,
				revision: decision.local.baseRevision,
			});
			pushNotice(
				"warning",
				"接管时发现另一窗口已保存不同草稿。服务器草稿已载入输入框，本页草稿仍保留在本机，请比较后选择。",
			);
			break;
	}
	alignTaskDraftVisibleToText(draft);
	// The comparison's baselines always describe the server copy, even when the
	// textarea keeps a local draft that the server has not seen yet.
	syncTaskDraftChoiceBase(key, serverText, serverRevision);
}

function resumeOwnDraftSafely(): void {
	if (!draftKey || !draftDirty) return;
	cacheDraft(draftKey, draft);
	const serverText = draftFor(state, draftKey) ?? "";
	if (serverText === draftBase) scheduleDraftSave();
	else reconcileDraftAfterTakeover();
}

function draftStorageKey(key: DraftKeyWire, projectId = state.projectId): string {
	// Existing tabs may have unsent drafts under the pre-rename prefix.
	return `my-agent-draft:${JSON.stringify([projectId, key.presetId, key.sessionId, key.channelId])}`;
}

function localDraft(key: DraftKeyWire, projectId = state.projectId): StoredDraft | undefined {
	const storageKey = draftStorageKey(key, projectId);
	const cached = unsavedDrafts.get(storageKey);
	if (cached) return cached;
	try {
		return parseStoredDraft(sessionStorage.getItem(storageKey));
	} catch {
		return undefined;
	}
}

function cacheDraft(
	key: DraftKeyWire,
	text?: string,
	base?: { text: string; revision: number },
	projectId = state.projectId,
): void {
	const storageKey = draftStorageKey(key, projectId);
	if (text === undefined) {
		unsavedDrafts.delete(storageKey);
	} else {
		unsavedDrafts.set(storageKey, {
			text,
			baseText: base?.text ?? draftBase,
			baseRevision: base?.revision ?? draftBaseRevision,
			updatedAt: Date.now(),
		});
	}
	try {
		if (text === undefined) sessionStorage.removeItem(storageKey);
		else
			sessionStorage.setItem(
				storageKey,
				serializeStoredDraft({
					text,
					baseText: base?.text ?? draftBase,
					baseRevision: base?.revision ?? draftBaseRevision,
					updatedAt: Date.now(),
				}),
			);
	} catch {
		// The current page still retains the draft if browser storage is blocked or full.
	}
}

function taskDraftKeyId(key: DraftKeyWire): string {
	return JSON.stringify([key.presetId, key.sessionId, key.channelId]);
}

/** A task brief choice belongs to the draft target on screen. */
function taskDraftChoicePending(): boolean {
	const choice = taskDraftChoice;
	return !!choice && choice.projectId === state.projectId && !!draftKey && sameDraftKey(choice.key, draftKey);
}

function taskDraftMarker(task: Pick<ProjectTaskWire, "number" | "id" | "title">): string {
	return `任务：${taskLabel(task)}`;
}

/**
 * Registers one explicit task start. Only the exact bound task can later be
 * moved to active, and only if the brief heading is still in the message.
 */
function canPrepareForSession(task:ProjectTaskWire,key:SessionKey):boolean{
	if(task.cancelled||task.archivedAt!==undefined||task.waiting||task.stage==="done")return false;
	const review=task.reviews?.find(item=>sameSession(item.reviewer,key));
	if(review)return !review.verdict;
	return task.stage==="queued";
}

function recordTaskStartIntent(task: ProjectTaskWire, key: DraftKeyWire): void {
	if (!state.projectId) return;
	const current = state.project?.tasks.find(item => item.id === task.id) ?? task;
	if (!canPrepareForSession(current,key)) {
		if (taskStartIntent?.projectId === state.projectId && sameDraftKey(taskStartIntent.key, key))
			taskStartIntent = undefined;
		return;
	}
	taskStartIntent = {
		projectId: state.projectId,
		taskId: current.id,
		key,
		briefMarker: taskDraftMarker(current),
		briefStamp: taskPreviews.get(taskStartScopeKey(state.projectId,current.id))?.stamp,
	};
}

function clearTaskStartIntent(taskId?: string, projectId?: string): void {
	const intent = taskStartIntent;
	if (!intent) return;
	if (projectId && intent.projectId !== projectId) return;
	if (taskId && intent.taskId !== taskId) return;
	taskStartIntent = undefined;
}

/** The composer and submit must agree on which task, if any, this draft starts. */
function boundTaskStart(): TaskStartIntent | undefined {
	const intent = taskStartIntent;
	const visible = taskDraftVisibleForCurrentDraft();
	if (
		!intent ||
		visible?.version !== "brief" ||
		visible.taskId !== intent.taskId ||
		intent.projectId !== visible.projectId ||
		!sameDraftKey(intent.key, visible.key)
	)
		return undefined;
	const task = state.project?.tasks.find(item => item.id === intent.taskId);
	if (!task || !canPrepareForSession(task,intent.key)) return undefined;
	return task.sessions.some(link => sameSession(link, intent.key)) ? intent : undefined;
}

function taskStartForDraft(intent: TaskStartIntent | undefined): string | undefined {
	// Quoting a title in a question is not submission of the prepared brief.
	return intent && draft.trimStart().split("\n", 1)[0]?.trimEnd() === intent.briefMarker ? intent.taskId : undefined;
}

function updateTaskStartHint(): void {
	const hint = document.getElementById("task-start-hint");
	if (!hint) return;
	const intent = boundTaskStart();
	hint.hidden = !intent;
	if (!intent) return;
	const text = taskStartForDraft(intent)
		? "任务说明待发送，发送后开始执行。"
		: "首行任务标题已改，发送不会更新任务状态。";
	if (hint.textContent !== text) hint.textContent = text;
}

/** The editable brief shown when a task is opened before its first message. */
function taskDraftText(task: ProjectTaskWire): string {
	const lines = [taskDraftMarker(task)];
	if (task.description) lines.push(`目标：${task.description}`);
	if (task.nextStep) lines.push(`下一步：${task.nextStep}`);
	if (task.acceptance.length) {
		lines.push("验收条件：");
		for (const item of task.acceptance) lines.push(`- ${item}`);
	}
	const evidence = task.evidence.slice(-5);
	if (evidence.length) {
		lines.push("已有依据：");
		for (const item of evidence) lines.push(`- [${item.kind}] ${item.summary}`);
	}
	const fragments = task.fragments?.slice(-5) ?? [];
	if (fragments.length) {
		lines.push("任务片段：");
		for (const fragment of fragments)
			lines.push(`- ${fragment.role === "user" ? "用户" : "助手"}：${fragment.snippet}`);
	}
	return lines.join("\n");
}

/**
 * Prepares the task brief as an ordinary unsaved draft. It never sends and
 * never replaces a non-empty draft: that case surfaces a two-version choice.
 * Both copies stay in this page until the user discards them or switches away
 * from the project; picking one never deletes the other. Re-entering while a
 * copy is being edited uses the current editor text, not the last saved one.
 */
function prepareTaskDraft(
	task: ProjectTaskWire,
	session: SessionKey,
	options: { allowSwitching?: boolean; prepared?:string } = {},
): void {
	if (!state.projectId) return;
	if(state.project?.runs && options.prepared===undefined) {
		const origin=state.projectId;
		const command=projectReadCommand(state,context());
		if(!command||command.type!=="project.read")return;
		command.brief={taskId:task.id,session};
		void awaitCommand(command).then(result=>{
			if(state.projectId!==origin||!sameSession(state.session,session)||!result?.ok){
				pushNotice("warning",result?.message??"无法核对原来源，请回到目标会话后再次准备。");
				return;
			}
			const brief=result.data?.brief as {text:string;stamp:string;omissions:string[]}|undefined;
			if(!brief?.text || !brief.stamp)return;
			if(brief.omissions.length)pushNotice("warning","交接已省略："+brief.omissions.join(" · "));
			taskPreviews.set(taskStartScopeKey(origin,task.id),{...brief,key:mainDraftKey(session)});
			prepareTaskDraft(task,session,{...options,prepared:brief.text});
		});
		return;
	}
	const access = mainDraftEdit({ allowSwitching: options.allowSwitching });
	if (!access.allowed) {
		// A blocked task-card open must not leave a bindable start intent behind.
		clearTaskStartIntent(task.id, state.projectId);
		if (access.reason === "conflict")
			pushNotice("warning", "请先处理草稿冲突，再载入任务说明。");
		else if (access.reason === "task-choice")
			pushNotice("warning", "请先选择保留现有草稿还是改用任务说明，再载入任务说明。");
		else if (access.reason === "switching")
			pushNotice("warning", "正在切换会话；请稍后再载入任务说明。");
		return;
	}
	const key = mainDraftKey(session);
	recordTaskStartIntent(task, key);
	// The textarea belongs to the target session only when its current draft key
	// matches. A stale taskDraftVisible from another session must never make this
	// session's draft look like the task's current copy.
	const textareaHere =
		!!draftKey && draftProjectId === state.projectId && sameDraftKey(draftKey, key);
	if (textareaHere) rememberTaskDraftEdit(draft);
	const previous = taskDraftCopies.get(task.id)?.get("brief");
	const text = previous && sameDraftKey(previous.key, key) && previous.text.trim() ? previous.text : options.prepared??taskDraftText(task);
	const offer = storeTaskDraftCopy({ projectId: state.projectId, taskId: task.id, key, text, version: "brief" });
	// If the session is still loading, compare only when its own textarea is ready.
	pendingTaskDrafts.set(taskDraftKeyId(key), offer);
	if (textareaHere) maybeApplyTaskDraft(options);
}

function storeTaskDraftCopy(copy: PreparedTaskDraft): PreparedTaskDraft {
	let copies = taskDraftCopies.get(copy.taskId);
	if (!copies) {
		copies = new Map();
		taskDraftCopies.set(copy.taskId, copies);
	}
	const previous = copies.get(copy.version);
	if (previous && !sameDraftKey(previous.key, copy.key)) {
		// Relinking the task changes the preferred destination. Keep edits bound
		// to the old session so an unsuccessful switch cannot destroy them.
		const version = nextTaskDraftVersion(copies);
		copies.set(version, { ...previous, version });
		if (taskDraftVisible?.taskId === copy.taskId && taskDraftVisible.version === previous.version &&
			sameDraftKey(taskDraftVisible.key, previous.key)) taskDraftVisible.version = version;
	}
	copies.set(copy.version, copy);
	return copy;
}

/** A newly arrived server draft may be unrelated to either edited page copy. */
function existingTaskDraftVersion(offer: PreparedTaskDraft): TaskDraftVersion {
	const visible = taskDraftVisibleForCurrentDraft();
	if (visible?.taskId === offer.taskId) return visible.version;
	const copies = taskDraftCopies.get(offer.taskId);
	if (!copies) return "personal";
	for (const copy of copies.values()) {
		if (sameDraftKey(copy.key, offer.key) && copy.text === draft) return copy.version;
	}
	return copies.has("personal") ? nextTaskDraftVersion(copies) : "personal";
}

function nextTaskDraftVersion(copies: ReadonlyMap<TaskDraftVersion, PreparedTaskDraft>): number {
	let version = 3;
	while (copies.has(version)) version++;
	return version;
}

/**
 * The visible task-draft copy is only meaningful for the textarea it belongs
 * to. A session switch leaves the stale record in place for when the user
 * returns, but every read must recompute this guard so another session's draft
 * can never be labelled as this task's copy.
 */
function taskDraftVisibleForCurrentDraft():
	| { projectId: string; taskId: string; key: DraftKeyWire; version: TaskDraftVersion }
	| undefined {
	const visible = taskDraftVisible;
	if (
		!visible ||
		visible.projectId !== state.projectId ||
		draftProjectId !== state.projectId ||
		!draftKey ||
		!sameDraftKey(visible.key, draftKey)
	)
		return undefined;
	return visible;
}

/**
 * When the server replaces the textarea text, the previously visible copy may
 * no longer be the one on screen. Re-attribute it to the slot whose text now
 * matches, or drop the attribution if the text is not one of the saved copies.
 * Otherwise later edits would be written into the wrong slot.
 */
function alignTaskDraftVisibleToText(text: string): void {
	// The locked server preview is provisional. Keep the local copy's identity
	// until resolveDraftConflict applies the version the user chose.
	if (draftConflict) return;
	const visible = taskDraftVisible;
	if (
		!visible ||
		visible.projectId !== state.projectId ||
		!draftKey ||
		!sameDraftKey(visible.key, draftKey)
	)
		return;
	const copies = taskDraftCopies.get(visible.taskId);
	if (copies?.get(visible.version)?.text === text) return;
	const match = [...(copies?.values() ?? [])].find(copy => sameDraftKey(copy.key, visible.key) && copy.text === text);
	taskDraftVisible = match ? { ...visible, version: match.version } : undefined;
}

/** Drop the visible-copy binding once the composer no longer shows that draft. */
function releaseTaskDraftVisible(key: DraftKeyWire | undefined): void {
	const visible = taskDraftVisible;
	if (!visible || !key || visible.projectId !== state.projectId || !sameDraftKey(visible.key, key)) return;
	taskDraftVisible = undefined;
}

/** Remember edits made to whichever copy is visible, without saving the other. */
function rememberTaskDraftEdit(text: string): void {
	const visible = taskDraftVisibleForCurrentDraft();
	if (!visible) return;
	// Sending or clearing the composer must not erase the last non-empty page
	// copy; an explicitly emptied copy can still be restored from the task card.
	if (!text.trim()) return;
	const slot = taskDraftCopies.get(visible.taskId)?.get(visible.version);
	if (!slot || !draftKey || !sameDraftKey(slot.key, draftKey)) return;
	slot.text = text;
}

function showTaskDraftSwitch(input: {
	projectId: string;
	taskId: string;
	key: DraftKeyWire;
	existing: string;
	existingVersion: TaskDraftVersion;
	existingBase: string;
	existingRevision: number;
	prepared: string;
	preparedVersion: TaskDraftVersion;
}): void {
	taskDraftChoice = {
		...input,
		// An explicit switch replaces the visible server draft; the other copy
		// stays in this page. The save still carries the current server revision,
		// so another window's newer write is rejected rather than overwritten.
		preparedBase: draftFor(state, input.key) ?? "",
		preparedRevision: state.ui?.revision ?? 0,
		...taskDraftChoiceLabels(input.existingVersion, input.preparedVersion),
	};
}

/**
 * Keep an open comparison's server baselines in step with the newest saved
 * draft. Both sides will replace the current server text when chosen, so both
 * bases move to that text/revision. If the saved text is no longer the
 * comparison's existing side, close the comparison instead of applying stale
 * bases later.
 */
function syncTaskDraftChoiceBase(key: DraftKeyWire, serverText: string, revision: number): void {
	const choice = taskDraftChoice;
	if (!choice || choice.projectId !== state.projectId || !sameDraftKey(choice.key, key)) return;
	if (choice.existing !== serverText) {
		taskDraftChoice = undefined;
		pushNotice("warning", "服务器草稿已更新；任务说明对比已关闭，请重新打开任务卡确认。");
		return;
	}
	taskDraftChoice = {
		...choice,
		existingBase: serverText,
		existingRevision: revision,
		preparedBase: serverText,
		preparedRevision: revision,
	};
}

function maybeApplyTaskDraft(options: { allowSwitching?: boolean } = {}): void {
	const key = draftKey;
	if (!key || !state.projectId || !mainDraftEdit({ allowSwitching: options.allowSwitching }).allowed) return;
	const id = taskDraftKeyId(key);
	const offer = pendingTaskDrafts.get(id);
	if (!offer || offer.projectId !== state.projectId) return;
	// Save the visible copy first, so a switch can only replace it after its
	// latest text is already stored in this page.
	rememberTaskDraftEdit(draft);
	pendingTaskDrafts.delete(id);
	if (draft.trim() && draft !== offer.text) {
		showTaskDraftSwitch({
			projectId: offer.projectId,
			taskId: offer.taskId,
			key,
			existing: draft,
			existingVersion: existingTaskDraftVersion(offer),
			existingBase: draftBase,
			existingRevision: draftBaseRevision,
			prepared: offer.text,
			preparedVersion: offer.version,
		});
		render();
		return;
	}
	taskDraftVisible = { projectId: offer.projectId, taskId: offer.taskId, key, version: offer.version };
	if (draft === offer.text) return;
	draft = offer.text;
	draftDirty = true;
	draftStatus = "idle";
	scheduleDraftSave();
	render();
}

function renderTaskDraftChoice(): string {
	const choice = taskDraftChoice;
	if (!choice || !taskDraftChoicePending()) return "";
	return `<section class="draft-conflict task-draft-choice" role="alert" aria-label="任务说明与现有草稿">
		<strong>比较两版草稿</strong>
		<p>${esc(choice.note)}</p>
		<div class="draft-compare">
			<div><strong>${esc(choice.existingTitle)}</strong><pre>${esc(choice.existing)}</pre></div>
			<div><strong>${esc(choice.preparedTitle)}</strong><pre>${esc(choice.prepared)}</pre></div>
		</div>
		<div class="composer-actions">
			<button type="button" data-task-draft-choice="existing" ${mainDraftEdit({ allowTaskChoice: true }).allowed ? "" : "disabled"}>${esc(choice.existingAction)}</button>
			<button type="button" data-task-draft-choice="prepared" ${mainDraftEdit({ allowTaskChoice: true }).allowed ? "" : "disabled"}>${esc(choice.preparedAction)}</button>
		</div>
	</section>`;
}

function applyTaskDraftChoice(choice: "existing" | "prepared"): void {
	const access = mainDraftEdit({ allowTaskChoice: true });
	if (!access.allowed) {
		pushMainDraftBlocked(access);
		return;
	}
	const current = taskDraftChoice;
	if (!current || current.projectId !== state.projectId || !draftKey || !sameDraftKey(current.key, draftKey)) return;
	const { projectId, taskId, key } = current;
	const keep = choice === "existing";
	const version = keep ? current.existingVersion : current.preparedVersion;
	// Preserve the text before scheduling any save, including a third draft
	// received from another window. The prepared copy is already in the store.
	storeTaskDraftCopy({ projectId, taskId, key, version: current.existingVersion, text: current.existing });
	taskDraftVisible = { projectId, taskId, key, version };
	const task = state.project?.tasks.find(item => item.id === taskId);
	if (version === "brief" && task) recordTaskStartIntent(task, key);
	else clearTaskStartIntent();
	draftBase = keep ? current.existingBase : current.preparedBase;
	draftBaseRevision = keep ? current.existingRevision : current.preparedRevision;
	taskDraftChoice = undefined;
	const text = keep ? current.existing : current.prepared;
	if (draft !== text) {
		draft = text;
		draftDirty = true;
		scheduleDraftSave();
	}
	if (typeof current.existingVersion === "number") {
		pushNotice("info", "原草稿仍保留在任务卡，其他版本也可从任务卡找回。刷新或切换项目后仅保留已保存的输入框内容。");
	}
	projectFeedback = {
		text: "输入框中的草稿会继续自动保存，其他版本仅保留在本页，刷新或切换项目后不可用",
	};
	render();
}

/** Cancel automatic actions without discarding recoverable page copies. */
function cancelPendingTaskDraft(taskId: string): void {
	for (const [id, offer] of pendingTaskDrafts)
		if (offer.taskId === taskId) pendingTaskDrafts.delete(id);
	if (taskDraftChoice?.taskId === taskId) taskDraftChoice = undefined;
	if (taskDraftVisible?.taskId === taskId) taskDraftVisible = undefined;
	clearTaskStartIntent(taskId);
}

function loadTaskDraft(taskId: string, version: TaskDraftVersion): void {
	const offer = taskDraftCopies.get(taskId)?.get(version);
	if (!offer || offer.projectId !== state.projectId) return;
	const access = mainDraftEdit();
	if (!access.allowed) {
		if (access.reason === "readonly") return;
		pushNotice("warning", "请先处理草稿冲突，再切换任务说明或原草稿。");
		return;
	}
	const task = state.project?.tasks.find(item => item.id === taskId);
	if (task && version === "brief") recordTaskStartIntent(task, offer.key);
	else clearTaskStartIntent();
	pendingTaskDrafts.set(taskDraftKeyId(offer.key), offer);
	if (draftKey && sameDraftKey(draftKey, offer.key)) maybeApplyTaskDraft();
	else void switchSession(offer.key);
}

function renderDraftConflict(): string {
	const conflict = draftConflict;
	if (!conflict || conflict.projectId !== state.projectId || !draftKey || !sameDraftKey(conflict.key, draftKey))
		return "";
	return `<section class="draft-conflict" role="alert" aria-label="草稿冲突">
		<strong>草稿冲突：另一窗口已保存新稿</strong>
		<p>服务器草稿已载入输入框；本页未保存的草稿仍保留在本机。请比较后选择保留哪一版。</p>
		<details><summary>比较两版</summary>
			<div class="draft-compare">
				<div><strong>本页草稿</strong><pre>${esc(conflict.localText)}</pre></div>
				<div><strong>服务器草稿</strong><pre>${esc(conflict.serverText)}</pre></div>
			</div>
		</details>
		<div class="composer-actions">
			<button type="button" data-draft-conflict="local" ${mainDraftEdit({ allowConflict: true }).allowed ? "" : "disabled"}>采用本页草稿</button>
			<button type="button" data-draft-conflict="server" ${mainDraftEdit({ allowConflict: true }).allowed ? "" : "disabled"}>采用服务器草稿</button>
			<button type="button" data-draft-conflict="archive" ${mainDraftEdit({ allowConflict: true }).allowed ? "" : "disabled"}>下载本页草稿副本</button>
		</div>
		${mainDraftEdit({ allowConflict: true }).allowed ? "" : '<p class="task-meta">接管控制后可选择保留哪一版；此前不会写入服务器。</p>'}
	</section>`;
}

function downloadDraftCopy(text: string, key: DraftKeyWire): void {
	if (typeof URL === "undefined" || typeof document === "undefined") return;
	const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `z9t-draft-${key.sessionId.slice(0, 12) || "session"}.txt`;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

async function resolveDraftConflict(choice: "local" | "server" | "archive"): Promise<void> {
	const conflict = draftConflict;
	if (!conflict || conflict.projectId !== state.projectId || !draftKey || !sameDraftKey(conflict.key, draftKey))
		return;
	// Resolving a conflict explicitly writes/replaces the formal draft. A stale
	// read-only tab or an in-progress switch must not perform that write.
	const access = mainDraftEdit({ allowConflict: true });
	if (!access.allowed) {
		pushMainDraftBlocked(access, "只读窗口不能处理草稿冲突；接管控制后重试。");
		return;
	}
	if (choice === "archive") {
		// Downloading is not an acknowledgement that the file was saved. Keep the
		// local conflict copy until the user explicitly picks a version.
		downloadDraftCopy(conflict.localText, conflict.key);
		pushNotice("info", "已下载本页草稿副本；本页草稿仍保留，请继续选择保留哪一版。");
		render();
		return;
	}
	draftConflict = undefined;
	draftNeedsServer = false;
	draftBase = conflict.serverText;
	draftBaseRevision = state.ui?.revision ?? conflict.serverRevision;
	if (choice === "local") {
		draft = conflict.localText;
		alignTaskDraftVisibleToText(draft);
		draftDirty = true;
		draftStatus = "idle";
		cacheDraft(
			conflict.key,
			draft,
			{ text: conflict.serverText, revision: draftBaseRevision },
			conflict.projectId,
		);
		const saved = await flushDraft();
		pushNotice(saved ? "info" : "warning", saved ? "已采用本页草稿并保存。" : "已采用本页草稿，但尚未保存；草稿保留在本标签页。");
		return;
	}
	cacheDraft(conflict.key, undefined, undefined, conflict.projectId);
	draft = conflict.serverText;
	alignTaskDraftVisibleToText(draft);
	draftDirty = false;
	draftStatus = "idle";
	pushNotice("info", "已采用服务器草稿；本页草稿已丢弃。");
	render();
}

function preserveLateComposition(owner: CompositionOwner, text: string): void {
	const projectId = owner.projectId;
	const base = { text: owner.baseText, revision: owner.baseRevision };
	if (text) cacheDraft(owner.key, text, base, projectId);
	else cacheDraft(owner.key, undefined, undefined, projectId);
	const lateNotice = "输入法完成时已切换到其他会话；文字已存回原会话的草稿，未写入当前会话。";
	// Write through only when this project still accepts commands. The key is
	// the original session, never the session that appeared during composition.
	if (projectId !== state.projectId || !canSend()) {
		pushNotice("warning", lateNotice);
		return;
	}
	const sync = syncDraftWithServer({
		draft: { text, baseText: owner.baseText, baseRevision: owner.baseRevision, dirty: true },
		serverText: draftFor(state, owner.key) ?? "",
		serverRevision: state.ui?.revision ?? 0,
	});
	if (sync.kind === "conflict") {
		// Keep the local text for the original key; returning to it recreates the
		// same two-version choice instead of overwriting the server draft.
		pushNotice(
			"warning",
			"输入法完成时，原会话草稿已被其他窗口修改；本段文字保留在本机，切回原会话后再选择。",
		);
		return;
	}
	if (sync.kind !== "unchanged") {
		// The server already holds this text, or the local text had no net edit.
		cacheDraft(owner.key, undefined, undefined, projectId);
		pushNotice("warning", lateNotice);
		return;
	}
	const command = uiSaveCommand(state, { drafts: [{ key: owner.key, text: text || null }] }, context());
	if (command)
		void awaitCommand(command, 4_000).then(reply => {
			if (reply?.ok) {
				const ui = reply.data?.ui as WorkbenchState["ui"];
				if (
					ui &&
					acceptDraftUiRevision(projectId, state.projectId, ui.revision, state.ui?.revision ?? 0)
				)
					state = { ...state, ui };
				const stored = localDraft(owner.key, projectId);
				if (stored?.text === text) cacheDraft(owner.key, undefined, undefined, projectId);
				render();
			} else if (reply?.code === "conflict") {
				// Keep the local copy; do not reload the newly displayed project's
				// UI state from this old-key conflict.
				pushNotice(
					"warning",
					"原会话草稿保存冲突；文字仍保留在本机，切回原会话后再选择。",
				);
			}
			// A failed write keeps the local copy above; it is never retargeted
			// to the session that is now displayed.
		});
	pushNotice("warning", lateNotice);
}

function draftCheckpoint(): DraftCheckpoint {
	return { text: draft, baseText: draftBase, baseRevision: draftBaseRevision, dirty: draftDirty };
}

function applyDraftCheckpoint(next: DraftCheckpoint): void {
	draft = next.text;
	draftBase = next.baseText;
	draftBaseRevision = next.baseRevision;
	draftDirty = next.dirty;
	// The server may have replaced the visible copy's text; never keep writing
	// later edits into the slot of the version that used to be visible.
	alignTaskDraftVisibleToText(next.text);
}

function raiseDraftConflict(
	key: DraftKeyWire,
	serverText: string,
	serverRevision: number,
	local: StoredDraft,
): void {
	if (!draftKey || draftProjectId !== state.projectId || !sameDraftKey(draftKey, key)) return;
	taskDraftChoice = undefined;
	draftConflict = {
		key,
		projectId: state.projectId,
		localText: local.text,
		serverText,
		serverRevision,
		baseText: local.baseText,
		baseRevision: local.baseRevision,
	};
	draft = serverText;
	draftBase = serverText;
	draftBaseRevision = serverRevision;
	draftDirty = false;
	draftStatus = "idle";
	draftNeedsServer = false;
	alignTaskDraftVisibleToText(serverText);
	cacheDraft(key, local.text, { text: local.baseText, revision: local.baseRevision });
	pushNotice(
		"warning",
		"服务器上的草稿已变化。服务器草稿已载入输入框，本页草稿保留在本机，请比较后选择。",
	);
}

/**
 * Called for every server `ui` change while a local draft is dirty. This is the
 * key takeover race: a previous controller's save may finish after the hello,
 * and ignoring that event would let the new controller overwrite it.
 */
function noteServerDraftChange(): void {
	if (!draftKey || draftProjectId !== state.projectId || draftConflict || draftConflictRead) return;
	const key = draftKey;
	const result = syncDraftWithServer({
		draft: draftCheckpoint(),
		serverText: draftFor(state, key) ?? "",
		serverRevision: state.ui?.revision ?? 0,
		savingText: sameDraftKey(draftSavingKey, key) ? draftSavingText : undefined,
	});
	if (result.kind === "unchanged") return;
	if (result.kind === "conflict") {
		raiseDraftConflict(key, result.serverText, result.serverRevision, result.local);
		return;
	}
	applyDraftCheckpoint(result.state);
	syncTaskDraftChoiceBase(key, result.state.baseText, result.state.baseRevision);
	if (result.kind === "saved" && draftDirty)
		cacheDraft(key, draft, { text: draftBase, revision: draftBaseRevision });
	else cacheDraft(key);
	draftStatus = draftDirty ? "idle" : "saved";
	render();
}

function refreshDraftAfterSaveConflict(key: DraftKeyWire, projectId = draftProjectId): Promise<DraftRefreshOutcome> {
	if (draftConflictRead) {
		if (sameDraftKey(draftConflictReadKey, key)) return draftConflictRead;
		// A different draft is being compared; wait for it before reading this
		// key so the two refreshes cannot overwrite each other's state.
		return draftConflictRead.then(() => refreshDraftAfterSaveConflict(key, projectId));
	}
	draftConflictReadKey = key;
	draftConflictRead = (async (): Promise<DraftRefreshOutcome> => {
		try {
			draftNeedsServer = true;
			const command = state.projectId === projectId ? uiReadCommand(state, context()) : undefined;
			if (!command) return "failed";
			const reply = await awaitCommand(command, 4_000);
			const ui = reply?.ok ? (reply.data?.ui as WorkbenchState["ui"] | undefined) : undefined;
			if (!ui || projectId !== state.projectId) return "failed";
			if (acceptDraftUiRevision(projectId, state.projectId, ui.revision, state.ui?.revision ?? 0))
				state = { ...state, ui };
			draftNeedsServer = false;
			if (!draftKey || !sameDraftKey(draftKey, key)) return "failed";
			const sync = syncDraftWithServer({
				draft: draftCheckpoint(),
				serverText: draftFor(state, key) ?? "",
				serverRevision: state.ui?.revision ?? ui.revision,
			});
			switch (sync.kind) {
				case "unchanged":
					// The save only lost a revision race; the edit's base is still
					// current, so retrying the save is safe.
					draftStatus = "idle";
					return "unchanged";
				case "saved":
				case "adopted":
					applyDraftCheckpoint(sync.state);
					syncTaskDraftChoiceBase(key, sync.state.baseText, sync.state.baseRevision);
					cacheDraft(key);
					draftStatus = "saved";
					return "resolved";
				case "conflict":
					raiseDraftConflict(key, sync.serverText, sync.serverRevision, sync.local);
					return "conflict";
			}
		} finally {
			draftConflictRead = undefined;
			draftConflictReadKey = undefined;
			if (draftNeedsServer || (!draftConflict && draftStatus === "saving")) draftStatus = "failed";
			render();
		}
	})();
	return draftConflictRead;
}

function scheduleDraftSave(): void {
	if (draftDirty) rememberTaskDraftEdit(draft);
	updateTaskStartHint();
	if (!state.transcript.length)
		for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-starter]"))
			button.disabled = !canFillStarter();
	if (draftProjectId !== state.projectId) {
		if (draftDirty && draftKey) cacheDraft(draftKey, draft, undefined, draftProjectId);
		return;
	}
	if (draftConflict) {
		render();
		return;
	}
	if (draftDirty && draftKey) cacheDraft(draftKey, draft);
	if (draftConflictRead || draftNeedsServer) {
		draftStatus = "failed";
		render();
		return;
	}
	draftStatus = "idle";
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = setTimeout(() => void flushDraft(), 500);
}

async function flushDraft(retryAfterCompare = true): Promise<boolean> {
	if (draftTimer) clearTimeout(draftTimer);
	draftTimer = undefined;
	// The target project changed; the old text was cached on switch and the new
	// project must not inherit or be blocked by it.
	if (draftProjectId !== state.projectId) return true;
	if (draftDirty) rememberTaskDraftEdit(draft);
	// A cached conflict is already preserved locally; navigation may proceed
	// and will recreate the comparison when the user returns to that draft.
	if (draftConflict) return true;
	if (draftConflictRead) {
		const outcome = await draftConflictRead;
		if (outcome === "unchanged" && retryAfterCompare && !draftConflict && !draftNeedsServer && draftDirty)
			return flushDraft(false);
		return !draftDirty && !draftConflict && !draftNeedsServer;
	}
	while (draftSave) if (!(await draftSave)) return false;
	if (draftNeedsServer && draftKey) {
		const outcome = await refreshDraftAfterSaveConflict(draftKey, draftProjectId);
		if (outcome === "unchanged" && retryAfterCompare && !draftConflict && draftDirty)
			return flushDraft(false);
		return !draftDirty && !draftConflict && !draftNeedsServer;
	}
	if (!draftDirty) return true;
	const key = draftKey;
	const text = draft;
	const projectId = draftProjectId;
	if (!key) {
		draftStatus = "failed";
		render();
		return false;
	}
	cacheDraft(key, text, undefined, projectId);
	// Compare the known server draft before sending. The server revision check
	// also rejects stale expectedRevision, but this catches the window where a
	// newer revision was already delivered but its text was not applied.
	const sync = syncDraftWithServer({
		draft: { text, baseText: draftBase, baseRevision: draftBaseRevision, dirty: true },
		serverText: draftFor(state, key) ?? "",
		serverRevision: state.ui?.revision ?? 0,
	});
	if (sync.kind === "conflict") {
		raiseDraftConflict(key, sync.serverText, sync.serverRevision, sync.local);
		return false;
	}
	if (sync.kind !== "unchanged") {
		applyDraftCheckpoint(sync.state);
		syncTaskDraftChoiceBase(key, sync.state.baseText, sync.state.baseRevision);
		if (sync.kind === "saved" && draftDirty)
			cacheDraft(key, draft, { text: draftBase, revision: draftBaseRevision });
		else cacheDraft(key);
		draftStatus = draftDirty ? "idle" : "saved";
		render();
		return !draftDirty;
	}
	const command = canSend() ? uiSaveCommand(state, { drafts: [{ key, text: text || null }] }, context()) : undefined;
	if (!command) {
		draftStatus = "failed";
		render();
		return false;
	}
	draftStatus = "saving";
	draftSavingText = text;
	draftSavingKey = key;
	render();
	draftSave = awaitCommand(command, 4_000).then(async reply => {
		draftSave = undefined;
		if (draftSavingText === text) {
			draftSavingText = undefined;
			draftSavingKey = undefined;
		}
		const ui = reply?.ok ? (reply.data?.ui as WorkbenchState["ui"] | undefined) : undefined;
		if (ui && acceptDraftUiRevision(projectId, state.projectId, ui.revision, state.ui?.revision ?? 0))
			state = { ...state, ui };
		if (state.projectId !== projectId) {
			// A project switch happened while saving. The old project's local
			// copy is handled below; never update the new project's draft state.
			if (reply?.ok) {
				const stored = localDraft(key, projectId);
				if (stored?.text === text) cacheDraft(key, undefined, undefined, projectId);
			}
			render();
			return true;
		}
		if (reply?.ok) {
			if (draftConflict && sameDraftKey(draftConflict.key, key)) {
				// A newer server draft surfaced while this save was in flight. Do
				// not let the late acknowledgement overwrite the preserved local
				// side or clear the conflict.
				render();
				return false;
			}
			if (draftKey === key) {
				// Even when the user typed while the save was in flight, the saved
				// text is now the server base for the newer local draft.
				draftBase = text;
				draftBaseRevision = ui?.revision ?? state.ui?.revision ?? draftBaseRevision;
				// A successful save of the visible draft also becomes the base for the
				// other side of an open comparison.
				syncTaskDraftChoiceBase(key, text, draftBaseRevision);
				if (draft === text) {
					draftDirty = false;
					cacheDraft(key);
				} else {
					draftDirty = true;
					cacheDraft(key, draft, { text: draftBase, revision: draftBaseRevision });
				}
				draftStatus = draftDirty ? "idle" : "saved";
			} else {
				const stored = localDraft(key, projectId);
				if (stored?.text === text) cacheDraft(key, undefined, undefined, projectId);
				else if (stored)
					cacheDraft(
						key,
						stored.text,
						{
							text,
							revision: ui?.revision ?? state.ui?.revision ?? stored.baseRevision,
						},
						projectId,
					);
				draftStatus = draftDirty ? "idle" : "saved";
			}
			render();
			return !draftDirty;
		}
		if (reply?.code === "conflict" && draftKey === key) {
			draftStatus = "saving";
			render();
			const outcome = await refreshDraftAfterSaveConflict(key, projectId);
			if (outcome === "unchanged" && retryAfterCompare && !draftConflict && draftDirty)
				return flushDraft(false);
			return !draftDirty && !draftConflict && !draftNeedsServer;
		}
		draftStatus = "failed";
		render();
		return false;
	});
	return (await draftSave) && !draftDirty;
}

function hydrateTranscript(): void {
	const session = state.session;
	if (!session || state.transcript.length) return;
	const command = readSessionCommand(state, session, context());
	if (!command) return;
	readerCommand = command.commandId;
	send(command);
}

function submit(delivery?: "steer", filesChecked = false): void {
	if (unconfirmedSubmit()) {
		pushNotice("warning", "上次发送结果未确认，请先查看最近消息，核对后再发送。");
		return;
	}
	if (taskDraftChoicePending()) {
		pushNotice("warning", "请先选择保留现有草稿还是改用任务说明，再发送。");
		return;
	}
	if (draftConflict || draftConflictRead || draftNeedsServer) {
		pushNotice(
			"warning",
			"请先处理草稿冲突或等待服务器草稿核对完成：采用本页草稿、采用服务器草稿或另存后再发送。",
		);
		return;
	}
	const text = draft;
	const images = readyComposerImages();
	const imageIds = composerAttachments.map(attachment => attachment.id);
	const slash = parseWorkbenchSlash(text);
	if (delivery && slash) {
		pushNotice("warning", "引导仅接收普通文字。命令和技能请从原入口执行。");
		return;
	}
	if (slash) {
		if (images.length) {
			pushNotice("warning", "命令消息不能附加图片；请先移除图片或改为普通文字。");
			return;
		}
		runWorkbenchCommand(slash.name || "help", slash.args, true);
		return;
	}
	// Sending before the reads finish would omit a placeholder now and leave a
	// stale read that could reappear later. Wait for all of them, then send the
	// exact ordered list shown in the composer.
	const loading = pendingComposerImages();
	if (loading) {
		pushNotice(
			"warning",
			`还有 ${loading} 张图片正在读取；读取完成后再发送，已读完的图片不会丢失，也不会重复发送。`,
		);
		return;
	}
	if (
		submitPending ||
		switchingSession ||
		modelChangePending ||
		state.runtime?.reviewRunning ||
		state.runtime?.chatWorkRunning ||
		!canSend()
	)
		return;
	{
		const items = references.forDraft(currentComposerAttachmentKey(), draft);
		const missing = items.find(
			item => item.session && !state.sessions.some(known => sameSession(known.key, item.session)),
		);
		if (missing) {
			pushNotice("warning", missing.label + " 当前不可见，请移除引用或重新选择。");
			return;
		}
		const files = items.flatMap(item => (item.file ? [item.file] : []));
		if (!filesChecked && files.length) {
			void checkQuotedFiles(files, delivery);
			return;
		}
	}
	const command = submitCommand(
		state,
		text,
		context(),
		delivery,
		images.length ? images.map(imageAttachmentWire) : undefined,
	);
	if (!command) {
		if (!text.trim() && !images.length) pushNotice("warning", "草稿为空。");
		else if (delivery) pushNotice("warning", "这一轮任务已结束或停止，草稿已保留。");
		return;
	}
	// Any send consumes the prepared start intent; only a normal (non-steer)
	// message may bind the task id to the submission.
	const taskId = delivery === undefined ? taskStartForDraft(boundTaskStart()) : undefined;
	if (taskId && command.type === "chat.submit" && state.project) {
		command.taskStart = {
			projectId: state.project.projectId, taskId, requestId: command.commandId, expectedRevision: state.project.revision,...(taskStartIntent?.briefStamp?{briefStamp:taskStartIntent.briefStamp}:{}),
		};
	}
	clearTaskStartIntent();
	if (send(command)) {
		submitPending = {
			commandId: command.commandId,
			text,
			key: draftKey,
			projectId: state.projectId,
			imageIds,
			...(taskId ? { taskId } : {}),
		};
		render();
	}
}

/**
 * Reads pasted/dropped/selected files. Each file gets its own placeholder
 * first, and a completed read only fills that row. Removing the placeholder or
 * changing session invalidates it, so a late read cannot re-add a removed or
 * already-sent image.
 */
async function attachComposerImages(files: readonly File[]): Promise<void> {
	if (!files.length) return;
	if (!canSend()) {
		pushNotice("warning", "只读窗口不能添加图片；接管控制后重试。");
		return;
	}
	const access = mainDraftEdit();
	if (!access.allowed) {
		pushMainDraftBlocked(access);
		return;
	}
	if (!currentModelSupportsImages()) {
		pushNotice(
			"warning",
			"当前模型不支持图片输入，图片未添加。可移除图片或切换到支持图片的模型后重试；文字仍可正常发送。",
		);
		return;
	}
	syncComposerAttachments();
	for (const file of files) {
		const rejection = composerImageAddError(composerAttachments, file);
		if (rejection) {
			pushNotice("warning", rejection);
			continue;
		}
		const attachment: ComposerAttachment = {
			id: crypto.randomUUID(),
			name: file.name || "粘贴的图片",
			bytes: file.size,
			session: state.session,
			projectId: state.projectId,
		};
		setComposerAttachments([...composerAttachments, attachment]);
		render();
		void readComposerImage(file)
			.then(image => {
				const key = composerDraftKey(attachment.projectId, attachment.session);
				// The placeholder may have been removed from its own session draft,
				// or the whole project/session draft was deleted. Never resurrect it.
				if (!key || !composerAttachmentDrafts.hasAttachment(key, attachment)) return;
				const next: ComposerAttachment = { ...attachment, image, bytes: image.bytes };
				if (key === currentComposerAttachmentKey() && key === composerAttachmentsDraftKey) {
					const index = composerAttachments.findIndex(item => item.id === attachment.id);
					if (index < 0) return;
					setComposerAttachments(
						composerAttachments.map((item, itemIndex) => (itemIndex === index ? next : item)),
					);
					render();
					return;
				}
				// The read finished while another session is on screen: fill that
				// session's stored placeholder so returning to it shows the image.
				composerAttachmentDrafts.replaceAttachment(key, attachment, next);
			})
			.catch(error => {
				const key = composerDraftKey(attachment.projectId, attachment.session);
				if (!key || !composerAttachmentDrafts.hasAttachment(key, attachment)) return;
				const isCurrent = key === currentComposerAttachmentKey();
				removeComposerAttachment(attachment);
				if (!isCurrent) return;
				render();
				pushNotice("warning", error instanceof Error ? error.message : String(error));
			});
	}
}

function activeMention() {
	if (referenceHidden || !mainDraftEdit().allowed || slashHelpOpen || parseWorkbenchSlash(draft)) return;
	return mentionRange(draft, skillCursor);
}

function renderMentions(): string {
	const mention = activeMention();
	if (!mention || activePanel || previewSession || submitPending) return "";
	return referenceMenu(
		state.sessions.filter(item => !sameSession(item.key, state.session)),
		mention.query,
		referenceIndex,
	);
}

function moveDraftCursor(caret: number): void {
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.focus({ preventScroll: true });
	textarea?.setSelectionRange(caret, caret);
}

function insertReference(reference: DraftReference): void {
	const access = mainDraftEdit();
	const key = currentComposerAttachmentKey();
	if (!key || !access.allowed || submitPending || composing || checkingReferences) {
		pushMainDraftBlocked(access, "请先接管控制并处理草稿冲突，再插入引用。");
		return;
	}
	if (draft.length + reference.literal.length + 2 > MAX_CHAT_MESSAGE_CHARS) {
		pushNotice("warning", "引用后会超过消息长度上限，请缩短选段。");
		return;
	}
	const inserted = references.insert(key, draft, reference, activeMention());
	draft = inserted.text;
	draftDirty = true;
	skillCursor = inserted.caret;
	referenceHidden = true;
	scheduleDraftSave();
	if (previewSession) closePreview();
	if (activePanel === "files") closePanel();
	sidebarOpen = false;
	render();
	moveDraftCursor(inserted.caret);
}

// HTML parsing normalizes Windows line endings before a DOM selection is made.
function filePreviewText(content: string): string {
	return content.replace(/\r\n?/gu, "\n");
}

function quoteFile(): void {
	const preview = filesView.preview;
	const displayed = preview?.content && filePreviewText(preview.content);
	const code = appRoot.querySelector(".files-preview code");
	const excerpt = selectionIn(code);
	if (
		!preview ||
		preview.modifiedAt === undefined ||
		preview.stale ||
		!excerpt ||
		!displayed?.includes(excerpt)
	) {
		pushNotice("warning", "请在当前文件预览中选择要引用的文字。如果文件已变化，请先刷新。");
		return;
	}
	// A DOM range distinguishes identical occurrences and backwards selections.
	const selection = window.getSelection?.();
	let start = displayed.indexOf(excerpt);
	if (code && selection?.rangeCount) {
		const prefix = selection.getRangeAt(0).cloneRange();
		prefix.selectNodeContents(code);
		const range = selection.getRangeAt(0);
		prefix.setEnd(range.startContainer, range.startOffset);
		start = prefix.toString().length;
	}
	if (!displayed.startsWith(excerpt, start)) {
		pushNotice("warning", "请重新选择文件预览中的原文。");
		return;
	}
	insertReference({
		...quoteReference(preview.path, excerpt),
		file: {
			path: preview.path,
			modifiedAt: preview.modifiedAt,
			size: preview.size,
			offset: preview.offset ?? 0,
			start,
			excerpt,
		},
	});
}

function changeReference(index: number, action: "remove" | "keep" | "update"): void {
	const key = currentComposerAttachmentKey();
	if (!key || !mainDraftEdit().allowed || composing || submitPending || checkingReferences) return;
	const next =
		action === "remove"
			? references.remove(key, draft, index)
			: references.resolve(key, draft, index, action === "keep");
	if (next === draft) {
		pushNotice("warning", "引用已变化或替换后超出草稿长度上限，请重新核对。");
		return;
	}
	draft = next;
	draftDirty = true;
	skillCursor = draft.length;
	scheduleDraftSave();
	render();
	moveDraftCursor(draft.length);
}

async function checkQuotedFiles(files: NonNullable<DraftReference["file"]>[], delivery?: "steer"): Promise<void> {
	if (checkingReferences) return;
	const { projectId, session, epoch, runtime } = state;
	const original = draft;
	const originalControl = controlToken;
	const attachmentIds = composerAttachments.map(item => item.id);
	const current = () =>
		canSend() &&
		originalControl === controlToken &&
		projectId === state.projectId &&
		epoch === state.epoch &&
		sameSession(session, state.session) &&
		original === draft &&
		runtime?.scope.generation === state.runtime?.scope.generation &&
		runtime?.steeringRunId === state.runtime?.steeringRunId &&
		runtime?.status === state.runtime?.status &&
		composerAttachments.length === attachmentIds.length &&
		composerAttachments.every((item, i) => item.id === attachmentIds[i]);
	checkingReferences = true;
	render();
	try {
		for (const file of files) {
			const { start, excerpt } = file;
			let offset = file.offset ?? 0;
			let content = "";
			let trailingCR = false;
			let fresh: WorkspaceFilePreviewView | undefined;
			// Previews can span several UTF-8 pages. Page offsets count bytes,
			// while the selection and the decoded text use UTF-16 code units.
			while (start !== undefined && excerpt && content.length < start + excerpt.length) {
				const result = await awaitCommand(
					manualCommand(
						{
							type: "files.preview",
							path: file.path,
							target: { kind: "workspace", projectId },
							...(offset ? { offset } : {}),
						},
						"files-",
					),
				);
				if (!current()) {
					pushNotice("warning", "草稿或当前任务已变化，请重新核对后发送。");
					return;
				}
				const page = result?.data?.preview as WorkspaceFilePreviewView | undefined;
				if (
					!result?.ok ||
					!page?.content ||
					page.path !== file.path ||
					(page.offset ?? 0) !== offset ||
					(fresh && (page.modifiedAt !== fresh.modifiedAt || page.size !== fresh.size))
				) {
					fresh = undefined;
					break;
				}
				fresh = page;
				const part = trailingCR && page.content.startsWith("\n") ? page.content.slice(1) : page.content;
				content += filePreviewText(part);
				trailingCR = page.content.endsWith("\r");
				if (!page.nextOffset || page.nextOffset <= offset) break;
				offset = page.nextOffset;
			}
			const latest = start !== undefined && excerpt ? content.slice(start, start + excerpt.length) : undefined;
			if (!fresh || fresh.modifiedAt !== file.modifiedAt || fresh.size !== file.size || latest !== excerpt) {
				const replacement =
					fresh && fresh.modifiedAt !== undefined && latest?.trim()
						? {
								...quoteReference(file.path, latest),
								file: { ...file, modifiedAt: fresh.modifiedAt, size: fresh.size, excerpt: latest },
							}
						: undefined;
				references.flagChange(file, replacement);
				pushNotice("warning", file.path + " 已变化或无法核对。请比较摘录后再发送。");
				return;
			}
		}
		if (current()) submit(delivery, true);
	} finally {
		checkingReferences = false;
		render();
	}
}

function answer(requestId: string, answer: GuiInteractionAnswer): void {
	const scope = state.runtime?.scope;
	if (!scope) {
		pushNotice("error", "当前没有可答复的运行时；请刷新或重新打开工作台。");
		return;
	}
	if (!canSend()) {
		// Never let a disabled-looking card look answered: explain and keep the
		// pending card visible until the user takes control.
		pushNotice("warning", "当前窗口只读或连接不可用；这次答复没有发送。审批和回答需要先接管控制。");
		render();
		return;
	}
	if (submittingAnswers.has(requestId)) return;
	submittingAnswers.add(requestId);
	try {
		socket?.send(JSON.stringify(answerFor(scope, requestId, answer)));
	} catch {
		submittingAnswers.delete(requestId);
		pushNotice("error", "连接已断开，答复未发送。");
	}
	render();
}

/**
 * The free-answer input is a real form so Enter, IME and the button share one
 * submit path. Empty/whitespace is rejected locally; a valid answer goes out
 * as an interaction answer frame (never a queued chat message) and is guarded
 * by `submittingAnswers` so Enter + click cannot send twice.
 */
function submitQuestionForm(form: HTMLFormElement): void {
	const requestId = form.dataset.questionForm ?? "";
	if (!requestId) return;
	if (!canSend()) {
		pushNotice("warning", "当前窗口只读或连接不可用；回答没有发送。请先接管控制。");
		render();
		return;
	}
	const input = form.querySelector<HTMLInputElement>("input.free-answer");
	const value = (input?.value ?? answerDrafts.get(requestId) ?? "").trim();
	if (!value) {
		pushNotice("warning", "请先输入回答；空白内容不会发送。");
		appRoot
			.querySelector<HTMLInputElement>(
				`[data-question-form="${CSS.escape(requestId)}"] input.free-answer`,
			)
			?.focus({ preventScroll: true });
		return;
	}
	answer(requestId, { kind: "question", status: "answered", value });
}

const draftPausedInFlight = new Set<string>();

/** Put the failed prompt back into the editable composer without sending it. */
function adoptRecoveryPrompt(entryId: string): void {
	const access = mainDraftEdit();
	if (!access.allowed) {
		if (access.reason !== "readonly") pushMainDraftBlocked(access);
		return;
	}
	const entry = state.transcript.find(item => item.id === entryId);
	if (!entry?.recovery) return;
	if (entry.recovery.delivery === "unconfirmed" && !recoveryChecked.has(recoveryStorageKey(recoveryKeyOf(entry))))
		return;
	const prompt = promptForRecovery(state.transcript, entryId);
	if (prompt === undefined) {
		pushNotice("warning", "找不到这条失败消息对应的原输入，未填充草稿。");
		return;
	}
	if (prompt === "" && entry.recovery.promptHasImages) {
		pushNotice("warning", "原输入只有图片；图片无法在输入框恢复。请重新附上图片后再发送。");
		render();
		appRoot.querySelector<HTMLTextAreaElement>("#draft")?.focus({ preventScroll: true });
		return;
	}
	if (draft.trim() && draft.trim() !== prompt.trim()) {
		pushNotice("warning", "输入框已有草稿；未替换。请先处理当前草稿，再使用「编辑并重发」。");
		return;
	}
	draft = prompt;
	draftDirty = true;
	draftStatus = "idle";
	if (draftKey) cacheDraft(draftKey, draft);
	scheduleDraftSave();
	render();
	appRoot.querySelector<HTMLTextAreaElement>("#draft")?.focus({ preventScroll: true });
	if (entry.recovery.promptHasImages)
		pushNotice("warning", "原输入包含图片；这里只能恢复可编辑的文字部分，请核对后再发送。");
	else if (recoveryPromptTruncated(state.transcript, entryId))
		pushNotice("warning", "原输入超过可恢复上限，只放回了截断内容；请核对后再发送。");
	else pushNotice("info", "原输入的可编辑文字已放回输入框，尚未发送；可修改后决定是否重发。");
}

function requestRecoveryRetry(entryId: string): void {
	if (!canSend() || isRunning(state) || retryPending) return;
	const entry = state.transcript.find(item => item.id === entryId);
	if (!entry?.recovery) return;
	if (entry.recovery.delivery === "unconfirmed" && !recoveryChecked.has(recoveryStorageKey(recoveryKeyOf(entry)))) {
		pushNotice("warning", "这次请求可能未送达。请先查看最近消息，确认没有已送达的回合，再决定是否重试。");
		return;
	}
	recoveryReplay = undefined;
	if (recoveryNeedsConfirmation(entry.recovery) && recoveryConfirm !== entryId) {
		recoveryConfirm = entryId;
		render();
		return;
	}
	void sendRecoveryRetry(entryId);
}

async function sendRecoveryRetry(entryId: string): Promise<void> {
	if (retryPending) return;
	const latest = latestRecoveryEntry(state.transcript);
	if (!latest || latest.id !== entryId) return;
	const command = retryCommand(state, context(), latest.recovery?.key);
	if (!command) return;
	recoveryConfirm = undefined;
	recoveryReplay = undefined;
	retryPending = entryId;
	render();
	const result = await awaitCommand(command);
	if (retryPending === entryId) retryPending = undefined;
	if (!result) pushNotice("warning", "重试结果未确认；请检查是否出现了新的模型请求，不要再次点击。");
	else if (!result.ok) pushNotice("warning", result.message ?? "没有可继续的失败或中断回答。");
	else {
		const notice = recoveryRetryNotice(result.data as { mode?: "continue" | "replay"; calls?: { name: string }[] });
		pushNotice(notice.level, notice.message);
	}
	render();
}

/** Ask the runtime which exact calls it would replay, then show that plan. */
async function requestRecoveryReplay(entryId: string): Promise<void> {
	if (!canSend() || isRunning(state) || retryPending || recoveryReplayPending) return;
	const entry = state.transcript.find(item => item.id === entryId);
	if (!entry?.recovery) return;
	if (entry.recovery.delivery === "unconfirmed" && !recoveryChecked.has(recoveryStorageKey(recoveryKeyOf(entry)))) {
		pushNotice("warning", "这次请求可能未送达。请先查看最近消息，确认没有已送达的回合，再决定是否重跑工具。");
		return;
	}
	if (!recoveryCanRequestReplay(entry.recovery)) {
		pushNotice("warning", "这一轮没有可重新执行的失败工具批次；请使用继续回答，已记录的工具结果会保留。");
		return;
	}
	const recoveryId = recoveryKeyOf(entry);
	const command = retryPlanCommand(state, context(), recoveryId);
	if (!command) return;
	recoveryConfirm = undefined;
	recoveryReplay = undefined;
	recoveryReplayPending = recoveryId;
	render();
	const result = await awaitCommand(command);
	if (recoveryReplayPending === recoveryId) recoveryReplayPending = undefined;
	if (!result) pushNotice("warning", "重放计划未确认；请核对最近消息后再试。");
	else if (!result.ok) pushNotice("warning", result.message ?? "读取重放计划失败。");
	else {
		const plan = (result.data as { plan?: RetryPlanWire } | undefined)?.plan;
		if (!plan?.retryable) pushNotice("warning", "没有可重试的失败或中断回答。");
		else if (plan.mode !== "replay" || plan.calls.length === 0)
			pushNotice("warning", "运行端当前只会继续这一轮，不会重新执行工具；已记录的结果会保留。");
		else {
			const latest = latestRecoveryEntry(state.transcript);
			if (!latest || recoveryKeyOf(latest) !== recoveryId)
				pushNotice("warning", "会话或待恢复消息已变化，请重新核对最近消息。");
			else recoveryReplay = { recoveryId, calls: plan.calls };
		}
	}
	render();
}

async function sendRecoveryReplay(entryId: string): Promise<void> {
	if (retryPending) return;
	const latest = latestRecoveryEntry(state.transcript);
	if (!latest || latest.id !== entryId) return;
	const recoveryId = recoveryKeyOf(latest);
	const shown = recoveryReplay;
	if (!shown || shown.recoveryId !== recoveryId) return;
	const plan = recoveryReplayPlan(latest.recovery, shown.calls);
	if (!plan) {
		recoveryReplay = undefined;
		render();
		return;
	}
	const command = retryCommand(state, context(), latest.recovery?.key, plan.callIds);
	if (!command) return;
	recoveryReplay = undefined;
	retryPending = entryId;
	render();
	const result = await awaitCommand(command);
	if (retryPending === entryId) retryPending = undefined;
	if (!result) pushNotice("warning", "重放结果未确认；请检查是否出现了新的工具执行，不要再次点击。");
	else if (!result.ok) pushNotice("warning", result.message ?? "没有可重放的工具批次。");
	else {
		const receipt = result.data as { mode?: "continue" | "replay"; calls?: { name: string }[] } | undefined;
		if (receipt?.mode === "replay") {
			const notice = recoveryRetryNotice(receipt);
			pushNotice(notice.level, notice.message);
		} else {
			pushNotice("warning", "运行端没有确认重新执行工具；请核对最近消息，不要再次点击。");
		}
	}
	render();
}

async function dismissRecovery(entryId: string): Promise<void> {
	if (!canSend()) return;
	const entry = state.transcript.find(item => item.id === entryId);
	const recoveryId = entry ? recoveryKeyOf(entry) : entryId;
	const command = dismissRecoveryCommand(state, recoveryId, context());
	if (!command) return;
	const key = recoveryStorageKey(recoveryId);
	dismissedRecoveryLocal.add(key);
	recoveryConfirm = undefined;
	recoveryReplay = undefined;
	render();
	const result = await awaitCommand(command);
	if (!result?.ok) {
		dismissedRecoveryLocal.delete(key);
		if (result) pushNotice("warning", result.message ?? "放弃失败恢复失败；恢复操作仍可用。");
		render();
	}
}

function checkRecoveryHistory(entryId: string): void {
	if (!canSend() || !state.session) return;
	const entry = state.transcript.find(item => item.id === entryId);
	if (!entry?.recovery) return;
	openPreview(state.session, { recoveryCheck: recoveryStorageKey(recoveryKeyOf(entry)) });
}

function copyRecoveryDiagnostic(entryId: string): void {
	const entry = state.transcript.find(item => item.id === entryId);
	if (!entry) return;
	const model = state.runtime?.model;
	const text = recoveryDiagnostic(entry, {
		model: model ? `${model.provider}/${model.id}` : undefined,
		session: state.session ? `${state.session.presetId}/${state.session.sessionId}` : undefined,
		at: entry.at,
	});
	const copy = navigator.clipboard?.writeText(text);
	if (!copy) {
		pushNotice("warning", "浏览器未提供复制接口；诊断信息已输出到控制台。");
		console.log(text);
		return;
	}
	void copy.then(
		() => pushNotice("success", "诊断信息已复制。"),
		() => pushNotice("warning", "浏览器未允许复制；诊断信息已输出到控制台。"),
	);
	console.log(text);
}

function checkRecoveryConnection(): void {
	pushNotice(
		"info",
		"工作台连接正常。模型请求由当前供应商处理；可在「设置 → 模型」切换模型，或在终端检查供应商登录与网络。",
	);
	if (canSend()) {
		activePanel = "runtime";
		render();
	}
}

async function requestCompact(): Promise<void> {
	if (!canSend() || compactPending || isRunning(state)) return;
	const command = compactCommand(state, context());
	if (!command) return;
	compactPending = true;
	render();
	const result = await awaitCommand(command);
	compactPending = false;
	if (!result) pushNotice("warning", "整理上下文的结果未确认；稍后按实际运行状态核对。");
	else if (!result.ok) pushNotice("warning", result.message ?? "整理上下文未开始。");
	else pushNotice("info", "已开始整理上下文；期间发送的消息会排队。");
	render();
}

async function runGoalAction(action: "pause" | "resume" | "drop"): Promise<void> {
	if (!canSend() || goalActionPending) return;
	const command = goalCommand(state, action, context());
	if (!command) return;
	goalActionPending = action;
	render();
	const result = await awaitCommand(command);
	goalActionPending = undefined;
	if (!result) pushNotice("warning", "目标操作结果未确认；请重新读取当前运行状态。");
	else if (!result.ok) pushNotice("warning", result.message ?? "目标操作被拒绝。");
	else
		pushNotice(
			"info",
			action === "pause" ? "目标已暂停；计划、模式和预设控件已恢复。" : action === "resume" ? "目标已继续，已提交本轮续跑请求；需要下一轮时请先暂停目标，再点击继续。" : "目标已放弃。",
		);
	render();
}

let pausedEditor: PausedEditor | undefined;
// Never write edit buffers or their images to shared drafts or browser storage.
const localMessageEdits = new Map<string, PausedEditor>();

function latestForkSource(): string | undefined {
	return state.transcript.findLast(entry => entry.forkable && !entry.streaming && entry.sourceId)?.sourceId;
}

function latestRequest(): TranscriptEntry | undefined {
	return state.transcript.findLast(entry => entry.role === "user" && !entry.steering);
}

async function editSentRequest(entry: TranscriptEntry): Promise<void> {
	const session = state.session;
	const projectId = state.projectId;
	if (
		!session ||
		!projectId ||
		pausedEditor ||
		entry !== latestRequest() ||
		!mainDraftEdit().allowed ||
		submitPending ||
		isRunning(state)
	)
		return;
	const images = entry.images ?? [];
	const editor = new PausedEditor({ id: entry.id, text: entry.text, imageCount: images.length }, "sent", () => {
		// Only an explicit fork can move this edit to another session. It is
		// then an independent new request, not an edit of the fork's last row.
		if (!sameSession(session, state.session)) return true;
		const latest = latestRequest();
		return (
			latest?.id === entry.id &&
			sameEntryText(entry, latest) &&
			JSON.stringify(latest.images ?? []) === JSON.stringify(images)
		);
	});
	pausedEditor = editor;
	if (entry.truncated) editor.busy = "loading";
	render();
	const current = () =>
		pausedEditor === editor && sameSession(session, state.session) && projectId === state.projectId;
	try {
		if (entry.truncated) {
			if ((entry.totalLength ?? 0) > MAX_CHAT_MESSAGE_CHARS) throw new Error("原请求过长，请引用需要的段落。");
			const fetched = await fetchEntryText(session, entry, 0, current);
			if (!current()) return;
			if (!fetched || fetched.text.length > MAX_CHAT_MESSAGE_CHARS)
				throw new Error("无法载入完整原文，请引用需要的段落。");
			editor.text = fetched.text;
		}
		const original: ImageAttachmentWire[] = [];
		for (const image of images) {
			if (!image.available || !entry.sourceId) throw new Error("原图尚未保存或已不可用，未载入不完整的请求。");
			const result = await awaitCommand(
				manualCommand(
					{
						type: "attachments.read",
						target: { kind: "workspace", projectId },
						session,
						sourceId: entry.sourceId,
						imageIndex: image.imageIndex,
					},
					"attachment-",
				),
			);
			if (!current()) return;
			const originalImage = (result?.data?.attachment as { image?: AttachmentImageWire } | undefined)?.image;
			const prefix = originalImage && "data:" + originalImage.mimeType + ";base64,";
			if (!result?.ok || !originalImage || !prefix || !originalImage.dataUrl.startsWith(prefix))
				throw new Error(result?.message ?? "图片读取失败，未载入不完整的请求。");
			original.push({ mimeType: originalImage.mimeType, data: originalImage.dataUrl.slice(prefix.length) });
		}
		if (!editor.sourceMatches()) throw new Error("最近请求已变化，请重新选择。");
		editor.load(original, images.length);
		render();
		appRoot.querySelector<HTMLTextAreaElement>("#edited-request")?.focus();
	} catch (error) {
		if (!current()) return;
		pausedEditor = undefined;
		pushNotice("warning", error instanceof Error ? error.message : "原请求读取失败。");
		render();
	}
}

function sendEditedRequest(editor: PausedEditor): void {
	if (
		editor !== pausedEditor ||
		editor.kind !== "sent" ||
		editor.conflict ||
		!editor.sourceMatches() ||
		editor.busy ||
		composing ||
		submitPending ||
		!canSend()
	)
		return;
	const images = editor.images.map(imageAttachmentWire);
	const command = submitCommand(state, editor.text, context(), undefined, images.length ? images : undefined);
	if (
		switchingSession ||
		isRunning(state) ||
		state.runtime?.reviewRunning ||
		modelChangePending ||
		!mainDraftEdit().allowed
	)
		editor.error = "请先处理主草稿冲突并等待当前任务完成。";
	else if (unconfirmedSubmit()) editor.error = "上次发送未确认，请先核对历史。";
	else if (editor.images.length && !currentModelSupportsImages()) editor.error = "当前模型不支持图片。";
	else if (parseWorkbenchSlash(editor.text) || /^\s*\$\S/.test(editor.text))
		editor.error = "命令和技能请在主输入框单独发起。";
	else if (!command) editor.error = "请输入消息或添加图片。";
	else if (send(command)) {
		editor.busy = "saving";
		editor.error = undefined;
		submitPending = {
			commandId: command.commandId,
			text: editor.text,
			key: draftKey,
			projectId: state.projectId,
			edited: editor,
		};
	}
	render();
}

let pendingForkEditor: { editor: PausedEditor; projectId: string; destination: SessionKey } | undefined;

async function forkEditedRequest(editor: PausedEditor): Promise<void> {
	const source = latestForkSource();
	const session = state.session;
	const projectId = state.projectId;
	if (
		!session ||
		!source ||
		!projectId ||
		editor !== pausedEditor ||
		editor.kind !== "sent" ||
		editor.conflict ||
		!editor.sourceMatches() ||
		!canSend() ||
		composing ||
		editor.busy
	)
		return;
	// The original draft remains owned by the old session. Only this independent
	// buffer may follow a successful, explicitly requested fork.
	pausedEditor = undefined;
	const destination = await forkSession(session, source);
	if (!canSend() || projectId !== state.projectId || pausedEditor) return;
	if (!destination) {
		if (sameSession(session, state.session)) pausedEditor = editor;
	} else if (sameSession(destination, state.session)) pausedEditor = editor;
	else if (sameSession(session, state.session)) pendingForkEditor = { editor, projectId, destination };
	render();
}

async function openPausedEditor(id: string): Promise<void> {
	const target = state.runtime?.scope;
	const item = state.runtime?.pausedMessages?.find(entry => entry.id === id);
	if (!target || !item || !canSend() || switchingSession || pausedEditor || draftPausedInFlight.has(id)) return;
	// Saving even an image-only edit replaces the pause ID in the worker.
	const editor = new PausedEditor(
		item,
		"paused",
		() =>
			state.runtime?.pausedMessages?.some(
				current =>
					current.id === item.id &&
					current.pausedAt === item.pausedAt &&
					current.text === item.text &&
					current.imageCount === item.imageCount &&
					current.queue === item.queue,
			) ?? false,
	);
	pausedEditor = editor;
	render();
	if (item.imageCount) {
		const result = await awaitCommand(manualCommand({ type: "chat.paused.read", target, pauseId: id }));
		if (pausedEditor !== editor) return;
		try {
			if (!result?.ok) throw new Error(result?.message ?? "暂停附件读取失败，请重试。");
			editor.load(result.data?.images as ImageAttachmentWire[], item.imageCount);
		} catch (error) {
			pausedEditor = undefined;
			pushNotice("warning", error instanceof Error ? error.message : "无法读取暂停附件。");
		}
		render();
	}
	appRoot.querySelector<HTMLTextAreaElement>("#paused-text")?.focus();
}

async function savePausedEditor(editor: PausedEditor): Promise<void> {
	const target = state.runtime?.scope;
	if (
		editor !== pausedEditor ||
		editor.conflict ||
		!editor.sourceMatches() ||
		editor.busy ||
		!canSend() ||
		!target ||
		composing
	)
		return;
	if (!editor.text.trim() && !editor.images.length) {
		editor.error = "请输入消息或添加图片。";
		render();
		return;
	}
	editor.busy = "saving";
	editor.error = undefined;
	render();
	const result = await awaitCommand(
		manualCommand({
			type: "chat.paused.edit",
			target,
			pauseId: editor.id,
			text: editor.text,
			...(editor.images.length ? { images: editor.images.map(imageAttachmentWire) } : {}),
		}),
	);
	if (editor !== pausedEditor) return;
	editor.busy = undefined;
	if (result?.ok) pausedEditor = undefined;
	else editor.error = result?.message ?? "保存结果未确认，请先核对暂停列表。";
	render();
}

function bindPausedEditor(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-edit-paused]"))
		button.addEventListener("click", () => void openPausedEditor(button.dataset.editPaused!));
	const editor = pausedEditor;
	if (!editor) return;
	appRoot.querySelector("[data-editor-copy]")?.addEventListener("click", async () => {
		if (!(await copyText(editor.text))) pushNotice("warning", "复制失败，请选中文字手动复制。");
	});
	const field = appRoot.querySelector<HTMLTextAreaElement>(
		editor.kind === "sent" ? "#edited-request" : "#paused-text",
	);
	if (!field) return;
	field.addEventListener("input", () => {
		if (editor !== pausedEditor || !canSend() || editor.conflict || editor.busy) return;
		editor.text = field.value;
	});
	field.addEventListener("compositionstart", () => {
		composing = true;
	});
	field.addEventListener("compositionend", () => {
		composing = false;
		if (editor === pausedEditor && canSend() && !editor.conflict && !editor.busy) editor.text = field.value;
		if (renderPending) {
			renderPending = false;
			render();
		}
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-paused-remove]"))
		button.addEventListener("click", () => {
			if (pausedEditor !== editor || editor.busy || !canSend() || editor.conflict) return;
			editor.images.splice(Number(button.dataset.pausedRemove), 1);
			render();
		});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-paused-pick]")) {
		const index = Number(button.dataset.pausedPick);
		const picker = appRoot.querySelector<HTMLInputElement>(`[data-paused-replace="${index}"]`)!;
		button.addEventListener("click", () => picker.click());
		picker.addEventListener("change", () => {
			const file = picker.files?.[0];
			if (pausedEditor !== editor || !file || editor.busy || !canSend() || editor.conflict) return;
			const pending = editor.attach(file, index);
			render();
			void pending.then(() => {
				if (pausedEditor !== editor) return;
				render();
				appRoot.querySelector<HTMLButtonElement>("[data-paused-save]")?.focus();
			});
		});
	}
	appRoot.querySelector("[data-paused-cancel]")?.addEventListener("click", () => {
		if (pausedEditor !== editor || editor.busy === "saving") return;
		pausedEditor = undefined;
		render();
	});
	appRoot.querySelector("[data-editor-send]")?.addEventListener("click", () => sendEditedRequest(editor));
	appRoot.querySelector("[data-editor-fork]")?.addEventListener("click", () => void forkEditedRequest(editor));
	appRoot.querySelector("[data-paused-save]")?.addEventListener("click", () => void savePausedEditor(editor));
}

async function resumePaused(id: string): Promise<void> {
	if (!canSend()) return;
	const command = resumePausedCommand(state, id, context());
	if (!command) return;
	const result = await awaitCommand(command);
	if (!result) {
		pushNotice("warning", "继续操作的结果未确认；请刷新后核对暂停列表，避免重复发送。");
		return;
	}
	if (!result.ok) pushNotice("warning", result.message ?? "这条消息未能继续；仍保持暂停。");
}

async function discardPaused(id: string): Promise<void> {
	if (!canSend()) return;
	const command = discardPausedCommand(state, id, context());
	if (!command) return;
	const result = await awaitCommand(command);
	if (!result) pushNotice("warning", "丢弃操作的结果未确认；请刷新后核对暂停列表。");
	else if (!result.ok) pushNotice("warning", result.message ?? "丢弃失败；消息仍保持暂停。");
}

async function draftPaused(id: string): Promise<void> {
	if (draftPausedInFlight.has(id) || !draftKey) return;
	const access = mainDraftEdit();
	if (!access.allowed) {
		pushMainDraftBlocked(access, "只读窗口不能把暂停消息转为草稿；接管控制后重试。");
		return;
	}
	const key = draftKey;
	const projectId = state.projectId;
	draftPausedInFlight.add(id);
	try {
		if ((draftDirty || draftSave) && !(await flushDraft())) {
			pushNotice("warning", "当前草稿尚未保存，消息仍保持暂停。");
			return;
		}
		if (
			!canSend() ||
			switchingSession ||
			draftKey !== key ||
			draftDirty ||
			draftConflict ||
			draftConflictRead ||
			draftNeedsServer ||
			taskDraftChoicePending() ||
			projectId !== state.projectId
		)
			return;
		const command = draftPausedCommand(state, id, context());
		if (!command) return;
		const result = await awaitCommand(command);
		if (!result) {
			pushNotice("warning", "转为草稿的结果未确认，请重新连接后核对草稿和暂停列表。消息不会自动发送。");
			return;
		}
		if (!result.ok) {
			pushNotice("warning", result.message ?? "转为草稿失败，消息仍保持暂停。");
			return;
		}
		if (result.data?.status !== "drafted") {
			pushNotice("warning", "这条消息已经处理过，未再次放回输入框。");
			return;
		}
		const ui = result.data.ui as WorkbenchState["ui"];
		if (ui && acceptDraftUiRevision(projectId, state.projectId, ui.revision, state.ui?.revision ?? 0)) {
			state = { ...state, ui };
			if (draftDirty) noteServerDraftChange();
			else syncDraftFromServer();
		}
		pushNotice("info", "已转为草稿，尚未发送。");
	} finally {
		draftPausedInFlight.delete(id);
	}
}

async function resumeAllPaused(): Promise<void> {
	if (!canSend()) return;
	const ids = (state.runtime?.pausedMessages ?? []).map(item => item.id);
	for (const id of ids) {
		const command = resumePausedCommand(state, id, context());
		if (!command) continue;
		const result = await awaitCommand(command);
		if (!result) {
			pushNotice("warning", "批量继续的结果未确认；请刷新后核对暂停列表，避免重复发送。");
			return;
		}
		if (!result.ok) {
			pushNotice("warning", result.message ?? "部分消息未能继续；其余消息仍保持暂停。");
			return;
		}
	}
}

async function discardAllPaused(): Promise<void> {
	if (!canSend()) return;
	const ids = (state.runtime?.pausedMessages ?? []).map(item => item.id);
	for (const id of ids) {
		const command = discardPausedCommand(state, id, context());
		if (!command) continue;
		const result = await awaitCommand(command);
		if (!result) {
			pushNotice("warning", "批量丢弃的结果未确认；请刷新后核对暂停列表。");
			return;
		}
		if (!result.ok) {
			pushNotice("warning", result.message ?? "部分消息丢弃失败；其余消息仍保持暂停。");
			return;
		}
	}
}

interface ToolReadingPosition {
	open: Set<string | undefined>;
	focusedSummary?: string | null;
}

function toolReadingPosition(transcript: HTMLElement): ToolReadingPosition {
	const focused = document.activeElement;
	return {
		open: new Set(
			[...transcript.querySelectorAll<HTMLElement>("[data-tool-disclosure][open]")].map(
				details => details.dataset.toolDisclosure,
			),
		),
		focusedSummary:
			transcript.contains(focused) && focused?.matches("summary")
				? focused.parentElement?.getAttribute("data-tool-disclosure")
				: undefined,
	};
}

function restoreToolReadingPosition(transcript: HTMLElement, position: ToolReadingPosition): void {
	for (const details of transcript.querySelectorAll<HTMLElement>("[data-tool-disclosure]")) {
		const key = details.dataset.toolDisclosure;
		if (position.open.has(key)) details.setAttribute("open", "");
		if (key && position.focusedSummary === key)
			details.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
	}
}

function canFillStarter(): boolean {
	return (
		!!state.session &&
		!!draftKey &&
		draftProjectId === state.projectId &&
		sameDraftKey(draftKey, mainDraftKey(state.session)) &&
		state.runtime?.status === "idle" &&
		!state.transcript.length &&
		!draft &&
		!composerAttachments.length &&
		!submitPending &&
		!unconfirmedSubmit() &&
		!uiReader &&
		!permissionConfirm &&
		!permissionChangePending &&
		mainDraftEdit().allowed
	);
}

function liveTranscriptContent(): string {
	if (state.session && state.runtime?.status === "idle" && !state.transcript.length && !readerCommand)
		return renderSessionStart(state.cwd, state.runtime, canFillStarter());
	return renderTranscript(
		state.transcript.map(entry => displayEntry(state.session, entry)),
		renderLiveEntry,
		{
			jobs: state.runtime?.jobs,
			canOpenLogs: canSend(),
			showTrailingChanges: !isRunning(state),
			fileActions: canSend(),
			workspacePath: state.cwd,
			canRestore: canSend(),
		},
	);
}

function renderLiveEntry(entry: TranscriptEntry): string {
	return renderEntry(entry, undefined, false, state.session, { live: true, surface: "main" });
}

function answerOptions(
	projectId: string | undefined,
	session: SessionKey,
	entry: TranscriptEntry,
	surface: EntrySurface,
): AnswerRenderOptions {
	return {
		projectId: projectId ?? "",
		presetId: session.presetId,
		sessionId: session.sessionId,
		surface,
		entryId: entry.id,
		streaming: !!entry.streaming,
		truncated: !!entry.truncated,
		shownOffset: entry.shownOffset ?? 0,
	};
}

/** A deferred rebuild can hide a withdrawal. Even an immediate rebuild can
 * reuse a key and card signature for a different persisted message. */
function invalidateWithdrawnCards(before: WorkbenchState, incoming: ReadonlyMap<string, TranscriptEntry>): void {
	const session = before.session;
	if (!session) return;
	const deferred = composing || renderPending || isIntelligentUiInteracting();
	for (const source of before.transcript) {
		if (source.role !== "assistant") continue;
		const next = incoming.get(source.id);
		if (source === next) continue;
		const replaced = !!next && !sameEntrySource(source, next);
		if (!replaced && (!deferred || sameEntryText(source, next))) continue;
		const previous = displayEntry(session, source);
		if (!hasCardMarker(previous.text)) continue;
		const scope = answerOptions(before.projectId, session, next ?? previous, "main");
		const confirmed = new Map<string, string>();
		if (replaced || next?.role !== "assistant") {
			forgetIntelligentUiAnswer(scope);
			intelligentUiStore.pruneScope(intelligentUiKeyPrefix(scope), confirmed);
			continue;
		}
		// A plain append after a newline cannot change a confirmed card.
		if (
			!previous.truncated &&
			!next.truncated &&
			previous.text.endsWith("\n") &&
			next.text.startsWith(previous.text)
		)
			continue;
		const answer = renderAssistantAnswer(entryVisibleText(next), scope);
		for (const block of answer.mountBlocks) if (block.kind === "card") confirmed.set(block.key, block.sig);
		intelligentUiStore.pruneScope(intelligentUiKeyPrefix(scope), confirmed);
	}
}

function renderLiveEntries(updates: TranscriptEntry[]): boolean {
	const transcript = appRoot.querySelector<HTMLElement>(".chat > .transcript");
	if (!transcript || renderPending) return false;
	if (!updates.length) return true;
	const fullRebuild =
		updates.some(entry => entry.role === "tool" || entry.role === "user") ||
		!!transcript.lastElementChild?.matches(".turn-changes");
	if (fullRebuild && isIntelligentUiInteracting()) {
		// Defer the whole-transcript rebuild until the drag/edit/menu ends.
		intelligentUiDeferredRender = true;
		return true;
	}
	const follow = atTranscriptEnd(transcript);
	const top = transcript.scrollTop;
	const anchor = follow ? undefined : captureTranscriptAnchor(transcript);
	if (fullRebuild) {
		const position = toolReadingPosition(transcript);
		const active = document.activeElement;
		const focused = transcript.contains(active) ? active?.getAttribute("data-entry-id") : undefined;
		const id = transcript.contains(active) ? active?.id : undefined;
		const cardFocus = captureIntelligentUiFocus(document, transcript);
		const previousCards = confirmedCardStates(transcript);
		disposeIntelligentUiWithin(transcript);
		transcript.innerHTML = liveTranscriptContent();
		reconcileConfirmedCardStates(intelligentUiStore, previousCards, confirmedCardStates(transcript));
		restoreToolReadingPosition(transcript, position);
		hydrateIntelligentUiRoot(transcript, false);
		restoreIntelligentUiFocus(document, transcript, cardFocus);
		if (id) document.getElementById(id)?.focus({ preventScroll: true });
		else if (focused)
			transcript
				.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focused)}"]`)
				?.focus({ preventScroll: true });
		if (!follow && !restoreTranscriptAnchor(transcript, anchor)) transcript.scrollTop = top;
	} else {
		const changedIds = new Set(updates.map(entry => entry.id));
		transcript.querySelector(":scope > .empty")?.remove();
		for (const entry of state.transcript) {
			if (!changedIds.has(entry.id)) continue;
			const displayed = displayEntry(state.session, entry);
			const html = renderLiveEntry(displayed);
			const selector = `[data-entry-id="${CSS.escape(entry.id)}"]`;
			const current = transcript.querySelector<HTMLElement>(selector);
			if (current) {
				const focused = current === document.activeElement;
				const container = document.createElement("div");
				container.innerHTML = html;
				const nextEntry = container.firstElementChild as HTMLElement | null;
				const cardFocus = captureIntelligentUiFocus(document, current);
				const answer = nextEntry ? patchAnswerEntry(current, nextEntry, intelligentUiStore) : undefined;
				if (answer) {
					// Kept card nodes stay in place; only new placeholders are hydrated.
					hydrateIntelligentUiRoot(answer, false);
					restoreIntelligentUiFocus(document, answer, cardFocus);
				} else {
					disposeIntelligentUiWithin(current);
					current.outerHTML = html;
					const inserted = transcript.querySelector<HTMLElement>(selector);
					if (inserted) {
						hydrateIntelligentUiRoot(inserted, false);
						restoreIntelligentUiFocus(document, inserted, cardFocus);
					}
				}
				if (focused) transcript.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
			} else {
				transcript.insertAdjacentHTML("beforeend", html);
				const inserted = transcript.lastElementChild as HTMLElement | null;
				if (inserted?.matches(selector)) {
					hydrateIntelligentUiRoot(inserted, false);
				}
			}
		}
		if (!follow && !restoreTranscriptAnchor(transcript, anchor)) transcript.scrollTop = top;
	}
	pruneIntelligentUiAnswerCacheFromRoot(appRoot);
	if (follow) transcript.scrollTop = transcript.scrollHeight;
	updateNewMessages(!follow);
	updateReplyStatus();
	return true;
}

interface TranscriptScrollAnchor {
	id: string;
	/** Distance from the transcript's viewport top to the first visible entry. */
	offset: number;
}

function captureTranscriptAnchor(transcript: HTMLElement): TranscriptScrollAnchor | undefined {
	if (typeof transcript.getBoundingClientRect !== "function") return undefined;
	const viewport = transcript.getBoundingClientRect();
	if (!viewport.height) return undefined;
	for (const element of transcript.querySelectorAll<HTMLElement>("[data-entry-id]")) {
		if (typeof element.getBoundingClientRect !== "function") continue;
		const rect = element.getBoundingClientRect();
		if (rect.bottom < viewport.top) continue;
		const id = element.dataset.entryId;
		if (id) return { id, offset: rect.top - viewport.top };
	}
	return undefined;
}

/**
 * Keep the entry a reader is looking at in place when a streaming block changes
 * height above it. Browser scroll anchoring cannot help after an outerHTML
 * replacement, and following the bottom here would discard an upward read.
 */
function restoreTranscriptAnchor(transcript: HTMLElement, anchor: TranscriptScrollAnchor | undefined): boolean {
	if (!anchor || typeof transcript.getBoundingClientRect !== "function") return false;
	const element = transcript.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(anchor.id)}"]`);
	if (!element || typeof element.getBoundingClientRect !== "function") return false;
	const viewport = transcript.getBoundingClientRect();
	const rect = element.getBoundingClientRect();
	const delta = rect.top - viewport.top - anchor.offset;
	if (Number.isFinite(delta) && Math.abs(delta) > 0.5) transcript.scrollTop += delta;
	return true;
}

function atTranscriptEnd(transcript: HTMLElement): boolean {
	return transcript.scrollTop + transcript.clientHeight >= transcript.scrollHeight - 24;
}

function updateNewMessages(visible: boolean): void {
	hasNewMessages = visible;
	const button = appRoot.querySelector<HTMLButtonElement>("#latest-message");
	if (button) button.hidden = !visible;
}

interface ReplyStatus {
	label: string;
	since?: number;
	note?: string;
	jump?: { label: string; requestId: string } | { label: string; entryId: string };
}

function replyStatus(): ReplyStatus | undefined {
	const runtime = state.runtime;
	const pending = runtimePending(state);
	const request = pending.find(item => item.kind !== "question") ?? pending[0];
	const activity = runtime?.activity;
	if (state.status !== "open" || replay)
		return runtime && (runtime.status !== "idle" || request || runtime.jobs.some(job => job.status === "running"))
			? { label: "正在确认运行状态" }
			: undefined;
	if (request)
		return {
			label: request.kind === "question" ? "等待你回答" : "等待你批准",
			since: request.createdAt,
			jump: { label: request.kind === "question" ? "查看问题" : "查看审批", requestId: request.requestId },
		};
	if (runtime?.status === "stopping") return { label: "正在停止" };
	if (activity?.kind === "retry") {
		const attempt = activity.attempt ?? 1;
		const max = activity.maxAttempts ?? 1;
		const remaining =
			activity.retryAt === undefined ? 0 : Math.max(0, Math.ceil((activity.retryAt - Date.now()) / 1000));
		return {
			label:
				remaining > 0
					? `正在重试模型请求 · ${remaining} 秒后进行第 ${attempt}/${max} 次尝试`
					: `正在重试模型请求 · 第 ${attempt}/${max} 次尝试`,
			since: activity.since,
			...(activity.errorMessage
				? { note: `上次错误 · ${activity.errorMessage.length > 120 ? `${activity.errorMessage.slice(0, 120)}…` : activity.errorMessage}` }
				: {}),
		};
	}
	if (activity?.kind === "compacting") {
		return {
			label: "正在整理上下文",
			since: activity.since,
			note: "整理期间发送的消息会排队；可以停止整理，或等待完成后再切换会话。",
		};
	}
	if (!isRunning(state)) return;
	if (activity?.kind === "tool") {
		const entry = state.transcript.findLast(item => item.tool?.callId === activity.toolCallId);
		return {
			label: activity.toolName === "bash" ? "正在处理命令" : `正在执行工具 · ${activity.toolName}`,
			since: activity.since,
			...(entry ? { jump: { label: "查看工具调用", entryId: entry.id } } : {}),
		};
	}
	if (activity?.kind === "thinking") return { label: "模型正在思考", since: activity.since };
	const streaming = state.transcript.findLast(entry => entry.streaming);
	if (activity?.kind === "reply" || (!activity && streaming))
		return {
			label: "正在输出正文",
			since: activity?.since,
			...(streaming ? { jump: { label: "查看当前回复", entryId: streaming.id } } : {}),
		};
	const lastTool = activity?.kind === "model" || activity?.kind === "preparing" ? activity.lastTool : undefined;
	return {
		label: activity?.kind === "model" ? "等待模型响应" : "正在准备下一步",
		since: activity?.since,
		...(lastTool
			? {
					note: `上一步 · ${lastTool.name === "bash" ? "命令" : lastTool.name}${lastTool.failed ? "失败" : "已结束"}`,
				}
			: {}),
	};
}

function updateReplyStatus(): void {
	const bar = appRoot.querySelector<HTMLElement>("#run-status");
	if (!bar) return;
	const progress = replyStatus();
	const jobs = state.status === "open" && !replay ? runningJobs() : [];
	const label = bar.querySelector("#reply-status");
	if (label && label.textContent !== (progress?.label ?? "")) label.textContent = progress?.label ?? "";
	const note = bar.querySelector<HTMLElement>("#reply-note");
	if (note) {
		note.hidden = !progress?.note;
		if (note.textContent !== (progress?.note ?? "")) note.textContent = progress?.note ?? "";
	}
	const jump = bar.querySelector<HTMLButtonElement>("#reply-jump");
	if (jump) {
		jump.hidden = !progress?.jump;
		if (jump.textContent !== (progress?.jump?.label ?? "")) jump.textContent = progress?.jump?.label ?? "";
	}
	const commands = bar.querySelector<HTMLButtonElement>("#running-jobs");
	if (commands) {
		commands.hidden = !jobs.length;
		commands.disabled = !canSend();
		const text = jobs.length ? `${jobs.length} 条命令运行中 · ${jobs.length > 1 ? "查看最新日志" : "查看日志"}` : "";
		if (commands.textContent !== text) commands.textContent = text;
	}
	bar.hidden = !progress && !jobs.length;
	const job = progress ? undefined : jobs.at(-1);
	updateReplyClock(
		progress?.since ?? (job?.startedAt || undefined),
		job ? (jobs.length > 1 ? "最新命令已运行" : "命令已运行") : "本阶段",
	);
}

function runningJobs(): JobSummary[] {
	return state.runtime?.jobs.filter(job => job.status === "running") ?? [];
}

function updateReplyClock(since: number | undefined, labelPrefix: string): void {
	const label = appRoot.querySelector<HTMLElement>("#reply-elapsed");
	if (!label) return;
	label.hidden = since === undefined;
	if (since === undefined) {
		if (replyClock) clearTimeout(replyClock);
		replyClock = undefined;
		return;
	}
	const seconds = Math.max(0, Math.floor((Date.now() - since) / 1000));
	const minutes = Math.floor(seconds / 60);
	const text = `${labelPrefix} ${minutes ? `${minutes} 分 ` : ""}${seconds % 60} 秒`;
	if (label.textContent !== text) label.textContent = text;
	replyClock ??= setTimeout(() => {
		replyClock = undefined;
		updateReplyStatus();
	}, 1000);
}

function jumpToReplyActivity(): void {
	const jump = replyStatus()?.jump;
	if (!jump) return;
	const target =
		"requestId" in jump
			? document.getElementById(`interaction-${jump.requestId}`)
			: appRoot.querySelector<HTMLElement>(`.chat > .transcript [data-entry-id="${CSS.escape(jump.entryId)}"]`);
	if (!target) return;
	target.closest(".tool-row")?.querySelector("details")?.setAttribute("open", "");
	target.focus({ preventScroll: true });
	target.scrollIntoView?.({ block: "nearest" });
}

function taskDraftAvailability(): ReadonlyMap<string, TaskDraftAvailability> {
	const result = new Map<string, TaskDraftAvailability>();
	for (const [taskId, copies] of taskDraftCopies) {
		const extraVersions = [...copies.keys()].filter((version): version is number => typeof version === "number");
		result.set(taskId, {
			brief: !!copies.get("brief")?.text.trim(),
			personal: !!copies.get("personal")?.text.trim(),
			extraVersions,
		});
	}
	return result;
}

function currentTaskForm(): TaskForm | undefined {
	const form = taskForms.current;
	if (!form || taskForms.projectId !== state.projectId) return;
	if (taskEdits.currentKey && !sameTaskDraftScope(taskEdits.currentKey, formDraftKey(form))) return;
	return form;
}

function currentTaskPage(): TaskPageView {
	if (currentTaskForm()) return "edit";
	return selectedTask ? "detail" : "list";
}

function taskViewInput(): TaskViewInput {
	const width = window.innerWidth || document.documentElement.clientWidth || 0;
	return {
		layout: chooseTaskLayout(width - (narrowLayout?.matches ? 0 : 80)),
		projectId: state.projectId,
		project: state.project,
		selectedTaskId: selectedTask,
		filter: taskFilter,
		liveTargets:state.pending.filter(item=>item.scope.projectId===state.projectId&&!item.sideChannelId).map(item=>({
			session:{presetId:item.scope.presetId,sessionId:item.scope.sessionId},requestId:item.requestId,kind:item.kind==="question"?"answer" as const:"approval" as const,live:true,
		})),
		showArchived: showArchivedTasks,
		expandedGroups: expandedTaskGroups,
		sessions: state.sessions,
		presets: state.presets,
		viewedSession: previewSession ?? state.session,
		currentSession: state.session,
		canRead: canRead(),
		canSend: canSend(),
		control: control === true,
		switchingSession,
		running: isRunning(state),
		presetBlocked: presetSwitchBlocked(),
		taskStartPending,
		projectSaving,
		projectReaderActive: !!projectReader,
		projectError: state.projectError,
		projectFeedback,
		fragmentFeedback,
		fragmentSelection,
		fragmentBusy,
		draftConflict: !!draftConflict,
		draftSwitchDisabled: projectWriteDisabled() !== "" || !!draftConflict || !!draftConflictRead,
		taskDrafts: taskDraftAvailability(),
		unlinkedTaskSessions: new Set(unlinkedTaskSessions.keys()),
		unclearTaskStarts,
		form: currentTaskForm(),
		formProjectId: taskForms.projectId,
		editor: visibleFormDraft(),
		routeNotice: taskRouteNotice,
		panelDisclosures,
	};
}

function currentWorkbenchRoute(): WorkbenchRoute {
	return {
		main: activePanel === "project" ? "tasks" : "conversation",
		projectId: state.projectId,
		panel: activePanel && activePanel !== "project" ? activePanel : undefined,
		task: {
			page: currentTaskPage(),
			taskId: selectedTask,
			filter: taskFilter,
			scrollTop: appRoot.querySelector(".project-panel")?.scrollTop ?? 0,
			triggerId: taskDetailTrigger,
		},
	};
}

function taskBackSelector(): string {
	if (previewSession) return "#close-preview";
	if (searchOpen) return "#close-search";
	if (activePanel !== "project") return "";
	if (currentTaskPage() === "edit") return "#all-tasks";
	return taskOpenedFromList() ? "#all-tasks" : "#close-panel";
}

function taskOpenedFromList(): boolean {
	return !!selectedTask && !panelOpener?.startsWith("task-view-");
}

// The history entry contains only the number of task layers in this document.
// Return through the same controls as Escape so previews retain their opener.
let taskHistoryDepth = 0;
let taskHistoryReturning = false;
function taskHistoryActive(): boolean {
	return activePanel === "project" || !!(previewSession && taskReadingPosition);
}

function syncTaskHistory(): void {
	if (!window.history?.pushState || taskHistoryReturning) return;
	const depth = taskHistoryActive()
		? 1 + Number(taskOpenedFromList()) + Number(currentTaskPage() === "edit") + Number(!!previewSession)
		: 0;
	if (depth < taskHistoryDepth) {
		taskHistoryReturning = true;
		window.history.go(depth - taskHistoryDepth);
		return;
	}
	while (taskHistoryDepth < depth) {
		window.history.pushState({ taskOwner: controllerId, taskDepth: ++taskHistoryDepth }, "");
	}
}

window.addEventListener("popstate", event => {
	const previous = taskHistoryDepth;
	taskHistoryDepth = event.state?.taskOwner === controllerId ? event.state.taskDepth : 0;
	const userBack = !taskHistoryReturning && taskHistoryDepth < previous;
	taskHistoryReturning = false;
	if (userBack && taskHistoryActive()) {
		taskHistoryReturning = true;
		for (let i = previous; i > taskHistoryDepth && taskHistoryActive(); i--) {
			const target = appRoot.querySelector<HTMLElement>(taskBackSelector());
			if (!target) break;
			target.click();
		}
		taskHistoryReturning = false;
	}
	syncTaskHistory();
});

function focusAfterTaskBack(focus: TaskBackFocus): void {
	let element: HTMLElement | null = null;
	if (focus.kind === "task-edit") element = document.getElementById(taskEditTriggerId(focus.taskId));
	else if (focus.kind !== "panel-title" && focus.triggerId) element = document.getElementById(focus.triggerId);
	const container = element?.closest<HTMLElement & { inert?: boolean }>(
		".chat, .sidebar, .preview-overlay, .project-panel, .topbar, .workbench-navigation",
	);
	const usable = element && element.isConnected && container?.inert !== true;
	(usable ? element : appRoot.querySelector<HTMLElement>("#panel-title"))?.focus({ preventScroll: true });
}

function closeProjectTasksView(): void {
	// A read started before disabling tasks must not block or populate the next view.
	projectReader = undefined;
	if (previewSession && taskReadingPosition) closePreview();
	if (activePanel === "project") activePanel = undefined;
	selectedTask = undefined;
	taskDetailTrigger = undefined;
	taskRouteNotice = undefined;
	taskFilter = "all";
	showArchivedTasks = false;
	expandedTaskGroups.clear();
	projectScroll.clear();
	taskPaneScroll.clear();
	if (!taskFormDirty()) closeTaskEditor();
	state = { ...state, project: undefined, projectError: undefined };
}

function applyProjectTasksChange(previous: boolean, next: boolean): void {
	if (previous === next) return;
	if (!next) closeProjectTasksView();
	else {
		taskRouteNotice = undefined;
		if (canRead() && !state.project) reloadProject();
	}
}

function restoreSavedWorkspaceView(): void {
	const ui = state.ui;
	if (!ui) return;
	const view = ui.view;
	if (!view.panel && view.taskId === undefined) return;
	const key = `${state.projectId ?? ""}\u0000${ui.revision}\u0000${JSON.stringify(view)}`;
	if (restoredViewKey === key) return;
	restoredViewKey = key;
	if (activePanel || previewSession || sidebarOpen || searchOpen) return;
	const restored = restoreSavedNavigation(view, {
		projectId: state.projectId,
		projectTasks: state.projectTasks,
		tasks: state.project?.tasks,
	});
	if (restored.route.main !== "tasks") return;
	activePanel = "project";
	selectedTask = restored.route.task.taskId;
	taskDetailTrigger = undefined;
	taskFilter = restored.route.task.filter ?? "all";
	taskRouteNotice = restored.notice;
	if (restored.route.task.scrollTop > 0)
		projectScroll.set(selectedTask ?? "", restored.route.task.scrollTop);
}

function normalizeTaskRoute(): void {
	if (!state.projectTasks && activePanel === "project") {
		closeProjectTasksView();
		return;
	}
	if (activePanel !== "project" || !state.project || !selectedTask) return;
	if (state.project.tasks.some(task => task.id === selectedTask && (task.archivedAt === undefined || showArchivedTasks))) return;
	taskRouteNotice = `任务 ${selectedTask} 已不存在或已归档，已回到当前项目任务列表。`;
	selectedTask = undefined;
	taskDetailTrigger = undefined;
	if (!taskFormDirty()) closeTaskEditor();
}

function render(): void {
	// Direct navigation (e.g. the project capsule) can replace the terminal without closePanel().
	if (activePanel !== "jobs") terminalView.confirm = undefined;
	if (firstLoginVisible) return;
	const urgency = intelligentUiUrgency();
	if (isIntelligentUiInteracting() && urgency === intelligentUiDeferredUrgency) {
		intelligentUiDeferredRender = true;
		return;
	}
	intelligentUiDeferredUrgency = urgency;
	if (intelligentUiStopPending && state.runtime?.status !== "running") {
		intelligentUiStopPending = false;
		intelligentUiDeferredUrgency = intelligentUiUrgency();
	}
	syncExpandedScope();
	// Losing the lease (takeover, disconnect, expired credential) while the
	// full-access confirmation is open must remove the doomed confirm action.
	if (permissionConfirm && !canSend()) permissionConfirm = undefined;
	// An edit belongs to this tab. A missing or replaced source is a conflict,
	// not permission to discard it or overwrite the other controller's work.
	if (pausedEditor && !pausedEditor.conflict && !pausedEditor.sourceMatches()) pausedEditor.conflict = true;
	// Drop deny-with-reason drafts once their request is settled so a re-used
	// request id cannot resurrect a stale explanation.
	if (denyReasonOpen.size || denyReasonDrafts.size) {
		for (const requestId of [...denyReasonOpen, ...denyReasonDrafts.keys()])
			if (!state.pending.some(item => item.requestId === requestId)) {
				denyReasonOpen.delete(requestId);
				denyReasonDrafts.delete(requestId);
			}
	}
	// Load the attachment draft for the current project/preset/session. The
	// outgoing list stays in the in-memory store so switching back restores it;
	// refresh/close still clears every draft as the composer note states.
	syncComposerAttachments();
	// Rebuilding the shell while an IME composition is open would discard the
	// candidate window; batch those updates until composition ends.
	if (composing) {
		renderPending = true;
		return;
	}
	normalizeTaskRoute();
	const transcriptBefore = appRoot.querySelector<HTMLElement>(".transcript");
	const wasAtBottom = transcriptBefore ? atTranscriptEnd(transcriptBefore) : true;
	const scrollTop = transcriptBefore?.scrollTop ?? 0;
	const transcriptAnchor = !wasAtBottom && transcriptBefore ? captureTranscriptAnchor(transcriptBefore) : undefined;
	const focused = document.activeElement;
	const focusedId = appRoot.contains(focused) ? focused?.id : undefined;
	const focusedEntry = transcriptBefore?.contains(focused) ? focused?.getAttribute("data-entry-id") : undefined;
	const selection =
		focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement
			? ([focused.selectionStart, focused.selectionEnd] as const)
			: undefined;
	const previewTop = appRoot.querySelector(".preview-transcript")?.scrollTop;
	const toolPositions = new Map(
		[...appRoot.querySelectorAll<HTMLElement>(".transcript[data-scope]")].map(
			transcript => [transcript.dataset.scope, toolReadingPosition(transcript)] as const,
		),
	);
	const expandedApprovals = [...appRoot.querySelectorAll(".approval-details[open]")].map(details => details.id);
	const approvalScroll = [
		...appRoot.querySelectorAll<HTMLElement>(".approval-diff, .interaction-body, #interactions"),
	]
		.filter(element => element.scrollTop > 0)
		.map(element => [element.id, element.scrollTop] as const);
	// A question card focuses its free-answer input only when it appears, so a
	// later unrelated render never steals focus from the main composer.
	const previousQuestions = new Set(
		[...appRoot.querySelectorAll<HTMLElement>("[data-question-form]")].map(form => form.dataset.questionForm),
	);
	const mountedPanel = appRoot.querySelector<HTMLElement>(".project-panel");
	const previousPanel = mountedPanel?.dataset.panelProject === (state.projectId ?? "") ? mountedPanel : undefined;
	const previousPanelId = previousPanel?.dataset.panelView;
	const previousPanelDetail = previousPanel?.dataset.panelDetail === "true";
	const panelDetail = activePanel ? showsPanelDetail(activePanel) : false;
	if (previousPanel) {
		if (previousPanelId === "project") {
			const id = previousPanel.dataset.taskId ?? "";
			projectScroll.set(id, previousPanel.scrollTop);
			const list = previousPanel.querySelector(".task-list-pane");
			const detail = previousPanel.querySelector(".task-detail-pane");
			if (list?.clientHeight && list.scrollHeight > list.clientHeight) taskPaneScroll.set("", list.scrollTop);
			if (detail?.clientHeight && detail.scrollHeight > detail.clientHeight)
				taskPaneScroll.set(`${id}:${previousPanel.dataset.taskPage}`, detail.scrollTop);
		}
		else if (previousPanelId && !previousPanelDetail) panelListScroll.set(previousPanelId, previousPanel.scrollTop);
		for (const section of previousPanel.querySelectorAll<HTMLDetailsElement>("[data-panel-disclosure]"))
			panelDisclosures.set(section.id, section.hasAttribute("open"));
	}
	const panelTop =
		activePanel === "project"
			? projectScroll.get(selectedTask ?? "")
			: activePanel && previousPanelId === activePanel && previousPanelDetail === panelDetail
				? previousPanel?.scrollTop
				: activePanel && !panelDetail
					? panelListScroll.get(activePanel)
					: undefined;
	const previousSideMessages = appRoot.querySelector<HTMLElement>(".side-messages");
	const sideMessagesTop = previousSideMessages?.scrollTop ?? 0;
	const followSideMessages = !previousSideMessages || atTranscriptEnd(previousSideMessages);
	const searchTop = appRoot.querySelector(".session-search-panel")?.scrollTop;
	const skillTop = appRoot.querySelector("#skill-list")?.scrollTop;
	const jobsTop = appRoot.querySelector(".sidebar")?.scrollTop;
	syncPanelLayout();
	const cardFocus = captureIntelligentUiFocus(document, appRoot);
	disposeIntelligentUiWithin(appRoot);
	appRoot.innerHTML = shell();
	// Docked panels start below all rows of the top app bar, even when it wraps.
	const topbar = appRoot.querySelector<HTMLElement>(".topbar");
	const workbench = appRoot.querySelector<HTMLElement>(".workbench");
	if (topbar && workbench)
		workbench.style.setProperty("--topbar-height", `${Math.ceil(topbar.getBoundingClientRect().height)}px`);
	for (const transcript of appRoot.querySelectorAll<HTMLElement>(".transcript[data-scope]")) {
		const position = toolPositions.get(transcript.dataset.scope);
		if (position) restoreToolReadingPosition(transcript, position);
	}
	for (const id of expandedApprovals) document.getElementById(id)?.setAttribute("open", "");
	for (const [id, top] of approvalScroll) {
		const element = document.getElementById(id);
		if (element) element.scrollTop = top;
	}
	bind();
	hydrateIntelligentUiRoot(appRoot, true);
	pruneIntelligentUiAnswerCacheFromRoot(appRoot);
	restoreIntelligentUiFocus(document, appRoot, cardFocus);
	updateReplyStatus();
	const transcriptAfter = appRoot.querySelector<HTMLElement>(".transcript");
	if (transcriptAfter) {
		transcriptAfter.scrollTop = wasAtBottom ? transcriptAfter.scrollHeight : scrollTop;
		if (pendingTranscriptRestore) {
			const restore = pendingTranscriptRestore;
			pendingTranscriptRestore = undefined;
			if (sameSession(restore.session, state.session))
				transcriptAfter.scrollTop = restore.atBottom ? transcriptAfter.scrollHeight : restore.scrollTop;
		} else if (!wasAtBottom) restoreTranscriptAnchor(transcriptAfter, transcriptAnchor);
	}
	const projectPanel = appRoot.querySelector(".project-panel");
	if (projectPanel && panelTop !== undefined) projectPanel.scrollTop = panelTop;
	if (activePanel === "project" && projectPanel) {
		const list = projectPanel.querySelector(".task-list-pane");
		const detail = projectPanel.querySelector(".task-detail-pane");
		if (list) list.scrollTop = taskPaneScroll.get("") ?? 0;
		if (detail) detail.scrollTop = taskPaneScroll.get(`${selectedTask ?? ""}:${currentTaskPage()}`) ?? 0;
	}
	syncTaskHistory();
	if (
		activePanel === previousPanelId &&
		activePanel &&
		activePanel !== "project" &&
		panelDetail &&
		!previousPanelDetail
	)
		appRoot.querySelector<HTMLElement>("#panel-back, #back-to-job-logs")?.focus({ preventScroll: true });

	const sideMessages = appRoot.querySelector<HTMLElement>(".side-messages");
	if (sideMessages) {
		const sameView = previousSideMessages?.dataset.scope === sideMessages.dataset.scope;
		sideMessages.scrollTop = followSideMessages || !sameView ? sideMessages.scrollHeight : sideMessagesTop;
	}
	const preview = appRoot.querySelector(".preview-transcript");
	if (preview && previewTop !== undefined) preview.scrollTop = previewTop;
	const searchPanel = appRoot.querySelector(".session-search-panel");
	if (searchPanel && searchTop !== undefined) searchPanel.scrollTop = searchTop;
	const skillList = appRoot.querySelector("#skill-list");
	if (skillList && skillTop !== undefined) skillList.scrollTop = skillTop;
	const sidebar = appRoot.querySelector(".sidebar");
	if (sidebar && jobsTop !== undefined) sidebar.scrollTop = jobsTop;
	const pendingCount = runtimePending(state).length;
	document.title =
		state.status === "open" && pendingCount ? `(${pendingCount} 等待处理) ${WORKBENCH_TITLE}` : WORKBENCH_TITLE;
	const draftElement = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	if (draftElement) draftElement.value = draft;
	if (focusedId) {
		const element = document.getElementById(focusedId);
		element?.focus({ preventScroll: true });
		if (
			selection &&
			typeof selection[0] === "number" &&
			typeof selection[1] === "number" &&
			(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
		)
			element.setSelectionRange(...selection);
	} else if (focusedEntry && transcriptAfter?.dataset.scope === transcriptBefore?.dataset.scope) {
		transcriptAfter
			?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(focusedEntry)}"]`)
			?.focus({ preventScroll: true });
	}
	const newQuestion = [...appRoot.querySelectorAll<HTMLElement>("[data-question-form]")].find(
		form => !previousQuestions.has(form.dataset.questionForm),
	);
	if (newQuestion && !previewSession && canSend())
		newQuestion.querySelector<HTMLInputElement>("input.free-answer")?.focus({ preventScroll: true });
	syncDrawerFocus();
	syncSideWorkPoll();
	syncSideHistoryPoll();
	scheduleNoticeExpiry();
	scheduleTransientStatusClear();
	if (modelPicker.visible && !canChangeModel()) modelPicker.close();
}

let draftStatusClearTimer: Timer | undefined;
let projectFeedbackClearTimer: Timer | undefined;

/** “草稿已保存” and “任务已更新” are acknowledgements, not permanent banners. */
function scheduleTransientStatusClear(): void {
	if (draftStatus === "saved" && draftStatusClearTimer === undefined)
		draftStatusClearTimer = setTimeout(() => {
			draftStatusClearTimer = undefined;
			if (draftStatus === "saved") {
				draftStatus = "idle";
				render();
			}
		}, 2_500);
	if (projectFeedback && !projectFeedback.error && projectFeedbackClearTimer === undefined)
		projectFeedbackClearTimer = setTimeout(() => {
			projectFeedbackClearTimer = undefined;
			if (projectFeedback && !projectFeedback.error) {
				projectFeedback = undefined;
				render();
			}
		}, 4_000);
}

let noticeExpiryTimer: Timer | undefined;

/** Re-render when the next transient success/info notice ages out. */
function scheduleNoticeExpiry(): void {
	if (noticeExpiryTimer !== undefined) clearTimeout(noticeExpiryTimer);
	noticeExpiryTimer = undefined;
	const now = Date.now();
	const next = state.notices
		.filter(item => !item.dismissed && item.expiresAt !== undefined && item.expiresAt > now)
		.reduce<number | undefined>((soonest, item) => Math.min(soonest ?? item.expiresAt!, item.expiresAt!), undefined);
	if (next === undefined) return;
	noticeExpiryTimer = setTimeout(() => {
		noticeExpiryTimer = undefined;
		render();
	}, Math.max(100, next - now + 30));
}

const narrowLayout = typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 48rem)") : undefined;

/**
 * A fixed side panel may only stay docked while the chat keeps a practical
 * composer width. Counting the real viewport (sidebar + every open surface)
 * is more reliable than a single breakpoint: 855px is too narrow for both,
 * while 1280px is not.
 */
function preferredPanelLayout(): PanelLayout {
	return choosePanelLayout({
		narrow: !!narrowLayout?.matches,
		viewportWidth: window.innerWidth || document.documentElement.clientWidth || 0,
		panelOpen: !!activePanel || !!previewSession,
	});
}

function syncPanelLayout(): void {
	panelLayout = preferredPanelLayout();
}

function activeDrawer(): HTMLElement | undefined {
	if (panelLayout !== "drawer") return;
	const selector = previewSession
		? ".preview-overlay"
		: activePanel
			? ".project-panel"
			: narrowLayout?.matches && sidebarOpen
				? ".sidebar"
				: "";
	return selector ? (appRoot.querySelector<HTMLElement>(selector) ?? undefined) : undefined;
}

function syncDrawerFocus(): void {
	const drawer = activeDrawer();
	for (const element of appRoot.querySelectorAll<HTMLElement>(
		".topbar, .workbench-navigation, .chat, .sidebar, .preview-overlay, .project-panel",
	)) {
		element.inert = !!drawer && element !== drawer;
		if (element.matches(".sidebar, .preview-overlay, .project-panel")) {
			if (element === drawer) {
				element.setAttribute("role", "dialog");
				element.setAttribute("aria-modal", "true");
			} else {
				element.removeAttribute("role");
				element.removeAttribute("aria-modal");
			}
		}
	}
	if (drawer && !drawer.contains(document.activeElement))
		drawer.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled)")?.focus({ preventScroll: true });
}

function closeSidebar(): void {
	sidebarOpen = false;
	sessionMenu = undefined;
	sessionForm = undefined;
	closeSearch();
	render();
	appRoot.querySelector<HTMLElement>("#toggle-sidebar")?.focus({ preventScroll: true });
}

function closePanel(): void {
	cancelTaskFragmentRead();
	if (activePanel === "jobs") jobLog = undefined;
	if (activePanel === "runtime") presetPreview = undefined;
	fileReferenceMode = false;
	panelDetailOpener = undefined;
	activePanel = undefined;
	render();
	if (panelOpener) {
		const opener = document.getElementById(panelOpener);
		const target =
			narrowLayout?.matches && opener?.closest(".navigation-secondary")
				? document.getElementById("toggle-more-navigation")
				: opener;
		target?.focus({ preventScroll: true });
	}
}

/** An explicit panel request replaces an open or still-loading preview. */
function closePreviewForPanel(): void {
	if (!previewSession && !previewCommand) return;
	closePreview();
}

function openWorkbenchPanel(panel: PanelId, opener?: string, previewLatest = false): void {
	if (panel === "project" && !state.projectTasks) return;
	moreNavigationOpen = false;
	cancelTaskFragmentRead();
	closePreviewForPanel();
	if (opener) panelOpener = opener;
	if (panel !== activePanel) panelDetailOpener = undefined;
	if (panel !== "runtime") presetPreview = undefined;
	if (panel !== "files") fileReferenceMode = false;
	activePanel = panel;
	if (panel === "project") {
		if (!state.project && !projectReader) reloadProject();
	} else taskDetailTrigger = undefined;
	if (panel === "jobs") jobLog = undefined;
	if (panel === "trace" && !traceList.length) void loadTraces();
	if (panel === "memory") refreshMemoryPanel();
	if (panel === "runtime" && !settings) void readOrSaveSettings();
	if (panel === "files" && !filesView.listing && !filesView.loading) void fileAction("files.list");
	if (panel === "changes" && !changesPanel.restorePending) {
		// Reopening the list must not revive an old confirmation or hide newer writes.
		changesPreviewRequest++;
		changesPanel = { view: changesPanel.view, feedback: changesPanel.feedback };
		void loadChanges(previewLatest);
	}
	if (panel === "sources" && !researchList && !researchLoading) void loadResearchList();
	render();
	appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
}

async function browseWorkspace(path?: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || workspaceLoading) return;
	workspaceLoading = true;
	workspaceFeedback = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "workspaces.browse", target: { kind: "workspace", projectId }, ...(path && { path }) },
			"workspaces-",
		),
	);
	workspaceLoading = false;
	if (state.projectId !== projectId) return;
	if (result?.ok) {
		workspaceDirectoryView = result.data?.directory as WorkspaceBrowseWire | undefined;
		if (workspaceDirectoryView) workspacePathInput = workspaceDirectoryView.path;
	} else workspaceFeedback = result?.message ?? "未能读取该目录。";
	render();
}

async function switchWorkspace(path: string, session?: SessionKey): Promise<void> {
	if ((taskFormDirty() || taskDraftCopies.size || pendingTaskDrafts.size) &&
		!window.confirm("任务编辑稿或备选说明只保留在本页。切换工作区前请先保存或复制。仍要离开吗？")) return;
	const projectId = state.projectId;
	if (!projectId || !canSend() || switchingSession || workspaceLoading || composing) return;
	if (presetSwitchBlocked()) {
		pushNotice("warning", pausedSwitchBlocked() ? pausedSwitchNotice() : "会话空闲后可切换工作区。");
		return;
	}
	switchingSession = true;
	workspaceFeedback = undefined;
	render();
	try {
		if (!(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，仍在原工作区。请保存后重试。");
			return;
		}
		if (state.projectId !== projectId || !canSend()) return;
		const result = await awaitCommand(
			manualCommand(
				{ type: "workspaces.select", target: { kind: "workspace", projectId }, path, ...(session && { session }) },
				"workspaces-",
			),
			260_000,
		);
		if (result?.ok) {
			activePanel = undefined;
			sidebarOpen = false;
			showArchivedSessions = false;
			workspaceDirectoryView = undefined;
		} else if (activePanel === "workspaces")
			workspaceFeedback = result?.message ?? "切换结果未确认，请检查当前工作区。";
		else pushNotice("warning", result?.message ?? "切换结果未确认，请检查当前工作区。");
	} finally {
		switchingSession = false;
		render();
		if (!activePanel) document.getElementById("draft")?.focus({ preventScroll: true });
	}
}

async function toggleWorkspaceGroup(path: string): Promise<void> {
	if (openWorkspaceGroups.delete(path)) {
		render();
		return;
	}
	openWorkspaceGroups.add(path);
	const projectId = state.projectId;
	if (!projectId || !canSend() || workspaceSessionGroups.get(path)?.loading) {
		render();
		return;
	}
	workspaceSessionGroups.set(path, { loading: true });
	render();
	const result = await awaitCommand(
		manualCommand({ type: "workspaces.sessions", target: { kind: "workspace", projectId }, path }, "workspaces-"),
	);
	if (state.projectId !== projectId) return;
	workspaceSessionGroups.set(
		path,
		result?.ok
			? { loading: false, sessions: (result.data?.sessions ?? []) as WorkbenchState["sessions"] }
			: { loading: false, error: result?.message ?? "未能读取会话。" },
	);
	render();
}

async function readOrSaveSettings(values?: WorkbenchSettingsValues): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || settingsBusy || (values && !settings)) return;
	const target = { kind: "workspace", projectId };
	settingsBusy = true;
	settingsFeedback = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			values
				? { type: "settings.save", target, revision: settings?.revision, values }
				: { type: "settings.read", target },
			"settings-",
		),
	);
	settingsBusy = false;
	const next = result?.data?.settings as WorkbenchSettingsWire | undefined;
	if (result?.ok && next) {
		settings = next;
		settingsDraft = {
			approval: next.approval,
			searchLimit: next.searchLimit,
			answerUi: next.answerUi ?? "auto",
			projectTasks: next.projectTasks ?? true,
		};
		const nextProjectTasks = next.projectTasks ?? true;
		const previousProjectTasks = state.projectTasks;
		if (nextProjectTasks !== previousProjectTasks) {
			state = { ...state, projectTasks: nextProjectTasks };
			applyProjectTasksChange(previousProjectTasks, nextProjectTasks);
		}
		if (values) {
			const answerUiPending = values.answerUi !== undefined && values.answerUi !== state.runtime?.answerUi;
			settingsFeedback = {
				text: answerUiPending ? "默认值已保存；回答展示的新模式将在下次启动工作台后生效。" : "默认值已保存。",
			};
		}
	} else settingsFeedback = { text: result?.message ?? "未收到设置结果，请重新读取。", error: true };
	render();
}

async function modelAccountRequest(body: Record<string, unknown>): Promise<ModelLoginView | { error: string }> {
	const response = await fetch("/api/model-login", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${sessionToken}`,
			...(controlToken ? { "x-z9t-control": controlToken } : {}),
		},
		body: JSON.stringify(body),
	});
	return (await response.json()) as ModelLoginView | { error: string };
}

function configuredAlternatives(access: ModelAccessWire | undefined): ModelSummaryWire[] {
	return state.models.filter(model => model.configured && model.key !== access?.key);
}

// Native dialog.close() returns focus unless a workbench redraw replaced the original button.
function restoreDialogOpener(selector: string): void {
	if (document.activeElement === document.body)
		appRoot.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
}

function openProviderLoginDialog(): void {
	if (refreshPending) {
		pushNotice("warning", "正在重新读取账号，请稍候再新增供应商。");
		return;
	}
	if (accountConfirm) {
		pushNotice("warning", "先取消退出供应商的确认，再新增供应商。");
		return;
	}
	if (!sessionToken || !controlToken) {
		pushNotice("warning", "需要先接管控制，才能在工作台新增供应商。");
		return;
	}
	if (providerLoginDialog) {
		providerLoginDialog.focus();
		return;
	}
	accountFeedback = undefined;
	const dialog = document.createElement("dialog");
	dialog.className = "model-login-dialog";
	dialog.setAttribute("aria-label", "新增供应商/登录");
	dialog.innerHTML = `<header><h2>新增供应商/登录</h2><button type="button" data-close-provider-login>关闭</button></header><div data-provider-login-host></div>`;
	const host = dialog.querySelector<HTMLElement>("[data-provider-login-host]")!;
	let completed = false;
	const panel = new ModelLoginPanel(host, {
		token: sessionToken,
		manage: true,
		controlToken: () => controlToken,
		onReady: () => {},
		onCompleted: () => {
			completed = true;
			accountFeedback = { text: "已保存登录，模型列表已刷新；可以继续切换模型或关闭此窗口。" };
			dialog.close();
		},
		cancelOnPageHide: false,
	});
	providerLoginDialog = dialog;
	providerLoginPanel = panel;
	dialog.querySelector("[data-close-provider-login]")?.addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", () => {
		panel.dispose();
		dialog.remove();
		if (providerLoginDialog === dialog) providerLoginDialog = undefined;
		if (providerLoginPanel === panel) providerLoginPanel = undefined;
		if (!completed) accountFeedback = { text: "已关闭供应商登录。可重新读取账号信息核对登录结果。" };
		render();
	});
	document.body.append(dialog);
	panel.start();
	dialog.showModal();
}

async function refreshModelAccounts(): Promise<void> {
	if (refreshPending) return;
	if (!canSend() || !controlToken || (state.modelAccess && state.modelAccess.mode !== "native")) {
		accountFeedback = {
			text: "只读窗口、离线演示或显式连接不能重新读取供应商账号。",
			error: true,
		};
		render();
		return;
	}
	refreshPending = true;
	accountFeedback = { text: "正在重新读取本机账号…" };
	render();
	try {
		const data = await modelAccountRequest({ action: "refresh" });
		accountFeedback =
			"error" in data
				? { text: data.error, error: true }
				: { text: data.message ?? "已重新读取本机账号和模型列表。" };
	} catch {
		accountFeedback = { text: "无法重新读取账号，当前状态未改变。", error: true };
	} finally {
		refreshPending = false;
	}
	render();
}

async function performProviderLogout(): Promise<void> {
	const target = accountConfirm;
	if (!target) return;
	if (!canSend() || !controlToken) {
		accountConfirm = undefined;
		accountFeedback = { text: "只读窗口不能退出供应商账号；请先接管控制。", error: true };
		render();
		return;
	}
	accountConfirm = { ...target, busy: true };
	accountFeedback = undefined;
	render();
	try {
		const data = await modelAccountRequest({ action: "logout", provider: target.provider });
		accountConfirm = undefined;
		accountFeedback =
			"error" in data
				? { text: data.error, error: true }
				: { text: data.message ?? `已退出 ${target.provider} 的账号。` };
	} catch {
		accountConfirm = undefined;
		accountFeedback = { text: "无法提交退出请求，账号状态未改变。", error: true };
	}
	render();
}

async function fileAction(
	type: "files.list" | "files.preview" | "files.open",
	path?: string,
	options: {
		query?: string;
		offset?: number;
		append?: boolean;
		notifyFailure?: boolean;
		staleOnFailure?: boolean;
	} = {},
): Promise<void> {
	const projectId = state.projectId;
	if (type === "files.open" && !canSend()) {
		pushNotice("warning", "在编辑器中打开文件需要接管控制；只读窗口可以浏览和预览文件。");
		return;
	}
	if (!projectId || !canRead() || switchingSession) return;
	const request = ++fileRequest;
	filesView = { ...filesView, loading: true, error: undefined, opened: false };
	render();
	const result = await awaitCommand(
		manualCommand(
			{
				type,
				target: { kind: "workspace", projectId },
				...(path !== undefined && { path }),
				...(type === "files.list" && options.query !== undefined && { query: options.query }),
				...((type === "files.list" || type === "files.preview") && options.offset !== undefined && { offset: options.offset }),
			},
			"files-",
		),
	);
	if (request !== fileRequest || projectId !== state.projectId) return;
	filesView = { ...filesView, loading: false };
	if (!result?.ok) {
		const message = result?.message ?? "未收到文件操作结果。";
		filesView.error = message;
		if (type === "files.preview" && options.staleOnFailure && filesView.preview)
			filesView.preview = { ...filesView.preview, stale: true, staleReason: message };
		if (options.notifyFailure) pushNotice("warning", message);
		render();
		return;
	}
	if (type === "files.list") {
		const listing = result.data?.listing as WorkspaceFilesView["listing"];
		if (listing) {
			filesView.listing = listing;
			filesView.searchDraft = listing.query ?? "";
		}
	} else if (type === "files.preview") {
		const incoming = result.data?.preview as WorkspaceFilePreviewView | undefined;
		if (incoming) {
			const previous = filesView.preview;
			const problem = options.append
				? !previous
					? "没有可继续读取的预览。"
					: previous.path !== incoming.path
						? "预览文件已变化，请刷新后重新读取。"
						: previous.stale
							? (previous.staleReason ?? "预览已失效。")
							: incoming.content === undefined
								? "没有可继续读取的文本。"
								: previous.endOffset === undefined || incoming.offset !== previous.endOffset
									? "文件位置已变化，请刷新后重新读取。"
									: previous.modifiedAt === undefined ||
										  incoming.modifiedAt === undefined ||
										  previous.modifiedAt !== incoming.modifiedAt ||
										  previous.size !== incoming.size
										? "文件在预览后已变化，请刷新后重新读取。"
										: undefined
				: undefined;
			if (problem) {
				if (previous)
					filesView.preview = { ...previous, stale: true, staleReason: `无法继续读取：${problem}` };
				filesView.error = undefined;
				if (options.notifyFailure) pushNotice("warning", `无法继续读取：${problem}`);
				render();
				return;
			}
			filesView.preview =
				options.append && previous
					? {
							...incoming,
							content: `${previous.content ?? ""}${incoming.content ?? ""}`,
							offset: previous.offset,
							loadedAt: Date.now(),
						}
					: { ...incoming, loadedAt: Date.now() };
		}
	} else filesView.opened = true;
	render();
}

async function copyPathText(text: string): Promise<void> {
	if (!text) return;
	if (!navigator.clipboard) {
		pushNotice("warning", `浏览器未提供剪贴板，请手动复制：${text}`);
		return;
	}
	try {
		await navigator.clipboard.writeText(text);
		pushNotice("success", "已复制路径。");
	} catch {
		pushNotice("warning", `复制失败，请手动选择路径：${text}`);
	}
}

/**
 * Refresh the directory and the open preview together. A deleted or moved
 * preview keeps its bytes but is explicitly marked stale; a rewritten file
 * (including one recreated under the same name) replaces them.
 */
async function refreshFiles(): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canRead() || switchingSession) return;
	const listingPath = filesView.listing?.path ?? "";
	const listingQuery = filesView.listing?.query;
	const listingOffset = filesView.listing?.offset;
	const previewPath = filesView.preview?.path;
	const request = ++fileRequest;
	filesView = { ...filesView, loading: true, error: undefined, opened: false };
	render();
	const target = { kind: "workspace" as const, projectId };
	const listingCommand = manualCommand(
		{
			type: "files.list",
			target,
			...(listingPath && { path: listingPath }),
			...(listingQuery !== undefined && { query: listingQuery }),
			...(listingOffset !== undefined && listingOffset > 0 && { offset: listingOffset }),
		},
		"files-",
	);
	const previewCommand =
		previewPath === undefined ? undefined : manualCommand({ type: "files.preview", target, path: previewPath }, "files-");
	const [listingResult, previewResult] = await Promise.all([
		awaitCommand(listingCommand),
		previewCommand ? awaitCommand(previewCommand) : Promise.resolve(undefined),
	]);
	if (request !== fileRequest || projectId !== state.projectId) return;
	filesView = { ...filesView, loading: false };
	if (!listingResult?.ok) filesView.error = listingResult?.message ?? "未收到文件目录结果。";
	else {
		const listing = listingResult.data?.listing as WorkspaceFilesView["listing"];
		if (listing) filesView.listing = listing;
	}
	if (previewPath !== undefined) {
		if (previewResult?.ok) {
			const incoming = previewResult.data?.preview as WorkspaceFilesView["preview"];
			if (incoming) filesView.preview = { ...incoming, loadedAt: Date.now() };
		} else if (filesView.preview) {
			const message = previewResult?.message ?? "未收到文件预览结果。";
			filesView.preview = { ...filesView.preview, stale: true, staleReason: message };
			filesView.error ??= message;
		}
	}
	render();
}

/**
 * Open a typed relative path. Files preview directly; directories fall back to
 * a listing. Either way the server applies the same workspace containment and
 * kind checks as the browser.
 */
async function jumpToFile(raw: string, options: { notifyFailure?: boolean } = {}): Promise<void> {
	let path = raw.trim().replaceAll("\\", "/");
	while (path.startsWith("./")) path = path.slice(2);
	while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
	if (!path) {
		pushNotice("warning", "请输入工作区内的相对路径。");
		return;
	}
	const projectId = state.projectId;
	if (!projectId || !canRead() || switchingSession) return;
	const request = ++fileRequest;
	filesView = { ...filesView, loading: true, error: undefined, opened: false };
	render();
	const target = { kind: "workspace" as const, projectId };
	const preview = await awaitCommand(
		manualCommand({ type: "files.preview", target, path }, "files-"),
	);
	if (request !== fileRequest || projectId !== state.projectId) return;
	if (preview?.ok && preview.data?.preview) {
		filesView = {
			...filesView,
			loading: false,
			preview: { ...(preview.data.preview as WorkspaceFilePreviewView), loadedAt: Date.now() },
			error: undefined,
		};
		render();
		return;
	}
	const listing = await awaitCommand(manualCommand({ type: "files.list", target, path }, "files-"));
	if (request !== fileRequest || projectId !== state.projectId) return;
	filesView = { ...filesView, loading: false };
	if (listing?.ok && listing.data?.listing) {
		filesView.listing = listing.data.listing as WorkspaceFilesView["listing"];
		filesView.preview = undefined;
		filesView.searchDraft = "";
		filesView.error = undefined;
	} else {
		const message = preview?.message ?? listing?.message ?? "未找到此路径。";
		filesView.error = message;
		if (options.notifyFailure) pushNotice("warning", message);
	}
	render();
}

async function inspectGit(
	action: "diff" | "review" | "cancel" | "history",
	exclusions?: "keep" | "reset",
): Promise<void> {
	const target = state.runtime?.scope;
	if (!target || !canSend() || switchingSession || changesPanel.restorePending) return;
	const view = gitInspection;
	if (action === "cancel") {
		if (view.pending !== "review" && !state.runtime?.reviewRunning) return;
		const cancelled = await awaitCommand(manualCommand({ type: "project.review.cancel", target }));
		if (view === gitInspection && !cancelled?.ok) {
			view.error = cancelled?.message ?? "取消请求未确认。";
			render();
		}
		return;
	}
	if (view.pending) return;
	const base = view.base?.trim() ?? "";
	if (action !== "history" && !validGitBase(base)) {
		pushNotice("warning", "本地基准最多 512 个字符，不能包含控制字符。");
		return;
	}
	if (action === "diff" && base !== view.previewBase && view.excludedPaths?.length) {
		if (!exclusions) {
			view.choosingExclusions = true;
			render();
			return;
		}
		if (exclusions === "reset") view.excludedPaths = undefined;
	}
	if (action === "diff") view.choosingExclusions = false;
	if (
		action === "review" &&
		(view.review ||
			view.choosingExclusions ||
			state.runtime?.reviewRunning ||
			!view.diff?.patch ||
			isRunning(state) ||
			base !== view.previewBase ||
			view.checkComment)
	)
		return;
	showGitDiff = true;
	view.pending = action;
	view.error = undefined;
	if (action === "history") view.historyOpen = true;
	if (action === "diff") {
		// Keep the prior report readable even if the new preview fails.
		view.previous = view.review ?? view.previous;
		view.review = undefined;
		view.diff = undefined;
		view.file = undefined;
		view.previewBase = base;
		view.checkComment = !!view.comment?.trim();
	}
	render();
	const range = {
		...(base ? { base } : {}),
		...(view.excludedPaths?.length ? { excludedPaths: view.excludedPaths } : {}),
	};
	const command = manualCommand(
		action === "history"
			? { type: "project.review.history", target }
			: action === "diff"
				? { type: "project.diff", target, ...range }
				: {
						type: "project.review",
						target,
						...range,
						snapshotId: view.diff?.id,
						confirmed: true,
						...(view.comment?.trim() ? { comment: view.comment.trim() } : {}),
					},
		"changes-",
	);
	const result = await awaitCommand(command, 120_000);
	if (view !== gitInspection) return;
	view.pending = undefined;
	if (!result?.ok) view.error = result?.message ?? "未收到结果，请核实当前任务状态。";
	else if (action === "history") view.history = result.data?.reviews as GitInspection["history"];
	else if (action === "diff") view.diff = result.data?.diff as GitInspection["diff"];
	else {
		view.review = result.data?.review as GitInspection["review"];
		view.comment = undefined;
		view.history = undefined;
		view.historyOpen = false;
	}
	render();
}

function openGitDiff(review: boolean, base: string): void {
	if (changesPanel.restorePending || !canSend()) return;
	showGitDiff = true;
	openWorkbenchPanel("changes", "draft");
	if (gitInspection.pending) return;
	if (review && base === "--history") {
		void inspectGit("history");
		return;
	}
	gitInspection.base = base;
	gitInspection.historyOpen = false;
	void inspectGit("diff");
}

function bindGitInspection(): void {
	const view = gitInspection;
	const base = appRoot.querySelector<HTMLInputElement>("#git-base");
	if (!base) return;
	base.addEventListener("input", () => {
		view.base = base.value;
		const confirm = appRoot.querySelector<HTMLButtonElement>("#review-confirm");
		if (confirm)
			confirm.disabled =
				view.previewBase !== base.value.trim() ||
				!!view.choosingExclusions ||
				!!view.checkComment ||
				!!view.pending ||
				!canSend() ||
				!!state.runtime?.reviewRunning ||
				isRunning(state) ||
				switchingSession;
	});
	base.addEventListener("keydown", event => {
		if (!event.isComposing && event.key === "Enter") {
			event.preventDefault();
			void inspectGit("diff");
		}
	});
	const comment = appRoot.querySelector<HTMLTextAreaElement>("#git-comment");
	comment?.addEventListener("input", () => {
		view.comment = comment.value;
	});
	const quote = appRoot.querySelector<HTMLButtonElement>("#git-quote");
	quote?.addEventListener("mousedown", event => event.preventDefault());
	quote?.addEventListener("click", () => {
		const selected = window.getSelection?.();
		const patch = appRoot.querySelector("#git-patch");
		if (
			!comment ||
			!selected?.toString().trim() ||
			!patch?.contains(selected.anchorNode) ||
			!patch.contains(selected.focusNode)
		) {
			pushNotice("warning", "请先在本次差异中选中要引用的文字。");
			return;
		}
		const next = [comment.value, view.file, selected.toString()].filter(Boolean).join("\n");
		if (next.length > 4000) {
			pushNotice("warning", "附言最多 4000 字，请缩短选段。");
			return;
		}
		view.comment = comment.value = next;
		comment.focus();
	});
}

async function loadChanges(previewLatest = false): Promise<void> {
	const previewRequest = changesPreviewRequest;
	const projectId = state.projectId;
	if (!projectId || !canRead() || switchingSession) return;
	const request = ++changesRequest;
	changesPanel = { ...changesPanel, loading: true, error: undefined };
	render();
	const result = await awaitCommand(
		manualCommand({ type: "changes.list", target: { kind: "workspace", projectId } }, "changes-"),
	);
	if (request !== changesRequest || projectId !== state.projectId) return;
	changesPanel = { ...changesPanel, loading: false };
	if (!result?.ok) changesPanel.error = result?.message ?? "未收到文件修改记录。";
	else {
		changesPanel.view = result.data?.changes as ChangesViewWire | undefined;
		const latest = changesPanel.view?.turns.at(-1);
		if (
			previewLatest &&
			latest &&
			activePanel === "changes" &&
			!showGitDiff &&
			previewRequest === changesPreviewRequest &&
			canSend()
		) {
			await previewChanges("restore", latest.turn);
			return;
		}
	}
	render();
}

async function previewChanges(mode: "diff" | "restore", turn: string, path?: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canRead() || switchingSession || changesPanel.restorePending) return;
	if (mode === "restore" && !canSend()) return;
	showGitDiff = false;
	const request = ++changesPreviewRequest;
	if (activePanel !== "changes") {
		activePanel = "changes";
		panelOpener = undefined;
	}
	changesPanel = {
		...changesPanel,
		previewMode: mode,
		previewLoading: true,
		preview: undefined,
		restore: undefined,
		error: undefined,
		feedback: undefined,
	};
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "changes.preview", target: { kind: "workspace", projectId }, turn, ...(path && { path }) },
			"changes-",
		),
	);
	if (request !== changesPreviewRequest || projectId !== state.projectId) return;
	changesPanel = { ...changesPanel, previewLoading: false };
	if (result?.ok) {
		changesPanel.preview = result.data?.preview as ChangesPreviewWire | undefined;
		if (!changesPanel.view && !changesPanel.loading) void loadChanges();
	} else changesPanel.error = result?.message ?? "未能预览修改记录。";
	render();
}

async function restoreChangeSelection(turn: string, path?: string): Promise<void> {
	const projectId = state.projectId;
	const preview = changesPanel.preview;
	if (!projectId || !canSend() || switchingSession || !preview || preview.turn !== turn) return;
	if (changesPanel.previewMode !== "restore" || changesPanel.restorePending || preview.path !== path) return;
	changesPanel = { ...changesPanel, restorePending: true, error: undefined, feedback: undefined };
	render();
	const result = await awaitCommand(
		manualCommand(
			{
				type: "changes.restore",
				target: { kind: "workspace", projectId },
				turn,
				...(path && { path }),
				revision: preview.revision,
				confirmed: true,
			},
			"changes-",
		),
		120_000,
	);
	if (projectId !== state.projectId) return;
	const payload = result?.data as { restore?: ChangesRestoreWire } | ChangesRestoreWire | undefined;
	// A successful command wraps the report in `restore`; a conflict response
	// carries the per-file report directly because it is the failure data.
	const report =
		payload && "restore" in payload && payload.restore
			? payload.restore
			: payload && "files" in payload
				? (payload as ChangesRestoreWire)
				: undefined;
	changesPanel = { ...changesPanel, restorePending: false, preview: undefined, previewMode: undefined };
	if (report) {
		changesPanel.restore = report;
		changesPanel.feedback = report.complete
			? {
					text: `已恢复 ${report.restored} 个文件${report.unchanged ? `，${report.unchanged} 个无需恢复` : ""}。`,
				}
			: {
					text: `部分完成：已恢复 ${report.restored}、冲突 ${report.conflict}、未处理 ${report.pending}。`,
					error: true,
				};
	} else changesPanel.feedback = { text: result?.message ?? "恢复结果未确认；请刷新后核对文件。", error: true };
	void loadChanges();
	render();
}

async function forkSession(session: SessionKey, sourceId?: string): Promise<SessionKey | undefined> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || switchingSession || presetSwitchBlocked()) {
		if (pausedSwitchBlocked()) pushNotice("warning", pausedSwitchNotice());
		return;
	}
	switchingSession = true;
	render();
	try {
		if (!(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，请保存后重新创建分支。");
			return;
		}
		if (state.projectId !== projectId || !canSend()) return;
		const result = await awaitCommand(
			manualCommand(
				{ type: "sessions.fork", target: { kind: "workspace", projectId }, session, ...(sourceId && { sourceId }) },
				"fork-",
			),
			120_000,
		);
		if (result?.ok) {
			closePreview();
			closeSearch();
			sessionMenu = undefined;
			sessionForm = undefined;
			showArchivedSessions = false;
			sidebarOpen = false;
			pushNotice("success", "已打开分支会话。仅复制对话，文件仍在同一个工作目录。");
			return result.data?.session as SessionKey | undefined;
		} else pushNotice("warning", result?.message ?? "分支创建结果未确认，请检查会话列表。");
	} finally {
		switchingSession = false;
		render();
	}
}

function openCurrentHistory(opener: string): void {
	if (!state.session) return;
	activePanel = undefined;
	previewOpener = opener;
	openPreview(state.session);
	render();
}

function closeHistory(): void {
	const position = taskReadingPosition;
	const sameProject = position?.projectId === state.projectId;
	closePreview();
	if (position && sameProject) {
		activePanel = "project";
		selectedTask = position.taskId;
		taskFilter = position.filter ?? "all";
		taskDetailTrigger = position.triggerId;
		taskRouteNotice = undefined;
	}
	render();
	if (position && sameProject) {
		const panel = appRoot.querySelector(".project-panel");
		if (panel) panel.scrollTop = position.scrollTop;
		focusAfterTaskBack(
			position.triggerId ? { kind: "task-fragment", triggerId: position.triggerId } : { kind: "panel-title" },
		);
	} else if (previewOpener) document.getElementById(previewOpener)?.focus({ preventScroll: true });
}

function taskPosition(
	button: HTMLButtonElement,
	source?: { session: SessionKey; sourceId?: string },
): TaskReadingPosition {
	return {
		projectId: state.projectId,
		taskId: selectedTask,
		page: currentTaskPage(),
		filter: taskFilter,
		sourceSession: source?.session,
		sourceId: source?.sourceId,
		scrollTop: appRoot.querySelector(".project-panel")?.scrollTop ?? 0,
		triggerId: button.id,
	};
}

function renderPermissionConfirm(): string {
	const current = state.runtime?.permissions ?? "manual";
	const details = fullAccessConfirmation({
		cwd: state.cwd ?? "未知工作目录",
		connections: state.resources
			.filter(resource => resource.kind === "mcp" && resource.enabled)
			.map(resource => resource.label || resource.key),
	});
	const busy = permissionConfirm?.busy === true;
	return `<section class="permission-confirm" role="alertdialog" aria-labelledby="permission-confirm-title" aria-describedby="permission-confirm-body">
		<h2 id="permission-confirm-title">${esc(details.title)}</h2>
		<pre id="permission-confirm-body">${esc(details.body)}</pre>
		<div class="interaction-actions">
			<button type="button" id="permission-confirm-cancel" ${busy ? "disabled" : ""}>取消，保持${esc(approvalModeLabel(current))}</button>
			<button type="button" class="primary" id="permission-confirm-yes" ${busy ? "disabled" : ""}>${busy ? "正在切换…" : `确认切换到${esc(approvalModeLabel("full"))}`}</button>
		</div>
	</section>`;
}

const presetSwitchPhaseLabels: Record<PresetSwitchProgressWire["phase"], string> = {
	saving: "保存草稿",
	preparing: "准备新工作进程",
	activating: "激活预设",
	restoring: "确认会话与界面",
	ready: "就绪",
	failed: "失败",
};
const presetSwitchSteps: PresetSwitchProgressWire["phase"][] = [
	"saving",
	"preparing",
	"activating",
	"restoring",
	"ready",
];

function presetSwitchSessionTitle(sessionId: string | undefined, presetId?: string): string {
	if (!sessionId) return "未指定";
	const known = state.sessions.find(item => item.key.sessionId === sessionId);
	if (known) return known.title;
	// A cross-preset session may not be in the current list; never present a raw
	// ID as if it were a title.
	const short = sessionId.length > 12 ? `${sessionId.slice(0, 8)}…` : sessionId;
	return presetId ? `${presetLabel(presetId)} 中的会话（${short}）` : `会话（${short}）`;
}

/** Pre-switch summary; only risky/unsaved switches stop for an extra confirmation. */
function renderPresetSwitchReview(): string {
	const review = presetSwitchReview;
	if (!review) return "";
	const risks = review.risks.length
		? `<ul class="preset-switch-risks">${review.risks.map(risk => `<li>${esc(risk)}</li>`).join("")}</ul>`
		: "";
	return `<section class="preset-switch-review" role="alertdialog" aria-labelledby="preset-switch-review-title" aria-describedby="preset-switch-review-body">
		<h2 id="preset-switch-review-title">切换到预设「${esc(review.label)}」？</h2>
		<div id="preset-switch-review-body" class="preset-switch-summary">
			<p>目标预设：${esc(review.label)}（${esc(review.presetId)}）</p>
			${review.targetSessionId ? `<p>目标会话：${esc(presetSwitchSessionTitle(review.targetSessionId, review.presetId))}</p>` : ""}
			<p>当前：${esc(review.previousPresetId ? presetLabel(review.previousPresetId) : "无")} · 会话 ${esc(presetSwitchSessionTitle(review.previousSessionId, review.previousPresetId))} · 授权 ${esc(review.permissions)}</p>
			<p>工作进程会重启；当前授权结束，由新预设配置重新开始。</p>
			<p class="hint">${esc(
				state.presets.find(item => item.id === review.presetId)?.capabilities
					? formatPresetCapabilities(state.presets.find(item => item.id === review.presetId)!.capabilities!)
					: "未提供目标预设能力摘要；切换后请核对实际工具与临时授权。",
			)}</p>
			<p class="hint">${esc(PRESET_SWITCH_LIFETIME)}</p>
		</div>
		${risks}
		<div class="task-actions">
			<button type="button" id="preset-switch-cancel">取消，保持当前预设</button>
			<button type="button" class="primary" id="preset-switch-confirm">确认切换</button>
		</div>
	</section>`;
}

/** Always-visible phase timeline so a long worker restart never looks hung. */
function renderPresetSwitchStatus(): string {
	const unknown = presetSwitchUnknown;
	if (unknown) {
		return `<section class="preset-switch-progress unresolved" role="status">
			<strong>切换预设的结果未确认</strong>
			<p>目标「${esc(presetLabel(unknown.presetId))}」是否已生效未知；核对前不会重复切换。当前显示：${esc(state.session?.presetId ?? state.runtime?.scope.presetId ?? "未知")} · 会话 ${esc(presetSwitchSessionTitle(state.session?.sessionId ?? state.runtime?.session?.sessionId, state.session?.presetId))}</p>
			<div class="task-actions"><button type="button" id="preset-switch-reconcile" ${presetSwitchChecking ? "disabled" : ""}>${presetSwitchChecking ? "正在核对当前状态…" : "核对当前预设"}</button></div>
		</section>`;
	}
	const progress = state.presetSwitch;
	if (!progress) return "";
	const failed = progress.phase === "failed";
	const activeIndex = failed ? -1 : presetSwitchSteps.indexOf(progress.phase);
	const steps = presetSwitchSteps
		.filter(step => step !== "ready")
		.map((step, index) => {
			const stateLabel = failed
				? "pending"
				: index < activeIndex
					? "done"
					: index === activeIndex
						? "current"
						: "pending";
			return `<li class="preset-switch-step ${stateLabel}">${esc(presetSwitchPhaseLabels[step])}</li>`;
		})
		.join("");
	const summary =
		progress.phase === "ready"
			? `<p>已切换到「${esc(presetLabel(progress.presetId))}」 · 当前会话 ${esc(presetSwitchSessionTitle(progress.sessionId ?? state.session?.sessionId, progress.presetId))}${progress.message ? ` · ${esc(progress.message)}` : ""}</p>`
			: failed
				? `<p>${esc(progress.message ?? "切换失败，仍在原预设。")}</p>`
				: `<p>正在切换到「${esc(presetLabel(progress.presetId))}」 · ${esc(presetSwitchPhaseLabels[progress.phase])}…${progress.phase === "preparing" ? "不会重复激活同一个预设。" : ""}</p>`;
	const hasStarted = progress.phase !== "ready" && !failed;
	const summaryRow = hasStarted
		? `<p class="preset-switch-summary">目标：${esc(presetLabel(progress.presetId))} · 之前：${esc(progress.previousPresetId ? presetLabel(progress.previousPresetId) : "无")} · 授权：${esc(state.runtime ? approvalModeLabel(state.runtime.permissions) : "未知")}（切换后按新预设配置重新开始）· 工具与资源由新预设重新载入</p>`
		: "";
	return `<section class="preset-switch-progress ${failed ? "failed" : progress.phase === "ready" ? "ready" : "running"}" role="status" aria-live="polite">
		<strong>切换预设 · ${esc(presetSwitchPhaseLabels[progress.phase])}</strong>
		${summaryRow}
		${summary}
		<ol class="preset-switch-steps">${steps}</ol>
		<div class="task-actions">
			${failed && !presetSwitchUnknown ? `<button type="button" id="preset-switch-retry">重试切换</button>` : ""}
			<button type="button" id="preset-switch-dismiss" ${switchingSession ? "disabled" : ""}>${progress.phase === "ready" ? "关闭" : "收起"}</button>
		</div>
	</section>`;
}

function formatTokenCount(value: number): string {
	if (!Number.isFinite(value)) return "未知";
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(value >= 100_000 ? 0 : 1)}k`;
	return String(Math.round(value));
}

function pricingLabel(pricing: "fixed" | "free" | "included" | "variable" | "unknown" | undefined): string {
	switch (pricing) {
		case "fixed":
			return "按目录价格";
		case "free":
			return "免费";
		case "included":
			return "订阅内";
		case "variable":
		case "unknown":
		default:
			return "价格未知";
	}
}

function formatUsdCost(value: number): string {
	return value > 0 && value < 0.01 ? `$${value.toFixed(6)}` : `$${value.toFixed(4)}`;
}

function costLabel(usage: RuntimeUsageSnapshot | undefined): string {
	if (!usage) return "未知";
	const current = `当前模型：${pricingLabel(usage.pricing)}`;
	const accumulated = usage.accumulatedCostUsd;
	const unpriced = usage.unpricedCalls ?? 0;
	if (accumulated !== undefined) {
		const amount = formatUsdCost(accumulated);
		if (unpriced > 0)
			return `${current} · 本会话累计估算 ${amount}（部分未计价：${unpriced} 次调用缺少价格或用量）`;
		return `${current} · 本会话累计估算 ${amount}`;
	}
	// Older workers only sent `costUsd` when the active model had usable
	// pricing. Keep that legacy display without pretending an unlabeled zero
	// is known.
	if (usage.costUsd !== undefined) return `${current} · 本会话累计估算 ${formatUsdCost(usage.costUsd)}`;
	return `${current} · 本会话累计 未知（缺少定价数据）`;
}

function goalStatusLabel(status: "active" | "paused" | "budget-limited" | "completed" | "dropped"): string {
	switch (status) {
		case "active":
			return "进行中";
		case "paused":
			return "已暂停";
		case "budget-limited":
			return "用量受限";
		case "completed":
			return "已完成";
		case "dropped":
			return "已放弃";
	}
}

function compactionStatusText(): string {
	const compaction = state.runtime?.compaction;
	if (!compaction) return "";
	if (compaction.running) return "正在整理上下文…";
	const result = compaction.result;
	if (!result) return "";
	if (result.ok) return `上次整理完成 · ${new Date(result.at).toLocaleTimeString()}`;
	if (result.aborted) return "上次整理已中止";
	if (result.skipped) return "上次整理被跳过";
	return `上次整理失败：${result.message ?? "未知原因"}`;
}

/** Lightweight usage/context/goal strip; never reads trace bodies. */
function renderRuntimeStrip(): string {
	const runtime = state.runtime;
	if (!runtime) return "";
	const usage = runtime.usage;
	const context = usage?.context;
	const model = runtime.model;
	const compaction = runtime.compaction;
	const compactionBusy = compactPending || compaction?.running === true;
	const compactDisabled = !canSend() || isRunning(state) || compactionBusy;
	const compactTitle = !canSend()
		? "只读窗口：整理上下文需要先接管控制"
		: compaction?.running || compactPending
			? "正在整理上下文；完成前不会重复执行"
			: isRunning(state)
				? runtime.retry
					? "正在自动重试模型请求；完成后可整理"
					: "回答仍在运行；先停止或等待完成再整理上下文"
				: "按当前会话整理上下文；整理期间发送的消息会排队";
	const failure = latestRecoveryEntry(state.transcript);
	const goal = runtime.goal;
	const goalBlocksControls = goal?.status === "active" || goal?.status === "budget-limited";
	const goalHint = goal
		? goalBlocksControls
			? "目标进行中：计划模式、运行模式和预设切换暂不可用；暂停或放弃目标后恢复。"
			: "目标已暂停：计划模式、运行模式和预设切换已恢复；继续会重新启动目标并提交本轮续跑，本轮结束后如需下一轮，请先暂停目标再点击继续。"
		: "";
	const goalResumeTitle = isRunning(state)
		? "回答正在运行；先停止或等待完成再继续目标"
		: canSend()
			? ""
			: "只读窗口：继续目标需要先接管控制";
	const goalActions = goal
		? `<span class="goal-actions">
			${
				goalBlocksControls
					? `<button type="button" data-goal-action="pause" ${canSend() && !goalActionPending ? "" : "disabled"}>${goalActionPending === "pause" ? "暂停中…" : "暂停"}</button>`
					: `<button type="button" data-goal-action="resume" title="${esc(goalResumeTitle)}" ${canSend() && !goalActionPending && !isRunning(state) ? "" : "disabled"}>${goalActionPending === "resume" ? "继续中…" : "继续"}</button>`
			}
			<button type="button" data-goal-action="drop" ${canSend() && !goalActionPending ? "" : "disabled"}>${goalActionPending === "drop" ? "放弃中…" : "放弃"}</button>
		</span>`
		: "";
	const compact = narrowLayout?.matches || window.innerHeight <= 768;
	const usageDetails = `
			<span class="strip-item" title="按本地消息估算，与供应商账单或服务端统计可能不同"><strong>上下文</strong> ${context ? `${Math.round(context.percent)}%（约 ${formatTokenCount(context.tokens)} / ${formatTokenCount(context.contextWindow)}，估算）` : "未知"}</span>
			<span class="strip-item"><strong>用量</strong> 输入 ${usage ? formatTokenCount(usage.inputTokens) : "未知"} · 输出 ${usage ? formatTokenCount(usage.outputTokens) : "未知"}${usage && usage.cacheReadTokens ? ` · 缓存读 ${formatTokenCount(usage.cacheReadTokens)}` : ""}</span>
			<span class="strip-item"><strong>费用</strong> ${esc(costLabel(usage))}</span>
			<span class="strip-item strip-compaction" role="status">${esc(compactionStatusText())}</span>
			<button type="button" id="compact-context" title="${esc(compactTitle)}" ${compactDisabled ? "disabled" : ""}>${compactionBusy ? "正在整理…" : "整理上下文"}</button>`;
	const status =
		failure?.recovery && !isStoppedNotice(failure)
			? `<span class="badge strip-failure" title="模型请求状态">${failure.recovery.kind === "cancelled" ? "请求已取消" : "模型请求失败"} · ${esc(failureKindLabel(failure.recovery.kind))}</span>`
			: "";
	return `<section class="runtime-strip" aria-label="用量与上下文">
		<div class="runtime-strip-row">
			<span class="strip-item strip-model"><strong>模型</strong> ${esc(model ? shortModelName(state.models.find(item => item.key === modelSelectionKey(model)) ?? { label: model.id, provider: model.provider, id: model.id }) : "未知")} <span class="badge" title="费用状态">${esc(pricingLabel(usage?.pricing))}</span></span>
			${
				compact
					? `<details id="runtime-usage" ${usageExpanded ? "open" : ""}>
				<summary>${compactionBusy ? "正在整理上下文…" : `上下文 ${context ? Math.round(context.percent) + "%" : "未知"} · 用量与费用`}</summary>
				<div class="usage-details">${usageDetails}</div>
			</details>`
					: usageDetails
			}
			${status}
		</div>
		${
			goal
				? `<div class="runtime-goal" role="group" aria-label="持续目标">
			<strong>持续目标</strong>
			<span class="badge goal-status" data-status="${esc(goal.status)}">${esc(goalStatusLabel(goal.status))}</span>
			<span class="goal-objective" title="${esc(goal.objective)}">${esc(goal.objective)}</span>
			<span class="goal-usage">tokens ${goal.tokensUsed.toLocaleString()}${goal.tokenBudget === undefined ? "" : ` / ${goal.tokenBudget.toLocaleString()}`}</span>
			${goalActions}
			<span class="hint">${esc(goalHint)}</span>
		</div>`
				: ""
		}
	</section>`;
}

function noticeLevelLabel(level: Notice["level"]): string {
	return level === "error" ? "错误" : level === "warning" ? "注意" : level === "success" ? "完成" : "信息";
}

function renderNotice(item: Notice, currentScopeKey: string): string {
	const count = item.count > 1 ? ` <span class="notice-count" title="重复 ${item.count} 次">×${item.count}</span>` : "";
	const otherScope = noticeScopeKey(item.scope) !== currentScopeKey;
	const scope = otherScope
		? ` <span class="notice-scope">（${item.important ? "未解决 · 其他会话" : "历史"}）</span>`
		: "";
	return `<div class="notice notice-${item.level}" role="${item.level === "error" ? "alert" : "status"}">
		<span class="notice-text">${esc(item.message)}${count}${scope}</span>
		<button type="button" class="notice-dismiss" data-dismiss-notice="${esc(item.id)}" aria-label="关闭通知">×</button>
	</div>`;
}

function noticeScopeLabel(item: Notice): string {
	const session = item.scope.sessionId
		? state.sessions.find(
				entry =>
					entry.key.sessionId === item.scope.sessionId && entry.key.presetId === item.scope.presetId,
			)
		: undefined;
	const project = item.scope.projectId
		? item.scope.projectId === state.projectId
			? "当前项目"
			: `项目 ${item.scope.projectId.slice(0, 8)}`
		: "未记录项目";
	const conversation = session?.title ?? item.scope.sessionId ?? "当前会话";
	return `${project} · ${conversation}`;
}

async function submitPlanReply(id = state.runtime?.planReplyId): Promise<void> {
	const runtime = state.runtime;
	if (!id || !runtime?.plan || runtime.planReplyId !== id) {
		pushNotice("info", "请先用 /plan on 开启只读模式，等待模型给出新的完整回复。");
		return;
	}
	if (
		!canSend() ||
		switchingSession ||
		isRunning(state) ||
		runtime.reviewRunning ||
		submitPending ||
		planReview?.pending
	) {
		pushNotice("warning", "请先接管控制并等待当前工作结束。");
		return;
	}
	const result = await awaitCommand(manualCommand({ type: "plan.submit", id, target: runtime.scope }));
	if (result?.ok) pushNotice("info", "已设为待审计划，请打开审阅计划核对正文并确认执行。");
	else pushNotice("warning", result?.message ?? "未收到回执，请核对最新计划版本。");
	render();
}

async function openPlan(id = state.runtime?.latestPlan?.id): Promise<void> {
	const target = state.runtime?.scope;
	if (!id || !target || !canSend() || switchingSession) return;
	const view: PlanReview = { pending: "reading" };
	planReview = view;
	render();
	const result = await awaitCommand(manualCommand({ type: "plan.read", id, target }));
	if (view !== planReview) return;
	view.pending = undefined;
	if (result?.ok && result.data?.document) {
		view.document = result.data.document as PlanReview["document"];
		view.versions = result.data.versions as PlanReview["versions"];
	} else view.error = result?.message ?? "读取失败，请重新打开计划。";
	render();
	document.getElementById("plan-document")?.focus();
}

async function executeReviewedPlan(): Promise<void> {
	const view = planReview;
	const runtime = state.runtime;
	const id = view?.document?.id;
	if (
		!view ||
		view.pending ||
		view.error ||
		!id ||
		!runtime?.plan ||
		runtime.latestPlan?.id !== id ||
		!canSend() ||
		switchingSession ||
		isRunning(state)
	)
		return;
	view.pending = "executing";
	render();
	const result = await awaitCommand(
		manualCommand({ type: "plan.execute", id, confirmed: true, target: runtime.scope }),
	);
	if (view !== planReview) return;
	if (result?.ok) planReview = undefined;
	else {
		view.pending = undefined;
		view.error = result?.message ?? "未收到回执，请核对对话和任务状态。";
	}
	render();
}

function runningInputHint(): string {
	if (state.runtime?.chatWorkRunning) return "正在处理聊天派单，主任务暂不接收消息。草稿未排队，按 Esc 可停止派单。";
	const queue = terminalKeys ? "Ctrl+Q" : "Enter";
	if (!state.runtime?.steeringRunId) return `Esc 停止 · ${queue} 排队（当前任务结束后） · 当前步骤暂不接收引导`;
	return (
		(terminalKeys ? "终端键位 · " : "工作台键位 · ") +
		runInputHint({ stop: "Esc", steer: terminalKeys ? "Enter" : "Ctrl/⌘+Enter", queue })
	);
}

function shell(): string {
	const runtime = state.runtime;
	const running = isRunning(state);
	const goalBlocksControls = runtime?.goal?.status === "active" || runtime?.goal?.status === "budget-limited";
	const planTitle = runtime?.chatWorkRunning
		? "请先停止派单或等待完成再切换计划模式"
		: goalBlocksControls
			? "持续目标进行中：计划模式已锁定；先在下方暂停或放弃目标"
			: !runtime?.plan && runtime?.jobs.some(job => job.interactive && job.inputState === "ready")
				? "进入计划模式会暂停向运行中的进程输入"
				: "";
	const busyTitle = running
		? runtime?.compaction?.running
			? "正在整理上下文；完成或停止后可切换"
			: runtime?.retry
				? "正在自动重试模型请求；完成或停止后可切换"
				: "回答仍在运行；先停止或等待完成"
		: "";
	const progress = projectProgress(state.project);
	const currentScopeKey = noticeScopeKey(noticeScope(state));
	// Unresolved warnings are never trimmed: dedupe and transient statuses keep
	// the ordinary list short, and dismissing one must not hide another.
	const activeNotices = visibleNotices(state);
	const notices = activeNotices.map(item => renderNotice(item, currentScopeKey)).join("");
	const history = noticeHistory(state);
	const historyRows = history
		.map(
			item =>
				`<li><span class="notice-history-level">${esc(noticeLevelLabel(item.level))}</span><span class="notice-history-scope">${esc(noticeScopeLabel(item))}</span><span class="notice-history-text">${esc(item.message)}${item.count > 1 ? ` ×${item.count}` : ""}</span><time>${new Date(item.at).toLocaleTimeString()}</time></li>`,
		)
		.join("");
	const historyCount = history.length ? `通知历史 · ${history.length}` : "";
	const noticeActions =
		activeNotices.length > 0
			? `<div class="notice-actions"><button type="button" id="clear-notices">清空通知</button>${history.length ? `<details class="notice-history" ${noticeHistoryOpen ? "open" : ""}><summary>${historyCount}</summary><ul>${historyRows}</ul></details>` : ""}</div>`
			: history.length
				? `<details class="notice-history" ${noticeHistoryOpen ? "open" : ""}><summary>${historyCount}</summary><ul>${historyRows}</ul></details>`
				: "";
	const sessions = [...state.sessions];
	if (runtime && !sessions.some(item => sameSession(item.key, runtime.session)))
		sessions.unshift({ key: runtime.session, title: "新会话", updatedAt: 0, active: true });
	// The server cannot see page-only pictures and hides otherwise empty sessions.
	for (const key of composerAttachmentDrafts.sessions(state.projectId, state.session?.presetId)) {
		if (!sessions.some(item => sameSession(item.key, key)))
			sessions.push({ key, title: "新会话 · 本页有未发送图片", updatedAt: 0, active: false });
	}
	const visibleSessions = sessions
		.filter(item => !!item.archived === showArchivedSessions)
		.sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned));
	const interactions = runtimePending(state)
		.filter(item => activePanel !== "sidechat" || item.sideChannelId !== sideChannelId)
		.map(renderInteraction)
		.join("");
	return `
<div class="workbench" data-panel-layout="${panelLayout}" data-main-view="${activePanel === "project" ? "tasks" : "conversation"}">
	<header class="topbar">
		<div class="brand"><span class="brand-mark"><md-icon aria-hidden="true">terminal</md-icon></span>z9t</div>
		<div class="status status-${state.status}" role="status" ${state.status === "open" && !replay ? "hidden" : ""}>${replay ? "正在恢复消息" : state.status === "open" ? "已连接" : state.status === "connecting" ? "连接中" : "工作台已断开"}</div>
		<button type="button" id="choose-workspace" class="workspace-trigger" aria-label="切换工作区" title="${esc(state.cwd ?? "切换工作区")}" aria-expanded="${activePanel === "workspaces"}" ${canSend() && !switchingSession ? "" : "disabled"}>${esc(state.cwd ? folderName(state.cwd) : "切换工作区")} <span aria-hidden="true">▾</span></button>
		${state.projectTasks ? `<button id="project-capsule" aria-expanded="${activePanel === "project"}" class="project-capsule ${activePanel === "project" ? "active" : ""}" title="项目 · 已完成 ${progress.done}/${progress.total} · 关注 ${progress.focused} · 等你 ${progress.waiting}"><span class="capsule-title">任务</span><span class="capsule-detail"> · 等你 ${progress.waiting}</span></button>` : ""}
		${state.demo ? `<span class="badge demo-badge" id="demo-badge" title="当前使用本机模拟回复，不调用真实模型，也不产生费用">离线演示</span>` : ""}
		${control === false ? `<span class="badge readonly-badge">只读</span><button id="take-control">接管控制</button>` : ""}
		${state.resourcesEnabled ? `<span class="badge trace-recording-badge" id="trace-recording-badge" title="请求轨迹正在记录到本机会话状态目录；可在设置或轨迹面板停止"><span class="trace-recording-text">记录中 · 请求轨迹</span><span class="trace-recording-short" aria-hidden="true">记录中</span></span>` : ""}
		<div class="controls">
			<label class="toggle" title="${esc(planTitle)}"><input type="checkbox" id="plan-toggle" aria-label="计划模式" ${runtime?.plan ? "checked" : ""} ${runtime && canSend() && !switchingSession && !runtime.chatWorkRunning && !goalBlocksControls ? "" : "disabled"}/> <span class="toggle-label">计划模式</span></label>
			${runtime?.permissions === "full" ? `<span class="badge full-access-badge" id="full-access-badge" title="命令沙箱已关闭；可读写工作区外文件并访问网络；仅本会话生效，重启后不继承">${esc(approvalModeLabel("full"))} · 仅本会话</span>` : ""}
			<md-icon-button class="theme-button" id="theme-toggle" toggle ${isDarkTheme() ? "selected" : ""} aria-label="深色主题" title="切换浅色或深色主题"><md-icon aria-hidden="true">dark_mode</md-icon><md-icon slot="selected" aria-hidden="true">light_mode</md-icon></md-icon-button>
		</div>
	</header>
	<div class="body">
		${renderNavigation()}
		<aside id="session-sidebar" class="sidebar${sidebarOpen ? " sidebar-open" : ""}" aria-label="会话">
			<button type="button" id="close-sidebar">关闭会话栏</button>
			<button id="new-session" class="primary" title="${esc(busyTitle)}" ${switchingSession || modelChangePending || running || !canSend() ? "disabled" : ""}>＋ 新会话</button>
			<h2>会话</h2>
			<div class="session-filters" aria-label="会话筛选">
				<button type="button" id="show-recent-sessions" aria-pressed="${!showArchivedSessions}">未归档</button>
				<button type="button" id="show-archived-sessions" aria-pressed="${showArchivedSessions}">已归档</button>
			</div>
			<label class="session-search-label" for="session-search">搜索会话</label>
			<input id="session-search" type="search" maxlength="200" value="${esc(searchQuery)}" placeholder="标题或正文" ${canRead() ? "" : "disabled"} />
			${searchOpen && !searchSession && narrowLayout?.matches ? renderSearch() : ""}
			<ul class="sessions">${visibleSessions.map(renderSession).join("") || `<li class="empty">${showArchivedSessions ? "还没有归档会话" : "还没有会话"}</li>`}</ul>
			${renderWorkspaceGroups(state.recentWorkspaces, state.cwd, openWorkspaceGroups, workspaceSessionGroups, !canSend() || switchingSession || presetSwitchBlocked())}
		</aside>
		<main class="chat" aria-label="工作区">
			<div class="run-status" id="run-status" hidden>
				<span id="reply-status" role="status"></span>
				<span id="reply-elapsed" hidden></span>
				<span id="reply-note" hidden></span>
				<button type="button" id="reply-jump" hidden></button>
				<button type="button" id="running-jobs" hidden></button>
				${running && activePanel !== "project" ? `<button type="button" id="stop" aria-keyshortcuts="Escape" ${canSend() ? "" : "disabled"}>停止</button>` : ""}
			</div>
			${renderPresetSwitchReview()}
			${renderPresetSwitchStatus()}
			${control === false ? `<p class="readonly-note" role="note">只读窗口：可查阅当前项目的会话历史、搜索、文件预览和项目/记忆；输入、审批和修改需先<button type="button" data-take-control>接管控制</button>。</p>` : ""}
			${permissionConfirm ? renderPermissionConfirm() : ""}
			${previewSession ? "" : renderSessionTasks(state.session)}
			${searchOpen && searchSession ? renderSearch() : ""}
			<section class="transcript" data-scope="${esc(JSON.stringify([state.epoch, runtime?.scope.generation, state.session]))}" aria-label="当前会话">
				${liveTranscriptContent()}
			</section>
			<button type="button" id="latest-message" ${hasNewMessages ? "" : "hidden"}>有新消息 · 回到最新</button>
			${activePanel !== "project" && interactions ? `<section class="interactions" id="interactions" tabindex="-1">${interactions}</section>` : ""}
			${notices ? `<section class="notices" aria-label="通知">${notices}${noticeActions}</section>` : history.length ? `<section class="notices notices-history-only" aria-label="通知历史">${noticeActions}</section>` : ""}
			${
				runtime?.queuedMessages?.length
					? `<section class="message-queue" aria-label="待发送消息">
				<strong>引导 ${runtime.queuedMessages.filter(item => item.delivery === "steer").length} · 后续 ${runtime.queuedMessages.filter(item => !item.delivery).length}</strong>
				<ul>${runtime.queuedMessages.map(item => `<li><span>${item.delivery === "steer" ? "引导 · " : "后续 · "}${esc(item.text)}</span><button type="button" data-pause-queued="${esc(item.id)}" ${canSend() ? "" : "disabled"}>撤回并保留</button><button type="button" data-remove-queued="${esc(item.id)}" ${canSend() ? "" : "disabled"}>丢弃</button></li>`).join("")}</ul>
			</section>`
					: ""
			}
			${
				runtime?.pausedMessages?.length
					? `<section class="message-queue paused-queue" aria-label="已暂停的消息">
				<strong>已暂停${runtime.stopUnconfirmed ? "（停止未确认）" : ""} · 待你决定 · ${runtime.pausedMessages.length}</strong>
				<p class="paused-hint">${runtime.stopUnconfirmed ? "停止未确认，回答可能仍在运行。" : ""}这些消息不会自动执行。继续会把该消息作为新消息发送${isRunning(state) ? "（排在当前回答之后）" : ""}；编辑后仍暂停，原输入框草稿保持不变。暂停项与图片保存在本机会话目录的 paused-messages.json 中，每个会话最多保存 20 条、合计 32 MiB。超出部分仅保留在当前进程中，重启后无法恢复。已保存的消息重启后仍保持暂停，继续、丢弃或删除会话后清除。</p>
				<ul>${runtime.pausedMessages
					.map(item =>
						pausedEditor?.kind === "paused" && !pausedEditor.conflict && pausedEditor.id === item.id
							? `<li data-paused-id="${esc(item.id)}">${pausedEditor.render(canSend())}</li>`
							: `<li data-paused-id="${esc(item.id)}">
					<div class="paused-content"><span class="paused-label">${item.queue === "steer" ? "引导未送达" : "后续已暂停"}${item.memoryOnly ? " · 尚未保存，切换前请先处理" : ""}</span><span class="paused-text">${esc(item.text)}</span>${item.imageCount ? `<span>含 ${item.imageCount} 张图片</span>` : ""}</div>
					<div class="paused-actions">
						<button type="button" data-resume-paused="${esc(item.id)}" ${canSend() && !pausedEditor ? "" : "disabled"}>继续</button>
						<button type="button" data-edit-paused="${esc(item.id)}" ${canSend() && !pausedEditor ? "" : "disabled"}>编辑${item.imageCount ? "及换图" : ""}</button>
						${item.imageCount ? "" : `<button type="button" data-draft-paused="${esc(item.id)}" ${canSend() && !pausedEditor && !taskDraftChoicePending() && !draftConflict && !draftConflictRead && !draftNeedsServer ? "" : "disabled"}>转为草稿</button>`}
						<button type="button" data-discard-paused="${esc(item.id)}" ${canSend() && !pausedEditor ? "" : "disabled"}>丢弃</button>
					</div>
				</li>`,
					)
					.join("")}</ul>
				${
					runtime.pausedMessages.length > 1 && !pausedEditor
						? `<div class="paused-bulk"><button type="button" data-resume-all-paused ${canSend() ? "" : "disabled"}>全部继续</button><button type="button" data-discard-all-paused ${canSend() ? "" : "disabled"}>全部丢弃</button></div>`
						: ""
				}
			</section>`
					: ""
			}
			${pausedEditor && (pausedEditor.kind === "sent" || pausedEditor.conflict) ? `<section class="message-queue paused-queue">${pausedEditor.render(canSend(), !!latestForkSource())}</section>` : ""}
			${renderRuntimeStrip()}
			<form class="composer" id="composer">
				${renderWorkbenchCommands()}
				${renderSkills()}
				${renderMentions()}
				${checkingReferences ? '<p class="run-input-hint" role="status">正在核对摘录来源…</p>' : ""}
				${references.render(currentComposerAttachmentKey(), draft, !mainDraftEdit().allowed || !!submitPending)}
				${renderDraftConflict()}
				${runtime?.latestPlan && planReview ? renderPlanReview(planReview, runtime.latestPlan, runtime.plan, canSend() && !running && !runtime.reviewRunning && !switchingSession && !submitPending && !goalBlocksControls) : ""}
				${renderTaskDraftChoice()}
				${control === false ? `<p class="readonly-explanation" role="note">当前页只读：输入框不可编辑，审批和回答也需先<button type="button" data-take-control>接管控制</button>。历史、搜索和文件预览仍可查看。</p>` : ""}
				${renderComposerImages()}
				<textarea id="draft" rows="2" aria-label="输入任务" aria-autocomplete="list" ${!state.session || mainDraftEdit({ allowUnclaimed: true }).readonly ? "readonly" : ""}
					aria-controls="${visibleWorkbenchCommands().length ? "slash-list" : activeMention() ? "reference-list" : "skill-list"}"
					placeholder="${control === false ? "只读窗口；接管控制后可输入" : "输入任务，@ 引用，/ 命令，$ 技能，Shift+Enter 换行"}"></textarea>
				${runtime?.reviewRunning ? `<div class="run-input-hint" role="status">正在只读审查，草稿暂不发送。${canSend() ? '<button type="button" id="stop-review">取消审查</button>' : ""}</div>` : ""}
				${taskStartIntent && !running && !submitPending && mainDraftEdit().allowed ? '<p class="run-input-hint" id="task-start-hint" role="status" hidden></p>' : ""}
				${running && canSend() ? `<p class="run-input-hint" id="run-input-hint" role="note">${esc(runningInputHint())}</p>` : ""}
				<div class="composer-toolbar">
					${renderModelControls()}
					${renderPermissionControl()}
					<div class="composer-actions">
						<button type="button" id="insert-file" aria-expanded="${activePanel === "files" && fileReferenceMode}" ${mainDraftEdit().allowed ? "" : "disabled"}>插入文件</button>
						${runtime?.plan && runtime.planReplyId && !running && !planReview ? `<button type="button" id="submit-plan" data-reply="${esc(runtime.planReplyId)}" ${!canSend() || switchingSession || submitPending || runtime.reviewRunning ? "disabled" : ""}>将上条回复设为待审计划</button>` : ""}
						${runtime?.latestPlan ? `<button type="button" id="open-plan" ${!canSend() || switchingSession || planReview?.pending ? "disabled" : ""}>${runtime.latestPlan.started || !runtime.plan ? "查看计划" : "审阅计划"} · v${runtime.latestPlan.version}</button>` : ""}
						<button type="button" id="open-history" ${state.session && canRead() && !previewCommand ? "" : "disabled"}>历史消息</button>
						<button type="button" id="find-in-session" aria-keyshortcuts="Control+F Meta+F" ${state.session && canRead() ? "" : "disabled"}>查找本会话</button>
						${runtime?.jobs.length ? `<button type="button" id="open-job-logs" data-panel="jobs" aria-expanded="${activePanel === "jobs"}">命令日志</button>` : ""}
						${unconfirmedSubmit() ? `<button type="button" id="check-submit-history" ${canSend() ? "" : "disabled"}>查看最近消息</button>` : ""}
						${draftStatus === "failed" && canSend() && !draftConflict ? '<button type="button" id="retry-draft-save">重试保存</button>' : ""}
					</div>
					<div class="composer-send">
						<span class="draft-status">${draftConflict ? "请先处理草稿冲突" : control !== true && draftDirty ? "草稿仅保存在本标签页（未接管）" : draftStatus === "saved" ? "草稿已保存" : draftStatus === "saving" ? "保存中…" : draftStatus === "failed" ? "草稿尚未保存" : ""}</span>
						${running && runtime?.steeringRunId && !runtime.chatWorkRunning ? `<button type="button" id="steer-current-task" aria-keyshortcuts="${terminalKeys ? "Enter" : "Control+Enter Meta+Enter"}" title="在当前任务的下一次可接收时机应用这条消息" ${canSend() && !unconfirmedSubmit() && !submitPending && !switchingSession && !modelChangePending && !draftConflict && !taskDraftChoicePending() ? "" : "disabled"}>引导当前任务</button>` : ""}
						<button type="submit" class="primary" aria-keyshortcuts="${running && terminalKeys ? "Control+Q" : "Enter"}" title="${running ? (terminalKeys ? "Ctrl+Q" : "Enter") + " · 当前任务结束后发送" : "Enter 发送"}" ${runtime && canSend() && !unconfirmedSubmit() && !submitPending && !switchingSession && !modelChangePending && !runtime.reviewRunning && !runtime.chatWorkRunning && !draftConflict && !taskDraftChoicePending() ? "" : "disabled"}>${submitPending ? "发送中…" : runtime?.reviewRunning ? "审查中" : runtime?.chatWorkRunning ? "正在处理聊天派单" : running ? "排队发送" : "发送"}</button>
					</div>
				</div>
			</form>
		</main>
	</div>
	${sidebarOpen || activePanel || previewSession || (searchOpen && !searchSession) ? '<div class="drawer-backdrop" aria-hidden="true"></div>' : ""}
	${
		state.projectError
			? `<div class="project-error">项目文件错误：${esc(state.projectError.message)} <button id="retry-project" ${!canRead() || projectReader ? "disabled" : ""}>重新读取</button></div>`
			: ""
	}
	${searchOpen && !searchSession && !narrowLayout?.matches ? renderSearch() : ""}
	${activePanel ? renderPanel(interactions) : ""}
	${previewSession ? renderPreview() : ""}
</div>`;
}

function renderSession(item: WorkbenchState["sessions"][number]): string {
	const badge = sessionBadge(item, state);
	const active = sameSession(item.key, state.runtime?.session);
	const menuOpen = sameSession(item.key, sessionMenu);
	const id = `session-${encodeURIComponent(item.key.presetId)}-${encodeURIComponent(item.key.sessionId)}`;
	const cannotContinue = !canSend() || switchingSession || presetSwitchBlocked();
	return `<li class="session-item"><div class="session-row"><button id="${esc(id)}" class="session ${active ? "active" : ""}" data-preset="${esc(item.key.presetId)}" data-session="${esc(item.key.sessionId)}" ${active ? 'aria-current="true"' : ""}>
		<span class="title">${esc(item.title)}</span>
		<span class="session-badge status-${badge.kind}"><span aria-hidden="true"></span>${badge.label}</span>
		${item.pinned ? '<span class="when">已置顶</span>' : ""}
		${item.updatedAt ? `<span class="when">${new Date(item.updatedAt).toLocaleString()}</span>` : ""}
	</button>${
		active
			? ""
			: `<button type="button" class="session-continue" data-continue-preset="${esc(item.key.presetId)}" data-continue-session="${esc(item.key.sessionId)}" aria-label="继续会话 ${esc(item.title)}" title="${cannotContinue ? "当前会话忙；点标题可先预览和起草" : "继续这个会话"}" ${cannotContinue ? "disabled" : ""}>继续</button>`
	}<button type="button" class="session-menu-button" id="${esc(id)}-menu" data-manage-preset="${esc(item.key.presetId)}" data-manage-session="${esc(item.key.sessionId)}" aria-label="管理会话 ${esc(item.title)}" aria-expanded="${menuOpen}" ${canSend() ? "" : "disabled"}>⋯</button></div>
	${menuOpen ? renderSessionActions(item, active) : ""}</li>`;
}

function renderSessionActions(item: WorkbenchState["sessions"][number], active: boolean): string {
	const disabled = sessionOrganizationPending || !canSend() ? "disabled" : "";
	if (sessionForm?.kind === "rename")
		return `<form id="rename-session-form" class="session-actions" aria-label="重命名会话">
			<input id="session-title-input" aria-label="会话标题" maxlength="${MAX_SESSION_TITLE_CHARS}" value="${esc(sessionForm.title)}" required ${disabled}/>
			<button type="submit" ${disabled}>保存</button>
			<button type="button" data-session-action="cancel" ${disabled}>取消</button>
		</form>`;
	if (sessionForm?.kind === "delete")
		return `<div class="session-actions" role="group" aria-label="确认永久删除会话">
			<p>永久删除「${esc(item.title)}」？${active ? "工作台会先新建会话。" : ""}</p>
			<ul class="session-delete-scope">
				<li>会删除：本机会话记录与附件、工作台未发送草稿（所有频道）、聊天窗记录和后台回执、会话状态目录（含请求轨迹）。</li>
				<li>会保留：项目任务、验收依据和任务片段；若此会话仍被任务引用，删除会被阻止。其他会话不受影响。</li>
			</ul>
			<button type="button" class="danger" data-session-action="confirm-delete" ${disabled}>确认永久删除</button>
			<button type="button" data-session-action="cancel" ${disabled}>取消</button>
		</div>`;
	return `<div class="session-actions" role="group" aria-label="会话操作">
		${active ? "" : `<button type="button" data-session-action="continue" ${disabled}>继续会话</button>`}
		<button type="button" data-session-action="rename" ${disabled}>重命名</button>
		${item.updatedAt ? `<button type="button" data-session-action="fork" ${disabled}>从最近回复分支</button>` : ""}
		<button type="button" data-session-action="pin" ${disabled}>${item.pinned ? "取消置顶" : "置顶"}</button>
		<button type="button" data-session-action="archive" ${disabled}>${item.archived ? "移出归档" : "归档"}</button>
		<button type="button" class="danger" data-session-action="delete" ${disabled}>删除…</button>
	</div>`;
}

function renameSession(key: SessionKey): void {
	const item = state.sessions.find(session => sameSession(session.key, key));
	activePanel = undefined;
	sidebarOpen = true;
	showArchivedSessions = !!item?.archived;
	sessionMenu = key;
	sessionForm = { kind: "rename", title: item?.title ?? "" };
	render();
	const input = appRoot.querySelector<HTMLInputElement>("#session-title-input");
	input?.focus();
	input?.select();
}

function forgetLocalSessionCopies(projectId: string, key: SessionKey): boolean {
	const localKey = composerDraftKey(projectId, key);
	if (localKey) localMessageEdits.delete(localKey);
	references.clear(localKey);
	unconfirmedSubmits.delete(draftStorageKey({ ...key, channelId: "main" }, projectId));
	const draftPrefix = "my-agent-draft:";
	const keys = new Set(unsavedDrafts.keys());
	let cleared = true;
	try {
		for (let index = 0; index < sessionStorage.length; index++) {
			const name = sessionStorage.key(index);
			if (name?.startsWith(draftPrefix)) keys.add(name);
		}
	} catch {
		cleared = false;
	}
	for (const storageKey of keys) {
		if (!storageKey.startsWith(draftPrefix)) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(storageKey.slice(draftPrefix.length));
		} catch {
			continue;
		}
		if (
			!Array.isArray(parsed) ||
			parsed[0] !== projectId ||
			parsed[1] !== key.presetId ||
			parsed[2] !== key.sessionId
		)
			continue;
		unsavedDrafts.delete(storageKey);
		try {
			sessionStorage.removeItem(storageKey);
		} catch {
			cleared = false;
		}
	}
	if (compositionOwner?.projectId === projectId && sameSession(compositionOwner.key, key)) {
		compositionOwner = undefined;
		composing = false;
		renderPending = false;
	}
	for (const sideKey of sideChats.keys()) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(sideKey);
		} catch {
			continue;
		}
		if (
			Array.isArray(parsed) &&
			typeof parsed[0] === "string" &&
			parsed[0] === JSON.stringify([projectId, key.presetId, key.sessionId])
		)
			sideChats.delete(sideKey);
	}
	if (sideGroupsScope === JSON.stringify([projectId, key.presetId, key.sessionId])) {
		sideGroups = [];
		sideGroupsScope = undefined;
	}
	if (projectId !== state.projectId) return cleared;
	clearExpandedEntries(key);
	if (sameSession(previewCommand?.session, key)) previewCommand = undefined;
	if (sameSession(previewSession, key)) closePreview();
	if (
		sameSession(searchSession, key) ||
		searchResult?.hits.some(hit => sameSession(hit.session, key)) ||
		(!searchSession && searchRequest)
	) {
		closeSearch();
		searchResult = undefined;
	}
	for (const [id, entry] of pendingTaskDrafts) if (sameSession(entry.key, key)) pendingTaskDrafts.delete(id);
	for (const [taskId, copies] of taskDraftCopies) {
		for (const [version, copy] of copies) if (sameSession(copy.key, key)) copies.delete(version);
		if (!copies.size) taskDraftCopies.delete(taskId);
	}
	if (sameSession(taskDraftChoice?.key, key)) taskDraftChoice = undefined;
	if (sameSession(taskDraftVisible?.key, key)) taskDraftVisible = undefined;
	if (
		projectId === state.projectId &&
		taskStartIntent?.projectId === projectId &&
		sameSession(taskStartIntent.key, key)
	)
		taskStartIntent = undefined;
	if (state.ui)
		state = { ...state, ui: { ...state.ui, drafts: state.ui.drafts.filter(entry => !sameSession(entry.key, key)) } };
	const deletedComposerKey = composerDraftKey(projectId, key);
	composerAttachmentDrafts.removeSession(projectId, key);
	if (
		composerAttachmentsDraftKey === deletedComposerKey ||
		currentComposerAttachmentKey() === deletedComposerKey
	) {
		composerAttachments = [];
		composerAttachmentsDraftKey = undefined;
	}
	if (sameSession(draftKey, key)) {
		draftDirty = false;
		resetDraftTarget();
	}
	return cleared;
}

async function organizeSession(key: SessionKey, action: SessionOrganizationAction): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || sessionOrganizationPending || switchingSession) return;
	const command = organizeSessionCommand(state, key, action, context());
	if (!command) {
		if (action.kind === "delete") pushNotice("warning", "该会话还有已暂停的消息；请先继续或丢弃，再删除会话。");
		return;
	}
	const deletingActive = action.kind === "delete" && sameSession(state.session, key);
	sessionOrganizationPending = true;
	if (deletingActive) switchingSession = true;
	render();
	try {
		if (deletingActive && !(await flushDraft())) {
			pushNotice("warning", "草稿尚未保存，未发出删除命令。");
			return;
		}
		const result = await awaitCommand(command, deletingActive ? 120_000 : 20_000);
		if (result?.ok) {
			sessionMenu = undefined;
			sessionForm = undefined;
			if (action.kind === "delete") {
				const cleared = forgetLocalSessionCopies(projectId, key);
				if (!cleared) pushNotice("warning", "会话已删除，但本标签页无法清理浏览器草稿。");
				else pushNotice("success", "会话已删除，本页草稿已清理。");
			} else if (action.kind === "archive") {
				pushNotice("success", action.archived ? "会话已归档。" : "会话已移出归档。");
			}
		} else if (!result) pushNotice("warning", "会话操作结果未确认，请检查会话列表。");
	} finally {
		sessionOrganizationPending = false;
		if (deletingActive) switchingSession = false;
		render();
	}
}

function renderSessionTasks(session: SessionKey | undefined): string {
	if (!session || !state.project || !state.projectTasks) return "";
	const tasks = tasksForSession(state.project.tasks, session);
	if (!tasks.length) return "";
	return `<div class="session-tasks" aria-label="会话关联任务">
		${tasks.length > 1 ? `<span class="task-count">${taskStartIntent && tasks.some(task => task.id === taskStartIntent?.taskId) ? `另有 ${tasks.length - 1} 项` : `关联 ${tasks.length} 项`}</span>` : ""}
		${tasks.map(task => `<button id="${esc(taskChipId(task.id))}" data-task-view="${esc(task.id)}" title="${esc(taskStatusTooltip(task))}" aria-current="${taskStartIntent?.taskId === task.id}">${esc(taskLabel(task))} · ${esc(taskStatusLabel(task))}</button>`).join("")}
	</div>`;
}

function sideDraftMarkup(session: SessionKey): string {
	const key = mainDraftKey(session);
	const storage = draftStorageKey(key);
	const owner = state.sessions.find(item => sameSession(item.key, state.session))?.title ?? "当前会话";
	return renderPreviewDraft({
		owner,
		pending: runtimePending(state).length,
		busy: presetSwitchBlocked(),
		canEdit: canSend() && !switchingSession,
		saving: previewSaves.has(storage),
		feedback: previewFeedback?.key === storage ? previewFeedback.message : undefined,
		local: localDraft(key),
		serverText: draftFor(state, key) ?? "",
		serverRevision: state.ui?.revision ?? 0,
	});
}

async function savePreviewDraft(session: SessionKey): Promise<void> {
	const project = state.projectId;
	const key = mainDraftKey(session);
	const storage = draftStorageKey(key);
	const local = localDraft(key);
	if (
		!project ||
		!canSend() ||
		sameSession(session, state.session) ||
		switchingSession ||
		composing ||
		previewSaves.has(storage)
	)
		return;
	if (!local) {
		previewFeedback = { key: storage, message: "没有尚未保存的修改。" };
		render();
		return;
	}
	const decision = decideDraftTakeover({
		local,
		serverText: draftFor(state, key) ?? "",
		serverRevision: state.ui?.revision ?? 0,
	});
	if (decision.kind === "conflict") return;
	if (decision.kind === "adopt-server") {
		cacheDraft(key);
		previewFeedback = { key: storage, message: "已保存到此会话。" };
		render();
		return;
	}
	const command = uiSaveCommand(state, { drafts: [{ key, text: local.text || null }] }, context());
	if (!command) return;
	previewSaves.add(storage);
	render();
	try {
		const reply = await awaitCommand(command, 4000);
		if (state.projectId !== project) return;
		const read = reply?.code === "conflict" && canRead() ? uiReadCommand(state, context()) : undefined;
		const result = read ? await awaitCommand(read, 4000) : reply;
		if (state.projectId !== project) return;
		const ui = result?.ok ? (result.data?.ui as WorkbenchState["ui"]) : undefined;
		if (ui && acceptDraftUiRevision(project, state.projectId, ui.revision, state.ui?.revision ?? 0)) {
			state = { ...state, ui };
			if (draftDirty) noteServerDraftChange();
			else syncDraftFromServer();
		}
		if (reply?.ok && ui && (draftFor(state, key) ?? "") === local.text) {
			if (localDraft(key, project)?.text === local.text) cacheDraft(key, undefined, undefined, project);
			previewFeedback = { key: storage, message: "已保存到此会话。" };
		} else previewFeedback = { key: storage, message: "保存未确认，已暂存在本页。请核对版本后重试。" };
	} finally {
		previewSaves.delete(storage);
		render();
	}
}

function bindPreviewDraft(): void {
	const field = appRoot.querySelector<HTMLTextAreaElement>("#preview-draft");
	const session = previewSession;
	const project = state.projectId;
	if (!field || !session || !project || sameSession(session, state.session)) return;
	const key = mainDraftKey(session);
	const local = localDraft(key, project);
	const serverText = draftFor(state, key) ?? "";
	const serverRevision = state.ui?.revision ?? 0;
	const decision = decideDraftTakeover({ local, serverText, serverRevision });
	field.value = decision.kind === "conflict" ? decision.local.text : decision.text;
	const base =
		local && (decision.kind === "keep-local" || decision.kind === "conflict")
			? { text: local.baseText, revision: local.baseRevision }
			: { text: serverText, revision: serverRevision };
	const store = () => {
		if (
			!appRoot.contains(field) ||
			field.readOnly ||
			project !== state.projectId ||
			sameSession(session, state.session)
		)
			return;
		previewFeedback = undefined;
		cacheDraft(key, field.value, base, project);
		const status = document.getElementById("preview-draft-status");
		if (status && decision.kind !== "conflict") status.textContent = "已暂存在本页";
	};
	field.addEventListener("input", store);
	field.addEventListener("compositionstart", () => {
		composing = true;
	});
	field.addEventListener("compositionend", () => {
		composing = false;
		store();
		if (renderPending) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#save-preview-draft")?.addEventListener("click", () => void savePreviewDraft(session));
	appRoot.querySelector("#return-to-owner")?.addEventListener("click", () => {
		closePreview();
		sidebarOpen = false;
		render();
		const target = appRoot.querySelector<HTMLElement>(runtimePending(state).length ? ".interactions" : "#draft");
		target?.focus({ preventScroll: true });
		target?.scrollIntoView?.({ block: "nearest" });
	});
}

function renderPreview(): string {
	const title = previewTitle ?? state.sessions.find(item => sameSession(item.key, previewSession))?.title;
	const resume = previewSession && !sameSession(previewSession, state.session) ? previewSession : undefined;
	const crossPreset = resume && resume.presetId !== state.session?.presetId;
	const displayedSources = new Set<string>();
	const entries =
		renderTranscript(
			(previewPage?.entries ?? []).map(entry => displayEntry(previewSession, entry, "preview")),
			entry => {
				const firstPart = entry.sourceId !== undefined && !displayedSources.has(entry.sourceId);
				if (entry.sourceId !== undefined) displayedSources.add(entry.sourceId);
				let focus = previewPage?.focus;
				if (focus && previewSession) {
					const expanded = expandedEntries.get(entryKey(previewSession, entry.id, "preview"));
					const original = previewPage?.entries.find(item => item.id === entry.id);
					if (expanded && original && focus.entryId === entry.id) {
						const delta = (original.shownOffset ?? 0) - expanded.offset;
						focus = { ...focus, start: focus.start + delta, end: focus.end + delta };
					}
				}
				return renderEntry(entry, focus, firstPart, previewSession, { surface: "preview" });
			},
			{ showTrailingChanges: !previewPage?.newerCursor, showChangeRestore: false },
		) || '<p class="empty">这个会话还没有可显示的记录。</p>';
	const header = renderPanelHeader({
		title: "只读预览",
		titleId: "preview-title",
		primary:
			control && resume
				? `<button type="button" id="preview-activate" ${switchingSession || !canSend() || presetSwitchBlocked() || previewSaves.has(draftStorageKey(mainDraftKey(resume))) ? "disabled" : ""}>${crossPreset ? `切换到 ${esc(presetLabel(resume.presetId))} 并继续` : "在此继续"}</button>`
				: undefined,
		close: taskReadingPosition
			? { id: "close-preview", label: "返回任务", text: "返回任务" }
			: { id: "close-preview", label: "关闭预览" },
	});
	return `<section class="preview-overlay" aria-labelledby="preview-title">
		${header}
		${title ? `<p class="project-summary preview-session-title" dir="auto">${esc(title)}</p>` : ""}
		${
			searchOpen && searchSession && previewPage?.focus && searchResult?.hits.length
				? '<div class="project-actions"><button type="button" id="preview-search-next" title="回车到下一处，Shift+回车到上一处">下一处</button></div>'
				: ""
		}
		${renderSessionTasks(previewSession)}
		${renderFragmentForm()}
		${renderFragmentFeedback()}
		<div class="preview-transcript transcript" data-scope="${esc(JSON.stringify(["preview", previewSession]))}">
			${previewPage?.cursor ? `<button id="preview-older" ${previewCommand ? "disabled" : ""}>更早消息</button>` : ""}
			${entries}
			${previewPage?.newerCursor ? `<button id="preview-newer" ${previewCommand ? "disabled" : ""}>更新消息</button>` : ""}
		</div>
		${resume && control ? sideDraftMarkup(resume) : ""}
	</section>`;
}

function renderFragmentForm(): string {
	if (!fragmentSelection || !previewSession || !control) return "";
	const tasks = orderedProjectTasks(state.project);
	return `<form id="fragment-form" class="fragment-form">
		<label for="fragment-task">添加到任务</label>
		<select id="fragment-task" ${fragmentBusy ? "disabled" : ""}>
			${tasks.map(task => `<option value="${esc(task.id)}" ${task.id === fragmentSelection?.taskId ? "selected" : ""}>${esc(taskLabel(task))}</option>`).join("")}
		</select>
		<button type="submit" ${fragmentBusy ? "disabled" : ""}>保存片段</button>
		<button type="button" id="cancel-fragment" ${fragmentBusy ? "disabled" : ""}>取消</button>
	</form>`;
}

function renderFragmentFeedback(): string {
	if (!fragmentFeedback) return "";
	return `<p class="notice ${fragmentFeedback.error ? "notice-error" : "notice-success"}" role="status">${esc(fragmentFeedback.text)}</p>`;
}

function highlighted(text: string, start: number, end: number): string {
	return `${esc(text.slice(0, start))}<mark>${esc(text.slice(start, end))}</mark>${esc(text.slice(end))}`;
}

function renderSearch(): string {
	const hits = searchResult?.hits ?? [];
	const scoped = searchSession !== undefined;
	const matchCount = searchResult?.matchCount ?? hits.length;
	const messageCount = searchResult?.messageCount ?? hits.length;
	const position =
		searchIndex >= 0 && searchIndex < hits.length
			? `当前第 ${(searchIndex + 1).toLocaleString()} 处`
			: "尚未定位";
	const navigation = scoped
		? `<div class="search-nav">
			<button id="search-prev" type="button" ${hits.length && !searchLoading ? "" : "disabled"}>上一处</button>
			<span id="search-position" role="status">${searchLoading ? "搜索中…" : hits.length ? position : ""}</span>
			<button id="search-next" type="button" ${(hits.length || searchResult?.cursor) && !searchLoading ? "" : "disabled"}>下一处</button>
		</div>`
		: "";
	const counts =
		searchQuery.trim() && !searchError && (searchLoading || hits.length || matchCount)
			? `<p class="search-counts" id="search-counts">${searchLoading ? "搜索中…" : `匹配 ${messageCount.toLocaleString()} 条消息 · 共 ${matchCount.toLocaleString()} 处${hits.length < matchCount ? ` · 已载入 ${hits.length.toLocaleString()} 处` : ""}`}${searchResult?.truncated ? " · 匹配过多，仅显示部分" : ""}</p>`
			: "";
	return `<section class="session-search-panel${scoped ? " conversation-search-panel" : ""}" aria-label="${scoped ? "查找当前会话" : "会话搜索结果"}">
		<header>${
			scoped
				? `<input id="conversation-search" type="text" aria-label="查找当前会话" maxlength="200" value="${esc(searchQuery)}" placeholder="查找当前会话正文">`
				: "<strong>会话搜索</strong>"
		}<button id="close-search">关闭</button></header>
		${searchLoading ? '<p role="status">搜索中…</p>' : ""}
		${counts}
		${navigation}
		${searchError ? `<p role="alert">${esc(searchError)}</p>` : ""}
		${searchResult?.unreadable ? `<p>${searchResult.unreadable} 个会话暂时无法读取</p>` : ""}
		${searchQuery.trim() && !searchLoading && !searchError && !hits.length && !matchCount ? `<p>${scoped ? "没有匹配的正文" : "没有匹配的会话"}</p>` : ""}
		<ul>${hits
			.map(
				(hit, index) => `<li><button data-search-hit="${index}" ${index === searchIndex ? 'aria-current="true" class="active"' : ""}>
			${scoped ? "" : `<strong>${esc(hit.title)}</strong>`}<small>${hit.role === "user" ? "你" : hit.role === "assistant" ? "助手" : "标题"}${scoped ? ` · 第 ${(index + 1).toLocaleString()} 处${hit.occurrences && hit.occurrences > 1 ? `（本条第 ${hit.occurrence}/${hit.occurrences} 处）` : ""}` : ` · ${esc(hit.session.presetId)}`}</small>
			<span>${highlighted(hit.snippet, hit.matchStart, hit.matchEnd)}</span>
		</button></li>`,
			)
			.join("")}</ul>
		${searchResult?.cursor && !searchError ? `<button id="search-more" ${searchLoading ? "disabled" : ""}>更多结果</button>` : ""}
	</section>`;
}

function currentSkills() {
	if (taskDraftChoicePending() || slashHelpOpen || parseWorkbenchSlash(draft)) return [];
	return skillHidden ? [] : skillOptions(state.resources, draft, skillCursor);
}

function renderSkills(): string {
	const items = currentSkills();
	if (!items.length) return "";
	const selected = items[Math.min(items.length - 1, skillIndex)]!;
	return `<div class="skill-menu">
		<ul id="skill-list" role="listbox" aria-label="技能" aria-activedescendant="skill-${items.indexOf(selected)}">
			${items
				.map(
					(item, index) => `<li role="option" aria-selected="${item === selected}" id="skill-${index}">
				<button type="button" data-skill="${index}"><strong>$${esc(item.key)}</strong>
				<span>${esc((item.description ?? "").replace(/\s+/g, " ").trim())}</span></button></li>`,
				)
				.join("")}
		</ul>
		<details id="skill-description" ${skillExpanded ? "open" : ""}>
			<summary id="skill-summary">完整说明 · $${esc(selected.key)}</summary><p>${esc(selected.description ?? "")}</p>
		</details>
	</div>`;
}

function visibleWorkbenchCommands(): readonly WorkbenchCommand[] {
	if (!canSend() || slashHidden || switchingSession || taskDraftChoicePending()) return [];
	return slashHelpOpen ? WORKBENCH_COMMANDS : slashSuggestions(draft);
}

function renderWorkbenchCommands(): string {
	const items = visibleWorkbenchCommands();
	if (!items.length) return "";
	const selected = Math.min(slashIndex, items.length - 1);
	return `<div class="skill-menu slash-menu">
		<ul id="slash-list" role="listbox" aria-label="工作台命令" aria-activedescendant="slash-${selected}">
			${items
				.map(
					(item, index) => `<li id="slash-${index}" role="option" aria-selected="${index === selected}">
					<button type="button" data-slash="${item.name}"><strong>/${item.name}${"argument" in item ? ` ${esc(item.argument)}` : ""}</strong>
					<span>${esc(item.description)}</span></button>
				</li>`,
				)
				.join("")}
		</ul>
	</div>`;
}

function runWorkbenchCommand(name: string, args = "", consume = false): void {
	// Menu and shortcut command paths are not task starts either.
	clearTaskStartIntent();
	if (taskDraftChoicePending()) {
		pushNotice("warning", "请先选择保留现有草稿还是改用任务说明，再运行命令。");
		return;
	}
	if (!canSend() || switchingSession) return;
	if (draftConflict || draftConflictRead || draftNeedsServer) {
		pushNotice("warning", "请先处理草稿冲突或等待草稿核对完成，再运行命令。");
		return;
	}
	const item = WORKBENCH_COMMANDS.find(command => command.name === name);
	if (!item) {
		const hint =
			name === "retry" || name === "redo"
				? "请在失败或中断的回答下查看重试选项。重试会重新请求模型。"
				: name === "login" || name === "logout"
					? "请打开设置中的模型连接，或在终端管理登录。"
					: name === "hotkeys"
						? "输入 /help 查看命令。设置中可切换终端快捷键。"
						: "输入 /help 查看可用命令。";
		pushNotice("warning", `工作台没有 /${name} 命令。${hint}`);
		return;
	}
	const usage = () => pushNotice("warning", `用法 /${item.name}${"argument" in item ? ` ${item.argument}` : ""}`);
	if (args && !("argument" in item)) return usage();
	const finish = () => {
		if (consume) {
			releaseTaskDraftVisible(draftKey);
			draft = "";
			draftDirty = true;
			scheduleDraftSave();
		}
		slashHelpOpen = false;
		slashHidden = false;
		slashIndex = 0;
	};
	const dispatch = (command: GuiCommand | undefined) => {
		if (!command) {
			pushNotice("warning", "当前会话无法使用这条命令。");
			return;
		}
		if (send(command)) finish();
		render();
	};
	switch (item.name) {
		case "help":
			finish();
			slashHelpOpen = true;
			render();
			appRoot.querySelector<HTMLElement>("#draft")?.focus();
			break;
		case "new":
			finish();
			showArchivedSessions = false;
			void switchSession();
			break;
		case "resume":
			finish();
			activePanel = undefined;
			showArchivedSessions = false;
			sidebarOpen = true;
			closePreview();
			closeSearch();
			if (args) updateSearch(args);
			else render();
			appRoot.querySelector<HTMLElement>("#session-search")?.focus();
			break;
		case "rename":
			if (!state.session || args.length > MAX_SESSION_TITLE_CHARS) return usage();
			finish();
			if (args) void organizeSession(state.session, { kind: "rename", title: args });
			else renameSession(state.session);
			break;
		case "pin":
		case "archive": {
			if (!state.session) return;
			const current = state.sessions.find(session => sameSession(session.key, state.session));
			finish();
			void organizeSession(
				state.session,
				item.name === "pin" ? { kind: "pin", pinned: !current?.pinned } : { kind: "archive", archived: true },
			);
			break;
		}
		case "history":
			finish();
			openCurrentHistory("draft");
			break;
		case "find":
			finish();
			if (args && state.session) updateSearch(args, state.session);
			findInSession();
			break;
		case "model": {
			if (accountConfirm) {
				pushNotice("warning", "先取消退出供应商的确认，再切换模型。");
				break;
			}
			if (!canChangeModel()) {
				pushNotice("warning", "会话空闲后可切换模型。");
				break;
			}
			if (!args) {
				finish();
				render();
				openModelPicker("draft");
				break;
			}
			const available = state.models.filter(candidate => candidate.configured);
			const model = available.find(candidate => candidate.key === args);
			const matching = model ? [model] : available.filter(candidate => candidate.id === args);
			if (matching.length !== 1) {
				pushNotice("warning", "未找到唯一模型。使用 /model 打开列表，或输入完整连接 key。");
				break;
			}
			finish();
			void chooseModel(matching[0]!);
			render();
			break;
		}
		case "effort": {
			const levels = state.runtime?.thinkingLevels ?? [];
			if (!canChangeModel() || levels.length <= 1) {
				pushNotice("warning", levels.length <= 1 ? "当前模型没有可切换的思考档位。" : "会话空闲后可切换思考强度。");
				break;
			}
			const level = args.toLowerCase();
			if (level && !levels.includes(level)) {
				pushNotice("warning", `用法 /effort [${levels.join("|")}]`);
				break;
			}
			finish();
			render();
			if (level) void chooseEffort(level);
			else document.getElementById("thinking-level")?.focus();
			break;
		}
		case "plan":
			if (args === "submit") {
				finish();
				void submitPlanReply();
				render();
				break;
			}
			if (args === "review") {
				finish();
				render();
				if (state.runtime?.latestPlan) void openPlan();
				else pushNotice("info", "暂无计划。用 /plan on 请模型提出方案，再用 /plan submit 提交最新回复。");
				break;
			}
			if (args === "status") {
				finish();
				pushNotice(
					"info",
					!state.runtime ? "运行状态尚未就绪。" : state.runtime.plan ? "当前模式为只读计划。" : "当前模式为执行。",
				);
				render();
				break;
			}
			if (args && args !== "on" && args !== "off") return usage();
			dispatch(setPlanCommand(state, args ? args === "on" : !state.runtime?.plan, context()));
			break;
		case "code-mode":
		case "permissions":
			if (!args) {
				if (isRunning(state)) {
					pushNotice("warning", "回答仍在运行，请先停止或等待完成再切换设置。");
					break;
				}
				if (item.name === "code-mode" && state.runtime?.codeMode === undefined) {
					pushNotice("warning", "当前会话不支持 Code Mode。");
					break;
				}
				finish();
				if (item.name === "code-mode") {
					openWorkbenchPanel("runtime", "draft");
					document.getElementById("runtime-current")?.setAttribute("open", "");
					const select = appRoot.querySelector<HTMLSelectElement>("#code-mode-select");
					if (select?.disabled) pushNotice("warning", select.title || "当前无法切换 Code Mode。");
					else select?.focus();
				} else {
					render();
					document.getElementById("permissions")?.focus();
				}
			} else if (item.name === "code-mode") {
				if (args !== "off" && args !== "on" && args !== "auto") return usage();
				dispatch(setCodeModeCommand(state, args, context()));
			} else {
				if (args !== "manual" && args !== "auto" && args !== "full") return usage();
				finish();
				requestPermissionChange(args);
				render();
			}
			break;
		case "stop":
			dispatch(isRunning(state) ? stopCommand(state, context()) : undefined);
			break;
		case "diff":
		case "review":
		case "undo":
			if (item.name !== "undo" && !validGitBase(args)) return usage();
			if (switchingSession || !canSend() || changesPanel.restorePending) {
				pushNotice("warning", "请先取得控制权并等待会话切换或文件恢复完成。");
				break;
			}
			finish();
			if (item.name === "undo") {
				showGitDiff = false;
				openWorkbenchPanel("changes", "draft", true);
			} else openGitDiff(item.name === "review", args);
			break;
		case "trace":
			finish();
			openWorkbenchPanel("trace", "draft");
			break;
		case "team": {
			if (submitPending) return;
			const command = submitCommand(state, `/team ${args || "list"}`, context());
			if (command && send(command)) {
				if (consume)
					submitPending = { commandId: command.commandId, text: draft, key: draftKey, projectId: state.projectId };
				slashHelpOpen = false;
				slashHidden = true;
				render();
			}
			break;
		}
	}
}

const primaryDestinations = [
	["changes", "变更", "code"],
	["files", "文件", "folder_open"],
	["sidechat", "聊天窗", "chat_bubble"],
	["runtime", "设置", "settings"],
] as const;
const secondaryDestinations = [
	["memory", "记忆", "description"],
	["sources", "研究来源", "search"],
	["trace", "轨迹", "history"],
	["jobs", "终端", "terminal"],
] as const;

function destinationContent(label: string, icon: string): string {
	return `<md-ripple></md-ripple><span class="destination-icon"><md-icon aria-hidden="true">${icon}</md-icon></span><span>${label}</span>`;
}

function renderNavigation(): string {
	const destination = ([id, label, icon]: readonly [PanelId, string, string]) =>
		`<button type="button" class="destination${activePanel === id ? " active" : ""}" id="open-panel-${id}" data-panel="${id}" aria-expanded="${activePanel === id}">${destinationContent(label, icon)}</button>`;
	const primary = primaryDestinations;
	return `<nav class="workbench-navigation" aria-label="工作台导航">
		<button type="button" id="toggle-sidebar" class="destination${sidebarOpen || !activePanel ? " active" : ""}" aria-controls="session-sidebar" aria-expanded="${!narrowLayout?.matches || sidebarOpen}">${destinationContent("会话", "view_sidebar")}</button>
		${primary.map(destination).join("")}
		<button type="button" id="toggle-more-navigation" class="destination${moreNavigationOpen || secondaryDestinations.some(([id]) => id === activePanel) ? " active" : ""}" aria-controls="navigation-secondary" aria-expanded="${moreNavigationOpen}">${destinationContent("更多", "tune")}</button>
		<div class="navigation-secondary" id="navigation-secondary" data-open="${moreNavigationOpen}">${secondaryDestinations.map(destination).join("")}</div>
	</nav>`;
}

async function loadResearchList(offset = 0, append = false): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canRead()) return;
	const request = ++researchRequest;
	researchLoading = true;
	researchError = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "research.list", target: { kind: "workspace", projectId }, offset, limit: 50 },
			"research-",
		),
		15_000,
	);
	if (request !== researchRequest || projectId !== state.projectId) return;
	researchLoading = false;
	const page = result?.ok ? (result.data?.research as ResearchSourceListWire | undefined) : undefined;
	if (!page) researchError = result?.message ?? "未收到来源列表，请重试。";
	else if (append && researchList) {
		const seen = new Set(researchList.sources.map(source => source.id));
		researchList = {
			...page,
			offset: researchList.offset,
			sources: [...researchList.sources, ...page.sources.filter(source => !seen.has(source.id))],
		};
	} else researchList = page;
	render();
}

async function loadResearchSource(
	id: string,
	options: { offset?: number; limit?: number; page?: number } = {},
): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canRead() || !id) return;
	const request = ++researchRequest;
	researchLoading = true;
	researchError = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{
				type: "research.read",
				target: { kind: "workspace", projectId },
				sourceId: id,
				limit: 12_000,
				...options,
			},
			"research-",
		),
		15_000,
	);
	if (request !== researchRequest || projectId !== state.projectId) return;
	researchLoading = false;
	if (result?.ok) researchDetail = result.data?.source as ResearchSourceDetailWire | undefined;
	else researchError = result?.message ?? "未收到来源详情，请重试。";
	render();
}

function researchAcquisitionLabel(acquisition: ResearchSourceDetailWire["coverage"]["acquisition"]): string {
	switch (acquisition) {
		case "search":
			return "搜索摘要";
		case "fetched":
			return "已抓取网页正文";
		case "local":
			return "本地资料正文";
		case "mcp":
			return "MCP 外部结果（真实性未独立验证）";
		default:
			return "旧记录（覆盖范围未知）";
	}
}

function renderResearchPanel(): string {
	const disabled = !canRead() || researchLoading ? "disabled" : "";
	const feedback = researchError
		? `<p role="alert" class="task-meta">${esc(researchError)}</p>`
		: researchLoading
			? '<p role="status" class="task-meta">正在读取本地来源记录…</p>'
			: "";
	if (researchDetail) return feedback + renderResearchDetail(researchDetail);
	const rows =
		researchList?.sources
			.map(source => {
				return `<li class="research-source">
				<button type="button" id="research-row-${esc(source.id)}" data-research-source="${esc(source.id)}" ${disabled}>
					<strong dir="auto">${esc(source.id)} · ${esc(source.title)}</strong>
					<span class="task-meta">${esc(researchAcquisitionLabel(source.coverage.acquisition))} · ${source.read ? "已取得正文" : "仅搜索摘要"}</span>
				</button></li>`;
			})
			.join("") ?? "";
	const shown = researchList?.sources.length ?? 0;
	const first = shown ? (researchList?.offset ?? 0) + 1 : 0;
	const list = researchList
		? `<ul class="research-sources" aria-label="当前会话研究来源">${rows || '<li class="empty">当前会话尚无来源记录。</li>'}</ul>
			<p class="files-note">${shown ? `显示第 ${first}–${first + shown - 1} 条来源，共 ${researchList.total} 条。` : `本会话共有 ${researchList.total} 条来源。`}</p>
			${researchList.nextOffset === undefined ? "" : `<div class="project-actions"><button type="button" data-research-more="${researchList.nextOffset}" ${disabled}>加载更早来源</button></div>`}`
		: "";
	return `${feedback}${list}${panelSection("research-scope", "关于来源记录", '<p class="task-meta">这里显示当前会话的本地记录。报告引用来自最近 20 份报告记录，旧版本记录可能包含未写入的报告。读取不会请求模型。</p>')}`;
}

function renderResearchDetail(detail: ResearchSourceDetailWire): string {
	const location = detail.finalUrl ?? detail.url ?? detail.path;
	const locationHtml =
		location && /^https?:\/\//i.test(location)
			? `<a href="${esc(location)}" target="_blank" rel="noopener noreferrer" dir="auto">${esc(location)}</a>`
			: `<span dir="auto">${esc(location ?? "无外部地址（仅本地记录）")}</span>`;
	const coverage = detail.coverage;
	const pages =
		coverage.totalPages === undefined
			? ""
			: `<p class="task-meta">PDF 页：已提取 ${coverage.extractedPages ?? "未知"} / 共 ${coverage.totalPages}${coverage.truncatedPages?.length ? `；截断页 ${esc(coverage.truncatedPages.join("、"))}` : ""}</p>`;
	const references = detail.reportReferences.length
		? `<section aria-label="报告引用"><h4>报告引用（当前会话最近 20 份记录）</h4><ul>${detail.reportReferences
				.flatMap(report => report.claims)
				.map(claim => `<li>${claim.inference ? "推断：" : ""}${esc(claim.text)}</li>`)
				.join("")}</ul></section>`
		: '<p class="task-meta">报告引用：暂无。当前运行还没有生成引用此来源的报告。</p>';
	const next =
		detail.range.nextOffset !== undefined
			? `<button type="button" data-research-continue="${detail.range.nextOffset}" data-research-page="${detail.range.page ?? ""}" data-research-source-id="${esc(detail.id)}">继续读下一段（从第 ${detail.range.nextOffset} 字符）</button>`
			: detail.range.nextPage !== undefined
				? `<button type="button" data-research-continue="page" data-research-page="${detail.range.nextPage}" data-research-source-id="${esc(detail.id)}">读取第 ${detail.range.nextPage} 页</button>`
				: detail.range.page === undefined && (detail.coverage.totalPages ?? 0) > 1
					? `<button type="button" data-research-continue="page" data-research-page="1" data-research-source-id="${esc(detail.id)}">按页读取第 1 页</button>`
					: "";
	return `<section class="research-detail" id="research-detail" aria-label="来源详情">
		<h3 dir="auto">来源 ${esc(detail.id)} · ${esc(detail.title)}</h3>
		<p class="task-meta">定位原文：${locationHtml}</p>
		<p class="task-meta">获取方式：${esc(researchAcquisitionLabel(coverage.acquisition))} · 读取状态：${detail.read ? "已实际取得正文" : "仅搜索摘要，不能当作已读证据"}</p>
		<p class="task-meta">已提取 ${coverage.extractedChars} 字符；总量 ${coverage.totalChars === null ? "未知" : `${coverage.totalChars} 字符`}（${coverage.extractionTruncated === null ? "是否截断未知" : coverage.extractionTruncated ? "提取已截断" : "提取完整"}${coverage.fetchTruncated ? "；抓取阶段已截断" : ""}）</p>
		${pages}
		<p class="task-meta">当前显示第 ${detail.range.offset}–${detail.range.end} 字符 / 共 ${detail.range.totalChars} 字符${detail.range.page === undefined ? "" : ` · 第 ${detail.range.page} 页`}${detail.range.end < detail.range.totalChars ? " · 之后仍有内容" : detail.range.offset > 1 ? " · 续读范围，之前的字符未显示" : " · 当前范围完整"}</p>
		${references}
		<pre tabindex="0" aria-label="来源正文">${esc(detail.text)}</pre>
		<div class="project-actions">${next}</div>
	</section>`;
}

function showsPanelDetail(panel: PanelId): boolean {
	switch (panel) {
		case "files":
			return !!filesView.preview;
		case "sources":
			return !!researchDetail;
		case "trace":
			return !!(traceDetail || traceCompareResult);
		case "changes":
			return showGitDiff || !!(changesPanel.preview || changesPanel.restore || changesPanel.previewLoading);
		case "jobs":
			return !!jobLog;
		case "project":
			return !!selectedTask || currentTaskPage() === "edit";
		default:
			return false;
	}
}

function returnToPanelList(): void {
	switch (activePanel) {
		case "files":
			fileRequest++;
			filesView = { ...filesView, preview: undefined, loading: false, error: undefined, opened: false };
			break;
		case "sources":
			researchRequest++;
			researchDetail = undefined;
			researchLoading = false;
			researchError = undefined;
			break;
		case "trace":
			traceDetailRequest++;
			traceCompareRequest++;
			traceDetail = undefined;
			traceCompareResult = undefined;
			break;
		case "changes":
			if (changesPanel.restorePending) return;
			showGitDiff = false;
			changesPreviewRequest++;
			changesPanel = {
				...changesPanel,
				preview: undefined,
				previewMode: undefined,
				restore: undefined,
				previewLoading: false,
				error: undefined,
			};
			if (!changesPanel.view && !changesPanel.loading) void loadChanges();
			break;
		default:
			return;
	}
	render();
	const opener = panelDetailOpener ? document.getElementById(panelDetailOpener) : undefined;
	(opener ?? document.getElementById("panel-title"))?.focus({ preventScroll: true });
	panelDetailOpener = undefined;
}

function panelButton(id: string, label: string, disabled = false): string {
	return `<button type="button" id="${id}" ${disabled ? "disabled" : ""}>${esc(label)}</button>`;
}

function panelHeading(panel: PanelId): WorkbenchPanelHeader {
	const back = showsPanelDetail(panel) ? { id: "panel-back", label: "返回列表" } : undefined;
	switch (panel) {
		case "project":
			return renderTaskPanelHeading(taskViewInput());
		case "memory":
			return memoryView === "personal"
				? { title: "记忆" }
				: {
						title: "记忆",
						primary: `<button type="button" class="primary" id="add-project-memory" ${!memory || !canSend() || memoryPending ? "disabled" : ""}>＋ 添加</button>`,
						more:
							panelButton("reload-memory", "重新读取", !canRead() || memoryPending) +
							(memory?.entries.length
								? panelButton("export-project-memory", "下载 MEMORY.md", !canRead() || memoryPending)
								: ""),
					};
		case "files":
			return {
				title: fileReferenceMode ? "插入文件" : "文件",
				back,
				more: panelButton("files-refresh", "刷新文件", !!filesView.loading || !canRead()),
			};
		case "changes":
			return {
				title: showGitDiff ? "Git 工作区差异" : "变更",
				back: back && { ...back, disabled: changesPanel.restorePending },
				more: showGitDiff
					? undefined
					: panelButton(
							"changes-refresh",
							"刷新列表",
							!!(changesPanel.loading || changesPanel.previewLoading || changesPanel.restorePending),
						),
			};
		case "sources":
			return {
				title: "研究来源",
				back,
				more: panelButton("reload-research", "重新读取", !canRead() || researchLoading),
			};
		case "trace":
			return {
				title: "轨迹",
				back,
				more: panelButton("load-traces", traceListLoading ? "刷新中…" : "刷新列表", !canSend() || traceListLoading),
			};
		case "jobs":
			return {
				title: "终端与命令日志",
				back: jobLog ? { id: "back-to-job-logs", label: "返回命令列表" } : undefined,
			};
		case "workspaces":
			return { title: "切换工作区" };
		case "sidechat":
			return { title: "聊天窗" };
		case "runtime":
			return { title: "设置" };
	}
}

function renderPanel(interactions: string): string {
	if (!activePanel) return "";
	const taskView = activePanel === "project";
	const title = state.sessions.find(item => sameSession(item.key, state.session))?.title ?? "当前会话";
	const taskRuntime = taskView && (isRunning(state) || interactions)
		? `<div class="task-runtime">
			<span>${esc(title)} · ${interactions ? "等待处理" : "运行中"}</span>
			${isRunning(state) && canSend() ? '<button type="button" id="stop">停止</button>' : ""}
			${interactions ? `<section class="interactions" id="interactions" tabindex="-1">${interactions}</section>` : ""}
		</div>` : "";
	return renderPanelShell({
		panel: activePanel,
		mainView: activePanel === "project" ? "tasks" : "conversation",
		taskPage: activePanel === "project" ? currentTaskPage() : undefined,
		projectId: state.projectId,
		taskId: activePanel === "project" ? selectedTask : undefined,
		taskFilter: activePanel === "project" ? taskFilter : undefined,
		detail: showsPanelDetail(activePanel),
		triggerId: activePanel === "project" ? taskDetailTrigger : panelDetailOpener,
		header: panelHeading(activePanel),
		content: taskRuntime + panelContent(activePanel),
	});
}

function panelSection(
	id: string,
	title: string,
	content: string,
	options: { defaultOpen?: boolean; forceOpen?: boolean; status?: string } = {},
): string {
	return renderPanelDisclosure(
		id,
		title,
		content,
		options.forceOpen || (panelDisclosures.get(id) ?? options.defaultOpen),
		options.status,
	);
}

function panelContent(panel: PanelId): string {
	switch (panel) {
		case "memory":
			return renderMemoryPanel();
		case "jobs":
			return jobLog ? renderJobLog() : renderJobs();
		case "sidechat":
			return renderSideChatPanel();
		case "runtime":
			return renderRuntimePanel();
		case "workspaces":
			return renderWorkspaceSwitcher(
				workspacePathInput,
				workspaceDirectoryView,
				workspaceDirectoryView?.recent ?? state.recentWorkspaces,
				!canSend(),
				workspaceLoading || switchingSession,
				workspaceFeedback,
				panelDisclosures.get("workspace-path-section"),
			);
		case "files": {
			const editable = mainDraftEdit().allowed;
			const supportsImages = currentModelSupportsImages();
			const attachments = fileReferenceMode
				? `<div class="files-actions">
					<input id="image-attach" type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden>
					<button type="button" id="add-image" ${editable && supportsImages ? "" : "disabled"}>${supportsImages ? "从本机添加图片" : "添加图片（当前模型不支持）"}</button>
				</div>`
				: "";
			return (
				attachments +
				renderWorkspaceFiles(filesView, {
					openDisabled: !canSend(),
					referenceMode: fileReferenceMode,
					referenceDisabled: !editable,
					jumpOpen: panelDisclosures.get("file-jump-section"),
				})
			);
		}
		case "changes":
			if (showGitDiff)
				return renderGitInspection(
					gitInspection,
					state.runtime?.model?.id ?? "当前模型",
					canSend() && !state.runtime?.reviewRunning && !isRunning(state) && !switchingSession,
					canSend(),
				);
			return (
				(changesPanel.preview || changesPanel.restore || changesPanel.previewLoading
					? ""
					: `<div class="task-actions"><strong>本会话</strong><button type="button" id="open-git-diff" ${canSend() ? "" : 'disabled title="接管后可查看"'}>${gitInspection.pending === "review" ? "查看正在进行的审查" : "查看 Git 工作区差异"}</button>
						<button type="button" id="review-history" ${canSend() && !gitInspection.pending ? "" : "disabled"}>审查历史</button></div>`) +
				renderChangesPanel(changesPanel, {
					readOnly: !canSend(),
					boundaryOpen: panelDisclosures.get("changes-scope"),
				})
			);
		case "sources":
			return renderResearchPanel();
		case "trace":
			return renderTracePanel();
		case "project":
			return renderTaskPanel(taskViewInput());
	}
}

const memoryModes: Record<ProjectMemoryMode, [label: string, description: string]> = {
	manual: ["仅手动", "只有你手动保存的内容才会进入项目记忆。"],
	review: ["先审后存", "Agent 的建议进入待审列表，由你决定是否保存。"],
	auto: ["自动保存", "Agent 的新建议直接保存，你可以查看、修改或移除。"],
};

function renderMemoryEntries(entries: ProjectMemoryEntry[], pending: boolean, disabled: string): string {
	if (!entries.length) return `<p class="empty">${pending ? "没有待审的建议。" : "还没有已保存的项目记忆。"}</p>`;
	return `<ul class="project-tasks">${entries
		.map(entry => {
			const id = esc(entry.id);
			const actions = pending
				? `<button data-memory-action="approve" data-memory-id="${id}" ${disabled}>保存建议</button>
				<button data-memory-action="reject" data-memory-id="${id}" ${disabled}>忽略建议</button>`
				: `<button data-memory-action="edit" data-memory-id="${id}" ${disabled}>编辑</button>
				<button data-memory-action="forget" data-memory-id="${id}" ${disabled}>移除</button>`;
			const source = entry.source ? `Agent 建议 · 会话 ${esc(entry.source.sessionId.slice(0, 12))}` : "手动保存";
			return `<li class="project-task"><p class="task-description">${esc(entry.text)}</p><p class="task-meta">${source}</p>
				<div class="project-actions">${actions}</div></li>`;
		})
		.join("")}</ul>`;
}

function renderMemoryPanel(): string {
	const tabs = `<div class="project-actions panel-segments" aria-label="记忆范围">
		<button data-memory-view="project" aria-pressed="${memoryView === "project"}">项目记忆</button>
		<button data-memory-view="personal" aria-pressed="${memoryView === "personal"}" ${canSend() ? "" : 'disabled title="个人记忆与当前运行绑定，接管控制后可查看"'}>个人与人设</button>
	</div>`;
	if (memoryView === "personal" && !canSend())
		return `${tabs}<p class="task-meta">只读窗口：个人记忆需要接管控制后才能查看或修改。</p>`;
	return tabs + (memoryView === "project" ? renderProjectMemory() : renderPersonalMemory());
}

function renderProjectMemory(): string {
	const disabled = !canSend() || memoryPending ? "disabled" : "";
	const feedback = memoryFeedback
		? `<p role="${memoryFeedback.error ? "alert" : "status"}" class="task-meta">${esc(memoryFeedback.text)}</p>`
		: "";
	const status = `${memoryPending ? '<p role="status" class="task-meta">正在读取或保存…</p>' : ""}${feedback}`;
	if (!memory)
		return `${status}${!canSend() ? '<p class="task-meta">只读窗口：可查看项目记忆，修改需先接管控制。</p>' : ""}`;
	const options = PROJECT_MEMORY_MODES.map(
		mode => `<option value="${mode}" ${memory?.mode === mode ? "selected" : ""}>${memoryModes[mode][0]}</option>`,
	).join("");
	const rules = `<label for="memory-mode">写入模式</label><select id="memory-mode" ${disabled}>${options}</select>
		<p class="task-meta">${memoryModes[memory.mode][1]} 项目记忆保存在本机。</p>`;
	const editor =
		memoryEditorOpen || memoryEditingId
			? `<form id="memory-form" class="task-form">
			<fieldset ${disabled}>
				<label for="memory-draft">${memoryEditingId ? "编辑记忆" : "手动添加记忆"}</label>
				<textarea id="memory-draft" rows="3" maxlength="${MAX_PROJECT_MEMORY_CHARS}" required>${esc(memoryDraft)}</textarea>
			</fieldset>
			<div class="project-actions"><button type="submit" ${disabled}>保存记忆</button>
				<button type="button" id="cancel-memory-edit" ${disabled}>取消</button></div>
		</form>`
			: "";
	return `${status}${editor}
		${memory.pending.length ? `<h3>待审建议 · ${memory.pending.length}</h3>${renderMemoryEntries(memory.pending, true, disabled)}` : ""}
		${memory.entries.length ? "<h3>已保存</h3>" : ""}${renderMemoryEntries(memory.entries, false, disabled)}
		${panelSection("memory-rules", "写入规则", rules)}`;
}

function renderPersonalMemory(): string {
	const disabled = !canSend() || personalRequestId ? "disabled" : "";
	const feedback = personalFeedback
		? `<p role="${personalFeedback.error ? "alert" : "status"}" class="task-meta">${esc(personalFeedback.text)}</p>`
		: "";
	const controls = `<div class="project-actions"><button id="reload-personal" ${disabled}>重新读取</button></div>${feedback}`;
	if (!personalMemory) return controls;
	const destination = personalMemory.destination;
	const access = destination
		? `<p class="task-meta">当前模型服务 · ${esc(destination.label)} · ${esc(destination.modelId)} · ${esc(destination.endpoint)}</p>
			${
				personalConsentId === destination.id
					? `<p>允许向这个模型服务发送 USER.md 和当前预设的 SOUL.md，用于接下来的聊天？这会替换之前对其他服务的授权。</p>
					<div class="project-actions"><button id="personal-enable" ${disabled}>确认允许</button><button id="personal-cancel">取消</button></div>`
					: `<div class="project-actions">${
							destination.allowed
								? `<button id="personal-revoke" ${disabled}>撤回当前模型授权</button>`
								: `<button id="personal-confirm" ${disabled}>允许当前模型使用</button>`
						}</div>`
			}`
		: '<p class="task-meta">这个模型连接暂不支持个人记忆授权。</p>';
	return `${controls}<p class="task-meta">文件保存在本机。你确认模型服务后，聊天窗才会发送这两份设置。</p>
		${access}
		${PERSONAL_MEMORY_KINDS.map(kind => {
			const label = kind === "user" ? "USER.md · 跨项目的用户偏好" : "SOUL.md · 当前预设的人设";
			const value = personalDrafts[kind]?.text ?? personalMemory?.[kind].text ?? "";
			const form = `<form class="task-form" data-personal-form="${kind}">
				<fieldset ${disabled}><label for="personal-${kind}">${kind === "user" ? "用户偏好" : "人设"}</label>
				<textarea id="personal-${kind}" data-personal-draft="${kind}" rows="4" maxlength="${MAX_PERSONAL_MEMORY_CHARS}">${esc(value)}</textarea></fieldset>
				<div class="project-actions"><button type="submit" ${disabled}>保存 ${kind === "user" ? "用户偏好" : "人设"}</button>
					${personalDrafts[kind] ? `<button type="button" data-personal-reset="${kind}" ${disabled}>放弃草稿</button>` : ""}</div>
			</form>`;
			return panelSection(`personal-section-${kind}`, label, form);
		}).join("")}`;
}

function projectWriteDisabled(): string {
	return canSend() && state.project && !projectSaving && !projectReader && !state.projectError ? "" : "disabled";
}

const sideWorkLabels: Record<SideChatWorkWire["status"], string> = {
	queued: "排队中",
	running: "进行中",
	completed: "已返回",
	failed: "失败",
	interrupted: "已中断",
};

const sideSoulLabels: Record<ChatSoul, string> = {
	default: "默认",
	radio: "电台口语",
	"dry-humor": "冷面幽默",
	direct: "短句直说",
	"light-metaphor": "轻比喻",
};

function renderSideChatItem(item: SideChatItem): string {
	if (item.role !== "work")
		return `<div class="side-msg side-${item.role}${item.historyOnly ? " side-history-only" : ""}">${esc(item.text)}</div>`;
	const { status, replyText } = item.work;
	// Match the transcript label so a chat record and its main-session work card
	// can be correlated; the title keeps the full id available.
	const short = item.work.id.replaceAll("-", "").slice(-8);
	return `<div class="side-msg side-work"><strong>工作区 · ${sideWorkLabels[status]}</strong>
		<span class="side-work-id" title="派单 ${esc(item.work.id)}">派单 #${esc(short)}</span>${
			replyText ? `<div>${esc(replyText)}</div>` : ""
		}</div>`;
}

function renderSideChatPanel(): string {
	const view = sideChatView();
	const current = state.sessions.find(item => sameSession(item.key, state.session));
	const pending = runtimePending(state);
	const chatApprovals = pending.filter(item => item.sideChannelId === sideChannelId);
	const workApprovals = pending.length - chatApprovals.length;
	const messages = view?.items.map(renderSideChatItem).join("") || '<p class="empty">发送一条消息开始聊天。</p>';
	const busy = sideRequest?.view === view && !!sideRequest;
	const hasReply = view?.items.some(item => item.role === "assistant");
	const soulOptions = CHAT_SOULS.map(
		soul =>
			`<option value="${soul}" ${soul === (view?.soul ?? "default") ? "selected" : ""}>${sideSoulLabels[soul]}</option>`,
	).join("");
	const soulDisabled = !view?.soul || view.soulWrite?.pending || !canSend() || !!sideRequest || switchingSession;
	const historyRecords = view?.records?.length ?? 0;
	const excludedRecords = Math.min(view?.excludedRecords ?? 0, historyRecords);
	const contextRecords = historyRecords - excludedRecords;
	const contextDisabled =
		!canSend() ||
		!!sideRequest ||
		switchingSession ||
		!view ||
		view.contextPending === true ||
		view.historyState === "loading";
	const contextNote =
		view?.historyState === "loading"
			? '<p class="side-context" role="status">正在读取本组本地历史…</p>'
			: historyRecords
				? excludedRecords > 0
					? `<p class="side-context side-context-reset" role="note">重置前的 ${excludedRecords} 条仅作本机历史；之后 ${contextRecords} 条会带入下一次提问。</p>`
					: `<p class="side-context" role="note">本组 ${historyRecords} 条历史会带入下一次提问。</p>`
				: '<p class="side-context" role="note">新分组：下一次提问不会带入旧上下文。</p>';
	const groupOptions = sideGroupList()
		.map(
			group =>
				`<option value="${esc(group.channelId)}" ${group.channelId === sideChannelId ? "selected" : ""}>${esc(group.channelId)}${group.records ? ` · ${group.records} 条` : ""}</option>`,
		)
		.join("");
	const contextStatus = view?.historyState === "loading" || excludedRecords > 0;
	const preferences = `<p class="project-summary">来源会话 · ${state.session ? esc(current?.title ?? state.session.sessionId) : "无活动会话"}</p>
		${sideChatExplanation()}
		<label class="runtime-row">说话风格 <select id="side-soul" ${soulDisabled ? "disabled" : ""}>${soulOptions}</select></label>
		${contextStatus ? "" : contextNote}
		<div class="side-context-actions">
			<button type="button" id="side-context-include" ${contextDisabled || excludedRecords === 0}>带入历史</button>
			<button type="button" id="side-context-reset" ${contextDisabled || historyRecords === 0 || excludedRecords === historyRecords}>从新上下文开始</button>
		</div>`;
	return `<div class="side-chat-settings">
			<label class="runtime-row">聊天分组 <select id="side-channel" ${sideRequest ? "disabled" : ""}>${groupOptions}</select></label>
			<button type="button" id="side-new-group" ${sideRequest ? "disabled" : ""} aria-expanded="${sideNewChannelOpen}">＋ 新分组</button>
		</div>
		${
			sideNewChannelOpen
				? `<form id="side-new-group-form" class="side-new-group" aria-label="新建聊天分组">
					<input id="side-new-channel" aria-label="新分组名称" maxlength="80" value="${esc(sideNewChannelDraft)}" placeholder="例如：方案讨论" />
					<button type="submit" ${sideRequest ? "disabled" : ""}>创建</button>
					<button type="button" id="side-new-channel-cancel" ${sideRequest ? "disabled" : ""}>取消</button>
				</form>`
				: ""
		}
		${panelSection("side-group-settings", "分组设置", preferences, { forceOpen: !!view?.soulError })}
		${contextStatus ? contextNote : ""}
		${
			view?.historyState === "failed"
				? `<p role="alert">${esc(view.historyError ?? "聊天历史未确认")}<button type="button" id="side-history-retry" ${contextDisabled ? "disabled" : ""}>重新读取</button></p>`
				: view?.historyState === "ready" && view.historyError
					? `<p class="hint" role="alert">${esc(view.historyError)}</p>`
					: ""
		}
		${view?.soulError ? `<p role="alert">${esc(view.soulError)}</p>` : ""}
		${workApprovals ? `<button type="button" id="side-check-interactions">工作区有 ${workApprovals} 项待处理 · 前往查看</button>` : ""}
		${chatApprovals.map(renderInteraction).join("")}
		<div class="side-messages" data-scope="${esc(sideChatKey() ?? "")}" role="region" aria-label="聊天窗消息">${messages}</div>
		${view?.error ? `<p role="alert">${esc(view.error)}</p>` : ""}
		<form class="side-form" id="side-form">
			<label class="toggle"><input type="checkbox" id="side-discussion" ${view?.allowDispatch ? "" : "checked"} ${!view || !canSend() || busy ? "disabled" : ""}>仅讨论</label>
			<span class="task-meta">${view?.allowDispatch ? "本条可申请派单，核对并确认后才会交给工作区。停止回复不会停止已派出的任务。" : "不会派单。取消勾选可为下一条消息申请工作区执行。"}</span>
			${state.runtime?.chatWorkRunning ? '<button type="button" id="side-view-work">查看或停止工作区派单</button>' : ""}
			<textarea id="side-input" rows="2" aria-label="聊天消息" placeholder="输入聊天消息"></textarea>
			<div class="task-actions">
				<button type="submit" class="primary" ${view && canSend() && !sideRequest && !switchingSession && !view.soulWrite?.pending && view.historyState !== "loading" ? "" : "disabled"}>${busy ? "等回复…" : view?.historyState === "loading" ? "读取历史…" : "发送"}</button>
				<button type="button" id="side-stop" ${busy && !sideRequest?.stopping && canSend() ? "" : "disabled"}>停止回复</button>
				<button type="button" id="side-insert" ${hasReply && mainDraftEdit().allowed ? "" : "disabled"}>插入工作区草稿</button>
			</div>
		</form>`;
}

const jobStatusLabels: Record<JobSummary["status"], string> = {
	running: "运行中",
	succeeded: "已完成",
	failed: "失败",
	cancelled: "已停止",
	timed_out: "超时",
	interrupted: "已中断",
};

function renderJob(job: JobSummary): string {
	return `<div class="job job-${job.status}">
		<span class="job-command" title="${esc(job.command)}">${job.interactive ? "本人 · " : ""}${esc(job.command)}</span>
		<span>${stoppingJobs.has(job.id) ? "停止中…" : jobStatusLabels[job.status]}</span>
		<div class="task-actions">
			<button id="job-log-${esc(job.id)}" data-job-output="${esc(job.id)}" ${canSend() ? "" : "disabled"}>查看日志</button>
			${renderStopJob(job)}
		</div>
	</div>`;
}

function renderStopJob(job: JobSummary): string {
	return job.status === "running"
		? `<button data-job-stop="${esc(job.id)}" ${canSend() && !stoppingJobs.has(job.id) ? "" : "disabled"}>停止任务</button>`
		: "";
}

function terminalStartBlocked(): boolean {
	const runtime = state.runtime;
	return (
		!state.cwd ||
		runtime?.terminalRevision === undefined ||
		runtime.plan ||
		!!runtime.reviewRunning ||
		switchingSession ||
		isRunning(state)
	);
}

function matchesTerminalReview(review: TerminalReview, current: WorkbenchState): boolean {
	const runtime = current.runtime;
	const target = runtime?.scope;
	return (
		!!runtime &&
		!!target &&
		!runtime.plan &&
		review.terminalRevision === runtime.terminalRevision &&
		review.permissions === runtime.permissions &&
		review.cwd === current.cwd &&
		review.target.projectId === target.projectId &&
		review.target.generation === target.generation &&
		sameSession(review.target, target)
	);
}

function terminalControls(job?: JobSummary): string {
	if (!canSend() || !state.runtime) return "";
	return renderTerminal(terminalView, state.cwd ?? "", terminalStartBlocked(), state.runtime, job, jobLog?.text);
}

function renderJobs(): string {
	const jobs = state.runtime?.jobs ?? [];
	return `${!canSend() ? '<p class="task-meta">只读窗口：日志读取和停止任务需要先接管控制。</p>' : ""}
		${terminalControls()}
		${jobs.length ? `<div class="jobs">${jobs.toReversed().map(renderJob).join("")}</div>` : '<p class="empty">暂无命令记录。</p>'}`;
}

function renderJobLog(): string {
	const job = state.runtime?.jobs.find(item => item.id === jobLog?.id);
	if (!jobLog || !job) return renderJobs();
	return `<p class="job-log-command">${esc(job.command)} · ${jobStatusLabels[job.status]}${job.exitCode === undefined ? "" : ` · 退出码 ${job.exitCode}`}</p>
		<div class="task-actions">
			<button type="button" id="refresh-job-log" ${jobLog.loading || !canSend() ? "disabled" : ""}>刷新日志</button>
			${renderStopJob(job)}
		</div>
		${jobLog.loading ? '<p role="status">正在读取…</p>' : ""}
		${jobLog.error ? `<p role="alert">${esc(jobLog.error)}</p>` : ""}
		${jobLog.truncated ? '<p class="hint">较早的日志已截断。</p>' : ""}
		<pre class="job-log" id="terminal-output">${esc(jobLog.text || "暂无输出")}</pre>
		${terminalControls(job)}`;
}

function canChangeModel(): boolean {
	return Boolean(state.runtime) && canSend() && !switchingSession && !presetSwitchBlocked();
}

function openModelPicker(opener: string): void {
	if (accountConfirm) {
		pushNotice("warning", "先取消退出供应商的确认，再切换模型。");
		return;
	}
	if (canChangeModel()) modelPicker.show(state.models, modelSelectionKey(state.runtime?.model), opener);
}

async function applyModelSelection(model: ModelSelection, focusId: string): Promise<void> {
	if (!canChangeModel()) return;
	const command = selectModelCommand(state, model, context());
	if (!command) return;
	modelChangePending = true;
	render();
	try {
		if (!(await awaitCommand(command))) pushNotice("warning", "设置结果未确认，请检查输入框旁显示的模型和思考强度。");
	} finally {
		modelChangePending = false;
		render();
		if (document.activeElement === document.body) document.getElementById(focusId)?.focus({ preventScroll: true });
	}
}

async function chooseModel(model: ModelSummaryWire): Promise<void> {
	const { provider, id, key } = model;
	if (key !== modelSelectionKey(state.runtime?.model))
		await applyModelSelection({ provider, id, key }, "choose-model");
}

async function chooseEffort(level: string): Promise<void> {
	const model = state.runtime?.model;
	if (model && level !== model.thinkingLevel && state.runtime?.thinkingLevels?.includes(level))
		await applyModelSelection({ ...model, thinkingLevel: level }, "thinking-level");
}

function renderModelControls(): string {
	const runtime = state.runtime;
	const modelKey = modelSelectionKey(runtime?.model);
	const catalog = state.models.find(model => model.key === modelKey);
	const title = catalog ? shortModelName(catalog) : (runtime?.model?.id ?? "选择模型");
	const levels = runtime?.thinkingLevels ?? [];
	const currentLevel = runtime?.model?.thinkingLevel;
	const index = currentLevel ? levels.indexOf(currentLevel) : -1;
	const levelLabel = currentLevel ? thinkingLabel(currentLevel) : levels.length ? "默认" : "不可调";
	const editable = canChangeModel();
	return `<div class="composer-model-controls" aria-label="模型设置">
		<button type="button" id="choose-model" aria-haspopup="dialog" aria-controls="model-picker" aria-label="切换模型，当前 ${esc(title)}" title="${esc(catalog?.label ?? modelKey ?? title)}" ${editable ? "" : "disabled"}>${esc(title)} <span aria-hidden="true">▾</span></button>
		<div class="composer-effort">
			<span id="thinking-label">思考强度</span>
			${levels.length > 1 ? `<input id="thinking-level" type="range" min="0" max="${levels.length - 1}" step="1" value="${Math.max(index, 0)}" aria-labelledby="thinking-label" aria-valuetext="${esc(levelLabel)}" style="--effort-fill: ${(Math.max(index, 0) / (levels.length - 1)) * 100}%" ${editable ? "" : "disabled"}>` : ""}
			<output id="thinking-value" for="thinking-level" aria-live="off">${esc(levelLabel)}</output>
		</div>
		${modelChangePending ? '<span role="status" class="model-setting-status">正在更新…</span>' : ""}
	</div>`;
}

function renderPermissionControl(): string {
	const runtime = state.runtime;
	const disabled =
		!runtime || !canSend() || isRunning(state) || switchingSession || permissionChangePending || !!permissionConfirm;
	const title = isRunning(state)
		? "回答仍在运行，停止或等待完成后可切换"
		: !canSend()
			? "接管控制后可切换授权方式"
			: "切换本会话的授权方式";
	return `<div class="composer-permissions">
		<select id="permissions" aria-label="授权方式" title="${esc(title)}" ${disabled ? "disabled" : ""}>
			${(["manual", "auto", "full"] as const).map(mode => `<option value="${mode}" ${runtime?.permissions === mode ? "selected" : ""}>${esc(approvalModeLabel(mode))}</option>`).join("")}
		</select>
		${
			runtime?.jobs.some(
				job => job.inputState === "ready" || job.inputState === "paused" || job.inputState === "confirm",
			)
				? '<span class="model-setting-status" id="terminal-permission-warning">切换授权会永久停止向旧进程输入，仍可查看日志或停止进程。</span>'
				: ""
		}
		${permissionChangePending ? '<span class="model-setting-status" role="status">正在切换授权…</span>' : ""}
	</div>`;
}

function resourceKindLabel(kind: ResourceSummary["kind"]): string {
	return kind === "tool" ? "工具" : kind === "skill" ? "技能" : "MCP";
}

function renderResourceSummary(resource: ResourceSummary): string {
	const scope =
		resource.kind === "mcp" ? ` · ${resource.scope === "connection" ? "后台连接" : "单工具授权"}` : "";
	const rawDetail = resource.stateReason ?? resource.description;
	const detail = rawDetail ? (rawDetail.length > 400 ? `${rawDetail.slice(0, 400)}…` : rawDetail) : undefined;
	const revoke = resource.temporary
		? ` <button data-revoke-kind="${resource.kind}" data-revoke-key="${esc(resource.key)}" title="${canSend() ? `撤销此临时授权${resource.expires ? `；${esc(resource.expires)}` : ""}` : "撤销临时授权需要先接管控制"}" ${canSend() ? "" : "disabled"}>撤销</button>`
		: "";
	return `<li class="resource-state-${esc(resource.state ?? "unknown")}">${esc(resource.label)} <span class="badge">${resourceKindLabel(resource.kind)} · ${esc(resourceStateLabel(resource.state))}${scope}${resource.temporary ? " · 临时" : ""}</span>${revoke}${detail ? `<small>${esc(detail)}</small>` : ""}</li>`;
}

/** Shared pre-switch risks for both the capability preview and the review panel. */
function presetSwitchRisks(presetId: string): string[] {
	const preset = state.presets.find(item => item.id === presetId);
	const risks: string[] = [];
	if (draftDirty && draft.trim()) risks.push("有未发送草稿：切换前会保存，切换后按原会话恢复。");
	if (state.runtime && state.runtime.permissions !== "manual")
		risks.push(
			`当前授权为「${approvalModeLabel(state.runtime.permissions)}」，切换后由新预设的配置重新开始，不会继承本次授权。`,
		);
	if (preset?.light) risks.push("目标预设为轻量模式：可能不载入工具与资源。");
	if (!preset) risks.push("页面没有目标预设的说明，只能按 ID 切换；切换后请核对实际资源。");
	return risks;
}

function renderPresetPreview(): string {
	if (!presetPreview) return "";
	const preset = state.presets.find(item => item.id === presetPreview);
	const label = preset?.label || presetPreview;
	const capabilities = preset?.capabilities
		? `<p class="hint">${esc(formatPresetCapabilities(preset.capabilities))}</p>`
		: `<p class="hint">未提供能力摘要；请以切换后的实际工具清单为准。</p>`;
	const risks = presetSwitchRisks(presetPreview);
	const riskList = risks.length
		? `<ul class="preset-switch-risks">${risks.map(risk => `<li>${esc(risk)}</li>`).join("")}</ul>`
		: "";
	return `<section class="preset-preview" aria-label="切换预设前的能力预览">
		<h4>切换到 ${esc(label)} 前请确认</h4>
		${preset?.description ? `<p>${esc(preset.description)}</p>` : ""}
		${capabilities}
		${riskList}
		<p class="hint">${esc(PRESET_SWITCH_LIFETIME)}</p>
		<div class="task-actions">
			<button type="button" class="primary" id="preset-preview-confirm" ${canSend() && !switchingSession && !presetSwitchBlocked() ? "" : "disabled"}>确认切换</button>
			<button type="button" id="preset-preview-cancel">取消</button>
		</div>
	</section>`;
}

function renderProjectRulesSection(): string {
	const rules = state.projectRules;
	if (!rules)
		return `<section class="settings-section" aria-label="项目规则"><h3>项目规则</h3><p class="hint">尚未收到工作进程的项目规则来源；连接恢复后刷新。</p></section>`;
	return `<section class="settings-section" aria-label="项目规则">
		<h3>项目规则</h3>
		<pre class="hint project-rules-view">${esc(formatProjectRules(rules))}</pre>
	</section>`;
}

function renderAuthorizationSection(): string {
	const authorization = state.runtime?.authorization;
	return `<section class="settings-section" aria-label="授权分层">
		<h3>授权分层</h3>
		${
			authorization
				? `<pre class="hint authorization-layers">${esc(formatAuthorizationLayers(authorization))}</pre>`
				: `<p class="hint">工作进程尚未返回授权分层；请刷新后核对工具、临时授权和操作许可。</p>`
		}
	</section>`;
}

function currentModelSummary(): ModelSummaryWire | undefined {
	const runtime = state.runtime;
	if (!runtime) return undefined;
	const key = modelSelectionKey(runtime.model);
	return state.models.find(model => model.key === key);
}

function currentModelSupportsImages(): boolean {
	return supportsImageInput(currentModelSummary());
}

function renderComposerImages(): string {
	if (!composerAttachments.length) return "";
	const ready = composerAttachments.filter(attachment => attachment.image).length;
	const pending = composerAttachments.length - ready;
	const bytes = composerAttachments.reduce((sum, attachment) => sum + attachment.bytes, 0);
	return `<div class="composer-attachments" role="group" aria-label="图片附件">
		<p class="files-note">${esc(composerAttachmentsSummary({ ready, pending, bytes }))}</p>
		<p class="files-note composer-draft-note">${esc(COMPOSER_DRAFT_LIMIT_NOTE)}</p>
		<ul class="composer-image-list">${composerAttachments
			.map(attachment =>
				attachment.image
					? `<li class="composer-image"><img src="${esc(attachment.image.previewUrl)}" alt="${esc(attachment.name)}" />
					<div><span dir="auto">${esc(attachment.name)}</span><span class="task-meta"> · ${esc(formatAttachmentBytes(attachment.image.bytes))}</span></div>
					<button type="button" data-remove-image="${esc(attachment.id)}" aria-label="移除图片 ${esc(attachment.name)}" ${mainDraftEdit().allowed && !submitPending ? "" : "disabled"}>移除</button></li>`
					: `<li class="composer-image is-loading"><span class="composer-image-placeholder" aria-hidden="true">读取中…</span>
					<div><span dir="auto">${esc(attachment.name)}</span><span class="task-meta"> · 读取中</span></div>
					<button type="button" data-remove-image="${esc(attachment.id)}" aria-label="取消读取图片 ${esc(attachment.name)}" ${mainDraftEdit().allowed && !submitPending ? "" : "disabled"}>移除</button></li>`,
			)
			.join("")}</ul>
	</div>`;
}

function accountTerminalHint(access: ModelAccessWire | undefined): string {
	if (!access || access.canSignOut) return "";
	if (access.mode === "demo")
		return '<p class="hint">离线演示使用模拟模型，不读取供应商账号。退出演示（在终端不带 <code>--demo</code> 重启工作台）后，再打开「设置 → 模型/账号」新增供应商；返回后核对「连接/认证」和模型列表。</p>';
	if (access.mode === "connections")
		return '<p class="hint">当前是 <code>config.json</code> 的显式模型连接。请编辑 <code>config.json</code> 的 <code>model</code>/<code>apiKeyEnv</code>；如要改用供应商登录，在终端运行 <code>z9t login</code> 后去掉显式连接重启。回到工作台点「重新读取账号」，核对「连接/认证」和模型列表。</p>';
	if (access.authSource === "env")
		return `<p class="hint">当前凭据来自环境变量 <code>${esc(access.envVar ?? "变量名")}</code>。请在终端取消该变量（或修改启动脚本）后重启；本机保存的登录可用「退出当前供应商账号」移除。回到工作台点「重新读取账号」，核对「连接/认证」。</p>`;
	if (access.authSource === "config" || access.authSource === "runtime")
		return '<p class="hint">当前凭据来自配置文件或本次启动参数，不能在工作台删除。请修改 <code>models.yml</code>/启动参数后重启；回到工作台点「重新读取账号」，核对「连接/认证」和模型列表。</p>';
	return `<p class="hint">${esc(access.signOutReason ?? "当前模型没有保存的登录凭据。")} 运行 <code>z9t login</code> 新增账号，或在终端会话输入 <code>/logout</code> 清理旧凭据；回到工作台点「重新读取账号」，核对「连接/认证」和模型列表。</p>`;
}

function renderModelAccountSection(): string {
	const access = state.modelAccess;
	const currentKey = access?.key ?? modelSelectionKey(state.runtime?.model);
	const catalog = state.models.find(model => model.key === currentKey);
	const title = catalog ? shortModelName(catalog) : (state.runtime?.model?.id ?? "未选择模型");
	const alternatives = configuredAlternatives(access);
	const confirm = accountConfirm;
	const confirmSurvivors = confirm
		? modelsSurvivingProviderLogout(state.models, { key: confirm.modelKey, provider: confirm.provider })
		: [];
	const accountsText = confirm ? accountScopeText(confirm.credentialCount, confirm.accounts) : "当前账号";
	const survivingAuthNotice =
		confirm &&
		access &&
		confirm.provider === access.provider &&
		access.canSignOut &&
		access.authSource !== "oauth" &&
		access.authSource !== "api_key"
			? `<p class="hint">删除本机保存的凭据后，${esc(access.authLabel)}仍可能继续为同一供应商提供模型；退出不一定能让这些模型立即不可用。</p>`
			: "";
	const currentWarning =
		access && !access.currentAvailable
			? '<p class="task-meta">当前模型没有可用凭据；下一次请求会失败。请登录供应商或切换到其他已配置模型。</p>'
			: "";
	const signOutDisabled = !access?.canSignOut || !!confirm || !canSend() || refreshPending;
	const signOutLabel =
		access && access.credentialCount > 1 ? `退出该供应商的全部 ${access.credentialCount} 个凭据…` : "退出当前供应商账号…";
	const canAddProvider =
		canSend() &&
		!!sessionToken &&
		!!controlToken &&
		!confirm &&
		!refreshPending &&
		(!access || access.mode === "native");
	const canRefreshAccounts =
		canSend() && !!controlToken && !confirm && !refreshPending && (!access || access.mode === "native");
	const reason = access?.signOutReason ? `<p class="hint">${esc(access.signOutReason)}</p>` : "";
	const management = `<div class="model-account-current">
		<p><strong>连接标识</strong>：${esc(currentKey ?? "未知")}</p>
		<p><strong>供应商</strong>：${esc(access?.provider ?? "未知")}</p>
		${access?.envVar ? `<p><strong>环境变量</strong>：<code>${esc(access.envVar)}</code></p>` : ""}
		${reason}
	</div>
	<div class="task-actions">
		<button type="button" id="settings-refresh-accounts" ${canRefreshAccounts ? "" : "disabled"}>${refreshPending ? "正在重新读取…" : "重新读取账号"}</button>
		<button type="button" id="settings-logout-provider" ${signOutDisabled ? "disabled" : ""}>${esc(signOutLabel)}</button>
	</div>
	${!access || access.mode === "native" ? '<p class="hint">在终端运行 <code>z9t login</code> 或 <code>/logout</code> 后，可以在这里重新读取账号和模型。</p>' : ""}
	<div class="model-account-alternatives">
		<strong>其他已配置模型</strong>
		${
			alternatives.length
				? `<ul class="resource-list">${alternatives
						.map(
							model =>
								`<li><span>${esc(shortModelName(model))}</span> <small>${esc(model.key)}</small> <button type="button" data-account-model="${esc(model.key)}" ${canChangeModel() && !confirm ? "" : "disabled"}>切换</button></li>`,
						)
						.join("")}</ul>`
				: '<p class="hint">没有其他已配置模型。</p>'
		}
	</div>${accountTerminalHint(access)}`;
	return `<div class="model-account-current">
		<p><strong>当前模型</strong>：${esc(title)}</p>
		<p class="task-meta">${esc(access?.authLabel ?? "正在读取认证来源…")}${access?.account ? ` · ${esc(access.account)}` : ""}</p>
		${currentWarning}
	</div>
	<div class="task-actions">
		<button type="button" id="settings-connections" aria-haspopup="dialog" ${!canSend() || !controlToken || state.demo ? "disabled" : ""}>自定义模型服务</button>
		<button type="button" id="settings-model" aria-haspopup="dialog" ${canChangeModel() && !confirm ? "" : "disabled"}>切换模型</button>
		<button type="button" id="settings-add-provider" ${canAddProvider ? "" : "disabled"}>新增供应商/登录</button>
	</div>
	${panelSection("runtime-account-details", "连接详情和账号管理", management)}
	${
		confirm
			? `<section class="trace-consent" role="alertdialog" aria-label="确认退出供应商账号">
				<strong>退出 ${esc(confirm.provider)} 的${confirm.credentialCount > 1 ? `${confirm.credentialCount} 个凭据` : "账号"}？</strong>
				<p>会删除本机保存的供应商凭据：${accountsText}；不会删除会话、项目记录、预设或当前草稿。</p>
				${survivingAuthNotice}
				<ul>
					<li>当前模型：${esc(confirm.title)}${confirm.modelKey === access?.key && access?.currentAvailable === false ? "（已不可用）" : ""}；${confirmSurvivors.length ? `如果仍有其他可用模型，工作台会先切换到 ${esc(shortModelName(confirmSurvivors[0]!))}。` : "同一供应商的其他模型也会随本机凭据一并移除；若仍有环境变量或配置等其他来源，当前模型可能继续可用，否则会不可用，需要重新登录或切换到其他供应商。"}</li>
					<li>预设：各预设保留原来的默认模型；默认模型属于该供应商的预设，在重新登录前启动会失败。</li>
					<li>会话与草稿：会话历史保留；正在编辑的草稿会保留。其他会话仍显示原来的模型，直到你切换。</li>
				</ul>
				<div class="task-actions">
					<button type="button" id="account-logout-confirm" class="primary" ${confirm.busy || !canSend() ? "disabled" : ""}>${confirm.busy ? "正在退出…" : "确认退出"}</button>
					<button type="button" id="account-logout-cancel" ${confirm.busy ? "disabled" : ""}>取消</button>
				</div>
			</section>`
			: ""
	}
	${accountFeedback ? `<p role="${accountFeedback.error ? "alert" : "status"}">${esc(accountFeedback.text)}</p>` : ""}`;
}

function renderRuntimePanel(): string {
	const runtime = state.runtime;
	const resources =
		state.resources.map(renderResourceSummary).join("") ||
		`<li class="empty">${state.runtime && state.projectRules?.mode === "light" ? "当前预设不加载资源" : "无资源"}</li>`;
	const defaults = `${
		settingsDraft
			? `<form id="workbench-settings-form">
				<label class="runtime-row">默认审批方式 <select id="settings-approval" ${settingsBusy || !canSend() ? "disabled" : ""}><option value="manual" ${settingsDraft.approval === "manual" ? "selected" : ""}>${esc(approvalModeLabel("manual"))}</option><option value="auto" ${settingsDraft.approval === "auto" ? "selected" : ""}>${esc(approvalModeLabel("auto"))}</option></select></label>
				<label class="runtime-row">每次搜索的结果上限 <input id="settings-search-limit" type="number" min="1" max="10" required value="${settingsDraft.searchLimit || ""}" ${settingsBusy || !canSend() ? "disabled" : ""} /></label>
				<label class="runtime-row">回答展示 <select id="settings-answer-ui" ${settingsBusy || !canSend() ? "disabled" : ""}>
					<option value="plain" ${settingsDraft.answerUi === "plain" ? "selected" : ""}>${esc(answerUiModeLabel("plain"))}</option>
					<option value="auto" ${(settingsDraft.answerUi ?? "auto") === "auto" ? "selected" : ""}>${esc(answerUiModeLabel("auto"))}</option>
					<option value="rich" ${settingsDraft.answerUi === "rich" ? "selected" : ""}>${esc(answerUiModeLabel("rich"))}</option>
				</select></label>
				<p class="hint" id="settings-answer-ui-hint">当前生效：${esc(runtime?.answerUi ? answerUiModeLabel(runtime.answerUi) : "旧工作台未提供（按自动兼容）")}。新模式保存后将在下次启动工作台（或切换工作区/预设重启工作进程）时生效，运行中不会切换。</p>
				<label class="runtime-row"><input type="checkbox" id="settings-project-tasks" ${settingsDraft.projectTasks !== false ? "checked" : ""} ${settingsBusy || !canSend() ? "disabled" : ""}/> 显示项目任务</label>
				<p class="hint" id="settings-project-tasks-hint">关闭后隐藏任务入口并停止读取日常任务列表，不会删除任务、取消运行或审批；开启后重新读取。</p>
				<p class="hint">保存到共享配置，下次启动或切换工作区时应用。预设可覆盖默认值。</p>
				<button type="submit" class="primary" ${settingsBusy || !canSend() ? "disabled" : ""}>保存默认值</button>
			</form>`
					: ""
			}
			<button type="button" id="reload-settings" ${settingsBusy || !canSend() ? "disabled" : ""}>重新读取</button>
			${settingsBusy ? '<p role="status">正在处理设置…</p>' : ""}
			${settingsFeedback ? `<p role="${settingsFeedback.error ? "alert" : "status"}">${esc(settingsFeedback.text)}</p>` : ""}`;
	const current = `${
		runtime?.codeMode === undefined
			? ""
			: `<label class="runtime-row">Code Mode
			<select id="code-mode-select" title="${runtime.goal?.status === "active" || runtime.goal?.status === "budget-limited" ? "持续目标进行中：先暂停或放弃目标" : ""}" ${canSend() && !isRunning(state) && !switchingSession && runtime.goal?.status !== "active" && runtime.goal?.status !== "budget-limited" ? "" : "disabled"}>
				${Object.entries({ off: "关闭", on: "手动开启", auto: "自动使用" })
					.map(
						([mode, label]) =>
							`<option value="${mode}" ${mode === runtime.codeMode ? "selected" : ""}>${label}</option>`,
					)
					.join("")}
			</select>
		</label>`
		}
		${(() => {
			const pending = traceTogglePending;
			const checked = pending?.enabled ?? state.resourcesEnabled;
			const disabled = !runtime || !canSend() || pending !== undefined;
			const title = !runtime
				? "当前没有可切换的运行时"
				: !canSend()
					? "只读窗口：修改轨迹记录需要先接管控制"
					: pending
						? "正在等待工作进程确认…"
						: "";
			return `<label class="runtime-row"><input type="checkbox" id="traces-toggle" ${checked ? "checked" : ""} ${disabled ? `disabled title="${esc(title)}"` : ""}/> 记录请求轨迹${pending ? " · 保存中…" : state.resourcesEnabled ? ' <span class="badge trace-recording-badge">记录中</span>' : ""}</label>
			${state.resourcesEnabled && !pending ? `<div class="task-actions"><button type="button" id="traces-stop" ${canSend() ? "" : "disabled"}>停止记录轨迹</button></div>` : ""}
			${traceConsent ? renderTraceConsent() : ""}`;
		})()}
		<label class="runtime-row"><input type="checkbox" id="terminal-keys" ${terminalKeys ? "checked" : ""}> 使用终端默认快捷键（运行中 Enter 引导，Ctrl+Q 排队，仅此浏览器）</label>
		<div class="runtime-row">计划模式：${runtime?.plan ? "开" : "关"} · 权限：${runtime ? esc(approvalModeLabel(runtime.permissions)) : "-"}（授权可在输入框下方切换${runtime?.permissions === "full" ? "；完整授权仅本会话" : ""}）</div>
		<div class="runtime-row">预设：<select id="preset-select" title="${esc(presetSwitchBlocked() ? (runtime?.compaction?.running ? "正在整理上下文；完成或停止后可切换" : runtime?.retry ? "正在自动重试模型请求；完成或停止后可切换" : pausedSwitchBlocked() ? pausedSwitchNotice() : "当前会话忙，结束后可切换") : "切换会重启工作进程并载入新预设")}" ${canSend() && !switchingSession && !presetSwitchBlocked() ? "" : "disabled"}>${state.presets
			.map(
				item =>
					`<option value="${esc(item.id)}" ${item.id === runtime?.scope.presetId ? "selected" : ""}>${esc(item.label || item.id)}</option>`,
			)
			.join(
				"",
			)}</select>（${presetSwitchBlocked() ? (pausedSwitchBlocked() ? pausedSwitchNotice() : runtime?.compaction?.running ? "正在整理上下文，结束后可切换" : runtime?.retry ? "正在自动重试，结束后可切换" : "当前会话忙，结束后可切换") : "选择后先预览能力，再确认切换"}）</div>
		${renderPresetPreview()}`;
	return `${!canSend() ? '<p class="task-meta">只读窗口：设置读取和修改需要先接管控制。<button type="button" data-take-control>接管控制</button></p>' : ""}
		${panelSection("runtime-account", "模型与账号", renderModelAccountSection(), { defaultOpen: true, forceOpen: !!accountConfirm })}
		${panelSection("runtime-current", "当前运行", current, { forceOpen: !!(traceConsent || presetPreview) })}
		${panelSection("runtime-defaults", "启动默认值", defaults)}
		${panelSection(
			"runtime-resources",
			"资源与项目规则",
			`${renderAuthorizationSection()}${renderProjectRulesSection()}
			<h3>资源</h3><ul class="resource-list">${resources}</ul>
			${state.resourceNotice ? `<p class="hint">${esc(state.resourceNotice)}</p>` : ""}`,
		)}`;
}

function renderTraceConsent(): string {
	const disabled = !canSend() || traceTogglePending ? "disabled" : "";
	return `<section class="trace-consent" role="alertdialog" aria-label="确认开启请求轨迹">
		<strong>开启后会把模型请求轨迹保存在本机</strong>
		<ul>
			<li>内容：提示词、代码、工具结果和响应副本；记录前会脱敏，单条最多 256 KiB。</li>
			<li>范围：仅保存在本机，不上传；每个会话保留最新 100 条。</li>
			<li>查看：轨迹面板详情最多显示 20,000 字符；关闭开关后不再新增记录。</li>
		</ul>
		<p>关闭只停止新增；已有记录留在本机会话状态目录，删除该会话时一并清除。</p>
		<div class="task-actions">
			<button type="button" id="trace-enable-confirm" class="primary" ${disabled}>开始记录</button>
			<button type="button" id="trace-enable-cancel" ${disabled}>取消</button>
		</div>
	</section>`;
}

function renderTracePanel(): string {
	const disabled = canSend() ? "" : "disabled";
	const readOnly = !canSend()
		? '<p class="task-meta">只读窗口：轨迹读取需要先接管控制。<button type="button" data-take-control>接管控制</button></p>'
		: "";
	const list =
		traceList
			.map(
				trace =>
					`<li class="trace-row ${traceDetail?.id === trace.id ? "active" : ""}">
						<input type="checkbox" data-compare="${esc(trace.id)}" ${compareSelection.includes(trace.id) ? "checked" : ""} ${disabled}/>
						<button class="trace-open" id="trace-row-${esc(trace.id)}" data-trace="${esc(trace.id)}" ${disabled}>${esc(trace.id.slice(0, 12))} · ${esc(trace.status)} · ${new Date(trace.startedAt).toLocaleTimeString()} · ${trace.requestCount} 次请求</button>
					</li>`,
			)
			.join("") ||
		`<li class="empty">暂无轨迹${state.resourcesEnabled ? "" : "（轨迹未开启，可在运行时面板开启）"}</li>`;
	const detailText = traceDetail
		? `${JSON.stringify(traceDetail.requests, null, 2)}\n\n${traceDetail.notes.join("\n")}`
		: undefined;
	const detailClipped = detailText !== undefined && detailText.length > TRACE_DETAIL_CHAR_LIMIT;
	const compareClipped = traceCompareResult !== undefined && traceCompareResult.diff.length > TRACE_DETAIL_CHAR_LIMIT;
	if (traceCompareResult)
		return `${readOnly}<h3>轨迹对比</h3><pre class="trace-detail">${esc(traceCompareResult.diff.slice(0, TRACE_DETAIL_CHAR_LIMIT))}${compareClipped ? `\n\n[比较结果按 ${TRACE_DETAIL_CHAR_LIMIT.toLocaleString()} 字符截取]` : ""}${traceCompareResult.truncated ? "\n（存在截断：比较仅覆盖保留部分）" : ""}</pre>`;
	if (detailText !== undefined)
		return `${readOnly}<h3>请求详情</h3><pre class="trace-detail">${esc(detailText.slice(0, TRACE_DETAIL_CHAR_LIMIT))}${detailClipped ? `\n\n[详情按 ${TRACE_DETAIL_CHAR_LIMIT.toLocaleString()} 字符截取，共 ${detailText.length.toLocaleString()} 字符；完整内容见本机轨迹文件]` : ""}</pre>
		${traceDetail?.truncated ? '<p class="task-meta">这条记录在捕获时已截断；请求体或传输信息可能不完整。</p>' : ""}`;
	return `${readOnly}
		<p class="project-summary">仅显示当前会话的最新 20 条。</p>
		<div class="task-actions">
			<button id="compare-traces" ${canSend() && compareSelection.length === 2 ? "" : "disabled"}>对比选中两条</button>
			${state.resourcesEnabled ? '<span class="badge trace-recording-badge">记录中</span>' : ""}
			${state.resourcesEnabled && canSend() && !traceTogglePending ? '<button type="button" id="traces-stop">停止记录</button>' : ""}
		</div>
		<ul class="trace-list">${list}</ul>
		${panelSection("trace-scope", "关于轨迹记录", '<p class="task-meta">列表只显示请求摘要。切换项目、预设或会话会清空详情和对比。</p>')}`;
}

function presetLabel(presetId: string): string {
	return state.presets.find(preset => preset.id === presetId)?.label || presetId;
}

async function saveProject(command: ProjectApplyCommandWire): Promise<CommandResult | undefined> {
	if (projectWriteDisabled()) return;
	const projectId = state.projectId;
	const built = projectApplyCommand(state, command, { controllerId, commandId: `project-apply-${nextCommandId()}` });
	if (!built) return;
	projectSaving = true;
	render();
	try {
		const result = await awaitCommand(built);
		// The workspace may have changed while the save was in flight; its result
		// must not be written into another project's panel.
		if (!state.projectTasks || state.projectId !== projectId) return result;
		const project = result?.ok ? (result.data?.project as WorkbenchState["project"]) : undefined;
		if (project && project.revision >= (state.project?.revision ?? 0)) state = { ...state, project };
		if (result?.code === "conflict") reloadProject();
		return result;
	} finally {
		projectSaving = false;
	}
}

async function applyProject(command: ProjectApplyCommandWire, form?: TaskForm): Promise<void> {
	if (projectWriteDisabled()) return;
	// Capture the target project before the await. A save that finishes after a
	// workspace switch must neither update nor report into the new project.
	const targetProjectId = state.projectId;
	const formProjectId = form ? taskForms.projectId : undefined;
	projectFeedback = undefined;
	const result = await saveProject(command);
	if (result?.ok && form && taskForms.current === form) closeTaskEditor(formProjectId);
	if (state.projectId !== targetProjectId) {
		render();
		return;
	}
	if (result?.ok) {
		projectFeedback = { text: projectApplyFeedback(command) };
		if (command.type === "cancel" || command.type === "archive") cancelPendingTaskDraft(command.taskId);
		if (command.type === "create") {
			selectedTask = undefined;
			taskDetailTrigger = undefined;
			taskRouteNotice = undefined;
			expandedTaskGroups.add("queued");
		}
	} else {
		projectFeedback = {
			error: true,
			text:
				result?.code === "conflict"
					? "项目记录已变化，正在重新读取。请核对后重试，已填内容会保留。"
					: (result?.message ?? "未收到保存结果，请重新读取任务后核对。"),
		};
	}
	render();
}

function projectApplyFeedback(command: ProjectApplyCommandWire): string {
	switch (command.type) {
		case "create":
			return "任务已保存，不会自动开始。请打开会话并发送任务说明。";
		case "accept":
			return "已验收，验收条件与依据已按版本保存";
		case "cancel":
			return "已取消并保留原因；不计入完成，可重新打开";
		case "archive":
			return "已归档，仅从日常列表隐藏；不会停止仍在运行的任务";
		case "restore":
			return "已恢复归档任务；不会自动派单";
		case "reopen":
			return "已重新打开；之前的验收记录仍保留";
		case "startSession":
			return "已关联会话，请确认并发送任务说明。";
		default:
			return "任务已更新";
	}
}

type EditableTaskFields = Pick<Extract<TaskForm, { type: "create" | "update" }>, "title" | "description" | "nextStep" | "acceptance">;

function taskFormFields(task: ProjectTaskWire | undefined): EditableTaskFields {
	return {
		title: task?.title ?? "",
		description: task?.description ?? "",
		nextStep: task?.nextStep ?? "",
		acceptance: task?.acceptance.join("\n") ?? "",
	};
}

function formDraftKey(form: TaskForm): TaskDraftScopeKey | undefined {
	if (!state.projectId || !state.session || (form.type !== "update" && form.type !== "create")) return;
	return {
		...mainDraftKey(state.session),
		projectId: state.projectId,
		taskId: form.taskId ?? null,
		kind: "task-edit",
	};
}

function visibleFormDraft(): TaskDraftRecord | undefined {
	const form = taskForms.current;
	const scope = form && formDraftKey(form);
	return scope && sameTaskDraftScope(scope, taskEdits.currentKey) ? taskEdits.get(scope) : undefined;
}

function rememberTaskForm(form: TaskForm): void {
	const key = formDraftKey(form);
	if (!key || (form.type !== "update" && form.type !== "create")) return;
	const { title, description, nextStep, acceptance } = form;
	taskEdits.edit(key, JSON.stringify({ title, description, nextStep, acceptance }));
}

// Only data read under the new lease can release a frozen editor.
function refreshTaskForm(): void {
	const record = visibleFormDraft();
	const form = taskForms.current;
	if (!record || !form || !state.project || !control || projectReader) return;
	const task = state.project.tasks.find(item => item.id === record.key.taskId);
	if (record.key.taskId && !task) {
		taskEdits.takeover(record.key);
		projectFeedback = { error: true, text: "任务已移除，请先复制本页草稿。" };
		return;
	}
	const next = taskEdits.reread(record.key, {
		text: JSON.stringify(taskFormFields(task)),
		revision: task?.revision ?? state.project.revision,
	});
	if (next && !next.conflict && next.text !== record.text) Object.assign(form, JSON.parse(next.text));
}

function taskFormDirty(): boolean {
	const record = taskEdits.currentKey && taskEdits.get(taskEdits.currentKey);
	return !!record && (record.text !== record.baseText || !!record.conflict);
}

function closeTaskEditor(projectId = state.projectId): void {
	if (taskEdits.currentKey?.projectId === projectId) taskEdits = new TaskDraftBook();
	taskForms.close(projectId);
}

function showTaskForm(form: TaskForm): void {
	if (taskFormDirty()) {
		projectFeedback = { error: true, text: "请先保存或取消当前编辑，切换任务前可复制本页内容。" };
		render();
		return;
	}
	taskEdits = new TaskDraftBook();
	const key = formDraftKey(form);
	if (key) {
		const task = state.project?.tasks.find(item => item.id === key.taskId);
		taskEdits.open(key, {
			text: JSON.stringify(taskFormFields(task)),
			revision: task?.revision ?? state.project?.revision ?? 0,
		}, { canEdit: canSend() });
	}
	taskForms.show(state.projectId, form);
	projectFeedback = undefined;
	taskRouteNotice = undefined;
	render();
	appRoot.querySelector<HTMLElement>("#task-form input, #task-form textarea, #task-form select")?.focus();
}

function submitTaskForm(form: TaskForm): void {
	// The form is owned by the project it was opened in. If the workspace has
	// moved on, reject the submission without writing to the new project.
	if (projectWriteDisabled()) return;
	const scope = formDraftKey(form);
	if (scope) {
		refreshTaskForm();
		if (!taskDraftSubmitAccess(visibleFormDraft(), scope).allowed) {
			render();
			return;
		}
	}
	if (!taskForms.claimSubmit(state.projectId, form)) {
		projectFeedback = {
			error: true,
			text: "任务表单属于另一个项目；未保存。请回到原项目继续编辑。",
		};
		render();
		return;
	}
	if (form.type === "accept") {
		const review=appRoot.querySelector<HTMLElement>("[data-review-run]");
		const user=review?.querySelector<HTMLInputElement>("[data-user-signoff]");
		if(review&&!user?.checked)return;
		const signOff=review?{runId:review.dataset.reviewRun!,criteriaVersion:Number(review.dataset.reviewVersion),confirmed:true as const,
			exceptions:[...review.querySelectorAll<HTMLInputElement>("[data-check-exception]")].map(field=>({criterionId:field.dataset.checkException!,reason:field.value.trim()}))}:undefined;
		if (form.summary.trim())
			void applyProject(
				{ type: "accept", taskId: form.taskId, evidence: { kind: "user", summary: form.summary.trim() },...(signOff?{signOff}:{}) },
				form,
			);
	} else if (form.type === "waiting") {
		if (form.reason.trim())
			void applyProject(
				{ type: "waiting", taskId: form.taskId, waiting: { kind: form.kind, reason: form.reason.trim() } },
				form,
			);
	} else if (form.type === "cancel") {
		if (form.reason.trim())
			void applyProject({ type: "cancel", taskId: form.taskId, reason: form.reason.trim() }, form);
	} else if (form.title.trim()) {
		const fields = {
			title: form.title.trim(),
			description: form.description.trim(),
			nextStep: form.nextStep.trim(),
			acceptance: form.acceptance
				.split("\n")
				.map(line => line.trim())
				.filter(Boolean),
		};
		if (form.type === "create")
			void applyProject({ type: "create", ...fields, description: fields.description || undefined }, form);
		else if (form.taskId) void applyProject({ type: "update", taskId: form.taskId, ...fields }, form);
	}
}

/** Live rows prefix the history index with `history:`; search ids do not. */
function normalizedEntryId(id: string): string {
	return id.startsWith("history:") ? id.slice("history:".length) : id;
}

type EntrySurface = "main" | "preview";

function entryPrefix(session: SessionKey, surface?: EntrySurface): string {
	const key = `${session.presetId}\u0000${session.sessionId}\u0000`;
	return surface ? `${key}${surface}\u0000` : key;
}

function entryKey(session: SessionKey, entryId: string, surface: EntrySurface = "main"): string {
	return entryPrefix(session, surface) + entryId;
}

/** A replay can add the persisted ID. Once known it must not change or disappear. */
function sameEntrySource(source: TranscriptEntry, entry: TranscriptEntry): boolean {
	return source.sourceId === undefined || entry.sourceId === source.sourceId;
}

function sameEntryText(source: TranscriptEntry, entry: TranscriptEntry | undefined): boolean {
	return (
		source === entry ||
		(!!entry &&
			entry.role === source.role &&
			entry.at === source.at &&
			entry.text === source.text &&
			sameEntrySource(source, entry) &&
			!!entry.streaming === !!source.streaming &&
			!!entry.truncated === !!source.truncated &&
			entry.totalLength === source.totalLength &&
			entry.shownOffset === source.shownOffset &&
			entry.shownLength === source.shownLength)
	);
}

/** Follow a continuous row across replays. Removal ends its lifetime even if the same ID returns. */
function pruneLiveExpansions(session: SessionKey, live: ReadonlyMap<string, TranscriptEntry>): void {
	const prefix = entryPrefix(session, "main");
	const retain = (read: EntryRead) => {
		const entry = live.get(read.source.id);
		if (!entry || !sameEntryText(read.source, entry)) return false;
		read.source = entry;
		return true;
	};
	for (const [key, expanded] of expandedEntries) {
		if (key.startsWith(prefix) && !retain(expanded)) expandedEntries.delete(key);
	}
	for (const read of liveTextReads) {
		if (!retain(read)) liveTextReads.delete(read);
	}
}

/** Applies text loaded on demand over the bounded projection row. */
function displayEntry(
	session: SessionKey | undefined,
	entry: TranscriptEntry,
	surface: EntrySurface = "main",
): TranscriptEntry {
	if (!session) return entry;
	const expanded = expandedEntries.get(entryKey(session, entry.id, surface));
	if (!expanded) return entry;
	return {
		...entry,
		text: expanded.text,
		truncated: expanded.offset > 0 || !expanded.complete,
		totalLength: expanded.totalLength,
		shownOffset: expanded.offset,
		shownLength: expanded.text.length,
	};
}

/**
 * The actual original text visible for an entry. A clipped projection row
 * carries a display hint after `shownLength`; that hint must never be parsed as
 * Markdown or as a fence-closing newline.
 */
function entryVisibleText(entry: TranscriptEntry): string {
	if (entry.truncated && entry.shownLength !== undefined)
		return entry.text.slice(0, Math.max(0, Math.min(entry.shownLength, entry.text.length)));
	return entry.text;
}

/** Display-only truncation hint appended to a clipped row, rendered separately. */
function entryHintText(entry: TranscriptEntry, visible: string): string {
	if (!entry.truncated || entry.shownLength === undefined || entry.text.length <= visible.length) return "";
	return entry.text.slice(visible.length);
}

function pruneIntelligentUiAnswerCacheFromRoot(root: ParentNode): void {
	const activeScopes = new Set<string>();
	for (const answer of root.querySelectorAll<HTMLElement>("[data-zui-answer]")) {
		const scope = answer.getAttribute("data-zui-scope");
		if (scope) activeScopes.add(scope);
	}
	pruneIntelligentUiAnswerCache(activeScopes);
}

function entryRangeLabel(entry: TranscriptEntry): string {
	const total = entry.totalLength;
	if (total === undefined) return "";
	const start = entry.shownOffset ?? 0;
	const shown = entry.shownLength ?? entry.text.length;
	const end = start + shown;
	return `第 ${(start + 1).toLocaleString()}–${end.toLocaleString()} 字 / 共 ${total.toLocaleString()} 字`;
}

function recoveryKeyOf(entry: TranscriptEntry): string {
	return entry.recovery?.key ?? entry.id;
}

function recoveryStorageKey(recoveryId: string): string {
	return JSON.stringify([state.projectId, state.session?.presetId, state.session?.sessionId, recoveryId]);
}

function isStoppedNotice(entry: TranscriptEntry): boolean {
	return (
		entry.recovery?.kind === "cancelled" && entry.recovery.delivery !== "unconfirmed" && entry.text === "回答已停止"
	);
}

function renderRecoveryBlock(entry: TranscriptEntry): string {
	const recovery = entry.recovery;
	if (!recovery || latestRecoveryEntry(state.transcript)?.id !== entry.id) return "";
	const recoveryId = recoveryKeyOf(entry);
	const key = recoveryStorageKey(recoveryId);
	if (dismissedRecoveryLocal.has(key) || state.runtime?.dismissedRecovery?.includes(recoveryId)) return "";
	const prompt = promptForRecovery(state.transcript, entry.id);
	const busy = retryPending === entry.id;
	const unconfirmed = recovery.delivery === "unconfirmed";
	const checked = recoveryChecked.has(key);
	const goal = state.runtime?.goal;
	const goalBlocks = goal?.status === "active" || goal?.status === "budget-limited";
	const retryDisabled = !canSend() || isRunning(state) || busy || (unconfirmed && !checked);
	const retryTitle = !canSend()
		? "只读窗口：恢复操作需要先接管控制"
		: isRunning(state)
			? "回答仍在运行；先停止或等待完成"
			: unconfirmed && !checked
				? "请求可能未送达；请先查看最近消息再重试"
				: recovery.unknown.length
					? "有结果未知的操作；继续会保留已有结果，不会重新执行工具"
					: "";
	const editDisabled = !canSend() || prompt === undefined || busy || (unconfirmed && !checked);
	const editTitle = !canSend()
		? "只读窗口：恢复操作需要先接管控制"
		: unconfirmed && !checked
			? "请求可能未送达；请先查看最近消息再编辑重发"
			: prompt === undefined
				? "找不到这条失败消息对应的原输入"
				: busy
					? "正在处理这条失败恢复"
					: "";
	const modelTitle = !canSend()
		? "只读窗口：切换模型需要先接管控制"
		: goalBlocks
			? "持续目标进行中：先在下方暂停目标再切换模型"
			: isRunning(state)
				? "回答仍在运行；先停止或等待完成"
				: canChangeModel()
					? ""
					: "当前会话忙，暂时不能切换模型";
	const stopped = isStoppedNotice(entry);
	const heading = recovery.kind === "cancelled" ? "请求已取消" : "模型请求失败";
	const replayAvailable = recoveryCanRequestReplay(recovery);
	const replayPlan =
		recoveryReplay?.recoveryId === recoveryId ? recoveryReplayPlan(recovery, recoveryReplay.calls) : undefined;
	const completed = recovery.completed.length
		? `<div class="recovery-operations"><strong>已完成的操作</strong><ul>${recovery.completed
				.map(
					item =>
						`<li>${esc(item.name)}${item.target ? ` · ${esc(item.target)}` : ""} · ${item.status === "failed" ? "失败" : "成功"}${item.summary ? `<span class="hint">${esc(item.summary)}</span>` : ""}</li>`,
				)
				.join("")}</ul></div>`
		: "";
	const unknown = recovery.unknown.length
		? `<div class="recovery-operations recovery-unknown"><strong>结果未知的操作（继续会保留已有结果，不会重新执行）</strong><ul>${recovery.unknown
				.map(item => `<li>${esc(item.name)}${item.target ? ` · ${esc(item.target)}` : ""}</li>`)
				.join("")}</ul></div>`
		: "";
	const truncated = recovery.truncated
		? '<p class="recovery-delivery">操作列表过长，这里只显示了一部分；重试前请核对完整会话记录。</p>'
		: "";
	const confirmation =
		recoveryConfirm === entry.id
			? `<div class="recovery-confirm" role="alert">
				<p>${
					recovery.unknown.length
						? `有 ${recovery.unknown.length} 个操作结果未知；继续会保留已有工具结果，不会重新执行工具。确认继续这一轮？`
						: "确认继续这一轮？已记录的工具结果会保留，不会重新执行工具。"
				}</p>
				<button type="button" class="primary" data-recovery-confirm="${esc(entry.id)}" ${retryDisabled ? "disabled" : ""}>确认继续</button>
				<button type="button" data-recovery-cancel="${esc(entry.id)}">取消</button>
			</div>`
			: "";
	const replayConfirmation = replayPlan
		? `<div class="recovery-confirm" role="alert">
				<p>将重新执行 ${replayPlan.operations.length} 个上次失败的工具操作（运行端给出的实际重放批次）。重放可能重复产生副作用，确认后运行端会再次核对这份清单。</p>
				<ul>${replayPlan.operations
					.map(
						item =>
							`<li>${esc(item.name)}${item.target ? ` · ${esc(item.target)}` : ""} · 上次：${esc(item.lastResult)} · ${esc(item.risk)}</li>`,
					)
					.join("")}</ul>
				<button type="button" class="primary" data-recovery-replay-confirm="${esc(entry.id)}" ${retryDisabled ? "disabled" : ""}>确认重新执行</button>
				<button type="button" data-recovery-replay-cancel="${esc(entry.id)}">取消</button>
			</div>`
		: "";
	const diagnostics = `
			<button type="button" data-recovery-model="${esc(entry.id)}" title="${esc(modelTitle)}" ${canChangeModel() ? "" : "disabled"}>切换模型</button>
			<button type="button" data-recovery-connection="${esc(entry.id)}">检查连接</button>
			<button type="button" data-recovery-copy="${esc(entry.id)}">复制诊断</button>`;
	const retry = `<button type="button" ${stopped ? 'class="primary"' : ""} data-recovery-retry="${esc(entry.id)}" title="${esc(retryTitle)}" ${retryDisabled ? "disabled" : ""}>${busy ? "处理中…" : stopped ? "继续回答" : recovery.kind === "cancelled" ? "继续" : "重试 / 继续"}</button>`;
	const explanation = stopped
		? '<p class="recovery-next">点击“继续回答”会发出新请求，已有内容会保留。</p>'
		: `<p class="recovery-summary"><strong>${heading}</strong> · ${esc(failureKindLabel(recovery.kind))}</p>
		<p class="recovery-next">${esc(failureNextSteps(recovery.kind))}</p>
		${
			unconfirmed
				? `<p class="recovery-delivery">请求可能尚未送达模型。${checked ? "已查看最近消息；确认历史中没有这一轮后再重试。" : "建议先查看最近消息，确认没有已送达的回合。"}</p>`
				: '<p class="recovery-delivery">请求已送达供应商；错误发生在响应阶段。</p>'
		}`;
	return `<div class="entry-recovery" role="group" aria-label="${stopped ? "停止后的操作" : "失败恢复"}">
		${explanation}
		${completed}
		${unknown}
		${truncated}
		<div class="recovery-actions">
			${stopped ? retry : diagnostics}
			<button type="button" data-recovery-edit="${esc(entry.id)}" title="${esc(editTitle)}" ${editDisabled ? "disabled" : ""}>编辑并重发</button>
			${unconfirmed && !checked ? `<button type="button" data-recovery-history="${esc(entry.id)}" ${canSend() ? "" : "disabled"}>查看最近消息</button>` : ""}
			${replayAvailable ? `<button type="button" data-recovery-replay="${esc(entry.id)}" title="向运行端获取并单独确认实际会重放的工具批次" ${retryDisabled || recoveryReplayPending === recoveryId ? "disabled" : ""}>${recoveryReplayPending === recoveryId ? "读取重放计划…" : "重新执行工具…"}</button>` : ""}
			${stopped ? "" : retry}
			<button type="button" data-recovery-dismiss="${esc(entry.id)}" ${canSend() && !busy ? "" : "disabled"}>放弃</button>
		</div>
		${confirmation}
		${stopped ? `<details class="recovery-more"><summary>更多操作</summary><div class="recovery-actions">${diagnostics}</div></details>` : ""}
		${replayConfirmation}
	</div>`;
}

interface EntryRenderOptions {
	/** Only the live transcript offers recovery actions; previews stay read-only. */
	live?: boolean;
	/** Display context in the card state key: main transcript or read-only preview. */
	surface?: EntrySurface;
}

function transcriptSession(): SessionKey | undefined {
	return previewSession ?? state.session;
}

function historyImageKey(entry: TranscriptEntry, imageIndex: number): string | undefined {
	const session = transcriptSession();
	if (!session || !entry.sourceId) return;
	return `${session.presetId}\n${session.sessionId}\n${entry.sourceId}\n${imageIndex}`;
}

function loadHistoryImage(
	key: string,
	session: SessionKey,
	sourceId: string,
	imageIndex: number,
): void {
	const projectId = state.projectId;
	if (!projectId || !canRead()) return;
	const token = historyImages.begin(key);
	if (token === undefined) return;
	// Paint the loading state synchronously; a click must not look inert while
	// the session read is in flight.
	render();
	void awaitCommand(
		manualCommand(
			{
				type: "attachments.read",
				target: { kind: "workspace", projectId },
				session,
				sourceId,
				imageIndex,
			},
			"attachment-",
		),
		15_000,
	).then(result => {
		// A session/project switch clears the store; a late result must not
		// repopulate it or repaint an old transcript.
		if (projectId !== state.projectId || !sameSession(transcriptSession(), session)) {
			historyImages.abandon(key, token);
			return;
		}
		if (!result?.ok) {
			historyImages.fail(key, token, result?.message ?? "图片读取失败。");
		} else {
			const image = (result.data?.attachment as { image?: AttachmentImageWire } | undefined)?.image;
			if (image) historyImages.complete(key, token, { dataUrl: image.dataUrl, bytes: image.bytes });
			else historyImages.fail(key, token, "服务器没有返回图片内容。");
		}
		render();
	});
}

function historyImageButton(entry: TranscriptEntry, imageIndex: number, label: string): string {
	const session = transcriptSession();
	const key = historyImageKey(entry, imageIndex);
	if (!entry.sourceId || !session || !key) return "";
	const number = imageIndex + 1;
	const context = entry.role === "user" ? "你发送的图片" : "历史消息图片";
	const text = `${label} ${number}`;
	return `<button type="button" class="entry-image-load" aria-label="${esc(`${label}，${context}，第 ${number} 张`)}"
		data-history-image="${esc(key)}"
		data-history-image-source="${esc(entry.sourceId)}" data-history-image-index="${imageIndex}"
		data-history-image-preset="${esc(session.presetId)}" data-history-image-session="${esc(session.sessionId)}"
		${canRead() ? "" : "disabled"}>${esc(text)}</button>`;
}

function renderHistoryImage(entry: TranscriptEntry, image: NonNullable<TranscriptEntry["images"]>[number]): string {
	const label = `附加图片 ${image.imageIndex + 1}`;
	if (!image.available)
		return `<figure class="entry-image"><p class="entry-image-note">${label}无法显示：${esc(image.missingReason ?? "图片内容缺失。")}</p></figure>`;
	const key = historyImageKey(entry, image.imageIndex);
	if (!entry.sourceId || !key)
		return `<figure class="entry-image"><p class="entry-image-note">${label}：此消息没有可定位的历史编号；请从“历史消息”打开后查看原图。</p></figure>`;
	const action = historyImages.action(key);
	if (action.kind === "ready")
		return `<figure class="entry-image"><img src="${esc(action.dataUrl)}" alt="${label}" loading="lazy" /><figcaption class="task-meta">${label}${action.bytes === undefined ? "" : ` · ${formatAttachmentBytes(action.bytes)}`}</figcaption></figure>`;
	if (action.kind === "error")
		return `<figure class="entry-image"><p class="entry-image-note">${label}无法读取：${esc(action.message)}</p>${historyImageButton(entry, image.imageIndex, "重试")}</figure>`;
	if (action.kind === "loading")
		return `<figure class="entry-image entry-image-loading"><p class="entry-image-note" role="status">${label}正在从本机会话读取…</p></figure>`;
	return `<figure class="entry-image entry-image-available"><figcaption class="task-meta">${label} · 本地图片，点击后读取</figcaption>${historyImageButton(entry, image.imageIndex, "查看图片")}</figure>`;
}

function renderEntry(
	entry: TranscriptEntry,
	focus?: TranscriptPage["focus"],
	offerFragment = false,
	session?: SessionKey,
	options: EntryRenderOptions = {},
): string {
	const focused = focus?.entryId === entry.id;
	const liveFocus =
		session && sameSession(session, state.session) && liveSearchFocus?.entryId === entry.id
			? liveSearchFocus
			: undefined;
	const highlight = focused && focus && focus.start < focus.end ? focus : liveFocus;
	const fragmentFocused = focus?.sourceId !== undefined && focus.sourceId === entry.sourceId;
	const attach =
		offerFragment &&
		control &&
		(entry.role === "user" || entry.role === "assistant") &&
		entry.sourceId &&
		state.project?.tasks.length
			? `<button class="fragment-attach" data-attach-fragment="${esc(entry.sourceId)}" ${fragmentBusy ? "disabled" : ""}>添加到任务</button>`
			: "";
	const fork =
		(offerFragment || options.live) && entry.forkable && entry.sourceId && canSend() && !entry.streaming
			? `<button type="button" data-fork-source="${esc(entry.sourceId)}" ${switchingSession || presetSwitchBlocked() ? "disabled" : ""}>从此回复分支</button>`
			: "";
	const range = entry.truncated ? entryRangeLabel(entry) : "";
	const truncated = entry.truncated
		? `<span class="badge">已截断</span>${range ? `<span class="entry-range">已显示 ${esc(range)}</span>` : ""}`
		: "";
	const streaming = entry.streaming ? `<span class="badge">生成中</span>` : "";
	const steering = entry.steering ? `<span class="badge">引导</span>` : "";
	const execution = entry.execution
		? `<span class="entry-source" title="本次执行的来源">${esc(entry.execution.label)}</span>`
		: "";
	const expanded = session ? expandedEntries.get(entryKey(session, entry.id, options.surface)) : undefined;
	const shownEnd = (entry.shownOffset ?? 0) + (entry.shownLength ?? entry.text.length);
	const hasMoreAfter = entry.truncated && (entry.totalLength === undefined || shownEnd < entry.totalLength);
	const actions =
		session && !entry.streaming && (entry.role === "user" || entry.role === "assistant")
			? `<span class="entry-actions">
				${entry.truncated && (entry.shownOffset ?? 0) > 0 ? `<button type="button" data-entry-action="all" ${expanded?.loading ? "disabled" : ""}>从头加载</button>` : ""}
				${entry.truncated && hasMoreAfter ? `<button type="button" data-entry-action="more" ${expanded?.loading ? "disabled" : ""}>${expanded?.loading ? "加载中…" : "加载后续内容"}</button>` : ""}
				${attach}${fork}
				<button type="button" data-entry-action="copy">复制全文</button>
				${entry.truncated || expanded ? '<button type="button" data-entry-action="export">导出全文</button>' : ""}
				${canSend() ? '<button type="button" data-entry-action="quote" title="选中文字后只引用选段，不选择则引用整条消息">引用</button>' : ""}
				${options.live && entry.role === "user" && entry.id === latestRequest()?.id && canSend() ? `<button type="button" data-entry-action="edit" ${pausedEditor || submitPending || isRunning(state) ? "disabled" : ""}>编辑请求</button>` : ""}
			</span>`
			: "";
	const visibleText = entryVisibleText(entry);
	const hintText = entryHintText(entry, visibleText);
	const truncationHint = hintText ? `<span class="entry-truncation-hint">${esc(hintText)}</span>` : "";
	const matched = !!highlight && highlight.start < highlight.end && highlight.start < visibleText.length;
	const plain = `<pre class="entry-text">${matched ? highlighted(visibleText, highlight.start, Math.min(highlight.end, visibleText.length)) : esc(visibleText)}${truncationHint}</pre>`;
	let body = plain;
	if (entry.role === "assistant" && !matched) {
		const cardSession = session ?? state.session;
		const answer = cardSession
			? renderAssistantAnswer(
					visibleText,
					answerOptions(state.projectId, cardSession, entry, options.surface ?? "main"),
				)
			: undefined;
		if (answer?.cardAnswer) {
			for (const block of answer.mountBlocks) intelligentUiBlocks.set(block.key, block);
			body = `${answer.html}${truncationHint}`;
		} else if (answer) {
			body = `<div class="entry-text markdown${entry.streaming ? " streaming" : ""}">${answer.html}${truncationHint}</div>`;
		} else {
			body = entry.streaming
				? `<div class="entry-text markdown streaming">${renderStreamingMarkdown(visibleText)}${truncationHint}</div>`
				: `<div class="entry-text markdown">${renderMarkdown(visibleText)}${truncationHint}</div>`;
		}
	}
	const recovery = options.live ? renderRecoveryBlock(entry) : "";
	const images = entry.images?.length
		? `<div class="entry-images">${entry.images.map(image => renderHistoryImage(entry, image)).join("")}</div>`
		: "";
	return `<article data-entry-id="${esc(entry.id)}" tabindex="-1" class="entry role-${entry.role}${isStoppedNotice(entry) ? " is-stopped" : entry.error ? " is-error" : ""}${fragmentFocused ? " entry-focused" : ""}"${entry.truncated ? ' data-entry-truncated="true"' : ""}>
		<div class="entry-head"><span class="role">${roleLabel(entry.role)}</span>${execution}${steering}${streaming}${truncated}<time>${new Date(entry.at || Date.now()).toLocaleTimeString()}</time></div>
		${images}${body}${actions}${recovery}
	</article>`;
}

function roleLabel(role: TranscriptEntry["role"]): string {
	switch (role) {
		case "user":
			return "你";
		case "assistant":
			return "助手";
		case "tool":
			return "工具";
		case "notice":
			return "提示";
		default:
			// Unknown roles come from newer servers; render the value as text.
			return esc(typeof role === "string" ? role : "未知");
	}
}

const APPROVAL_INLINE_DIFF_LINES = 8;

function renderApprovalDiff(lines: string[], id: string): string {
	const text = lines
		.map(line => {
			const style = line.startsWith("+")
				? "approval-diff-add"
				: line.startsWith("-")
					? "approval-diff-remove"
					: line.startsWith("@@ ")
						? "approval-diff-range"
						: "";
			return style ? `<span class="${style}">${esc(line)}</span>` : esc(line);
		})
		.join("\n");
	return `<pre class="approval-diff" id="${esc(id)}">${text}</pre>`;
}

function renderFileApprovalHead(preview: FileApprovalPreview, id: string, tool?: string, cwd?: string): string {
	const operation = {
		create: "创建文件",
		overwrite: "覆盖文件",
		replace: preview.replaceAll ? "替换全部匹配片段" : "替换一个匹配片段",
	}[preview.operation];
	const root = (cwd ?? state.cwd)?.replace(/[\\/]+$/, "");
	const name =
		root && (preview.target.startsWith(root + "/") || preview.target.startsWith(root + "\\"))
			? preview.target.slice(root.length + 1)
			: preview.target;
	const target =
		name && name !== preview.target
			? `<details class="approval-details approval-target" id="${esc(id)}-path">
			<summary>完整路径 · <code>${esc(name)}</code></summary>
			<code>${esc(preview.target)}</code>
		</details>`
			: `<p class="approval-target"><code>${esc(preview.target)}</code></p>`;
	return `<h3>允许${operation}？${tool ? ` · ${esc(tool)}` : ""}</h3>${target}`;
}

function renderFileApprovalBody(preview: FileApprovalPreview, id: string): string {
	const counts =
		preview.addedLines !== undefined && preview.removedLines !== undefined
			? `<p class="approval-counts">${preview.replaceAll ? "每个匹配片段 · " : ""}新增 ${preview.addedLines} 行 · 删除 ${preview.removedLines} 行</p>`
			: "";
	const lines = preview.diff.replace(/\n$/, "").split("\n");
	const firstHunk = lines.findIndex(line => line.startsWith("@@ "));
	const diff = lines.slice(Math.max(0, firstHunk));
	const rest = diff.slice(APPROVAL_INLINE_DIFF_LINES);
	return `${counts}${preview.operation === "replace" && firstHunk >= 0 ? '<p class="approval-counts">差异行号相对于匹配片段。</p>' : ""}
		${preview.truncated ? '<p class="approval-warning">差异预览不完整，未展示的内容也属于本次操作。</p>' : ""}
		${preview.redacted ? '<p class="approval-warning">预览中的敏感内容已遮盖。</p>' : ""}
		${preview.hiddenControls ? '<p class="approval-warning">预览中有不可见字符已省略。</p>' : ""}
		${preview.diff ? renderApprovalDiff(diff.slice(0, APPROVAL_INLINE_DIFF_LINES), `${id}-preview`) : ""}
		${
			rest.length
				? `<details class="approval-details" id="${esc(id)}">
					<summary id="${esc(id)}-toggle">查看其余 ${rest.length} 行</summary>
					${renderApprovalDiff(rest, `${id}-more`)}
				</details>`
				: ""
		}`;
}

/**
 * Explains what will happen and why the user was asked. The exact target (the
 * complete command) is never replaced by the 2,000-character `detail`
 * summary; full parameters stay in a collapsed detail.
 */
function renderApprovalSummaryHead(summary: ApprovalSummary): string {
	const kind = APPROVAL_KIND_LABELS[summary.kind];
	const target =
		summary.kind === "execute" || summary.target.includes("\n")
			? ""
			: `<p class="approval-target"><code>${esc(summary.target)}</code></p>`;
	return `<p class="approval-action">操作：<strong>${esc(summary.tool)}</strong> · ${esc(kind)}</p>${target}`;
}

function renderApprovalSummaryBody(summary: ApprovalSummary, requestId: string, hasPreview: boolean): string {
	const review = summary.review.manual
		? "手动授权模式：没有运行自动审核，所以需要你确认。"
		: `自动审核判定为风险${APPROVAL_RISK_LABELS[summary.review.risk]}：${summary.review.reason}`;
	const target =
		!hasPreview && (summary.kind === "execute" || summary.target.includes("\n"))
			? `<pre class="approval-command" id="approval-command-${esc(requestId)}">${esc(summary.target)}</pre>`
			: "";
	const parameters =
		summary.parameters && Object.keys(summary.parameters).length
			? `<details class="approval-details" id="approval-params-${esc(requestId)}">
				<summary>完整参数（JSON；敏感值已遮盖，过大时省略）</summary>
				<pre>${esc(JSON.stringify(summary.parameters, null, 2))}</pre>
			</details>`
			: "";
	const risk = summary.review.manual ? "" : `风险${APPROVAL_RISK_LABELS[summary.review.risk]} · `;
	return `${target}
		<p class="approval-meta">工作目录：<code>${esc(summary.cwd)}</code> · 命令隔离：${summary.sandboxed ? "已启用（沙箱）" : "已关闭（无沙箱）"} · 联网：${summary.networkAllowed ? "允许" : "阻止"}${summary.timeoutMs !== undefined ? ` · 超时：${esc(formatApprovalTimeout(summary.timeoutMs))}` : ""}</p>
		<p class="approval-reason"><strong>为什么需要你确认：</strong>${risk}${esc(review)}</p>
		${parameters}`;
}

function renderDenyReasonForm(requestId: string, locked: boolean): string {
	if (!denyReasonOpen.has(requestId)) return "";
	const disabled = locked ? "disabled" : "";
	return `<div class="deny-reason">
		<label for="deny-reason-${esc(requestId)}">拒绝理由（会作为工具错误返回给模型，本次操作不会执行）</label>
		<textarea id="deny-reason-${esc(requestId)}" class="free-answer" data-deny-input="${esc(requestId)}" rows="2" maxlength="${MAX_APPROVAL_REASON_CHARS}" ${disabled} placeholder="例如：不要安装全局依赖，改用项目已有依赖">${esc(denyReasonDrafts.get(requestId) ?? "")}</textarea>
		<div class="interaction-actions">
			<button type="button" data-deny-submit="${esc(requestId)}" ${disabled}>提交拒绝并说明</button>
			<button type="button" data-deny-cancel="${esc(requestId)}" ${disabled}>取消说明</button>
		</div>
	</div>`;
}

function renderInteraction(pending: WorkbenchState["pending"][number]): string {
	// Read-only windows keep the card visible so the pending work can still be
	// inspected, but every action is disabled with an explicit takeover path.
	const locked = !canSend();
	const answerPending = submittingAnswers.has(pending.requestId);
	const filePreview = pending.kind === "approval" ? pending.filePreview : undefined;
	const summary = pending.kind === "approval" ? pending.approvalSummary : undefined;
	const detailId = `approval-details-${pending.scope.generation}-${pending.requestId}`;
	const exactTarget =
		summary && pending.detail
			? `<details class="approval-details" id="approval-target-${esc(pending.requestId)}">
				<summary>完整目标（卡片显示已截断）</summary>
				<pre>${esc(pending.detail)}</pre>
			</details>`
			: "";
	const head = filePreview
		? renderFileApprovalHead(filePreview, detailId, summary?.tool, summary?.cwd)
		: `<h3>${esc(pending.title)}</h3>${summary ? renderApprovalSummaryHead(summary) : ""}`;
	const detail = summary
		? renderApprovalSummaryBody(summary, pending.requestId, Boolean(filePreview))
		: !filePreview && pending.detail
			? `<pre>${esc(pending.detail)}</pre>`
			: "";
	const scroll = `${filePreview ? renderFileApprovalBody(filePreview, detailId) : ""}${detail}${exactTarget}`;
	const request = `data-request="${esc(pending.requestId)}"`;
	const target = `id="interaction-${esc(pending.requestId)}" tabindex="-1"`;
	// A wrapped target can exceed the entire preview height. Keep it in the
	// same scroll flow as the diff, with the decisions outside the body.
	const body = `<div class="interaction-body" id="interaction-body-${esc(pending.requestId)}" tabindex="0" aria-label="待处理详情">${head}${scroll}</div>`;
	const lockedNote = locked
		? `<p class="interaction-locked" role="note">只读窗口：审批和回答需要控制权。<button type="button" data-take-control>接管控制</button></p>`
		: "";
	const pendingNote = answerPending
		? '<p class="interaction-pending" role="status">答复已提交，等待确认…</p>'
		: "";
	if (pending.kind === "question") {
		const disabled = locked || answerPending ? "disabled" : "";
		const options = (pending.options ?? [])
			.map(
				option =>
					`<button type="button" data-answer="option" data-value="${esc(option.value)}" ${request} ${disabled}>${esc(option.label)}</button>`,
			)
			.join("");
		// A real form gives Enter a single submit path (IME composition Enter is
		// filtered below); the answer is sent as an interaction answer frame,
		// never as a chat message and never twice.
		return `<div class="interaction${locked ? " is-locked" : ""}" ${target}>${body}${lockedNote}${pendingNote}<div class="interaction-actions">${options}
			${
				pending.sideChannelId && pending.options?.some(option => option.value === SIDE_CHAT_DISPATCH)
					? ""
					: `<form class="free-answer-form" data-question-form="${esc(pending.requestId)}">
				<input id="answer-${esc(pending.requestId)}" class="free-answer" ${request} value="${esc(answerDrafts.get(pending.requestId) ?? "")}" ${disabled} aria-label="输入自己的回答" autocomplete="off" placeholder="或输入自己的回答" />
				<button type="submit" class="primary" ${disabled}>${answerPending ? "已提交…" : "回答"}</button>
			</form>`
			}
			<button type="button" data-answer="cancel" ${request} ${disabled}>取消</button></div></div>`;
	}
	const disabled = locked || answerPending ? "disabled" : "";
	const decisions =
		pending.kind === "approval"
			? [
					{ value: "once", label: "仅本次" },
					{
						value: "session",
						label: filePreview ? "直到下一条消息：允许完全相同的请求" : "直到下一条消息（仅相同请求）",
					},
					{ value: "deny", label: "拒绝" },
				]
			: [
					{ value: "once", label: "仅本次" },
					{ value: "run", label: "本次运行" },
					{ value: "deny", label: "拒绝" },
				];
	const denyForm = pending.kind === "approval" ? renderDenyReasonForm(pending.requestId, locked || answerPending) : "";
	const denyButton =
		pending.kind === "approval"
			? `<button type="button" data-deny-reason="${esc(pending.requestId)}" ${disabled}>拒绝并说明</button>`
			: "";
	const expanded = approvalExpanded === pending.requestId;
	const modal = expanded ? ' role="dialog" aria-modal="true" aria-label="审批详情全屏"' : "";
	return `<div class="interaction${filePreview ? " file-approval" : ""}${locked ? " is-locked" : ""}${expanded ? " approval-expanded" : ""}" ${target}${modal}>${body}${lockedNote}${pendingNote}<div class="interaction-actions">${decisions
		.map(
			decision =>
				`<button type="button" data-decision="${decision.value}" ${request} ${disabled}>${decision.label}</button>`,
		)
		.join("")}${denyButton}<button type="button" id="approval-expand-${esc(pending.requestId)}" class="approval-expand" data-approval-expand="${esc(pending.requestId)}" aria-pressed="${expanded}">${expanded ? "退出全屏" : "全屏核对"}</button></div>${denyForm}${
		pending.kind === "approval"
			? `<p class="approval-scope">${esc(APPROVAL_DURATION_LABELS.once)} ${esc(APPROVAL_DURATION_LABELS.session)}</p>`
			: ""
	}</div>`;
}

function manualCommand(partial: Record<string, unknown>, prefix = ""): GuiCommand {
	return { v: 1, commandId: prefix + nextCommandId(), controllerId, ...partial } as GuiCommand;
}

function awaitCommand(command: GuiCommand, timeoutMs = 20_000): Promise<CommandResult | undefined> {
	const result = new Promise<CommandResult | undefined>(resolve => {
		const timeout = setTimeout(() => {
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}, timeoutMs);
		pendingResults.set(command.commandId, reply => {
			clearTimeout(timeout);
			resolve(reply);
		});
		if (!send(command)) {
			clearTimeout(timeout);
			pendingResults.delete(command.commandId);
			resolve(undefined);
		}
	});
	return result;
}

async function requestMemory(command?: ProjectMemoryCommand): Promise<void> {
	const projectId = state.projectId;
	const revision = memory?.revision;
	// memory.read is in the read-only whitelist; memory.apply still needs control.
	const allowed = command ? canSend() : canRead();
	if (!projectId || !allowed || memoryPending || (command && revision === undefined)) return;
	const target = { kind: "workspace", projectId };
	memoryPending = true;
	memoryFeedback = undefined;
	render();
	const reply = await awaitCommand(
		manualCommand(
			command
				? { type: "memory.apply", target, command, expectedRevision: revision }
				: { type: "memory.read", target },
			"memory-",
		),
	);
	if (projectId !== state.projectId) return;
	memoryPending = false;
	if (!reply?.ok || !reply.data?.memory) {
		memoryFeedback = { error: true, text: reply?.message ?? "未收到项目记忆结果，请重新读取。" };
		render();
		return;
	}
	memory = reply.data.memory as ProjectMemorySnapshot;
	if (command?.type === "save" || command?.type === "edit") {
		memoryDraft = "";
		memoryEditingId = undefined;
		memoryEditorOpen = false;
	}
	if (memoryEditingId && !memory.entries.some(entry => entry.id === memoryEditingId)) {
		memoryEditingId = undefined;
		memoryDraft = "";
	}
	if (command?.type === "setMode") memoryFeedback = { text: `已切换为${memoryModes[memory.mode][0]}。` };
	render();
}

function refreshMemoryPanel(): void {
	// Personal memory is tied to the runtime and stays behind the control lease.
	if (memoryView === "personal") {
		if (canSend()) void requestPersonalMemory();
	} else void requestMemory();
}

type PersonalChange =
	| { type: "personal.save"; document: PersonalMemoryKind; text: string; revision: string }
	| { type: "personal.access"; destinationId: string; allow: boolean };

async function requestPersonalMemory(change?: PersonalChange): Promise<void> {
	const target = state.runtime?.scope;
	if (!target || !canSend() || personalRequestId) return;
	const request = manualCommand({ type: "personal.read", ...change, target }, "personal-");
	personalRequestId = request.commandId;
	if (change) personalFeedback = undefined;
	render();
	const reply = await awaitCommand(request);
	if (personalRequestId !== request.commandId) return;
	personalRequestId = undefined;
	if (!reply?.ok || !reply.data?.personal) {
		personalFeedback = { error: true, text: reply?.message ?? "未收到个人记忆结果，请重新读取。" };
	} else {
		personalMemory = reply.data.personal as PersonalMemoryView;
		if (change?.type === "personal.save") {
			delete personalDrafts[change.document];
			personalFeedback = { text: "已保存到本机。" };
		} else if (change?.type === "personal.access") {
			personalConsentId = undefined;
			personalFeedback = { text: change.allow ? "已允许当前模型服务使用。" : "已撤回当前模型服务的使用授权。" };
		}
	}
	render();
}

function bindPersonalMemoryPanel(): void {
	appRoot.querySelector("#reload-personal")?.addEventListener("click", () => void requestPersonalMemory());
	appRoot.querySelector("#personal-confirm")?.addEventListener("click", () => {
		personalConsentId = personalMemory?.destination?.id;
		render();
	});
	appRoot.querySelector("#personal-cancel")?.addEventListener("click", () => {
		personalConsentId = undefined;
		render();
	});
	appRoot.querySelector("#personal-enable")?.addEventListener("click", () => {
		if (personalConsentId)
			void requestPersonalMemory({ type: "personal.access", destinationId: personalConsentId, allow: true });
	});
	appRoot.querySelector("#personal-revoke")?.addEventListener("click", () => {
		const destinationId = personalMemory?.destination?.id;
		if (destinationId) void requestPersonalMemory({ type: "personal.access", destinationId, allow: false });
	});
	for (const kind of PERSONAL_MEMORY_KINDS) {
		appRoot.querySelector(`[data-personal-form="${kind}"]`)?.addEventListener("submit", event => {
			event.preventDefault();
			const draft = personalDrafts[kind];
			if (!composing && draft) void requestPersonalMemory({ type: "personal.save", document: kind, ...draft });
		});
		appRoot.querySelector(`[data-personal-reset="${kind}"]`)?.addEventListener("click", () => {
			delete personalDrafts[kind];
			render();
		});
	}
}

function bindMemoryPanel(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-memory-view]")) {
		button.addEventListener("click", () => {
			memoryView = button.dataset.memoryView === "personal" ? "personal" : "project";
			personalConsentId = undefined;
			refreshMemoryPanel();
			render();
		});
	}
	if (memoryView === "personal") {
		bindPersonalMemoryPanel();
		return;
	}
	appRoot.querySelector("#reload-memory")?.addEventListener("click", () => void requestMemory());
	appRoot.querySelector("#add-project-memory")?.addEventListener("click", () => {
		if (!memory || !canSend() || memoryPending) return;
		memoryEditorOpen = true;
		render();
		appRoot.querySelector<HTMLElement>("#memory-draft")?.focus();
	});
	appRoot.querySelector("#export-project-memory")?.addEventListener("click", () => {
		if (!memory?.entries.length) return;
		const markdown =
			["# 项目记忆", ...memory.entries.map(entry => `- ${entry.text.replace(/\r?\n/g, "\n  ")}`)].join("\n\n") +
			"\n";
		const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = "MEMORY.md";
		link.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	});
	const modeSelect = appRoot.querySelector<HTMLSelectElement>("#memory-mode");
	modeSelect?.addEventListener("change", () => {
		const mode = PROJECT_MEMORY_MODES.find(value => value === modeSelect.value);
		if (mode) void requestMemory({ type: "setMode", mode });
	});
	appRoot.querySelector("#memory-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const text = memoryDraft.trim();
		if (text)
			void requestMemory(memoryEditingId ? { type: "edit", id: memoryEditingId, text } : { type: "save", text });
	});
	appRoot.querySelector("#cancel-memory-edit")?.addEventListener("click", () => {
		memoryDraft = "";
		memoryEditingId = undefined;
		memoryEditorOpen = false;
		render();
		appRoot.querySelector<HTMLElement>("#add-project-memory")?.focus({ preventScroll: true });
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-memory-action]")) {
		button.addEventListener("click", () => {
			const { memoryId: id, memoryAction: action } = button.dataset;
			if (!id) return;
			if (action === "edit") {
				const entry = memory?.entries.find(item => item.id === id);
				if (!entry) return;
				memoryDraft = entry.text;
				memoryEditingId = id;
				render();
				appRoot.querySelector<HTMLElement>("#memory-draft")?.focus();
			} else if (action === "approve" || action === "reject" || action === "forget") {
				if (action === "forget" && !window.confirm("移除这条项目记忆？")) return;
				void requestMemory({ type: action, id });
			}
		});
	}
}

async function terminalAction(kind: "run" | "input" | "resume" | "editor", jobId?: string): Promise<void> {
	const view = terminalView;
	const runtime = state.runtime;
	if (!runtime || !canSend() || switchingSession || view.pending) return;
	const { scope: target, terminalRevision, permissions } = runtime;
	let request: Record<string, unknown>;
	if (kind === "run") {
		const cwd = state.cwd;
		if (!cwd || terminalRevision === undefined || terminalStartBlocked()) return;
		const command = view.command?.trim();
		if (!command) return pushNotice("warning", "请输入要运行的命令。");
		if (view.confirm?.command !== command || !matchesTerminalReview(view.confirm, state)) {
			view.confirm = { target, command, cwd, permissions, terminalRevision };
			render();
			return;
		}
		request = { type: "terminal.run", ...view.confirm, confirmed: true };
		view.confirm = undefined;
	} else if (kind === "editor") {
		request = { type: "files.openRoot", target: { kind: "workspace", projectId: target.projectId } };
	} else {
		const job = runtime.jobs.find(item => item.id === jobId);
		if (
			!job ||
			terminalRevision === undefined ||
			terminalInputState(runtime, job) !== (kind === "input" ? "ready" : "confirm")
		)
			return;
		request =
			kind === "input"
				? { type: "terminal.input", target, jobId: job.id, terminalRevision, line: view.lines?.get(job.id) ?? "" }
				: { type: "terminal.resumeInput", target, jobId: job.id, terminalRevision, confirmed: true };
	}
	view.pending = true;
	render();
	const result = await awaitCommand(manualCommand(request), 120000);
	if (view !== terminalView) return;
	view.pending = false;
	if (!result?.ok) pushNotice("warning", result?.message ?? "未收到回执，请先检查命令列表，避免重复执行。");
	else if (kind === "run" && typeof result.data?.jobId === "string") {
		view.command = "";
		if (activePanel === "jobs") return readJobLog(result.data.jobId);
		pushNotice("info", "命令已启动，在终端中查看进度。");
	} else if (kind === "input" && jobId) {
		view.lines?.delete(jobId);
		if (activePanel === "jobs" && jobLog?.id === jobId) return readJobLog(jobId);
	}
	render();
}

function bindTerminal(): void {
	if (activePanel !== "jobs" || !canSend()) return;
	const view = terminalView;
	const job = state.runtime?.jobs.find(item => item.id === jobLog?.id);
	const command = document.querySelector<HTMLTextAreaElement>("#terminal-command");
	command?.addEventListener("input", () => {
		view.command = command.value;
		if (view.confirm) {
			view.confirm = undefined;
			render();
		}
	});
	document.getElementById("terminal-run")?.addEventListener("click", () => void terminalAction("run"));
	document.getElementById("open-project-editor")?.addEventListener("click", () => void terminalAction("editor"));
	const preview = (text: string, selector: string) => {
		if (!previewLocalPage(text, () => restoreDialogOpener(selector)))
			pushNotice("warning", "仅支持带端口的 localhost 或 127.0.0.1 开发地址。");
	};
	const url = document.querySelector<HTMLInputElement>("#local-address");
	url?.addEventListener("input", () => {
		view.url = url.value;
	});
	document.getElementById("preview-url")?.addEventListener("click", () => preview(url?.value ?? "", "#preview-url"));
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-local-preview]"))
		button.addEventListener("click", () => {
			const address = button.dataset.localPreview!;
			preview(address, `[data-local-preview="${CSS.escape(address)}"]`);
		});
	if (!job) return;
	document.getElementById("use-command")?.addEventListener("click", () => {
		if (view.command && view.command !== job.command && !window.confirm("替换尚未运行的命令？")) return;
		view.command = job.command;
		view.confirm = undefined;
		render();
		document.getElementById("terminal-command")?.focus();
	});
	document.getElementById("copy-command")?.addEventListener("click", async () => {
		const copied = await copyText(job.command);
		pushNotice(copied ? "info" : "warning", copied ? "已复制命令。" : "复制失败，请手动选择命令。");
	});
	const line = document.querySelector<HTMLInputElement>("#terminal-input");
	line?.addEventListener("input", () => {
		(view.lines ??= new Map()).set(job.id, line.value);
	});
	line?.addEventListener("keydown", event => {
		if (event.key === "Enter" && !event.isComposing && !event.repeat) {
			event.preventDefault();
			void terminalAction("input", job.id);
		}
	});
	document.getElementById("terminal-send")?.addEventListener("click", () => void terminalAction("input", job.id));
	document
		.getElementById("terminal-resume-input")
		?.addEventListener("click", () => void terminalAction("resume", job.id));
	const excerpt = document.querySelector<HTMLTextAreaElement>("#log-excerpt");
	excerpt?.addEventListener("input", () => {
		(view.excerpts ??= new Map()).set(job.id, excerpt.value);
	});
	const select = document.getElementById("select-log");
	select?.addEventListener("mousedown", event => event.preventDefault());
	select?.addEventListener("click", () => {
		const selection = window.getSelection();
		const output = document.getElementById("terminal-output");
		if (
			!selection ||
			!output?.contains(selection.anchorNode) ||
			!output.contains(selection.focusNode) ||
			!selection.toString().trim() ||
			!excerpt
		)
			return pushNotice("info", "请先在命令输出里选中要反馈的内容。");
		excerpt.value = selection.toString().slice(0, 8000);
		(view.excerpts ??= new Map()).set(job.id, excerpt.value);
		excerpt.focus();
	});
	document.getElementById("insert-log")?.addEventListener("click", () => {
		const access = mainDraftEdit();
		if (!access.allowed) return pushMainDraftBlocked(access);
		if (!excerpt?.value.trim()) return;
		const text = (draft ? draft + "\n\n" : "") + quoteReference("命令输出", excerpt.value).literal;
		if (text.length > MAX_CHAT_MESSAGE_CHARS) return pushNotice("warning", "草稿过长，请缩短反馈片段。");
		draft = text;
		draftDirty = true;
		scheduleDraftSave();
		closePanel();
		document.getElementById("draft")?.focus();
	});
}

// Poll only the open terminal. A response for another panel, job or
// session must never replace typed input or pull the user back to the log.
function jobRunning(id: string): boolean {
	return state.runtime?.jobs.some(item => item.id === id && item.status === "running") ?? false;
}

function watchJobOutput(log: NonNullable<typeof jobLog>, cursor: number, wasRunning: boolean): void {
	// If the job finished during a request, fetch its last output once more.
	if (!wasRunning && !jobRunning(log.id)) return;
	const open = () => jobLog === log && activePanel === "jobs" && canSend();
	setTimeout(async () => {
		const projectId = state.projectId;
		if (!projectId || !open()) return;
		const running = jobRunning(log.id);
		const result = await awaitCommand(
			manualCommand({ type: "jobs.output", target: { kind: "workspace", projectId }, jobId: log.id, cursor }),
		);
		if (!open()) return;
		const next = result?.data?.cursor;
		if (!result?.ok || typeof next !== "number" || next < cursor) {
			log.error = result?.message ?? "自动刷新已暂停，请手动刷新。";
			render();
			return;
		}
		const delta = String(result.data?.text ?? "");
		if (delta || result.data?.truncated) {
			const combined = (result.data?.truncated ? "" : (log.text ?? "")) + delta;
			log.text = combined.slice(-256000);
			log.truncated = log.truncated || !!result.data?.truncated || combined.length > 256000;
			const output = document.getElementById("terminal-output");
			if (output) {
				const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 20;
				output.textContent = log.text || "暂无输出";
				if (follow) output.scrollTop = output.scrollHeight;
			}
			const excerpt = document.querySelector<HTMLTextAreaElement>("#log-excerpt");
			if (excerpt && document.activeElement !== excerpt && !terminalView.excerpts?.has(log.id))
				excerpt.value = log.text.slice(-2000);
			if (!excerpt || log.truncated || /https?:\/\//i.test(delta)) render();
		}
		watchJobOutput(log, next, running);
	}, 900);
}

async function readJobLog(id: string, opener = `job-log-${id}`): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend()) return;
	const running = jobRunning(id);
	const previous = jobLog?.id === id ? jobLog : undefined;
	const reading = { id, text: previous?.text, truncated: previous?.truncated, loading: true };
	jobLog = reading;
	closePreviewForPanel();
	if (activePanel !== "jobs") panelOpener = opener;
	activePanel = "jobs";
	render();
	const result = await awaitCommand(
		manualCommand({ type: "jobs.output", target: { kind: "workspace", projectId }, jobId: id }),
	);
	if (jobLog !== reading || activePanel !== "jobs") return;
	jobLog = result?.ok
		? { id, loading: false, text: String(result.data?.text ?? ""), truncated: result.data?.truncated === true }
		: { ...reading, loading: false, error: result?.message ?? "日志读取未完成，请重试。" };
	if (result?.ok && typeof result.data?.cursor === "number") watchJobOutput(jobLog, result.data.cursor, running);
	render();
}

async function stopJob(id: string): Promise<void> {
	const projectId = state.projectId;
	if (!projectId || !canSend() || stoppingJobs.has(id)) return;
	stoppingJobs.add(id);
	render();
	const result = await awaitCommand(
		manualCommand({ type: "jobs.stop", target: { kind: "workspace", projectId }, jobId: id }),
	);
	if (!stoppingJobs.delete(id)) return;
	if (!result?.ok) {
		if (!result) pushNotice("warning", "停止结果未确认，请检查后台任务状态。");
		else render();
		return;
	}
	if (activePanel === "jobs" && jobLog?.id === id) await readJobLog(id);
	else render();
}

/** Identity that owns every trace list/detail/compare view. */
function traceScopeKey(value: WorkbenchState): string {
	const scope = value.runtime?.scope;
	return JSON.stringify([
		value.projectId ?? "",
		value.epoch ?? "",
		scope?.projectId ?? "",
		scope?.presetId ?? "",
		scope?.sessionId ?? "",
		scope?.generation ?? 0,
	]);
}

/**
 * Drops all trace projections and invalidates in-flight reads. Trace records
 * are session-local: keeping A's detail, compare result or selection after a
 * project/preset/session/generation/epoch switch would show another session's
 * request bodies.
 */
function resetTraceScope(): void {
	traceScopeToken++;
	traceList = [];
	traceDetail = undefined;
	traceCompareResult = undefined;
	compareSelection = [];
	traceListLoading = false;
	traceTogglePending = undefined;
	traceConsent = false;
	traceListRequest++;
	traceDetailRequest++;
	traceCompareRequest++;
}

async function setTraceToggle(enabled: boolean): Promise<void> {
	if (!state.runtime || traceTogglePending) return;
	if (!canSend()) {
		pushNotice("warning", "只读窗口不能修改轨迹记录；请先接管控制。");
		render();
		return;
	}
	if (enabled === state.resourcesEnabled) {
		traceConsent = false;
		render();
		return;
	}
	const token = traceScopeToken;
	const target = state.runtime.scope;
	traceConsent = false;
	traceTogglePending = { enabled };
	render();
	const command = manualCommand({ type: "traces.setEnabled", target, enabled }, "traces-");
	if (!send(command)) {
		traceTogglePending = undefined;
		render();
		return;
	}
	const result = await awaitCommand(command, 15_000);
	// A project/session/epoch switch invalidates both this reply and its notice.
	if (token !== traceScopeToken) return;
	traceTogglePending = undefined;
	if (!result) {
		pushNotice("warning", "轨迹开关结果未确认；请重新连接后核对实际状态。");
		render();
		return;
	}
	if (!result.ok) {
		pushNotice("error", `轨迹开关未改变：${result.message ?? "工作进程拒绝了这次切换"}`);
		render();
		return;
	}
	const ack = (result.data as { traces?: { enabled?: boolean; warning?: string } } | undefined)?.traces;
	if (typeof ack?.enabled === "boolean") state = { ...state, resourcesEnabled: ack.enabled };
	if (ack?.warning) pushNotice("warning", ack.warning);
	else if (ack?.enabled) pushNotice("success", "已开始记录请求轨迹（仅本机）。");
	else pushNotice("info", "已停止记录；已有轨迹仍保留在本机。");
	render();
}

async function loadTraces(): Promise<void> {
	if (!state.projectId || !canSend()) return;
	const token = traceScopeToken;
	const request = ++traceListRequest;
	const projectId = state.projectId;
	// A list refresh describes the new list; showing an old detail/compare from
	// a record that may no longer exist would misattribute request bodies.
	traceDetail = undefined;
	traceCompareResult = undefined;
	compareSelection = [];
	traceDetailRequest++;
	traceCompareRequest++;
	traceListLoading = true;
	render();
	const result = await awaitCommand(
		manualCommand({ type: "traces.list", target: { kind: "workspace", projectId } }, "traces-"),
	);
	if (token !== traceScopeToken || request !== traceListRequest) return;
	traceListLoading = false;
	if (result?.ok) traceList = (result.data as { traces?: TraceSummaryWire[] }).traces ?? [];
	else if (result) pushNotice("error", result.message ?? "轨迹读取失败");
	render();
}

async function openTrace(id: string): Promise<void> {
	if (!state.projectId || !canSend()) return;
	const token = traceScopeToken;
	const request = ++traceDetailRequest;
	const projectId = state.projectId;
	const result = await awaitCommand(
		manualCommand(
			{ type: "traces.read", target: { kind: "workspace", projectId }, traceId: id },
			"traces-",
		),
	);
	if (token !== traceScopeToken || request !== traceDetailRequest) return;
	if (result?.ok) {
		traceDetail = (result.data as { trace?: TraceDetailWire }).trace;
	} else {
		// Never leave A's body visible after a failed attempt to open B.
		traceDetail = undefined;
		if (result) pushNotice("error", result.message ?? "轨迹读取失败");
		else pushNotice("warning", "轨迹读取结果未确认；已清空旧详情。");
	}
	render();
}

async function compareTraces(): Promise<void> {
	if (!state.projectId || !canSend() || compareSelection.length !== 2) return;
	const token = traceScopeToken;
	const request = ++traceCompareRequest;
	const projectId = state.projectId;
	const selection = [...compareSelection];
	const [left, right] = selection;
	const result = await awaitCommand(
		manualCommand(
			{
				type: "traces.compare",
				target: { kind: "workspace", projectId },
				left: left ?? "",
				right: right ?? "",
			},
			"traces-",
		),
	);
	if (token !== traceScopeToken || request !== traceCompareRequest) return;
	if (compareSelection.length !== 2 || compareSelection.some((id, index) => id !== selection[index])) return;
	if (result?.ok) traceCompareResult = (result.data as { comparison?: TraceCompareWire }).comparison;
	else if (result) pushNotice("error", result.message ?? "轨迹对比失败");
	render();
}

function sideChatScopeKey(): string | undefined {
	if (!state.session) return;
	return JSON.stringify([state.projectId, state.session.presetId, state.session.sessionId]);
}

function sideChatKey(channelId = sideChannelId): string | undefined {
	const scope = sideChatScopeKey();
	return scope ? JSON.stringify([scope, channelId]) : undefined;
}

function sideChatView(channelId = sideChannelId): SideChatView | undefined {
	const key = sideChatKey(channelId);
	if (!key) return;
	let view = sideChats.get(key);
	if (!view) {
		view = { draft: "", items: [] };
		sideChats.set(key, view);
	}
	return view;
}

/** The generation/epoch the visible history was read for; a change re-reads it. */
function sideHistoryKey(): string | undefined {
	const key = sideChatKey();
	const scope = state.runtime?.scope;
	if (!key || !scope) return;
	return JSON.stringify([key, scope.generation, state.epoch]);
}

/**
 * Groups with persisted turns in this session, plus the current label even
 * when it has none yet. Never includes another session's groups.
 */
function sideGroupList(): SideChatGroupWire[] {
	const groups = sideGroupsScope === sideChatScopeKey() ? sideGroups : [];
	return groups.some(group => group.channelId === sideChannelId)
		? groups
		: [{ channelId: sideChannelId, records: 0, lastAt: 0 }, ...groups];
}

/** Replaces visible turns with the persisted records the next ask will replay. */
function applySideHistory(view: SideChatView, history: SideChatHistoryWire): void {
	view.records = history.records;
	const excludedRecords = Math.min(history.excludedRecords ?? 0, history.records.length);
	view.excludedRecords = excludedRecords;
	view.historyState = "ready";
	// A corrupt record file degrades to an empty list; keep that warning visible
	// instead of claiming the context is empty by design.
	view.historyError = history.warning;
	sideGroupsScope = sideChatScopeKey();
	sideGroups = history.groups;
	const work = view.items.filter(item => item.role === "work");
	view.items = [
		...history.records.flatMap((record, index) => {
			const historyOnly = index < excludedRecords;
			return [
				{ role: "user" as const, text: record.prompt, historyOnly },
				{ role: "assistant" as const, text: record.replyText, historyOnly },
			] satisfies SideChatItem[];
		}),
		...work,
	];
}

async function readSideHistory(view: SideChatView, key: string): Promise<void> {
	const scope = state.runtime?.scope;
	if (!scope) return;
	const channelId = sideChannelId;
	const request = ++sideHistoryRequest;
	const token = view.historyToken ?? 0;
	view.historyState = "loading";
	// Paint the waiting state even when this read was started from render.
	void Promise.resolve().then(() => render());
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.history", target: scope, channelId }, "sidechat-"),
	);
	if (
		request !== sideHistoryRequest ||
		(view.historyToken ?? 0) !== token ||
		view !== sideChatView(channelId) ||
		sideHistoryKey() !== key
	) {
		// A late reply belongs to a scope that is no longer on screen. Clearing
		// the loading flag lets the next render read the current group.
		if (view.historyState === "loading") view.historyState = undefined;
		return;
	}
	if (!result?.ok) {
		view.historyState = "failed";
		view.historyError = result?.message ?? "聊天历史未确认；屏幕内容可能不是模型将收到的上下文。";
		render();
		return;
	}
	const history = (result.data as { sidechatHistory?: SideChatHistoryWire } | undefined)?.sidechatHistory;
	if (!history) {
		view.historyState = "failed";
		view.historyError = "聊天历史未确认；屏幕内容可能不是模型将收到的上下文。";
		render();
		return;
	}
	applySideHistory(view, history);
	render();
}

/** Driven from render: opening the panel, reload, switch or reconnect re-reads. */
function syncSideHistoryPoll(): void {
	if (activePanel !== "sidechat" || !canRead() || switchingSession || sideRequest) return;
	const view = sideChatView();
	if (!view || view.historyState === "loading") return;
	const key = sideHistoryKey();
	if (!key || view.historyKey === key) return;
	view.historyKey = key;
	void readSideHistory(view, key);
}

async function setSideContext(includeHistory: boolean): Promise<void> {
	const view = sideChatView();
	const scope = state.runtime?.scope;
	if (!view || !scope || !canSend() || switchingSession || sideRequest || view.contextPending) return;
	if (view.historyState === "loading") return;
	const records = view.records?.length ?? 0;
	const excluded = view.excludedRecords ?? 0;
	if (view.historyState === "ready") {
		if (includeHistory && excluded === 0) return;
		if (!includeHistory && records > 0 && excluded === records) return;
	}
	// Invalidate an older history read and any response that predates this
	// decision, so it cannot overwrite the new context state.
	view.historyToken = (view.historyToken ?? 0) + 1;
	view.contextPending = true;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "sidechat.context", target: scope, channelId: sideChannelId, includeHistory },
			"sidechat-",
		),
	);
	view.contextPending = false;
	const history = result?.ok
		? (result.data as { sidechatHistory?: SideChatHistoryWire } | undefined)?.sidechatHistory
		: undefined;
	if (history) applySideHistory(view, history);
	else {
		view.historyState = "failed";
		view.historyError = result?.message ?? "上下文设置未确认；下一次提问仍按原设置。";
	}
	render();
}

function updateSideWork(view: SideChatView, channelId: string, work: SideChatWorkWire): boolean {
	if (work.channelId !== channelId || !Object.hasOwn(sideWorkLabels, work.status)) return false;
	const entry = view.items.find(item => item.role === "work" && item.work.id === work.id);
	if (!entry) {
		view.items.push({ role: "work", work });
		return true;
	}
	if (entry.role !== "work") return false;
	const previous = entry.work;
	if (previous.status !== "queued" && previous.status !== "running") return false;
	if (previous.status === "running" && work.status === "queued") return false;
	if (previous.status === work.status && previous.replyText === work.replyText) return false;
	entry.work = work;
	return true;
}

function resetSideWorkPoll(): void {
	if (sidePoll?.timer !== undefined) clearTimeout(sidePoll.timer);
	sidePoll = undefined;
}

function syncSideWorkPoll(): void {
	const scope = state.runtime?.scope;
	if (activePanel !== "sidechat" || !scope || !canSend() || switchingSession) {
		resetSideWorkPoll();
		return;
	}
	const view = sideChatView();
	if (!view) return;
	const key = JSON.stringify([state.epoch, scope.generation, sideChatKey()]);
	const firstRead = sidePoll?.key !== key;
	if (firstRead) {
		resetSideWorkPoll();
		sidePoll = { key, scope, channelId: sideChannelId, view };
	}
	const poll = sidePoll;
	if (!poll || poll.reading || poll.timer !== undefined) return;
	const pending = view.items.some(
		item => item.role === "work" && (item.work.status === "queued" || item.work.status === "running"),
	);
	if (firstRead || pending) {
		poll.timer = setTimeout(() => void readSideWork(poll), firstRead ? 0 : 1_200);
	}
}

async function readSideWork(poll: SideChatPoll): Promise<void> {
	poll.timer = undefined;
	if (sidePoll !== poll || !canSend()) return;
	poll.reading = true;
	const soulWrite = poll.view.soulWrite;
	const savingSoul = soulWrite?.pending;
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.work", target: poll.scope, channelId: poll.channelId }, "sidechat-"),
	);
	if (sidePoll !== poll) return;
	poll.reading = false;
	const works = result?.ok
		? (result.data as { sidechatWork?: SideChatWorkWire[] } | undefined)?.sidechatWork
		: undefined;
	let changed = false;
	const soul = result?.ok ? result.data?.sidechatSoul : undefined;
	if (!savingSoul && poll.view.soulWrite === soulWrite && isChatSoul(soul) && poll.view.soul !== soul) {
		poll.view.soul = soul;
		changed = true;
	}
	for (const work of works ?? []) {
		if (updateSideWork(poll.view, poll.channelId, work)) changed = true;
	}
	if (changed) render();
	else syncSideWorkPoll();
}

async function setSideSoul(soul: string): Promise<void> {
	const view = sideChatView();
	const scope = state.runtime?.scope;
	if (!isChatSoul(soul) || !view?.soul || !scope || !canSend() || switchingSession || sideRequest) return;
	if (view.soul === soul || view.soulWrite?.pending) return;
	const write = { pending: true };
	view.soulWrite = write;
	view.soulError = undefined;
	render();
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.soul.set", target: scope, channelId: sideChannelId, soul }, "sidechat-"),
	);
	write.pending = false;
	const saved = result?.ok ? result.data?.sidechatSoul : undefined;
	if (isChatSoul(saved)) view.soul = saved;
	else {
		view.soulError = result?.message ?? "说话风格未确认，请重试。";
		if (sidePoll?.view === view) resetSideWorkPoll();
	}
	render();
}

async function sendSideChat(text: string): Promise<void> {
	const view = sideChatView();
	const scope = state.runtime?.scope;
	if (
		!view ||
		!scope ||
		!canSend() ||
		switchingSession ||
		!text.trim() ||
		sideRequest ||
		view.soulWrite?.pending ||
		view.historyState === "loading"
	)
		return;
	const original = view.draft;
	// Sending changes the group's visible/model context. Invalidate an older
	// history read so its response cannot overwrite this turn.
	view.historyToken = (view.historyToken ?? 0) + 1;
	const request = { scope, channelId: sideChannelId, view, stopping: false };
	const allowDispatch = view.allowDispatch === true;
	view.allowDispatch = false;
	sideRequest = request;
	view.error = undefined;
	render();
	const result = await awaitCommand(
		manualCommand(
			{ type: "sidechat.submit", target: scope, channelId: request.channelId, prompt: text, allowDispatch },
			"sidechat-",
		),
		120_000,
	);
	if (sideRequest !== request) return;
	sideRequest = undefined;
	const reply = result?.ok ? (result.data as { sidechat?: SideChatReplyWire } | undefined)?.sidechat : undefined;
	if (reply) {
		view.items.push({ role: "user", text }, { role: "assistant", text: reply.replyText });
		if (reply.work) updateSideWork(view, request.channelId, reply.work);
		// Keep the visible records in sync with what the server just persisted;
		// the next submit replays exactly these turns.
		view.records = [
			...(view.records ?? []),
			{ channelId: request.channelId, prompt: text, replyText: reply.replyText, at: reply.at },
		];
		if (sideGroupsScope === sideChatScopeKey()) {
			const group = sideGroups.find(item => item.channelId === request.channelId);
			if (group) {
				group.records++;
				group.lastAt = Math.max(group.lastAt, reply.at);
			} else sideGroups = [{ channelId: request.channelId, records: 1, lastAt: reply.at }, ...sideGroups];
		}
		if (view.draft === original) view.draft = "";
	} else {
		view.error = result?.message ?? "聊天结果未确认，原文已保留。";
		if (!result && sidePoll?.view === view) resetSideWorkPoll();
	}
	render();
}

async function stopSideChat(): Promise<void> {
	const request = sideRequest;
	if (!request || request.stopping || !canSend()) return;
	request.stopping = true;
	render();
	const result = await awaitCommand(
		manualCommand({ type: "sidechat.stop", target: request.scope, channelId: request.channelId }, "sidechat-"),
	);
	if (sideRequest === request && !result?.ok) {
		request.stopping = false;
		request.view.error = result?.message ?? "停止结果未确认。";
	}
	render();
}

function insertSideChatReply(): void {
	const access = mainDraftEdit();
	if (!access.allowed) {
		pushMainDraftBlocked(
			access,
			access.reason === "readonly"
				? "只读窗口不能把侧聊回复插入主草稿；接管控制后重试。"
				: access.reason === "conflict"
					? "请先处理草稿冲突，再把侧聊回复插入主草稿。"
					: undefined,
		);
		return;
	}
	const last = sideChatView()?.items.findLast(item => item.role === "assistant");
	if (!last || last.role === "work") return;
	const start = Math.min(mainSelection?.[0] ?? draft.length, draft.length);
	const before = draft.slice(0, start);
	const insert = `${before && !/\s$/.test(before) ? "\n\n" : ""}${last.text}`;
	const after = draft.slice(start);
	draft = before + insert + (after && !/^\s/.test(after) ? "\n\n" : "") + after;
	draftDirty = true;
	scheduleDraftSave();
	activePanel = undefined;
	render();
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.focus();
	textarea?.setSelectionRange?.(start + insert.length, start + insert.length);
}

function transcriptOrigin(): TranscriptScrollOrigin | undefined {
	if (!state.session) return undefined;
	const transcript = appRoot.querySelector<HTMLElement>(".transcript");
	return {
		session: state.session,
		scrollTop: transcript?.scrollTop ?? 0,
		atBottom: transcript ? atTranscriptEnd(transcript) : true,
	};
}

function closeSearch(): void {
	searchOpen = false;
	searchSession = undefined;
	searchVersion++;
	searchRequest = undefined;
	searchResultQuery = undefined;
	searchLoading = false;
	searchIndex = -1;
	searchMoreJump = undefined;
	if (searchOrigin) pendingTranscriptRestore = searchOrigin;
	searchOrigin = undefined;
	liveSearchFocus = undefined;
	clearExpandedEntries();
	if (searchTimer) clearTimeout(searchTimer);
}

function findInSession(): void {
	if (!state.session || !canRead() || previewSession || activePanel || activeDrawer()) return;
	if (!sameSession(searchSession, state.session)) {
		searchSession = state.session;
		searchResult = undefined;
		searchResultQuery = undefined;
		searchError = undefined;
		searchIndex = -1;
	}
	searchOrigin ??= transcriptOrigin();
	searchOpen = true;
	if (searchQuery.trim() && !searchResult && !searchLoading) requestSearch();
	render();
	appRoot.querySelector<HTMLInputElement>("#conversation-search")?.focus();
}

function requestSearch(cursor?: string): void {
	// Search is a project-scoped read; it must work in a read-only window.
	if (!searchOpen || !state.projectId || !canRead()) return;
	const commandId = `navigation-${nextCommandId()}`;
	const query = searchQuery.trim();
	searchRequest = { id: commandId, more: cursor !== undefined, query };
	searchLoading = true;
	searchError = undefined;
	const command = {
		v: 1,
		commandId,
		controllerId,
		type: "sessions.search",
		target: { kind: "workspace", projectId: state.projectId },
		query,
		cursor,
		session: searchSession,
	} satisfies GuiCommand;
	void awaitCommand(command, 120_000).then(result => {
		if (!result && searchRequest?.id === commandId)
			handleResult({ commandId, ok: false, code: "timeout", message: "未收到搜索结果，请重试" });
	});
	render();
}

function updateSearch(value: string, session?: SessionKey): void {
	navigationVersion++;
	searchVersion++;
	searchRequest = undefined;
	searchResultQuery = undefined;
	searchLoading = false;
	searchIndex = -1;
	searchMoreJump = undefined;
	liveSearchFocus = undefined;
	if (searchTimer) clearTimeout(searchTimer);
	searchQuery = value;
	searchSession = session;
	previewCommand = undefined;
	searchResult = undefined;
	searchError = undefined;
	searchOpen = session !== undefined;
	if (session) searchOrigin ??= transcriptOrigin();
	if (value.trim()) {
		searchOpen = true;
		searchLoading = true;
		const version = searchVersion;
		searchTimer = setTimeout(() => {
			if (version !== searchVersion) return;
			if (!canRead()) {
				searchLoading = false;
				searchError = "连接尚未就绪，请重试";
				render();
			} else requestSearch();
		}, 250);
	}
	render();
}

function cancelTaskFragmentRead(): void {
	if (previewCommand?.returnToTask) previewCommand = undefined;
}

function closePreview(): void {
	navigationVersion++;
	if (previewSession) clearExpandedEntries(previewSession, "preview");
	previewCommand = undefined;
	previewSession = undefined;
	previewPage = undefined;
	previewTitle = undefined;
	taskReadingPosition = undefined;
	fragmentSelection = undefined;
	fragmentFeedback = undefined;
}

function openPreview(
	session: SessionKey,
	options: {
		match?: TranscriptMatch;
		recoveryCheck?: string;
		submitCheck?: string;
		sourceId?: string;
		title?: string;
		direction?: "older" | "newer";
		returnToTask?: TaskReadingPosition;
	} = {},
): void {
	// Reading another session is a workspace read: a read-only window may do
	// it for the current project, but it can never activate or continue one.
	if (!state.projectId || state.status !== "open" || !canRead()) return;
	if (!options.direction)
		previewOpener = searchOpen && searchSession ? "find-in-session" : document.activeElement?.id || previewOpener;
	navigationVersion++;
	const commandId = `navigation-${nextCommandId()}`;
	const cursor =
		options.direction === "older"
			? previewPage?.cursor
			: options.direction === "newer"
				? previewPage?.newerCursor
				: undefined;
	if (options.direction && (!cursor || previewCommand)) return;
	previewCommand = {
		id: commandId,
		projectId: state.projectId,
		direction: options.direction,
		session,
		recoveryCheck: options.recoveryCheck,
		submitCheck: options.submitCheck,
		title: options.title,
		returnToTask: options.returnToTask,
	};
	const command: GuiCommand = {
		v: 1,
		controllerId,
		commandId,
		type: "sessions.read",
		session,
		target: { kind: "workspace", projectId: state.projectId },
		cursor: cursor ?? undefined,
		match: options.match,
		sourceId: options.sourceId,
	};
	void awaitCommand(command, 120_000).then(result => {
		if (!result && previewCommand?.id === commandId)
			handleResult({ commandId, ok: false, code: "timeout", message: "读取原文超时，请重试" });
	});
	if (options.direction) render();
}

async function changeFragment(
	type: "attachFragment" | "detachFragment",
	taskId: string,
	session: SessionKey,
	sourceId: string,
): Promise<void> {
	if (projectWriteDisabled()) return;
	const projectId = state.projectId;
	const selection = fragmentSelection;
	fragmentBusy = true;
	fragmentFeedback = undefined;
	render();
	const result = await saveProject({ type, taskId, fragment: { session, sourceId } });
	if (state.projectId !== projectId) {
		fragmentBusy = false;
		render();
		return;
	}
	fragmentBusy = false;
	if (result?.ok) {
		if (fragmentSelection === selection) fragmentSelection = undefined;
		fragmentFeedback = { text: type === "attachFragment" ? "已添加到任务" : "已移除片段" };
	} else {
		fragmentFeedback = { text: result?.message ?? "未收到保存结果，请重新读取任务后再试", error: true };
	}
	render();
}

function taskFragment(button: HTMLButtonElement, taskId: string | undefined): ProjectFragmentWire | undefined {
	return state.project?.tasks.find(task => task.id === taskId)?.fragments?.[Number(button.dataset.fragmentIndex)];
}

function pausedSwitchBlocked(): boolean {
	return (
		!!pausedEditor ||
		!!state.runtime?.pausedCleanupPending ||
		!!state.runtime?.pausedMessages?.some(item => item.memoryOnly)
	);
}

function pausedSwitchNotice(): string {
	if (state.runtime?.pausedCleanupPending) return "正在重试清理已发送的暂停消息，完成后可切换。";
	if (pausedEditor)
		return pausedEditor.kind === "sent"
			? "请先发送或取消编辑最近请求，再切换。"
			: "请先保存或取消当前暂停消息的编辑，再切换。";
	const count = state.runtime?.pausedMessages?.filter(item => item.memoryOnly).length ?? 0;
	return `还有 ${count} 条已暂停消息尚未保存。请等待保存或选择「继续」「丢弃」，再切换会话、预设或工作区。`;
}

function presetSwitchBlocked(): boolean {
	const runtime = state.runtime;
	return !!(
		presetSwitchUnknown ||
		runtime?.reviewRunning ||
		submitPending ||
		modelChangePending ||
		sideRequest ||
		state.pending.length ||
		(runtime &&
			(runtime.status !== "idle" ||
				runtime.queuedMessages?.length ||
				pausedSwitchBlocked() ||
				runtime.goal?.status === "active" ||
				runtime.goal?.status === "budget-limited" ||
				runtime.jobs.some(job => job.status === "running")))
	);
}

/** Names the target and every condition that makes the switch non-trivial. */
function requestPresetSwitch(
	presetId: string,
	options: { key?: SessionKey; onSwitched?: () => void } = {},
): void {
	if (!presetId || presetId === state.session?.presetId) return;
	if (switchingSession) return;
	if (presetSwitchUnknown) {
		pushNotice("warning", "上一次切换结果未确认；先核对当前实际预设，再决定是否重试。");
		return;
	}
	const preset = state.presets.find(item => item.id === presetId);
	const risks = presetSwitchRisks(presetId);
	const review = {
		presetId,
		label: preset?.label || presetId,
		previousPresetId: state.session?.presetId,
		previousSessionId: state.session?.sessionId,
		...(options.key ? { targetSessionId: options.key.sessionId, key: options.key } : {}),
		permissions: state.runtime ? approvalModeLabel(state.runtime.permissions) : "未知",
		risks,
		...(options.onSwitched ? { onSwitched: options.onSwitched } : {}),
	};
	presetSwitchReview = review;
	render();
	if (risks.length) appRoot.querySelector<HTMLElement>("#preset-switch-cancel")?.focus({ preventScroll: true });
	else void startPresetSwitch(review);
}

async function startPresetSwitch(review: NonNullable<typeof presetSwitchReview>): Promise<void> {
	presetSwitchReview = undefined;
	const after = review.onSwitched
		? async (result: CommandResult | undefined) => {
				if (result?.ok) review.onSwitched?.();
			}
		: undefined;
	await switchSession(review.key, review.presetId, after);
}

/**
 * Every entry point that can cross presets (continue, preview activation, a
 * task's linked session) goes through the same review instead of silently
 * restarting the worker. Same-preset switches keep their direct path.
 */
function requestSessionSwitch(key: SessionKey, onSwitched?: () => void): void {
	if (previewSaves.has(draftStorageKey(mainDraftKey(key)))) {
		pushNotice("warning", "该会话的草稿正在保存，请稍后再切换。");
		return;
	}
	if (key.presetId === state.session?.presetId) {
		void switchSession(key).then(ok => {
			if (ok) onSwitched?.();
		});
		return;
	}
	requestPresetSwitch(key.presetId, { key, onSwitched });
}

/**
 * Asks the server for a fresh snapshot (cursor -1 forces the snapshot path)
 * so a timed-out switch can be compared with the actual worker state before
 * any retry. It never re-sends the activation command.
 */
function requestPresetSwitchReconcile(): void {
	if (!presetSwitchUnknown || presetSwitchChecking) return;
	if (!socket || socket.readyState !== WebSocket.OPEN) {
		pushNotice("warning", "连接尚未恢复；重新连接后会自动核对当前预设。");
		return;
	}
	presetSwitchChecking = true;
	render();
	try {
		socket.send(JSON.stringify({ type: "resume", cursor: -1, epoch: state.epoch }));
	} catch {
		presetSwitchChecking = false;
		pushNotice("warning", "未能请求状态核对；请重新连接后再试。");
		render();
	}
}

/** Settles an unconfirmed switch from a snapshot the server actually reported. */
function reconcilePresetSwitch(): void {
	const unknown = presetSwitchUnknown;
	if (!unknown) return;
	const actualPreset = state.session?.presetId ?? state.runtime?.scope.presetId;
	const actualSession = state.session?.sessionId;
	presetSwitchChecking = false;
	if (actualPreset === unknown.presetId) {
		presetSwitchUnknown = undefined;
		state = {
			...state,
			presetSwitch: {
				phase: "ready",
				presetId: unknown.presetId,
				...(unknown.previousPresetId ? { previousPresetId: unknown.previousPresetId } : {}),
				...(unknown.previousSessionId ? { previousSessionId: unknown.previousSessionId } : {}),
				...(actualSession ? { sessionId: actualSession } : {}),
				message: "已核对：目标预设已生效，不会再重复切换。",
			},
		};
	} else {
		presetSwitchUnknown = undefined;
		state = {
			...state,
			presetSwitch: {
				phase: "failed",
				presetId: unknown.presetId,
				...(unknown.previousPresetId ? { previousPresetId: unknown.previousPresetId } : {}),
				...(unknown.previousSessionId ? { previousSessionId: unknown.previousSessionId } : {}),
				message: `已核对：当前仍是「${actualPreset ?? "未知预设"}」，目标预设未生效，可以重新切换。`,
			},
		};
	}
	render();
}

async function switchSession(
	key?: SessionKey,
	preset?: string,
	afterSwitch?: (result: CommandResult | undefined) => Promise<void>,
	reviewTask?:{taskId:string;runId:string;expectedRevision:number},
): Promise<boolean | undefined> {
	if (switchingSession || !canSend() || submitPending || modelChangePending || composing) return;
	if (preset && presetSwitchUnknown) {
		pushNotice("warning", "上一次切换结果未确认；先核对当前实际预设，再决定是否重试。");
		return;
	}
	if (pausedSwitchBlocked()) {
		pushNotice("warning", pausedSwitchNotice());
		return;
	}
	const presetId = preset ?? (key && key.presetId !== state.session?.presetId ? key.presetId : undefined);
	const previous = presetId
		? { presetId: state.session?.presetId, sessionId: state.session?.sessionId }
		: undefined;
	const setPresetPhase = (
		phase: PresetSwitchProgressWire["phase"],
		message?: string,
		extra: Partial<PresetSwitchProgressWire> = {},
	): void => {
		if (!presetId) return;
		state = {
			...state,
			presetSwitch: {
				phase,
				presetId,
				...(previous?.presetId ? { previousPresetId: previous.presetId } : {}),
				...(previous?.sessionId ? { previousSessionId: previous.sessionId } : {}),
				...(message ? { message } : {}),
				...extra,
			},
		};
	};
	const blocked = () => (presetId ? presetSwitchBlocked() : isRunning(state));
	if (blocked()) {
		pushNotice("warning", "当前会话仍在运行。可先查看历史，回答结束后再切换。");
		return;
	}
	const version = ++navigationVersion;
	switchingSession = true;
	sessionSwitchTargetKey = key ? mainDraftKey(key) : undefined;
	if (presetId) setPresetPhase("saving");
	render();
	try {
		const saved = await flushDraft();
		if (version !== navigationVersion) return;
		if (!saved || !canSend()) {
			setPresetPhase("failed", "草稿尚未保存，仍在原会话。请保存后重试。");
			pushNotice("warning", "草稿尚未保存，仍在原会话。请保存后重试。");
			return;
		}
		if (blocked()) {
			setPresetPhase("failed", "当前会话仍在运行或等待处理，请结束后再切换。");
			pushNotice("warning", "当前会话仍在运行或等待处理，请结束后再切换。");
			return;
		}
		if (presetId) {
			setPresetPhase("preparing");
			render();
		}
		const command = presetId
			? presetSelectCommand(state, presetId, context(), key?.sessionId)
			: key
				? activateSessionCommand(state, key, context())
				: newSessionCommand(state, context());
		if (!command) return;
		if(reviewTask && command.type==="sessions.new")command.reviewTask=reviewTask;
		const result = await awaitCommand(command, presetId ? 260_000 : 120_000);
		if (afterSwitch) await afterSwitch(result);
		if (version !== navigationVersion && !presetId && !afterSwitch) return;
		if (presetId) {
			if (result?.ok) {
				// The server also emits a ready phase; this covers a client that saw
				// the result after the event window.
				if (state.presetSwitch?.phase !== "ready")
					setPresetPhase("ready", "预设已切换，已确认会话与界面。", {
						...(state.session?.presetId === presetId && state.session?.sessionId
							? { sessionId: state.session.sessionId }
							: {}),
					});
			} else if (!result) {
				presetSwitchUnknown = {
					...(previous?.presetId ? { previousPresetId: previous.presetId } : {}),
					...(previous?.sessionId ? { previousSessionId: previous.sessionId } : {}),
					presetId,
				};
				setPresetPhase("failed", "切换结果未确认；先核对当前实际预设，再决定是否重试。");
				pushNotice("warning", "切换结果未确认，请先核对当前预设和会话；核对前不会重复切换。");
			} else {
				setPresetPhase("failed", result.message ?? "切换失败，仍在原会话。");
				pushNotice("warning", result.message ?? "切换失败，仍在原会话。");
			}
		}
		if (result?.ok) {
			closePreview();
			closeSearch();
			sessionMenu = undefined;
			sessionForm = undefined;
			sidebarOpen = false;
		} else if (!presetId) {
			if (!result) {
				if (!afterSwitch) pushNotice("warning", "切换结果未确认，请检查当前会话。");
			} else if (!afterSwitch) {
				pushNotice("warning", result.message ?? "切换失败，仍在原会话。");
			}
		}
		return result?.ok;
	} finally {
		switchingSession = false;
		sessionSwitchTargetKey = undefined;
		render();
	}
}

function bindTaskReviews():void {
	const board=state.project;
	if(!board?.runs)return;
	const valid=()=>!projectWriteDisabled()&&state.projectId===board.projectId&&state.project?.revision===board.revision;
	for(const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-close-inspection]")){
		button.addEventListener("click",()=>{
			const reviewId=button.dataset.closeInspection;
			const row=board.tasks.find(item=>item.reviews?.at(-1)?.reviewId===reviewId);
			if(!row||!reviewId||!valid()||!window.confirm("将本轮独立复审记为未核对，保留受检版本和原会话。确认后可重新进行独立复审。"))return;
			void applyProject({type:"finishReview",taskId:row.id,reviewId,findings:[],verdict:"unknown"});
		});
	}
	for(const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-start-inspection]")){
		button.addEventListener("click",async()=>{
			const task=board.tasks.find(item=>item.id===button.dataset.startInspection);
			const run=board.runs?.find(item=>item.taskId===task?.id&&item.runId===button.dataset.originalRun);
			if(!task||!run||!valid()||!window.confirm("新开只读复审，禁用全部工具。\n原会话 "+run.session.presetId+"/"+run.session.sessionId+"\n受检执行 "+run.runId+"\n仅创建并关联会话。"))return;
			await switchSession(undefined,undefined,async result=>{
				if(!result?.ok){pushNotice("warning",result?.message??"会话建立结果未知，请先核对会话列表。");return;}
				reloadProject();
				pushNotice("info","已关联独立复审会话，回到任务核对说明后再发送。");
			},{taskId:task.id,runId:run.runId,expectedRevision:board.revision});
		});
	}
	for(const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-prepare-review]")){
		button.addEventListener("click",()=>{
			const task=board.tasks.find(item=>item.reviews?.some(review=>review.reviewId===button.dataset.prepareReview));
			const review=task?.reviews?.find(item=>item.reviewId===button.dataset.prepareReview);
			if(!task||!review||!valid())return;
			const open=()=>{enterTaskChat();prepareTaskDraft(task,review.reviewer);};
			if(sameSession(state.session,review.reviewer))open();
			else requestSessionSwitch(review.reviewer,open);
		});
	}
	for (const form of appRoot.querySelectorAll<HTMLFormElement>("[data-finish-review],[data-plan-rework]")){
		const reviewId=form.dataset.finishReview??form.dataset.planRework;
		const task=board.tasks.find(item=>item.reviews?.some(review=>review.reviewId===reviewId));
		const review=task?.reviews?.find(item=>item.reviewId===reviewId);
		if(!task||!review||!reviewId)continue;
		const add=form.querySelector<HTMLButtonElement>("[data-add-finding]");
		add?.addEventListener("click",()=>{
			const row=form.querySelector("template")?.content.cloneNode(true);
			if(row)add.before(row);
		});
		form.addEventListener("click",event=>{
			if(event.target instanceof HTMLElement&&event.target.closest("[data-remove-finding]"))event.target.closest("[data-finding]")?.remove();
		});
		form.addEventListener("submit",event=>{
			event.preventDefault();
			if(!valid()){pushNotice("warning","任务有变化，请刷新再核对。");return;}
			const data=new FormData(form);
			const taskId=task.id;
			if(form.dataset.finishReview){
				const findings=[...form.querySelectorAll<HTMLFieldSetElement>("[data-finding]")].map(row=>{
					const value=(name:string)=>row.querySelector<HTMLSelectElement|HTMLTextAreaElement>(`[name="${name}"]`)?.value.trim()??"";
					const kind=value("kind");
					return {id:crypto.randomUUID(),kind:kind==="new"?"new" as const:kind==="unknown"?"unknown" as const:"existing" as const,
						criterionIds:[...row.querySelectorAll<HTMLInputElement>("[name=criterion]:checked")].map(item=>item.value),
						scope:value("scope"),reproduction:value("reproduction"),expected:value("expected"),actual:value("actual"),evidence:value("evidence"),suggestion:value("suggestion")};
				});
				const verdict=data.get("verdict");
				if(verdict!=="unknown"&&verdict!=="changes"&&verdict!=="pass")return;
				void applyProject({type:"finishReview",taskId,reviewId,findings,verdict});
				return;
			}
			const findings=data.getAll("issue").map(String);
			const discoveries=[...form.querySelectorAll<HTMLSelectElement>("[data-discovery]")].map(el=>({
				findingId:el.dataset.discovery!,action:el.value==="include"?"include" as const:el.value==="separate"?"separate" as const:"pending" as const
			}));
			const selected=review.findings?.filter(item=>findings.includes(item.id)||discoveries.some(choice=>choice.findingId===item.id&&choice.action==="include"))??[];
			const separate=discoveries.filter(item=>item.action==="separate").length;
			const pending=(review.findings?.length??0)-selected.length-separate;
			if(!selected.length){pushNotice("warning","请先选择退回范围。");return;}
			const preview=selected.map(item=>item.scope+" · "+item.actual+" · "+item.suggestion).join("\n");
			if(!window.confirm("原实现会话 "+review.targetSession.presetId+"/"+review.targetSession.sessionId+"\n"+preview+"\n另立 "+separate+" 项，待定或未选 "+pending+" 项。确认后只保存范围，手动发送才会启动。"))return;
			void applyProject({type:"planRework",taskId,reviewId,selection:{findings,discoveries}});
		});
	}
}

function enterTaskChat(): void {
	closePreview();
	activePanel = undefined;
	render();
	appRoot.querySelector<HTMLTextAreaElement>("#draft")?.focus({ preventScroll: true });
}

async function openTaskSession(task: ProjectTaskWire): Promise<void> {
	if (task.stage === "done" || task.cancelled || task.archivedAt !== undefined || composing) return;
	const linked = implementationSession(task);
	const linkedSamePreset = linked?.presetId === state.session?.presetId;
	const reason = taskActionBlockReason({
		action: linked ? "continue" : "create",
		canRead: canRead(),
		canSend: canSend(),
		control: control === true,
		switchingSession,
		running: isRunning(state),
		presetBlocked: presetSwitchBlocked(),
		taskStartPending,
		linkedSamePreset,
		writeDisabled: projectWriteDisabled() !== "",
	});
	if (reason) {
		pushNotice("warning", reason);
		return;
	}
	if (linked) {
		// A linked task that never sent its first message still needs the
		// editable brief; an already-started task simply resumes its session.
		if (task.stage === "queued") prepareTaskDraft(task, linked);
		if (sameSession(linked, state.session)) enterTaskChat();
		else requestSessionSwitch(linked, enterTaskChat);
		return;
	}
	const projectId = state.projectId;
	const key = taskStartScopeKey(state.projectId, task.id);
	const retry = unlinkedTaskSessions.get(key);
	if (!projectId || task.waiting || task.stage === "review" || unclearTaskStarts.has(key)) return;
	if (projectWriteDisabled() || presetSwitchBlocked()) return;
	taskStartPending = true;
	projectFeedback = undefined;
	render();
	const link = async (session: SessionKey): Promise<boolean> => {
		unlinkedTaskSessions.set(key, session);
		if (state.projectId !== projectId) return false;
		const result = await saveProject({ type: "startSession", taskId: task.id, session });
		if (state.projectId !== projectId) return false;
		if (result?.ok) {
			unlinkedTaskSessions.delete(key);
			return true;
		}
		projectFeedback = {
			error: true,
			text: `会话已创建，但还没有关联任务。${result?.message ? " " + result.message : ""} 可以重试关联，不会另开一条。`,
		};
		return false;
	};
	try {
		if (retry) {
			if (await link(retry)) {
				prepareTaskDraft(task, retry);
				if (sameSession(retry, state.session)) enterTaskChat();
				else requestSessionSwitch(retry, enterTaskChat);
			}
			return;
		}
		let linkedNew = false;
		await switchSession(undefined, undefined, async result => {
			if (!result) {
				unclearTaskStarts.add(key);
				projectFeedback = {
					error: true,
					text: "创建结果未确认。请先检查会话列表，找到新会话后手动关联，避免重复创建。",
				};
				return;
			}
			if (!result.ok) {
				projectFeedback = { error: true, text: result.message ?? "未能创建会话，任务未变更。" };
				return;
			}
			const session = result.data?.session as SessionKey | undefined;
			if (!session?.presetId || !session.sessionId) {
				unclearTaskStarts.add(key);
				projectFeedback = { error: true, text: "未获得新会话编号。请在会话列表核对，再手动关联任务。" };
				return;
			}
			linkedNew = await link(session);
			if (linkedNew) prepareTaskDraft(task, session, { allowSwitching: true });
		});
		if (linkedNew) enterTaskChat();
	} finally {
		taskStartPending = false;
		render();
	}
}

function openSearchHitPreview(hit: SessionSearchHit): void {
	openPreview(hit.session, {
		title: hit.title,
		match: {
			entryId: hit.entryId,
			revision: hit.revision,
			query: searchQuery.trim(),
			...(hit.occurrence ? { occurrence: hit.occurrence } : {}),
		},
	});
}

/**
 * Moves to one loaded hit. A match still visible in the current transcript is
 * highlighted in place (keeping the draft and reading position); anything else
 * opens the read-only preview, which centers the requested occurrence even
 * when it lies beyond the first 8,000 characters.
 */
function activateSearchHit(index: number, keyboard = false): void {
	// In a narrow layout the preview is modal. Keep Enter within the active
	// surface and return focus to the input when we move to a visible match.
	const hit = searchResult?.hits[index];
	if (!hit) return;
	searchIndex = index;
	const live = sameSession(hit.session, state.session) && sameSession(searchSession, state.session);
	const wanted = hit.entryId ? normalizedEntryId(hit.entryId) : undefined;
	const colon = wanted?.indexOf(":");
	const suffix = colon !== undefined && colon >= 0 ? wanted!.slice(colon) : undefined;
	const stored = live
		? state.transcript.find(item => {
				const normalized = normalizedEntryId(item.id);
				if (wanted !== undefined && normalized === wanted) return true;
				// A live `m#` row and the persisted entry can share a source id even
				// when their transient ids (or block indexes) differ.
				return !!hit.sourceId && item.sourceId === hit.sourceId && !!suffix && normalized.endsWith(suffix);
			})
		: undefined;
	const entry = stored ? displayEntry(state.session, stored) : undefined;
	const start = hit.entryOffset;
	const length = hit.matchEnd - hit.matchStart;
	const shown = entry ? (entry.shownLength ?? entry.text.length) : 0;
	const matchedText = hit.snippet.slice(hit.matchStart, hit.matchEnd);
	const visibleMatch =
		entry && start !== undefined && start + length <= shown && entry.text.slice(start, start + length) === matchedText;
	if (entry && entry.role !== "tool" && start !== undefined && length > 0 && visibleMatch) {
		closePreview();
		liveSearchFocus = { entryId: entry.id, start, end: start + length };
		render();
		const article = appRoot.querySelector<HTMLElement>(`.transcript [data-entry-id="${CSS.escape(entry.id)}"]`);
		article?.scrollIntoView?.({ block: "center" });
		if (keyboard) document.getElementById("conversation-search")?.focus({ preventScroll: true });
		else article?.focus?.({ preventScroll: true });
		return;
	}
	liveSearchFocus = undefined;
	openSearchHitPreview(hit);
	if (keyboard) previewOpener = "conversation-search";
	render();
}

function navigateSearch(delta: number, keyboard = false): void {
	if (!searchSession || searchLoading) return;
	const hits = searchResult?.hits ?? [];
	if (!hits.length) {
		if (searchResult?.cursor) requestSearch(searchResult.cursor);
		return;
	}
	if (searchIndex < 0) {
		activateSearchHit(searchHitIndex(searchIndex, hits.length, delta), keyboard);
		return;
	}
	if (delta > 0 && searchIndex >= hits.length - 1 && searchResult?.cursor) {
		searchMoreJump = keyboard ? "keyboard" : "button";
		requestSearch(searchResult.cursor);
		return;
	}
	activateSearchHit(searchHitIndex(searchIndex, hits.length, delta), keyboard);
}

function openHit(hit: SessionSearchHit): void {
	const index = searchResult?.hits.indexOf(hit) ?? -1;
	if (index >= 0) activateSearchHit(index);
	else openSearchHitPreview(hit);
}

function rejectChangedEntry(): undefined {
	pushNotice("error", "消息内容已变化，请刷新后重试");
	return undefined;
}

async function requestEntrySlice(
	session: SessionKey,
	entry: TranscriptEntry,
	offset: number,
	projectId: string,
	current: () => boolean,
): Promise<TranscriptEntryText | undefined> {
	const result = await awaitCommand(
		manualCommand(
			{
				type: "sessions.entry",
				target: { kind: "workspace", projectId },
				session,
				entryId: entry.id,
				...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
				offset,
			},
			"entry-",
		),
		120_000,
	);
	const slice = result?.ok ? (result.data as { entry?: TranscriptEntryText } | undefined)?.entry : undefined;
	if (!current()) return undefined;
	if (!slice) {
		pushNotice("error", result?.message ?? "读取完整消息失败，请重试");
		return undefined;
	}
	if (
		slice.v !== 1 ||
		!slice.session ||
		slice.session.presetId !== session.presetId ||
		slice.session.sessionId !== session.sessionId ||
		slice.entryId !== entry.id ||
		!Number.isSafeInteger(slice.length) ||
		slice.length < 0 ||
		slice.offset !== offset ||
		typeof slice.text !== "string" ||
		typeof slice.revision !== "string" ||
		!slice.revision
	)
		return rejectChangedEntry();
	const textEnd = offset + slice.text.length;
	if (
		textEnd > slice.length ||
		(slice.nextOffset !== undefined
			? !Number.isSafeInteger(slice.nextOffset) ||
				slice.nextOffset <= offset ||
				slice.nextOffset > slice.length ||
				slice.nextOffset !== textEnd
			: textEnd !== slice.length)
	)
		return rejectChangedEntry();
	return slice;
}

/** Fetches consecutive bounded slices until the requested range is complete. */
async function fetchEntryText(
	session: SessionKey,
	entry: TranscriptEntry,
	start: number,
	current: () => boolean,
): Promise<{ offset: number; text: string; totalLength: number } | undefined> {
	const projectId = state.projectId;
	if (!projectId) return undefined;
	let offset = start;
	let text = "";
	let totalLength = entry.totalLength;
	let revision: string | undefined;
	for (let chunks = 0; ; chunks++) {
		const slice = await requestEntrySlice(session, entry, offset, projectId, current);
		if (!slice || !current()) return undefined;
		if (revision !== undefined && slice.revision !== revision) return rejectChangedEntry();
		if (totalLength !== undefined && slice.length !== totalLength) return rejectChangedEntry();
		revision = slice.revision;
		totalLength = slice.length;
		text += slice.text;
		if (slice.nextOffset === undefined) return { offset: start, text, totalLength };
		if (chunks >= 512) {
			pushNotice("error", "消息过长，未能加载完整内容");
			return undefined;
		}
		offset = slice.nextOffset;
	}
}

async function entryTextAction(
	action: "all" | "more" | "copy" | "export",
	session: SessionKey,
	entryId: string,
	surface: EntrySurface,
): Promise<void> {
	const projectId = state.projectId;
	const findEntry = () => {
		const preview = surface === "preview";
		if (state.projectId !== projectId || !sameSession(session, preview ? previewSession : state.session)) return;
		return (preview ? previewPage?.entries : state.transcript)?.find(item => item.id === entryId);
	};
	const entry = findEntry();
	if (!entry) return;
	const key = entryKey(session, entry.id, surface);
	const expanded = expandedEntries.get(key);
	if (expanded?.loading) return;
	if (action === "copy" || action === "export") {
		const read = { source: entry };
		if (surface === "main") liveTextReads.add(read);
		const current = () => (surface === "preview" || liveTextReads.has(read)) && findEntry() === read.source;
		try {
			const fetched =
				entry.truncated || expanded ? await fetchEntryText(session, entry, 0, current) : { text: entry.text };
			if (!fetched || !current()) return;
			if (action === "copy") {
				const copied = await copyText(fetched.text);
				if (!current()) return;
				pushNotice(
					copied ? "success" : "warning",
					copied ? "已复制完整消息。" : "浏览器未允许自动复制，请加载全文后手动选择。",
				);
			} else exportText(entry, fetched.text);
		} finally {
			liveTextReads.delete(read);
		}
		return;
	}
	const start =
		action === "all"
			? 0
			: expanded
				? expanded.offset + expanded.text.length
				: (entry.shownOffset ?? 0) + (entry.shownLength ?? entry.text.length);
	const initialText = action === "all" ? "" : expanded ? expanded.text : entryVisibleText(entry);
	const initialOffset = action === "all" ? 0 : expanded ? expanded.offset : (entry.shownOffset ?? 0);
	const previous = expanded;
	const pendingState: ExpandedEntryState = {
		source: entry,
		offset: initialOffset,
		text: initialText,
		totalLength: expanded?.totalLength ?? entry.totalLength ?? start + initialText.length,
		complete: false,
		loading: true,
	};
	expandedEntries.set(key, pendingState);
	render();
	const current = () => expandedEntries.get(key) === pendingState && findEntry() === pendingState.source;
	const fetched = await fetchEntryText(session, entry, start, current);
	if (expandedEntries.get(key) !== pendingState) return;
	if (!current()) {
		expandedEntries.delete(key);
		render();
		return;
	}
	if (!fetched) {
		// Revert only the request that still owns the row.
		if (previous) expandedEntries.set(key, { ...previous, source: pendingState.source });
		else expandedEntries.delete(key);
		render();
		return;
	}
	expandedEntries.set(key, {
		source: pendingState.source,
		offset: initialOffset,
		text: initialText + fetched.text,
		totalLength: fetched.totalLength,
		complete: true,
	});
	render();
}

async function copyText(text: string): Promise<boolean> {
	if (!navigator.clipboard?.writeText) return false;
	try {
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

function exportText(entry: TranscriptEntry, text: string): void {
	if (typeof URL.createObjectURL !== "function") {
		pushNotice("warning", "当前环境不支持导出，请使用复制全文。");
		return;
	}
	const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = `message-${entry.id.replace(/[^\w.-]+/g, "-")}.txt`;
	anchor.click();
	if (typeof URL.revokeObjectURL === "function") setTimeout(() => URL.revokeObjectURL(url), 0);
}

function selectSkill(index: number): void {
	const access = mainDraftEdit();
	if (!access.allowed) {
		if (access.reason === "task-choice")
			pushNotice("warning", "请先选择保留现有草稿还是改用任务说明，再选择技能。");
		else if (access.reason === "conflict") pushNotice("warning", "请先处理草稿冲突，再选择技能。");
		else pushMainDraftBlocked(access);
		return;
	}
	const option = currentSkills()[index];
	if (!option) return;
	const prefix = draft.slice(0, skillCursor);
	const rest = draft.slice(skillCursor).replace(/^\S*[ \t]*/, "");
	const completed = `${prefix.slice(0, prefix.indexOf("$"))}$${option.key} `;
	draft = completed + rest;
	skillHidden = true;
	skillExpanded = false;
	draftDirty = true;
	scheduleDraftSave();
	render();
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	textarea?.focus();
	textarea?.setSelectionRange(completed.length, completed.length);
}

function updateSkillCursor(textarea: HTMLTextAreaElement): void {
	skillCursor = textarea.selectionStart ?? textarea.value.length;
	referenceIndex = 0;
	referenceHidden = false;
	skillIndex = 0;
	skillHidden = false;
}

function bindSessionOrganization(): void {
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-manage-session]")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.managePreset!, sessionId: button.dataset.manageSession! };
			sessionMenu = sameSession(sessionMenu, key) ? undefined : key;
			sessionForm = undefined;
			render();
		});
	}
	for (const [selector, archived] of [
		["#show-recent-sessions", false],
		["#show-archived-sessions", true],
	] as const) {
		appRoot.querySelector(selector)?.addEventListener("click", () => {
			showArchivedSessions = archived;
			sessionMenu = undefined;
			sessionForm = undefined;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-session-action]")) {
		button.addEventListener("click", () => {
			const key = sessionMenu;
			if (!key || sessionOrganizationPending || !canSend()) return;
			const item = state.sessions.find(session => sameSession(session.key, key));
			switch (button.dataset.sessionAction) {
				case "continue":
					requestSessionSwitch(key);
					break;
				case "rename":
					renameSession(key);
					break;
				case "fork":
					void forkSession(key);
					break;
				case "pin":
					void organizeSession(key, { kind: "pin", pinned: !item?.pinned });
					break;
				case "archive":
					void organizeSession(key, { kind: "archive", archived: !item?.archived });
					break;
				case "delete":
					sessionForm = { kind: "delete" };
					render();
					appRoot.querySelector<HTMLElement>('[data-session-action="cancel"]')?.focus();
					break;
				case "confirm-delete":
					if (sessionForm?.kind === "delete") void organizeSession(key, { kind: "delete", confirmed: true });
					break;
				case "cancel":
					sessionForm = undefined;
					render();
					break;
			}
		});
	}
	const input = appRoot.querySelector<HTMLInputElement>("#session-title-input");
	const updateTitle = () => {
		if (input && sessionForm?.kind === "rename") sessionForm.title = input.value;
	};
	input?.addEventListener("input", updateTitle);
	input?.addEventListener("compositionstart", () => {
		composing = true;
	});
	input?.addEventListener("compositionend", () => {
		composing = false;
		updateTitle();
		if (renderPending) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#rename-session-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing || !sessionMenu || sessionForm?.kind !== "rename") return;
		const title = sessionForm.title.trim();
		if (title) void organizeSession(sessionMenu, { kind: "rename", title });
	});
}

function bind(): void {
	if (showGitDiff) bindGitInspection();
	bindSessionOrganization();
	appRoot.querySelector("#choose-workspace")?.addEventListener("click", () => {
		workspaceDirectoryView = undefined;
		workspaceFeedback = undefined;
		workspacePathInput = state.cwd ?? "";
		openWorkbenchPanel("workspaces", "choose-workspace");
		void browseWorkspace();
	});
	appRoot.querySelector<HTMLInputElement>("#workspace-path")?.addEventListener("input", event => {
		workspacePathInput = (event.currentTarget as HTMLInputElement).value;
	});
	appRoot.querySelector("#workspace-form")?.addEventListener("submit", event => {
		event.preventDefault();
		const path = workspacePathInput.trim();
		if (!path) return;
		const action = (event as SubmitEvent).submitter?.getAttribute("value");
		if (action === "browse") void browseWorkspace(path);
		else void switchWorkspace(path);
	});
	appRoot.querySelector("#settings-connections")?.addEventListener("click", () =>
		openConnections(
			sessionToken,
			() => controlToken,
			() => restoreDialogOpener("#settings-connections"),
		),
	);
	appRoot.querySelector("#settings-model")?.addEventListener("click", () => openModelPicker("settings-model"));
	appRoot.querySelector("#settings-add-provider")?.addEventListener("click", openProviderLoginDialog);
	appRoot.querySelector("#settings-refresh-accounts")?.addEventListener("click", () => void refreshModelAccounts());
	appRoot.querySelector("#settings-logout-provider")?.addEventListener("click", () => {
		const access = state.modelAccess;
		if (!access?.canSignOut || !controlToken || refreshPending) return;
		const catalog = state.models.find(model => model.key === access.key);
		accountConfirm = {
			busy: false,
			provider: access.provider,
			account: access.account,
			accounts: access.accounts,
			credentialCount: access.credentialCount,
			modelKey: access.key,
			title: catalog ? shortModelName(catalog) : access.modelId,
		};
		accountFeedback = undefined;
		render();
	});
	appRoot.querySelector("#account-logout-confirm")?.addEventListener("click", () => void performProviderLogout());
	appRoot.querySelector("#account-logout-cancel")?.addEventListener("click", () => {
		accountConfirm = undefined;
		accountFeedback = undefined;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-account-model]")) {
		button.addEventListener("click", () => {
			const key = button.dataset.accountModel;
			const model = state.models.find(candidate => candidate.key === key);
			if (model) void chooseModel(model);
		});
	}
	appRoot.querySelector("#reload-settings")?.addEventListener("click", () => void readOrSaveSettings());
	appRoot.querySelector("#settings-approval")?.addEventListener("change", event => {
		if (settingsDraft)
			settingsDraft.approval = (event.currentTarget as HTMLSelectElement).value === "auto" ? "auto" : "manual";
	});
	appRoot.querySelector("#settings-search-limit")?.addEventListener("input", event => {
		if (settingsDraft) settingsDraft.searchLimit = Number((event.currentTarget as HTMLInputElement).value);
	});
	appRoot.querySelector("#settings-answer-ui")?.addEventListener("change", event => {
		const value = (event.currentTarget as HTMLSelectElement).value;
		if (settingsDraft && (value === "plain" || value === "auto" || value === "rich")) settingsDraft.answerUi = value;
	});
	appRoot.querySelector("#settings-project-tasks")?.addEventListener("change", event => {
		if (settingsDraft) settingsDraft.projectTasks = (event.currentTarget as HTMLInputElement).checked;
	});
	appRoot.querySelector("#workbench-settings-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (settingsDraft) void readOrSaveSettings({ ...settingsDraft });
	});
	const filesSearch = appRoot.querySelector<HTMLInputElement>("#files-search");
	const filesJump = appRoot.querySelector<HTMLInputElement>("#files-jump");
	filesSearch?.addEventListener("input", () => {
		filesView.searchDraft = filesSearch.value;
	});
	filesJump?.addEventListener("input", () => {
		filesView.jumpDraft = filesJump.value;
	});
	for (const field of [filesSearch, filesJump]) {
		field?.addEventListener("compositionstart", () => {
			composing = true;
		});
		field?.addEventListener("compositionend", () => {
			composing = false;
			if (renderPending) {
				renderPending = false;
				render();
			}
		});
		field?.addEventListener("keydown", event => {
			// Enter that confirms an IME candidate belongs to the candidate window
			// and must not submit the filename search or path jump form.
			if (
				event.key === "Enter" &&
				(event.isComposing || composing || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229)
			)
				event.preventDefault();
		});
	}
	appRoot.querySelector("#files-search-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const query = filesSearch?.value ?? "";
		filesView.searchDraft = query;
		void fileAction("files.list", filesView.listing?.path, { query });
	});
	appRoot.querySelector("#files-search-clear")?.addEventListener("click", () => {
		filesView.searchDraft = "";
		void fileAction("files.list", filesView.listing?.path, { query: "" });
	});
	appRoot.querySelector("#files-jump-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const path = filesJump?.value ?? "";
		filesView.jumpDraft = path;
		void jumpToFile(path);
	});
	appRoot.querySelector("#reply-jump")?.addEventListener("click", jumpToReplyActivity);
	appRoot.querySelector("#running-jobs")?.addEventListener("click", () => {
		const job = runningJobs().at(-1);
		if (!job) return;
		void readJobLog(job.id, "running-jobs");
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#find-in-session")?.addEventListener("click", findInSession);
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-dismiss-notice]")) {
		button.addEventListener("click", () => {
			state = dismissNotice(state, button.dataset.dismissNotice!);
			render();
			appRoot.querySelector<HTMLElement>("#draft")?.focus({ preventScroll: true });
		});
	}
	appRoot.querySelector("#clear-notices")?.addEventListener("click", () => {
		state = clearVisibleNotices(state);
		render();
		appRoot.querySelector<HTMLElement>("#draft")?.focus({ preventScroll: true });
	});
	appRoot.querySelector(".notice-history")?.addEventListener("toggle", event => {
		noticeHistoryOpen = (event.currentTarget as HTMLDetailsElement).open;
	});
	appRoot.querySelector("#toggle-sidebar")?.addEventListener("click", () => {
		moreNavigationOpen = false;
		if (!narrowLayout?.matches) {
			closePreviewForPanel();
			if (activePanel) closePanel();
			appRoot
				.querySelector<HTMLElement>(".sidebar .session.active, .sidebar #new-session")
				?.focus({ preventScroll: true });
			return;
		}
		sidebarOpen = true;
		render();
	});
	appRoot.querySelector("#toggle-more-navigation")?.addEventListener("click", () => {
		moreNavigationOpen = !moreNavigationOpen;
		render();
		if (moreNavigationOpen)
			document.querySelector<HTMLElement>(".navigation-secondary button")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#theme-toggle")?.addEventListener("input", toggleTheme);
	appRoot.querySelector("#close-sidebar")?.addEventListener("click", closeSidebar);
	const transcript = appRoot.querySelector<HTMLElement>(".chat > .transcript");
	transcript?.addEventListener("scroll", () => {
		if (atTranscriptEnd(transcript)) updateNewMessages(false);
	});
	appRoot.querySelector("#latest-message")?.addEventListener("click", () => {
		if (transcript) transcript.scrollTop = transcript.scrollHeight;
		updateNewMessages(false);
	});
	bindTerminal();
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-output]"))
		button.addEventListener("click", () => {
			void readJobLog(button.dataset.jobOutput!);
			appRoot.querySelector<HTMLElement>("#back-to-job-logs")?.focus({ preventScroll: true });
		});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-job-stop]"))
		button.addEventListener("click", () => void stopJob(button.dataset.jobStop!));
	appRoot.querySelector("#refresh-job-log")?.addEventListener("click", () => {
		if (jobLog) void readJobLog(jobLog.id);
	});
	appRoot.querySelector("#back-to-job-logs")?.addEventListener("click", () => {
		const jobId = jobLog?.id;
		jobLog = undefined;
		render();
		document.getElementById(`job-log-${jobId}`)?.focus({ preventScroll: true });
	});
	const sideInput = appRoot.querySelector<HTMLTextAreaElement>("#side-input");
	const sideView = sideInput ? sideChatView() : undefined;
	if (sideInput) sideInput.value = sideView?.draft ?? "";
	for (const field of appRoot.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
		"#side-input, #memory-draft, [data-personal-draft], .interaction input.free-answer",
	)) {
		const save = () => {
			const kind = PERSONAL_MEMORY_KINDS.find(value => value === field.dataset.personalDraft);
			if (field.id === "memory-draft") memoryDraft = field.value;
			else if (kind && personalMemory)
				personalDrafts[kind] = {
					text: field.value,
					revision: personalDrafts[kind]?.revision ?? personalMemory[kind].revision,
				};
			else if (field.dataset.request) answerDrafts.set(field.dataset.request, field.value);
			else if (sideView) sideView.draft = field.value;
		};
		field.addEventListener("input", save);
		field.addEventListener("compositionstart", () => {
			composing = true;
		});
		field.addEventListener("compositionend", () => {
			composing = false;
			save();
			if (renderPending) {
				renderPending = false;
				render();
			}
		});
	}
	for (const search of appRoot.querySelectorAll<HTMLInputElement>("#session-search, #conversation-search")) {
		const session = search.id === "conversation-search" ? searchSession : undefined;
		const update = () => updateSearch(search.value, session);
		search.addEventListener("input", event => {
			if (!composing && !(event as InputEvent).isComposing) update();
		});
		search.addEventListener("compositionstart", () => {
			composing = true;
		});
		search.addEventListener("compositionend", () => {
			composing = false;
			renderPending = false;
			update();
		});
		search.addEventListener("keydown", event => {
			// IME candidate confirmation also emits Enter with keyCode 229 (or
			// isComposing); it must never start a navigation or a new search.
			if (event.isComposing || composing || event.keyCode === 229) return;
			if (event.key !== "Enter") return;
			event.preventDefault();
			if (!searchQuery.trim()) return;
			// A request is already in flight (initial search or loading more):
			// keep the visible "搜索中…" state instead of sending a duplicate.
			// A pending debounce timer has no request yet; Enter may run it once.
			if (searchLoading && searchRequest) return;
			const scoped = search.id === "conversation-search" && searchSession !== undefined;
			const action = scoped
				? searchEnterAction({
						query: searchQuery,
						lastQuery: searchResultQuery,
						hasResults: Boolean(searchResult?.hits.length || searchResult?.cursor),
						shift: event.shiftKey,
					})
				: "search";
			if (action === "search") {
				if (searchTimer) clearTimeout(searchTimer);
				navigationVersion++;
				searchOpen = true;
				requestSearch();
			} else {
				navigateSearch(action === "next" ? 1 : -1, true);
			}
		});
	}
	appRoot.querySelector("#search-prev")?.addEventListener("click", () => navigateSearch(-1));
	appRoot.querySelector("#search-next")?.addEventListener("click", () => navigateSearch(1));
	appRoot.querySelector("#close-search")?.addEventListener("click", () => {
		const restore = searchSession ? "#draft" : "#session-search";
		closeSearch();
		previewCommand = undefined;
		render();
		appRoot.querySelector<HTMLElement>(restore)?.focus();
	});
	appRoot.querySelector("#search-more")?.addEventListener("click", () => requestSearch(searchResult?.cursor));
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-search-hit]")) {
		button.addEventListener("click", () => {
			const hit = searchResult?.hits[Number(button.dataset.searchHit)];
			if (hit) openHit(hit);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-view]")) {
		button.addEventListener("click", () => {
			navigationVersion++;
			cancelTaskFragmentRead();
			if (!state.projectTasks) return;
			closePreviewForPanel();
			const taskId = button.dataset.taskView || undefined;
			if (currentTaskPage() === "edit" && taskId !== selectedTask) {
				if (taskFormDirty() && !window.confirm("当前任务有未保存修改。放弃修改并查看其他任务吗？")) return;
				closeTaskEditor();
			}
			if (activePanel !== "project") panelOpener = button.id;
			const route = taskId
				? taskDetailRoute(currentWorkbenchRoute(), taskId, { triggerId: button.id, filter: taskFilter })
				: taskListRoute(currentWorkbenchRoute(), { triggerId: button.id, filter: taskFilter });
			selectedTask = route.task.taskId;
			taskDetailTrigger = route.task.triggerId;
			taskFilter = route.task.filter ?? "all";
			taskRouteNotice = undefined;
			activePanel = "project";
			render();
			const detail = appRoot.querySelector<HTMLElement>("[data-task-detail]");
			(detail ?? appRoot.querySelector<HTMLElement>("#panel-title"))?.focus({ preventScroll: true });
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-attach-fragment]")) {
		button.addEventListener("click", () => {
			const sourceId = button.dataset.attachFragment;
			const tasks = orderedProjectTasks(state.project);
			const task = tasks.find(item => item.id === selectedTask) ?? tasks[0];
			if (!sourceId || !task) return;
			fragmentSelection = { sourceId, taskId: task.id };
			fragmentFeedback = undefined;
			render();
			appRoot.querySelector<HTMLSelectElement>("#fragment-task")?.focus();
		});
	}
	appRoot.querySelector("#fragment-task")?.addEventListener("change", event => {
		if (fragmentSelection) fragmentSelection.taskId = (event.target as HTMLSelectElement).value;
	});
	appRoot.querySelector("#fragment-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (fragmentSelection && previewSession)
			void changeFragment("attachFragment", fragmentSelection.taskId, previewSession, fragmentSelection.sourceId);
	});
	appRoot.querySelector("#cancel-fragment")?.addEventListener("click", () => {
		fragmentSelection = undefined;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-open-fragment]")) {
		button.addEventListener("click", () => {
			const fragment = taskFragment(button, button.dataset.openFragment);
			if (!fragment) return;
			fragmentFeedback = undefined;
			openPreview(fragment.session, {
				sourceId: fragment.sourceId,
				returnToTask: taskPosition(button, { session: fragment.session, sourceId: fragment.sourceId }),
			});
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-remove-fragment]")) {
		button.addEventListener("click", () => {
			const taskId = button.dataset.removeFragment;
			const fragment = taskFragment(button, taskId);
			if (taskId && fragment) void changeFragment("detachFragment", taskId, fragment.session, fragment.sourceId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-session]")) {
		button.addEventListener("click", () => {
			const task = state.project?.tasks.find(item => item.id === button.dataset.linkedTask);
			const link = task?.sessions[Number(button.dataset.linkIndex)];
			if (!link || !canRead()) return;
			openPreview(
				{ sessionId: link.sessionId, presetId: link.presetId },
				{
					title: taskSessionTitle(state.sessions, link),
					returnToTask: taskPosition(button, { session: { sessionId: link.sessionId, presetId: link.presetId } }),
				},
			);
		});
	}
	appRoot.querySelector("#all-tasks")?.addEventListener("click", () => {
		cancelTaskFragmentRead();
		const route = currentWorkbenchRoute();
		if (currentTaskPage() === "edit") {
			if (taskFormDirty() && !window.confirm("本页修改尚未保存。返回前可取消离开并复制内容。放弃本次编辑吗？")) return;
			closeTaskEditor();
			projectFeedback = undefined;
			taskRouteNotice = undefined;
			render();
			focusAfterTaskBack(
				route.task.taskId ? { kind: "task-edit", taskId: route.task.taskId } : { kind: "panel-title" },
			);
			return;
		}
		const back = taskBackRoute(route, { scrollTop: projectScroll.get("") ?? 0 });
		selectedTask = back.route.task.taskId;
		taskDetailTrigger = back.route.task.triggerId;
		taskFilter = back.route.task.filter ?? "all";
		taskRouteNotice = undefined;
		render();
		const panel = appRoot.querySelector(".project-panel");
		if (panel && back.route.task.scrollTop) panel.scrollTop = back.route.task.scrollTop;
		focusAfterTaskBack(back.focus);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-skill]")) {
		button.addEventListener("click", () => selectSkill(Number(button.dataset.skill)));
	}
	const description = appRoot.querySelector<HTMLDetailsElement>("#skill-description");
	description?.addEventListener("toggle", () => {
		if (description.isConnected) skillExpanded = description.open;
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-panel]")) {
		button.addEventListener("click", () => {
			moreNavigationOpen = false;
			const panel = button.dataset.panel as PanelId;
			if (activePanel === panel) {
				closePanel();
				return;
			}
			openWorkbenchPanel(panel, button.id);
		});
	}
	if (activePanel === "memory") bindMemoryPanel();
	appRoot.querySelector("#close-panel")?.addEventListener("click", closePanel);
	appRoot.querySelector("#panel-back")?.addEventListener("click", returnToPanelList);
	appRoot.querySelector("#project-capsule")?.addEventListener("click", () => {
		if (!state.projectTasks) return;
		cancelTaskFragmentRead();
		closePreviewForPanel();
		if (activePanel === "project") {
			closePanel();
			return;
		}
		panelOpener = "project-capsule";
		activePanel = "project";
		if (!state.project && !projectReader) reloadProject();
		render();
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#load-traces")?.addEventListener("click", () => void loadTraces());
	appRoot.querySelector("#reload-research")?.addEventListener("click", () => void loadResearchList(0, false));
	appRoot.querySelector("#compare-traces")?.addEventListener("click", () => {
		panelDetailOpener = "compare-traces";
		void compareTraces();
	});
	for (const checkbox of appRoot.querySelectorAll<HTMLInputElement>("[data-compare]")) {
		checkbox.addEventListener("change", () => {
			if (!canSend()) {
				pushNotice("warning", "只读窗口不能选择轨迹；请先接管控制。");
				render();
				return;
			}
			const id = checkbox.dataset.compare ?? "";
			compareSelection = checkbox.checked
				? [...compareSelection.filter(item => item !== id), id].slice(-2)
				: compareSelection.filter(item => item !== id);
			// Any change to the pair makes the old comparison stale, including
			// adding a third row that replaces the oldest selection.
			traceCompareResult = undefined;
			traceCompareRequest++;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-trace]")) {
		button.addEventListener("click", () => {
			if (!canSend()) {
				pushNotice("warning", "轨迹读取需要先接管控制。");
				render();
				return;
			}
			panelDetailOpener = button.id;
			void openTrace(button.dataset.trace ?? "");
		});
	}
	appRoot.querySelector("#choose-model")?.addEventListener("click", () => openModelPicker("choose-model"));
	const effort = appRoot.querySelector<HTMLInputElement>("#thinking-level");
	const levels = state.runtime?.thinkingLevels;
	if (effort && levels) {
		effort.addEventListener("input", () => {
			const index = Number(effort.value);
			const level = levels[index];
			if (level === undefined) return;
			const label = thinkingLabel(level);
			effort.setAttribute("aria-valuetext", label);
			effort.style.setProperty("--effort-fill", `${(index / (levels.length - 1)) * 100}%`);
			const value = appRoot.querySelector("#thinking-value");
			if (value) value.textContent = label;
		});
		effort.addEventListener("change", () => {
			const level = levels[Number(effort.value)];
			if (level !== undefined) void chooseEffort(level);
		});
	}
	appRoot.querySelector("#traces-toggle")?.addEventListener("change", event => {
		if (!canSend()) {
			pushNotice("warning", "只读窗口不能修改轨迹记录；请先接管控制。");
			render();
			return;
		}
		if (!state.runtime || traceTogglePending) {
			render();
			return;
		}
		const enabled = (event.target as HTMLInputElement).checked;
		if (!enabled) {
			void setTraceToggle(false);
			return;
		}
		// Enabling is a privacy decision: explain what is stored before sending
		// anything. The checkbox stays unchecked until the worker acknowledges.
		traceConsent = true;
		render();
		appRoot.querySelector<HTMLElement>("#trace-enable-confirm")?.focus({ preventScroll: true });
		appRoot.querySelector<HTMLElement>(".trace-consent")?.scrollIntoView?.({ block: "nearest" });
	});
	appRoot.querySelector("#trace-enable-confirm")?.addEventListener("click", () => void setTraceToggle(true));
	appRoot.querySelector("#trace-enable-cancel")?.addEventListener("click", () => {
		traceConsent = false;
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("#traces-stop")) {
		button.addEventListener("click", () => void setTraceToggle(false));
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-revoke-kind]")) {
		button.addEventListener("click", () => {
			if (!state.projectId || !canSend()) return;
			const command = manualCommand({
				type: "resources.revoke",
				target: { kind: "workspace", projectId: state.projectId },
				kind: button.dataset.revokeKind as ResourceSummary["kind"],
				key: button.dataset.revokeKey ?? "",
			});
			void awaitCommand(command).then(result => {
				if (!result) {
					pushNotice("warning", "撤销结果未确认；资源列表保持真实状态，请重新连接后核对。");
					return;
				}
				// Failures are explained by the generic command-result handler;
				// the worker also publishes the true list before reporting them.
				if (!result.ok) return;
				const resources = (result.data as { resources?: ResourceSummary[] } | undefined)?.resources;
				if (resources) {
					state = { ...state, resources };
					render();
				}
			});
		});
	}
	appRoot.querySelector("#side-discussion")?.addEventListener("change", event => {
		const view = sideChatView();
		if (!view || sideRequest || !canSend()) return;
		view.allowDispatch = !(event.currentTarget as HTMLInputElement).checked;
		render();
	});
	appRoot.querySelector("#side-view-work")?.addEventListener("click", () => {
		closePanel();
		document.getElementById("stop")?.focus();
	});
	appRoot.querySelector("#side-form")?.addEventListener("submit", event => {
		event.preventDefault();
		if (composing) return;
		const input = appRoot.querySelector<HTMLTextAreaElement>("#side-input");
		const text = input?.value.trim() ?? "";
		if (text) void sendSideChat(text);
	});
	appRoot.querySelector("#side-stop")?.addEventListener("click", () => void stopSideChat());
	appRoot.querySelector("#side-insert")?.addEventListener("click", () => insertSideChatReply());
	appRoot.querySelector("#side-check-interactions")?.addEventListener("click", () => {
		const pending = runtimePending(state).find(item => item.sideChannelId !== sideChannelId);
		if (!pending) return;
		if (previewSession) closePreview();
		if (sidebarOpen) {
			sidebarOpen = false;
			closeSearch();
		}
		closePanel();
		const target = document.getElementById(`interaction-${pending.requestId}`);
		target?.focus({ preventScroll: true });
		target?.scrollIntoView?.({ block: "nearest" });
	});
	appRoot.querySelector("#side-channel")?.addEventListener("change", event => {
		const channelId = (event.target as HTMLSelectElement).value.trim() || "main";
		if (channelId === sideChannelId) return;
		sideChannelId = channelId;
		sideNewChannelOpen = false;
		render();
	});
	appRoot.querySelector("#side-new-group")?.addEventListener("click", () => {
		sideNewChannelOpen = !sideNewChannelOpen;
		sideNewChannelDraft = "";
		render();
		appRoot.querySelector<HTMLInputElement>("#side-new-channel")?.focus();
	});
	appRoot.querySelector("#side-new-channel-cancel")?.addEventListener("click", () => {
		sideNewChannelOpen = false;
		sideNewChannelDraft = "";
		render();
	});
	appRoot.querySelector<HTMLInputElement>("#side-new-channel")?.addEventListener("input", event => {
		sideNewChannelDraft = (event.target as HTMLInputElement).value;
	});
	appRoot.querySelector("#side-new-group-form")?.addEventListener("submit", event => {
		event.preventDefault();
		const label = sideNewChannelDraft.trim();
		if (!label || sideRequest) return;
		sideChannelId = label;
		sideNewChannelOpen = false;
		sideNewChannelDraft = "";
		// A brand-new group starts empty; its first read confirms no context.
		const groups = sideGroupsScope === sideChatScopeKey() ? sideGroups : [];
		sideGroupsScope = sideChatScopeKey();
		sideGroups = groups.some(group => group.channelId === label)
			? groups
			: [{ channelId: label, records: 0, lastAt: 0 }, ...groups];
		render();
	});
	appRoot.querySelector("#side-context-include")?.addEventListener("click", () => void setSideContext(true));
	appRoot.querySelector("#side-context-reset")?.addEventListener("click", () => void setSideContext(false));
	appRoot.querySelector("#side-history-retry")?.addEventListener("click", () => {
		const view = sideChatView();
		if (!view) return;
		view.historyKey = undefined;
		view.historyState = undefined;
		render();
	});
	appRoot.querySelector("#side-soul")?.addEventListener("change", event => {
		void setSideSoul((event.target as HTMLSelectElement).value);
	});
	appRoot.querySelector("#create-task")?.addEventListener("click", () => {
		if (!projectWriteDisabled())
			showTaskForm({ type: "create", title: "", description: "", nextStep: "", acceptance: "" });
	});
	for (const button of appRoot.querySelectorAll("#reload-project, #retry-project")) {
		button.addEventListener("click", () => {
			reloadProject();
			render();
		});
	}
	for(const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-locate-request]")){
		button.addEventListener("click",()=>{
			const request=state.pending.find(item=>item.requestId===button.dataset.locateRequest);
			if(!request||!sameSession(request.scope,state.session))return;
			const original=document.getElementById(`interaction-${request.requestId}`);
			if(original){original.tabIndex=-1;original.focus();original.scrollIntoView({block:"nearest"});}
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-filter-by]")) {
		button.addEventListener("click", () => {
			taskFilter = button.dataset.taskFilterBy ?? "all";
			showArchivedTasks = false;
			selectedTask = undefined;
			taskDetailTrigger = undefined;
			taskRouteNotice = undefined;
			render();
			appRoot.querySelector<HTMLElement>("[data-task-filter-by][aria-pressed=true]")?.focus();
		});
	}
	appRoot.querySelector("#toggle-archived-tasks")?.addEventListener("click", () => {
		showArchivedTasks = !showArchivedTasks;
		taskFilter = showArchivedTasks ? "archived" : "all";
		render();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-toggle-task-group]")) {
		button.addEventListener("click", () => {
			const group = button.dataset.toggleTaskGroup!;
			if (!expandedTaskGroups.delete(group)) expandedTaskGroups.add(group);
			render();
		});
	}
	appRoot.querySelector("#cancel-task-form")?.addEventListener("click", () => {
		closeTaskEditor();
		projectFeedback = undefined;
		taskRouteNotice = undefined;
		render();
		if (selectedTask) focusAfterTaskBack({ kind: "task-edit", taskId: selectedTask });
		else appRoot.querySelector<HTMLElement>("#create-task")?.focus();
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-version]")) {
		button.addEventListener("click", () => {
			const record = visibleFormDraft();
			const form = taskForms.current;
			const choice = button.dataset.taskVersion;
			if (!canSend() || !form || !record || (choice !== "local" && choice !== "server")) return;
			if (!taskEdits.resolveConflict(record.key, choice)) return;
			Object.assign(form, JSON.parse(taskEdits.get(record.key)!.text));
			projectFeedback = undefined;
			render();
			appRoot.querySelector<HTMLElement>("#task-form-title")?.focus();
		});
	}
	const taskFormElement = appRoot.querySelector("#task-form");
	taskFormElement?.addEventListener("input", event => {
		const form = taskForms.current;
		if (!form || !canSend()) return;
		const key = formDraftKey(form);
		if (key && !taskDraftSubmitAccess(visibleFormDraft(), key).allowed) return;
		const { name, value } = event.target as HTMLInputElement | HTMLTextAreaElement;
		if (form.type === "accept" && name === "summary") form.summary = value;
		if ((form.type === "waiting" || form.type === "cancel") && name === "reason") form.reason = value;
		if (form.type === "create" || form.type === "update") {
			if (name === "title" || name === "description" || name === "nextStep" || name === "acceptance")
				form[name] = value;
		}
		rememberTaskForm(form);
	});
	taskFormElement?.querySelector("#task-form-kind")?.addEventListener("change", event => {
		const form = taskForms.current;
		const kind = (event.target as HTMLSelectElement).value as keyof typeof waitingLabels;
		if (form?.type === "waiting" && Object.hasOwn(waitingLabels, kind)) form.kind = kind;
	});
	taskFormElement?.addEventListener("submit", event => {
		event.preventDefault();
		const form = taskForms.current;
		if (form) submitTaskForm(form);
	});
	bindTaskReviews();
	for(const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-check-criterion]")){
		const board=state.project;
		const taskId=button.dataset.checkTask!;
		const task=board?.tasks.find(item=>item.id===taskId);
		const run=board?.runs?.findLast(item=>item.taskId===taskId&&item.role!=="review"&&item.startedAt!==null);
		const snapshot=task?.criteriaHistory?.at(-1);
		button.addEventListener("click",()=>{
			if(!run||!snapshot||!task||!board||board.revision!==state.project?.revision||projectWriteDisabled())return;
			const condition=snapshot.items.find(item=>item.id===button.dataset.checkCriterion);
			if(!condition)return;
			const verdict=window.prompt("核对「"+condition.text+"」 · 输入通过或失败");
			if(verdict!=="通过"&&verdict!=="失败")return;
			const summary=window.prompt("请说明实际核对范围和结果，摘要会保留在项目历史中。")?.trim();
			if(!summary||state.project?.projectId!==board.projectId||state.project.revision!==board.revision)return;
			void applyProject({type:"recordCheck",taskId,runId:run.runId,criteriaVersion:snapshot.version,criterionIds:[condition.id],verdict:verdict==="通过"?"pass":"fail",summary});
		});
	}
	for (const form of appRoot.querySelectorAll<HTMLFormElement>("[data-run-check]")) {
		const revision=state.project?.revision;
		form.addEventListener("submit",event=>{
			event.preventDefault();
			if(projectWriteDisabled() || revision===undefined || revision!==state.project?.revision || !form.isConnected)return;
			const data=new FormData(form);
			const observed=data.get("observed");
			const note=String(data.get("note")??"").trim();
			if(!note || (observed!=="accepted"&&observed!=="rejected"&&observed!=="interrupted"))return;
			if(observed==="interrupted"&&!window.confirm("已在原会话确认回合中断？这会保留原接收依据，并关闭该执行的待核对状态。"))return;
			void applyProject({type:"reconcileRun",taskId:form.dataset.runTask!,requestId:form.dataset.runCheck!,observed,note,confirmed:true});
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-primary]")) {
		button.addEventListener("click", () => {
			const task = state.project?.tasks.find(item => item.id === button.dataset.taskPrimary);
			if (task) void openTaskSession(task);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task]")) {
		button.addEventListener("click", () => {
			if (projectWriteDisabled()) return;
			const taskId = button.dataset.task ?? "";
			const action = button.dataset.action;
			const task = state.project?.tasks.find(item => item.id === taskId);
			if (!task) return;
			const viewed = previewSession ?? state.session;
			if (action === "link" && viewed) void applyProject({ type: "linkSession", taskId, session: viewed });
			else if (action === "unlink") {
				const link = task.sessions[Number(button.dataset.linkIndex)];
				if (link)
					void applyProject({
						type: "unlinkSession",
						taskId,
						session: { presetId: link.presetId, sessionId: link.sessionId },
					});
			} else if (action === "focus") void applyProject({ type: "focus", taskId, focus: !task.focused });
			else if (action === "active" || action === "review" || action === "queued")
				void applyProject({ type: "stage", taskId, stage: action });
			else if (action === "accept") showTaskForm({ type: "accept", taskId, summary: "" });
			else if (action === "edit")
				showTaskForm({
					type: "update",
					taskId,
					title: task.title,
					description: task.description ?? "",
					nextStep: task.nextStep ?? "",
					acceptance: task.acceptance.join("\n"),
				});
			else if (action === "waiting")
				showTaskForm({
					type: "waiting",
					taskId,
					kind: task.waiting?.kind ?? "user",
					reason: task.waiting?.reason ?? "",
				});
			else if (action === "clear-waiting") void applyProject({ type: "waiting", taskId });
			else if (action === "cancel") showTaskForm({ type: "cancel", taskId, reason: "" });
			else if (action === "archive") void applyProject({ type: "archive", taskId });
			else if (action === "restore") void applyProject({ type: "restore", taskId });
			else if (action === "reopen") void applyProject({ type: "reopen", taskId });
			else if (action === "load-task-draft") loadTaskDraft(taskId, "brief");
			else if (action === "restore-task-draft") loadTaskDraft(taskId, "personal");
			else if (action === "restore-extra-draft") loadTaskDraft(taskId, Number(button.dataset.version));
		});
	}
	appRoot.querySelector("#new-session")?.addEventListener("click", () => {
		showArchivedSessions = false;
		void switchSession();
	});
	for (const button of appRoot.querySelectorAll<HTMLElement>("[data-take-control], #take-control")) {
		button.addEventListener("click", () => {
			if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "takeControl" }));
		});
	}
	appRoot.querySelector("#check-submit-history")?.addEventListener("click", () => {
		const submitCheck = unconfirmedSubmit();
		if (state.session && submitCheck) openPreview(state.session, { submitCheck });
	});
	appRoot.querySelector("#retry-draft-save")?.addEventListener("click", () => void flushDraft());
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-continue-session]")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.continuePreset ?? "", sessionId: button.dataset.continueSession ?? "" };
			if (!key.presetId || !key.sessionId) return;
			// Activation stays explicit; the title still opens the read-only preview.
			requestSessionSwitch(key);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>(".session")) {
		button.addEventListener("click", () => {
			const key = { presetId: button.dataset.preset ?? "", sessionId: button.dataset.session ?? "" };
			closeSearch();
			closePreview();
			const active = sameSession(state.session, key);
			if (!active) {
				previewOpener = button.id;
				openPreview(key);
			} else sidebarOpen = false;
			render();
			if (active) {
				const pending = appRoot.querySelector<HTMLElement>(".interactions");
				pending?.focus({ preventScroll: true });
				pending?.scrollIntoView({ block: "nearest" });
			}
		});
	}
	appRoot.querySelector("#open-history")?.addEventListener("click", () => {
		openCurrentHistory("open-history");
	});
	const previewNext = appRoot.querySelector<HTMLButtonElement>("#preview-search-next");
	previewNext?.addEventListener("click", () => navigateSearch(1));
	previewNext?.addEventListener("keydown", event => {
		if (event.key !== "Enter") return;
		event.preventDefault();
		if (!event.isComposing && !composing && event.keyCode !== 229) navigateSearch(event.shiftKey ? -1 : 1, true);
	});
	bindPreviewDraft();
	appRoot.querySelector("#close-preview")?.addEventListener("click", closeHistory);
	appRoot.querySelector("#preview-activate")?.addEventListener("click", () => {
		if (previewSession && !presetSwitchBlocked() && !previewSaves.has(draftStorageKey(mainDraftKey(previewSession))))
			requestSessionSwitch(previewSession);
	});
	for (const direction of ["older", "newer"] as const)
		appRoot.querySelector(`#preview-${direction}`)?.addEventListener("click", () => {
			if (previewSession) openPreview(previewSession, { direction });
		});
	appRoot.querySelector("#code-mode-select")?.addEventListener("change", event => {
		const select = event.currentTarget as HTMLSelectElement;
		const mode = select.value;
		select.value = state.runtime?.codeMode ?? "off";
		if (mode !== "on" && mode !== "auto" && mode !== "off") return;
		const command = setCodeModeCommand(state, mode, context());
		if (command) send(command);
	});
	const submitPlanButton = appRoot.querySelector<HTMLButtonElement>("#submit-plan");
	submitPlanButton?.addEventListener("click", () => void submitPlanReply(submitPlanButton.dataset.reply));
	appRoot.querySelector("#open-plan")?.addEventListener("click", () => void openPlan());
	appRoot.querySelector("#latest-plan")?.addEventListener("click", () => void openPlan());
	appRoot
		.querySelector("#plan-version")
		?.addEventListener("change", event => void openPlan((event.target as HTMLSelectElement).value));
	appRoot.querySelector("#execute-plan")?.addEventListener("click", () => void executeReviewedPlan());
	appRoot.querySelector("#close-plan")?.addEventListener("click", () => {
		planReview = undefined;
		render();
		document.getElementById("draft")?.focus();
	});
	appRoot.querySelector("#plan-toggle")?.addEventListener("change", event => {
		const command = setPlanCommand(state, (event.target as HTMLInputElement).checked, context());
		if (command) send(command);
	});
	appRoot.querySelector("#terminal-keys")?.addEventListener("change", event => {
		terminalKeys = (event.currentTarget as HTMLInputElement).checked;
		try {
			window.localStorage?.setItem(terminalKeysKey, String(terminalKeys));
		} catch {
			// Keep the preference for this tab if browser storage is unavailable.
		}
		render();
	});
	appRoot.querySelector("#preset-select")?.addEventListener("change", event => {
		const select = event.currentTarget as HTMLSelectElement;
		const target = select.value;
		const current = state.session?.presetId;
		// The dropdown only chooses a preview. Switching restarts the worker, so
		// capabilities, risks and the authorization lifetime are shown first.
		presetPreview = target && target !== current ? target : undefined;
		presetSwitchReview = undefined;
		select.value = current ?? target;
		render();
		appRoot.querySelector<HTMLElement>("#preset-preview-confirm")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#preset-preview-cancel")?.addEventListener("click", () => {
		presetPreview = undefined;
		presetSwitchReview = undefined;
		render();
		appRoot.querySelector<HTMLElement>("#preset-select")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#preset-preview-confirm")?.addEventListener("click", () => {
		const target = presetPreview;
		if (!target) return;
		presetPreview = undefined;
		presetSwitchReview = undefined;
		void switchSession(undefined, target);
	});
	appRoot.querySelector("#preset-switch-confirm")?.addEventListener("click", () => {
		if (presetSwitchReview) void startPresetSwitch(presetSwitchReview);
	});
	appRoot.querySelector("#preset-switch-cancel")?.addEventListener("click", () => {
		presetSwitchReview = undefined;
		render();
		appRoot.querySelector<HTMLSelectElement>("#preset-select")?.focus({ preventScroll: true });
	});
	appRoot.querySelector("#preset-switch-reconcile")?.addEventListener("click", () => requestPresetSwitchReconcile());
	appRoot.querySelector("#preset-switch-retry")?.addEventListener("click", () => {
		const progress = state.presetSwitch;
		if (!progress || progress.phase !== "failed" || presetSwitchUnknown) return;
		requestPresetSwitch(progress.presetId);
	});
	appRoot.querySelector("#preset-switch-dismiss")?.addEventListener("click", () => {
		state = { ...state, presetSwitch: undefined };
		render();
	});
	appRoot.querySelector("#permissions")?.addEventListener("change", event => {
		const select = event.currentTarget as HTMLSelectElement;
		const mode = select.value as "manual" | "auto" | "full";
		// The select always mirrors the policy: an unconfirmed or blocked switch
		// immediately falls back to the mode the runtime actually reports.
		select.value = state.runtime?.permissions ?? "manual";
		if (mode !== "manual" && mode !== "auto" && mode !== "full") return;
		requestPermissionChange(mode);
	});
	appRoot.querySelector("#permission-confirm-cancel")?.addEventListener("click", cancelPermissionConfirm);
	appRoot.querySelector("#permission-confirm-yes")?.addEventListener("click", confirmFullAccessSwitch);
	const textarea = appRoot.querySelector<HTMLTextAreaElement>("#draft");
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-starter]")) {
		button.addEventListener("click", () => {
			if (!textarea || !appRoot.contains(button) || composing || !canFillStarter()) return;
			const starter = sessionStarters.find(item => item.id === button.dataset.starter);
			if (!starter) return;
			draft = starter.text;
			draftDirty = true;
			textarea.value = draft;
			scheduleDraftSave();
			textarea.focus();
			textarea.setSelectionRange(draft.length, draft.length);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-slash]")) {
		button.addEventListener("click", () =>
			runWorkbenchCommand(button.dataset.slash!, "", !!parseWorkbenchSlash(draft)),
		);
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-draft-conflict]")) {
		button.addEventListener("click", () => {
			const choice = button.dataset.draftConflict;
			if (choice === "local" || choice === "server" || choice === "archive")
				void resolveDraftConflict(choice);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-task-draft-choice]")) {
		button.addEventListener("click", () => {
			const choice = button.dataset.taskDraftChoice;
			if (choice === "existing" || choice === "prepared") applyTaskDraftChoice(choice);
		});
	}
	const rememberSelection = () => {
		if (textarea && typeof textarea.selectionStart === "number")
			mainSelection = [textarea.selectionStart, textarea.selectionEnd];
	};
	textarea?.addEventListener("select", rememberSelection);
	textarea?.addEventListener("blur", rememberSelection);
	updateTaskStartHint();
	textarea?.addEventListener("input", () => {
		// Some browsers deliver one more input event to the replaced element.
		if (!appRoot.contains(textarea)) return;
		const owner = compositionOwner;
		if (owner && compositionTarget(owner, { key: draftKey, projectId: state.projectId }) === "original") {
			cacheDraft(owner.key, textarea.value, { text: owner.baseText, revision: owner.baseRevision }, owner.projectId);
			return;
		}
		// R3 keeps a local edit beside an open task-draft comparison; the DOM
		// readonly attribute still prevents typing in that state, while
		// read-only/conflict/switching inputs are rejected below.
		const access = mainDraftEdit({ allowUnclaimed: true, allowTaskChoice: true });
		if (!access.allowed) {
			// A forced input event on a read-only/conflicted composer must not
			// mutate the formal draft or schedule a server save.
			textarea.value = draft;
			return;
		}
		references.edit(currentComposerAttachmentKey(), draft, textarea.value);
		draft = textarea.value;
		if (!draft.trim()) {
			releaseTaskDraftVisible(draftKey);
			clearTaskStartIntent();
		}
		updateSkillCursor(textarea);
		slashHelpOpen = false;
		slashHidden = false;
		slashIndex = 0;
		draftDirty = true;
		scheduleDraftSave();
		if (
			visibleWorkbenchCommands().length ||
			currentSkills().length ||
			activeMention() ||
			appRoot.querySelector(".skill-menu,.composer-references")
		)
			render();
	});
	textarea?.addEventListener("click", () => {
		updateSkillCursor(textarea);
		if (currentSkills().length || activeMention() || appRoot.querySelector(".skill-menu")) render();
	});
	textarea?.addEventListener("keydown", event => {
		if (event.isComposing || composing || event.keyCode === 229) return;
		const mentions = appRoot.querySelectorAll<HTMLButtonElement>("#reference-list button");
		if (mentions.length && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
			if (event.key === "Escape") {
				event.preventDefault();
				referenceHidden = true;
				render();
				return;
			}
			if (event.key === "ArrowUp" || event.key === "ArrowDown") {
				event.preventDefault();
				referenceIndex = (referenceIndex + (event.key === "ArrowUp" ? -1 : 1) + mentions.length) % mentions.length;
				render();
				appRoot
					.querySelector<HTMLElement>("#reference-list [aria-selected=true]")
					?.scrollIntoView?.({ block: "nearest" });
				return;
			}
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				if (!event.repeat) mentions[referenceIndex]?.click();
				return;
			}
		}
		if (
			terminalKeys &&
			isRunning(state) &&
			event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			!event.shiftKey &&
			event.key.toLowerCase() === "q"
		) {
			event.preventDefault();
			if (!event.repeat && !parseWorkbenchSlash(draft)) submit();
			return;
		}
		if (event.key === "Enter" && !event.shiftKey && (event.ctrlKey || event.metaKey) && isRunning(state)) {
			event.preventDefault();
			submit("steer");
			return;
		}
		const commands = visibleWorkbenchCommands();
		if (commands.length && !event.shiftKey) {
			switch (event.key) {
				case "Escape":
					event.preventDefault();
					slashHidden = true;
					slashHelpOpen = false;
					render();
					return;
				case "ArrowDown":
				case "ArrowUp":
					event.preventDefault();
					slashIndex = (slashIndex + commands.length + (event.key === "ArrowDown" ? 1 : -1)) % commands.length;
					render();
					document.getElementById(`slash-${slashIndex}`)?.scrollIntoView({ block: "nearest" });
					return;
				case "Enter":
					event.preventDefault();
					if (taskDraftChoicePending()) {
						pushNotice("warning", "请先选择保留现有草稿还是改用任务说明，再执行命令。");
						return;
					}
					runWorkbenchCommand(
						commands[Math.min(slashIndex, commands.length - 1)]!.name,
						"",
						!!parseWorkbenchSlash(draft),
					);
					return;
			}
		}
		const skills = currentSkills();
		if (skills.length && event.key === "Escape") {
			event.preventDefault();
			skillHidden = true;
			render();
		} else if (skills.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
			event.preventDefault();
			skillIndex = (skillIndex + skills.length + (event.key === "ArrowDown" ? 1 : -1)) % skills.length;
			render();
			document.getElementById(`skill-${skillIndex}`)?.scrollIntoView({ block: "nearest" });
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			if (skills.length) selectSkill(Math.min(skillIndex, skills.length - 1));
			else if (terminalKeys && isRunning(state) && !parseWorkbenchSlash(draft)) submit("steer");
			else submit();
		}
	});
	textarea?.addEventListener("compositionstart", () => {
		composing = true;
		// Bind the in-progress IME text to the session that owns the box right
		// now. A session switch while candidates are open must not re-home it.
		compositionOwner = draftKey
			? {
					key: { ...draftKey },
					projectId: state.projectId,
					baseText: draftBase,
					baseRevision: draftBaseRevision,
				}
			: undefined;
	});
	textarea?.addEventListener("compositionend", () => {
		if (!appRoot.contains(textarea)) return;
		const owner = compositionOwner;
		const value = textarea.value;
		compositionOwner = undefined;
		composing = false;
		if (owner && compositionTarget(owner, { key: draftKey, projectId: state.projectId }) === "original") {
			renderPending = false;
			preserveLateComposition(owner, value);
			return;
		}
		const access = mainDraftEdit({ allowUnclaimed: true });
		if (!access.allowed) {
			renderPending = false;
			const currentConflict =
				draftConflict && draftKey && sameDraftKey(draftConflict.key, draftKey) ? draftConflict : undefined;
			if (currentConflict) {
				// Keep the composed text as the local side of the conflict choice;
				// the formal draft and its dirty/save state stay untouched.
				draftConflict = { ...currentConflict, localText: value };
				cacheDraft(
					currentConflict.key,
					value,
					{ text: currentConflict.baseText, revision: currentConflict.baseRevision },
					currentConflict.projectId,
				);
				pushNotice(
					"warning",
					access.reason === "readonly"
						? "只读窗口的输入法内容只保留在本页冲突副本，未写入主草稿。"
						: "输入法完成时发现草稿冲突；本段文字已作为本页副本保留，未写入主草稿。",
				);
				render();
				return;
			}
			pushMainDraftBlocked(
				access,
				access.reason === "readonly"
					? "只读窗口的输入法内容未写入主草稿；接管控制后可重新编辑。"
					: "当前不能修改主草稿；输入法完成的内容未写入主草稿。",
			);
			render();
			return;
		}
		if (draftConflict) {
			// Control arrived while the IME was open: keep the server draft in the
			// box and treat the composed text as the local side of the choice.
			renderPending = false;
			draftConflict = { ...draftConflict, localText: value };
			cacheDraft(
				draftConflict.key,
				value,
				{ text: draftConflict.baseText, revision: draftConflict.baseRevision },
				draftConflict.projectId,
			);
			render();
			return;
		}
		draft = value;
		draftDirty = true;
		scheduleDraftSave();
		updateSkillCursor(textarea);
		if (
			renderPending ||
			visibleWorkbenchCommands().length ||
			activeMention() ||
			currentSkills().length ||
			appRoot.querySelector(".skill-menu")
		) {
			renderPending = false;
			render();
		}
	});
	appRoot.querySelector("#composer")?.addEventListener("submit", event => {
		event.preventDefault();
		if (!composing) submit();
	});
	const imagePicker = appRoot.querySelector<HTMLInputElement>("#image-attach");
	if (imagePicker) {
		const owner = currentComposerAttachmentKey();
		appRoot.querySelector("#add-image")?.addEventListener("click", () => {
			if (mainDraftEdit().allowed && currentModelSupportsImages()) imagePicker.click();
		});
		imagePicker.addEventListener("change", () => {
			const files = [...(imagePicker.files ?? [])];
			imagePicker.value = "";
			if (
				!files.length ||
				!owner ||
				owner !== currentComposerAttachmentKey() ||
				activePanel !== "files" ||
				!fileReferenceMode
			)
				return;
			closePanel();
			void attachComposerImages(files);
		});
	}
	appRoot.querySelector("#composer")?.addEventListener("paste", event => {
		const clipboard = (event as ClipboardEvent).clipboardData;
		// Pass every pasted file: an unsupported or MIME-less file must produce a
		// visible explanation instead of being filtered away silently.
		const files = clipboard ? [...clipboard.files] : [];
		if (!files.length) return;
		// Keep non-empty clipboard text: only suppress the browser's placeholder
		// insertion when there is no text to paste alongside the files.
		if (!clipboard?.getData("text/plain").trim()) event.preventDefault();
		void attachComposerImages(files);
	});
	const composer = appRoot.querySelector("#composer");
	composer?.addEventListener("dragover", event => {
		const drag = event as DragEvent;
		if (drag.dataTransfer?.types.includes("Files")) event.preventDefault();
	});
	composer?.addEventListener("drop", event => {
		const drag = event as DragEvent;
		const files = drag.dataTransfer ? [...drag.dataTransfer.files] : [];
		if (!files.length) return;
		event.preventDefault();
		void attachComposerImages(files);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-remove-image]")) {
		button.addEventListener("click", () => {
			const access = mainDraftEdit();
			if (!access.allowed) {
				pushMainDraftBlocked(access);
				return;
			}
			syncComposerAttachments();
			setComposerAttachments(
				composerAttachments.filter(attachment => attachment.id !== button.dataset.removeImage),
			);
			render();
			appRoot.querySelector<HTMLButtonElement>("#insert-file")?.focus({ preventScroll: true });
		});
	}
	appRoot.querySelector("#insert-file")?.addEventListener("click", () => {
		if (!mainDraftEdit().allowed) return;
		fileReferenceMode = true;
		openWorkbenchPanel("files", "insert-file");
	});
	appRoot.querySelector("#steer-current-task")?.addEventListener("click", () => submit("steer"));
	appRoot.querySelector("#stop")?.addEventListener("click", () => {
		if (!isRunning(state) || !canSend()) return;
		const command = stopCommand(state, context());
		if (command) send(command);
	});
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-pause-queued]")) {
		button.addEventListener("click", () => {
			const queueId = button.dataset.pauseQueued;
			const target = state.runtime?.scope;
			if (queueId && target && canSend())
				send(manualCommand({ type: "chat.queue.pause", target, queueId }, "pause-"));
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-remove-queued]")) {
		button.addEventListener("click", () => {
			const queueId = button.dataset.removeQueued;
			if (!queueId || !canSend()) return;
			const command = removeQueuedCommand(state, queueId, context());
			if (command) send(command);
		});
	}
	bindPausedEditor();
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-resume-paused]")) {
		button.addEventListener("click", () => {
			const pauseId = button.dataset.resumePaused;
			if (pauseId && canSend()) void resumePaused(pauseId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-draft-paused]")) {
		button.addEventListener("click", () => {
			const pauseId = button.dataset.draftPaused;
			if (pauseId) void draftPaused(pauseId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-discard-paused]")) {
		button.addEventListener("click", () => {
			const pauseId = button.dataset.discardPaused;
			if (pauseId && canSend()) void discardPaused(pauseId);
		});
	}
	appRoot.querySelector("[data-resume-all-paused]")?.addEventListener("click", () => void resumeAllPaused());
	appRoot.querySelector("[data-discard-all-paused]")?.addEventListener("click", () => void discardAllPaused());
	appRoot.querySelector("#runtime-usage")?.addEventListener("toggle", event => {
		usageExpanded = (event.currentTarget as HTMLDetailsElement).open;
	});
	appRoot.querySelector("#compact-context")?.addEventListener("click", () => void requestCompact());
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-goal-action]")) {
		button.addEventListener("click", () => {
			const action = button.dataset.goalAction;
			if (action === "pause" || action === "resume" || action === "drop") void runGoalAction(action);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-edit]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryEdit;
			if (entryId) adoptRecoveryPrompt(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-retry]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryRetry;
			if (entryId) requestRecoveryRetry(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-confirm]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryConfirm;
			if (entryId && !isRunning(state)) void sendRecoveryRetry(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-cancel]")) {
		button.addEventListener("click", () => {
			recoveryConfirm = undefined;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-replay]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryReplay;
			if (entryId) void requestRecoveryReplay(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-replay-confirm]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryReplayConfirm;
			if (entryId && !isRunning(state)) void sendRecoveryReplay(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-replay-cancel]")) {
		button.addEventListener("click", () => {
			recoveryReplay = undefined;
			render();
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-dismiss]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryDismiss;
			if (entryId) void dismissRecovery(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-history]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryHistory;
			if (entryId) checkRecoveryHistory(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-copy]")) {
		button.addEventListener("click", () => {
			const entryId = button.dataset.recoveryCopy;
			if (entryId) copyRecoveryDiagnostic(entryId);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-connection]")) {
		button.addEventListener("click", () => checkRecoveryConnection());
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-recovery-model]")) {
		button.addEventListener("click", () => openModelPicker("choose-model"));
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-decision]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.request ?? "";
			const decision = (button.dataset.decision ?? "deny") as "once" | "session" | "run" | "deny";
			const kind = state.pending.find(item => item.requestId === requestId)?.kind;
			if (kind === "approval") {
				if (decision === "deny") {
					denyReasonOpen.delete(requestId);
					denyReasonDrafts.delete(requestId);
				}
				answer(requestId, { kind: "approval", decision: decision as "once" | "session" | "deny" });
			} else if (kind === "tool-access")
				answer(requestId, { kind: "tool-access", decision: decision as "once" | "run" | "deny" });
			else if (kind === "resource-access")
				answer(requestId, { kind: "resource-access", decision: decision as "once" | "run" | "deny" });
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-approval-expand]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.approvalExpand ?? "";
			if (!requestId) return;
			approvalExpanded = approvalExpanded === requestId ? undefined : requestId;
			render();
			appRoot
				.querySelector<HTMLButtonElement>(`[data-approval-expand="${CSS.escape(requestId)}"]`)
				?.focus({ preventScroll: true });
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-deny-reason]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.denyReason ?? "";
			if (!requestId) return;
			denyReasonOpen.add(requestId);
			render();
			appRoot
				.querySelector<HTMLTextAreaElement>(`[data-deny-input="${CSS.escape(requestId)}"]`)
				?.focus({ preventScroll: true });
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-deny-cancel]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.denyCancel ?? "";
			denyReasonOpen.delete(requestId);
			denyReasonDrafts.delete(requestId);
			render();
			appRoot.querySelector<HTMLButtonElement>(`[data-deny-reason="${CSS.escape(requestId)}"]`)?.focus();
		});
	}
	for (const input of appRoot.querySelectorAll<HTMLTextAreaElement>("[data-deny-input]")) {
		input.addEventListener("input", () => {
			const requestId = input.dataset.denyInput ?? "";
			if (requestId) denyReasonDrafts.set(requestId, input.value);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-deny-submit]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.denySubmit ?? "";
			if (!requestId) return;
			if (!canSend()) {
				pushNotice("warning", "当前窗口只读或连接已断开，答复未发送。");
				return;
			}
			const input = appRoot.querySelector<HTMLTextAreaElement>(`[data-deny-input="${CSS.escape(requestId)}"]`);
			const reason = (input?.value ?? denyReasonDrafts.get(requestId) ?? "").trim();
			if (!reason) {
				pushNotice("warning", "请填写拒绝理由；只想直接拒绝时请选择“拒绝”。");
				input?.focus();
				return;
			}
			denyReasonOpen.delete(requestId);
			denyReasonDrafts.delete(requestId);
			answer(requestId, { kind: "approval", decision: "deny", reason });
			render();
		});
	}
	for (const form of appRoot.querySelectorAll<HTMLFormElement>("[data-question-form]")) {
		const input = form.querySelector<HTMLInputElement>("input.free-answer");
		form.addEventListener("submit", event => {
			event.preventDefault();
			if (composing) return;
			submitQuestionForm(form);
		});
		input?.addEventListener("keydown", event => {
			if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
			// Enter that confirms an IME candidate belongs to the candidate
			// window; it must not submit the answer.
			if (event.isComposing || composing || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229)
				return;
			// One explicit submit path: preventing the keydown stops the
			// browser's implicit form submission from firing a second time.
			event.preventDefault();
			submitQuestionForm(form);
		});
	}
	for (const button of appRoot.querySelectorAll<HTMLButtonElement>("[data-answer]")) {
		button.addEventListener("click", () => {
			const requestId = button.dataset.request ?? "";
			const mode = button.dataset.answer;
			if (mode === "option")
				answer(requestId, { kind: "question", status: "answered", value: button.dataset.value ?? "" });
			else answer(requestId, { kind: "question", status: "cancelled" });
		});
	}
}

// Preserve an existing selection through the mouse-down that would otherwise
// move focus to the quote button and collapse the highlighted text.
appRoot.addEventListener("mousedown", event => {
	if (event.target instanceof Element && event.target.closest('[data-entry-action="quote"],[data-quote-file]'))
		event.preventDefault();
});

// Transcript deltas replace their own elements without rebuilding the whole shell.
appRoot.addEventListener("click", event => {
	const target = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("button") : null;
	if (!target || target.disabled) return;
	const data = target.dataset;
	if (data.browseWorkspace !== undefined) void browseWorkspace(data.browseWorkspace);
	else if (data.workspaceGroup !== undefined) void toggleWorkspaceGroup(data.workspaceGroup);
	else if (data.workspaceOpen !== undefined) {
		const session =
			data.workspacePreset && data.workspaceSession
				? { presetId: data.workspacePreset, sessionId: data.workspaceSession }
				: undefined;
		void switchWorkspace(data.workspaceOpen, session);
	} else if (data.historyImage !== undefined) {
		const sourceId = data.historyImageSource;
		const presetId = data.historyImagePreset;
		const sessionId = data.historyImageSession;
		const imageIndex = Number(data.historyImageIndex);
		if (sourceId && presetId && sessionId && Number.isSafeInteger(imageIndex))
			loadHistoryImage(data.historyImage, { presetId, sessionId }, sourceId, imageIndex);
	} else if (data.forkSource) {
		const session = target.closest(".preview-transcript") ? previewSession : state.session;
		if (session) void forkSession(session, data.forkSource);
	} else if (data.changesRestoreTurn !== undefined) {
		event.preventDefault();
		void restoreChangeSelection(data.changesRestoreTurn, data.changesRestorePath);
	} else if (data.changesPreviewTurn !== undefined) {
		event.preventDefault();
		void previewChanges("diff", data.changesPreviewTurn, data.changesFilePath);
	} else if (data.changesTurn !== undefined) {
		event.preventDefault();
		void previewChanges("restore", data.changesTurn, data.changesPath);
	} else if (data.changesPreviewCancel !== undefined) {
		returnToPanelList();
	} else if (target.id === "changes-refresh") void loadChanges();
	else if (target.id === "open-git-diff") {
		showGitDiff = true;
		if (gitInspection.pending || gitInspection.review) render();
		else void inspectGit("diff");
	} else if (target.id === "review-history") void inspectGit("history");
	else if (target.id === "close-review-history") {
		gitInspection.historyOpen = false;
		render();
	} else if (data.gitFile !== undefined || target.id === "git-show-all") {
		gitInspection.file = data.gitFile;
		render();
		document.getElementById("git-patch")?.focus();
	} else if (data.gitExclude !== undefined || data.gitInclude !== undefined || target.id === "git-include-all") {
		if (gitInspection.pending || !canSend() || switchingSession || changesPanel.restorePending) return;
		if (!validGitBase(gitInspection.base ?? "")) {
			pushNotice("warning", "请先修正本地基准，再调整文件范围。");
			return;
		}
		const excluded = new Set(gitInspection.excludedPaths);
		if (data.gitExclude !== undefined) excluded.add(data.gitExclude);
		else if (data.gitInclude !== undefined) excluded.delete(data.gitInclude);
		else excluded.clear();
		if (excluded.size > 1000) {
			pushNotice("warning", "最多手动排除 1000 个文件。");
			return;
		}
		gitInspection.excludedPaths = [...excluded];
		void inspectGit("diff");
	} else if (target.id === "git-check-comment") {
		gitInspection.checkComment = false;
		render();
	} else if (target.id === "git-scope-cancel") {
		gitInspection.base = gitInspection.previewBase;
		gitInspection.choosingExclusions = false;
		render();
	} else if (target.id === "git-scope-keep" || target.id === "git-scope-reset") {
		if (gitInspection.choosingExclusions) void inspectGit("diff", target.id === "git-scope-keep" ? "keep" : "reset");
	} else if (target.id === "refresh-git-diff") void inspectGit("diff");
	else if (target.id === "review-confirm") void inspectGit("review");
	else if (target.id === "review-cancel" || target.id === "stop-review") void inspectGit("cancel");
	else if (data.fileReference !== undefined) insertReference(pathReference(data.fileReference));
	else if (data.quoteFile !== undefined) quoteFile();
	else if (data.removeReference !== undefined) changeReference(Number(data.removeReference), "remove");
	else if (data.keepReference !== undefined) changeReference(Number(data.keepReference), "keep");
	else if (data.updateReference !== undefined) changeReference(Number(data.updateReference), "update");
	else if (data.referenceSession !== undefined) {
		const item = state.sessions.find(
			item => item.key.sessionId === data.referenceSession && item.key.presetId === data.referencePreset,
		);
		if (item) insertReference(sessionReference(item));
	} else if (data.referenceFiles !== undefined && mainDraftEdit().allowed) {
		const query = activeMention()?.query;
		fileReferenceMode = true;
		if (query) {
			filesView = { searchDraft: query };
			void fileAction("files.list", "", { query });
		}
		openWorkbenchPanel("files", "insert-file");
	} else if (data.researchMore !== undefined) void loadResearchList(Number(data.researchMore), true);
	else if (data.researchSource !== undefined) {
		panelDetailOpener = target.id;
		void loadResearchSource(data.researchSource);
	} else if (data.researchContinue !== undefined) {
		const page = data.researchPage ? Number(data.researchPage) : undefined;
		void loadResearchSource(
			data.researchSourceId ?? researchDetail?.id ?? "",
			data.researchContinue === "page"
				? { page: Number(data.researchPage) }
				: { offset: Number(data.researchContinue), ...(page === undefined ? {} : { page }) },
		);
	}
	else if (data.filesDir !== undefined) void fileAction("files.list", data.filesDir, { query: "" });
	else if (data.filesPreview !== undefined) {
		if (target.closest(".project-panel")) panelDetailOpener = target.id;
		if (data.filesLink !== undefined) void jumpToFile(data.filesPreview, { notifyFailure: true });
		else void fileAction("files.preview", data.filesPreview);
		if (activePanel !== "files") openWorkbenchPanel("files", target.id);
	} else if (data.previewMore !== undefined && data.previewOffset !== undefined)
		void fileAction("files.preview", data.previewMore, {
			offset: Number(data.previewOffset),
			append: true,
			notifyFailure: true,
			staleOnFailure: true,
		});
	else if (data.filesPage !== undefined)
		void fileAction("files.list", filesView.listing?.path, {
			offset: Number(data.filesPage),
			...(filesView.listing?.query !== undefined && { query: filesView.listing.query }),
		});
	else if (data.copyPath !== undefined) void copyPathText(data.copyPath);
	else if (data.filesOpen !== undefined) void fileAction("files.open", data.filesOpen);
	else if (target.id === "files-refresh") void refreshFiles();
});

void connect();
let viewportTimer: Timer | undefined;
/**
 * matchMedia can lag one resize event behind; render unconditionally (once per
 * frame-ish) so the drawer flag and inert state cannot stay stale.
 */
const onViewportChange = () => {
	if (viewportTimer !== undefined) clearTimeout(viewportTimer);
	viewportTimer = setTimeout(() => {
		viewportTimer = undefined;
		render();
	}, 80);
};
narrowLayout?.addEventListener("change", onViewportChange);
systemDark?.addEventListener("change", updateThemeButton);
window.addEventListener("resize", onViewportChange);

const shortcuts = {
	find: (event: KeyboardEvent) =>
		event.key.toLowerCase() === "f" &&
		event.ctrlKey !== event.metaKey &&
		(event.ctrlKey || event.metaKey) &&
		!event.shiftKey &&
		!event.altKey,
	escape: (event: KeyboardEvent) =>
		event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey,
};

// Dismiss without replacing the target of a pointer or input event.
function dismissNavigation(event: Event): void {
	if (!moreNavigationOpen || !(event.target instanceof Element)) return;
	if (event.target.closest("#toggle-more-navigation, #navigation-secondary")) return;
	moreNavigationOpen = false;
	const toggle = document.getElementById("toggle-more-navigation");
	toggle?.setAttribute("aria-expanded", "false");
	if (!secondaryDestinations.some(([id]) => id === activePanel)) toggle?.classList.remove("active");
	document.getElementById("navigation-secondary")?.setAttribute("data-open", "false");
}
for (const type of ["pointerdown", "focusin", "click", "input"]) document.addEventListener(type, dismissNavigation);

window.addEventListener("keydown", event => {
	// Let the native modal handle Escape, Tab and its own controls before the panel beneath it.
	if (document.querySelector("dialog[open]")) return;
	if (modelPicker.visible || event.defaultPrevented || event.isComposing || composing || event.keyCode === 229) return;
	if (
		shortcuts.find(event) &&
		!event.repeat &&
		!activePanel &&
		!previewSession &&
		!activeDrawer() &&
		state.session &&
		canSend()
	) {
		event.preventDefault();
		findInSession();
		return;
	}
	if (shortcuts.escape(event) && !event.repeat) {
		const panelMenu =
			!previewSession && !approvalExpanded
				? appRoot.querySelector<HTMLDetailsElement>(".panel-overflow[open]")
				: undefined;
		if (panelMenu) {
			event.preventDefault();
			panelMenu.removeAttribute("open");
			panelMenu.querySelector<HTMLElement>("summary")?.focus();
			return;
		}
		if (moreNavigationOpen) {
			event.preventDefault();
			moreNavigationOpen = false;
			render();
			document.getElementById("toggle-more-navigation")?.focus({ preventScroll: true });
			return;
		}
		if (approvalExpanded) {
			event.preventDefault();
			const requestId = approvalExpanded;
			approvalExpanded = undefined;
			render();
			appRoot
				.querySelector<HTMLButtonElement>(`[data-approval-expand="${CSS.escape(requestId)}"]`)
				?.focus({ preventScroll: true });
			return;
		}
		if (permissionConfirm) {
			event.preventDefault();
			cancelPermissionConfirm();
			return;
		}
		if (event.target === document.getElementById("permissions")) {
			event.preventDefault();
			document.getElementById("draft")?.focus();
			return;
		}
		if (sessionMenu && !sessionOrganizationPending) {
			event.preventDefault();
			sessionMenu = undefined;
			sessionForm = undefined;
			render();
			return;
		}
		// The preview is a modal layer above a search panel that stays open
		// behind it; Escape must close the top layer first.
		const selector = taskBackSelector() || (activePanel ? "#close-panel" : sidebarOpen ? "#close-sidebar" : "");
		if (selector) {
			event.preventDefault();
			appRoot.querySelector<HTMLElement>(selector)?.click();
			return;
		}
		const target = event.target;
		if (target instanceof Element && target.closest(".skill-menu")) {
			event.preventDefault();
			skillHidden = true;
			render();
			appRoot.querySelector<HTMLElement>("#draft")?.focus();
			return;
		}
		if (
			target instanceof Element &&
			target.closest(".chat") &&
			!target.closest(".interactions, [role=dialog], dialog, select, [contenteditable=true]") &&
			isRunning(state) &&
			canSend()
		) {
			event.preventDefault();
			appRoot.querySelector<HTMLElement>("#stop")?.click();
		}
	}
	const approvalDialog = approvalExpanded
		? appRoot.querySelector<HTMLElement>(`#interaction-${CSS.escape(approvalExpanded)}`)
		: undefined;
	if (event.key === "Tab" && approvalDialog) {
		// A full-screen approval is a modal detail view: Tab must not reach the
		// composer, stop button or another card hidden behind the overlay.
		const focusable = [
			...approvalDialog.querySelectorAll<HTMLElement>(
				"button, [href], input, select, textarea, summary, [tabindex]",
			),
		].filter(item => !item.matches(":disabled") && item.tabIndex >= 0 && item.getClientRects().length > 0);
		const first = focusable[0];
		const last = focusable.at(-1);
		if (!first) return;
		const active = document.activeElement;
		if (!active || !approvalDialog.contains(active)) {
			event.preventDefault();
			(event.shiftKey ? last : first)?.focus({ preventScroll: true });
			return;
		}
		if (first === last) {
			event.preventDefault();
			first.focus({ preventScroll: true });
			return;
		}
		if (event.shiftKey && active === first) {
			event.preventDefault();
			last?.focus({ preventScroll: true });
		} else if (!event.shiftKey && active === last) {
			event.preventDefault();
			first.focus({ preventScroll: true });
		}
		return;
	}
	const drawer = activeDrawer();
	if (event.key !== "Tab" || !drawer) return;
	const focusable = [
		...drawer.querySelectorAll<HTMLElement>("button, a[href], input, select, textarea, summary"),
	].filter(item => !item.matches(":disabled") && item.getClientRects().length > 0);
	const first = focusable[0];
	const last = focusable.at(-1);
	if (event.shiftKey && document.activeElement === first) {
		event.preventDefault();
		last?.focus();
	} else if (!event.shiftKey && document.activeElement === last) {
		event.preventDefault();
		first?.focus();
	}
});

appRoot.addEventListener("click", event => {
	const target = event.target;
	if (!(target instanceof Element)) return;
	if (!target.closest(".panel-overflow") || target.closest(".panel-overflow-actions button"))
		appRoot.querySelector(".panel-overflow[open]")?.removeAttribute("open");
	// A backdrop dismisses ordinary surfaces only. Approval decisions live in
	// explicit buttons, so clicking outside can never count as an answer.
	if (target.closest(".drawer-backdrop")) {
		const close = backdropTarget({
			activePanel: !!activePanel,
			previewSession: !!previewSession,
			sidebarOpen,
			searchOpen,
		});
		if (close === "panel") closePanel();
		else if (close === "preview") closeHistory();
		else if (close === "sidebar") closeSidebar();
		else if (close === "search") closeSearch();
		return;
	}
	const log = target.closest<HTMLButtonElement>("[data-transcript-log]");
	if (log?.dataset.transcriptLog) {
		void readJobLog(log.dataset.transcriptLog, log.id);
		appRoot.querySelector<HTMLElement>("#close-panel")?.focus({ preventScroll: true });
		return;
	}
	const entryAction = target.closest<HTMLButtonElement>("[data-entry-action]");
	if (entryAction) {
		const article = entryAction.closest<HTMLElement>("[data-entry-id]");
		const preview = entryAction.closest(".preview-transcript");
		const session = preview ? previewSession : state.session;
		const action = entryAction.dataset.entryAction;
		if (action === "quote" && article && session) {
			const source = (preview ? previewPage?.entries : state.transcript)?.find(
				item => item.id === article.dataset.entryId,
			);
			if (!source || source.streaming) return;
			const entry = displayEntry(session, source, preview ? "preview" : "main");
			const selected = selectionIn(article);
			const selection = window.getSelection?.();
			if (selection && !selection.isCollapsed && !selected) {
				pushNotice("warning", "请在同一条消息内选择需要的文字，或取消选择后引用全文。");
				return;
			}
			if (!selected && entry.truncated) {
				pushNotice("warning", "消息只显示了一部分。请选中需要的段落或先加载全文。");
				return;
			}
			const name = state.sessions.find(item => sameSession(item.key, session))?.title;
			const excerpt = quoteReference(
				[name, roleLabel(entry.role), "#" + session.sessionId.slice(-8)].filter(Boolean).join(" · "),
				selected ?? entryVisibleText(entry),
			);
			if (!sameSession(session, state.session) && name) excerpt.session = session;
			insertReference(excerpt);
			return;
		}
		if (action === "edit" && !preview) {
			const entry = latestRequest();
			if (entry && entry.id === article?.dataset.entryId) void editSentRequest(entry);
			return;
		}
		if (
			article?.dataset.entryId &&
			session &&
			(action === "more" || action === "all" || action === "copy" || action === "export")
		)
			void entryTextAction(action, session, article.dataset.entryId, preview ? "preview" : "main");
		return;
	}
	const button = target.closest<HTMLButtonElement>("[data-copy-code]");
	const code = button?.closest(".code-block")?.querySelector("code");
	if (button && code) {
		// A clipped entry only rendered its first 8,000 characters; copying the
		// code block would silently drop the tail.
		if (button.closest("[data-entry-truncated]")) {
			button.textContent = "内容已截断，请用全文复制";
			return;
		}
		if (!navigator.clipboard) {
			button.textContent = "请选中代码复制";
			return;
		}
		// Highlight spans are display-only; copy the original source text so
		// whitespace, entities and markup match exactly.
		const copyText = code.getAttribute("data-copy-text") ?? code.textContent ?? "";
		void navigator.clipboard.writeText(copyText).then(
			() => {
				button.textContent = "已复制";
			},
			() => {
				button.textContent = "复制失败";
			},
		);
	}
});

window.addEventListener("beforeunload", event => {
	if (taskFormDirty() || taskDraftCopies.size || pendingTaskDrafts.size) {
		event.preventDefault();
		event.returnValue = true;
	}
	if (draftDirty) void flushDraft();
});
