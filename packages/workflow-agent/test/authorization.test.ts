import { expect, test } from "bun:test";
import * as path from "node:path";
import { builtinPreset } from "../src/presets/presets";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test(
	"new session reports retained temporary grants and cleared operation permits from live state",
	async () => {
		const f = await fixture();
		try {
			const presetFile = path.join(f.home, "presets/limited/preset.json");
			await Bun.write(
				presetFile,
				JSON.stringify({ ...builtinPreset("bare"), id: "limited", name: "limited", tools: ["read"] }),
			);
			const run = await f.run({ preset: "limited", action: "authorization-state" });
			expect(run.code, run.stderr).toBe(0);
			const result = run.result.actionResult;
			const before = result.before;
			expect(before.temporaryGrants).toContainEqual(
				expect.objectContaining({ kind: "tool", key: "write", expires: "本次Agent运行结束" }),
			);
			expect(before.operationGrants).toBe(1);
			// The effective next-request slate includes a grant even before the
			// native session has been synced by a prompt.
			expect(before.activeTools).toContain("write");
			expect(result.effectiveBefore).toContain("write");
			expect(result.afterNew.operationGrants).toBe(0);
			expect(result.afterNew.temporaryGrants).toContainEqual(
				expect.objectContaining({ kind: "tool", key: "write" }),
			);
			expect(result.noticeNew).toContain("已开始空白会话");
			expect(result.noticeNew).toContain("保留临时授权 1 项");
			expect(result.noticeNew).toContain("清除操作许可 1 条");
			expect(result.noticeNew).toContain("下一次写入或命令会重新询问");
			expect(result.noticeNew).toContain("本次Agent运行结束");
			expect(result.afterNew.activeTools).toContain("write");
			expect(result.temporaryToolsBefore).toEqual(["write"]);
			// The next request still offers the temporarily enabled tool, and the
			// displayed active list exactly matches the tools sent to the model.
			expect(result.afterPrompt.operationGrants).toBe(0);
			expect(result.afterPrompt.temporaryGrants).toContainEqual(
				expect.objectContaining({ kind: "tool", key: "write" }),
			);
			expect(result.activeAfterPrompt.slice().sort()).toEqual(
				(f.requests[0]?.tools ?? []).map(tool => tool.function.name).sort(),
			);
			expect((f.requests[0]?.tools ?? []).some(tool => tool.function.name === "write")).toBe(true);
			// Revoking before the next prompt removes it from the effective slate
			// immediately, and that prompt no longer offers it.
			expect(result.afterRevoke.activeTools).not.toContain("write");
			expect(result.afterRevoke.temporaryGrants).toEqual([]);
			expect(result.temporaryTools).toEqual([]);
			expect(result.activeAfterRevoke).not.toContain("write");
			expect(result.activeAfterRevoke.slice().sort()).toEqual(
				(f.requests.at(-1)?.tools ?? []).map(tool => tool.function.name).sort(),
			);
			expect((f.requests.at(-1)?.tools ?? []).some(tool => tool.function.name === "write")).toBe(false);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"auto code mode shows code_run before the first prompt when the prepared messages offer it",
	async () => {
		const f = await fixture();
		try {
			const run = await f.run({ action: "authorization-code-auto" });
			expect(run.code, run.stderr).toBe(0);
			const result = run.result.actionResult;
			expect(result.withMessages).toContain("code_run");
			// Without a user message there is nothing for prepareAuto to inspect.
			expect(result.withoutMessages).not.toContain("code_run");
			expect(result.effectiveAfterPrompt).toContain("code_run");
			expect(result.afterPrompt.activeTools).toContain("code_run");
			expect((f.requests.at(-1)?.tools ?? []).map(tool => tool.function.name)).toContain("code_run");
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
