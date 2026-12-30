import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ProjectStore } from "../src/project/store";
import type { RunState } from "../src/runtime/state";
import { handleProductCommand } from "../src/tui/commands";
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

test("ambiguous project continue selects a match and refuses to switch while busy", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "project-resume-select-"));
		const home = path.join(root, "home");
		const cwd = path.join(root, "work");
		await fs.mkdir(cwd, { recursive: true });
		const resumed: string[] = [];
		const selections: string[][] = [];
		const notifications: string[] = [];
		let idle = true;
		try {
			const store = await ProjectStore.open(home, await fs.realpath(cwd));
			let snapshot = await store.read();
			for (const [title, session] of [
				["登录页修复 A", "session-a"],
				["登录页修复 B", "session-b"],
			] as const) {
				snapshot = await store.apply({ type: "create", title }, snapshot.revision);
				const task = snapshot.tasks.find(item => item.title === title)!;
				snapshot = await store.apply(
					{ type: "linkSession", taskId: task.id, session: { presetId: "legacy", sessionId: session } },
					snapshot.revision,
				);
			}
			const targets = [
				{ id: "session-a", path: "/tmp/session-a.jsonl", title: "A", firstMessage: "", messageCount: 1, modified: new Date(), cwd },
				{ id: "session-b", path: "/tmp/session-b.jsonl", title: "B", firstMessage: "", messageCount: 1, modified: new Date(), cwd },
			];
			const state = {
				home,
				cwd,
				sessionId: "current",
				preset: { id: "legacy" },
				light: false,
				config: {},
				policy: { mode: "execute", approvalMode: "manual" },
				jobs: { hasActiveJobs: false },
				sessions: {
					async list() {
						return targets;
					},
					async resume(file: string) {
						resumed.push(file);
						return { refreshFailed: false };
					},
				},
			} as unknown as RunState;
			const session = {
				hasPostPromptWork: false,
				isCompacting: false,
				getActiveToolNames: () => [],
			} as unknown as AgentSession;
			const ctx = {
				hasUI: true,
				mode: "tui",
				signal: undefined,
				isIdle: () => idle,
				hasPendingMessages: () => false,
				ui: {
					async editor() {
						return undefined;
					},
					async select(_title: string, choices: string[]) {
						selections.push([...choices]);
						return choices.find(choice => choice.includes("登录页修复 A"));
					},
					notify(message: string) {
						notifications.push(message);
					},
					setStatus() {},
				},
			} as unknown as ExtensionContext;
			await handleProductCommand("/project continue 登录", state, ctx, {} as ExtensionAPI, () => session);
			expect(selections).toHaveLength(1);
			expect(selections[0]!.join("\n")).toContain("登录页修复 A");
			expect(selections[0]!.join("\n")).toContain("登录页修复 B");
			expect(resumed).toEqual(["/tmp/session-a.jsonl"]);
			expect(notifications.join("\n")).toContain("正在恢复项目任务");

			idle = false;
			const before = selections.length;
			const notificationsBefore = notifications.length;
			await handleProductCommand("/project resume 登录", state, ctx, {} as ExtensionAPI, () => session);
			expect(selections).toHaveLength(before);
			expect(resumed).toEqual(["/tmp/session-a.jsonl"]);
			expect(notifications.slice(notificationsBefore).join("\n")).toContain("仍在运行");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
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
