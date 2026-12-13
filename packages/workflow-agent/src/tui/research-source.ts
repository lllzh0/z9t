import { openPath } from "@oh-my-pi/pi-coding-agent/utils/open";
import type { Research } from "../research/research";
import {
	SOURCE_RECENT_LIMIT,
	type Source,
	type SourcePage,
	type SourceReadResult,
	type SourceReportReference,
} from "../research/types";

type InspectableSource = Source | SourceReadResult;

/** Human label for how the evidence arrived; `read` is shown separately. */
export function sourceAcquisitionLabel(source: Pick<Source, "coverage" | "read">): string {
	switch (source.coverage.acquisition) {
		case "search":
			return source.read ? "搜索结果（已另读正文）" : "搜索摘要（未取得正文）";
		case "fetched":
			return "已抓取网页正文";
		case "local":
			return "本地资料正文";
		case "mcp":
			return "MCP 外部结果（真实性未独立验证）";
		default:
			return "旧来源记录（覆盖范围未知）";
	}
}

/** Browser/editor target for the acquired evidence, if the source has one. */
export function sourceLocation(source: Pick<Source, "url" | "finalUrl" | "path">): string | undefined {
	return source.finalUrl ?? source.url ?? source.path;
}

/** Only web URLs, local paths and Windows drive paths may be handed to the OS opener. */
export function sourceOpenTarget(source: Pick<Source, "url" | "finalUrl" | "path">): string | undefined {
	const location = sourceLocation(source);
	if (!location) return;
	if (/^https?:\/\//i.test(location) || /^[a-z]:[\\/]/i.test(location) || !/^[a-z][a-z0-9+.-]*:/i.test(location))
		return location;
}

function count(value: number | null | undefined): string {
	return value === null || value === undefined ? "未知" : `${value} 字符`;
}

export function sourceCoverageLines(source: InspectableSource): string[] {
	const coverage = source.coverage;
	const lines = [
		`已提取 ${coverage.extractedChars} 字符；实际总量 ${count(coverage.totalChars)}（${
			coverage.extractionTruncated === null
				? "是否截断未知"
				: coverage.extractionTruncated
					? "提取已截断"
					: "提取完整"
		}）`,
	];
	if (coverage.fetchTruncated) lines.push("抓取阶段已截断原始资料。");
	if (coverage.totalPages !== undefined)
		lines.push(
			`PDF 页：已提取 ${coverage.extractedPages ?? "未知"} / 共 ${coverage.totalPages}${coverage.truncatedPages?.length ? `；截断页 ${coverage.truncatedPages.join("、")}` : ""}`,
		);
	return lines;
}

export function sourceRangeLabel(range: InspectableSource["range"]): string {
	const where = range.page === undefined ? "" : ` · 第 ${range.page} 页`;
	return `当前显示第 ${range.offset}–${range.end} 字符 / 共 ${range.totalChars} 字符${where}`;
}

export function sourceRangeLines(range: InspectableSource["range"]): string[] {
	const lines = [sourceRangeLabel(range)];
	const hasAfter = range.end < range.totalChars || range.nextPage !== undefined;
	if (!hasAfter) {
		lines.push(range.offset > 1 ? "这是续读范围；之前的字符未显示在这里。" : "当前范围完整。");
	} else {
		const next =
			range.nextOffset !== undefined
				? `继续读从第 ${range.nextOffset} 字符开始`
				: range.nextPage !== undefined
					? `下一页为第 ${range.nextPage} 页`
					: "没有可继续读取的范围";
		lines.push(`当前范围之后仍有内容未显示；${next}。`);
	}
	return lines;
}

function reportLines(references: readonly SourceReportReference[]): string[] {
	if (!references.length) return ["报告引用：当前会话保留的近期报告中未找到引用"];
	return [
		`报告引用：${references.reduce((sum, report) => sum + report.claims.length, 0)} 条结论`,
		...references.flatMap(report =>
			report.claims.slice(0, 5).map(claim => `- ${claim.inference ? "推断：" : ""}${claim.text}`),
		),
	];
}

/** Read-only source detail shared by the TUI palette and the agent menu. */
export function sourceDetail(source: InspectableSource, references: readonly SourceReportReference[] = []): string {
	const location = sourceLocation(source);
	return [
		`来源 ${source.id} · ${source.title}`,
		`定位原文：${location ?? "无外部地址（仅本地记录）"}`,
		`获取方式：${sourceAcquisitionLabel(source)}`,
		`读取状态：${source.read ? "已实际取得正文" : "仅搜索摘要，不能当作已读证据"}`,
		...sourceCoverageLines(source),
		...sourceRangeLines(source.range),
		...reportLines(references),
		"",
		source.text,
	].join("\n");
}

export function sourceChoiceLabel(source: Pick<Source, "id" | "title">): string {
	return `${source.id} · ${source.title}`;
}

export function sourceChoiceDescription(source: Source): string {
	const range = source.range;
	const truncated = range.truncated ? ` · 已截断，从 ${range.nextOffset ?? "下一页"} 可继续` : "";
	return `${sourceAcquisitionLabel(source)} · 显示 ${range.end}/${range.totalChars} 字符${truncated}`;
}

interface SourceChoice {
	value: string;
	label: string;
	description: string;
}

/** Menu entries for one bounded source page, including older/newer page actions. */
export function sourcePageChoices(page: SourcePage): SourceChoice[] {
	return [
		...page.sources.map(source => ({
			value: source.id,
			label: sourceChoiceLabel(source),
			description: sourceChoiceDescription(source),
		})),
		...(page.nextOffset === undefined
			? []
			: [
					{
						value: "older",
						label: "更早来源（更小编号）",
						description: `读取第 ${page.nextOffset + 1} 条起的来源`,
					},
				]),
		...(page.offset === 0
			? []
			: [{ value: "newer", label: "较新来源（较大编号）", description: "返回上一页" }]),
	];
}

type ChooseSource = (title: string, choices: SourceChoice[], initialValue?: string) => Promise<string | undefined>;
type ShowSource = (title: string, body: string) => Promise<void>;

function sourceActions(source: SourceReadResult): SourceChoice[] {
	const { range, coverage } = source;
	const choices: SourceChoice[] = [];
	if (range.page === undefined && (coverage.totalPages ?? 0) > 1)
		choices.push({ value: "firstPage", label: "按页读取第 1 页", description: "PDF 分页读取本机记录" });
	if (range.nextOffset !== undefined)
		choices.push({
			value: "continue",
			label: `继续读下一段（从第 ${range.nextOffset} 字符）`,
			description: "读取本机已保存的来源正文",
		});
	if (range.nextPage !== undefined)
		choices.push({ value: "page", label: `读取第 ${range.nextPage} 页`, description: "PDF 分页读取本机记录" });
	if (sourceOpenTarget(source))
		choices.push({ value: "open", label: "打开原文", description: "用系统浏览器或编辑器打开来源地址" });
	choices.push({ value: "done", label: "完成", description: "返回来源列表" });
	return choices;
}

async function inspectSource(
	research: Research,
	source: Source,
	choose: ChooseSource,
	show: ShowSource,
): Promise<void> {
	let current: SourceReadResult = source;
	for (;;) {
		await show(`${current.id} · ${current.title}`, sourceDetail(current, research.reportReferences(current.id)));
		const next = await choose("来源操作 · 不请求模型", sourceActions(current));
		if (next === "open") {
			const location = sourceOpenTarget(current);
			if (location) openPath(location);
			return;
		}
		const range = current.range;
		// Continuation offsets are relative to the current PDF page, if any.
		if (next === "continue" && range.nextOffset !== undefined)
			current = await research.inspectSource(source.id, { offset: range.nextOffset, page: range.page });
		else if (next === "page" && range.nextPage !== undefined)
			current = await research.inspectSource(source.id, { page: range.nextPage });
		else if (next === "firstPage") current = await research.inspectSource(source.id, { page: 1 });
		else return;
	}
}

/** Both terminal entry points keep the current page and selection when closing a detail. */
export async function browseResearchSources(research: Research, choose: ChooseSource, show: ShowSource): Promise<void> {
	const limit = SOURCE_RECENT_LIMIT;
	let page = await research.listSources(0, limit);
	let selected: string | undefined;
	while (page.sources.length) {
		const id = await choose(
			`研究来源 · 第 ${page.offset + 1}–${page.offset + page.sources.length} 条 / 共 ${page.total} 条`,
			sourcePageChoices(page),
			selected,
		);
		selected = undefined;
		if (id === "older" && page.nextOffset !== undefined) page = await research.listSources(page.nextOffset, limit);
		else if (id === "newer") page = await research.listSources(Math.max(0, page.offset - limit), limit);
		else {
			const source = page.sources.find(item => item.id === id);
			if (!source) return;
			selected = source.id;
			try {
				await inspectSource(research, source, choose, show);
			} catch (error) {
				await show("研究来源读取失败", error instanceof Error ? error.message : String(error));
			}
		}
	}
	await show("研究来源", "当前会话尚无来源记录。");
}
