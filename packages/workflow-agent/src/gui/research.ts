import type {
	ResearchSourceCoverageWire,
	ResearchSourceDetailWire,
	ResearchSourceListWire,
	ResearchSourceRangeWire,
	ResearchSourceSummaryWire,
} from "@z9t/workflow-ui-protocol";
import type { Research } from "../research/research";
import { SOURCE_RECENT_LIMIT, type Source, type SourceReadResult } from "../research/types";

function range(value: Source["range"]): ResearchSourceRangeWire {
	return {
		offset: value.offset,
		end: value.end,
		totalChars: value.totalChars,
		...(value.nextOffset === undefined ? {} : { nextOffset: value.nextOffset }),
		...(value.page === undefined ? {} : { page: value.page }),
		...(value.nextPage === undefined ? {} : { nextPage: value.nextPage }),
		truncated: value.truncated,
	};
}

function coverage(value: Source["coverage"]): ResearchSourceCoverageWire {
	return {
		acquisition: value.acquisition,
		fetchedBytes: value.fetchedBytes,
		fetchTruncated: value.fetchTruncated,
		extractedChars: value.extractedChars,
		totalChars: value.totalChars,
		extractionTruncated: value.extractionTruncated,
		...(value.totalPages === undefined ? {} : { totalPages: value.totalPages }),
		...(value.extractedPages === undefined ? {} : { extractedPages: value.extractedPages }),
		...(value.truncatedPages === undefined ? {} : { truncatedPages: [...value.truncatedPages] }),
	};
}

export function researchSourceSummary(source: Source, research: Research): ResearchSourceSummaryWire {
	return {
		id: source.id,
		title: source.title,
		...(source.url === undefined ? {} : { url: source.url }),
		...(source.finalUrl === undefined ? {} : { finalUrl: source.finalUrl }),
		...(source.path === undefined ? {} : { path: source.path }),
		retrievedAt: source.retrievedAt,
		...(source.publishedAt === undefined ? {} : { publishedAt: source.publishedAt }),
		read: source.read,
		coverage: coverage(source.coverage),
		range: range(source.range),
		reportReferences: research.reportReferences(source.id),
	};
}

export function researchSourceDetail(source: SourceReadResult, research: Research): ResearchSourceDetailWire {
	return {
		...researchSourceSummary({ ...source }, research),
		text: source.text,
		range: range(source.range),
	};
}

/** One bounded page of stored sources, newest first; older pages remain reachable by offset. */
export async function researchSourceList(
	research: Research,
	options: { offset?: number; limit?: number } = {},
): Promise<ResearchSourceListWire> {
	const offset = options.offset ?? 0;
	const limit = options.limit ?? SOURCE_RECENT_LIMIT;
	const sources = await research.listSources(offset, limit);
	return {
		sources: sources.sources.map(source => researchSourceSummary(source, research)),
		total: sources.total,
		limit: sources.limit,
		offset: sources.offset,
		...(sources.nextOffset === undefined ? {} : { nextOffset: sources.nextOffset }),
		truncated: sources.nextOffset !== undefined,
	};
}
