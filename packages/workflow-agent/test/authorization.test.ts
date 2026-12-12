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
			expect(result.afterNew.operationGrants).toBe(0);
			expect(result.afterNew.temporaryGrants).toContainEqual(
				expect.objectContaining({ kind: "tool", key: "write" }),
			);
			expect(result.noticeNew).toContain("已开始空白会话");
			expect(result.noticeNew).toContain("保留临时授权 1 项");
			expect(result.noticeNew).toContain("清除操作许可 1 条");
			expect(result.noticeNew).toContain("下一次写入或命令会重新询问");
			expect(result.noticeNew).toContain("本次Agent运行结束");
			expect(result.temporaryTools).toEqual(["write"]);
			// The next request still offers the temporarily enabled tool, and the
			// displayed active list exactly matches the tools sent to the model.
			expect(result.afterPrompt.operationGrants).toBe(0);
			expect(result.afterPrompt.temporaryGrants).toContainEqual(
				expect.objectContaining({ kind: "tool", key: "write" }),
			);
			expect(result.activeAfterPrompt.slice().sort()).toEqual(
				(f.requests.at(-1)?.tools ?? []).map(tool => tool.function.name).sort(),
			);
			expect((f.requests.at(-1)?.tools ?? []).some(tool => tool.function.name === "write")).toBe(true);
		} finally {
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
