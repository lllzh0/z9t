import { getKeybindings, type Keybinding } from "@oh-my-pi/pi-tui";
import { formatKeyHint, formatKeyHints } from "@oh-my-pi/pi-tui/app-keybindings";
import { classifyModelFailure } from "../gui/failure-recovery";
import type { ModelMode } from "../models/controller";

/** Ink handles these directly while ordinary editor shortcuts come from the active bindings. */
export const INK_KEYS = { palette: "ctrl+p", sessions: "f2", resources: "f3" } as const;

export function productHotkeys(bindings = getKeybindings()): string {
	const row = (action: Keybinding, description: string) => {
		const keys = bindings.getKeys(action);
		return keys.length ? `${formatKeyHints(keys)}  ${description}` : undefined;
	};
	return [
		"墨线界面",
		`${formatKeyHint(INK_KEYS.palette)}  操作面板`,
		`${formatKeyHint(INK_KEYS.sessions)}  会话列表，Tab 预览，Enter 切换`,
		`${formatKeyHint(INK_KEYS.resources)}  资源与工具`,
		row("app.message.dequeue", "管理待发消息，撤回、编辑或恢复"),
		"",
		"发送和停止",
		row("tui.input.submit", "发送消息。执行中发送引导，在下一次可接收时生效"),
		row("app.message.followUp", "排队，当前任务结束后发送"),
		row("app.interrupt", "停止当前回答。审批窗口里按 Esc 只拒绝本次操作"),
		row("app.tools.expand", "展开或折叠执行记录"),
		row("app.retry", "重新请求模型，重试失败的回答"),
		"",
		"输入与编辑",
		row("tui.input.newLine", "换行"),
		row("tui.input.tab", "补全路径或接受建议"),
		row("app.history.search", "搜索输入历史"),
		row("tui.editor.cursorLineStart", "移到行首"),
		row("tui.editor.cursorLineEnd", "移到行尾"),
		row("tui.editor.deleteWordBackward", "删除前一个词"),
		row("tui.editor.deleteToLineStart", "删除到行首"),
		row("tui.editor.deleteToLineEnd", "删除到行尾"),
		row("tui.editor.undo", "撤销输入框中的编辑"),
		row("app.clipboard.copyLine", "复制当前行"),
		row("app.clipboard.copyPrompt", "复制输入内容"),
		row("app.clipboard.pasteImage", "粘贴图片或文本"),
		row("app.clear", "清空输入，再按一次退出"),
		row("app.exit", "输入框为空时退出"),
		"/help  查看命令用法",
	]
		.filter(line => line !== undefined)
		.join("\n");
}

/** Display advice only. Never trigger a retry or change provider credentials. */
export function modelErrorHint(message: string, mode?: ModelMode): string {
	switch (classifyModelFailure(message).kind) {
		case "credential":
			return mode === "native"
				? "认证或权限被拒绝。用 /model 核对连接，必要时 /login 重新登录，再用 /retry 重试。"
				: "认证或权限被拒绝。用 /model 核对连接，检查密钥和访问权限后用 /retry 重试。";
		case "rate-limit":
			return "服务限流或额度不足。检查额度，稍后用 /retry 重试，或用 /model 切换连接。";
		case "network":
			return "网络或服务中断。检查网络和服务地址，核对上一轮结果后用 /retry 重试。";
		case "timeout":
			return "请求超时。先核对上一轮是否已执行，再用 /retry 重试或 /model 切换连接。";
		case "config":
			return "检查请求参数和 /model 中的模型配置，修正后用 /retry 重试。";
		case "cancelled":
			return "已停止。检查最近的回答和文件修改，需要继续时用 /retry。";
		case "unknown":
			return "请核对上方错误和上一轮结果。可用 /model 切换连接，或用 /retry 重试。";
	}
}
