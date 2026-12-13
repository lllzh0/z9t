import { approvalModeLabel } from "@z9t/workflow-ui-protocol";
import type { ApprovalMode, ProjectTaskWire } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

/**
 * Starter prompts only fill the composer. The user still has to review and
 * send them, so the first action never starts a model request by itself.
 */
export const STARTER_PROMPTS = {
	coding: "先只读地了解当前目录：说明项目用途、主要目录、启动方式和测试命令，并指出下一步从哪里开始。不要修改文件。",
	research:
		"在不修改文件的前提下，查清这个项目解决什么问题、主要模块和最近的项目任务；列出可以继续调查的三个入口。",
} as const;

export interface EmptyWorkspaceContext {
	cwd?: string;
	approval?: ApprovalMode;
	demo?: boolean;
	connected: boolean;
	/** Read-only windows may inspect the copy but must not fill a doomed draft. */
	canSend?: boolean;
}

const MODE_EFFECT: Record<ApprovalMode, string> = {
	manual: "手动授权会在写文件、运行命令或联网前询问你。",
	auto: "自动授权会放行低风险操作，高风险操作仍会询问你。",
	full: "完整授权会关闭命令沙箱，可读写工作区外文件并访问网络。",
};

/**
 * First-run explanation for an empty session: what the three surfaces do,
 * which directory and authorization apply, and what can change files.
 * Deliberately short: one screen, two starter actions, and pointers.
 */
export function emptyWorkspaceOnboarding(context: EmptyWorkspaceContext): string {
	const mode = context.approval;
	const modeLabel = mode ? approvalModeLabel(mode) : context.connected ? "读取中" : "连接后显示";
	const modeEffect = mode ? MODE_EFFECT[mode] : "连接后会显示当前授权方式及其影响。";
	const writable = context.canSend !== false;
	const starterDisabled = writable ? "" : " disabled";
	const starterHint = writable
		? "起步动作只会填入输入框，不会自动发送；你可以先修改再按发送。"
		: "当前窗口只读：接管控制后才能填入起步草稿。";
	const demo = context.demo
		? '<span class="badge demo-badge">离线演示</span> 当前使用本机模拟回复，不调用真实模型，也不产生费用。'
		: "如顶栏出现“离线演示”，表示本机模拟回复，不是真实模型。";
	return `<section class="onboarding" aria-labelledby="onboarding-title">
		<h2 id="onboarding-title">从这里开始</h2>
		<p class="onboarding-intro">当前目录 <code>${esc(context.cwd ?? "尚未选择工作区")}</code> · 授权方式 <strong>${esc(modeLabel)}</strong>。${esc(modeEffect)}</p>
		<ul class="onboarding-map">
			<li><strong>工作区对话</strong><span>在下方输入框提问或派任务。模型会读取当前目录；只有得到授权后才会写文件或运行命令。</span></li>
			<li><strong>聊天窗</strong><span>面板里的侧聊按“聊天分组”保留各自上下文，不会自动进入主任务；点“插入工作区草稿”才会带到输入框。停止回复只停止本组当前回答，不停止主任务或后台派单。</span></li>
			<li><strong>项目任务</strong><span>项目面板里的任务卡只是记录。创建任务不会执行；“开始任务”会创建或切换到关联会话并把焦点放到输入框，不会自动发送。</span></li>
		</ul>
		<div class="onboarding-starters" aria-label="起步动作">
			<button type="button" id="starter-coding" data-starter="coding" data-starter-text="${esc(STARTER_PROMPTS.coding)}"${starterDisabled}>编程起步 · 了解当前目录</button>
			<button type="button" id="starter-research" data-starter="research" data-starter-text="${esc(STARTER_PROMPTS.research)}"${starterDisabled}>研究起步 · 梳理项目与任务</button>
		</div>
		<p class="onboarding-hint">${starterHint}</p>
		<p class="onboarding-links">${demo}<br>模型与账号：<button type="button" id="onboarding-settings" data-panel="runtime">打开设置</button> 可切换模型和查看授权；首次启动时会显示供应商登录页，登录失效也可从这里重新进入。</p>
	</section>`;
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
