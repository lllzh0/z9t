import {
	executionPrompt,
	markStarted,
	planDocuments,
	planReplyId,
	readPlan,
	submitPlan,
} from "../runtime/plan-documents";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { EXPLICIT_MODEL_LOGIN_HINT } from "../config/config";
import type { ExtensionAPI, ExtensionContext, InputEventResult } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { parseSkillInvocation } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { replaceTabs, type SlashCommand } from "@oh-my-pi/pi-tui";
import { prompt } from "@oh-my-pi/pi-utils";
import type { RunState } from "../runtime/state";
import { ProductActions } from "../control/actions";
import { parseProductCommand } from "../control/input";
import type { Change } from "../changes/journal";
import { latestFileTurn, describeRestore, fullPathLabel, restoreFileChanges, turnFilePreview } from "../changes/undo";
import { redact } from "../storage";
import undoneMessage from "../prompts/files-undone.md" with { type: "text" };
import { mcpMenu } from "./mcp-menu";
import { authorizationStatusText, selectPermissions, updateProductStatus } from "./permissions";
import { connectionMenu } from "./connections";
import { selectModel } from "./model";
import { findFromCommand } from "./find";
import { forkFromCommand } from "./fork";
import { resumeFromCommand } from "./resume";
import { collectProductDiff } from "../review/diff";
import { reviewFromCommand, showReviewHistory } from "./review";
import { resourcesFromCommand } from "./resources";
import { resourceDisabled } from "../runtime/resources";
import { codeMode, setCodeMode } from "../code-mode/control";
import { traceFromCommand } from "./trace";
import { presetFromCommand } from "./presets";
import { sessionAgentDirectory } from "../runtime/session-organization";
import { setSessionArchived, setSessionPinned } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { toolsFromCommand } from "./tool-access";
import { skillsFromCommand, showResourceDocument, temporaryMcpMenu } from "./resource-access";
import { showProductDocument } from "./product-document";
import { productHotkeys } from "./guidance";
import { PROJECT_MEMORY_TOOL } from "../runtime/tool-catalog";
import {
	clearActiveProjectTask,
	findProjectTasks,
	formatProjectMemory,
	formatProjectMatches,
	formatProjectOverview,
	formatProjectTaskDetail,
	formatTodo,
	formatWorkflowTodo,
	loadProject,
	loadProjectMemory,
	orderProjectTasks,
	projectPlainText,
	projectStageLabel,
	projectStartBlockedHint,
	projectTaskHeading,
	projectTaskLabel,
	projectTasksEnabled,
	rememberActiveProjectTask,
	type ProjectLoad,
} from "./project";
import { authorizationSnapshot, authorizationTransition } from "../runtime/authorization";
import { projectRulesSnapshot } from "../project/rules";
import { startIsolatedReview } from "../project/review-lease";
import { ProjectStore } from "../project/store";
import { workspaceVersion } from "../project/version";
import { buildTaskInbox,implementationSession } from "@z9t/tasks-core";
import { ProjectExecution } from "../project/execution";
import { bindTaskEditor, cancelPreparedTask } from "./task-input";
import { prepareProjectBrief } from "../project/brief";
import { formatProjectRules } from "@z9t/workflow-ui-protocol";

function subcommandCompletions(
	argumentPrefix: string,
	items: readonly { value: string; description: string }[],
): { value: string; label: string; description: string }[] | null {
	const prefix = argumentPrefix.trimStart();
	if (/\s/.test(prefix)) return null;
	const needle = prefix.toLowerCase();
	const matches = items
		.filter(item => item.value.startsWith(needle))
		.map(item => ({ value: item.value, label: item.value, description: item.description }));
	return matches.length ? matches : null;
}

const commands: SlashCommand[] = [
	{ name: "help", description: "显示当前产品支持的命令" },
	{ name: "agent", description: "打开产品主菜单" },
	{
		name: "preset",
		description: "切换预设，管理草稿、资源和启动默认",
		argumentHint: "[use|show|edit|create|copy|bind|default|defaults] [ID] [--new]",
		allowArgs: true,
	},
	{
		name: "code-mode",
		description: "查看或切换当前会话的 Code Mode",
		argumentHint: "[status|off|on|auto]",
		allowArgs: true,
	},
	{ name: "context", description: "查看上下文用量和已加载资源" },
	{
		name: "access",
		aliases: ["authorization"],
		description: "查看可用工具、临时授权和操作许可三层状态",
		argumentHint: "[list]",
		allowArgs: true,
	},
	{ name: "rules", description: "查看工作目录、项目规则来源和跳过原因" },
	{
		name: "btw",
		description: "并行问旁支问题，或查看独立保存的旁支历史",
		argumentHint: "[问题]",
		allowArgs: true,
	},
	{ name: "connections", description: "管理自定义模型服务、探测模型或切回原生登录" },
	{ name: "model", description: "选择或切换本会话模型", argumentHint: "[key] [思考强度]", allowArgs: true },
	{ name: "login", description: "登录模型供应商（复用 OMP /login）", argumentHint: "[provider]", allowArgs: true },
	{ name: "logout", description: "退出已登录的模型供应商", argumentHint: "[provider]", allowArgs: true },
	{ name: "effort", description: "查看或设置本会话思考强度", argumentHint: "[强度]", allowArgs: true },
	{ name: "retry", aliases: ["continue"], description: "重新请求模型，继续上一轮失败、中断的回答" },
	{ name: "redo", description: "确认后按 /retry 重新请求模型，不重做文件修改" },
	{ name: "fork", description: "从已完成的回复创建新对话，共用当前文件；可另选恢复预览" },
	{
		name: "undo",
		description: "恢复最近一轮直接文件修改，保留聊天；--history 选择轮次或文件",
		argumentHint: "[--history]",
		allowArgs: true,
	},
	{ name: "diff", description: "查看项目差异及未覆盖文件", argumentHint: "[本地基准]", allowArgs: true },
	{
		name: "review",
		description: "确认差异后只读审查，或查看历史",
		argumentHint: "[本地基准|--history]",
		allowArgs: true,
	},
	{ name: "fresh", description: "重建模型连接状态，保留本地聊天" },
	{ name: "usage", description: "查看本会话本地 token 和费用统计" },
	{
		name: "trace",
		description: "开启本地请求轨迹、查看正文及比较请求差异",
		argumentHint: "[on|off|list|show <ID>|compare <ID-A> <ID-B>]",
		allowArgs: true,
	},
	{
		name: "tools",
		description: "查看工具状态、临时启用或撤销工具授权",
		argumentHint: "[list|allow <名称>|revoke <名称>|clear]",
		allowArgs: true,
	},
	{
		name: "resources",
		description: "热切换工具、技能、指令和附加提示词",
		argumentHint: "[list|on <ID>|off <ID>|reload]",
		allowArgs: true,
	},
	{
		name: "jobs",
		description: "查看后台任务、输出或停止任务",
		argumentHint: "[output <id> [cursor]|stop <id>]",
		allowArgs: true,
	},
	{
		name: "todo",
		description: "查看本轮执行步骤；all 合并查看工作台项目任务",
		argumentHint: "[all]",
		allowArgs: true,
		getArgumentCompletions: argumentPrefix =>
			subcommandCompletions(argumentPrefix, [
				{ value: "all", description: "合并查看工作台项目任务（旧视图）" },
			]),
	},
	{
		name: "project",
		description: "项目任务、人工核对与独立复审。载入交接说明后按回车发送。",
		argumentHint: "[list|find <词>|memory|inbox|new <标题>|link|resume|continue|start|handoff|unbind|check|verify|signoff|review|rework] [T#]",
		allowArgs: true,
		getArgumentCompletions: argumentPrefix =>
			subcommandCompletions(argumentPrefix, [
				{ value: "list", description: "列出项目任务" },
				{ value:"inbox",description:"查看待处理和阻塞任务" },
				{ value:"new",description:"按标题创建任务" },
				{ value:"link",description:"关联当前会话" },
				{ value:"start",description:"准备说明，手动回车发送" },
				{ value:"handoff",description:"核对目标会话与交接材料" },
				{ value:"unbind",description:"解除任务草稿绑定，保留正文" },
				{ value:"check",description:"对照原会话核对接收结果" },
				{ value:"verify",description:"记录单项检查依据" },
				{ value:"signoff",description:"核对条件版本和签收依据" },
				{ value:"review",description:"新建隔离只读复审会话" },
				{ value:"rework",description:"查看结构化退回范围和未验证项" },
				{ value: "search", description: "按编号、会话或标题查找" },
				{ value: "find", description: "按编号、会话或标题查找" },
				{ value: "memory", description: "查看项目记忆能力与来源" },
				{ value: "resume", description: "恢复任务关联的会话" },
				{ value: "continue", description: "继续任务关联的会话" },
			]),
	},
	{
		name: "goal",
		description: "持续推进目标，管理暂停、恢复和 token 预算",
		argumentHint: "[目标|set <目标>|show|pause|resume|drop|budget <N|off>]",
		allowArgs: true,
	},
	{
		name: "skills",
		description: "查看已登记技能，临时启用或撤销",
		argumentHint: "[list|allow <名称>|revoke <名称>|clear]",
		allowArgs: true,
	},
	{ name: "mcp", description: "管理 MCP 连接与指定工具的临时授权", argumentHint: "[temporary]", allowArgs: true },
	{
		name: "permissions",
		description: "切换手动授权、自动授权或完整授权（无沙箱）",
		argumentHint: "[manual|auto|full]",
		allowArgs: true,
	},
	{
		name: "plan",
		aliases: ["agent-plan"],
		description: "切换或查看计划模式",
		argumentHint: "[on|off|status|submit|review]",
		allowArgs: true,
	},
	{ name: "compact", description: "压缩当前上下文", argumentHint: "[soft] [关注内容]", allowArgs: true },
	{
		name: "session",
		description: "查看、重命名、置顶或归档当前会话",
		argumentHint: "[info|rename <标题>|archive [on|off]|pin [on|off]]",
		allowArgs: true,
	},
	{ name: "find", description: "查找当前会话的消息", argumentHint: "[关键词]", allowArgs: true },
	{
		name: "resume",
		description: "按标题、编号或正文查找旧会话",
		argumentHint: "[--archived] [标题|会话ID|#短编号|--text 关键词]",
		allowArgs: true,
	},
	{ name: "new", description: "保存旧会话并开始空白会话，重置授权" },
	{ name: "hotkeys", description: "查看快捷键" },
	{ name: "quit", aliases: ["q"], description: "退出并保存会话" },
];

export function productCommandCatalog(_state: Pick<RunState, "resources">): SlashCommand[] {
	return [...commands];
}

/** Demo/onboarding checks keep recommended commands inside the real catalog. */
export const PRODUCT_COMMAND_NAMES: readonly string[] = commands.map(command => command.name);

export { parseProductCommand } from "../control/input";

/** Read-only command output: starts at the top, pages, and never offers submit or
 *  external-editor actions. The editable preview stays reserved for /undo (issue 01). */
export async function showProductData(ctx: ExtensionContext, title: string, data: unknown): Promise<void> {
	const body = typeof data === "string" ? data : JSON.stringify(redact(data), null, 2);
	await showProductDocument(ctx.ui, title, body, {
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		supportsEditor: ctx.ui.supportsEditor,
		signal: ctx.signal,
	});
}

/** Project/workflow records can copy prompts or tokens into titles and evidence. */
function redactedText(text: string): string {
	return redact(text) as string;
}

function showProjectData(ctx: ExtensionContext, title: string, text: string): Promise<void> {
	return showProductData(ctx, redactedText(title), redactedText(text));
}

export function toggleProductPlan(state: RunState, ctx: ExtensionContext, session?: AgentSession): void {
	if (session?.getGoalModeState()?.enabled) throw new Error("目标仍在执行；先用 /goal pause 暂停，再切换计划模式。");
	state.policy.mode = state.policy.mode === "plan" ? "execute" : "plan";
	updateProductStatus(state, ctx);
	ctx.ui.notify(
		state.policy.mode === "plan"
			? "计划模式：禁止写入和命令执行。用 /plan submit 将最新回复设为待审计划。"
			: "已进入执行模式，按当前授权方式处理操作。",
		"info",
	);
}

/**
 * `/project` reads the workbench project board and the local memory status.
 * It never creates, starts or accepts a task and never sends a prompt: the
 * only action it can take is an explicit, user-requested resume of a linked
 * session through the existing `/resume` path.
 */
async function projectFromCommand(
	state: RunState,
	ctx: ExtensionContext,
	args: string,
	session: AgentSession,
	ensureIdle: () => void,
	getSession:()=>AgentSession|undefined,
): Promise<void> {
	const presetId = state.preset?.id ?? "legacy";
	const current = { presetId, sessionId: state.sessionId };
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const queryFor = (from: number) => tokens.slice(from).join(" ");
	const verb = tokens[0]?.toLowerCase();
	if(verb==="unbind"){
		ensureIdle();
		if(!await ctx.ui.confirm("解除输入区的任务绑定","保留正文，下次回车会按普通消息发给当前会话。原请求和任务阶段均保留。"))return;
		ctx.ui.notify(cancelPreparedTask(state)?"已解除任务关联，草稿仍保留在编辑区。":"当前没有可解除的准备说明，或原请求仍在处理。","info");
		return;
	}
	if (verb === "memory") {
		const memory = await loadProjectMemory(state, session.getActiveToolNames(), PROJECT_MEMORY_TOOL);
		await showProjectData(
			ctx,
			"项目记忆 · 能力与来源",
			formatProjectMemory(memory, { presetId, memoryTool: PROJECT_MEMORY_TOOL }),
		);
		return;
	}
	if (!(await projectTasksEnabled(state))) {
		clearActiveProjectTask(state);
		await showProjectData(
			ctx,
			"项目任务 · 集成已关闭",
			formatProjectOverview({ file: "", exists: false, disabled: true }),
		);
		return;
	}
	const project = await loadProject(state);
	rememberActiveProjectTask(state, project);
	if (verb==="new" || verb==="create") {
		ensureIdle();
		const title=queryFor(1);
		if (!title) throw new Error("用法：/project new <标题>");
		const store=await ProjectStore.open(state.home,state.cwd);
		const next=await store.editBoard({type:"create",title},project.snapshot?.revision??0);
		const task=next.tasks.find(item=>!project.snapshot?.tasks.some(old=>old.id===item.id));
		if(task)ctx.ui.notify(redactedText("已创建 "+projectTaskLabel(task)+"。使用 /project link T"+task.number+" 关联本会话。"),"info");
		return;
	}
	if (!verb || verb === "list") {
		await showProjectData(ctx, "项目任务 · 列表", formatProjectOverview(project));
		return;
	}
	if (project.error || !project.snapshot) {
		await showProjectData(ctx, "项目任务 · 列表", formatProjectOverview(project));
		return;
	}
	const tasks = project.snapshot.tasks;
	if(verb==="inbox"){
		const inbox=buildTaskInbox(tasks,project.snapshot.schemaVersion===2?project.snapshot.runs:[],[]);
		const result=inbox.items.map(row=>{
			const task=tasks.find(item=>item.id===row.taskId)!;
			return projectTaskLabel(task)+" · "+row.targets.map(target=>({approval:"审批",answer:"待答复",review:"待验收",user:"待确认",failed:"失败或中断",verify:"待核对"})[target.kind]+" "+target.id).join(" / ");
		});
		if(inbox.dependencies.length)result.push("仅等外部依赖："+inbox.dependencies.map(projectTaskLabel).join("、"));
		await showProjectData(ctx,"待我处理",redactedText(result.join("\n")||"当前没有可定位的任务待办。"));
		return;
	}
	if(verb==="verify"||verb==="signoff") {
		ensureIdle();
		const matches=findProjectTasks(tasks,tokens[1]??"");
		if(!/^T?\d+$/iu.test(tokens[1]??"")||matches.length!==1)throw new Error("请使用 /project verify T1 或 /project signoff T1 选择一项任务。");
		const task=matches[0]!;
		const board=project.snapshot;
		if(board.schemaVersion!==2)throw new Error("此项目仍为 v1，通过工作台可使用原有文字签收。");
		const criteria=task.criteriaHistory?.at(-1);
		const run=board.runs.findLast(item=>item.taskId===task.id&&item.role!=="review"&&item.startedAt!==null);
		if(!run||!criteria?.items.length||run.criteriaVersion!==criteria.version)throw new Error("缺少当前验收版本的执行，请先查看任务历史。");
		const store=await ProjectStore.open(state.home,state.cwd);
		if(verb==="verify"){
			const labels=criteria.items.map((item,index)=>(index+1)+" "+redactedText(item.text));
			const selected=await ctx.ui.select("本次实际核对了哪一项？",labels);
			const item=selected&&criteria.items[labels.indexOf(selected)];
			if(!item)return;
			const status=await ctx.ui.select("检查结论",["取消","通过","失败"]);
			if(!status||status==="取消")return;
			const note=await ctx.ui.input("请写明实际检查范围及依据");
			if (!note?.trim())return;
			const ref=await workspaceVersion(state.cwd,state);
			await store.saveCheck({taskId:task.id,runId:run.runId,criteriaVersion:criteria.version,criterionIds:[item.id],summary:note,verdict:status==="通过"?"pass":"fail"},board.revision,ref);
			ctx.ui.notify("已保存本项实际核对结果。","info");
			return;
		}
		await showProjectData(ctx,"人工签收",formatProjectTaskDetail(task,{...current,handoffEnabled:!!state.handoff,board,revisionRef:await workspaceVersion(state.cwd,state)}));
		ctx.ui.notify("请在 GUI 逐项核对依据、接受例外或退回修改。","info");
		return;
	}
	if(verb==="rework"){
		const found=findProjectTasks(tasks,tokens[1]??"");
		const task=found[0];
		if(!task||found.length!==1||!/^T?\d+$/iu.test(tokens[1]??"")) throw new Error("使用 /project rework T1 核对一项任务。");
		const review=task.reviews?.at(-1);
		if(!review)throw new Error("尚无独立复审记录。");
		const rows=["实现 "+review.targetSession.presetId+"/"+review.targetSession.sessionId,"只读复审 "+review.reviewer.presetId+"/"+review.reviewer.sessionId+" · "+review.modelId+" · "+(review.sameModel===null?"原模型未知":review.sameModel?"相同模型":"不同模型"),"执行 "+review.inspectedRunId+" · 条件第 "+review.criteriaVersion+" 版"];
		if("verdict" in review){
			rows.push(({changes:"需修改",pass:"复审通过，待人工验收",unknown:"无法验证"})[review.verdict]);
			for(const issue of review.findings)rows.push([({existing:"原条件失败",new:"新增",unknown:"无法验证"})[issue.kind],issue.scope,issue.reproduction,issue.expected,issue.actual,issue.evidence,issue.suggestion].join(" · "));
		}
		rows.push(task.rework?.reviewId===review.reviewId?"请回到原实现会话，用 /project handoff T"+task.number+" 核对退回说明。":"请在工作台记录结论、选择退回范围或人工签收。");
		await showProjectData(ctx,"复审与返工",redactedText(rows.join("\n")));
		return;
	}
	if(verb==="review"){
		ensureIdle();
		const matches=findProjectTasks(tasks,tokens[1]??"");
		const task=matches[0];
		const board=project.snapshot;
		if(!task||matches.length!==1||!/^T?\d+$/iu.test(tokens[1]??"")||board.schemaVersion!==2)
			throw new Error("请在已升级的隔离项目中使用 /project review T1。");
		const run=board.runs.findLast(item=>item.taskId===task.id&&item.role!=="review"&&item.startedAt!==null);
		if(!run?.endedAt || !state.sessions)throw new Error("请先核对已结束的原实现执行和会话控制器。");
		if(ctx.ui.getEditorText().trim())throw new Error("输入区已有草稿，请先保存或复制。");
		if(!await ctx.ui.confirm("新建独立只读会话 · 工具全部关闭",redactedText(projectTaskLabel(task)+" · 原会话 "+run.session.sessionId+" · "+run.runId)))return;
		const sessions=state.sessions;
		const result=await startIsolatedReview(state,{taskId:task.id,runId:run.runId,expectedRevision:board.revision},async()=>{
			await sessions.startNew(ctx.signal);
			const fresh=getSession();
			if(!fresh)throw new Error("未能确认新会话。");
			return {key:{presetId,sessionId:state.sessionId},session:fresh};
		});
		updateProductStatus(state,ctx);
		ctx.ui.notify(redactedText("只读复审 "+result.key.sessionId+" 已关联。使用 /project handoff T"+task.number+" 核对全文。"),"info");
		return;
	}
	if (verb === "start" || verb==="handoff" || verb==="link" || verb==="check") {
		ensureIdle();
		if(!/^T?\d+$/i.test(tokens[1]??""))throw new Error("请用当前工作区的唯一任务编号，如 /project start T1。");
		const matches=findProjectTasks(tasks,tokens[1]!);
		if(matches.length!==1)throw new Error("未找到唯一匹配任务，请使用 /project find 核对");
		const task=matches[0]!;
		const store=await ProjectStore.open(state.home,state.cwd);
		const matchesSession=task.sessions.some(item=>item.presetId===presetId&&item.sessionId===state.sessionId);
		if(verb==="link"){
			if(!matchesSession)await store.editBoard({type:"linkSession",taskId:task.id,session:current},project.snapshot.revision);
			ctx.ui.notify(redactedText("会话已关联 "+projectTaskLabel(task)+"，说明尚未发送。"),"info");
			return;
		}
		if(verb==="check"){
			const execution=await ProjectExecution.open(state.home,state.cwd);
			await execution.recoverSavedReceipts();
			const fresh=await execution.read();
			if (fresh.schemaVersion!==2)throw new Error("此项目仍使用 v1，未建立执行记录。");
			const open=fresh.runs.filter(run=>run.taskId===task.id&&run.endedAt===null&&(run.state==="unverified"||run.startedAt!==null));
			const chosen=tokens[2]?open.find(run=>run.requestId===tokens[2]):open.length===1?open[0]:undefined;
			if(!chosen){
				await showProjectData(ctx,"待核对请求",open.length?redactedText(open.map(r=>r.requestId+" · "+r.session.presetId+"/"+r.session.sessionId).join("\n")):"没有待核对的发送请求。");
				return;
			}
			if(chosen.session.sessionId!==current.sessionId||chosen.session.presetId!==current.presetId)
				throw new Error(redactedText("请先查看原会话 "+chosen.session.presetId+"/"+chosen.session.sessionId+"，再用 /project check 核对。"));
			if(chosen.startedAt!==null&&(session.isStreaming||session.hasAdmittedSubmission))throw new Error("原会话仍在运行，先核对中断结果。");
			const observed=await ctx.ui.select(redactedText("请先查看原会话记录 · "+chosen.requestId),
				chosen.startedAt===null?["取消核对","已接收","确认未接收"]:["取消核对","原回合已中断且无结束回执"]);
			if (!observed || observed==="取消核对")return;
			const note=await ctx.ui.input("核对依据（只记入项目历史）");
			if(!note?.trim()||!(await ctx.ui.confirm("确认核对结论",observed+" · "+projectTaskLabel(task))))return;
			if(current.presetId!==(state.preset?.id??"legacy")||current.sessionId!==state.sessionId||session.isStreaming||session.hasAdmittedSubmission)throw new Error("原会话已变化或正忙，核对未写入");
			await execution.verifyByUser(task.id,chosen.requestId,observed==="已接收"?"accepted":observed==="确认未接收"?"rejected":"interrupted",note,fresh.revision);
			ctx.ui.notify("已保存核对结果，模型调用增量为 0。","info");
			return;
		}
		if(!matchesSession)throw new Error("请先明确关联当前会话，使用 /project link T"+task.number);
		const reviewing=task.reviews?.some(item=>!("verdict" in item)&&item.reviewer.sessionId===current.sessionId&&item.reviewer.presetId===current.presetId);
		const blocked=reviewing?undefined:projectStartBlockedHint(task);
		if(blocked)throw new Error(blocked);
		if(ctx.ui.getEditorText().trim())throw new Error("输入区已有草稿，请先保存或复制后再准备任务说明。");
		const handoff=project.snapshot.schemaVersion===2 ? await prepareProjectBrief(state,project.snapshot.projectId,task.id,current):undefined;
		const description=handoff?.text??formatProjectTaskDetail(task,{...current,handoffEnabled:!!state.handoff});
		if(!await ctx.ui.confirm("只载入任务说明，按回车前可继续编辑",description))return;
		const key={projectId:project.snapshot.projectId,taskId:task.id,requestId:crypto.randomUUID(),expectedRevision:project.snapshot.revision,briefStamp:handoff?.stamp};
		bindTaskEditor(state,key,description);
		ctx.ui.setEditorText(description);
		ctx.ui.notify(redactedText("任务说明已载入编辑区 · "+projectTaskLabel(task)+" · 核对后按回车发送"),"info");
		return;
	}
	if (verb === "find" || verb === "search") {
		const query = queryFor(1);
		if (!query) throw new Error("用法：/project find <编号、会话 ID 或标题片段>");
		await showProjectData(ctx, "项目任务 · 查找", formatProjectMatches(tasks, query));
		return;
	}
	if (verb === "resume" || verb === "continue") {
		const query = queryFor(1);
		if (!query) throw new Error("用法：/project resume <T#、会话 ID 或标题>");
		// Ambiguous matches must never auto-switch, and busy sessions must not even
		// open a picker that asks the human to wait for an impossible switch.
		ensureIdle();
		if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再恢复旧会话。");
		const matches = orderProjectTasks(findProjectTasks(tasks, query));
		if (!matches.length) {
			await showProjectData(ctx, "项目任务 · 查找", formatProjectMatches(tasks, query));
			return;
		}
		let task = matches[0]!;
		if (matches.length > 1) {
			if (!ctx.hasUI) {
				await showProjectData(ctx, "项目任务 · 多个匹配", formatProjectMatches(tasks, query));
				ctx.ui.notify("有多个匹配的项目任务；请用 T# 编号明确指定，未切换会话。", "info");
				return;
			}
			const labels = matches.map(
				item => `${projectTaskHeading(item)} · ${projectStageLabel(item.stage)}`,
			);
			const choice = await ctx.ui.select("项目任务 · 选择要恢复的任务", labels, { signal: ctx.signal });
			const chosen = labels.indexOf(choice ?? "");
			if (chosen < 0) {
				ctx.ui.notify("未选择项目任务；没有切换会话。可用 /project find 查看匹配。", "info");
				return;
			}
			task = matches[chosen]!;
		}
		await showProjectData(
			ctx,
			`项目任务 · ${projectTaskLabel(task)}`,
			formatProjectTaskDetail(task, { ...current, handoffEnabled: !!state.handoff }),
		);
		const blocked = projectStartBlockedHint(task);
		if (blocked) {
			ctx.ui.notify(redactedText(blocked), "info");
			return;
		}
		const linked = implementationSession(task);
		if (!linked) {
			ctx.ui.notify(
				"该任务还没有关联会话；请在浏览器工作台「项目」面板点击“开始任务”。终端不会创建会话或派发任务。",
				"info",
			);
			return;
		}
		const linkedPreset = projectPlainText(linked.presetId);
		const linkedSession = projectPlainText(linked.sessionId);
		if (!linkedPreset || !linkedSession) {
			ctx.ui.notify("该任务的关联会话记录不完整；请在浏览器工作台「项目」面板核对后继续。", "info");
			return;
		}
		if (linkedSession === state.sessionId && linkedPreset === presetId) {
			ctx.ui.notify("该任务的关联会话就是当前会话；直接输入新的要求即可。", "info");
			return;
		}
		if (linkedPreset !== presetId && !state.handoff) {
			ctx.ui.notify(
				redactedText(
					`该会话属于预设 ${linkedPreset}；当前终端未启用预设交接，请在浏览器工作台继续，或退出后用 --preset ${linkedPreset} 启动再 /resume ${linkedSession}。`,
				),
				"info",
			);
			return;
		}
		// Re-check after the picker: the session may have become busy meanwhile.
		ensureIdle();
		if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再恢复旧会话。");
		clearActiveProjectTask(state);
		ctx.ui.notify(
			redactedText(`正在恢复项目任务 ${projectTaskLabel(task)} 的关联会话；不会自动发送任务提示。`),
			"info",
		);
		try {
			// The existing /resume path owns idle checks, in-process switching and
			// preset handoff. It never sends a prompt on its own.
			await resumeFromCommand(state, ctx, linkedSession, ensureIdle);
		} catch (error) {
			ctx.ui.notify(
				redactedText(
					`未能从终端恢复关联会话：${replaceTabs(error instanceof Error ? error.message : String(error))}。请按上面的继续说明使用 /resume 或浏览器工作台。`,
				),
				"warning",
			);
		}
		return;
	}
	// A bare query is a lookup, not a task start: one match opens the read-only
	// detail, several matches list them, none reports a miss.
	const query = queryFor(0);
	const matches = orderProjectTasks(findProjectTasks(tasks, query));
	if (matches.length === 1) {
		await showProjectData(
			ctx,
			`项目任务 · ${projectTaskLabel(matches[0]!)}`,
			[
				formatProjectTaskDetail(matches[0]!, { ...current, handoffEnabled: !!state.handoff, board: project.snapshot, revisionRef:matches[0]!.checks?.length?await workspaceVersion(state.cwd,state):undefined }),
				...(project.snapshot.schemaVersion===2 ? project.snapshot.runs.filter(run=>run.taskId===matches[0]!.id).map(run=>
					redactedText(`执行 ${run.requestId} · ${run.session.presetId}/${run.session.sessionId} · ${run.state==="unverified"?"待核对，先查看原会话，再用 /project check T"+matches[0]!.number+" "+run.requestId:run.state}${run.manualCheck?" · 人工核对："+run.manualCheck.note:""}`)) : []),
			].join("\n"),
		);
		return;
	}
	await showProjectData(
		ctx,
		matches.length ? "项目任务 · 多个匹配" : "项目任务 · 未找到",
		formatProjectMatches(tasks, query),
	);
}

/** Used by /undo and the existing per-change restore menu. */
export async function restoreFromCommand(
	state: RunState,
	ctx: ExtensionContext,
	api: ExtensionAPI,
	changes: Change[],
	ensureIdle: () => void,
): Promise<void> {
	// A menu may hold a selection that was restored by an earlier invocation.
	// Re-read the journal so a stale list can neither restore twice nor send a
	// duplicate file-undo notification. Unknown ids are treated as absent.
	const pending = changes.filter(change => state.journal.get(change.id)?.restored === false);
	if (!pending.length) {
		ctx.ui.notify("没有尚未恢复的文件工具修改。", "info");
		return;
	}
	const preview = describeRestore(pending);
	// Preview the whole selected turn per file, not just the last call. A file
	// edited twice shows from its first before-state to its final after-state.
	const grouped = new Map<string, Change[]>();
	for (const change of pending) grouped.set(change.path, [...(grouped.get(change.path) ?? []), change]);
	const diffs = [...grouped.values()].map(changes => {
		const displayPath = fullPathLabel(changes[0]!.path);
		return { path: displayPath, ...turnFilePreview(changes, displayPath) };
	});
	const actionLabel = (action: "delete" | "overwrite" | "recreate"): string =>
		action === "delete"
			? "删除（本轮创建，恢复后将不存在）"
			: action === "recreate"
				? "重建（本轮删除，恢复为原内容）"
				: "覆盖（恢复为修改前的内容）";
	try {
		ensureIdle();
		if (ctx.hasUI) {
			// The preview is a decision surface: in the TUI, Esc (undefined
			// result) must abort before anything touches the disk, even in
			// auto/full mode. The per-file list sits last so the editor cursor,
			// which starts at the end, opens on the affected paths.
			const previewTitle =
				ctx.mode === "tui" ? "恢复预览（Esc 取消，Ctrl+Enter 继续）" : "恢复预览（关闭后确认）";
			const closed = await ctx.ui.editor(
				previewTitle,
				replaceTabs(
					JSON.stringify(
						redact({
							diffs,
							note: "关闭预览不会修改文件。Esc 取消；确认继续后还需单独确认本次恢复。只恢复列出的直接文本修改；聊天保留。命令、Git、MCP 和外部服务不在范围内。恢复会先整批校验；写入中若某文件变化会停止，并列出已恢复文件。",
							deleteCount: preview.deleteCount,
							overwriteCount: preview.overwriteCount,
							recreateCount: preview.recreateCount,
							files: preview.files.map(file => ({
								path: fullPathLabel(file.path),
								action: actionLabel(file.action),
								changes: file.changes,
							})),
						}),
						null,
						2,
					),
				),
			);
			if (closed === undefined && ctx.mode === "tui") {
				ctx.ui.notify("已取消恢复；没有修改任何文件。", "info");
				return;
			}
			// A cancel-first select keeps Enter on the safe choice and still shows
			// every path on hosts whose editor cannot render the preview. Keep the
			// title short enough for the selector; the preview has the full list.
			const shown = preview.files.slice(0, 8);
			const lines = shown.map(file => `${actionLabel(file.action)}：${fullPathLabel(file.path)}`);
			if (preview.files.length > shown.length)
				lines.push(`……还有 ${preview.files.length - shown.length} 个文件，完整列表见预览。`);
			const choice = await ctx.ui.select(
				`确认恢复这些文件？\n共 ${preview.files.length} 个：删除 ${preview.deleteCount}、重建 ${preview.recreateCount}、覆盖 ${preview.overwriteCount}。\n${lines.join("\n")}\n\n确认后会实际删除、覆盖或重建工作区文件；写入中若某文件变化会停止并列出已恢复文件。`,
				["取消恢复", "确认恢复"],
			);
			if (choice !== "确认恢复") {
				ctx.ui.notify("已取消恢复；没有修改任何文件。", "info");
				return;
			}
		}
		const outcome = await restoreFileChanges(state, pending, ensureIdle);
		ctx.ui.notify(
			`已恢复 ${outcome.restored.length} 个文件${outcome.unchanged.length ? `，${outcome.unchanged.length} 个无需恢复` : ""}；聊天记录保留。`,
			"info",
		);
	} catch (error) {
		ctx.ui.notify(replaceTabs(error instanceof Error ? error.message : String(error)), "error");
	} finally {
		// A disk error during a batch may leave a subset restored. Tell the model
		// about exactly those files even if the command did not finish completely.
		const restored = pending
			.map(change => state.journal.get(change.id))
			.filter((change): change is Change => change?.restored === true);
		if (restored.length)
			api.sendMessage({
				customType: "file-undo",
				content: prompt.render(undoneMessage, {
					files: JSON.stringify([...new Set(restored.map(change => change.path))]),
				}),
				display: true,
			});
	}
}

export async function handleProductCommand(
	text: string,
	state: RunState,
	ctx: ExtensionContext,
	api: ExtensionAPI,
	getSession: () => AgentSession | undefined,
): Promise<InputEventResult | undefined> {
	const legacySkill = parseSkillInvocation(text);
	if (legacySkill) {
		ctx.ui.notify(
			`技能已改用 $ 调用；请输入 $${legacySkill.name}${legacySkill.args ? ` ${legacySkill.args}` : ""}。`,
			"info",
		);
		return { handled: true, restoreText: text };
	}
	const parsed = parseProductCommand(text);
	if (!parsed) return;
	const { name, args } = parsed;
	// OMP's native /login and /logout own the OAuth + API-key flows, provider
	// pickers and credential persistence; hand those commands back unchanged.
	if (name === "login" || name === "logout") {
		if (state.models?.mode !== "native") {
			ctx.ui.notify(
				state.models?.mode === "demo"
					? "离线演示使用模拟模型。退出演示后可运行 z9t login。"
					: EXPLICIT_MODEL_LOGIN_HINT,
				"info",
			);
			return { handled: true };
		}
		return { text: text.trim() };
	}
	const command = commands.find(command => command.name === name || command.aliases?.includes(name));
	if (!command) {
		const hint =
			name === "stop"
				? "按 Esc 停止当前回答。"
				: name === "history"
					? "用 /find 查找当前会话，或按 F2 查看其他会话。"
					: ["pin", "archive", "rename"].includes(name)
						? `请使用 /session ${name} 管理当前会话。`
						: "此命令尚未接入产品入口，使用 /help 查看支持的命令。";
		ctx.ui.notify(hint, "info");
		return { handled: true };
	}
	const usage = () => {
		ctx.ui.notify(`用法：/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}`, "info");
		return { handled: true };
	};
	if (args && !command.allowArgs) return usage();
	if (command.name === "btw") {
		// Native TUI dispatch owns its independent request, Escape handling, and
		// side-history storage. It remains available while the main turn runs.
		if (ctx.mode === "tui") return;
		ctx.ui.notify("/btw 只支持交互终端；请启动终端界面后使用。", "info");
		return { handled: true };
	}
	if (command.name === "agent") return;
	if (command.name === "trace") {
		try {
			await traceFromCommand(state, ctx, args);
		} catch (error) {
			ctx.ui.notify(replaceTabs(error instanceof Error ? error.message : String(error)), "error");
		}
		return { handled: true };
	}
	if (command.name === "goal") {
		if (resourceDisabled(state.config, "tool:goal") && !/^(?:show|pause|drop)(?:\s|$)/i.test(args)) {
			ctx.ui.notify("goal 工具已关闭；请先 /resources on tool:goal。", "info");
			return { handled: true };
		}
		if (state.light) {
			ctx.ui.notify("轻量模式没有 goal 工具；请正常启动后使用 /goal。", "info");
			return { handled: true };
		}
		if (ctx.mode !== "tui") {
			ctx.ui.notify("/goal 需要交互终端；请在 TUI 中设置和管理目标。", "info");
			return { handled: true };
		}
		if (state.policy.mode === "plan" && !/^(?:show|pause|drop)(?:\s|$)/i.test(args)) {
			ctx.ui.notify("计划模式不能启动或恢复 goal；先用 /plan 切回执行模式。", "info");
			return { handled: true };
		}
		const paused = getSession()?.getGoalModeState();
		if (/^resume\s*$/i.test(args) && paused?.goal.status === "paused") {
			// A cold resume needs the saved objective; same-process resumes
			// must preserve any newer constraints the human already supplied.
			if (!state.policy.userTask.trim()) state.policy.setUserTask(paused.goal.objective);
		}
		return;
	}
	if (command.name === "quit") return;
	if (command.name === "compact") {
		if (/^(?:remote|snapcompact)(?:\s|$)/i.test(args)) return usage();
		// Explicitly use OMP's summarization path rather than remote/bitmap modes.
		return { text: `/compact ${/^soft(?:\s|$)/i.test(args) ? args : `soft ${args}`}`.trim() };
	}
	const session = getSession();
	if (!session) {
		ctx.ui.notify("会话尚未初始化。", "error");
		return { handled: true };
	}
	const ensureIdle = () => {
		ctx.signal?.throwIfAborted();
		if (!ctx.isIdle() || ctx.hasPendingMessages() || session.hasPostPromptWork || session.isCompacting)
			throw new Error("会话仍在运行或有排队消息；先按 Esc 停止并等待完成。");
	};
	try {
		switch (command.name) {
			case "preset":
				await presetFromCommand(state, ctx, args, ensureIdle, () =>
					showProductData(ctx, "当前预设与实际生效内容", {
						preset: state.preset ?? { id: "legacy" },
						light: state.light,
						tools: session.getActiveToolNames(),
						resources: state.resources.entries,
						model: state.models?.current(),
						mcp: state.mcp.status(),
						sessionDirectory: state.sessionDirectory,
					}),
				);
				break;
			case "code-mode":
				if (args === "on" || args === "off" || args === "auto") {
					ensureIdle();
					setCodeMode(state, args);
				} else if (args && args !== "status") return usage();
				ctx.ui.notify(`Code Mode 当前会话：${codeMode(state) ?? "不可用"}`, "info");
				break;
			case "resources":
				await resourcesFromCommand(state, ctx, args);
				break;
			case "access":
				if (args && args !== "list" && args !== "status") return usage();
				await showResourceDocument(ctx, "授权分层 · 只读", authorizationStatusText(state, session));
				break;
			case "rules":
				if (args) return usage();
				await showResourceDocument(ctx, "项目规则来源 · 只读", formatProjectRules(projectRulesSnapshot(state)));
				break;
			case "connections":
				ensureIdle();
				await connectionMenu(state.home, ctx);
				break;
			case "model":
				await selectModel(state, ctx, args);
				break;
			case "find":
				await findFromCommand(session, ctx, args);
				break;
			case "resume":
				await resumeFromCommand(state, ctx, args, ensureIdle);
				break;
			case "new": {
				ensureIdle();
				if (!state.sessions) throw new Error("会话管理尚未初始化。");
				const before = authorizationSnapshot(state, session);
				const result = await state.sessions.startNew(ctx.signal);
				updateProductStatus(state, ctx);
				const transition = authorizationTransition(
					"new",
					before,
					authorizationSnapshot(state, session),
					result.refreshFailed
						? "旧聊天和记录已保存，但界面刷新失败；请退出后用 --resume 重新打开当前会话。"
						: "旧聊天和记录可通过 /resume 恢复。",
				);
				ctx.ui.notify(transition, result.refreshFailed ? "warning" : "info");
				break;
			}
			case "hotkeys":
				await showProductData(ctx, "快捷键 · /help 查看命令", productHotkeys());
				break;
			case "help":
				await showProductData(
					ctx,
					"命令帮助",
					productCommandCatalog(state)
						.map(
							command =>
								`/${command.name}${command.aliases?.length ? `（${command.aliases.map(alias => `/${alias}`).join("、")}）` : ""}${command.argumentHint ? ` ${command.argumentHint}` : ""} — ${command.description}`,
						)
						.join("\n") + "\n\n技能单独使用 $名称 [需求] 调用；输入 $ 查看已启用技能。",
				);
				break;
			case "context":
				await showProductData(ctx, "上下文", {
					usage: session.getContextUsage() ?? null,
					resources: state.resources.entries,
					note: "用量为本地估计，服务端统计可能不同。",
				});
				break;
			case "usage":
				await showProductData(ctx, "本地用量", {
					...session.getSessionStats(),
					automaticReview: state.policy.reviewUsage,
					codeReview: await state.review?.stats(),
					model: state.models?.current(),
					pricingStatus: state.models ? getModelPricingStatus(state.models.activeModel()) : undefined,
					note: "仅当前会话累计；按模型返回用量及目录价格估算，不代表订阅剩余额度或账单；未知价格时记录的 0 不能当作免费。",
				});
				break;
			case "session": {
				const words = args.trim().split(/\s+/).filter(Boolean);
				const action = words[0] ?? "info";
				if (action === "info" && words.length <= 1) {
					const title = session.sessionManager.getSessionName?.();
					await showProductData(ctx, "会话信息", {
						...session.getSessionStats(),
						title,
						cwd: state.cwd,
						mode: state.policy.mode,
						permissions: state.policy.approvalMode,
						storage: { changes: await state.journal.stats(), sources: await state.research.stats() },
					});
					break;
				}
				const agentDir = sessionAgentDirectory(state.home, state.preset?.id ?? "legacy");
				if (action === "rename") {
					const title = args
						.trim()
						.slice("rename".length)
						.trim();
					if (!title) throw new Error("用法：/session rename <标题>");
					ensureIdle();
					// The live writer path uses OMP's cross-process session claim,
					// exactly like the browser's rename of the active session.
					if (!(await session.setSessionName(title, "user"))) throw new Error("无法重命名当前会话");
					ctx.ui.notify(`当前会话已重命名：${title}`, "info");
					break;
				}
				if (action === "archive" || action === "pin") {
					const flag = words[1];
					const enabled = flag === undefined || flag === "on" ? true : flag === "off" ? false : undefined;
					if (enabled === undefined) throw new Error(`用法：/session ${action} [on|off]`);
					ensureIdle();
					if (action === "archive") await setSessionArchived(state.sessionId, enabled, agentDir);
					else await setSessionPinned(state.sessionId, enabled, agentDir);
					ctx.ui.notify(
						`当前会话${action === "archive" ? (enabled ? "已归档" : "已移出归档") : enabled ? "已置顶" : "已取消置顶"}；F2 /resume 按同一标记显示。`,
						"info",
					);
					break;
				}
				return usage();
			}
			case "effort": {
				const available = session.getAvailableEffortSelectors();
				let requested = args;
				if (!requested) {
					const current = session.configuredThinkingLevel();
					if (ctx.mode !== "tui" || !ctx.hasUI) {
						await showProductData(ctx, "思考强度", { current, available });
						break;
					}
					if (available.length === 0) {
						ctx.ui.notify("当前模型没有可选的思考强度。", "info");
						break;
					}
					ensureIdle();
					const currentIndex = available.findIndex(level => level === current);
					const picked = await ctx.ui.select(`选择思考强度 · 当前 ${current ?? "模型默认"}`, available, {
						signal: ctx.signal,
						initialIndex: Math.max(0, currentIndex),
					});
					if (picked === undefined) break;
					requested = picked;
				}
				const selected = session.getAvailableEffortSelectors().find(value => value === requested);
				if (!selected) {
					ctx.ui.notify(`用法：/effort [${available.join("|") || "当前模型没有可选强度"}]`, "info");
					break;
				}
				ensureIdle();
				session.setThinkingLevel(selected, false);
				ctx.ui.notify(`本会话思考强度：${session.configuredThinkingLevel()}`, "info");
				break;
			}
			case "redo":
			case "retry": {
				ensureIdle();
				const options = { skipCustomTypes: ["file-undo"] };
				if (command.name === "redo") {
					if (!session.retryPlan(options).retryable) {
						ctx.ui.notify(
							"/redo 不重做文件修改。当前没有可重试的失败或中断回答。用 /undo --history 查看文件恢复，或 /fork 从旧回复另开对话。",
							"info",
						);
						break;
					}
					if (!ctx.hasUI || ctx.mode !== "tui") {
						ctx.ui.notify("/redo 需要在终端确认。若要重新请求模型，请使用 /retry。", "info");
						break;
					}
					const id = state.sessionId;
					const leaf = session.sessionManager.getLeafId();
					const choice = await ctx.ui.select(
						"/redo 将重新请求模型，可能产生费用。\n继续上一轮回答，不重做文件修改。是否继续？",
						["取消", "确认重试"],
						{ signal: ctx.signal },
					);
					if (choice !== "确认重试") {
						ctx.ui.notify("已取消重试，未发送请求。", "info");
						break;
					}
					ensureIdle();
					if (state.sessionId !== id || session.sessionManager.getLeafId() !== leaf)
						throw new Error("会话已变化，未发送请求。请重新确认要重试的回答。");
				}
				if (!(await session.retry(options))) ctx.ui.notify("没有可重试的失败或中断回答。", "info");
				break;
			}
			case "fresh":
				ensureIdle();
				session.freshSession();
				ctx.ui.notify("模型连接状态已重建，本地聊天保留；不会自动发送请求。", "info");
				break;
			case "fork":
				await forkFromCommand(state, session, ctx, ensureIdle, turn =>
					restoreFromCommand(state, ctx, api, state.journal.turnChanges(turn), ensureIdle),
				);
				break;
			case "undo":
				if (args) return usage();
				await restoreFromCommand(state, ctx, api, latestFileTurn(state), ensureIdle);
				break;
			case "diff":
				ensureIdle();
				await showProductData(ctx, "项目差异", await collectProductDiff(state, args || undefined, ctx.signal));
				break;
			case "review": {
				ensureIdle();
				if (args === "--history") {
					await showReviewHistory(state, ctx);
					break;
				}
				const result = await reviewFromCommand(state, ctx, args || undefined);
				if (result)
					await showProductData(
						ctx,
						"代码审查结果",
						ctx.mode === "tui"
							? [
									result.cancelled ? "已取消" : result.partial ? "部分审查" : "审查完成",
									`${result.requests} 次请求 · ${result.tokens} tokens · 估算 $${result.cost.toFixed(4)} · /review --history 查看历史`,
									result.error,
									result.output,
								]
									.filter(Boolean)
									.join("\n")
							: result,
					);
				break;
			}
			case "tools":
				await toolsFromCommand(state, ctx, args, ensureIdle);
				break;
			case "skills":
				await skillsFromCommand(state, ctx, args, ensureIdle);
				break;
			case "jobs": {
				const parts = args.split(/\s+/);
				if (!args) await showProductData(ctx, "后台任务", state.jobs.list());
				else if (
					parts[0] === "output" &&
					parts[1] &&
					parts.length <= 3 &&
					(parts[2] === undefined || /^\d+$/.test(parts[2]))
				)
					await showProductData(ctx, "后台输出", state.jobs.output(parts[1], Number(parts[2] ?? 0)));
				else if (parts[0] === "stop" && parts[1] && parts.length === 2) {
					await state.jobs.stop(parts[1]);
					ctx.ui.notify("后台任务已停止。", "info");
				} else return usage();
				break;
			}
			case "todo": {
				const arg = args.trim().toLowerCase();
				if (arg && arg !== "all") return usage();
				if (!arg) {
					// Only the current-round steps; no project file or setting read.
					await showProjectData(ctx, "本轮步骤", formatWorkflowTodo(state.workflow.tasks));
					break;
				}
				// `/todo all` keeps the old merged view on explicit request. Disabled
				// integration and corrupt/missing files never block the workflow steps.
				const project: ProjectLoad = (await projectTasksEnabled(state))
					? await loadProject(state)
					: { file: "", exists: false, disabled: true };
				rememberActiveProjectTask(state, project);
				await showProjectData(ctx, "任务与项目进度", formatTodo({ workflow: state.workflow.tasks, project }));
				break;
			}
			case "project":
				await projectFromCommand(state, ctx, args, session, ensureIdle,getSession);
				break;
			case "mcp":
				if (args && args !== "temporary") return usage();
				if (args === "temporary") {
					if (!ctx.hasUI || !state.mcpAccess) throw new Error("MCP 临时授权管理需要人工交互终端。");
					await temporaryMcpMenu(state.mcpAccess, ctx.ui, ctx.signal, ensureIdle, {
						mode: ctx.mode,
						hasUI: ctx.hasUI,
						supportsEditor: ctx.ui.supportsEditor,
					});
				} else
					await mcpMenu(state, ctx.ui, ctx.signal, {
						mode: ctx.mode,
						hasUI: ctx.hasUI,
						supportsEditor: ctx.ui.supportsEditor,
					});
				break;
			case "permissions":
				await selectPermissions(state, ctx, args, ensureIdle);
				break;
			case "plan":
				if (args === "submit") {
					ensureIdle();
					const manager = session.sessionManager;
					submitPlan(manager, planReplyId(manager), state.policy.mode === "plan");
					ctx.ui.notify("已设为待审计划。用 /plan review 核对版本并确认执行。", "info");
					break;
				}
				if (args === "review") {
					ensureIdle();
					const manager = session.sessionManager;
					const sessionId = manager.getSessionId();
					const isCurrent = () =>
						getSession() === session &&
						session.sessionManager === manager &&
						manager.getSessionId() === sessionId;
					const versions = planDocuments(manager);
					if (!versions.length)
						throw new Error("暂无计划。用 /plan on 请模型提出方案，再用 /plan submit 提交最新回复。");
					const choices = versions.map(doc => "第 " + doc.version + " 版" + (doc.started ? " · 已发起" : ""));
					const choice =
						versions.length === 1 ? choices[0] : await ctx.ui.select("查看计划版本", [...choices].reverse());
					const version = choice && versions[choices.indexOf(choice)];
					if (!version) break;
					const { document } = readPlan(manager, version.id);
					await showProductData(ctx, "计划 · " + choice, document.text);
					if (
						version !== versions.at(-1) ||
						version.started ||
						state.policy.mode !== "plan" ||
						ctx.mode !== "tui" ||
						!ctx.hasUI
					)
						break;
					const run = "确认并执行" + choice;
					const decision = await ctx.ui.select("退出只读计划并向当前模型发送，仍按当前权限审批", [
						"返回，继续修改",
						run,
					]);
					if (decision !== run) break;
					ensureIdle();
					if (!isCurrent() || state.policy.mode !== "plan" || session.hasAdmittedSubmission)
						throw new Error("会话或计划模式已变化，请重新查看。");
					const text = executionPrompt(manager, version.id);
					toggleProductPlan(state, ctx, session);
					// Returning transformed input would mark the version before the session could reject it.
					const receipt = await new ProductActions(state, session).submit({ text, source: "user" });
					if (!receipt.admitted) {
						if (!isCurrent()) throw new Error("计划未发送，会话已切换。请回到原会话重新查看。");
						state.policy.mode = "plan";
						updateProductStatus(state, ctx);
						throw new Error("计划未发送，已恢复只读。请重新审阅后重试。" + (receipt.error ?? ""));
					}
					if (isCurrent()) markStarted(manager, version.id);
					break;
				}
				if (args && !["on", "off", "status"].includes(args)) return usage();
				if (args === "status")
					ctx.ui.notify(state.policy.mode === "plan" ? "当前模式为只读计划。" : "当前模式为执行。", "info");
				else if (args && (args === "on") === (state.policy.mode === "plan"))
					ctx.ui.notify(args === "on" ? "已在只读计划模式。" : "已在执行模式。", "info");
				else toggleProductPlan(state, ctx, session);
				break;
		}
	} catch (error) {
		ctx.ui.notify(replaceTabs(error instanceof Error ? error.message : String(error)), "error");
	}
	return { handled: true };
}
