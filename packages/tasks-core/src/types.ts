import type { ReviewScope, ClosedReview, ReworkSelection } from "./review";
import type { CriteriaSnapshot, CriterionEvidence, SignedReview, UserException } from "./acceptance";

export const PROJECT_SCHEMA_VERSION = 1;
export const MAX_FOCUSED_TASKS = 3;
export const MAX_TASK_FRAGMENTS = 100;
export const MAX_TASK_FRAGMENT_SNIPPET = 240;
export const MAX_TASK_NEXT_STEP_CHARS = 240;
export const LEGACY_ACCEPTANCE_NOTE = "旧版记录，原始条件未核实";

export interface SessionKey {
	presetId: string;
	sessionId: string;
}

export interface ProjectFragmentRef {
	session: SessionKey;
	sourceId: string;
}

export interface ProjectFragmentWire extends ProjectFragmentRef {
	role: "user" | "assistant";
	snippet: string;
	at: number;
}

export type ProjectStage = "queued" | "active" | "review" | "done";
export type ProjectEvidenceKind = "agent" | "check" | "user";
export type ProjectWaitingKind = "user" | "approval" | "answer" | "dependency";

export interface SessionLink extends SessionKey {
	linkedAt: number;
}

export interface ProjectEvidence {
	kind: ProjectEvidenceKind;
	summary: string;
	at: number;
	/** Optional session that produced the evidence. */
	session?: SessionKey;
}

export interface ProjectWaiting {
	kind: ProjectWaitingKind;
	reason: string;
}

/** A sign-off record: criteria are snapshotted so later edits cannot inherit it. */
export interface ProjectAcceptance {
	review?: SignedReview;
	version: number;
	at: number;
	criteria: string[];
	evidence: string;
	/** Inferred from pre-versioned history; the original criteria were not verified. */
	legacy?: boolean;
	/** Legacy record with no known timestamp; `at` is only a storage fallback. */
	atUnknown?: boolean;
}

/** A cancellation concludes the work without counting as delivery. */
export interface ProjectCancellation {
	reason: string;
	at: number;
}

/** A past cancellation kept after reopening; the current state stays separate. */
export interface ProjectCancellationHistoryEntry {
	reason: string;
	at: number;
	reopenedAt?: number;
}

/** Archived and cancelled work stays readable but is not part of daily progress. */
export function isDailyTask(task: Pick<ProjectTask, "archivedAt" | "cancelled">): boolean {
	return task.archivedAt === undefined && !task.cancelled;
}

export function dailyProjectTasks<T extends Pick<ProjectTask, "archivedAt" | "cancelled">>(tasks: readonly T[]): T[] {
	return tasks.filter(isDailyTask);
}

export interface ProjectTask {
	reviews?: (ReviewScope | ClosedReview)[];
	rework?: { reviewId: string; selection: ReworkSelection };
	criteriaHistory?: CriteriaSnapshot[];
	checks?: CriterionEvidence[];
	number?: number;
	/** Stable across stage/links/updates; never derived from array position. */
	id: string;
	title: string;
	description?: string;
	nextStep?: string;
	stage: ProjectStage;
	focus: boolean;
	acceptance: string[];
	evidence: ProjectEvidence[];
	sessions: SessionLink[];
	fragments?: ProjectFragmentWire[];
	waiting?: ProjectWaiting;
	acceptances?: ProjectAcceptance[];
	cancelled?: ProjectCancellation;
	cancellationHistory?: ProjectCancellationHistoryEntry[];
	archivedAt?: number;
	createdAt: number;
	updatedAt: number;
	revision: number;
}

export interface ProjectSnapshot {
	schemaVersion: typeof PROJECT_SCHEMA_VERSION;
	projectId: string;
	workspace: string;
	revision: number;
	tasks: ProjectTask[];
	updatedAt: number;
}

export interface ProjectSummary {
	total: number;
	done: number;
	focused: number;
	waiting: number;
	/** Waiting entries deduplicated by (kind, reason) — it never counts agents or models. */
	waitingKinds: ProjectWaitingKind[];
}

export type ProjectCommand =
	| { type: "create"; id?: string; title: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "update"; taskId: string; title?: string; description?: string; nextStep?: string; acceptance?: string[] }
	| { type: "stage"; taskId: string; stage: Exclude<ProjectStage, "done"> }
	| { type: "focus"; taskId: string; focus: boolean }
	| { type: "waiting"; taskId: string; waiting?: ProjectWaiting }
	| { type: "startSession"; taskId: string; session: SessionKey }
	| { type: "linkSession"; taskId: string; session: SessionKey }
	| { type: "unlinkSession"; taskId: string; session: SessionKey }
	| { type: "attachFragment"; taskId: string; fragment: ProjectFragmentWire }
	| { type: "detachFragment"; taskId: string; fragment: ProjectFragmentRef }
	| {
			type: "accept";
			taskId: string;
			evidence: { kind: "user"; summary: string };
			signOff?: { runId: string; criteriaVersion: number; confirmed: true; exceptions: UserException[] };
	  }
	| { type: "cancel"; taskId: string; reason: string }
	| { type: "archive"; taskId: string }
	| { type: "restore"; taskId: string }
	| { type: "reopen"; taskId: string };

export interface ProjectStateReference {
	schemaVersion: number;
	revision: number;
}

export class ProjectStorageError extends Error {
	readonly code: "corrupt" | "conflict" | "invalid";
	readonly preservedPath?: string;
	readonly current?: ProjectSnapshot | ProjectStateReference;

	constructor(
		code: ProjectStorageError["code"],
		message: string,
		details: { preservedPath?: string; current?: ProjectSnapshot | ProjectStateReference } = {},
	) {
		super(message);
		this.name = "ProjectStorageError";
		this.code = code;
		this.preservedPath = details.preservedPath;
		this.current = details.current;
	}
}
