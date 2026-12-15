import * as path from "node:path";
import { expect, test } from "bun:test";
import { ProductActions } from "../src/control/actions";
import { RuntimeActivityTracker } from "../src/gui/runtime-activity";
import type { SideChatService } from "../src/gui/sidechat";
import { WorkerRuntime } from "../src/gui/worker";
import { openHost } from "../src/runtime/host";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

test(
	"GUI goal resume admits one continuation on idle, refuses plan/budget, and never resubmits on repeat",
	async () => {
		const f = await fixture();
		const keyBefore = process.env.PRODUCT_TEST_KEY;
		try {
			await using cleanup = new AsyncDisposableStack();
			process.env.PRODUCT_TEST_KEY = "local-fixture-key";
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			f.respond(() => ({ text: "GOAL_STEP_OK" }));
			const host = await openHost({ home: f.home, cwd: f.cwd });
			cleanup.defer(() => host.dispose());
			const scope = {
				kind: "runtime" as const,
				projectId: "goal-project",
				presetId: host.state.preset?.id ?? "legacy",
				sessionId: host.state.sessionId,
				generation: 1,
			};
			const runtime = new WorkerRuntime(
				host,
				() => scope,
				new ProductActions(host.state, host.session),
				{} as unknown as SideChatService,
				new RuntimeActivityTracker(),
				() => undefined,
			);
			const pauseGoal = async (tokenBudget?: number) => {
				const active = await host.session.goalRuntime.createGoal({
					objective: "FINISH_THE_LONG_GOAL",
					...(tokenBudget === undefined ? {} : { tokenBudget }),
				});
				host.session.setGoalModeState(active);
				await host.session.goalRuntime.pauseGoal();
			};

			// Plan mode set through the runtime: refuse without mutating mode or
			// goal state and without a request.
			await pauseGoal();
			runtime.setPlan(true);
			expect(host.state.policy.mode).toBe("plan");
			await expect(runtime.resumeGoal()).rejects.toThrow("计划模式");
			expect(host.state.policy.mode).toBe("plan");
			expect(host.session.getGoalModeState()?.goal.status).toBe("paused");
			expect(f.requests).toHaveLength(0);
			runtime.setPlan(false);
			host.state.policy.mode = "plan";
			await expect(runtime.resumeGoal()).rejects.toThrow("计划模式");
			expect(host.state.policy.mode).toBe("plan");
			host.state.policy.mode = "execute";
			await host.session.goalRuntime.dropGoal();

			// Budget exhausted (paused with used >= budget): refuse and keep the
			// paused goal untouched.
			await pauseGoal(100);
			const paused = host.session.getGoalModeState()!;
			host.session.setGoalModeState({
				...paused,
				goal: { ...paused.goal, tokensUsed: 100 },
			});
			await expect(runtime.resumeGoal()).rejects.toThrow("预算");
			expect(host.session.getGoalModeState()?.goal.status).toBe("paused");
			expect(host.session.getGoalModeState()?.goal.tokensUsed).toBe(100);
			expect(f.requests).toHaveLength(0);
			await host.session.goalRuntime.dropGoal();

			// Explicit budget-limited status: same refusal, status unchanged.
			await pauseGoal(100);
			const limited = host.session.getGoalModeState()!;
			host.session.setGoalModeState({
				...limited,
				enabled: true,
				goal: { ...limited.goal, status: "budget-limited", tokensUsed: 100 },
			});
			await expect(runtime.resumeGoal()).rejects.toThrow("预算");
			expect(host.session.getGoalModeState()?.goal.status).toBe("budget-limited");
			expect(f.requests).toHaveLength(0);
			await host.session.goalRuntime.dropGoal();

			// Dispatch failure: reason preserved, goal rolled back to paused, and
			// the rollback outcome is visible in the thrown error.
			await pauseGoal();
			const session = host.session as unknown as {
				promptCustomMessage: typeof host.session.promptCustomMessage;
			};
			const originalPrompt = host.session.promptCustomMessage.bind(host.session);
			session.promptCustomMessage = async () => {
				throw new Error("STUB_DISPATCH_REFUSED");
			};
			try {
				let failure: unknown;
				try {
					await runtime.resumeGoal();
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(Error);
				expect((failure as Error).message).toContain("STUB_DISPATCH_REFUSED");
				expect((failure as Error).message).toMatch(/恢复.*暂停/);
				expect(host.session.getGoalModeState()?.goal.status).toBe("paused");
				expect(f.requests).toHaveLength(0);
			} finally {
				session.promptCustomMessage = originalPrompt;
			}
			await host.session.goalRuntime.dropGoal();

			// Idle with concurrent double-click: exactly one continuation turn
			// reaches the model, and the other click is rejected.
			await pauseGoal();
			const before = f.requests.length;
			const [first, second] = await Promise.allSettled([runtime.resumeGoal(), runtime.resumeGoal()]);
			expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
			const rejected = first.status === "rejected" ? first : second;
			if (rejected.status === "rejected") expect(String(rejected.reason)).toContain("正在继续");
			for (let n = 0; n < 300 && f.requests.length <= before; n++) await Bun.sleep(10);
			expect(f.requests).toHaveLength(before + 1);
			expect(JSON.stringify(f.requests[before]!.messages)).toContain("FINISH_THE_LONG_GOAL");
			expect(host.session.getGoalModeState()?.goal.status).toBe("active");
			await host.session.waitForIdle();

			// Repeat click while active and after settling must neither resubmit nor
			// start another model request.
			await expect(runtime.resumeGoal()).rejects.toThrow("已在运行");
			await Bun.sleep(100);
			expect(f.requests).toHaveLength(before + 1);
		} finally {
			if (keyBefore === undefined) delete process.env.PRODUCT_TEST_KEY;
			else process.env.PRODUCT_TEST_KEY = keyBefore;
			await f.close();
		}
	},
	HOST_TEST_TIMEOUT,
);
