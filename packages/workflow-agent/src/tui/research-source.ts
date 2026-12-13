import type { Source, SourcePage, SourceReadResult, SourceReportReference } from "../research/types";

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
	if (!references.length) return ["报告引用：暂无（当前运行未生成引用此来源的报告）"];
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

/** Menu entries for one bounded source page, including older/newer page actions. */
export function sourcePageChoices(page: SourcePage): { value: string; label: string; description: string }[] {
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
