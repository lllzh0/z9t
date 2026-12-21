import type { JobSummary, TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

interface ToolItem {
	first: TranscriptEntry;
	result?: TranscriptEntry;
}

interface JobControls {
	jobs?: readonly JobSummary[];
	canOpenLogs?: boolean;
}

interface TranscriptControls extends JobControls {
	showTrailingChanges?: boolean;
	fileActions?: boolean;
	workspacePath?: string;
	/** False in a read-only window; restore buttons stay visible but disabled. */
	canRestore?: boolean;
	/** False for historical previews, where this window does not own the turn. */
	showChangeRestore?: boolean;
}

type FileChange = NonNullable<NonNullable<TranscriptEntry["tool"]>["fileChange"]>;

const explorationLabels: Readonly<Record<string, string>> = {
	read: "读取",
	read_document: "读取",
	read_source: "读取",
	web_fetch: "读取",
	grep: "搜索",
	find: "搜索",
	search_source: "搜索",
	web_search: "搜索",
	ls: "列目录",
};

const actionLabels: Readonly<Record<string, string>> = {
	write: "写入文件",
	edit: "编辑文件",
	write_report: "保存报告",
	bash: "运行命令",
	code_run: "工具脚本",
};

const statusLabels: Readonly<Record<JobSummary["status"], string>> = {
	running: "运行中",
	succeeded: "成功",
	failed: "失败",
	cancelled: "已取消",
	timed_out: "已超时",
	interrupted: "已中断",
};

function toolName(item: ToolItem): string {
	return item.first.tool?.name ?? "工具";
}

function status(item: ToolItem): JobSummary["status"] | undefined {
	const tool = item.result?.tool ?? item.first.tool;
	return tool?.job?.status ?? (item.first.error || item.result?.error ? "failed" : tool?.status);
}

function pairTools(entries: readonly TranscriptEntry[]): ToolItem[] {
	const waiting = new Map<string, ToolItem>();
	const items: ToolItem[] = [];
	for (const entry of entries) {
		const key = entry.tool?.callId ? JSON.stringify([entry.tool.name, entry.tool.callId]) : undefined;
		const result = entry.id.endsWith(":result");
		const pair = result && key ? waiting.get(key) : undefined;
		if (pair && key) {
			pair.result = entry;
			waiting.delete(key);
			continue;
		}
		const item = { first: entry, ...(result ? { result: entry } : {}) };
		items.push(item);
		if (key && !result) waiting.set(key, item);
	}
	return items;
}

function renderItem(item: ToolItem, showHeading: boolean): string {
	const { first, result } = item;
	const outcome = status(item);
	const title = [toolName(item), result?.tool?.path ?? first.tool?.path, outcome && statusLabels[outcome]]
		.filter(Boolean)
		.join(" · ");
	const output = result ?? first;
	const text = `<pre class="entry-text">${esc(output.text)}</pre>${output.truncated ? '<span class="badge">已截断</span>' : ""}`;
	const body =
		showHeading && result
			? `<details data-tool-disclosure="result:${esc(result.id)}"><summary>${esc(title)}</summary>${text}</details>`
			: text;
	return `<article class="tool-item role-tool" data-entry-id="${esc(first.id)}" tabindex="-1">
		${showHeading && !result ? `<span>${esc(title)} · 结果尚未显示</span>` : ""}
		${result && result !== first ? `<div data-entry-id="${esc(result.id)}" tabindex="-1">${body}</div>` : body}
	</article>`;
}

function renderRow(items: ToolItem[], counts: Map<string, number>, controls: JobControls): string {
	const item = items[0]!;
	const grouped = counts.size > 0;
	const tool = item.result?.tool ?? item.first.tool;
	const recorded = tool?.job;
	const liveJob = recorded && controls.jobs?.find(job => job.id === recorded.id);
	const job = liveJob ?? recorded;
	const outcome = job?.status ?? status(item);
	const exit = typeof job?.exitCode === "number" ? `退出码 ${job.exitCode}` : "";
	const name = toolName(item);
	const summary = grouped
		? [...counts].map(([label, count]) => `${label} ${count} 次`).join(" · ")
		: [
				Object.hasOwn(actionLabels, name) ? actionLabels[name] : name,
				tool?.deniedBeforeExecution ? "拒绝，未执行" : outcome ? statusLabels[outcome] : "结果尚未显示",
				exit,
				liveJob?.failureSummary || tool?.summary,
				recorded?.command ?? tool?.path ?? item.first.tool?.path,
			]
				.filter(Boolean)
				.join(" · ");
	const id = item.first.id;
	const log =
		liveJob && controls.canOpenLogs
			? `<button id="transcript-log-${esc(id)}" type="button" data-transcript-log="${esc(liveJob.id)}">查看日志</button>`
			: "";
	return `<div class="tool-row${!grouped && outcome && outcome !== "succeeded" && outcome !== "running" ? " tool-row-error" : ""}">
		<details data-tool-disclosure="group:${esc(id)}">
			<summary><span title="${esc(summary)}">${esc(summary)}</span></summary>
			${items.map(entry => renderItem(entry, grouped)).join("")}
		</details>${log}
	</div>`;
}

function completedFileChange(entry: TranscriptEntry): FileChange | undefined {
	if (entry.error || !entry.id.endsWith(":result") || entry.tool?.status !== "succeeded") return undefined;
	return entry.tool.fileChange;
}

function filePreviewPath(change: FileChange, controls: TranscriptControls): string | undefined {
	const { relativePath, path } = change;
	const { fileActions, workspacePath } = controls;
	if (!fileActions || !workspacePath || !relativePath || /[\p{Cc}:\\]/u.test(relativePath)) return undefined;
	if (relativePath.split("/").some(part => !part || part === "." || part === "..")) return undefined;
	const windows = /^[a-z]:[/\\]/i.test(workspacePath);
	const normalize = (value: string) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
	const root = normalize(workspacePath).replace(/\/+$/, "");
	return normalize(path) === `${root}/${normalize(relativePath)}` ? relativePath : undefined;
}

interface TurnChangeContext {
	commands: number;
	commandFailures: number;
	commandCancelled: number;
	commandUnknown: number;
	unverified: number;
	unverifiedPaths: string[];
	turn?: string;
}

const writeToolNames: ReadonlySet<string> = new Set(["write", "edit", "write_report"]);
/** Tools whose side effects are commands, not recorded file writes. */
const commandToolNames: ReadonlySet<string> = new Set(["bash", "code_run"]);

type CommandOutcome = "succeeded" | "failed" | "cancelled" | "unknown";

/**
 * Terminal commands may have written files whether they succeeded or failed.
 * A background bash result is snapshotted as running, so prefer the live job
 * from the current snapshot when it is available. Without a terminal state the
 * impact stays unknown: dropping it or calling it a success would both hide
 * possible file writes.
 */
function commandOutcome(entry: TranscriptEntry, controls: JobControls): CommandOutcome | undefined {
	const tool = entry.tool;
	if (!tool || !commandToolNames.has(tool.name)) return undefined;
	const liveJob = tool.job ? controls.jobs?.find(job => job.id === tool.job?.id) : undefined;
	const status = liveJob?.status ?? tool.job?.status ?? tool.status;
	if (status === "cancelled" || status === "interrupted") return "cancelled";
	if (status === "failed" || status === "timed_out") return "failed";
	if (status === "succeeded") return entry.error ? "failed" : "succeeded";
	return "unknown";
}

function renderTurnChanges(
	changes: Map<string, FileChange>,
	id: string,
	controls: TranscriptControls,
	execution: { kind: "main" | "chat-work"; label: string; ordinal: number } | undefined,
	context: TurnChangeContext,
): string {
	const items = [...changes.values()].map(change => {
		const path = esc(change.relativePath || change.path);
		const previewPath = filePreviewPath(change, controls);
		const preview = previewPath
			? `<button type="button" data-files-preview="${esc(previewPath)}" aria-label="预览 ${path}">预览</button>`
			: "";
		const kind = change.turnKind ?? change.kind;
		const diffText = change.turnDiff ?? change.diff;
		const diff = diffText
			? `<details class="turn-change-diff" data-tool-disclosure="change-diff:${esc(JSON.stringify([id, change.path]))}">
				<summary>${change.turnDiff ? `本轮开始→最终${change.turnOperations ? ` · ${change.turnOperations} 次记录` : ""}` : "最近一次差异"}</summary>
				<pre>${esc(diffText)}</pre>
			</details>`
			: "";
		const restore =
			change.turn && controls.showChangeRestore !== false
				? `<button type="button" class="turn-change-restore" data-changes-turn="${esc(change.turn)}" data-changes-path="${esc(change.path)}" ${controls.canRestore === false ? 'disabled title="接管控制后可预览并恢复"' : ""}>差异与恢复…</button>`
				: "";
		return `<li><div class="turn-change-file">
			<span class="turn-change-kind" data-kind="${kind === "added" ? "added" : "modified"}">${kind === "added" ? "新增" : "修改"}</span>
			<code>${path}</code>
			${preview}${restore}
		</div>${diff}</li>`;
	});
	const commandTotal =
		context.commands + context.commandFailures + context.commandCancelled + context.commandUnknown;
	const commandMessages = [
		context.commands ? `本轮有 ${context.commands} 条命令成功执行，可能修改了文件。` : "",
		context.commandFailures ? `本轮有 ${context.commandFailures} 条命令失败/超时，可能有未记录的影响。` : "",
		context.commandCancelled ? `本轮有 ${context.commandCancelled} 条命令取消/中断，可能有未记录的影响。` : "",
		context.commandUnknown ? `本轮有 ${context.commandUnknown} 条命令仍在运行或状态未知，可能有未记录的影响。` : "",
	].filter(Boolean);
	const commandNote = commandMessages.length
		? `<section class="turn-change-unknown" data-turn-commands="${context.commands}" data-turn-command-failures="${context.commandFailures}" data-turn-command-cancelled="${context.commandCancelled}" data-turn-command-unknown="${context.commandUnknown}">
			<strong>命令影响（范围未知）</strong>
			${commandMessages.map(message => `<p>${message}</p>`).join("")}
			<p>命令写入不进入可恢复列表；Git、MCP 和外部服务同样不在恢复范围。</p>
		</section>`
		: "";
	const unverifiedNote = context.unverified
		? `<p class="turn-change-unverified" data-turn-unverified="${context.unverified}">未核实：${context.unverified} 项文件工具结果没有对应的修改记录${context.unverifiedPaths.length ? `（${context.unverifiedPaths.slice(0, 5).map(esc).join("、")}${context.unverifiedPaths.length > 5 ? " 等" : ""}）` : ""}；请自行核对。</p>`
		: "";
	const restoreTurn =
		context.turn && controls.showChangeRestore !== false
			? `<div class="turn-changes-toolbar"><button type="button" class="turn-changes-restore" data-changes-turn="${esc(context.turn)}" ${controls.canRestore === false ? 'disabled title="接管控制后可预览并恢复"' : ""}>恢复本轮…</button></div>`
			: "";
	if (!changes.size && commandTotal === 0) return `<section class="turn-change-unknown">${unverifiedNote}</section>`;
	return `<details class="turn-changes" data-tool-disclosure="changes:${esc(id)}"${execution ? ` data-execution-kind="${execution.kind}"` : ""}>
		<summary>${execution ? `执行 ${execution.ordinal} · ${esc(execution.label)} · 文件变更 · ${changes.size} 个` : `本轮文件变更 · ${changes.size} 个`}${commandTotal ? ` · 另 ${commandTotal} 条命令影响未记录` : ""}</summary>
		${restoreTurn}
		<ul>${items.join("")}</ul>${commandNote}${unverifiedNote}
	</details>`;
}

export function renderTranscript(
	entries: readonly TranscriptEntry[],
	renderMessage: (entry: TranscriptEntry) => string,
	controls: TranscriptControls = {},
): string {
	const rows: string[] = [];
	let tools: TranscriptEntry[] = [];
	const changes = new Map<string, FileChange>();
	let context: TurnChangeContext = {
		commands: 0,
		commandFailures: 0,
		commandCancelled: 0,
		commandUnknown: 0,
		unverified: 0,
		unverifiedPaths: [],
	};
	let firstChangeId: string | undefined;
	let execution: { kind: "main" | "chat-work"; label: string; ordinal: number } | undefined;
	let executionOrdinal = 0;
	let contextId: string | undefined;
	function flushChanges(): void {
		// A failed write can leave a partial change behind, so an unverified result
		// gets its own note even when the turn has no recorded change or command.
		// Every command impact (including background/unknown) must stay visible.
		if (
			firstChangeId !== undefined ||
			context.commands > 0 ||
			context.commandFailures > 0 ||
			context.commandCancelled > 0 ||
			context.commandUnknown > 0 ||
			context.unverified > 0
		)
			rows.push(renderTurnChanges(changes, firstChangeId ?? contextId ?? "turn", controls, execution, context));
		changes.clear();
		firstChangeId = undefined;
		contextId = undefined;
		context = {
			commands: 0,
			commandFailures: 0,
			commandCancelled: 0,
			commandUnknown: 0,
			unverified: 0,
			unverifiedPaths: [],
		};
	}
	function flushTools(): void {
		let group: ToolItem[] = [];
		let counts = new Map<string, number>();
		for (const item of pairTools(tools)) {
			const name = toolName(item);
			const label = Object.hasOwn(explorationLabels, name) ? explorationLabels[name] : undefined;
			if (label && status(item) !== "failed" && (item.result !== item.first || item.first.tool?.callId)) {
				group.push(item);
				counts.set(label, (counts.get(label) ?? 0) + 1);
				continue;
			}
			if (group.length) rows.push(renderRow(group, counts, controls));
			group = [];
			counts = new Map();
			rows.push(renderRow([item], counts, controls));
		}
		if (group.length) rows.push(renderRow(group, counts, controls));
		tools = [];
	}
	for (const entry of entries) {
		if (entry.role === "tool") {
			tools.push(entry);
			if (entry.id.endsWith(":result")) {
				// Commands may write files regardless of outcome; separate the counts
				// so the copy matches what the tool row reports.
				const command = commandOutcome(entry, controls);
				if (command === "succeeded") {
					context.commands++;
					contextId ??= entry.id;
					context.turn ??= entry.tool?.fileChange?.turn;
				} else if (command === "failed") {
					context.commandFailures++;
					contextId ??= entry.id;
					context.turn ??= entry.tool?.fileChange?.turn;
				} else if (command === "cancelled") {
					context.commandCancelled++;
					contextId ??= entry.id;
					context.turn ??= entry.tool?.fileChange?.turn;
				} else if (command === "unknown") {
					context.commandUnknown++;
					contextId ??= entry.id;
					context.turn ??= entry.tool?.fileChange?.turn;
				}
				if (entry.tool && writeToolNames.has(entry.tool.name) && !completedFileChange(entry)) {
					// A failed write/edit can still have changed the file before the
					// tool reported an error. The journal may hold the snapshot, but the
					// transcript has no verified per-file result.
					if ((entry.tool.status === "failed" || entry.error) && !entry.tool.deniedBeforeExecution) {
						context.unverified++;
						contextId ??= entry.id;
						if (entry.tool.path) context.unverifiedPaths.push(entry.tool.path);
					}
				}
			}
			const change = completedFileChange(entry);
			if (change) {
				firstChangeId ??= entry.id;
				context.turn ??= change.turn;
				const previous = changes.get(change.path);
				changes.set(change.path, {
					...previous,
					...change,
					kind: previous?.kind === "added" ? "added" : change.kind,
				});
			}
		} else {
			if (tools.length) flushTools();
			if (entry.execution) {
				// A new task source starts a new change card. Projection marks both
				// typed main prompts and chat-window dispatches with their own boundary.
				flushChanges();
				execution = { ...entry.execution, ordinal: ++executionOrdinal };
			} else if (entry.role === "user" && entry.steering !== true) {
				// Older transcripts predate explicit execution metadata; each typed
				// prompt still ends the previous card without inventing a label.
				flushChanges();
				execution = undefined;
			}
			rows.push(renderMessage(entry));
		}
	}
	if (tools.length) flushTools();
	if (controls.showTrailingChanges !== false) flushChanges();
	return rows.join("");
}
