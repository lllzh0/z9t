import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { ProductActions } from "../src/control/actions";
import type { ProductNotice } from "../src/control/interactions";
import { type ChatWorkOutcome, ChatWorkQueue } from "../src/gui/chat-work";
import { RuntimeActivityTracker } from "../src/gui/runtime-activity";
import { SideChatService, type SideChatSession } from "../src/gui/sidechat";
import { WorkerRuntime } from "../src/gui/worker";
import { openHost, type Host } from "../src/runtime/host";
import { splitAnswer, type UiMode } from "@z9t/workflow-ui-protocol";
import { fixture, HOST_TEST_TIMEOUT, type WireRequest } from "./helpers";
import { expectAutoPolicy, POLICY_HEADING, policySection, systemPromptText, textParts } from "./intelligent-ui-policy";

const QUESTION = "普通问题";

function sliderCatalogRows(instructions: string): string[] {
	return instructions.split("\n").filter(line => {
		const fields = new Set(line.match(/\w+/gu));
		return ["slider", "bind", "min", "max"].every(field => fields.has(field));
	});
}

interface PromptResult {
	system: string;
	user: string;
	userContent: string;
	answerUi: UiMode | undefined;
	suppressed: boolean;
}

interface FixtureOptions {
	workbench?: boolean;
	answerUi?: UiMode;
	configAnswerUi?: UiMode;
	reply?: string | { status: number; message: string };
	notices?: ProductNotice[];
}

async function withHost<T>(
	options: FixtureOptions,
	run: (host: Host, requests: WireRequest[]) => Promise<T>,
): Promise<T> {
	const f = await fixture();
	const previous = process.env.PRODUCT_TEST_KEY;
	process.env.PRODUCT_TEST_KEY = "local-fixture-key";
	try {
		if (options.configAnswerUi) f.config.workbench = { answerUi: options.configAnswerUi };
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const reply = options.reply ?? "PLAIN_OK";
		if (typeof reply === "string") f.respond(() => ({ text: reply }));
		else f.failModel(reply.status, reply.message);
		const host = await openHost({
			home: f.home,
			cwd: f.cwd,
			...(options.workbench
				? {
						ui: {
							async askQuestion() {
								return { status: "cancelled" as const, reason: "unavailable" as const };
							},
							notify(notice: ProductNotice) {
								options.notices?.push(notice);
							},
						},
					}
				: {}),
			...(options.answerUi ? { answerUi: options.answerUi } : {}),
		});
		try {
			return await run(host, f.requests);
		} finally {
			await host.dispose();
		}
	} finally {
		if (previous === undefined) delete process.env.PRODUCT_TEST_KEY;
		else process.env.PRODUCT_TEST_KEY = previous;
		await f.close();
	}
}

async function ask(host: Host, requests: WireRequest[]): Promise<PromptResult> {
	const mark = requests.length;
	await host.session.prompt(QUESTION);
	await host.session.waitForIdle();
	const current = requests.slice(mark);
	expect(current).toHaveLength(1);
	const request = current[0]!;
	const user = textParts(request.messages.findLast(message => message.role === "user")?.content);
	return {
		system: systemPromptText(request),
		user: user.at(-1) ?? "",
		userContent: user.join(""),
		answerUi: host.state.answerUi,
		suppressed: host.state.answerUiSuppressed === true,
	};
}

function promptOnFreshHost(options: FixtureOptions): Promise<PromptResult> {
	return withHost(options, ask);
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
		expectAutoPolicy(auto.system);
		expect(richPolicy).toContain("回答展示策略（rich）");
		expect(plainPolicy).toContain("回答展示策略（plain）");
		expect(richPolicy).toContain("优先使用卡片");
		expect(richPolicy).toMatch(/允许.*简单回答.*Markdown/u);
		expect(richPolicy).not.toMatch(/仅在.*比较.*趋势.*试算/u);

		// Plain is only Markdown and never sends the card catalog.
		expect(plainPolicy).toContain("纯文本");
		expect(plainPolicy).toContain("只使用普通 Markdown");
		expect(plainPolicy).toMatch(/不要输出.*z9t-ui/u);
		expect(plain.system).not.toContain("```z9t-ui");
		expect(sliderCatalogRows(plain.system)).toHaveLength(0);

		// A model following either card policy gets a parseable, interactive example
		// and instructions for keeping protocol lessons literal.
		for (const system of [auto.system, rich.system]) {
			expect(system).toMatch(/讲解.*协议.*四(?:个)?反引号/u);
			const samples = splitAnswer(system, { streaming: false, truncated: false, shownOffset: 0 }).filter(
				block => block.kind === "card",
			);
			expect(samples).toHaveLength(1);
			const { card, start } = samples[0]!;
			const instructions = system.slice(0, start).trimEnd();
			const sliders = sliderCatalogRows(instructions);
			expect(sliders).toHaveLength(1);
			// Scope the disclosure to the example following the catalog, not the general policy.
			expect(instructions.slice(instructions.lastIndexOf(sliders[0]!))).toContain("模拟数据");
			if (card.type !== "stack") throw new Error("missing interactive example");
			expect(card.children.some(child => child.type === "slider")).toBe(true);
			expect(card.children.some(child => child.type === "metric" && typeof child.value === "object")).toBe(true);
		}
	},
	HOST_TEST_TIMEOUT,
);

test(
	"config defaults and explicit overrides apply to the workbench and stay out of terminal requests",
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

		const terminal = await promptOnFreshHost({});
		expect(terminal.answerUi).toBeUndefined();
		expect(terminal.system).not.toContain(POLICY_HEADING);
		expect(terminal.system).not.toContain("z9t-ui");
	},
	HOST_TEST_TIMEOUT,
);

test(
	"the same suppression can be retried after a refresh error, then the original policy is restored",
	() =>
		withHost({ workbench: true }, async (host, requests) => {
			const active = await ask(host, requests);
			const refresh = spyOn(host.session, "refreshBaseSystemPrompt").mockRejectedValueOnce(
				new Error("refresh failed"),
			);
			try {
				await expect(host.setAnswerUiSuppressed(true)).rejects.toThrow("refresh failed");
				expect(host.state.answerUiSuppressed).not.toBe(true);
			} finally {
				refresh.mockRestore();
			}
			await host.setAnswerUiSuppressed(true);
			const hidden = await ask(host, requests);
			expect(hidden.suppressed).toBe(true);
			expect(hidden.system).not.toContain(POLICY_HEADING);
			expect(hidden.system).not.toContain("z9t-ui");
			await host.setAnswerUiSuppressed(false);
			const restored = await ask(host, requests);
			expect(restored.suppressed).toBe(false);
			expect(policySection(active.system)).toContain("auto");
			expect(policySection(restored.system)).toBe(policySection(active.system));
		}),
	HOST_TEST_TIMEOUT,
);

function dispatchFixture(host: Host) {
	const scope = {
		kind: "runtime" as const,
		projectId: "local",
		presetId: host.state.preset?.id ?? "legacy",
		sessionId: host.state.sessionId,
		generation: 1,
	};
	const runtime = new WorkerRuntime(
		host,
		() => scope,
		new ProductActions(host.state, host.session),
		new SideChatService({
			session: host.session as unknown as SideChatSession,
			scope: () => scope,
			dir: host.state.home,
		}),
		new RuntimeActivityTracker(),
		() => undefined,
	);
	const assignment = {
		scope: { ...scope },
		mode: host.state.policy.mode,
		approvalMode: "manual",
		channelId: "local",
		task: "后台处理",
	} as const;
	let starts = 0;
	const run = () =>
		runtime.runChatWork({
			...assignment,
			id: Bun.randomUUIDv7(),
			onStarted() {
				starts++;
			},
		});
	const delivery = async () => {
		let outcome: ChatWorkOutcome | undefined;
		const queue = new ChatWorkQueue({
			dir: host.state.home,
			scope: () => scope,
			run: async input => {
				outcome = await runtime.runChatWork(input);
				return outcome;
			},
		});
		const { id } = await queue.enqueue(assignment);
		const deadline = Date.now() + HOST_TEST_TIMEOUT / 2;
		while (Date.now() < deadline) {
			const item = (await queue.list(scope, assignment.channelId)).find(work => work.id === id);
			if (item && item.status !== "queued" && item.status !== "running") {
				// A thrown cleanup error would be converted to "failed" by the queue.
				expect(outcome?.status).toBe(item.status);
				return item;
			}
			await Bun.sleep(10);
		}
		throw new Error("Timed out waiting for the background receipt");
	};
	return { runtime, scope, run, delivery, starts: () => starts };
}

async function checkMainTurn(runtime: WorkerRuntime, host: Host, requests: WireRequest[]) {
	expect(runtime.status()).toBe("idle");
	const mark = requests.length;
	const receipt = await runtime.submit("请解释 ## 回答展示策略（auto） 与 ```z9t-ui。");
	expect(receipt.admitted, receipt.error).toBe(true);
	await host.session.waitForIdle();
	expect(requests).toHaveLength(mark + 1);
	expectAutoPolicy(systemPromptText(requests[mark]!));
}

for (const phase of ["preparation", "restoration", "failed restoration"] as const) {
	test(
		`stop during ${phase} keeps the dispatch interrupted after the refresh settles`,
		() =>
			withHost({ workbench: true }, async (host, requests) => {
				const { runtime, scope, run, delivery, starts } = dispatchFixture(host);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const original = host.session.refreshBaseSystemPrompt.bind(host.session);
				const refresh = spyOn(host.session, "refreshBaseSystemPrompt").mockImplementation(async commit => {
					if ((phase === "preparation") === (host.state.answerUiSuppressed === true)) {
						entered.resolve();
						await release.promise;
						if (phase === "failed restoration") throw new Error("cannot restore");
					}
					await original(commit);
				});
				try {
					const pending = phase === "failed restoration" ? delivery() : run();
					await entered.promise;
					await runtime.stop(scope);
					release.resolve();
					const result = await pending;
					const count = phase === "preparation" ? 0 : 1;
					expect(requests).toHaveLength(count);
					if (phase !== "failed restoration") expect(starts()).toBe(count);
					expect(result.status).toBe("interrupted");
					if (!count) expect(host.state.policy.userTask).not.toBe("后台处理");
				} finally {
					release.resolve();
					refresh.mockRestore();
				}
				await checkMainTurn(runtime, host, requests);
			}),
		HOST_TEST_TIMEOUT,
	);
}

test(
	"failed suppression keeps the previous approval task and never dispatches work",
	() =>
		withHost({ workbench: true }, async (host, requests) => {
			const { runtime, run, starts } = dispatchFixture(host);
			host.state.policy.setUserTask("原任务");
			const refresh = spyOn(host.session, "refreshBaseSystemPrompt").mockRejectedValueOnce(
				new Error("cannot suppress"),
			);
			try {
				await expect(run()).rejects.toThrow("cannot suppress");
				expect(requests).toHaveLength(0);
				expect(starts()).toBe(0);
				expect(host.state.policy.userTask).toBe("原任务");
			} finally {
				refresh.mockRestore();
			}
			await checkMainTurn(runtime, host, requests);
		}),
	HOST_TEST_TIMEOUT,
);

function failPromptRestore(host: Host) {
	const original = host.session.refreshBaseSystemPrompt.bind(host.session);
	return spyOn(host.session, "refreshBaseSystemPrompt").mockImplementation(async commit => {
		if (!host.state.answerUiSuppressed) throw new Error("cannot restore");
		await original(commit);
	});
}

test(
	"a failed restore preserves the completed queue receipt and blocks unsafe requests until recovery",
	async () => {
		const notices: ProductNotice[] = [];
		await withHost({ workbench: true, reply: "聊天回执：已处理\n工作详情", notices }, async (host, requests) => {
			const { runtime, delivery } = dispatchFixture(host);
			const refresh = failPromptRestore(host);
			const subscribe = host.session.subscribe.bind(host.session);
			let active = 0;
			const subscriptions = spyOn(host.session, "subscribe").mockImplementation(listener => {
				const off = subscribe(listener);
				active++;
				return () => {
					off();
					active--;
				};
			});
			try {
				expect(await delivery()).toMatchObject({ status: "completed", replyText: "已处理" });
				expect(notices).toContainEqual({
					level: "error",
					message: expect.stringMatching(/恢复.*回答展示策略.*重/u),
				});
				expect(requests).toHaveLength(1);
				expect(systemPromptText(requests[0]!)).not.toContain(POLICY_HEADING);
				expect(active).toBe(0);
				expect(runtime.status()).toBe("idle");
				await expect(host.session.prompt("绕过工作台的直接请求")).rejects.toThrow("未发送");
				expect((await runtime.submit("恢复仍失败")).admitted).toBe(false);
				expect(requests).toHaveLength(1);
			} finally {
				subscriptions.mockRestore();
				refresh.mockRestore();
			}
			await checkMainTurn(runtime, host, requests);
		});
	},
	HOST_TEST_TIMEOUT,
);

test(
	"a failed model request returns a failed dispatch even when restoring the prompt also fails",
	() =>
		withHost({ workbench: true, reply: { status: 401, message: "fixture failed" } }, async (host, requests) => {
			const { delivery } = dispatchFixture(host);
			const refresh = failPromptRestore(host);
			try {
				expect((await delivery()).status).toBe("failed");
				expect(requests).toHaveLength(1);
				expect(host.state.answerUiRestorePending).toBe(true);
			} finally {
				refresh.mockRestore();
			}
		}),
	HOST_TEST_TIMEOUT,
);

test(
	"stopping while the main prompt is being repaired keeps the draft out of the next turn",
	() =>
		withHost({ workbench: true }, async (host, requests) => {
			const { runtime, scope } = dispatchFixture(host);
			await host.setAnswerUiSuppressed(true);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const original = host.session.refreshBaseSystemPrompt.bind(host.session);
			const refresh = spyOn(host.session, "refreshBaseSystemPrompt")
				.mockRejectedValueOnce(new Error("restore error"))
				.mockImplementationOnce(async commit => {
					entered.resolve();
					await release.promise;
					await original(commit);
				});
			try {
				await expect(host.setAnswerUiSuppressed(false)).rejects.toThrow("restore error");
				const pending = runtime.submit("停止后不能发送");
				await entered.promise;
				await runtime.stop(scope);
				release.resolve();
				expect((await pending).admitted).toBe(false);
				expect(requests).toHaveLength(0);
			} finally {
				release.resolve();
				refresh.mockRestore();
			}
			await checkMainTurn(runtime, host, requests);
			expect(JSON.stringify(requests[0]!.messages)).not.toContain("停止后不能发送");
		}),
	HOST_TEST_TIMEOUT,
);

test(
	"stopping while dispatch waits for an admitted main submission also withdraws the waiting work",
	() =>
		withHost({ workbench: true }, async (host, requests) => {
			const { runtime, scope, run, starts } = dispatchFixture(host);
			const main = host.session.prompt("普通任务");
			expect(host.session.hasAdmittedSubmission).toBe(true);
			const pending = run();
			await runtime.stop(scope);
			await main;
			expect((await pending).status).toBe("interrupted");
			expect(starts()).toBe(0);
			expect(JSON.stringify(requests)).not.toContain("后台处理");
		}),
	HOST_TEST_TIMEOUT,
);

for (const change of ["session", "approval"] as const) {
	test(
		`changing ${change} during refresh prevents dispatch under stale approval`,
		() =>
			withHost({ workbench: true }, async (host, requests) => {
				const { runtime, scope, run, starts } = dispatchFixture(host);
				const original = host.session.refreshBaseSystemPrompt.bind(host.session);
				const refresh = spyOn(host.session, "refreshBaseSystemPrompt").mockImplementationOnce(async commit => {
					await original(commit);
					if (change === "session") scope.generation++;
					else host.state.policy.setApprovalMode("auto");
				});
				try {
					const outcome = await run();
					expect(outcome.status).toBe(change === "session" ? "interrupted" : "failed");
					expect(starts()).toBe(0);
					expect(requests).toHaveLength(0);
				} finally {
					refresh.mockRestore();
				}
				await checkMainTurn(runtime, host, requests);
			}),
		HOST_TEST_TIMEOUT,
	);
}
