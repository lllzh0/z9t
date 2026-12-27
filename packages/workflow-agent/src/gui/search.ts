import type { SessionKey, SessionSearchHit, SessionSearchPage, TranscriptEntry } from "@z9t/workflow-ui-protocol";
import { digest, redact } from "../storage";
import { listSessionFiles, readSearchEntries, sessionFileRevision, type SessionRoot } from "./history";

const PAGE_SIZE = 50;
/** Bound one pathological entry's occurrence list while still reporting a cap. */
const MAX_ENTRY_OCCURRENCES = 500;

interface SearchRoot {
	root: SessionRoot;
	presetId: string;
	activeSessionId?: string;
}

interface CachedTranscript {
	revision: string;
	entries: TranscriptEntry[];
	characters: number;
}

export class SessionSearch {
	#cache = new Map<string, CachedTranscript>();

	async search(
		roots: SearchRoot[],
		rawQuery: string,
		cursor?: string,
		session?: SessionKey,
		bodyFilter?: (key: SessionKey) => boolean,
	): Promise<SessionSearchPage> {
		const query = rawQuery.trim();
		if (!query || query.length > 200) throw new Error("请输入 1 到 200 字的搜索词");
		const pattern = new RegExp(RegExp.escape(query), "giu");
		const files = (
			await Promise.all(
				roots
					.filter(root => !session || root.presetId === session.presetId)
					.map(({ root, presetId, activeSessionId }) => listSessionFiles(root, presetId, activeSessionId)),
			)
		)
			.flat()
			.filter(({ summary, empty }) =>
				session ? summary.key.sessionId === session.sessionId : !empty && (!bodyFilter || bodyFilter(summary.key)),
			)
			.sort((a, b) => b.summary.updatedAt - a.summary.updatedAt || a.file.localeCompare(b.file));

		const [previous, rawOffset] = cursor?.split("|") ?? [];
		const offset = cursor ? Number(rawOffset) : 0;
		if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("搜索游标格式无效");
		const hits: SessionSearchHit[] = [];
		const versions: string[] = [];
		// Scoped results count occurrences, cross-session results count messages.
		// Both report total message and occurrence counts separately.
		let count = 0;
		let messageCount = 0;
		let matchCount = 0;
		let truncated = false;
		let unreadable = 0;
		for (const { summary, file } of files) {
			try {
				const revision = await sessionFileRevision(file);
				const title = String(redact(summary.title));
				const entries = await this.#read(file, revision);
				versions.push(revision);
				const add = (
					text: string,
					match: { index: number; length: number },
					position: number,
					occurrence: number,
					occurrences: number,
					entry?: TranscriptEntry,
				): void => {
					if (position < offset || hits.length > PAGE_SIZE) return;
					const start = Math.max(0, match.index - 55);
					const end = match.index + match.length;
					hits.push({
						session: summary.key,
						title,
						entryId: entry?.id,
						role: entry?.role === "user" || entry?.role === "assistant" ? entry.role : undefined,
						revision,
						snippet: text.slice(start, end + 90),
						matchStart: match.index - start,
						matchEnd: end - start,
						...(entry ? { entryOffset: match.index, entryEnd: end } : {}),
						...(entry?.sourceId ? { sourceId: entry.sourceId } : {}),
						occurrence,
						occurrences,
					});
				};
				const before = count;
				for (let index = entries.length - 1; index >= 0; index--) {
					const entry = entries[index]!;
					const text = entry.text;
					const matches: { index: number; length: number }[] = [];
					pattern.lastIndex = 0;
					let run: RegExpExecArray | null;
					while ((run = pattern.exec(text))) {
						matches.push({ index: run.index, length: run[0].length });
						if (matches.length >= MAX_ENTRY_OCCURRENCES) {
							// Peek for one more without keeping the unbounded list.
							if (pattern.exec(text)) truncated = true;
							break;
						}
					}
					if (!matches.length) continue;
					messageCount++;
					matchCount += matches.length;
					if (session) {
						for (const [matchIndex, match] of matches.entries()) {
							const position = count++;
							add(text, match, position, matchIndex + 1, matches.length, entry);
						}
					} else {
						const position = count++;
						add(text, matches[0]!, position, 1, matches.length, entry);
					}
				}
				if (!session && !bodyFilter && before === count) {
					pattern.lastIndex = 0;
					const id = summary.key.sessionId;
					const short =
						query.startsWith("#") && query.length >= 9 && id.toLowerCase().endsWith(query.slice(1).toLowerCase());
					const candidate = short ? query : id.toLowerCase() === query.toLowerCase() ? id : title;
					const match = pattern.exec(candidate);
					if (match) {
						messageCount++;
						matchCount++;
						add(candidate, { index: match.index, length: match[0].length }, count++, 1, 1);
					}
				}
			} catch {
				unreadable++;
				versions.push(`unreadable:${file}`);
			}
		}
		const version = digest(JSON.stringify({ query, session, versions }));
		if (cursor && (previous !== version || offset > count)) throw new Error("搜索记录已变化，请重新搜索");
		return {
			hits: hits.slice(0, PAGE_SIZE),
			cursor: hits.length > PAGE_SIZE ? `${version}|${offset + PAGE_SIZE}` : undefined,
			unreadable,
			messageCount,
			matchCount,
			...(truncated ? { truncated: true } : {}),
		};
	}

	async #read(file: string, revision: string): Promise<TranscriptEntry[]> {
		const cached = this.#cache.get(file);
		this.#cache.delete(file);
		const entries = cached?.revision === revision ? cached.entries : await readSearchEntries(file, revision);
		const characters =
			cached?.revision === revision ? cached.characters : entries.reduce((sum, entry) => sum + entry.text.length, 0);
		if (characters <= 4_000_000) {
			this.#cache.set(file, { revision, entries, characters });
			while (
				this.#cache.size > 16 ||
				[...this.#cache.values()].reduce((sum, value) => sum + value.characters, 0) > 4_000_000
			) {
				this.#cache.delete(this.#cache.keys().next().value!);
			}
		}
		return entries;
	}
}
