import { approvalModeLabel, type GuiCommand, type JobSummary, type RuntimeSnapshot } from "@z9t/workflow-ui-protocol";
import { escapeHtml as esc } from "./markdown";

export type TerminalReview = Omit<
	Extract<GuiCommand, { type: "terminal.run" }>,
	"v" | "controllerId" | "commandId" | "type" | "confirmed"
>;

export interface TerminalState {
	command?: string;
	pending?: boolean;
	url?: string;
	confirm?: TerminalReview;
	lines?: Map<string, string>;
	excerpts?: Map<string, string>;
}

function localAddress(raw: string): string | undefined {
	if (!/^https?:\/\/(?:localhost|127\.0\.0\.1):[0-9]{1,5}(?:[/?#][^\s\\]*)?$/i.test(raw) || raw.length > 2000) return;
	try {
		const url = new URL(raw);
		if (url.port === "0" || url.username || url.password || url.host === location.host) return;
		return url.href;
	} catch {
		return;
	}
}

// Keep the isolated frame outside the chat subtree. Streaming updates replace
// that entire subtree and would otherwise reload the user's local page.
export function previewLocalPage(raw: string, onClose?: () => void): boolean {
	const url = localAddress(raw.trim());
	if (!url) return false;
	document.getElementById("local-preview")?.remove();
	const dialog = document.createElement("dialog");
	dialog.id = "local-preview";
	dialog.setAttribute("aria-label", "本地预览");
	dialog.innerHTML = `<header><strong>本地预览</strong><button type="button">关闭</button></header>
		<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)} ↗</a>
		<p class="hint">页面限制嵌入或需要登录时，请用上方链接在新标签页打开。</p>
		<iframe title="本地开发页面" referrerpolicy="no-referrer" sandbox="allow-scripts" src="${esc(url)}"></iframe>`;
	dialog.addEventListener("close", () => {
		dialog.remove();
		onClose?.();
	});
	dialog.querySelector("button")?.addEventListener("click", () => dialog.close());
	document.body.appendChild(dialog);
	dialog.showModal?.();
	return true;
}

export function renderTerminal(
	view: TerminalState,
	cwd: string,
	blocked: boolean,
	runtime: RuntimeSnapshot,
	job?: JobSummary,
	output = "",
): string {
	const links = new Set<string>();
	for (const m of output.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
		const href = localAddress(m[0]);
		if (href) links.add(href);
		if (links.size === 5) break;
	}
	const busy = view.pending ? "disabled" : "";
	const prompt = job?.interactive && job.status === "running";
	const inputState = prompt ? terminalInputState(runtime, job) : undefined;
	const inputDisabled = inputState === "ready" ? busy : "disabled";
	const inputHint =
		inputState === "paused"
			? "计划模式已暂停输入。你仍可查看日志或停止进程。"
			: inputState === "confirm"
				? "核对当前进程后可恢复输入。本次确认只恢复输入权限。"
				: inputState === "revoked"
					? "授权已变更。你仍可查看日志或停止旧进程。"
					: inputState === "closed"
						? "此进程当前无法接收输入。"
						: "";
	return `<section class="user-terminal" aria-label="手动终端">
		${
			prompt
				? `<label>向这个进程输入一行<input type="text" id="terminal-input" autocomplete="off" maxlength="4096" value="${esc(view.lines?.get(job.id) ?? "")}" ${inputDisabled}></label>
		<button type="button" id="terminal-send" ${inputDisabled}>发送到进程</button>
		${inputHint ? `<p class="hint">${inputHint}</p>` : ""}
		${inputState === "confirm" ? `<button type="button" id="terminal-resume-input" ${busy}>确认恢复此进程的输入</button>` : ""}`
				: ""
		}
		${
			job
				? `<div class="task-actions"><button type="button" id="copy-command">复制命令</button>
		<button type="button" id="use-command" ${busy}>载入命令以复跑</button></div>`
				: ""
		}
		<label>在项目目录运行 · ${esc(cwd)}
		<textarea spellcheck="false" id="terminal-command" rows="2" maxlength="16000" placeholder="输入本机命令" ${busy}>${esc(view.command ?? "")}</textarea></label>
		<p class="hint">${runtime.permissions === "full" ? "完整授权，命令不受沙箱限制。" : "沿用当前权限和命令沙箱。"}每次独立启动，最长 20 分钟。命令和输出会保存在本机，请勿输入密钥。${blocked ? "请在会话就绪、任务结束且计划模式关闭后启动命令。" : ""}</p>
		<div class="task-actions"><button type="button" id="terminal-run" ${blocked || view.pending ? "disabled" : ""}>${view.pending ? "等待回执…" : view.confirm ? "确认在本机执行" : "核对并运行"}</button>
		<button type="button" id="open-project-editor">编辑器打开项目</button></div>
		${view.confirm ? `<p>运行目录 · ${esc(view.confirm.cwd)}　授权 · ${esc(approvalModeLabel(view.confirm.permissions))}</p><pre class="job-log">${esc(view.confirm.command)}</pre>` : ""}
		<div class="task-actions"><input id="local-address" type="url" value="${esc(view.url ?? "")}" aria-label="本地地址" placeholder="http://localhost:3000">
		<button type="button" id="preview-url">预览本地网页</button></div>
		${[...links].map(url => `<button type="button" data-local-preview="${esc(url)}">预览 ${esc(url)}</button>`).join("")}
		${
			job && output
				? `<label>反馈片段 · 仅加入草稿<textarea id="log-excerpt" rows="3" maxlength="8000">${esc(view.excerpts?.get(job.id) ?? output.slice(-2000))}</textarea></label>
		<div class="task-actions"><button type="button" id="select-log">使用日志选区</button><button type="button" id="insert-log">插入对话草稿</button></div>`
				: ""
		}
	</section>`;
}

export function terminalInputState(runtime: RuntimeSnapshot, job: JobSummary): NonNullable<JobSummary["inputState"]> {
	if (!job.interactive || job.status !== "running" || runtime.terminalRevision === undefined) return "closed";
	if (runtime.plan && job.inputState !== "revoked") return "paused";
	return job.inputState ?? "closed";
}
