/**
 * Browser-safe protocol contract for the local GUI.
 *
 * Nothing here may import the SDK, the filesystem, the process environment or
 * any node module: the same file is loaded by the Bun server and by the browser
 * bundle. Runtime state stays in opaque ids; payloads never carry credentials.
 */

import type {
	ProjectAcceptance,
	ProjectCancellation,
	ProjectCancellationHistoryEntry,
	ProjectEvidence,
	ProjectFragmentRef,
	ProjectFragmentWire,
	ProjectStage,
	ProjectWaiting,
	SessionKey,
} from "@z9t/tasks-core";
import type { ProjectMemoryCommand } from "./project-memory";
import type { PersonalMemoryKind } from "./personal-memory";
import type { ChatSoul } from "./chat-soul";
import type { UiMode } from "./intelligent-ui/contract";

export type { ProjectFragmentRef, ProjectFragmentWire, ProjectStage, SessionKey } from "@z9t/tasks-core";
export { LEGACY_ACCEPTANCE_NOTE, MAX_TASK_FRAGMENTS, MAX_TASK_FRAGMENT_SNIPPET, MAX_TASK_NEXT_STEP_CHARS } from "@z9t/tasks-core";

export const GUI_PROTOCOL_VERSION = 1;
/** Maximum text accepted by `chat.submit`; recovery prompts share this bound. */
export const MAX_CHAT_MESSAGE_CHARS = 100_000;
export const GUI_LOOPBACK_HOST = "127.0.0.1";
/** The browser never receives an API key or a model credential object. */
export const GUI_FORBIDDEN_PAYLOAD_KEYS = ["apiKey", "auth", "credentials", "env", "token"] as const;

export type ApprovalMode = "manual" | "auto" | "full";
export type InteractionKind = "approval" | "tool-access" | "resource-access" | "question";
export type NoticeLevel = "info" | "warning" | "error";
export type RuntimeStatus = "idle" | "running" | "stopping";

export interface WorkspaceScope {
	kind: "workspace";
	projectId: string;
}

/** An executing runtime. Bumped whenever a preset/session activation hands control to a new worker. */
export interface RuntimeScope {
	kind: "runtime";
	projectId: string;
	presetId: string;
	sessionId: string;
	generation: number;
}

export type GuiTarget = WorkspaceScope | RuntimeScope;

export interface ModelSelection {
	provider: string;
	id: string;
	key?: string;
	thinkingLevel?: string;
}

export const MAX_SESSION_TITLE_CHARS = 120;
/** Attachment limits are duplicated by the worker so the browser cannot relax them. */
export const IMAGE_ATTACHMENT_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export const MAX_IMAGE_ATTACHMENTS = 4;
export const MAX_IMAGE_ATTACHMENT_BYTES = 6 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENT_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENT_NAME_CHARS = 200;

export type SessionOrganizationAction =
	| { kind: "rename"; title: string }
	| { kind: "pin"; pinned: boolean }
	| { kind: "archive"; archived: boolean }
	| { kind: "delete"; confirmed: true };

export interface SessionSummary {
	key: SessionKey;
	title: string;
	updatedAt: number;
	active: boolean;
	pinned?: boolean;
	archived?: boolean;
	outcome?: SessionOutcome;
}

export type SessionOutcome = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

/**
 * Capability preview shown before a preset switch. `network` and `search` mean
 * the preset exposes the tools; the saved policy can still disable networking.
 */
export interface PresetCapabilities {
	read: boolean;
	write: boolean;
	execute: boolean;
	network: boolean;
	search: boolean;
	mcp: boolean;
	tools: number;
	skills: number;
	instructions: number;
}

export interface PresetSummary {
	id: string;
	label: string;
	light: boolean;
	description?: string;
	capabilities?: PresetCapabilities;
}

export interface WorkspaceFolderWire {
	name: string;
	path: string;
}

export interface WorkspaceBrowseWire {
	path: string;
	parent?: string;
	directories: WorkspaceFolderWire[];
	recent: WorkspaceFolderWire[];
	truncated: boolean;
}

export interface WorkbenchSettingsValues {
	approval: "manual" | "auto";
	searchLimit: number;
	/** Answer presentation preference; omitted by older clients so saving preserves the stored value. */
	answerUi?: UiMode;
	/** Show the local project-task surface; omitted by older clients so saving preserves the stored value. */
	projectTasks?: boolean;
}

export interface WorkbenchSettingsWire extends WorkbenchSettingsValues {
	revision: string;
}

/**
 * What the resource list is actually telling the user:
 * - `active`: enabled and in the next request's tool/skill set;
 * - `enabled-inactive`: selected but not currently active (for example `goal`
 *   outside goal mode);
 * - `disabled`: not selected and no temporary grant;
 * - `temporary`: available only through a run-scoped grant;
 * - `scoped`: temporary cleanup access only for a specific background job;
 * - `unavailable`: cannot be used because configuration or the surface is missing.
 */
export type ResourceState =
	| "active"
	| "enabled-inactive"
	| "disabled"
	| "temporary"
	| "scoped"
	| "unavailable";

/** MCP grants are per connection or per tool; operations still ask separately. */
export type McpGrantScope = "connection" | "tool";

export interface ResourceSummary {
	kind: "tool" | "skill" | "mcp";
	key: string;
	enabled: boolean;
	temporary: boolean;
	label: string;
	description?: string;
	state?: ResourceState;
	/** Why this state holds, especially for unavailable or temporary resources. */
	stateReason?: string;
	server?: string;
	tool?: string;
	scope?: McpGrantScope;
	/** Human-readable lifetime for a temporary grant. */
	expires?: string;
}

export interface JobSummary {
	interactive?: boolean;
	/** Whether the live process will accept a line under the current policy. */
	inputState?: "ready" | "paused" | "confirm" | "revoked" | "closed";
	id: string;
	command: string;
	status: "running" | "succeeded" | "failed" | "cancelled" | "timed_out" | "interrupted";
	startedAt: number;
	exitCode?: number;
	failureSummary?: string;
}

export interface GoalSnapshot {
	objective: string;
	status: "active" | "paused" | "budget-limited" | "completed" | "dropped";
	tokensUsed: number;
	tokenBudget?: number;
}

/**
 * Why a model request failed, derived from the assistant stop reason and the
 * provider error text. The browser uses it to offer next steps; it never
 * replays tool work on its own.
 */
export type ModelFailureKind =
	| "credential"
	| "rate-limit"
	| "network"
	| "timeout"
	| "cancelled"
	| "config"
	| "unknown";

export interface RecoveryOperation {
	name: string;
	status: "succeeded" | "failed";
	/** Provider tool-call id; lets the browser bind a replay confirmation to exact calls. */
	callId?: string;
	/** Display-safe object the tool acted on (path or command summary). */
	target?: string;
	summary?: string;
}

export interface RecoveryUnknownOperation {
	name: string;
	callId?: string;
	target?: string;
}

/**
 * In-place recovery metadata attached to an error/stopped transcript entry.
 * Unknown calls have no recorded result; the default retry keeps every recorded
 * result and never runs a tool again. A replay is a separate, explicit action
 * bound to the exact failed call ids the user approved.
 */
export interface TranscriptRecovery {
	kind: ModelFailureKind;
	/** False when the request may not have reached the provider. */
	delivery: "confirmed" | "unconfirmed";
	retryable: boolean;
	completed: RecoveryOperation[];
	unknown: RecoveryUnknownOperation[];
	/** Full user prompt for edit-and-resend; entry text may be display-clipped. */
	prompt?: string;
	/** True when `prompt` itself was capped before crossing the wire. */
	promptTruncated?: boolean;
	/** True when the original prompt carried images that cannot be restored here. */
	promptHasImages?: boolean;
	/** True when completed or unknown operation lists were capped. */
	truncated?: boolean;
	/** Stable across live and restored history projections for dismissal. */
	key?: string;
}

/** The exact batch the runtime would replay, as planned before any strip. */
export interface RetryPlanWire {
	retryable: boolean;
	mode: "continue" | "replay";
	/** Display-safe details come from the actual batch, independent of the capped transcript preview. */
	calls: { callId: string; name: string; target?: string; lastResult?: string }[];
}

export interface TranscriptFileChange {
	kind: "added" | "modified";
	path: string;
	relativePath?: string;
	/** Diff for this individual write/edit call. */
	diff?: string;
	/** Journal entry for this call; absent in old transcripts or unverified writes. */
	changeId?: string;
	/** Turn that owns the journal entry, used to preview and restore the whole turn. */
	turn?: string;
	/** Overall change kind from the start of the turn (create-then-edit stays "added"). */
	turnKind?: "added" | "modified";
	/** Diff from the first recorded state of this path in the turn to the latest. */
	turnDiff?: string;
	turnDiffTruncated?: boolean;
	/** Recorded direct writes to this path in the turn. */
	turnOperations?: number;
}

/** A local image block attached to a history message; image bytes are served on demand. */
export interface TranscriptImageWire {
	/** Zero-based image block index inside the projected message content. */
	imageIndex: number;
	mimeType?: string;
	/** False when the stored block has no payload; `missingReason` then explains why. */
	available: boolean;
	missingReason?: string;
}

export interface ImageAttachmentWire {
	mimeType: string;
	/** Base64 payload without a data: prefix. */
	data: string;
	name?: string;
}

export interface TranscriptEntry {
	/** True only for a model reply that is still receiving text. */
	streaming?: boolean;
	/** Persisted message ID, present only for linkable history. */
	sourceId?: string;
	/**
	 * Visible execution boundary. Present on the entry that starts a main task
	 * or a chat-window dispatch so file changes are grouped by the work that
	 * produced them instead of being merged into one trailing summary.
	 */
	execution?: { kind: "main" | "chat-work"; label: string };
	/** A mid-turn steering message belongs to the current execution. */
	steering?: true;
	id: string;
	role: "user" | "assistant" | "tool" | "notice" | "custom";
	text: string;
	at: number;
	tool?: {
		name: string;
		callId?: string;
		status?: "running" | "succeeded" | "failed";
		summary?: string;
		path?: string;
		fileChange?: TranscriptFileChange;
		/** A direct file tool was denied before execution. Missing on older or uncertain failures. */
		deniedBeforeExecution?: true;
		job?: Pick<JobSummary, "id" | "command" | "status" | "exitCode">;
	};
	truncated?: boolean;
	/** Characters in the complete entry text when {@link text} is a clipped slice. */
	totalLength?: number;
	/** Character offset of {@link text} within the complete entry text. */
	shownOffset?: number;
	/** Characters of the complete entry text shown in {@link text} (marker excluded). */
	shownLength?: number;
	error?: boolean;
	forkable?: true;
	/** Present on failed/stopped replies; drives the in-place recovery actions. */
	recovery?: TranscriptRecovery;
	/** Persisted local images; never external URLs or inline base64 payloads. */
	images?: TranscriptImageWire[];
}

export interface TranscriptPage {
	v: 1;
	session: SessionKey;
	cursor: string | null;
	entries: TranscriptEntry[];
	newerCursor?: string;
	focus?: { entryId: string; start: number; end: number; sourceId?: string };
}

/** One bounded slice of a single entry's complete text. */
export interface TranscriptEntryText {
	v: 1;
	session: SessionKey;
	entryId: string;
	revision: string;
	/** Total characters in the complete entry text. */
	length: number;
	/** Character offset of {@link text} within the complete entry text. */
	offset: number;
	text: string;
	/** Offset of the next slice; absent when this slice reaches the end. */
	nextOffset?: number;
}

export interface TranscriptMatch {
	entryId?: string;
	revision: string;
	query: string;
	/** 1-based occurrence of the query inside the entry; defaults to the first. */
	occurrence?: number;
}

export interface SessionSearchHit {
	session: SessionKey;
	role?: "user" | "assistant";
	title: string;
	entryId?: string;
	revision: string;
	snippet: string;
	matchStart: number;
	matchEnd: number;
	/** Absolute offset of the match in the complete entry text. */
	entryOffset?: number;
	entryEnd?: number;
	/** Persisted message id of the matched entry, when the session is linkable. */
	sourceId?: string;
	/** 1-based occurrence inside the matched entry. */
	occurrence?: number;
	/** Total occurrences of the query inside the matched entry. */
	occurrences?: number;
}

export interface SessionSearchPage {
	hits: SessionSearchHit[];
	cursor?: string;
	unreadable: number;
	/** Distinct messages with at least one match in the searched scope. */
	messageCount?: number;
	/** Total occurrences in the searched scope (may exceed `hits`). */
	matchCount?: number;
	/** True when the scan or the returned occurrences were capped. */
	truncated?: boolean;
}

export interface InteractionOption {
	value: string;
	label: string;
	description?: string;
}

/** A denial reason is diagnostic context for the model, not new instructions. */
export const MAX_APPROVAL_REASON_CHARS = 2_000;
/** Display-only tool names can include long `mcp-call:<server>/<tool>` forms. */
export const MAX_APPROVAL_TOOL_CHARS = 2_000;
export const MAX_APPROVAL_REVIEW_CHARS = 4_000;
export const MAX_APPROVAL_PARAMETERS_CHARS = 2_000_000;
/** Display target bound; the exact value may travel separately in `detail`. */
export const MAX_APPROVAL_TARGET_CHARS = 20_000;
export const MAX_INTERACTION_DETAIL_CHARS = 100_000;
/** ask_user must enforce these before opening a card the validator would reject. */
export const MAX_INTERACTION_TITLE_CHARS = 4_000;
export const MAX_INTERACTION_OPTIONS = 50;
export const MAX_INTERACTION_OPTION_CHARS = 4_000;

/**
 * Why a human is looking at this request. `manual` is true when no reviewer ran
 * at all; its risk is then unknown and must not be presented as a judgement.
 */
export interface ApprovalReviewWire {
	risk: "low" | "medium" | "high" | "unknown";
	reason: string;
	manual: boolean;
}

/**
 * Structured approval context carried beside the frozen request. The GUI uses
 * it to explain the action, its isolation, and why escalation happened; the
 * full parameter object stays available for an expanded detail view.
 */
export interface ApprovalSummary {
	tool: string;
	kind: "read" | "write" | "execute" | "network" | "external" | "unknown";
	/** Exact target; for commands this is the complete command, never a summary. */
	target: string;
	cwd: string;
	parameters?: Record<string, unknown>;
	/** True while the command sandbox is active. */
	sandboxed: boolean;
	networkAllowed: boolean;
	timeoutMs?: number;
	review: ApprovalReviewWire;
}

/**
 * Browser-side answer. Only the request id and a whitelisted choice cross the
 * wire; the server re-validates against its frozen request before executing.
 * A reason is only meaningful with a denial and is returned to the model as
 * the tool error, so a denial is never interpreted as a stop.
 */
export type GuiInteractionAnswer =
	| { kind: "approval"; decision: "once" | "session" | "deny"; reason?: string }
	| { kind: "tool-access"; decision: "once" | "run" | "deny" }
	| { kind: "resource-access"; decision: "once" | "run" | "deny" }
	| { kind: "question"; status: "answered"; value: string }
	| { kind: "question"; status: "cancelled" };

export interface FileApprovalPreview {
	target: string;
	operation: "create" | "overwrite" | "replace";
	diff: string;
	addedLines?: number;
	removedLines?: number;
	replaceAll?: boolean;
	truncated: boolean;
	redacted?: boolean;
	hiddenControls?: boolean;
}

export interface PendingInteraction {
	requestId: string;
	scope: RuntimeScope;
	kind: InteractionKind;
	title: string;
	sideChannelId?: string;
	detail?: string;
	filePreview?: FileApprovalPreview;
	/** Structured context for approvals; older producers may omit it. */
	approvalSummary?: ApprovalSummary;
	options?: InteractionOption[];
	createdAt: number;
}

export interface ProjectRuleSourceWire {
	kind: "agents" | "instruction";
	path: string;
	loaded: boolean;
	reason?: string;
}

/** Read-only view of what the host actually loaded for project rules. */
export interface ProjectRulesSnapshot {
	cwd: string;
	surface: "workbench" | "terminal";
	mode: "agent" | "light";
	preset?: string;
	loaded: boolean;
	sources: ProjectRuleSourceWire[];
	/** Why AGENTS.md or selected instructions were skipped; absent when all loaded. */
	skipped?: string;
}

export interface WorkspaceSnapshot {
	projectId: string;
	cwd: string;
	sessions: SessionSummary[];
	/** Recent confirmed deletions for tabs that missed the live event. */
	deletedSessions?: SessionKey[];
	presets: PresetSummary[];
	resources: ResourceSummary[];
	tracesEnabled: boolean;
	recentWorkspaces?: WorkspaceFolderWire[];
	/** Configured model connections; selecting one is still a runtime command. */
	models?: ModelSummaryWire[];
	/** Current model's auth source and account, without any credential material. */
	modelAccess?: ModelAccessWire;
	projectRules?: ProjectRulesSnapshot;
	/** Correct next step when this surface cannot toggle or import a resource. */
	resourceNotice?: string;
	/** The worker runs the local simulated model (`--demo`); no paid/real request. */
	demo?: boolean;
	/** Whether the local project-task surface is enabled; absent means enabled for older workers. */
	projectTasks?: boolean;
}

export interface QueuedMessage {
	id: string;
	text: string;
	delivery?: "steer";
}

/**
 * A still-undelivered steering/follow-up message taken out of the agent queue
 * when the user stopped the turn. Paused messages never run on their own: the
 * user must resume (as a new submission) or discard each one.
 *
 * `queue` keeps the two original states visible instead of collapsing them:
 * - `steer`: 中途引导在停止前没有送达模型；
 * - `followUp`: 排队等待上一轮结束的后续指令。
 * Background jobs are tracked separately in `RuntimeSnapshot.jobs`.
 *
 * Paused state survives browser refresh/reconnect and worker restarts: the
 * worker persists entries (text + bounded image bytes) under that session's
 * local state directory (`state/<sessionId>/paused-messages.json`, mode 0600).
 * Loading never runs them automatically; only an explicit resume in the owning
 * project/preset/session can send one. Resume, discard or session deletion
 * removes the stored copy; each session keeps at most 20 entries (32 MiB file
 * budget, attachment image limits per message).
 */
export interface PausedMessage {
	id: string;
	/** True until the worker has durably stored this pause for later recovery. */
	memoryOnly?: boolean;
	/** Payloads stay out of snapshots and are reattached on resume. */
	imageCount?: number;
	text: string;
	queue: "steer" | "followUp";
	pausedAt: number;
}

export type CodeMode = "off" | "on" | "auto";

export type RuntimeActivity =
	| { kind: "preparing" | "model"; since: number; lastTool?: { name: string; failed: boolean } }
	| {
			kind: "thinking" | "reply" | "retry";
			since: number;
			/** Present on auto-retry activity so the browser can show the countdown. */
			attempt?: number;
			maxAttempts?: number;
			retryAt?: number;
			errorMessage?: string;
	  }
	| {
			kind: "compacting";
			since: number;
			reason?: RuntimeCompactionReason;
			action?: RuntimeCompactionAction;
	  }
	| { kind: "tool"; since: number; toolName: string; toolCallId: string };

/** One run-scoped capability grant; it is not an operation approval. */
export interface AuthorizationGrantSnapshot {
	kind: "tool" | "skill" | "mcp";
	key: string;
	label: string;
	/** `connection` and `tool` distinguish background MCP connections from tool grants. */
	scope?: McpGrantScope | "run";
	expires: string;
}

/**
 * The three authorization layers the user must be able to tell apart:
 * tools available to the run, temporary capability grants, and the approval
 * mode plus operation-level "session" grants (which expire at the next message).
 */
export interface AuthorizationSnapshot {
	/** Tools actually enabled for the next request, not every registered tool. */
	activeTools: string[];
	temporaryGrants: AuthorizationGrantSnapshot[];
	approvalMode: ApprovalMode;
	operationGrants: number;
	plan: boolean;
	light?: boolean;
}

export type RuntimeCompactionReason = "manual" | "threshold" | "overflow" | "idle" | "incomplete";
export type RuntimeCompactionAction = "context-full" | "remote" | "handoff" | "shake" | "snapcompact";

/** Compaction runs that the browser must not report as idle. */
export interface RuntimeCompactionSnapshot {
	running: boolean;
	since: number;
	reason?: RuntimeCompactionReason;
	action?: RuntimeCompactionAction;
	/** The last finished compaction in this session; cleared when a new one starts. */
	result?: {
		at: number;
		ok: boolean;
		aborted?: boolean;
		skipped?: boolean;
		willRetry?: boolean;
		message?: string;
	};
}

/** Auto-retry state, including the wait before the next attempt. */
export interface RuntimeRetrySnapshot {
	since: number;
	attempt: number;
	maxAttempts: number;
	/** Epoch ms when the next attempt is expected; absent once it is in flight. */
	retryAt?: number;
	errorMessage?: string;
}

export type ModelPricingStatus = "fixed" | "free" | "included" | "variable" | "unknown";

/**
 * Lightweight usage strip. Context numbers are local estimates. `pricing`
 * describes the active model only; session cost is accumulated per call by
 * the model that actually produced it, so switching to a free model never
 * hides earlier spending. `costUsd` is the legacy complete-total field and is
 * omitted while some calls are unpriced; `accumulatedCostUsd` keeps the known
 * amount and `unpricedCalls` / `costPartial` mark missing pricing or usage.
 */
export interface RuntimeUsageSnapshot {
	context?: { tokens: number; contextWindow: number; percent: number; estimated: true };
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	/** Legacy complete estimated total; absent when any call is unpriced. */
	costUsd?: number;
	/** Active model's billing status. */
	pricing: ModelPricingStatus;
	/** Estimated USD of priced calls across the whole session, independent of the active model. */
	accumulatedCostUsd?: number;
	/** Calls with unknown pricing, unknown model or missing usage (excluded from accumulatedCostUsd). */
	unpricedCalls?: number;
	/** True when `accumulatedCostUsd` is a lower bound because some calls are unpriced. */
	costPartial?: boolean;
}

export interface PlanVersion {
	id: string;
	version: number;
	started?: boolean;
}

export interface RuntimeSnapshot {
	latestPlan?: PlanVersion;
	planReplyId?: string;
	scope: RuntimeScope;
	session: SessionKey;
	status: RuntimeStatus;
	steeringRunId?: string;
	chatWorkRunning?: boolean;
	reviewRunning?: boolean;
	activity?: RuntimeActivity;
	model?: ModelSelection;
	thinkingLevels?: string[];
	plan: boolean;
	codeMode?: CodeMode;
	permissions: ApprovalMode;
	/** Absent on older workers, which cannot accept a versioned terminal review. */
	terminalRevision?: number;
	/** Display-only state; it never changes policy by itself. */
	authorization?: AuthorizationSnapshot;
	jobs: JobSummary[];
	queuedMessages?: QueuedMessage[];
	/** Stopped but undelivered messages; they never run until explicitly resumed. */
	pausedMessages?: PausedMessage[];
	pausedCleanupPending?: boolean;
	/** Current model's auth source/account; refreshed with every model change. */
	modelAccess?: ModelAccessWire;
	/** The last stop could not confirm the main turn stopped; cleared by a new run. */
	stopUnconfirmed?: boolean;
	goal?: GoalSnapshot;
	outcome?: SessionOutcome;
	/** Token/context/cost estimate for the current session. */
	usage?: RuntimeUsageSnapshot;
	/** Compaction state, including the last completion or failure. */
	compaction?: RuntimeCompactionSnapshot;
	/** Auto-retry countdown; status is `running` while this is present. */
	retry?: RuntimeRetrySnapshot;
	/** Error/stopped entry ids whose recovery actions the user dismissed. */
	dismissedRecovery?: string[];
	/** Effective answer-card mode of the running worker; absent on older workers. */
	answerUi?: UiMode;
}

export interface ProjectTaskSnapshot {
	id: string;
	title: string;
	stage: ProjectStage;
	focused: boolean;
	revision: number;
}

export type ProjectEvidenceWire = ProjectEvidence;

export type ProjectWaitingWire = ProjectWaiting;

/** One sign-off: the criteria snapshot that was accepted and the evidence given. */
export type ProjectAcceptanceWire = ProjectAcceptance;

/** A cancellation is a work conclusion; the task stays readable and reversible. */
export type ProjectCancellationWire = ProjectCancellation;

/** A past cancellation kept after reopening, independent of the current state. */
export type ProjectCancellationHistoryWire = ProjectCancellationHistoryEntry;

export interface CriteriaVersionWire {version:number;at:number;items:{id:string;text:string}[]}
export interface TaskCheckWire {
	id:string;
	criterionIds:string[];
	criteriaVersion:number;
	runId:string;
	summary:string;
	verdict:"pass"|"fail";
	at:number;
	source:{kind:"test"|"screenshot"|"report"|"user";id:string;revision:string;available:boolean};
	revisionRef:TaskVersionWire;
}
export type TaskVersionWire={kind:"commit";commit:string}|{kind:"working";base:string|null;digest:string}|{kind:"unknown"};
export interface ReviewFindingWire {
	id:string;
	kind:"existing"|"new"|"unknown";
	criterionIds:string[];
	scope:string;
	reproduction:string;
	expected:string;
	actual:string;
	evidence:string;
	suggestion:string;
}
export interface ReworkSelectionWire {findings:string[];discoveries:{findingId:string;action:"include"|"separate"|"pending"}[]}
export interface TaskReviewWire {
	reviewId:string;taskId:string;inspectedRunId:string;criteriaVersion:number;
	targetSession:SessionKey;reviewer:SessionKey;criteriaIds:string[];checked:TaskVersionWire;
	modelId:string;sameModel:boolean|null;
	findings?:ReviewFindingWire[];
	verdict?:"pass"|"changes"|"unknown";
	completedAt?:number;
}
export interface ProjectTaskWire extends ProjectTaskSnapshot {
	reviews?:TaskReviewWire[];
	rework?:{reviewId:string;selection:ReworkSelectionWire};
	criteriaHistory?:CriteriaVersionWire[];
	checks?:TaskCheckWire[];
	number?: number;
	description?: string;
	nextStep?: string;
	acceptance: string[];
	evidence: ProjectEvidenceWire[];
	sessions: (SessionKey & { title?: string })[];
	fragments?: ProjectFragmentWire[];
	waiting?: ProjectWaitingWire;
	/** Newest last; every acceptance keeps its own criteria snapshot and evidence. */
	acceptances?: ProjectAcceptanceWire[];
	cancelled?: ProjectCancellationWire;
	/** Cancellations kept after reopening; current cancellation remains separate. */
	cancellationHistory?: ProjectCancellationHistoryWire[];
	/** Archived tasks stay intact but do not count toward progress or focus slots. */
	archivedAt?: number;
	updatedAt: number;
}

export interface TaskStartWire {
	briefStamp?:string;
	projectId: string;
	taskId: string;
	requestId: string;
	expectedRevision: number;
}

export interface TaskRunWire {
	role?:"implementation"|"review"|"rework";
	modelId?:string;
	criteriaVersion?:number|null;
	runId: string;
	requestId: string;
	taskId: string;
	session: { presetId: string; sessionId: string };
	state: "preparing" | "running" | "approval" | "answer" | "finished" | "failed" | "stopped" | "interrupted" | "unverified";
	sequence: number;
	preparedAt: number;
	startedAt: number | null;
	endedAt: number | null;
	manualEnd?:{note:string;at:number};
	manualCheck?: { observed: "accepted" | "rejected"; note: string; at: number };
}

export interface ProjectSnapshotWire {
	runs?: TaskRunWire[];
	checkedRevision?:TaskVersionWire;
	v: 1;
	projectId: string;
	workspace: string;
	revision: number;
	tasks: ProjectTaskWire[];
	updatedAt: number;
}

export type ProjectApplyCommandWire =
	| {type:"finishReview";taskId:string;reviewId:string;findings:ReviewFindingWire[];verdict:"pass"|"changes"|"unknown"}
	| {type:"planRework";taskId:string;reviewId:string;selection:ReworkSelectionWire}
	| {type:"reconcileRun";taskId:string;requestId:string;observed:"accepted"|"rejected"|"interrupted";note:string;confirmed:true}
	| { type: "create"; title: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "update"; taskId: string; title?: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "stage"; taskId: string; stage: Exclude<ProjectStage, "done"> }
	| { type: "focus"; taskId: string; focus: boolean }
	| { type: "waiting"; taskId: string; waiting?: ProjectWaitingWire }
	| { type: "startSession"; taskId: string; session: SessionKey }
	| { type: "linkSession"; taskId: string; session: SessionKey }
	| { type: "unlinkSession"; taskId: string; session: SessionKey }
	| { type: "attachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| { type: "detachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| { type: "recordCheck";taskId:string;runId:string;criteriaVersion:number;criterionIds:string[];verdict:"pass"|"fail";summary:string }
	| { type: "accept"; taskId: string; evidence: { kind: "user"; summary: string };signOff?:{runId:string;criteriaVersion:number;confirmed:true;exceptions:{criterionId:string;reason:string}[]} }
	| { type: "cancel"; taskId: string; reason: string }
	| { type: "archive"; taskId: string }
	| { type: "restore"; taskId: string }
	| { type: "reopen"; taskId: string };

export interface DraftKeyWire extends SessionKey {
	channelId: string;
}

export interface UiViewWire {
	session?: SessionKey;
	panel?: "project" | "sidechat" | "trace" | "runtime";
	taskId?: string;
	scrollAnchors?: Record<string, number>;
}

export interface DraftEntryWire {
	key: DraftKeyWire;
	text: string;
	updatedAt: number;
}

export interface WorkspaceUiStateWire {
	v: 1;
	revision: number;
	view: UiViewWire;
	drafts: DraftEntryWire[];
	updatedAt: number;
}

/** Patch semantics: omitted fields stay untouched; `text: null` deletes a draft. */
export interface UiStateUpdateWire {
	view?: UiViewWire;
	drafts?: { key: DraftKeyWire; text: string | null }[];
}

export interface ModelSummaryWire {
	key: string;
	provider: string;
	id: string;
	label: string;
	configured: boolean;
	/** True when the active catalog entry accepts image input. */
	supportsImages?: boolean;
}

export type ResearchAcquisition = "search" | "fetched" | "local" | "legacy" | "mcp";

export interface ResearchSourceCoverageWire {
	acquisition: ResearchAcquisition;
	fetchedBytes: number | null;
	fetchTruncated: boolean | null;
	extractedChars: number;
	/** Null when unparsed PDF pages or an old record prevent an exact count. */
	totalChars: number | null;
	extractionTruncated: boolean | null;
	totalPages?: number;
	extractedPages?: number;
	truncatedPages?: number[];
}

export interface ResearchSourceRangeWire {
	offset: number;
	end: number;
	totalChars: number;
	nextOffset?: number;
	page?: number;
	nextPage?: number;
	truncated: boolean;
}

export interface ResearchReportReferenceWire {
	at: string;
	claims: { text: string; inference: boolean }[];
}

export interface ResearchSourceSummaryWire {
	id: string;
	title: string;
	url?: string;
	finalUrl?: string;
	path?: string;
	retrievedAt: string;
	publishedAt?: string;
	/** True only for a source whose body was actually acquired, not a search snippet. */
	read: boolean;
	coverage: ResearchSourceCoverageWire;
	/** The excerpt currently shown in the source list. */
	range: ResearchSourceRangeWire;
	reportReferences: ResearchReportReferenceWire[];
}

export interface ResearchSourceListWire {
	sources: ResearchSourceSummaryWire[];
	/** Total sources in this session's store, including ones outside this page. */
	total: number;
	limit: number;
	/** Zero-based offset of this page, newest first. */
	offset: number;
	/** Offset for the next older page, when one exists. */
	nextOffset?: number;
	truncated: boolean;
}

export interface ResearchSourceDetailWire extends ResearchSourceSummaryWire {
	text: string;
	range: ResearchSourceRangeWire;
}

export interface AttachmentImageWire {
	mimeType: string;
	dataUrl: string;
	bytes: number;
}

export interface TraceTimingsWire {
	payloadReadyMs?: number;
	responseHeadersMs?: number;
	firstSseEventMs?: number;
}

export interface TraceSummaryWire {
	id: string;
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
	status: string;
	model: { provider: string; id: string };
	requestCount: number;
	httpStatuses: number[];
	truncated: boolean;
	timings?: TraceTimingsWire;
	transportAttempts: number;
}

export interface TraceDetailWire extends TraceSummaryWire {
	requests: { body: unknown; truncated: boolean }[];
	notes: string[];
}

export interface TraceCompareWire {
	left: string;
	right: string;
	diff: string;
	truncated: boolean;
}

/** A one-shot answer to the worker's frozen proposal, never a general permission grant. */
export const SIDE_CHAT_DISPATCH = "sidechat-dispatch";

export interface SideChatWorkWire {
	id: string;
	channelId: string;
	status: "queued" | "running" | "completed" | "failed" | "interrupted";
	replyText?: string;
	at: number;
}

export interface SideChatReplyWire {
	channelId: string;
	conversationKey: string;
	replyText: string;
	at: number;
	scope: RuntimeScope;
	work?: SideChatWorkWire;
}

/** One persisted prompt/reply pair the browser may show as chat context. */
export interface SideChatRecordWire {
	channelId: string;
	prompt: string;
	replyText: string;
	at: number;
}

/** A local chat group in the current project/preset/session. */
export interface SideChatGroupWire {
	channelId: string;
	records: number;
	lastAt: number;
}

export interface SideChatHistoryWire {
	channelId: string;
	records: SideChatRecordWire[];
	groups: SideChatGroupWire[];
	/** True when every record above is included as model history. */
	includeHistory: boolean;
	/** Leading records that are display-only because a context reset cut them off. */
	excludedRecords: number;
	warning?: string;
}

/** Visible phases of one preset switch; "saving" is emitted by the browser. */
export type PresetSwitchPhase = "saving" | "preparing" | "activating" | "restoring" | "ready" | "failed";

export interface PresetSwitchProgressWire {
	phase: PresetSwitchPhase;
	presetId: string;
	previousPresetId?: string;
	sessionId?: string;
	previousSessionId?: string;
	message?: string;
}

export interface GuiSnapshot {
	v: 1;
	serverEpoch: string;
	/** Monotonic within one server epoch; events at or below it are already reflected. */
	cursor: number;
	workspace: WorkspaceSnapshot;
	runtime?: RuntimeSnapshot;
	/** Recent entries in the active session, including any current partial reply. */
	transcript?: TranscriptEntry[];
	pending: PendingInteraction[];
	/** Bootstrap copies so a first paint does not wait for a second round trip. */
	project?: ProjectSnapshotWire;
	ui?: WorkspaceUiStateWire;
}

export interface GuiCommandMeta {
	v: typeof GUI_PROTOCOL_VERSION;
	commandId: string;
	/** Control lease holder; stale controllers cannot mutate anything. */
	controllerId: string;
}

export type RestoreActionWire = "delete" | "overwrite" | "recreate";

/** One path in a recorded turn. Text changes are recorded; command effects are not. */
export interface ChangeFileWire {
	path: string;
	relativePath?: string;
	/** The final recorded state equals the initial state, so restore will not write this path. */
	unchanged?: true;
	action: RestoreActionWire;
	/** Recorded direct writes to this path in the turn. */
	changes: number;
	firstAt: string;
	lastAt: string;
	/** Present in preview/list only when a bounded diff fits the response budget. */
	diff?: string;
	truncated?: boolean;
	/** True when the response budget omitted this file's diff. */
	diffOmitted?: boolean;
}

export interface ChangeTurnWire {
	turn: string;
	firstAt: string;
	lastAt: string;
	changes: number;
	files: ChangeFileWire[];
	deleteCount: number;
	overwriteCount: number;
	recreateCount: number;
}

export interface ChangesViewWire {
	/**
	 * Digest over all pending journal IDs, for staleness display only. Restore
	 * expects the ChangesPreviewWire.revision for the selected turn/file, which
	 * hashes only those pending IDs, not this list-wide value.
	 */
	revision: string;
	turns: ChangeTurnWire[];
	/** What this feature does and does not restore. */
	boundary: string;
}

export interface ChangesPreviewWire {
	revision: string;
	turn: string;
	/** Absent when the preview covers the whole turn. */
	path?: string;
	firstAt: string;
	lastAt: string;
	changes: number;
	files: ChangeFileWire[];
	deleteCount: number;
	overwriteCount: number;
	recreateCount: number;
	boundary: string;
}

export type RestoreFileStatusWire = "restored" | "unchanged" | "conflict" | "pending";

export interface ChangesRestoreWire {
	revision: string;
	turn: string;
	path?: string;
	files: {
		path: string;
		relativePath?: string;
		action: RestoreActionWire;
		status: RestoreFileStatusWire;
		message?: string;
	}[];
	restored: number;
	/** Selected files already at their pre-turn state; no write was needed. */
	unchanged: number;
	conflict: number;
	pending: number;
	/** True only when every selected file is now at its pre-turn state. */
	complete: boolean;
	boundary: string;
}

export interface ReviewScopeOptions {
	base?: string;
	excludedPaths?: string[];
}

export type GuiCommand = GuiCommandMeta &
	(
		| { type: "sessions.list"; target: WorkspaceScope }
		| {
				type: "sessions.read";
				target: WorkspaceScope;
				session: SessionKey;
				cursor?: string;
				match?: TranscriptMatch;
				sourceId?: string;
		  }
		| {
				type: "sessions.entry";
				target: WorkspaceScope;
				session: SessionKey;
				entryId: string;
				sourceId?: string;
				/** Character offset of the requested slice; the server stays bounded. */
				offset?: number;
		  }
		| { type: "sessions.search"; target: WorkspaceScope; query: string; cursor?: string; session?: SessionKey }
		| { type: "sessions.new"; target: WorkspaceScope; reviewTask?:{taskId:string;runId:string;expectedRevision:number} }
		| { type: "sessions.fork"; target: WorkspaceScope; session: SessionKey; sourceId?: string }
		| { type: "sessions.activate"; target: WorkspaceScope; session: SessionKey }
		| { type: "sessions.organize"; target: WorkspaceScope; session: SessionKey; action: SessionOrganizationAction }
		| { type: "resources.read"; target: WorkspaceScope }
		| { type: "resources.revoke"; target: WorkspaceScope; kind: "tool" | "skill" | "mcp"; key: string }
		| { type: "research.list"; target: WorkspaceScope; offset?: number; limit?: number }
		| {
				type: "research.read";
				target: WorkspaceScope;
				sourceId: string;
				offset?: number;
				limit?: number;
				page?: number;
		  }
		| {
				type: "attachments.read";
				target: WorkspaceScope;
				session: SessionKey;
				sourceId: string;
				imageIndex: number;
		  }
		| { type: "traces.list"; target: WorkspaceScope }
		| { type: "traces.read"; target: WorkspaceScope; traceId: string }
		| { type: "traces.compare"; target: WorkspaceScope; left: string; right: string }
		| { type: "project.read"; target: WorkspaceScope; brief?:{taskId:string;session:SessionKey} }
		| { type: "project.apply"; target: WorkspaceScope; expectedRevision: number; command: ProjectApplyCommandWire }
		| { type: "memory.read"; target: WorkspaceScope }
		| { type: "memory.apply"; target: WorkspaceScope; expectedRevision: number; command: ProjectMemoryCommand }
		| { type: "ui.read"; target: WorkspaceScope }
		| { type: "ui.save"; target: WorkspaceScope; expectedRevision: number; update: UiStateUpdateWire }
		| {
				type: "terminal.run";
				target: RuntimeScope;
				command: string;
				cwd: string;
				permissions: ApprovalMode;
				terminalRevision: number;
				confirmed: true;
		  }
		| { type: "terminal.input"; target: RuntimeScope; jobId: string; line: string; terminalRevision: number }
		| { type: "terminal.resumeInput"; target: RuntimeScope; jobId: string; terminalRevision: number; confirmed: true }
		| { type: "files.openRoot"; target: WorkspaceScope }
		| { type: "jobs.list"; target: WorkspaceScope }
		| { type: "jobs.output"; target: WorkspaceScope; jobId: string; cursor?: number }
		| { type: "jobs.stop"; target: WorkspaceScope; jobId: string }
		| { type: "presets.select"; target: WorkspaceScope; presetId: string; sessionId?: string }
		| { type: "workspaces.browse"; target: WorkspaceScope; path?: string }
		| { type: "workspaces.select"; target: WorkspaceScope; path: string; session?: SessionKey }
		| { type: "workspaces.sessions"; target: WorkspaceScope; path: string }
		| { type: "settings.read"; target: WorkspaceScope }
		| { type: "settings.save"; target: WorkspaceScope; revision: string; values: WorkbenchSettingsValues }
		| { type: "files.list"; target: WorkspaceScope; path?: string; query?: string; offset?: number }
		| { type: "files.preview"; target: WorkspaceScope; path: string; offset?: number }
		| { type: "files.open"; target: WorkspaceScope; path: string }
		| { type: "changes.list"; target: WorkspaceScope }
		| { type: "changes.preview"; target: WorkspaceScope; turn: string; path?: string }
		| {
				type: "changes.restore";
				target: WorkspaceScope;
				turn: string;
				path?: string;
				/** Digest from the preview for the selected turn/file; a changed journal is a conflict. */
				revision: string;
				/** The browser shows the delete/overwrite/recreate preview before setting this. */
				confirmed: true;
		  }
		| ({ type: "chat.submit"; target: RuntimeScope; text: string; images?: ImageAttachmentWire[]; taskStart?: TaskStartWire } & (
				| { delivery?: undefined }
				| { delivery: "steer"; steeringRunId: string }
		  ))
		| { type: "chat.queue.pause"; target: RuntimeScope; queueId: string }
		| { type: "chat.queue.remove"; target: RuntimeScope; queueId: string }
		| { type: "chat.paused.draft"; target: RuntimeScope; pauseId: string; expectedRevision: number }
		| { type: "chat.paused.read"; target: RuntimeScope; pauseId: string }
		| {
				type: "chat.paused.edit";
				target: RuntimeScope;
				pauseId: string;
				text: string;
				images?: ImageAttachmentWire[];
		  }
		| { type: "chat.paused.resume"; target: RuntimeScope; pauseId: string }
		| { type: "chat.paused.discard"; target: RuntimeScope; pauseId: string }
		| ({ type: "project.diff"; target: RuntimeScope } & ReviewScopeOptions)
		| ({
				type: "project.review";
				target: RuntimeScope;
				confirmed: true;
				snapshotId: string;
				comment?: string;
		  } & ReviewScopeOptions)
		| { type: "project.review.history"; target: RuntimeScope }
		| { type: "project.review.cancel"; target: RuntimeScope }
		| { type: "chat.stop"; target: RuntimeScope }
		| {
				type: "chat.retry";
				target: RuntimeScope;
				recoveryId?: string;
				/**
				 * Explicit tool replay after the user approved this exact failed
				 * batch. Omitted means continue: keep results, run no tool again.
				 */
				replay?: { callIds: string[] };
		  }
		| { type: "chat.retry.plan"; target: RuntimeScope; recoveryId: string }
		| { type: "chat.compact"; target: RuntimeScope }
		| { type: "chat.recovery.dismiss"; target: RuntimeScope; recoveryId: string }
		| { type: "goal.read"; target: RuntimeScope }
		| { type: "goal.pause"; target: RuntimeScope }
		| { type: "goal.resume"; target: RuntimeScope }
		| { type: "goal.drop"; target: RuntimeScope }
		| { type: "interaction.answer"; target: RuntimeScope; requestId: string; answer: GuiInteractionAnswer }
		| { type: "model.select"; target: RuntimeScope; model: ModelSelection }
		| { type: "plan.submit"; target: RuntimeScope; id: string }
		| { type: "plan.read"; target: RuntimeScope; id: string }
		| { type: "plan.execute"; target: RuntimeScope; id: string; confirmed: true }
		| { type: "mode.setPlan"; target: RuntimeScope; plan: boolean }
		| { type: "mode.setCode"; target: RuntimeScope; mode: CodeMode }
		| { type: "permissions.set"; target: RuntimeScope; mode: ApprovalMode; confirmed?: boolean }
		| { type: "traces.setEnabled"; target: RuntimeScope; enabled: boolean }
		| { type: "sidechat.submit"; target: RuntimeScope; channelId: string; prompt: string; allowDispatch?: boolean }
		| { type: "sidechat.stop"; target: RuntimeScope; channelId: string }
		| { type: "sidechat.work"; target: RuntimeScope; channelId: string }
		| { type: "sidechat.history"; target: RuntimeScope; channelId: string }
		| { type: "sidechat.context"; target: RuntimeScope; channelId: string; includeHistory: boolean }
		| { type: "sidechat.soul.set"; target: RuntimeScope; channelId: string; soul: ChatSoul }
		| { type: "personal.read"; target: RuntimeScope }
		| { type: "personal.save"; target: RuntimeScope; document: PersonalMemoryKind; text: string; revision: string }
		| { type: "personal.access"; target: RuntimeScope; destinationId: string; allow: boolean }
	);

export type GuiCommandType = GuiCommand["type"];

export type WorkspaceCommand = Extract<GuiCommand, { target: WorkspaceScope }>;
export type RuntimeCommand = Extract<GuiCommand, { target: RuntimeScope }>;

export interface CommandResult {
	commandId: string;
	ok: boolean;
	code?: string;
	message?: string;
	/** Values that only the issuing command needs; never a whole runtime snapshot. */
	data?: Record<string, unknown>;
}

export interface GuiEventEnvelope<T extends string = string, P = unknown> {
	v: typeof GUI_PROTOCOL_VERSION;
	serverEpoch: string;
	seq: number;
	target: GuiTarget;
	type: T;
	payload: P;
}

export type GuiEvent =
	| GuiEventEnvelope<"snapshot", GuiSnapshot>
	| GuiEventEnvelope<"session.deleted", { session: SessionKey }>
	| GuiEventEnvelope<"sessions", { sessions: SessionSummary[] }>
	| GuiEventEnvelope<"resources", { resources: ResourceSummary[]; tracesEnabled: boolean; resourceNotice?: string }>
	| GuiEventEnvelope<"transcript.replace", TranscriptPage>
	| GuiEventEnvelope<"transcript.delta", { session: SessionKey; entries: TranscriptEntry[] }>
	| GuiEventEnvelope<"transcript.append", { session: SessionKey; entries: TranscriptEntry[] }>
	| GuiEventEnvelope<"transcript.remove", { session: SessionKey; entryIds: string[] }>
	| GuiEventEnvelope<"runtime", RuntimeSnapshot>
	| GuiEventEnvelope<"jobs", { jobs: JobSummary[] }>
	| GuiEventEnvelope<"interaction", PendingInteraction>
	| GuiEventEnvelope<"interaction.settled", { requestId: string }>
	| GuiEventEnvelope<"project", ProjectSnapshotWire>
	| GuiEventEnvelope<"ui", WorkspaceUiStateWire>
	| GuiEventEnvelope<"notice", { message: string; level: NoticeLevel }>
	| GuiEventEnvelope<"preset.switch", PresetSwitchProgressWire>
	| GuiEventEnvelope<"error", { code: string; message: string }>;

export interface GuiBootstrap {
	/** One-shot ticket exchanged for the session credential before the socket opens. */
	ticket: string;
	url: string;
	serverEpoch: string;
}

/**
 * Purpose/auth shape of one provider entry, shared by the terminal and browser
 * first-login pickers. Search services never add chat models, and local
 * endpoints do not need a cloud account.
 */
export type ModelProviderGroup = "subscription" | "api-key" | "local" | "search";

/** One provider choice with the information a new user needs before signing in. */
export interface ModelProviderWire {
	id: string;
	name: string;
	group: ModelProviderGroup;
	/** What this provider is for, in plain language. */
	description: string;
	/** Which account, subscription or key the user must hold. */
	credential: string;
	/** What becomes available after a successful authorization. */
	enables: string;
	/** True when this product already stores a credential for the provider. */
	connected?: boolean;
	/** Non-secret account label (email/org) for display only. */
	account?: string;
}

export interface ModelLoginView {
	providers: readonly ModelProviderWire[];
	status: "choose" | "waiting" | "starting" | "ready";
	message?: string;
	canRetry?: boolean;
	/** Provider of the current attempt or failure, so the UI keeps the choice visible. */
	provider?: string;
	/** One-shot marker that a management login/logout finished; cleared after delivery. */
	completed?: boolean;
	url?: string;
	instructions?: string;
	prompt?: { id: string; message: string; placeholder?: string; secret?: boolean; allowEmpty?: boolean };
}

export type ModelLoginRequest =
	| { action: "read" | "cancel" | "retry"; manage?: boolean }
	| { action: "start"; provider: string; manage?: boolean }
	| { action: "logout"; provider: string }
	| { action: "refresh" }
	| { action: "answer"; id: string; value: string; manage?: boolean };

/** Current model account state, derived from the worker's credential store. */
export interface ModelAccessWire {
	key: string;
	provider: string;
	modelId: string;
	label: string;
	mode: "native" | "connections" | "demo";
	/** Structured origin of the credential; `none` when the current model has no usable auth. */
	authSource: "oauth" | "api_key" | "env" | "config" | "runtime" | "demo" | "none";
	/** Human-readable Chinese label for the source above. */
	authLabel: string;
	/** Non-secret account identity for OAuth logins (email/org/project). */
	account?: string;
	/** Every stored account label for this provider; sign-out removes all of them. */
	accounts?: string[];
	/** Stored credential rows behind this provider (0 for demo/connections). */
	credentialCount: number;
	/** Environment variable name when the source is `env`. */
	envVar?: string;
	/** True when the current model still has a credential usable by the next request. */
	currentAvailable: boolean;
	/** True when the workbench can remove this provider's stored credential. */
	canSignOut: boolean;
	/** Why sign-out is unavailable, or what remains after a partial sign-out. */
	signOutReason?: string;
}

/** Result of removing a provider's stored credentials from the workbench. */
export interface ModelLogoutResultWire {
	provider: string;
	/** Number of stored credential rows removed. */
	removed: number;
	/** Model key the active session switched to after losing the previous credential. */
	switchedTo?: string;
	/** True when the active model still has a usable credential. */
	currentAvailable: boolean;
	/** Auth source that still supplies a key after the stored rows were removed. */
	remainingSource?: string;
}

/** The last failure that still belongs to the current turn. */
export function latestRecoveryEntry(entries: readonly TranscriptEntry[]): TranscriptEntry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.recovery) return entry;
		if (entry.role === "user" || entry.role === "assistant") return undefined;
	}
	return undefined;
}
