import { expect, test } from "bun:test";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { defaultEditorTheme } from "../../tui/test/test-themes";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { Policy } from "../src/policy/policy";
import type { RunState } from "../src/runtime/state";
import { productExtension } from "../src/tui/extension";

type SkillScenario = "approve" | "deny" | "timeout" | "load-failure" | "set-skills-failure" | "no-access";

interface Harness {
	result: { handled?: boolean; restoreText?: string; text?: string } | undefined;
	policy: Policy;
	grantsBefore: number;
	prepareCalls: string[];
	applied: unknown[];
	notices: string[];
	released: number;
	/** Run the input handler again with the same fixture. */
	submit(text: string): Promise<Harness["result"]>;
	/** Deliver an extension `message_start`, as the real session does. */
	messageStart(message: Record<string, unknown>): void;
	/** Deliver a session lifecycle event used for pending-task cleanup. */
	emitSession(name: "session_switch" | "session_shutdown"): void;
}

/** Build the custom message the native skill dispatcher emits after admission. */
function skillMessage(name: string, args: string): Record<string, unknown> {
	return {
		role: "custom",
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content: "expanded skill body",
		display: true,
		attribution: "user",
		details: { name, args, path: `/skills/${name}/SKILL.md`, lineCount: 1 },
	};
}

/**
 * Registers the product extension against a minimal state and runs the real
 * input handler for `$replace ...`. The temporary skill authorization can
 * succeed, be denied, time out, or fail to load; only a matching skill
 * `message_start` — the native dispatcher's admission — may switch the task.
 */
async function skillFixture(scenario: SkillScenario) {
	const policy = new Policy(process.cwd(), { readRoots: [], writeRoots: [], allowNetwork: false });
	policy.setUserTask("保留原文件");
	policy.setApprover(async () => "session");
	await policy.authorize({ tool: "bash", kind: "execute", target: "fixture-command" });
	const grantsBefore = policy.grantCount;
	if (grantsBefore !== 1) throw new Error("Expected one pre-existing grant");

	const prepareCalls: string[] = [];
	const applied: unknown[] = [];
	let released = 0;
	const skill = {
		name: "replace",
		description: "替换旧文件",
		filePath: "/skills/replace/SKILL.md",
		baseDir: "/skills/replace",
		source: "fixture",
	};
	const skillAccess = {
		list() {
			return [
				{
					name: "replace",
					path: skill.filePath,
					description: skill.description,
					baseDir: skill.baseDir,
					hash: "fixture-hash",
					enabled: false,
					temporary: false,
				},
			];
		},
		async prepareInvocation(name: string, args: string) {
			prepareCalls.push(`${name}:${args}`);
			if (scenario === "deny") throw new Error("技能申请被拒绝；未获得临时加载权限。");
			if (scenario === "timeout") throw new Error("技能申请超时；未获得临时加载权限。");
			if (scenario === "load-failure") throw new Error("技能正文加载失败");
			return {
				skill: { ...skill },
				releaseOnce: () => {
					released++;
				},
			};
		},
		effectiveSkills() {
			return [{ ...skill }];
		},
		async close() {},
	};
	const state = {
		home: "/tmp/z9t-skill-authorization",
		cwd: process.cwd(),
		resources: { skills: [] },
		...(scenario === "no-access" ? {} : { skillAccess }),
		policy,
		snapshotWritable: false,
		mcp: { async close() {} },
		jobs: { async close() {} },
	} as unknown as RunState;

	const session = {
		async setSkills(skills: unknown) {
			if (scenario === "set-skills-failure") throw new Error("技能目录加载失败");
			applied.push(skills);
		},
	} as unknown as AgentSession;

	const factory = productExtension(
		state,
		undefined,
		async () => {},
		() => session,
	);
	return {
		factory,
		policy,
		grantsBefore,
		prepareCalls,
		applied,
		skill,
		get released() {
			return released;
		},
	};
}

async function runSkillInput(scenario: SkillScenario): Promise<Harness> {
	const fixture = await skillFixture(scenario);
	const { policy, grantsBefore, prepareCalls, applied } = fixture;
	let input: ((event: { text: string; source: string }, ctx: ExtensionContext) => Promise<unknown>) | undefined;
	const messageStartHandlers: ((event: { type: "message_start"; message: unknown }) => void)[] = [];
	const sessionHandlers: { session_switch: (() => void)[]; session_shutdown: (() => void)[] } = {
		session_switch: [],
		session_shutdown: [],
	};
	const api = {
		on(name: string, callback: unknown) {
			if (name === "input") input = callback as typeof input;
			if (name === "message_start")
				messageStartHandlers.push(callback as (event: { type: "message_start"; message: unknown }) => void);
			if (name === "session_switch" || name === "session_shutdown")
				sessionHandlers[name].push(callback as () => void);
		},
		registerCommand() {},
	} as unknown as ExtensionAPI;
	await fixture.factory(api);
	if (!input) throw new Error("Input handler was not registered");
	const notices: string[] = [];
	const ctx = {
		ui: {
			notify(message: string) {
				notices.push(message);
			},
		},
		signal: new AbortController().signal,
	} as unknown as ExtensionContext;
	const result = (await input({ source: "interactive", text: "$replace 保留原文件" }, ctx)) as Harness["result"];
	return {
		result,
		policy,
		grantsBefore,
		prepareCalls,
		applied,
		notices,
		get released() {
			return fixture.released;
		},
		async submit(text) {
			return (await input!({ source: "interactive", text }, ctx)) as Harness["result"];
		},
		messageStart(message) {
			for (const handler of messageStartHandlers) handler({ type: "message_start", message });
		},
		emitSession(name) {
			for (const handler of sessionHandlers[name]) handler();
		},
	};
}

test("an admitted temporary skill switches the review basis only at message_start", async () => {
	const run = await runSkillInput("approve");
	expect(run.result).toMatchObject({ text: "/skill:replace 保留原文件" });
	expect(run.prepareCalls).toEqual(["replace:保留原文件"]);
	expect(run.applied).toHaveLength(1);
	// Authorization alone is not admission: the task waits for the dispatched
	// skill message, and its one-shot grant stays available until then.
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.policy.grantCount).toBe(run.grantsBefore);
	expect(run.released).toBe(0);

	run.messageStart(skillMessage("replace", "保留原文件"));
	expect(run.policy.userTask).toBe("$replace 保留原文件");
	// setUserTask clears the previous session grants only on the accepted path.
	expect(run.policy.grantCount).toBe(0);
	expect(run.released).toBe(0);
});

test("a non-matching message_start does not switch the task and a later user prompt releases the grant", async () => {
	const run = await runSkillInput("approve");
	run.messageStart(skillMessage("replace", "different arguments"));
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.released).toBe(0);

	run.messageStart({ role: "user", content: "ordinary prompt", timestamp: Date.now() });
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.released).toBe(1);
});

test("a skill message not attributed to the user does not switch the task", async () => {
	const run = await runSkillInput("approve");
	run.messageStart({ ...skillMessage("replace", "保留原文件"), attribution: "agent" });
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.released).toBe(0);

	run.messageStart(skillMessage("replace", "保留原文件"));
	expect(run.policy.userTask).toBe("$replace 保留原文件");
	expect(run.released).toBe(0);
});

test("session switch and shutdown release a pending one-shot grant without switching", async () => {
	for (const event of ["session_switch", "session_shutdown"] as const) {
		const run = await runSkillInput("approve");
		run.emitSession(event);
		expect(run.released, event).toBe(1);
		run.messageStart(skillMessage("replace", "保留原文件"));
		expect(run.policy.userTask, event).toBe("保留原文件");
		expect(run.released, event).toBe(1);
	}
});

test("a repeated identical invocation supersedes the earlier pending grant", async () => {
	const run = await runSkillInput("approve");
	expect(run.released).toBe(0);
	expect(await run.submit("$replace 保留原文件")).toMatchObject({ text: "/skill:replace 保留原文件" });
	// The earlier unaccepted pending entry is replaced and its grant released;
	// the newer entry is still waiting for its own admission.
	expect(run.released).toBe(1);
	expect(run.policy.userTask).toBe("保留原文件");

	run.messageStart(skillMessage("replace", "保留原文件"));
	expect(run.policy.userTask).toBe("$replace 保留原文件");
	expect(run.released).toBe(1);
});

for (const scenario of ["deny", "timeout", "load-failure"] as const)
	test(`a ${scenario} skill keeps the original task and grants`, async () => {
		const run = await runSkillInput(scenario);
		expect(run.result).toEqual({ handled: true, restoreText: "$replace 保留原文件" });
		expect(run.prepareCalls).toEqual(["replace:保留原文件"]);
		expect(run.applied).toEqual([]);
		expect(run.policy.userTask).toBe("保留原文件");
		expect(run.policy.grantCount).toBe(run.grantsBefore);
		expect(run.released).toBe(0);
		expect(run.notices).toHaveLength(1);
	});

test("a skill that cannot be installed releases its one-shot grant and keeps the original task", async () => {
	const run = await runSkillInput("set-skills-failure");
	expect(run.result).toEqual({ handled: true, restoreText: "$replace 保留原文件" });
	expect(run.prepareCalls).toEqual(["replace:保留原文件"]);
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.policy.grantCount).toBe(run.grantsBefore);
	expect(run.released).toBe(1);
});

test("no authorization entry leaves the task and grants untouched", async () => {
	const run = await runSkillInput("no-access");
	expect(run.result).toEqual({ handled: true, restoreText: "$replace 保留原文件" });
	expect(run.prepareCalls).toEqual([]);
	expect(run.policy.userTask).toBe("保留原文件");
	expect(run.policy.grantCount).toBe(run.grantsBefore);
	expect(run.notices).toHaveLength(1);
});

for (const outcome of ["throw", "drop", "queue", "removed-during-compaction"] as const)
	test(`prepared dollar skill dispatch: ${outcome} preserves the correct draft and approval state`, async () => {
		const fixture = await skillFixture("approve");
		const runtime = new ExtensionRuntime();
		const cwd = process.cwd();
		const extension = await loadExtensionFromFactory(fixture.factory, cwd, new EventBus(), runtime);
		const runner = new ExtensionRunner([extension], runtime, cwd, SessionManager.inMemory(cwd), {} as ModelRegistry);
		const editor = new CustomEditor(defaultEditorTheme);
		const errors: string[] = [];
		const compacting = outcome === "removed-during-compaction";
		const sent: string[] = [];
		const context = {
			editor,
			compactionQueuedMessages: [],
			isKnownSlashCommand: () => false,
			recordLocalSubmission: () => () => {},
			showStatus() {},
			session: {
				isCompacting: compacting,
				async prompt(text: string) {
					sent.push(text);
					return true;
				},
				extensionRunner: runner,
				isStreaming: true,
				async promptCustomMessage() {
					if (outcome === "throw") throw new Error("queue rejected");
					return outcome === "queue";
				},
			},
			skillCommands: new Map([["skill:replace", { ...fixture.skill, content: "skill body" }]]),
			ui: { requestRender() {} },
			showError(message: string) {
				errors.push(message);
			},
			updatePendingMessagesDisplay() {},
		} as unknown as InteractiveModeContext;
		const ui = new UiHelpers(context);
		context.queueCompactionMessage = ui.queueCompactionMessage.bind(ui);
		const controller = new InputController(context);
		controller.setupEditorSubmitHandler();
		const draft = "$replace  替换旧文件 [Image #1]";
		const image = { type: "image", mimeType: "image/png", data: "YQ==" } as const;
		editor.pendingImages = [image];
		editor.pendingImageLinks = ["local://a.png"];
		if (outcome === "drop") {
			editor.setText(draft);
			await controller.handleFollowUp();
		} else {
			// Enter has already removed the text when onSubmit is called.
			await editor.onSubmit!(draft);
		}
		if (compacting) {
			expect(context.compactionQueuedMessages).toHaveLength(1);
			context.skillCommands.clear();
			await ui.flushCompactionQueue();
			expect(sent).toEqual([]);
			expect(context.compactionQueuedMessages).toHaveLength(0);
		}
		expect(fixture.applied).toHaveLength(1);
		expect(errors).toEqual(outcome === "throw" ? ["queue rejected"] : []);
		expect(editor.getExpandedText()).toBe(outcome === "queue" ? "" : draft);
		expect(editor.pendingImages).toEqual(outcome === "queue" ? [] : [image]);
		expect(editor.pendingImageLinks).toEqual(outcome === "queue" ? [] : ["local://a.png"]);
		expect(fixture.released).toBe(outcome === "queue" ? 0 : 1);
		expect(fixture.policy.userTask).toBe("保留原文件");
		expect(fixture.policy.grantCount).toBe(fixture.grantsBefore);
		// A matching later message may only claim an invocation that actually queued.
		await runner.emit({
			type: "message_start",
			message: {
				role: "custom",
				timestamp: Date.now(),
				customType: SKILL_PROMPT_MESSAGE_TYPE,
				attribution: "user",
				content: "skill body",
				display: true,
				details: { name: "replace", args: "替换旧文件 [Image #1]" },
			},
		});
		expect(fixture.policy.userTask).toBe(outcome === "queue" ? draft : "保留原文件");
	});
