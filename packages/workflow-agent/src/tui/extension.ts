import * as path from "node:path";
import type { ExtensionFactory, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { replaceTabs, Text } from "@oh-my-pi/pi-tui";
import type { RunState } from "../runtime/state";
import type { Approver } from "../policy/policy";
import { resourcesFromCommand } from "./resources";
import { traceFromCommand } from "./trace";
import { mcpMenu } from "./mcp-menu";
import { handleProductCommand, restoreFromCommand, showProductData, toggleProductPlan } from "./commands";
import {
	filterRestoreMenuChoices,
	paginateRestoreMenuChoices,
	resolveRestoreMenuChoice,
	RESTORE_MENU_PAGE_SIZE,
	restoreMenuChoices,
	type RestoreMenuChoice,
	terminalSafe,
} from "../changes/undo";
import { authorizationStatusText, selectPermissions, updateProductStatus } from "./permissions";
import { registerProductGuards } from "../control/extension";
import { dispatchPreparedTask } from "./task-input";
import { assertSurfaceAccepting, classifyProductInput } from "../control/input";
import type { ProductNotice } from "../control/interactions";
import { parseSkillInvocation } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { chooseApproval, type ApprovalChoice } from "./operation-preview";
import { InkApproval, type ApprovalPhase } from "./ink-approval";
import { InkDocument } from "./ink-document";
import { browseResearchSources } from "./research-source";
import { redact } from "../storage";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ToolAccessApprover } from "../runtime/temporary-tools";
import { chooseToolAccess } from "./tool-access";
import type { AccessApprover } from "../runtime/temporary-access";
import { chooseResourceAccess, showResourceDocument } from "./resource-access";
import { formatProjectRules, steeringAuthorizationNotice } from "@z9t/workflow-ui-protocol";
import { authorizationSnapshot } from "../runtime/authorization";
import { projectRulesSnapshot } from "../project/rules";

/** Route a control-layer notice to the active surface without changing terminal output. */
function notifySurface(state: RunState, ctx: ExtensionContext, notice: ProductNotice): void {
	if (state.ui) state.ui.notify(notice);
	else ctx.ui.notify(notice.message, notice.level);
}

export function productExtension(
	state: RunState,
	approve: Approver | undefined,
	onShutdown: () => Promise<void>,
	getSession: () => AgentSession | undefined,
	isSessionSwitchAllowed: (target: string | undefined) => boolean = () => false,
	approveTool?: ToolAccessApprover,
	approveResource?: AccessApprover,
): ExtensionFactory {
	return api => {
		registerProductGuards(api, state, {
			notify: (notice, ctx) => {
				if (state.ui) state.ui.notify(notice);
				else ctx.ui.notify(notice.message, notice.level);
			},
			getSession,
			isSessionSwitchAllowed,
			onShutdown,
		});
		const show = showProductData;
		let approvalContext: ExtensionContext;
		/**
		 * A skill's review task moves only after the native dispatcher admits
		 * the skill message. The input handler returns `/skill:` text before that
		 * dispatch runs, so keep the prepared task pending until the matching
		 * custom message actually starts; a failed dispatch never reaches it.
		 */
		const pendingSkillTasks: {
			name: string;
			args: string;
			userTask?: string;
			releaseOnce?: () => void;
		}[] = [];
		const releasePendingSkillTasks = () => {
			for (const pending of pendingSkillTasks.splice(0)) pending.releaseOnce?.();
		};
		const queuePendingSkillTask = (task: (typeof pendingSkillTasks)[number]) => {
			// The input handler returns before the native dispatch admits a skill.
			// A repeated identical invocation supersedes the earlier pending entry:
			// the earlier dispatch either never started or will be matched by the
			// newer row, so release its one-shot grant instead of matching FIFO.
			const duplicate = pendingSkillTasks.findIndex(
				pending => pending.name === task.name && pending.args === task.args,
			);
			if (duplicate >= 0) {
				const [old] = pendingSkillTasks.splice(duplicate, 1);
				old?.releaseOnce?.();
			}
			pendingSkillTasks.push(task);
			return () => {
				// A late rejection must never revoke a newer, identical invocation.
				const index = pendingSkillTasks.indexOf(task);
				if (index < 0) return false;
				pendingSkillTasks.splice(index, 1);
				task.releaseOnce?.();
				return true;
			};
		};
		const acceptPendingSkillTask = (name: string, args: string) => {
			const index = pendingSkillTasks.findIndex(pending => pending.name === name && pending.args === args);
			if (index < 0) return;
			const [pending] = pendingSkillTasks.splice(index, 1);
			if (pending?.userTask) state.policy.setUserTask(pending.userTask);
		};
		api.on("message_start", event => {
			if (!pendingSkillTasks.length) return;
			const message = event.message as {
				role?: unknown;
				synthetic?: unknown;
				customType?: unknown;
				attribution?: unknown;
				details?: unknown;
			};
			if (message.role === "user" && message.synthetic !== true) {
				// A different prompt won; the pending skill dispatch was not
				// admitted, so drop its single-use grant and keep the old task.
				releasePendingSkillTasks();
				return;
			}
			if (
				message.role !== "custom" ||
				message.customType !== SKILL_PROMPT_MESSAGE_TYPE ||
				message.attribution !== "user"
			)
				return;
			const details = message.details as { name?: unknown; args?: unknown } | undefined;
			if (typeof details?.name !== "string") return;
			acceptPendingSkillTask(details.name, typeof details.args === "string" ? details.args : "");
		});
		// Pending tasks belong to the session that queued them; a switch, reset or
		// shutdown can no longer deliver their dispatch.
		api.on("session_switch", () => releasePendingSkillTasks());
		api.on("session_shutdown", () => releasePendingSkillTasks());
		api.on("session_start", (_event, ctx) => {
			approvalContext = ctx;
			releasePendingSkillTasks();
			state.access?.setApprover(
				approveResource ??
					(async request => {
						const current = approvalContext;
						if (!current.hasUI) return "deny";
						return chooseResourceAccess(
							request,
							(title, choices) =>
								current.ui.select(replaceTabs(sanitizeText(title)), choices, { signal: current.signal }),
							body =>
								showResourceDocument(
									current,
									request.kind === "tool"
										? "临时工具申请详情 · 返回后仍需批准"
										: "资源申请详情 · 返回后仍需批准",
									body,
								),
						);
					}),
			);
			if (approveTool || !state.access)
				state.toolAccess?.setApprover(
					approveTool ??
						(async request => {
							const current = approvalContext;
							if (!current.hasUI) return "deny";
							return chooseToolAccess(
								request,
								(title, choices) =>
									current.ui.select(replaceTabs(sanitizeText(title)), choices, { signal: current.signal }),
								async body => {
									await current.ui.custom<void>(
										(tui, _theme, _keys, done) =>
											new InkDocument(
												"临时工具申请详情 · 返回后仍需批准",
												body,
												() => Math.max(5, tui.terminal.rows - 2),
												() => done(),
											),
										{
											overlay: true,
											overlayOptions: {
												fullscreen: true,
												width: "100%",
												maxHeight: "100%",
												margin: 1,
												mouseTracking: false,
											},
											signal: current.signal,
										},
									);
								},
							);
						}),
				);
			state.policy.setApprover(
				approve ??
					(async request => {
						const ctx = approvalContext;
						if (!ctx.hasUI) return "deny";
						const approvalUi = (state.approvalUi ??= { pending: 0, detail: 0 });
						return chooseApproval(request, async (current, body, onPhase) => {
							const phase = (next: ApprovalPhase) => {
								approvalUi.detail = next === "detail" ? 1 : 0;
								onPhase(next);
							};
							approvalUi.pending++;
							approvalUi.detail = 0;
							try {
								return await ctx.ui.custom<ApprovalChoice | undefined>(
									(tui, _theme, _keys, done) =>
										new InkApproval(
											current,
											body,
											done,
											() => Math.max(5, tui.terminal.rows - 2),
											phase,
										),
									{
										overlay: true,
										overlayOptions: {
											fullscreen: true,
											width: "100%",
											maxHeight: "100%",
											margin: 1,
											mouseTracking: false,
										},
										signal: ctx.signal,
									},
								);
							} catch (error) {
								// An aborted surface or a failed dialog is a denial, never a grant.
								if (ctx.signal?.aborted) return undefined;
								throw error;
							} finally {
								approvalUi.pending = Math.max(0, approvalUi.pending - 1);
								if (approvalUi.pending === 0) approvalUi.detail = 0;
							}
						});
					}),
			);
			updateProductStatus(state, ctx);
			if (ctx.hasUI) {
				ctx.ui.setTitle("z9t · OMP");
				ctx.ui.setHeader(
					() =>
						new Text(
							"z9t 0.2.0 · OMP\n编程与资料研究 · /help 命令 · $ 技能 · /agent 主菜单 · /plan 计划模式",
							1,
							1,
						),
				);
			}
		});
		api.on("input", async (event, ctx) => {
			approvalContext = ctx;
			try {
				assertSurfaceAccepting(state);
			} catch (error) {
				notifySurface(state, ctx, {
					message: error instanceof Error ? error.message : "模型连接不可用",
					level: "error",
				});
				return { handled: true };
			}
			if (state.handoff?.busy || state.sessions?.busy || state.sessions?.closed) {
				notifySurface(state, ctx, {
					message: state.sessions?.closed ? "会话正在关闭，无法接收新输入。" : "正在切换会话，请稍后再输入。",
					level: "info",
				});
				return { handled: true };
			}
			// Legacy `/skill:` text may appear anywhere in a prompt; the terminal keeps
			// answering it with the migration notice instead of sending it to the model.
			const legacySkill = parseSkillInvocation(event.text);
			if (legacySkill) {
				notifySurface(state, ctx, {
					message: `技能已改用 $ 调用；请输入 $${legacySkill.name}${legacySkill.args ? ` ${legacySkill.args}` : ""}。`,
					level: "info",
				});
				return { handled: true, restoreText: event.text };
			}
			const decision = classifyProductInput(
				{ text: event.text, source: event.source },
				{
					agentMenu: true,
					selectedSkills: state.resources ? state.resources.skills.map(item => item.name) : [],
					availableSkills: (state.skillAccess?.list() ?? []).filter(item => !item.error).map(item => item.name),
				},
			);
			switch (decision.kind) {
				case "handled":
					if (decision.notice) notifySurface(state, ctx, decision.notice);
					return decision.restoreDraft
						? { handled: true, restoreText: event.text }
						: { handled: true };
				case "menu":
					await openAgentMenu(ctx);
					return { handled: true };
				case "prompt": {
					const session=getSession();
					if (session && event.source === "interactive" && !event.continueAction) {
						try {
							const receipt=await dispatchPreparedTask(state,event.text,session);
							if(receipt) {
								if(receipt.error)ctx.ui.notify(terminalSafe(receipt.error,360),receipt.needsVerification?"warning":"error");
								return receipt.admitted?{handled:true}:{handled:true,restoreText:event.text};
							}
						} catch(error) {
							ctx.ui.notify(terminalSafe(error instanceof Error?error.message:String(error),360),"error");
							return {handled:true,restoreText:event.text};
						}
					}
					// A visible continue turn is not a new task: automatic review must
					// keep seeing the interrupted request, not the continuation text.
					if (event.continueAction) state.preserveUserTaskForNextMessage = true;
					if (!ctx.isIdle() || getSession()?.isStreaming)
						notifySurface(state, ctx, {
							message: steeringAuthorizationNotice(authorizationSnapshot(state, getSession())),
							level: "info",
						});
					return;
				}
				case "command":
					if (
						decision.command.name === "undo" &&
						decision.command.args === "--history" &&
						event.source === "interactive" &&
						ctx.mode === "tui" &&
						ctx.hasUI
					) {
						await restoreMenuFromCommand(ctx);
						return { handled: true };
					}
					return handleProductCommand(decision.text, state, ctx, api, getSession);
				case "skill": {
					let releaseOnce: (() => void) | undefined;
					if (decision.mode === "temporary") {
						const access = state.skillAccess;
						if (!access) {
							notifySurface(state, ctx, { message: "当前没有可用的技能授权入口。", level: "error" });
							return { handled: true, restoreText: event.text };
						}
						try {
							const prepared = await access.prepareInvocation(
								decision.skill.name,
								decision.skill.args,
								"用户手动调用已登记技能",
								ctx.signal,
							);
							releaseOnce = prepared.releaseOnce;
							await getSession()?.setSkills(access.effectiveSkills());
						} catch (error) {
							releaseOnce?.();
							notifySurface(state, ctx, {
								message: replaceTabs(sanitizeText(error instanceof Error ? error.message : String(error))),
								level: "error",
							});
							// The skill was not accepted: keep the original invocation so the
							// user can fix the name or permission and resend. The review basis
							// (policy.userTask) and existing grants stay untouched.
							return { handled: true, restoreText: event.text };
						}
					}
					// The input handler only returns `/skill:` text; the native dispatcher
					// admits it afterwards. Apply the task on the matching skill
					// message_start, and release a one-shot grant if it never arrives.
					const onSkillDispatchFailure = queuePendingSkillTask({
						name: decision.skill.name,
						args: decision.skill.args,
						...(decision.userTask ? { userTask: decision.userTask } : {}),
						...(releaseOnce ? { releaseOnce } : {}),
					});
					// Let the native skill dispatcher retain file loading, images and queued delivery.
					return {
						text: `/skill:${decision.skill.name}${decision.skill.args ? ` ${decision.skill.args}` : ""}`,
						...(event.source === "interactive" ? { onSkillDispatchFailure } : {}),
					};
				}
			}
		});
		api.registerCommand("agent-plan", {
			description: "切换产品只读计划与执行模式",
			handler: async (_args, ctx) => {
				toggleProductPlan(state, ctx, getSession());
			},
		});
		// Remember the last restore-menu page and search across cancellations and
		// reopenings, so returning to the menu lands near the same target.
		const restoreMenuView = { page: 0, query: "" };
		let lastRestoreTarget: Pick<RestoreMenuChoice, "turn" | "path"> | undefined;
		async function restoreMenuFromCommand(ctx: ExtensionContext): Promise<void> {
			const turns = state.journal.pendingTurns();
			if (!turns.length) {
				ctx.ui.notify("没有尚未恢复的文件工具修改。", "info");
				return;
			}
			// Never hand the selector the bounded preview list: paging and search
			// below traverse every turn and file, including entries past 60.
			const allChoices = restoreMenuChoices(turns, state.cwd, Number.MAX_SAFE_INTEGER);
			let target: RestoreMenuChoice | undefined;
			while (!target) {
				const matching = filterRestoreMenuChoices(allChoices, restoreMenuView.query);
				// Turn numbers, labels and page offsets can all change between visits.
				const previous = lastRestoreTarget;
				const index = previous
					? matching.findIndex(choice => choice.turn === previous.turn && choice.path === previous.path)
					: -1;
				const page = paginateRestoreMenuChoices(
					matching,
					index < 0 ? restoreMenuView.page : Math.floor(index / RESTORE_MENU_PAGE_SIZE),
				);
				restoreMenuView.page = page.page;
				const navigation: string[] = [];
				if (page.page > 0) navigation.push("上一页");
				if (page.page < page.pageCount - 1) navigation.push("下一页");
				navigation.push("搜索文件或路径…", "返回");
				const queryLabel = restoreMenuView.query
					? ` · 搜索“${terminalSafe(restoreMenuView.query, 40)}”`
					: "";
				const range =
					page.start < page.end
						? `第 ${page.start + 1}-${page.end} 项 / 共 ${matching.length} 项`
						: `共 ${matching.length} 项`;
				const selected = await ctx.ui.select(
					`文件修改与恢复（先选文件或整轮，下一步预览并确认）${queryLabel} · ${range} · 第 ${page.page + 1}/${page.pageCount} 页`,
					[...page.choices.map(choice => choice.label), ...navigation],
					{ signal: ctx.signal, initialIndex: Math.max(0, index - page.start) },
				);
				if (!selected || selected === "返回") return;
				if (selected === "上一页") {
					lastRestoreTarget = undefined;
					restoreMenuView.page = Math.max(0, page.page - 1);
					continue;
				}
				if (selected === "下一页") {
					lastRestoreTarget = undefined;
					restoreMenuView.page = page.page + 1;
					continue;
				}
				if (selected === "搜索文件或路径…") {
					const input = await ctx.ui.input(
						"搜索文件名或路径片段（留空显示全部；Esc 保持当前列表）",
						restoreMenuView.query || "例如：report.md 或 src/",
						{ signal: ctx.signal },
					);
					if (input === undefined) continue;
					lastRestoreTarget = undefined;
					restoreMenuView.query = input.trim();
					restoreMenuView.page = 0;
					continue;
				}
				const resolved = resolveRestoreMenuChoice(allChoices, selected);
				if (!resolved) {
					ctx.ui.notify("这个选项已失效或对应多个文件，未修改任何文件；请重新打开菜单。", "error");
					return;
				}
				if (resolved.conflict) {
					ctx.ui.notify(
						"显示名冲突，无法确定要恢复哪个文件；未修改任何文件。请先恢复整轮记录，或缩短文件名后重试。",
						"error",
					);
					return;
				}
				lastRestoreTarget = { turn: resolved.turn, path: resolved.path };
				target = resolved;
			}
			const changes = state.journal
				.turnChanges(target.turn)
				.filter(change => target?.path === undefined || change.path === target.path);
			const pendingIds = new Set(
				changes
					.filter(change => state.journal.get(change.id)?.restored === false)
					.map(change => change.id),
			);
			await restoreFromCommand(
				state,
				ctx,
				api,
				changes,
				() => {
					if (
						!ctx.isIdle() ||
						ctx.hasPendingMessages() ||
						getSession()?.hasPostPromptWork ||
						getSession()?.isCompacting
					)
						throw new Error("会话仍在运行；先按 Esc 停止并等待完成。");
				},
			);
			// A completed restore may remove the only match for the saved search.
			// Reset the remembered view after an actual restore; a cancel or an
			// error leaves it intact so reopening resumes at the same spot.
			if ([...pendingIds].some(id => state.journal.get(id)?.restored === true)) {
				restoreMenuView.page = 0;
				lastRestoreTarget = undefined;
				restoreMenuView.query = "";
			}
		}
		async function openAgentMenu(ctx: ExtensionContext): Promise<void> {
			approvalContext = ctx;
			const choice = await ctx.ui.select("z9t", [
				"实际资源与工具",
				"预设管理",
				"修改资源选择",
				"模型请求轨迹",
				"权限状态",
				"项目规则来源",
				"切换授权方式",
				"MCP 外部工具",
				"研究来源",
				"后台任务",
				"文件修改与恢复",
				"本轮步骤与项目任务",
				"配置位置与迁移范围",
				"临时工具授权",
				"临时技能授权",
			]);
			if (choice === "临时技能授权") await handleProductCommand("/skills", state, ctx, api, getSession);
			else if (choice === "临时工具授权") await handleProductCommand("/tools", state, ctx, api, getSession);
			else if (choice === "实际资源与工具")
				await show(ctx, "当前生效内容", {
					light: state.light,
					resources: state.resources.entries,
					tools: api.getActiveTools(),
				});
			else if (choice === "预设管理") {
				await handleProductCommand("/preset", state, ctx, api, getSession);
			} else if (choice === "修改资源选择") {
				try {
					await resourcesFromCommand(state, ctx);
				} catch (error) {
					ctx.ui.notify(replaceTabs(String(error)), "error");
				}
			} else if (choice === "模型请求轨迹") {
				try {
					await traceFromCommand(state, ctx);
				} catch (error) {
					ctx.ui.notify(replaceTabs(String(error)), "error");
				}
			} else if (choice === "切换授权方式") {
				await selectPermissions(state, ctx, "", () => {
					ctx.signal?.throwIfAborted();
					if (
						!ctx.isIdle() ||
						ctx.hasPendingMessages() ||
						getSession()?.hasPostPromptWork ||
						getSession()?.isCompacting
					)
						throw new Error("会话仍在运行；先停止后再切换授权方式。");
				});
			} else if (choice === "MCP 外部工具")
				await mcpMenu(state, ctx.ui, ctx.signal, {
					mode: ctx.mode,
					hasUI: ctx.hasUI,
					supportsEditor: ctx.ui.supportsEditor,
				});
			else if (choice === "权限状态") {
				await showResourceDocument(ctx, "授权分层 · 只读", authorizationStatusText(state, getSession()));
			} else if (choice === "项目规则来源") {
				await showResourceDocument(ctx, "项目规则来源 · 只读", formatProjectRules(projectRulesSnapshot(state)));
			} else if (choice === "研究来源") {
				await browseResearchSources(
					state.research,
					async (title, choices, initialValue) => {
						const items = choices.map(({ label, description }) => ({
							label: sanitizeText(String(redact(label))).replace(/\s+/g, " "),
							description,
						}));
						const selected = await ctx.ui.select(title, items, {
							signal: ctx.signal,
							initialIndex: Math.max(
								0,
								choices.findIndex(item => item.value === initialValue),
							),
						});
						return choices[items.findIndex(item => item.label === selected)]?.value;
					},
					(title, body) => show(ctx, String(redact(title)), String(redact(body))),
				);
			} else if (choice === "后台任务") {
				await show(ctx, "后台任务", state.jobs.list());
				const id = await ctx.ui.select("停止任务", [
					...state.jobs
						.list()
						.filter(job => job.status === "running")
						.map(job => job.id),
					"返回",
				]);
				if (id && id !== "返回") await state.jobs.stop(id);
			} else if (choice === "文件修改与恢复") {
				await restoreMenuFromCommand(ctx);
			} else if (choice === "本轮步骤与项目任务")
				await handleProductCommand("/todo all", state, ctx, api, getSession);
			else if (choice === "配置位置与迁移范围")
				await show(ctx, "产品配置", {
					config: path.join(state.home, "config.json"),
					model: state.config.model,
					search: state.config.search,
					note: "模型、域名和读取范围可编辑此文件，重启生效。MCP 使用主菜单管理；第三方代码扩展未接入。旧 Pi 会话不直接导入。",
				});
		}
		api.registerCommand("agent", {
			description: "z9t 资源、权限、来源、后台与恢复",
			handler: async (_args, ctx) => openAgentMenu(ctx),
		});
	};
}
