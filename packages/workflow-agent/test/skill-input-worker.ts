import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/sdk";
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
	scenario?: "restore" | "continue";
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
	new InputController(mode).setupEditorSubmitHandler();
	await host.session.extensionRunner!.emit({ type: "session_start" });
	const drafts: { text: string; draft: string; images: number }[] = [];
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
		drafts.push({ text, draft: mode.editor.getText(), images: mode.editor.pendingImages.length });
	};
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
			await submit("/skill:brainstorming LEGACY_MUST_NOT_SEND");
			await submit("$HOME 的作用");
			// The restored draft can be edited or, with leading prose, sent as ordinary text.
			await submit("请处理 $missing UNKNOWN_MUST_NOT_SEND");
		} else if (options.scenario === "continue") {
			await submit("QUESTION_ALPHA");
			await submit("c");
			await submit("C");
			await submit(".");
			await submit("c 是什么意思");
			const interrupted = begin("INTERRUPT_ME");
			await waitFor(() => host.session.isStreaming, "INTERRUPT_ME stream");
			await host.session.abort({ reason: "Interrupted by user" });
			await interrupted;
			drafts.push({ text: "INTERRUPT_ME", draft: mode.editor.getText(), images: mode.editor.pendingImages.length });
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
