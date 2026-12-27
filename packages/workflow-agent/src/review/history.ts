import * as fs from "node:fs/promises";
import * as path from "node:path";
import { record, redact } from "../storage";
import type { ProductReviewResult } from "./runner";

export interface ReviewRecord {
	id: string;
	capturedAt: string;
	base?: string;
	model?: string;
	output: string;
	requests: number;
	tokens: number;
	cost: number;
	partial: boolean;
	cancelled: boolean;
	error?: string;
}

/** The patch stays in local storage. History only exposes the findings and
 * their original scope, including reports created before model was saved. */
export function reviewRecord(result: ProductReviewResult): ReviewRecord {
	const { snapshot, model, output, requests, tokens, cost, partial, cancelled, error } = result;
	return {
		id: snapshot.id,
		capturedAt: snapshot.capturedAt,
		base: snapshot.base,
		model,
		output,
		requests,
		tokens,
		cost,
		partial,
		cancelled,
		error,
	};
}

function parseReport(data: unknown, id: string): ReviewRecord | undefined {
	const raw = record(data, "审查结果");
	const { capturedAt, base } = record(raw.snapshot, "审查快照");
	const { output, requests, tokens, cost, partial, cancelled, error, model } = raw;
	if (
		typeof capturedAt !== "string" ||
		!Number.isFinite(Date.parse(capturedAt)) ||
		typeof output !== "string" ||
		typeof requests !== "number" ||
		typeof tokens !== "number" ||
		typeof cost !== "number" ||
		typeof partial !== "boolean" ||
		typeof cancelled !== "boolean"
	)
		return;
	return {
		id,
		capturedAt,
		requests,
		tokens,
		cost,
		partial,
		cancelled,
		output: String(redact(output)),
		base: typeof base === "string" ? base : undefined,
		model: typeof model === "string" ? model : undefined,
		error: typeof error === "string" ? String(redact(error)) : undefined,
	};
}

// Report filenames are generated v7 UUIDs, so lexical order is creation order.
// Ignore subprocess artifacts and malformed files without hiding older reports.
export async function reviewHistory(stateDir: string): Promise<ReviewRecord[]> {
	const dir = path.join(stateDir, "reviews");
	const reports: ReviewRecord[] = [];
	let remaining = 512_000;
	try {
		if (!(await fs.lstat(dir)).isDirectory()) return [];
		const names = (await fs.readdir(dir, { withFileTypes: true }))
			.filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.json$/i.test(entry.name))
			.map(entry => entry.name)
			.sort()
			.reverse();
		for (const name of names.slice(0, 100)) {
			try {
				const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
				await using handle = await fs.open(path.join(dir, name), O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
				const stat = await handle.stat();
				if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4_000_000) continue;
				const bytes = Buffer.alloc(stat.size + 1);
				if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== stat.size) continue;
				const item = parseReport(JSON.parse(bytes.toString("utf8", 0, stat.size)), name.slice(0, -5));
				if (!item) continue;
				if (item.output.length > remaining) {
					if (reports.length) break;
					item.output = item.output.slice(0, remaining) + "\n（报告过长，已截断）";
				}
				reports.push(item);
				remaining -= item.output.length;
				if (reports.length >= 20 || remaining <= 0) break;
			} catch {
				continue;
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return reports;
}
