import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionSelectorComponent } from "@oh-my-pi/pi-tui/overlays/session-selector";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { SessionSearch } from "../gui/search";
import { workspaceSessionRoot } from "../gui/history";
import type { RunState } from "../runtime/state";
import { updateProductStatus } from "./permissions";
import { listPresets } from "../presets/store";
import { presetHistory, type PresetSessionInfo } from "../presets/history";
import { sessionDisplayTitle } from "../runtime/session-organization";
import { requestPresetTransition } from "./preset-transition";
import { authorizationSnapshot, authorizationTransition } from "../runtime/authorization";

/** Only a target owned by another preset needs a process handoff. Comparing
 *  against "legacy" first wrongly restarted every named-preset resume. */
export function resumeNeedsPresetTransition(
	target: { preset: string } | undefined,
	handoff: unknown,
	currentPreset: string | undefined,
): boolean {
	return !!target && !!handoff && target.preset !== (currentPreset ?? "legacy");
}

async function pickByContent(
	state: RunState,
	ctx: ExtensionContext,
	sessions: PresetSessionInfo[],
	query: string,
): Promise<string | undefined> {
	if (!ctx.hasUI) throw new Error("请在交互终端搜索会话正文。");
	if (!query) throw new Error("用法 /resume --text 关键词");
	const active = state.preset?.id ?? "legacy";
	const roots = [...new Set(sessions.map(item => item.preset))].map(presetId => ({
		root: workspaceSessionRoot(
			state.home,
			state.cwd,
			presetId,
			presetId === active ? state.sessionDirectory : undefined,
		),
		presetId,
	}));
	const byId = new Map(sessions.map(item => [JSON.stringify([item.preset, item.id]), item]));
	const search = new SessionSearch();
	const pages: (string | undefined)[] = [undefined];
	while (!ctx.signal?.aborted) {
		const page = await search.search(roots, query, pages.at(-1), undefined, key =>
			byId.has(JSON.stringify([key.presetId, key.sessionId])),
		);
		if (page.unreadable) ctx.ui.notify("部分会话无法读取，结果可能不完整。", "warning");
		if (!page.hits.length) {
			ctx.ui.notify("没有找到含这个关键词的旧会话正文。可加 --archived 查归档会话。", "info");
			return;
		}
		const results = page.hits.map((hit, index) => {
			const info = byId.get(JSON.stringify([hit.session.presetId, hit.session.sessionId]))!;
			const source = sanitizeText(info.title ?? hit.title).replace(/\s+/g, " ");
			const excerpt = sanitizeText(hit.snippet).replace(/\s+/g, " ");
			const date = info.modified.toLocaleString("zh-CN");
			return { info, label: [index + 1, excerpt, source, date].join(" · "), source, excerpt, date };
		});
		const choices = results.map(item => item.label);
		if (page.cursor) choices.push("下一页");
		if (pages.length > 1) choices.push("上一页");
		const picked = await ctx.ui.select("旧会话正文 · 选择片段预览", choices);
		if (!picked) return;
		if (picked === "下一页" && page.cursor) pages.push(page.cursor);
		else if (picked === "上一页") pages.pop();
		else {
			const target = results.find(item => item.label === picked);
			if (!target) return;
			const open = await ctx.ui.select([target.source, target.date, target.excerpt].join("\n"), [
				"恢复此会话",
				"返回结果",
			]);
			if (open === "恢复此会话") return target.info.path;
			if (!open) return;
		}
	}
}

export async function resumeFromCommand(
	state: RunState,
	ctx: ExtensionContext,
	args: string,
	ensureIdle: () => void,
): Promise<void> {
	ensureIdle();
	if (state.jobs.hasActiveJobs) throw new Error("后台任务仍在运行或等待批准；先停止任务再恢复旧会话。");
	const controller = state.sessions;
	if (!controller) throw new Error("会话恢复尚未初始化。");
	const words = args.trim().split(/\s+/).filter(Boolean);
	const includeArchived = words.includes("--archived");
	const query = words.filter(word => word !== "--archived").join(" ");
	// Keep the flag consistent with F2: --archived shows the archived view only.
	const mode = includeArchived ? "only" : "hide";
	const hasDraft = (sessionId: string): boolean => state.sessionDrafts?.hasDraft(sessionId) === true;
	const decorate = (info: PresetSessionInfo): PresetSessionInfo => ({
		...info,
		title: `${info.pinned ? "置顶 · " : ""}${info.archived ? "已归档 · " : ""}${sessionDisplayTitle(info)}`,
	});
	const collect = async (archived: "hide" | "show" | "only", includeAll: boolean): Promise<PresetSessionInfo[]> => {
		const result = (await controller.list({ archived })).map(info =>
			decorate({ ...info, preset: state.preset?.id ?? "legacy" }),
		);
		if (!state.handoff) return result;
		for (const item of await listPresets(state.home)) {
			if (item.id === (state.preset?.id ?? "legacy") || item.status === "invalid") continue;
			result.push(
				...(await presetHistory(state.home, state.cwd, item.id, state.sessionId, {
					includeArchived: includeAll,
					hasDraft,
				}))
					.filter(info => archived !== "only" || info.archived)
					.map(info =>
						decorate({
							...info,
							title: `[${item.id}] ${sessionDisplayTitle(info)}`,
						}),
					),
			);
		}
		return result;
	};
	let sessions = await collect(mode, includeArchived);
	// An explicit ID is a deliberate lookup: it may name a session that the
	// default picker hides (archived, unused, or outside the current filters).
	const lookupSessions = await collect("show", true);
	// Archived sessions stay out of the default list; name the explicit path
	// instead of silently hiding organized work.
	if (!includeArchived && !query) {
		const archived = lookupSessions.filter(session => session.archived);
		if (archived.length) ctx.ui.notify(`另有 ${archived.length} 个已归档会话；用 /resume --archived 查看。`, "info");
	}
	let selected: string | undefined;
	if (query === "--text" || query.startsWith("--text ")) {
		selected = await pickByContent(state, ctx, sessions, query.slice(6).trim());
		if (!selected) return;
	} else if (query) {
		const exact = lookupSessions.filter(session => session.id === query);
		const matches = exact.length
			? exact
			: lookupSessions.filter(session =>
					query.startsWith("#")
						? query.length >= 9 && session.id.toLowerCase().endsWith(query.slice(1).toLowerCase())
						: session.id.toLowerCase().startsWith(query.toLowerCase()),
				);
		if (matches.length > 1) throw new Error("会话编号对应多个会话，请输入更完整的 ID。");
		selected = matches[0]?.path;
		if (!selected) {
			// A title search must not silently switch even when it has only one hit.
			sessions = sessions.filter(session =>
				sessionDisplayTitle(session).toLowerCase().includes(query.toLowerCase()),
			);
			if (!sessions.length) throw new Error("当前工作区没有找到这个旧会话，使用 /resume 查看列表。");
		}
	}
	if (!selected) {
		if (!sessions.length) {
			ctx.ui.notify("当前工作区没有可恢复的旧会话。", "info");
			return;
		}
		if (!ctx.hasUI) throw new Error("请在交互终端使用 /resume，或明确输入 /resume 会话ID。");
		selected = await ctx.ui.custom<string | undefined>(
			(tui, _theme, _keys, done) => {
				const picker = new SessionSelectorComponent<SessionInfo>(
					sessions,
					session => done(session.path),
					() => done(undefined),
					() => done(undefined),
					{
						title: "恢复当前工作区的旧会话",
						scopeLabel: false,
						getTerminalRows: () => tui.terminal.rows,
					},
				);
				picker.setOnRequestRender(() => tui.requestRender());
				return picker;
			},
			{ overlay: true, overlayOptions: { width: "90%", maxHeight: "90%" }, signal: ctx.signal },
		);
	}
	if (!selected) return;
	ensureIdle();
	const target = lookupSessions.find(info => info.path === selected);
	// Only a different preset needs a new process. Re-opening a session in the
	// current preset must stay in-process so SessionDrafts (text, images, links)
	// survives an F2 A→B→A round trip; a handoff would drop it with the old process.
	if (target && resumeNeedsPresetTransition(target, state.handoff, state.preset?.id)) {
		requestPresetTransition(state, ctx, { preset: target.preset, resume: target.path });
		return;
	}
	const before = authorizationSnapshot(state);
	const result = await controller.resume(selected, ctx.signal);
	updateProductStatus(state, ctx);
	ctx.ui.notify(
		authorizationTransition(
			"resume",
			before,
			authorizationSnapshot(state),
			result.refreshFailed
				? "聊天、任务、来源和文件修改记录已切换，但界面刷新失败；如显示异常，请退出后使用 --resume 重新打开该会话。"
				: "聊天、任务、来源和文件修改记录已切换。",
		),
		result.refreshFailed ? "warning" : "info",
	);
}
