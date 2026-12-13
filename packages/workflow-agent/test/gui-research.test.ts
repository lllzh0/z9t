import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { GUI_PROTOCOL_VERSION, type GuiCommand, type SessionKey } from "@z9t/workflow-ui-protocol";
import { GuiWorkerClient } from "../src/gui/worker-client";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

function command(value: Record<string, unknown>): GuiCommand {
	return {
		v: GUI_PROTOCOL_VERSION,
		commandId: Bun.randomUUIDv7(),
		controllerId: "research-test",
		...value,
	} as GuiCommand;
}

test(
	"GUI inspects a source's real range without another model request and never reuses it after a session switch",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		await fs.mkdir(f.home, { recursive: true });
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const client = GuiWorkerClient.spawn({ home: f.home, cwd: f.cwd, readyTimeoutMs: HOST_TEST_TIMEOUT });
		try {
			const scope = await client.waitReady();
			const workspace = scope.workspace;
			const target = scope.runtime;
			const session: SessionKey = { presetId: target.presetId, sessionId: target.sessionId };
			const marker = "EVIDENCE_AT_801";
			const text = `${"前".repeat(800)}${marker}${"后".repeat(1004 - 800 - marker.length)}`;
			await Bun.write(path.join(f.cwd, "evidence.md"), text);
			f.callTool("read_document", { path: "evidence.md" });
			const submitted = await client.execute(
				command({ type: "chat.submit", target, text: "读取这份资料，先不要总结" }),
			);
			expect(submitted.ok, submitted.message).toBe(true);
			for (let n = 0; n < 500 && f.requests.length < 2; n++) await Bun.sleep(10);
			expect(f.requests.length).toBeGreaterThanOrEqual(2);
			for (let n = 0; n < 500; n++) {
				if ((await client.snapshot()).runtime?.status === "idle") break;
				await Bun.sleep(10);
			}

			const listResult = await client.execute(command({ type: "research.list", target: workspace }));
			expect(listResult.ok, listResult.message).toBe(true);
			const list = listResult.data?.research as {
				sources: {
					id: string;
					read: boolean;
					range: { offset: number; end: number; totalChars: number; nextOffset?: number; truncated: boolean };
				}[];
				total: number;
				limit: number;
				truncated: boolean;
			};
			expect(list.total).toBe(1);
			expect(list.limit).toBe(50);
			expect(list.sources[0]).toMatchObject({
				read: true,
				range: { offset: 1, end: 800, totalChars: 1004, nextOffset: 801, truncated: true },
			});
			const sourceId = list.sources[0]!.id;

			const requestsBefore = f.requests.length;
			const detail = await client.execute(
				command({ type: "research.read", target: workspace, sourceId, offset: 801 }),
			);
			expect(detail.ok, detail.message).toBe(true);
			const source = detail.data?.source as {
				id: string;
				text: string;
				range: { offset: number; end: number; truncated: boolean };
				reportReferences: unknown[];
			};
			expect(source.id).toBe(sourceId);
			expect(source.text).toContain(marker);
			expect(source.range).toMatchObject({ offset: 801, end: 1004 });
			expect(source.reportReferences).toEqual([]);
			// Reading a source is a local inspection, not a new model request.
			expect(f.requests).toHaveLength(requestsBefore);

			const created = await client.execute(command({ type: "sessions.new", target: workspace }));
			expect(created.ok, created.message).toBe(true);
			const nextList = await client.execute(command({ type: "research.list", target: workspace }));
			expect(nextList.ok, nextList.message).toBe(true);
			expect((nextList.data?.research as { sources: unknown[] }).sources).toEqual([]);
			const stale = await client.execute(
				command({ type: "research.read", target: workspace, sourceId, offset: 801 }),
			);
			expect(stale.ok).toBe(false);
			expect(stale.message).toMatch(/50 条记录|不存在/);
			expect(session.sessionId).toBe(target.sessionId);
		} finally {
			await client.close();
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT * 3,
);
