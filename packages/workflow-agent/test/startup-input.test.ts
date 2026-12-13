// Real PTY I/O needs real timers: the child reads keys while its modules and UI initialize.
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HOST_TEST_TIMEOUT } from "./helpers";
import { initializeProductInput } from "../src/tui/startup-input";

for (const scenario of [
	{ name: "cooked-mode command and question", input: "/trace on\rEARLY_QUESTION\r" },
	{ name: "incomplete bracketed paste", input: "\x1b[200~EARLY_QUESTION" },
	{ name: "incomplete escape sequence", input: "\x1b[" },
])
	test.skipIf(process.platform === "win32")(
		`startup ${scenario.name} cannot contaminate the first ready prompt`,
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "my-agent-startup-"));
			const home = path.join(root, "home");
			let output = "";
			const painted = Promise.withResolvers<void>();
			const replied = Promise.withResolvers<void>();
			const decoder = new TextDecoder();
			const child = Bun.spawn(
				[
					process.execPath,
					path.resolve(import.meta.dir, "../src/launcher.ts"),
					"--demo",
					"--home",
					home,
					"--cwd",
					root,
				],
				{
					cwd: root,
					env: { PATH: process.env.PATH, HOME: os.homedir(), TERM: "xterm-256color", PI_NO_TITLE: "1" },
					terminal: {
						cols: 140,
						rows: 40,
						data(_terminal, data) {
							output += decoder.decode(data, { stream: true });
							if (output.includes("z9t · 执行")) painted.resolve();
							if (output.includes("离线演示已运行")) replied.resolve();
						},
					},
				},
			);
			const deadline = setTimeout(() => {
				painted.reject(new Error(`TUI did not paint: ${output.slice(-2000)}`));
				replied.reject(new Error("TUI did not answer"));
				child.kill();
			}, 15000);
			// Attach rejection handlers even when startup fails before the second await.
			void replied.promise.catch(() => {});
			try {
				child.terminal!.write(scenario.input);
				await painted.promise;
				await Bun.sleep(250);
				child.terminal!.write("\r");
				await Bun.sleep(100);
				child.terminal!.write("READY_QUESTION\r");
				await replied.promise;
				child.terminal!.write("/quit\r");
				expect(await child.exited).toBe(0);
				expect(output.includes("用法：/trace")).toBe(false);
				const sessions = await fs.readdir(path.join(home, "sessions"));
				const history = await Bun.file(
					path.join(
						home,
						"sessions",
						sessions.find(name => name.endsWith(".jsonl"))!,
					),
				).text();
				expect(history).toContain("READY_QUESTION");
				expect(history).not.toContain("EARLY_QUESTION");
				expect(output).toContain("输入已就绪");
			} finally {
				clearTimeout(deadline);
				child.kill();
				await child.exited;
				child.terminal?.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		HOST_TEST_TIMEOUT,
	);

test.skipIf(process.platform === "win32")(
	"continuous startup input past the wait budget is ignored and the editor recovers without submitting",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "my-agent-startup-flood-"));
		const home = path.join(root, "home");
		let output = "";
		const replied = Promise.withResolvers<void>();
		const decoder = new TextDecoder();
		const child = Bun.spawn(
			[
				process.execPath,
				path.resolve(import.meta.dir, "../src/launcher.ts"),
				"--demo",
				"--home",
				home,
				"--cwd",
				root,
			],
			{
				cwd: root,
				env: { PATH: process.env.PATH, HOME: os.homedir(), TERM: "xterm-256color", PI_NO_TITLE: "1" },
				terminal: {
					cols: 140,
					rows: 40,
					data(_terminal, data) {
						output += decoder.decode(data, { stream: true });
						if (output.includes("离线演示已运行")) replied.resolve();
					},
				},
			},
		);
		const deadline = setTimeout(() => {
			replied.reject(new Error(`TUI did not answer: ${output.slice(-2000)}`));
			child.kill();
		}, 20000);
		void replied.promise.catch(() => {});
		try {
			// Module loading time varies. Stop the flood only after the input
			// gate itself reports that the post-init 2 s budget has elapsed.
			const floodDeadline = Date.now() + 14000;
			while (!output.includes("启动期间的输入仍在继续") && Date.now() < floodDeadline) {
				child.terminal!.write("EARLY_FLOOD_LINE\r");
				// Leave ample headroom for scheduler jitter within the 50 ms quiet window.
				await Bun.sleep(5);
			}
			expect(output).toContain("启动期间的输入仍在继续");
			const recoveryDeadline = Date.now() + 4000;
			while (!output.includes("输入已恢复") && Date.now() < recoveryDeadline) await Bun.sleep(20);
			expect(output).toContain("输入已恢复");
			expect(output).toContain("启动期间的输入已忽略");
			// The app is still alive and the editor accepts a real prompt.
			child.terminal!.write("READY_AFTER_FLOOD\r");
			await replied.promise;
			child.terminal!.write("/quit\r");
			expect(await child.exited).toBe(0);
			const sessions = await fs.readdir(path.join(home, "sessions"));
			const history = await Bun.file(
				path.join(
					home,
					"sessions",
					sessions.find(name => name.endsWith(".jsonl"))!,
				),
			).text();
			expect(history).toContain("READY_AFTER_FLOOD");
			expect(history).not.toContain("EARLY_FLOOD_LINE");
		} finally {
			clearTimeout(deadline);
			child.kill();
			await child.exited;
			child.terminal?.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	HOST_TEST_TIMEOUT,
);

test("a restored-draft notice is appended to the startup-ready status instead of being overwritten", async () => {
	const statuses: string[] = [];
	const mode = {
		ui: {
			addInputListener: () => () => {},
			terminal: { discardPendingInput() {} },
		},
		showStatus: (text: string) => statuses.push(text),
	};
	await initializeProductInput(
		mode as never,
		async () => {},
		new Promise<void>(() => {}),
		() => "已恢复切换预设前的未发送草稿，请确认后再发送；切换期间的按键未录入，请重新输入",
	);
	expect(statuses.at(-1)).toContain("输入已就绪");
	expect(statuses.at(-1)).toContain("已恢复切换预设前的未发送草稿");
	expect(statuses.at(-1)).toContain("切换期间的按键未录入");
});
