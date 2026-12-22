import { expect, test } from "bun:test";
import * as path from "node:path";
import { openHost } from "../src/runtime/host";
import type { UiMode } from "@z9t/workflow-ui-protocol";
import { fixture, HOST_TEST_TIMEOUT, type WireRequest } from "./helpers";

const QUESTION = "普通问题";
const POLICY_HEADING = "## 回答展示策略";

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(part =>
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
				? (part as { text: string }).text
				: "",
		)
		.join("");
}

function latestUserMessage(request: WireRequest): { role: string; content: unknown } | undefined {
	return request.messages.findLast(message => message.role === "user");
}

function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const texts = content
		.filter(
			(part): part is { type: "text"; text: string } =>
				!!part &&
				typeof part === "object" &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map(part => part.text);
	return texts.at(-1) ?? "";
}

function systemPromptText(request: WireRequest): string {
	return contentText(request.messages.find(message => message.role === "system")?.content);
}

/** The mode-specific rules only; catalog, example, time and request ids are excluded. */
function policySection(system: string): string {
	const start = system.indexOf(POLICY_HEADING);
	if (start < 0) return "";
	const section = system.slice(start);
	const nextHeading = section.slice(POLICY_HEADING.length).search(/\n## /u);
	return (nextHeading < 0 ? section : section.slice(0, POLICY_HEADING.length + nextHeading)).trim();
}

function occurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

interface PromptResult {
	system: string;
	user: string;
	userContent: string;
	answerUi: UiMode | undefined;
	suppressed: boolean;
}

async function promptOnFreshHost(options: {
	workbench?: boolean;
	answerUi?: UiMode;
	configAnswerUi?: UiMode;
	suppress?: boolean;
}): Promise<PromptResult> {
	const f = await fixture();
	const previous = process.env.PRODUCT_TEST_KEY;
	process.env.PRODUCT_TEST_KEY = "local-fixture-key";
	try {
		if (options.configAnswerUi) f.config.workbench = { answerUi: options.configAnswerUi };
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.respond(() => ({ text: "PLAIN_OK" }));
		const host = await openHost({
			home: f.home,
			cwd: f.cwd,
			...(options.workbench
				? {
						ui: {
							async askQuestion() {
								return { status: "cancelled" as const, reason: "unavailable" as const };
							},
							notify() {},
						},
					}
				: {}),
			...(options.answerUi ? { answerUi: options.answerUi } : {}),
		});
		try {
			if (options.suppress) await host.setAnswerUiSuppressed(true);
			await host.session.prompt(QUESTION);
			await host.session.waitForIdle();
			const request = f.requests.findLast(candidate => userText(latestUserMessage(candidate)?.content).trim() === QUESTION);
			if (!request) throw new Error("模型请求中找不到本次用户问题");
			return {
				system: systemPromptText(request),
				user: userText(latestUserMessage(request)?.content),
				userContent: contentText(latestUserMessage(request)?.content),
				answerUi: host.state.answerUi,
				suppressed: host.state.answerUiSuppressed === true,
			};
		} finally {
			await host.dispose();
		}
	} finally {
		if (previous === undefined) delete process.env.PRODUCT_TEST_KEY;
		else process.env.PRODUCT_TEST_KEY = previous;
		await f.close();
	}
}

test(
	"actual model requests carry distinct plain, auto and rich card policies without touching user text",
	async () => {
		const auto = await promptOnFreshHost({ workbench: true, answerUi: "auto" });
		const rich = await promptOnFreshHost({ workbench: true, answerUi: "rich" });
		const plain = await promptOnFreshHost({ workbench: true, answerUi: "plain" });

		for (const [mode, result] of [
			["auto", auto],
			["rich", rich],
			["plain", plain],
		] as const) {
			expect(result.answerUi).toBe(mode);
			expect(result.user.trim()).toBe(QUESTION);
			expect(result.userContent).not.toContain("z9t-ui");
			expect(result.userContent).not.toContain(POLICY_HEADING);
		}

		const autoPolicy = policySection(auto.system);
		const richPolicy = policySection(rich.system);
		const plainPolicy = policySection(plain.system);

		// All three modes share the no-fabrication rule. Auto and rich must not
		// collapse to the same policy block.
		for (const policy of [autoPolicy, richPolicy, plainPolicy]) {
			expect(policy).toContain("回答展示策略");
			expect(policy).toContain("不要编造数据");
		}
		expect(autoPolicy).toContain("回答展示策略（auto）");
		expect(richPolicy).toContain("回答展示策略（rich）");
		expect(plainPolicy).toContain("回答展示策略（plain）");
		expect(autoPolicy).not.toBe(richPolicy);
		expect(autoPolicy).toContain("仅在比较、查看趋势或试算参数能明显降低理解成本时");
		expect(autoPolicy).toContain("默认使用普通 Markdown");
		expect(autoPolicy).not.toContain("优先使用卡片");
		expect(richPolicy).toContain("优先使用卡片");
		expect(richPolicy).toContain("仍允许简单回答直接用普通 Markdown");
		expect(richPolicy).toContain("不能为了画卡片虚构数据");
		expect(richPolicy).not.toContain("明显降低理解成本时");

		// Plain is only Markdown and never sends the card catalog.
		expect(plainPolicy).toContain("纯文本");
		expect(plainPolicy).toContain("只使用普通 Markdown");
		expect(plain.system).not.toContain("组件与字段");
		expect(plain.system).not.toContain("```z9t-ui");
		expect(plain.system).not.toContain("每月请求次数");
		expect(plain.system).not.toContain("智能回答卡片（z9t-ui v1）");

		// Auto and rich share one copy of the catalog and example.
		for (const system of [auto.system, rich.system]) {
			expect(occurrences(system, "组件与字段")).toBe(1);
			expect(occurrences(system, "示例（模拟数据）")).toBe(1);
			expect(occurrences(system, "```z9t-ui")).toBe(1);
			expect(system).toContain("slider：");
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"config defaults, explicit overrides, terminal hosts and background suppression shape actual system prompts",
	async () => {
		const richFromConfig = await promptOnFreshHost({ workbench: true, configAnswerUi: "rich" });
		expect(richFromConfig.answerUi).toBe("rich");
		expect(policySection(richFromConfig.system)).toContain("回答展示策略（rich）");
		expect(policySection(richFromConfig.system)).toContain("优先使用卡片");

		const overridden = await promptOnFreshHost({
			workbench: true,
			configAnswerUi: "rich",
			answerUi: "auto",
		});
		expect(overridden.answerUi).toBe("auto");
		expect(policySection(overridden.system)).toContain("回答展示策略（auto）");
		expect(policySection(overridden.system)).not.toContain("优先使用卡片");

		const legacy = await promptOnFreshHost({ workbench: true });
		expect(legacy.answerUi).toBe("auto");
		expect(policySection(legacy.system)).toContain("回答展示策略（auto）");

		const suppressed = await promptOnFreshHost({ workbench: true, answerUi: "auto", suppress: true });
		expect(suppressed.answerUi).toBe("auto");
		expect(suppressed.suppressed).toBe(true);
		expect(suppressed.system).not.toContain(POLICY_HEADING);
		expect(suppressed.system).not.toContain("z9t-ui");
		expect(suppressed.system).not.toContain("组件与字段");

		const terminal = await promptOnFreshHost({});
		expect(terminal.answerUi).toBeUndefined();
		expect(terminal.system).not.toContain(POLICY_HEADING);
		expect(terminal.system).not.toContain("z9t-ui");
		expect(terminal.system).not.toContain("组件与字段");
	},
	HOST_TEST_TIMEOUT,
);

test(
	"background dispatch suppression hides the card policy only for that turn and restores it afterwards",
	async () => {
		const f = await fixture();
		const previous = process.env.PRODUCT_TEST_KEY;
		process.env.PRODUCT_TEST_KEY = "local-fixture-key";
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			f.respond(() => ({ text: "LOCAL_OK" }));
			const host = await openHost({
				home: f.home,
				cwd: f.cwd,
				answerUi: "auto",
				ui: {
					async askQuestion() {
						return { status: "cancelled" as const, reason: "unavailable" as const };
					},
					notify() {},
				},
			});
			try {
				const ask = async (): Promise<PromptResult> => {
					const mark = f.requests.length;
					await host.session.prompt(QUESTION);
					await host.session.waitForIdle();
					const request = f.requests
						.slice(mark)
						.findLast(candidate => userText(latestUserMessage(candidate)?.content).trim() === QUESTION);
					if (!request) throw new Error("模型请求中找不到本次用户问题");
					return {
						system: systemPromptText(request),
						user: userText(latestUserMessage(request)?.content),
						userContent: contentText(latestUserMessage(request)?.content),
						answerUi: host.state.answerUi,
						suppressed: host.state.answerUiSuppressed === true,
					};
				};

				const active = await ask();
				expect(active.user.trim()).toBe(QUESTION);
				expect(policySection(active.system)).toContain("回答展示策略（auto）");

				await host.setAnswerUiSuppressed(true);
				const hidden = await ask();
				expect(hidden.user.trim()).toBe(QUESTION);
				expect(hidden.suppressed).toBe(true);
				expect(hidden.system).not.toContain(POLICY_HEADING);
				expect(hidden.system).not.toContain("z9t-ui");
				expect(hidden.system).not.toContain("组件与字段");

				await host.setAnswerUiSuppressed(false);
				const restored = await ask();
				expect(restored.user.trim()).toBe(QUESTION);
				expect(restored.suppressed).toBe(false);
				expect(restored.answerUi).toBe("auto");
				expect(policySection(restored.system)).toBe(policySection(active.system));
			} finally {
				await host.dispose();
			}
		} finally {
			if (previous === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = previous;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
