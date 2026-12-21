import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { RunState } from "../src/runtime/state";
import { resumeFromCommand, resumeNeedsPresetTransition } from "../src/tui/resume";

test("only a target owned by another preset needs a process handoff", () => {
	// The old condition tested `preset !== "legacy"` first, so every named-preset
	// resume handed off even when source and target were the same preset.
	expect(resumeNeedsPresetTransition({ preset: "bare" }, {}, "bare")).toBe(false);
	expect(resumeNeedsPresetTransition({ preset: "legacy" }, {}, "legacy")).toBe(false);
	expect(resumeNeedsPresetTransition({ preset: "legacy" }, {}, "bare")).toBe(true);
	expect(resumeNeedsPresetTransition({ preset: "chat" }, {}, "bare")).toBe(true);
	expect(resumeNeedsPresetTransition(undefined, {}, "bare")).toBe(false);
	expect(resumeNeedsPresetTransition({ preset: "chat" }, undefined, "bare")).toBe(false);
});

test("reopening a session in the current named preset resumes in-process and keeps drafts", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "resume-preset-"));
	const resumed: string[] = [];
	const transitions: unknown[] = [];
	try {
		const target = {
			id: "target-id",
			path: "/tmp/target.jsonl",
			title: "项目 A",
			firstMessage: "",
			messageCount: 1,
			modified: new Date(),
			cwd: "/work",
		};
		const state = {
			home,
			cwd: "/work",
			sessionId: "current",
			preset: { id: "bare" },
			light: false,
			jobs: { hasActiveJobs: false },
			handoff: {
				busy: false,
				async switch(request: unknown) {
					transitions.push(request);
				},
			},
			sessions: {
				async list() {
					return [target];
				},
				async resume(file: string) {
					resumed.push(file);
					return { refreshFailed: false };
				},
			},
			policy: { mode: "execute", approvalMode: "manual" },
		} as unknown as RunState;
		const notifications: string[] = [];
		const ctx = {
			hasUI: true,
			mode: "tui",
			signal: undefined,
			ui: {
				async custom() {
					return undefined;
				},
				notify: (message: string) => notifications.push(message),
				setStatus() {},
			},
		} as unknown as ExtensionContext;
		await resumeFromCommand(state, ctx, "target-id", () => {});
		expect(transitions).toEqual([]);
		expect(resumed).toEqual(["/tmp/target.jsonl"]);
		expect(notifications.join("\n")).toContain("旧会话已恢复");
		await resumeFromCommand(state, ctx, "项目 A", () => {});
		expect(resumed).toHaveLength(1);
		await resumeFromCommand(state, ctx, "#arget-id", () => {});
		expect(resumed).toEqual([target.path, target.path]);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});
