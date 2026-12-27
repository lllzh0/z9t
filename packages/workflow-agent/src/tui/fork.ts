import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { shortenPath, TRUNCATE_LENGTHS } from "@oh-my-pi/pi-tui/render/render-utils";
import { projectIntelligentUiText } from "@z9t/workflow-ui-protocol";
import { terminalSafe } from "../changes/undo";
import { authorizationSnapshot, authorizationTransition } from "../runtime/authorization";
import type { RunState } from "../runtime/state";
import { redact } from "../storage";
import { updateProductStatus } from "./permissions";

interface Checkpoint {
	id: string;
	label: string;
	turns: string[];
}

function checkpoints(session: AgentSession): Checkpoint[] {
	const replies: Checkpoint[] = [];
	const edits = new Set<string>();
	for (const entry of session.sessionManager.getBranchView()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user" && !message.steering) edits.clear();
		if (message.role === "toolResult" && !message.isError) {
			const details = message.details as { fileChange?: { turn?: unknown } } | undefined;
			const turn = details?.fileChange?.turn;
			if (typeof turn === "string") edits.add(turn);
		}
		if (!isTerminalTextAssistantAnswer(message)) continue;
		const text = message.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join(" ");
		const excerpt = terminalSafe(
			String(redact(projectIntelligentUiText(text))).replace(/\s+/g, " "),
			TRUNCATE_LENGTHS.LINE,
		);
		replies.push({
			id: entry.id,
			label: `第 ${replies.length + 1} 轮 · ${excerpt}`,
			turns: [...edits],
		});
		edits.clear();
	}
	return replies.reverse();
}

/** The conversation and journal remain independent. Never guess a turn from its timestamp. */
export async function forkFromCommand(
	state: RunState,
	session: AgentSession,
	ctx: ExtensionContext,
	ensureIdle: () => void,
	preview: (turn: string) => Promise<void>,
): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("请在交互终端选择分支起点。");
	const controller = state.sessions;
	const source = session.sessionFile;
	const id = state.sessionId;
	const leaf = session.sessionManager.getLeafId();
	const check = () => {
		ensureIdle();
		controller?.assertIdle();
		if (state.sessionId !== id || session.sessionManager.getLeafId() !== leaf)
			throw new Error("当前会话已变化，请重新选择分支起点。");
	};
	check();
	const replies = checkpoints(session);
	if (!replies.length || !source || !controller) throw new Error("需要至少一条已完成的助手回复才能创建分支。");
	const pending = new Map(state.journal.pendingTurns().map(turn => [turn.turn, turn]));
	const options = replies.map(reply => {
		const files = reply.turns.flatMap(turn => pending.get(turn)?.files ?? []);
		return files.length ? `${files.length} 个文件可预览 · ${reply.label}` : reply.label;
	});
	const picked = await ctx.ui.select("选择已完成的回复 · 最新在前", options, { signal: ctx.signal });
	if (!picked) return;
	check();
	const reply = replies[options.indexOf(picked)];
	if (!reply) return;
	const fork = "仅从此处创建对话分支";
	const turns = reply.turns.filter(turn => pending.has(turn));
	const previewOptions = turns.map((turn, index) => {
		const files = pending.get(turn)!.files;
		return `预览文件恢复 · ${index + 1} · ${files.length} 个文件 · ${terminalSafe(String(redact(shortenPath(files[0]!.path))), TRUNCATE_LENGTHS.LINE)}`;
	});
	const action = await ctx.ui.select(
		`${reply.label}\n新会话沿用当前目录和文件，不还原代码。命令、Git 和外部操作不能撤销。\n其他轮次的文件请用 /undo --history 查看。`,
		[fork, ...previewOptions, "取消"],
		{ signal: ctx.signal },
	);
	if (!action || action === "取消") return;
	check();
	if (action !== fork) {
		const turn = turns[previewOptions.indexOf(action)];
		if (turn) await preview(turn);
		return;
	}
	const before = authorizationSnapshot(state, session);
	const result = await controller.fork(source, id, reply.id, ctx.signal);
	updateProductStatus(state, ctx);
	const notice = authorizationTransition(
		"fork",
		before,
		authorizationSnapshot(state, session),
		result.refreshFailed
			? "界面刷新失败。请退出后用 --resume 重新打开。"
			: "文件保持不变，可通过 /resume 返回原会话。",
	);
	ctx.ui.notify(notice, result.refreshFailed ? "warning" : "info");
}
