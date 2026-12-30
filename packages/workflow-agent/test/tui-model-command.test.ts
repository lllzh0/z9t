import { expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { ModelChoice } from "../src/models/controller";
import type { RunState } from "../src/runtime/state";
import { selectModel } from "../src/tui/model";

interface Harness {
	state: RunState;
	ctx: ExtensionContext;
	selected: (string | undefined)[];
	notified: string[];
	statuses: string[];
	title: () => string;
	labels: () => readonly string[];
}

function harness(choices: ModelChoice[], pickedIndex?: number | "enter"): Harness {
	const selected: (string | undefined)[] = [];
	const notified: string[] = [];
	const statuses: string[] = [];
	let title = "";
	let labels: readonly string[] = [];
	const ctx = {
		signal: undefined,
		hasUI: true,
		ui: {
			select: (nextTitle: string, nextLabels: readonly string[], options?: { initialIndex?: number }) => {
				title = nextTitle;
				labels = nextLabels;
				const index = pickedIndex === "enter" ? (options?.initialIndex ?? 0) : pickedIndex;
				return Promise.resolve(index === undefined ? undefined : nextLabels[index]);
			},
			notify: (message: string) => {
				notified.push(message);
			},
			setStatus: (_key: string, value: string) => {
				statuses.push(value);
			},
			editor: () => Promise.resolve(),
		},
	} as unknown as ExtensionContext;
	let currentIndex = 0;
	const models = {
		mode: "native",
		list: () => choices,
		current: () => choices[currentIndex],
		activeModel: () => undefined,
		select: (key: string, level?: string) => {
			selected.push(level === undefined ? key : `${key}:${level}`);
			const index = choices.findIndex(choice => choice.key === key);
			if (index >= 0) currentIndex = index;
			return Promise.resolve();
		},
	};
	const state = {
		cwd: "/fixture/workspace",
		light: false,
		preset: undefined,
		policy: { mode: "execution", approvalMode: "manual", grantCount: 0 },
		resources: { entries: [], instructions: [], skills: [] },
		models,
	} as unknown as RunState;
	return {
		state,
		ctx,
		selected,
		notified,
		statuses,
		title: () => title,
		labels: () => labels,
	};
}

const choices: ModelChoice[] = [
	{
		key: "opencode-go/deepseek-v4.1-flash",
		label: "DeepSeek V4.1 Flash",
		provider: "opencode-go",
		id: "deepseek-v4.1-flash",
		configured: true,
	},
	{
		key: "deepseek/deepseek-v4-flash",
		label: "deepseek/deepseek-v4-flash",
		provider: "deepseek",
		id: "deepseek-v4-flash",
		configured: true,
	},
];

test("/model without arguments opens a selector and switches only the session model", async () => {
	const h = harness(choices, 1);
	await selectModel(h.state, h.ctx, "");
	expect(h.labels()).toHaveLength(2);
	expect(h.labels()[0]).toContain("opencode-go/deepseek-v4.1-flash");
	expect(h.title()).toContain("当前 opencode-go/deepseek-v4.1-flash");
	expect(h.selected).toEqual(["deepseek/deepseek-v4-flash"]);
	expect(h.notified.join(" ")).toContain("deepseek/deepseek-v4-flash");
	expect(h.notified.join(" ")).toContain("临时授权");
	expect(h.notified.join(" ")).toContain("操作许可");
	expect(h.notified.join(" ")).not.toContain("旧会话授权已清除");
	expect(h.statuses.length).toBe(1);
	expect(h.statuses[0]).toContain("工具 0 · 临时 0 · 许可 0");
});

test("/model selecting the active model reports it without switching", async () => {
	const h = harness(choices, 0);
	await selectModel(h.state, h.ctx, "");
	expect(h.selected).toEqual([]);
	expect(h.notified.join(" ")).toContain("当前模型");
});

test("Enter when reopening /model after a switch keeps the active connection and saved default", async () => {
	const h = harness(choices, "enter");
	await selectModel(h.state, h.ctx, "deepseek/deepseek-v4-flash");
	await selectModel(h.state, h.ctx, "");
	expect(h.selected).toEqual(["deepseek/deepseek-v4-flash"]);
	expect(h.state.models?.current().key).toBe("deepseek/deepseek-v4-flash");
});

test("/model with an explicit key keeps the direct switch path", async () => {
	const h = harness(choices);
	await selectModel(h.state, h.ctx, "deepseek/deepseek-v4-flash");
	expect(h.selected).toEqual(["deepseek/deepseek-v4-flash"]);
});

test("/model without any authenticated model explains how to log in instead of showing an empty picker", async () => {
	const h = harness([]);
	await expect(selectModel(h.state, h.ctx, "")).rejects.toThrow("没有可用模型");
	expect(h.labels()).toEqual([]);
});

test("/model rejects an unknown thinking level", async () => {
	const h = harness(choices);
	await expect(selectModel(h.state, h.ctx, "deepseek/deepseek-v4-flash nope")).rejects.toThrow("用法");
});
