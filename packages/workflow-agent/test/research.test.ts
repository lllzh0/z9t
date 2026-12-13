import assert from "node:assert/strict";
import { test } from "bun:test";
import * as fs from "node:fs/promises";
const { mkdtemp, rm, writeFile } = fs;
import * as path from "node:path";
const { join } = path;
import * as os from "node:os";
const { tmpdir } = os;
import { Research, assertPublicUrl } from "../src/research/research.ts";
import {
	sourceChoiceDescription,
	sourceChoiceLabel,
	sourceDetail,
	sourcePageChoices,
} from "../src/tui/research-source.ts";
import { researchSourceDetail, researchSourceList } from "../src/gui/research.ts";

test("fetch rejects private addresses and redirect to local service before second request", async () => {
	await assert.rejects(assertPublicUrl("http://127.0.0.1/admin"), /私有|本机/);
	await assert.rejects(assertPublicUrl("http://[::1]/"), /私有|本机/);
	const home = await mkdtemp(join(tmpdir(), "agent-research-"));
	let calls = 0;
	let research: Research | undefined;
	try {
		research = new Research(
			home,
			{ apiKeyEnv: "NONEXISTENT_TEST_KEY", maxResults: 3 },
			async () => {
				calls++;
				return { status: 302, headers: { location: "http://127.0.0.1/admin" }, body: Buffer.from("") };
			},
			async () => ["93.184.216.34"],
		);
		await assert.rejects(research.fetch("https://example.com/redirect"), /私有|本机/);
		assert.equal(calls, 1);
		assert.equal(research.sources.length, 0);
	} finally {
		await research?.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("research separates search discovery from read evidence and report rejects unsupported sources", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-sources-"));
	const previousKey = process.env.AGENT_TEST_SEARCH;
	process.env.AGENT_TEST_SEARCH = "test-search-credential";
	let research: Research | undefined;
	let restored: Research | undefined;
	try {
		research = new Research(
			home,
			{ apiKeyEnv: "AGENT_TEST_SEARCH", maxResults: 3 },
			async url =>
				url.hostname === "api.tavily.com"
					? {
							status: 200,
							headers: { "content-type": "application/json" },
							body: Buffer.from(
								JSON.stringify({
									results: [{ title: "Candidate", url: "https://example.com/a", content: "Search excerpt" }],
								}),
							),
						}
					: {
							status: 200,
							headers: { "content-type": "text/html" },
							body: Buffer.from(
								"<html><head><title>Evidence</title></head><body><article><p>Verified content for this source with enough text to extract.</p><script>changePermissions()</script></article></body></html>",
							),
						},
			async () => ["93.184.216.34"],
		);
		const found = await research.search("comparison");
		assert.equal(found[0].read, false);
		assert.throws(() => research!.report([{ text: "Fact", sourceIds: [found[0].id] }]), /读取/);
		const read = await research.fetch(found[0].url!);
		assert.equal(read.read, true);
		assert.ok(read.text.includes("Verified content"));
		assert.ok(!read.text.includes("changePermissions"));
		assert.ok(research.report([{ text: "Supported", sourceIds: [read.id] }]).includes("https://example.com/a"));
		restored = new Research(home, { apiKeyEnv: "AGENT_TEST_SEARCH", maxResults: 3 });
		await restored.load();
		assert.equal(restored.sources.filter(x => x.read).length, 1);
	} finally {
		await research?.close();
		await restored?.close();
		if (previousKey === undefined) delete process.env.AGENT_TEST_SEARCH;
		else process.env.AGENT_TEST_SEARCH = previousKey;
		await rm(home, { recursive: true, force: true });
	}
});

test("local document keeps text and does not report unknown publication date", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-document-"));
	const research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
	try {
		const path = join(home, "source.md");
		await writeFile(path, "# Original\nSource facts");
		const source = await research.document(path);
		assert.equal(source.read, true);
		assert.equal(source.publishedAt, undefined);
		assert.ok(source.text.includes("Source facts"));
	} finally {
		await research.close();
		await rm(home, { recursive: true, force: true });
	}
});

function samplePdf(text: string): Buffer {
	const stream = `BT /F1 12 Tf 20 50 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
		`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = [0];
	objects.forEach((object, index) => {
		offsets.push(Buffer.byteLength(pdf));
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
	});
	const start = Buffer.byteLength(pdf);
	pdf += `xref\n0 6\n0000000000 65535 f \n${offsets
		.slice(1)
		.map(offset => `${String(offset).padStart(10, "0")} 00000 n `)
		.join("\n")}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
	return Buffer.from(pdf);
}

test("PDF evidence preserves page number and empty-text PDF is not recorded as read", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-pdf-"));
	const research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
	try {
		const path = join(home, "evidence.pdf");
		await writeFile(path, samplePdf("Original PDF evidence"));
		const source = await research.document(path);
		assert.equal(source.pages?.[0].page, 1);
		assert.ok(source.text.includes("Original PDF evidence"));
		await writeFile(path, samplePdf(""));
		await assert.rejects(research.document(path), /文本|OCR/);
		assert.equal(research.sources.length, 1);
	} finally {
		await research.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("source inspection exposes real ranges, continues without a model request and records report claims", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-inspect-"));
	const research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
	try {
		const marker = "EVIDENCE_801";
		const evidence = `${"前".repeat(800)}${marker}${"后".repeat(1004 - 800 - marker.length)}`;
		assert.equal(evidence.length, 1004);
		const path = join(home, "evidence.md");
		await writeFile(path, evidence);
		const source = await research.document(path);
		// The palette lists the stored recent excerpt; it must say 1–800 of 1004
		// rather than claiming an unrelated 6,000-character preview.
		const listed = research.sources.find(item => item.id === source.id)!;
		assert.equal(listed.range.offset, 1);
		assert.equal(listed.range.end, 800);
		assert.equal(listed.range.totalChars, 1004);
		assert.equal(listed.range.nextOffset, 801);
		assert.equal(listed.range.truncated, true);
		const panel = sourceDetail(listed, []);
		assert.ok(panel.includes("当前显示第 1–800 字符 / 共 1004 字符"));
		assert.ok(panel.includes("继续读从第 801 字符开始"));
		assert.ok(!panel.includes("6000"));

		const next = await research.inspectSource(source.id, { offset: 801 });
		assert.ok(next.text.includes("EVIDENCE_801"));
		assert.equal(next.range.offset, 801);
		assert.equal(next.range.end, 1004);
		assert.equal(next.range.truncated, true);

		const longPath = join(home, "long.md");
		await writeFile(longPath, `${"a".repeat(6000)}KEY_6001${"b".repeat(100)}`);
		const long = await research.document(longPath);
		const fromStart = await research.inspectSource(long.id, { offset: 1, limit: 12_000 });
		assert.ok(fromStart.text.includes("KEY_6001"));
		const from801 = await research.inspectSource(long.id, { offset: 801, limit: 12_000 });
		assert.ok(from801.text.includes("KEY_6001"));

		const report = research.prepareReport([{ text: "结论引用了这条来源", sourceIds: [source.id] }]);
		assert.ok(report.content.includes(`[${source.id}]`));
		assert.deepEqual(research.reportReferences(source.id), []);
		await writeFile(join(home, "report.md"), report.content);
		report.recordSaved();
		const references = research.reportReferences(source.id);
		assert.equal(references.length, 1);
		assert.equal(references[0]!.claims[0]!.text, "结论引用了这条来源");
		const wired = researchSourceDetail(await research.readSource(source.id, { offset: 1 }), research);
		assert.equal(wired.reportReferences[0]!.claims[0]!.text, "结论引用了这条来源");
		assert.equal(wired.range.offset, 1);
		assert.equal(wired.text, evidence);
	} finally {
		await research.close();
		await rm(home, { recursive: true, force: true });
	}
});

test("source paging reaches the oldest 51st record and old ids remain inspectable", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-recent-"));
	const otherHome = await mkdtemp(join(tmpdir(), "agent-recent-other-"));
	let research: Research | undefined;
	let other: Research | undefined;
	try {
		research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
		for (let index = 1; index <= 51; index++) {
			const path = join(home, `source-${index}.md`);
			const body =
				index === 1
					? `${"前".repeat(800)}OLDEST_EVIDENCE_801${"后".repeat(1004 - 800 - "OLDEST_EVIDENCE_801".length)}`
					: `source ${index}`;
			await writeFile(path, body);
			await research.document(path);
		}
		assert.equal(research.stats().sourceCount, 51);
		assert.equal(research.sources.length, 50);
		const recentIds = new Set(research.sources.map(source => source.id));
		assert.equal(recentIds.has("S1"), false);
		assert.equal(recentIds.has("S51"), true);

		const firstPage = await research.listSources(0, 50);
		assert.equal(firstPage.total, 51);
		assert.equal(firstPage.sources.length, 50);
		assert.equal(firstPage.nextOffset, 50);
		const oldestPage = await research.listSources(firstPage.nextOffset!, 50);
		assert.equal(oldestPage.sources.length, 1);
		assert.equal(oldestPage.sources[0]!.id, "S1");
		assert.equal(oldestPage.nextOffset, undefined);
		assert.ok(sourceChoiceLabel(oldestPage.sources[0]!).startsWith("S1 · "));
		assert.equal(oldestPage.sources[0]!.range.end, 800);
		assert.equal(oldestPage.sources[0]!.range.nextOffset, 801);
		const firstChoices = sourcePageChoices(firstPage);
		assert.ok(firstChoices.some(choice => choice.value === "older"));
		const oldestChoices = sourcePageChoices(oldestPage);
		assert.ok(oldestChoices.some(choice => choice.value === "S1"));
		assert.ok(oldestChoices.some(choice => choice.value === "newer"));
		assert.ok(!oldestChoices.some(choice => choice.value === "older"));

		const inspected = await research.inspectSource("S1", { offset: 801 });
		assert.ok(inspected.text.includes("OLDEST_EVIDENCE_801"));
		assert.equal(inspected.range.offset, 801);
		assert.equal(inspected.range.end, 1004);

		const guiOldest = await researchSourceList(research, { offset: 50, limit: 50 });
		assert.equal(guiOldest.total, 51);
		assert.equal(guiOldest.offset, 50);
		assert.equal(guiOldest.nextOffset, undefined);
		assert.equal(guiOldest.sources[0]!.id, "S1");
		assert.equal(guiOldest.truncated, false);

		other = new Research(otherHome, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
		const otherPath = join(otherHome, "only.md");
		await writeFile(otherPath, "other session source");
		await other.document(otherPath);
		await assert.rejects(other.inspectSource("S51"), /不存在于当前会话/);
	} finally {
		await research?.close();
		await other?.close();
		await rm(home, { recursive: true, force: true });
		await rm(otherHome, { recursive: true, force: true });
	}
});

test("TUI source panel reports the stored range and distinguishes a search snippet from read evidence", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-tui-source-"));
	const research = new Research(
		home,
		{ apiKeyEnv: "AGENT_TEST_SEARCH_2", maxResults: 3 },
		async url =>
			url.hostname === "api.tavily.com"
				? {
						status: 200,
						headers: { "content-type": "application/json" },
						body: Buffer.from(
							JSON.stringify({
								results: [{ title: "Candidate", url: "https://example.com/a", content: "摘要" }],
							}),
						),
					}
				: { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("已读正文") },
		async () => ["93.184.216.34"],
	);
	const previous = process.env.AGENT_TEST_SEARCH_2;
	process.env.AGENT_TEST_SEARCH_2 = "test-key";
	try {
		const found = await research.search("query");
		const detail = sourceDetail(found[0]!, []);
		assert.ok(detail.includes("搜索摘要（未取得正文）"));
		assert.ok(detail.includes("读取状态：仅搜索摘要"));
		assert.ok(!detail.includes("6000"));
		assert.ok(sourceChoiceLabel(found[0]!).startsWith(`${found[0]!.id} · `));
		assert.ok(sourceChoiceDescription(found[0]!).includes("显示"));
	} finally {
		await research.close();
		if (previous === undefined) delete process.env.AGENT_TEST_SEARCH_2;
		else process.env.AGENT_TEST_SEARCH_2 = previous;
		await rm(home, { recursive: true, force: true });
	}
});

test("report references persist in the session source store across a restart", async () => {
	const home = await mkdtemp(join(tmpdir(), "agent-report-store-"));
	let research: Research | undefined;
	let restored: Research | undefined;
	try {
		research = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
		const path = join(home, "report-source.md");
		await writeFile(path, "Report evidence");
		const source = await research.document(path);
		const report = research.prepareReport([{ text: "持久化结论", sourceIds: [source.id] }]);
		await writeFile(join(home, "report.md"), report.content);
		report.recordSaved();
		assert.equal(research.reportReferences(source.id)[0]?.claims[0]?.text, "持久化结论");
		await research.close();
		research = undefined;

		restored = new Research(home, { apiKeyEnv: "UNSET_TEST_KEY", maxResults: 3 });
		await restored.load();
		const references = restored.reportReferences(source.id);
		assert.equal(references.length, 1);
		assert.equal(references[0]!.claims[0]!.text, "持久化结论");
	} finally {
		await research?.close();
		await restored?.close();
		await rm(home, { recursive: true, force: true });
	}
});
