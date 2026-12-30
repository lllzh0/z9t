import * as path from "node:path";
import { openHost } from "../src/runtime/host";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/sdk";
import { TUI } from "@oh-my-pi/pi-tui";
import { ensureThemeSync, theme, type Theme } from "@oh-my-pi/pi-tui/theme";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { reviewFromCommand } from "../src/tui/review";

const options = JSON.parse(process.argv[2]) as {
	home: string;
	cwd: string;
	output: string;
	cancel?: boolean;
	terminal?: "preview" | "confirm";
	recovery?: "new" | "close";
};
const host = await openHost({ home: options.home, cwd: options.cwd });
const review = host.state.review!;
const source = { id: host.state.sessionId, file: host.session.sessionFile!, stateDir: host.state.stateDir };
let preview = "";
async function confirmInTerminal(signal: AbortSignal) {
	ensureThemeSync();
	const ui = {
		async select(_title: string, labels: string[]) {
			if (preview && options.terminal === "preview") return "取消";
			return labels.find(label => label.startsWith(preview ? "确认发送" : "查看文件清单"));
		},
		async editor(_title: string, contents: string) {
			preview = contents;
		},
		async custom(
			create: (tui: TUI, theme: Theme, keys: unknown, done: (value: unknown) => void) => { dispose(): void },
		) {
			const outcome = Promise.withResolvers<unknown>();
			const loader = create(new TUI(new VirtualTerminal()), theme, undefined, outcome.resolve);
			try {
				return await outcome.promise;
			} finally {
				loader.dispose();
			}
		},
	};
	return reviewFromCommand(host.state, { ui, mode: "tui", hasUI: true, signal } as unknown as ExtensionContext);
}

try {
	const controller = new AbortController();
	const running = options.terminal ? confirmInTerminal(controller.signal) : review.run(undefined, controller.signal);
	const blocked: string[] = [];
	if (options.cancel) {
		const marker = path.join(options.home, "child-request-received");
		await untilAborted(AbortSignal.timeout(10_000), async () => {
			while (!(await Bun.file(marker).exists())) await Bun.sleep(10);
		});
		for (const action of [
			() => host.session.prompt("SHOULD_BE_BLOCKED"),
			() => host.session.runEphemeralTurn({ promptText: "SHOULD_BE_BLOCKED", tools: false }),
			() => host.state.sessions!.startNew(),
			() => host.state.models!.select(host.state.models!.current().key),
		]) {
			try {
				await action();
				blocked.push("admitted");
			} catch {
				blocked.push("blocked");
			}
		}
		controller.abort();
	}
	const result = await running;
	const stats = await review.stats();
	let recovery: Record<string, unknown> | undefined;
	if (options.recovery) {
		recovery = {
			source,
			rootMessages: host.session.messages,
			fileBefore: await Bun.file(source.file).exists(),
			error: "",
		};
		try {
			if (options.recovery === "new") {
				await host.state.sessions!.startNew();
				recovery.newId = host.state.sessionId;
				recovery.newStats = await host.state.review!.stats();
				recovery.listIds = (await host.state.sessions!.list()).map(session => session.id);
				await host.state.sessions!.resume(source.file);
				recovery.restoredId = host.state.sessionId;
				recovery.restoredStats = await host.state.review!.stats();
				recovery.restoredMessages = host.session.messages;
			} else {
				await host.dispose();
				const reopened = await openHost({ home: options.home, cwd: options.cwd, resume: source.file });
				try {
					recovery.restoredId = reopened.state.sessionId;
					recovery.restoredStats = await reopened.state.review!.stats();
					recovery.restoredMessages = reopened.session.messages;
				} finally {
					await reopened.dispose();
				}
			}
		} catch (error) {
			recovery.error = String(error);
		}
	}
	await Bun.write(options.output, JSON.stringify({ result, stats, busy: review.busy, blocked, recovery, preview }));
} finally {
	await review.close();
	await host.dispose();
}
