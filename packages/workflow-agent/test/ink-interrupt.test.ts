// Exercise actual keyboard routing and queue recovery through the product launcher.
import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { fixture, HOST_TEST_TIMEOUT } from "./helpers";

for (const control of ["escape", "palette"] as const)
	test.skipIf(process.platform === "win32")(
		`${control} stop keeps steer and follow-up separate from the draft without sending another model request`,
		async () => {
			const f = await fixture();
			f.stallChild();
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const terminal = new VirtualTerminal(120, 36);
			const decoder = new TextDecoder();
			let output = "";
			const child = Bun.spawn(
				[process.execPath, path.resolve(import.meta.dir, "../src/launcher.ts"), "--home", f.home, "--cwd", f.cwd],
				{
					cwd: f.cwd,
					env: {
						PATH: process.env.PATH,
						HOME: os.homedir(),
						TERM: "xterm-256color",
						PRODUCT_TEST_KEY: "local-key",
					},
					terminal: {
						cols: 120,
						rows: 36,
						data(_terminal, data) {
							const text = decoder.decode(data, { stream: true });
							output += text;
							terminal.write(text);
						},
					},
				},
			);
			terminal.start(
				text => child.terminal!.write(text),
				() => {},
			);
			const screen = () => terminal.getViewport().join("\n");
			const wait = async (predicate: () => boolean, label: string) => {
				const deadline = Date.now() + 10000;
				while (!predicate()) {
					if (Date.now() >= deadline || child.exitCode !== null) throw new Error(`${label}: ${screen()}`);
					await Bun.sleep(20);
				}
			};
			const send = (text: string) => child.terminal!.write(text);
			try {
				await wait(() => output.includes("输入已就绪"), "ready");
				send("STALL_CHILD\r");
				await wait(() => f.requests.length === 1 && screen().includes("执行中"), "stream");
				send("QUEUED_TASK\x11");
				await wait(() => screen().includes("后续 1"), "queued");
				send("STEER_NOW\r");
				const header = () => terminal.getViewport()[0] ?? "";
				await wait(() => header().includes("引导 1，后续 1"), "separate counts");
				const pick = async (choice: string) => {
					send("\x1b[1;3A");
					await wait(() => screen().includes("管理待发消息"), "dequeue");
					send(choice + "\r");
				};
				if (control === "palette") {
					await pick("编辑 后续");
					await wait(() => screen().includes("› QUEUED_TASK") && header().includes("引导 1，后续 0"), "edit");
					send("_EDITED\x11");
					await wait(() => header().includes("引导 1，后续 1"), "requeue");
					await pick("撤回 引导");
					await wait(() => header().includes("引导 0，后续 1") && screen().includes("暂存引导"), "withdraw");
				}
				send("UNSENT_DRAFT");
				await wait(() => screen().includes("› UNSENT_DRAFT"), "draft");
				// The run effect hint must stay visible after text replaces the placeholder.
				expect(screen()).toContain("引导（下一次可接收步骤）");
				expect(screen()).toContain("排队（当前任务结束后）");
				expect(screen()).toContain("停止（立即中止）");
				if (control === "palette") {
					send("\x10");
					await wait(() => screen().includes("操作面板"), "palette");
					send("停止当前回答\r");
				} else {
					send("\x1b");
				}
				await wait(() => terminal.getViewport()[0]?.includes("就绪") === true, "stopped");
				// Allow the aborted turn's maintenance/queue drain to settle.
				await Bun.sleep(250);
				expect(f.requests).toHaveLength(1);
				expect(screen()).toContain("› UNSENT_DRAFT");
				expect(screen()).toContain("暂存引导");
				expect(screen()).toContain("暂存后续");
				expect(screen()).not.toContain("After yield");
				await pick("编辑 暂存引导");
				await wait(() => screen().includes("编辑暂停消息"), "edit paused steer");
				send("_CANCELED\x1b");
				await wait(() => !screen().includes("编辑暂停消息") && screen().includes("› UNSENT_DRAFT"), "cancel edit");
				expect(screen()).not.toContain("_CANCELED");
				expect(screen()).toContain("› UNSENT_DRAFT");
				await pick("暂存当前草稿");
				await wait(() => !screen().includes("› UNSENT_DRAFT") && screen().includes("暂存草稿"), "stash draft");
				if (control === "escape") {
					send("/new\r");
					await wait(() => screen().includes("已开始空白会话"), "new session");
					expect(screen()).not.toContain("STEER_NOW");
					expect(screen()).not.toContain("QUEUED_TASK");
					send(`/resume ${f.requestHeaders[0]!.sessionId}\r`);
					await wait(() => screen().includes("暂存后续"), "resume");
				}
				const follow = control === "palette";
				await pick(follow ? "编辑 暂存后续" : "编辑 暂存引导");
				await wait(() => screen().includes("编辑暂停消息"), "edit one");
				send("_SAVED\r");
				await wait(() => screen().includes("保存并保持暂停"), "save options");
				send("\r");
				await wait(() => screen().includes(follow ? "QUEUED_TASK_EDITED_SAVED" : "STEER_NOW_SAVED"), "paused edit");
				expect(screen()).toContain("暂存引导");
				expect(screen()).toContain("暂存后续");
				await pick("取回暂存草稿");
				await wait(() => screen().includes("› UNSENT_DRAFT"), "restore draft");
				expect(f.requests).toHaveLength(1);
			} finally {
				child.kill();
				await child.exited;
				child.terminal?.close();
				terminal.stop();
				await f.close();
			}
		},
		HOST_TEST_TIMEOUT,
	);
