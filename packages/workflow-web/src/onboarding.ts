import type { ProjectTaskWire } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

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
