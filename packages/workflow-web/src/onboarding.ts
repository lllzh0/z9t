import { approvalModeLabel, type ProjectTaskWire, type RuntimeSnapshot } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";
import changes from "./prompts/start-changes.md" with { type: "text" };
import project from "./prompts/start-project.md" with { type: "text" };

export const sessionStarters = [
	{ id: "project", label: "只读了解项目", text: project.trim() },
	{ id: "changes", label: "检查当前改动", text: changes.trim() },
];

export function renderSessionStart(cwd: string | undefined, runtime: RuntimeSnapshot, enabled: boolean): string {
	const plan = runtime.plan ? "计划模式已开启，禁止写入和执行命令" : "开启计划模式可禁止写入和执行命令";
	return `<div class="empty session-start">
		<p>可直接发消息，无需关联任务。当前目录 <bdi>${esc(cwd || "未知")}</bdi> · ${esc(approvalModeLabel(runtime.permissions))} · ${plan}。</p>
		<div class="task-actions"><span>仅填草稿</span>${sessionStarters
			.map(
				item =>
					`<button type="button" data-starter="${item.id}" ${enabled ? "" : "disabled"}>${item.label}</button>`,
			)
			.join("")}</div>
	</div>`;
}

/** Chat-window copy shared by the panel so groups/context and stop scope stay explicit. */
export const SIDE_CHAT_EXPLANATION =
	"聊天分组各自保留上下文，不会自动进入主任务；点“插入工作区草稿”才会带到输入框。停止回复只停止本组当前回答，不停止主任务或后台派单。";

export function sideChatExplanation(): string {
	return `<p class="panel-note side-chat-note">${esc(SIDE_CHAT_EXPLANATION)}</p>`;
}

/** The project card names the next concrete action instead of only counting tasks. */
export function projectNextStep(tasks: readonly ProjectTaskWire[]): string | undefined {
	const task = tasks.find(item => item.stage !== "done" && item.nextStep?.trim());
	return task?.nextStep?.trim();
}
