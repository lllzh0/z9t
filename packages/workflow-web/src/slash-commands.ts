export const WORKBENCH_COMMANDS = [
	{ name: "help", description: "显示工作台命令" },
	{ name: "new", description: "新建会话" },
	{ name: "resume", argument: "[搜索词|会话ID|#短编号]", description: "查找并继续会话" },
	{ name: "rename", argument: "[标题]", description: "重命名当前会话" },
	{ name: "pin", description: "置顶或取消置顶当前会话" },
	{ name: "archive", description: "归档当前会话" },
	{ name: "history", description: "查看当前会话的历史" },
	{ name: "find", argument: "[搜索词]", description: "查找当前会话的消息" },
	{ name: "model", argument: "[模型或连接 key]", description: "选择模型" },
	{ name: "effort", argument: "[档位]", description: "设置思考强度" },
	{ name: "plan", argument: "[on|off|status|submit|review]", description: "切换计划模式、提交最新回复或审阅计划" },
	{ name: "code-mode", argument: "[off|on|auto]", description: "设置 Code Mode" },
	{ name: "permissions", argument: "[manual|auto|full]", description: "设置授权方式" },
	{ name: "stop", description: "停止当前回复" },
	{ name: "trace", description: "打开模型请求轨迹" },
	{ name: "diff", argument: "[本地基准]", description: "查看 Git 工作区差异" },
	{ name: "review", argument: "[本地基准|--history]", description: "预览 Git 差异，确认后发送给模型或查看审查历史" },
	{ name: "undo", description: "预览本会话最近一轮可恢复的文件修改" },
	{ name: "team", argument: "[list|read|resolve]", description: "查看和处理协作争议" },
] as const;

export type WorkbenchCommand = (typeof WORKBENCH_COMMANDS)[number];

export function parseWorkbenchSlash(text: string): { name: string; args: string } | undefined {
	const match = /^\/([a-z0-9_-]+(?::[^\s]*)?)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
	if (!match) return undefined;
	return { name: (match[1] ?? "").toLowerCase(), args: match[2]?.trim() ?? "" };
}

export function slashSuggestions(text: string): readonly WorkbenchCommand[] {
	const invocation = parseWorkbenchSlash(text);
	if (!invocation || invocation.args || /\s$/.test(text)) return [];
	return WORKBENCH_COMMANDS.filter(command => command.name.startsWith(invocation.name));
}
