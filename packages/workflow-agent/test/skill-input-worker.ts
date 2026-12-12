import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { INTERRUPTED_THINKING_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { openHost } from "../src/runtime/host";
import { productCommandCatalog } from "../src/tui/commands";

interface DraftImage {
	type: "image";
	mimeType: string;
	data: string;
}

const options = JSON.parse(process.argv[2]) as {
	home: string;
	cwd: string;
	resultFile: string;
	resume?: string;
	scenario?: "restore" | "continue" | "interrupt-thinking" | "resume-continue" | "resume-continue-c";
};
try {
	const host = await openHost({ ...options, interactive: true });
	await initTheme();
	const mode = new InteractiveMode(host.session, "skill integration", undefined, host.setToolUIContext);
	const notifications: string[] = [];
	const ui: ExtensionUIContext = Object.create(host.session.extensionRunner!.getUIContext());
	ui.notify = message => notifications.push(message);
	ui.editor = async () => undefined;
	mode.initializeHookRunner(ui, true);
	mode.setSlashCommandCatalog(productCommandCatalog(host.state));
	const controller = new InputController(mode);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	await host.session.extensionRunner!.emit({ type: "session_start" });
	const drafts: { text: string; draft: string; images: number; task: string }[] = [];
	const begin = (text: string, images: DraftImage[] = []) => {
		mode.editor.pendingImages = [...images];
		mode.editor.pendingImageLinks = images.map(() => undefined);
		mode.editor.imageLinks = images.length > 0 ? mode.editor.pendingImageLinks : undefined;
		mode.editor.setText(text);
		// Enter clears the buffer before onSubmit runs; keep the submitted snapshot.
		mode.editor.setText("");
		return mode.editor.onSubmit!(text);
	};
	const submit = async (text: string, images: DraftImage[] = []) => {
		await begin(text, images);
		drafts.push({
			text,
			draft: mode.editor.getText(),
			images: mode.editor.pendingImages.length,
			task: host.state.policy.userTask,
		});
	};
	const initialStop = host.session.getLastAssistantMessage()?.stopReason;
	const initialMessages = host.session.messages.map(message => ({
		role: message.role,
		stopReason: "stopReason" in message ? message.stopReason : undefined,
		customType: "customType" in message ? message.customType : undefined,
	}));
	const waitFor = async (condition: () => boolean, label: string) => {
		const deadline = Date.now() + 5_000;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
			await Bun.sleep(5);
		}
	};
	try {
		if (options.scenario === "restore") {
			const image: DraftImage = { type: "image", mimeType: "image/png", data: "aGVsbG8=" };
			await submit("$missing UNKNOWN_MUST_NOT_SEND [Image #1]", [image]);
			await host.state.liveResources!.setEnabled("skill:brainstorming", false);
			await submit("$brainstorming DISABLED_MUST_NOT_SEND [Image #1]", [image]);
			await submit("/skill:brainstorming LEGACY_MUST_NOT_SEND [Image #1]", [image]);
			await submit("$HOME 的作用");
			// The restored draft can be edited or, with leading prose, sent as ordinary text.
			await submit("请处理 $missing RESEND_AS_TEXT");
		} else if (options.scenario === "interrupt-thinking") {
			const sawThinking = Promise.withResolvers<void>();
			const unsubscribe = host.session.subscribe(event => {
				if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta")
					sawThinking.resolve();
			});
			const interrupted = begin("INTERRUPT_THINKING");
			await waitFor(() => host.session.isStreaming, "INTERRUPT_THINKING stream");
			await Promise.race([sawThinking.promise, Bun.sleep(5_000)]);
			unsubscribe();
			// Esc, like the interactive controller, so the interrupt is a same-run action.
			mode.editor.onEscape?.();
			await host.session.waitForIdle();
			await interrupted;
			// Persist the continuity marker a cold resume uses to keep the
			// interrupted thinking turn in active context.
			host.session.sessionManager.appendCustomMessageEntry(
				INTERRUPTED_THINKING_MESSAGE_TYPE,
				"Interrupted while thinking; continue from the previous request.",
				false,
				undefined,
				"agent",
			);
			drafts.push({
				text: "INTERRUPT_THINKING",
				draft: mode.editor.getText(),
				images: mode.editor.pendingImages.length,
				task: host.state.policy.userTask,
			});
		} else if (options.scenario === "resume-continue") {
			// A resumed process must not inherit the previous run's continue eligibility.
			await submit(".");
		} else if (options.scenario === "resume-continue-c") {
			await submit("c");
		} else if (options.scenario === "continue") {
			await submit("QUESTION_ALPHA");
			await submit("c");
			await submit("C");
			await submit(".");
			await submit("c 是什么意思");
			const interrupted = begin("INTERRUPT_ME");
			await waitFor(() => host.session.isStreaming, "INTERRUPT_ME stream");
			mode.editor.onEscape?.();
			await host.session.waitForIdle();
			await interrupted;
			drafts.push({
				text: "INTERRUPT_ME",
				draft: mode.editor.getText(),
				images: mode.editor.pendingImages.length,
				task: host.state.policy.userTask,
			});
			await submit("c");
			await submit(".");
		} else {
			await submit("$brainstorming FIRST_SKILL_ARGS");
			await host.state.liveResources!.setEnabled("skill:brainstorming", false);
			await submit("$brainstorming DISABLED_MUST_NOT_SEND");
			await host.state.liveResources!.setEnabled("skill:brainstorming", true);
			await submit("$brainstorming SECOND_SKILL_ARGS");
			await submit("$missing UNKNOWN_MUST_NOT_SEND");
			await submit("/skill:brainstorming LEGACY_MUST_NOT_SEND");
		}
		await Bun.write(
			options.resultFile,
			JSON.stringify({
				messages: host.session.messages,
				notifications,
				userTask: host.state.policy.userTask,
				drafts,
				sessionFile: host.session.sessionFile,
				interruptedStop: host.session.getLastAssistantMessage()?.stopReason,
				initialStop,
				initialMessages,
			}),
		);
	} finally {
		mode.stop();
		await host.dispose();
	}
	process.exit(0);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exit(1);
}
