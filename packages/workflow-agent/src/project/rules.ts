import * as fs from "node:fs/promises";
import * as path from "node:path";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ProjectRulesSnapshot, ProjectRuleSourceWire } from "@z9t/workflow-ui-protocol";
import { contained } from "../policy/paths";
import type { RunState } from "../runtime/state";
import projectRulesTemplate from "../prompts/project-rules.md" with { type: "text" };

const MAX_RULE_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export interface ProjectRulesInspection {
	path: string;
	loaded: boolean;
	content?: string;
	/** Why the file was skipped; retained so surfaces can explain the difference. */
	reason?: string;
}

/** Inspect only the root AGENTS.md in the selected, canonical workbench directory. */
export async function inspectProjectRules(workspace: string): Promise<ProjectRulesInspection> {
	const file = path.join(workspace, "AGENTS.md");
	try {
		const entry = await fs.lstat(file);
		if (!entry.isFile()) return { path: file, loaded: false, reason: "AGENTS.md 不是普通文件" };
		if (entry.nlink !== 1) return { path: file, loaded: false, reason: "AGENTS.md 是硬链接；为安全起见跳过" };
		if (entry.size > MAX_RULE_BYTES)
			return { path: file, loaded: false, reason: `AGENTS.md 超过 ${MAX_RULE_BYTES / 1024} KiB 上限` };
		const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
		await using handle = await fs.open(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.dev !== entry.dev ||
			stat.ino !== entry.ino ||
			stat.size > MAX_RULE_BYTES
		)
			return { path: file, loaded: false, reason: "AGENTS.md 在读取前发生变化；为安全起见跳过" };
		if (!contained(workspace, await fs.realpath(file)))
			return { path: file, loaded: false, reason: "AGENTS.md 指向工作目录外；为安全起见跳过" };

		// Bound bytes read even if the file grows between stat and read. A short
		// or oversized read falls back to the usual prompt without partial rules.
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
		if (bytesRead !== stat.size)
			return { path: file, loaded: false, reason: "AGENTS.md 在读取时发生变化；未使用部分内容" };
		const source = bytes.subarray(0, bytesRead);
		if (source.includes(0)) return { path: file, loaded: false, reason: "AGENTS.md 含二进制内容；跳过" };
		const content = utf8.decode(source).trim();
		if (!content) return { path: file, loaded: false, reason: "AGENTS.md 为空" };
		return { path: file, loaded: true, content: prompt.render(projectRulesTemplate, { content }) };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { path: file, loaded: false, reason: "当前目录没有 AGENTS.md" };
		return { path: file, loaded: false, reason: "AGENTS.md 无法安全读取；已跳过" };
	}
}

/** Load only the root instructions in the selected, canonical workbench directory. */
export async function loadProjectRules(workspace: string): Promise<string | undefined> {
	return (await inspectProjectRules(workspace)).content;
}

/**
 * Read-only view shared by the browser panel and the terminal document. The
 * host records whether it actually loaded AGENTS.md; selected instruction files
 * come from the same `Resources` object used to build the system prompt.
 */
export function projectRulesSnapshot(state: RunState): ProjectRulesSnapshot {
	const info = state.projectRulesInfo;
	const agents: ProjectRuleSourceWire = info
		? { kind: "agents", path: info.path, loaded: info.loaded, ...(info.reason ? { reason: info.reason } : {}) }
		: {
				kind: "agents",
				path: path.join(state.cwd, "AGENTS.md"),
				loaded: false,
				reason: state.light ? "轻量/纯聊天模式不加载项目规则" : "此入口不自动加载 AGENTS.md",
			};
	const instructions: ProjectRuleSourceWire[] = (state.resources?.entries ?? [])
		.filter(entry => entry.kind === "instruction")
		.map(entry => ({
			kind: "instruction" as const,
			path: entry.path,
			loaded: !state.light && entry.selected && entry.loaded,
			...(state.light
				? { reason: "轻量/纯聊天模式不加载指令文件" }
				: !entry.selected
					? { reason: "已在资源选择中关闭" }
					: !entry.loaded
						? { reason: "启动时未加载" }
						: {}),
		}));
	// Light mode never creates instruction entries; still list configured files so
	// the skip reason is visible instead of pretending there are no rules.
	for (const input of state.config?.resources.instructions ?? []) {
		const file = path.resolve(state.cwd, input);
		if (instructions.some(source => source.path === file)) continue;
		instructions.push({
			kind: "instruction",
			path: file,
			loaded: false,
			reason: state.light ? "轻量/纯聊天模式不加载指令文件" : "启动时未加载",
		});
	}
	const sources = [agents, ...instructions];
	const skipped =
		agents.loaded && instructions.every(source => source.loaded)
			? undefined
			: !agents.loaded
				? agents.reason
				: instructions.find(source => !source.loaded)?.reason;
	return {
		cwd: state.cwd,
		surface: state.ui ? "workbench" : "terminal",
		mode: state.light ? "light" : "agent",
		...(state.preset ? { preset: state.preset.id } : {}),
		loaded: sources.some(source => source.loaded),
		sources,
		...(skipped ? { skipped } : {}),
	};
}
