import * as path from "node:path";
import {
	PROJECT_FILE,
	ProjectStore as CoreProjectStore,
	applyProjectCommand,
	emptyProject,
	projectSummary,
	type ProjectStoreLocation,
	readRunStorage,
	type ProjectCommand,
	type VersionRef,
	type ProjectTask,
	type ClosedReview,
	type ReviewFinding,
	type ReworkSelection,
	openReview,
	closeReview,
	prepareRework,
	criteriaFromEditor,
	currentCriteria,
	recordEvidence,
	signOff,
	type ProjectSnapshot,
	ProjectStorageError,
	type RunSnapshot,
	type SessionKey,
} from "@z9t/tasks-core";
import { projectStoreIO } from "./files";
import { resolveProjectLocation } from "./location";

export { PROJECT_FILE, applyProjectCommand, emptyProject, projectSummary };

export type TaskBoard = ProjectSnapshot | RunSnapshot;

export class ProjectStore extends CoreProjectStore {
	readonly #location: ProjectStoreLocation;

	constructor(location: ProjectStoreLocation) {
		super(location, projectStoreIO);
		this.#location = location;
	}

	readBoard(): Promise<TaskBoard> {
		return readRunStorage(this.#location, projectStoreIO);
	}

	/** New hosts preserve the whole v2 envelope when applying ordinary task commands. */
	async editBoard(
		command: ProjectCommand | (() => Promise<ProjectCommand>),
		expectedRevision: number,
		version: VersionRef = { kind: "unknown" },
	): Promise<TaskBoard> {
		const place = this.#location;
		await projectStoreIO.ensureDirectory(place.dir);
		return projectStoreIO.withFileLock(place.file, async () => {
			const current = await this.readBoard();
			if (expectedRevision !== current.revision)
				throw new ProjectStorageError("conflict", "有其他窗口改动了任务，请重新核对");
			const action = typeof command === "function" ? await command() : command;
			const view: ProjectSnapshot =
				current.schemaVersion === 1
					? current
					: {
							schemaVersion: 1,
							projectId: current.projectId,
							workspace: current.workspace,
							tasks: current.tasks,
							revision: current.revision,
							updatedAt: current.updatedAt,
						};
			let signoff;
			if (current.schemaVersion === 2 && action.type === "accept") {
				const task = current.tasks.find(t => t.id === action.taskId);
				const criteria = task?.criteriaHistory?.at(-1);
				const decision = action.signOff;
				const inspection = task?.reviews?.at(-1);
				const latest = current.runs.findLast(
					row => row.taskId === action.taskId && row.role !== "review" && row.startedAt !== null,
				);
				if (
					inspection &&
					(!("verdict" in inspection) ||
						(inspection.verdict === "changes" && inspection.inspectedRunId === latest?.runId))
				)
					throw new ProjectStorageError("conflict", "请先结束独立复审，并处理退回范围后签收。");
				if (task && criteria?.items.length) {
					const run = current.runs.find(run => run.taskId === action.taskId && run.runId === decision?.runId);
					if (
						!decision ||
						!run ||
						run.role === "review" ||
						run.runId !==
							current.runs.findLast(
								item => item.role !== "review" && item.taskId === action.taskId && item.startedAt !== null,
							)?.runId ||
						decision.criteriaVersion !== criteria.version ||
						run.criteriaVersion !== criteria.version
					)
						throw new ProjectStorageError("invalid", "签收条件版本已变化，请重新核对执行依据");
					const sources = (task.checks ?? []).map(item => item.source);
					signoff = signOff(
						task.criteriaHistory!,
						task.checks ?? [],
						{ runId: run.runId, revisionRef: version, sources },
						{ ...decision, summary: action.evidence.summary },
					);
				}
			}
			const changed = applyProjectCommand(view, action);
			if (current.schemaVersion === 2 && changed !== view) {
				for (const task of changed.tasks) {
					if (
						(action.type === "create" && !current.tasks.some(old => old.id === task.id)) ||
						(action.type === "update" && action.taskId === task.id && action.acceptance !== undefined)
					)
						task.criteriaHistory = criteriaFromEditor(
							task.criteriaHistory ?? [],
							task.acceptance,
							changed.updatedAt,
						);
					if (action.type === "accept" && action.taskId === task.id && signoff) {
						const latest = task.acceptances?.at(-1);
						if (latest) latest.review = signoff;
					}
				}
			}
			if (changed === view) return current;
			const next: TaskBoard =
				current.schemaVersion === 1
					? changed
					: {
							...current,
							revision: changed.revision,
							updatedAt: changed.updatedAt,
							tasks: changed.tasks,
						};
			await projectStoreIO.writeAtomicJson(place.file, { ...next, workspace: place.storageWorkspace });
			return next;
		});
	}

	async #changeReview(
		taskId: string,
		expectedRevision: number,
		change: (task: ProjectTask, board: RunSnapshot) => void,
	): Promise<RunSnapshot> {
		const place = this.#location;
		return projectStoreIO.withFileLock(place.file, async () => {
			const board = await this.readBoard();
			if (board.schemaVersion !== 2 || board.revision !== expectedRevision)
				throw new ProjectStorageError("conflict", "请重新核对任务版本与复审范围");
			const task = board.tasks.find(item => item.id === taskId);
			if (!task || task.cancelled || task.archivedAt !== undefined || task.stage === "done" || task.waiting)
				throw new ProjectStorageError("invalid", "任务已关闭或暂时无法处理");
			change(task, board);
			task.updatedAt = Date.now();
			task.revision++;
			board.revision++;
			board.updatedAt = task.updatedAt;
			await projectStoreIO.writeAtomicJson(place.file, { ...board, workspace: place.storageWorkspace });
			return board;
		});
	}

	async beginReview(
		taskId: string,
		runId: string,
		reviewer: SessionKey,
		modelId: string,
		version: VersionRef,
		revision: number,
	): Promise<RunSnapshot> {
		return this.#changeReview(taskId, revision, (task, board) => {
			const run = board.runs.findLast(
				item => item.taskId === taskId && item.role !== "review" && item.startedAt !== null,
			);
			if (
				!run ||
				run.runId !== runId ||
				board.tasks.some(item =>
					item.sessions.some(link => link.presetId === reviewer.presetId && link.sessionId === reviewer.sessionId),
				)
			)
				throw new ProjectStorageError("conflict", "原执行已变化或复审会话已被使用");
			if (task.reviews?.some(review => !("verdict" in review)))
				throw new ProjectStorageError("conflict", "请先处理本轮复审");
			const scope = openReview(
				task,
				run,
				{ session: reviewer, modelId, sourceModelId: run.modelId, newSession: true, readOnlyEnforced: true },
				version,
			);
			task.sessions.push({ ...reviewer, linkedAt: Date.now() });
			(task.reviews ??= []).push(scope);
		});
	}

	async finishReview(
		taskId: string,
		reviewId: string,
		findings: ReviewFinding[],
		verdict: ClosedReview["verdict"],
		revision: number,
		current: VersionRef,
	): Promise<RunSnapshot> {
		return this.#changeReview(taskId, revision, (task, board) => {
			const scope = task.reviews?.at(-1);
			if (!scope || "verdict" in scope || scope.reviewId !== reviewId)
				throw new ProjectStorageError("conflict", "复审轮次已变化");
			const inspected = board.runs.findLast(
				run => run.taskId === taskId && run.role !== "review" && run.startedAt !== null,
			);
			const report = board.runs.findLast(
				run =>
					run.taskId === taskId &&
					run.role === "review" &&
					run.session.sessionId === scope.reviewer.sessionId &&
					run.session.presetId === scope.reviewer.presetId,
			);
			// Abandoning an unsent or superseded inspection preserves the original
			// scope as unverified. It cannot certify or change the implementation.
			const abandon = verdict === "unknown" && findings.length === 0;
			if (report && report.endedAt === null)
				throw new ProjectStorageError("conflict", "复审仍在运行，请先核对原会话");
			if (
				!abandon &&
				(inspected?.runId !== scope.inspectedRunId ||
					scope.criteriaVersion !== task.criteriaHistory?.at(-1)?.version ||
					!report?.endedAt ||
					(report.state !== "finished" && verdict !== "unknown"))
			)
				throw new ProjectStorageError("conflict", "复审尚未结束或原执行、条件已变更，请核对原记录");
			if (
				prepareRework(
					{ ...scope, verdict, findings, completedAt: Date.now() },
					{ findings: [], discoveries: [] },
					current,
				).stale &&
				verdict !== "unknown"
			)
				throw new ProjectStorageError("conflict", "受检文件变化，请重新核对后记录或选择无法验证");
			task.reviews![task.reviews!.length - 1] = closeReview(scope, findings, verdict, Date.now());
		});
	}

	async planRework(
		taskId: string,
		reviewId: string,
		selection: ReworkSelection,
		revision: number,
		version: VersionRef,
	): Promise<RunSnapshot> {
		return this.#changeReview(taskId, revision, (task, board) => {
			const review = task.reviews?.at(-1);
			const source = board.runs.findLast(
				run => run.taskId === taskId && run.role !== "review" && run.startedAt !== null,
			);
			if (
				!review ||
				!("verdict" in review) ||
				review.reviewId !== reviewId ||
				review.inspectedRunId !== source?.runId ||
				review.criteriaVersion !== task.criteriaHistory?.at(-1)?.version ||
				review.verdict !== "changes"
			)
				throw new ProjectStorageError("conflict", "请重新选择本轮复审发现项");
			const plan = prepareRework(review, selection, version);
			if (plan.stale || !plan.selected.length || task.rework?.reviewId === reviewId)
				throw new ProjectStorageError("conflict", "版本已变化、返工范围为空或本轮已退回");
			if (
				!task.sessions.some(
					link =>
						link.presetId === review.targetSession.presetId && link.sessionId === review.targetSession.sessionId,
				)
			)
				throw new ProjectStorageError("invalid", "请先恢复原实现会话的关联");
			for (const finding of plan.separate) {
				const created = applyProjectCommand(
					{ ...board, schemaVersion: 1 },
					{ type: "create", title: finding.scope, description: finding.evidence, nextStep: finding.suggestion },
				);
				const separate = created.tasks.find(item => !board.tasks.some(old => item.id === old.id));
				if (!separate) throw new ProjectStorageError("corrupt", "新增任务记录缺失");
				separate.criteriaHistory = criteriaFromEditor([], separate.acceptance, created.updatedAt);
				board.tasks.push(separate);
			}
			task.rework = { reviewId, selection: structuredClone(selection) };
			task.stage = "queued";
		});
	}

	async saveCheck(
		entry: {
			taskId: string;
			runId: string;
			criteriaVersion: number;
			criterionIds: string[];
			verdict: "pass" | "fail";
			summary: string;
		},
		expectedRevision: number,
		revisionRef: VersionRef,
	): Promise<RunSnapshot> {
		const place = this.#location;
		return projectStoreIO.withFileLock(place.file, async () => {
			const board = await this.readBoard();
			if (board.schemaVersion !== 2 || board.revision !== expectedRevision)
				throw new ProjectStorageError("conflict", "任务版本已变化，请重新打开验收");
			const task = board.tasks.find(item => item.id === entry.taskId);
			const run = board.runs.find(item => item.runId === entry.runId && item.taskId === entry.taskId);
			if (
				!task?.criteriaHistory?.length ||
				!run ||
				run.role === "review" ||
				run.startedAt === null ||
				run.state === "unverified" ||
				task.stage === "done" ||
				task.cancelled ||
				task.archivedAt !== undefined
			)
				throw new ProjectStorageError("invalid", "需要已接收的执行和可编辑的任务");
			if (
				run.criteriaVersion !== entry.criteriaVersion ||
				currentCriteria(task.criteriaHistory).version !== entry.criteriaVersion
			)
				throw new ProjectStorageError("conflict", "执行依据与当前条件版本不一致");
			const now = Date.now();
			const id = crypto.randomUUID();
			task.checks = recordEvidence(task.criteriaHistory, task.checks ?? [], {
				id,
				runId: run.runId,
				criteriaVersion: entry.criteriaVersion,
				criterionIds: entry.criterionIds,
				at: now,
				verdict: entry.verdict,
				summary: entry.summary.trim(),
				revisionRef,
				source: { kind: "user", id, revision: "1", available: true },
			});
			task.updatedAt = now;
			task.revision++;
			const updated = { ...board, revision: board.revision + 1, updatedAt: now };
			await projectStoreIO.writeAtomicJson(place.file, { ...updated, workspace: place.storageWorkspace });
			return updated;
		});
	}

	/** A run still owns its session after the user removes the ordinary link. */
	async withSessionDeletionGuard(key: SessionKey, remove: () => Promise<void>): Promise<void> {
		const matches = (session?: SessionKey) =>
			session?.presetId === key.presetId && session.sessionId === key.sessionId;
		await projectStoreIO.ensureDirectory(this.dir);
		await projectStoreIO.withFileLock(this.file, async () => {
			const board = await readRunStorage(this.#location, projectStoreIO);
			if (board.schemaVersion === 2 && board.runs.some(run => matches(run.session)))
				throw new Error("会话仍被任务执行记录引用，可从任务历史中核对。");
			if (
				board.tasks.some(
					task =>
						task.reviews?.some(review => matches(review.reviewer) || matches(review.targetSession)) ||
						task.sessions.some(matches) ||
						task.fragments?.some(fragment => matches(fragment.session)) ||
						task.evidence.some(evidence => matches(evidence.session)),
				)
			)
				throw new Error("会话仍关联项目任务或验收证据。可以先归档，或移除关联后删除。");
			await remove();
		});
	}

	/** Canonicalizes the workspace first so symlinks, `..` and separators share one project id. */
	static async open(home: string, workspace: string): Promise<ProjectStore> {
		const location = await resolveProjectLocation(home, workspace);
		return new ProjectStore({ ...location, file: path.join(location.dir, PROJECT_FILE) });
	}
}
