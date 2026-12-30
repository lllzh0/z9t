import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { builtinPreset } from "../src/presets/presets";
import { fixture } from "./helpers";
import { JournalStore } from "../src/changes/store";
import { Database } from "bun:sqlite";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { defaultConfig, saveConfig } from "../src/config/config";

function openTerminal(
	home: string,
	cwd: string,
	args: string[] = [],
	size: { cols: number; rows: number } = { cols: 120, rows: 42 },
) {
	const terminal = new VirtualTerminal(size.cols, size.rows);
	const decoder = new TextDecoder();
	let output = "";
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			path.resolve(import.meta.dir, "../src/launcher.ts"),
			"--home",
			home,
			"--cwd",
			cwd,
			...args,
		],
		{
			cwd,
			env: {
				PATH: process.env.PATH,
				HOME: os.homedir(),
				TERM: "xterm-256color",
				PRODUCT_TEST_KEY: "terminal-local-key",
				PI_TEST_SESSION_OWNERS_DIR: process.env.PI_TEST_SESSION_OWNERS_DIR,
			},
			terminal: {
				cols: size.cols,
				rows: size.rows,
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
		const deadline = Date.now() + 15_000;
		while (!predicate()) {
			if (Date.now() >= deadline || child.exitCode !== null)
				throw new Error(`${label}: ${screen()}\n${output.slice(-500)}`);
			await Bun.sleep(20);
		}
	};
	return {
		screen,
		wait,
		output: () => output,
		send: (text: string) => child.terminal!.write(text),
		exited: child.exited,
		ready: () => wait(() => output.includes("输入已就绪"), "input ready"),
		idle: () => terminal.getViewport()[0]?.includes("就绪") === true,
		async capture(name: string) {
			if (process.env.MY_AGENT_ACCEPTANCE_OUTPUT)
				await Bun.write(path.join(process.env.MY_AGENT_ACCEPTANCE_OUTPUT, `${name}.txt`), screen());
		},
		async quit() {
			child.terminal!.write("/quit\r");
			expect(await Promise.race([child.exited, Bun.sleep(5_000).then(() => "timeout")])).toBe(0);
		},
		async close() {
			if (child.exitCode === null) child.kill();
			await child.exited;
			child.terminal?.close();
			terminal.stop();
		},
	};
}

test.skipIf(process.platform === "win32")(
	"terminal forking an earlier completed answer preserves files and omits later turns from the new conversation",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		const file = path.join(f.cwd, "manual.txt");
		await Bun.write(file, "KEEP_MANUAL_TEXT");
		f.respond(() => ({ text: `REPLY_${f.requests.length}` }));
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("FIRST_QUESTION\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("REPLY_1"), "first reply");
			ui.send("LATER_QUESTION\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("REPLY_2"), "second reply");
			ui.send("/fork\r");
			await ui.wait(() => ui.screen().includes("选择已完成的回复"), "branch picker");
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.screen().includes("仅从此处创建对话分支"), "branch confirmation");
			ui.send("\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("已创建对话分支"), "branch opened");
			expect(ui.screen()).not.toContain("已开始空白会话");
			expect(f.requests).toHaveLength(2);
			expect(await Bun.file(file).text()).toBe("KEEP_MANUAL_TEXT");
			ui.send("BRANCH_QUESTION\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("REPLY_3"), "new branch prompt");
			const payload = JSON.stringify(f.requests[2]?.messages);
			expect(payload).toContain("FIRST_QUESTION");
			expect(payload).not.toContain("LATER_QUESTION");
			expect(payload).toContain("BRANCH_QUESTION");
		} finally {
			await ui.close();
			await f.close();
		}
	},
	35_000,
);

test.skipIf(process.platform === "win32")(
	"interactive review waits for explicit consent and rejects changed data before sending",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		f.respond(() => ({ text: "MOCK_FINDING" }));
		const ui = openTerminal(f.home, f.cwd);
		try {
			expect(await Bun.spawn(["git", "init", "-b", "main"], { cwd: f.cwd, stdout: "ignore" }).exited).toBe(0);
			const file = path.join(f.cwd, "change.ts");
			await Bun.write(file, "ORIGINAL");
			await ui.ready();
			ui.send("/review\r");
			await ui.wait(() => ui.screen().includes("确认发送"), "review consent menu");
			expect(f.requests).toHaveLength(0);
			ui.send("\x1b");
			await ui.wait(() => !ui.screen().includes("确认发送") && ui.idle(), "cancel without sending");
			ui.send("/review\r");
			await ui.wait(() => ui.screen().includes("确认发送"), "review after cancel");
			await Bun.write(file, "CHANGED");
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.screen().includes("重新查看"), "changed snapshot refused");
			expect(f.requests).toHaveLength(0);
			ui.send("/review\r");
			await ui.wait(() => ui.screen().includes("确认发送"), "review after refresh");
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.screen().includes("MOCK_FINDING"), "confirmed review");
			expect(f.requests).toHaveLength(1);
			expect(JSON.stringify(f.requests[0]?.messages)).toContain("CHANGED");
		} finally {
			await ui.close();
			await f.close();
		}
	},
	35_000,
);

test.skipIf(process.platform === "win32")(
	"an empty native profile opens the terminal login picker",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, defaultConfig());
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.wait(() => ui.screen().includes("登录模型供应商"), "first-run login picker");
			ui.send("\x1b");
			expect(await Promise.race([ui.exited, Bun.sleep(5_000).then(() => "timeout")])).toBe(0);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	25_000,
);

test.skipIf(process.platform === "win32")(
	"terminal /find opens the exact occurrence in a long message and searches only the current conversation",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		f.respond(() => ({ text: "回答 单元.a" }));
		const ui = openTerminal(f.home, f.cwd, [], { cols: 74, rows: 22 });
		try {
			await ui.ready();
			const message = `首行 单元XA\n${"长".repeat(8500)}\n前段 单元.A\n${"正文\n".repeat(40)}末段 单元.a`;
			ui.send(`\x1b[200~${message}\x1b[201~\r`);
			await ui.wait(
				() => f.requests.length === 1 && ui.idle() && ui.screen().includes("回答 单元.a"),
				"long prompt",
			);
			ui.send("/find 单元.a\r");
			await ui.wait(() => ui.screen().includes("1/3"), "open first search result");
			expect(ui.screen()).toContain("回答 单元.a");
			ui.send("\x1b[C");
			await ui.wait(() => ui.screen().includes("2/3") && ui.screen().includes("前段 单元.A"), "long user message");
			expect(ui.screen()).not.toContain("首行");
			ui.send("\x1b[C");
			await ui.wait(() => ui.screen().includes("3/3") && ui.screen().includes("末段 单元.a"), "next occurrence");
			ui.send("\x1b[H");
			await ui.wait(() => ui.screen().includes("首行 单元XA"), "read from the beginning of the matched message");
			ui.send("\x1b[D");
			await ui.wait(() => ui.screen().includes("2/3") && ui.screen().includes("前段 单元.A"), "previous occurrence");
			ui.send("\x1b");
			await ui.wait(() => ui.idle() && !ui.screen().includes("2/3"), "return from search");
			ui.send("/find\r");
			await ui.wait(() => ui.screen().includes("查找当前会话"), "prompt for a query");
			ui.send("前段\r");
			await ui.wait(() => ui.screen().includes("1/1") && ui.screen().includes("前段 单元.A"), "interactive search");
			ui.send("\x1b");
			await ui.wait(() => ui.idle() && !ui.screen().includes("1/1"), "dismiss interactive search");
			ui.send("/new\r");
			await ui.wait(() => ui.screen().includes("已开始空白会话") && ui.idle(), "switch to a new conversation");
			ui.send("/find 单元.a\r");
			await ui.wait(() => ui.screen().includes("当前会话没有找到"), "no results from previous conversation");
			ui.send("/resume --text 单元.a\r");
			await ui.wait(() => ui.screen().includes("回答 单元.a"), "preview an older match by message content");
			ui.send("\x1b");
			await ui.wait(() => ui.idle() && !ui.screen().includes("回答 单元.a"), "cancel without switching");
			ui.send("/resume --text 单元.a\r");
			await ui.wait(() => ui.screen().includes("回答 单元.a"), "reopen previous results");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("恢复此会话"), "confirm exact conversation");
			ui.send("\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("回答 单元.a"), "resume chosen conversation");
			expect(f.requests).toHaveLength(1);
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	35_000,
);

test.skipIf(process.platform === "win32")(
	"terminal effort picker keeps the current level on cancel and applies a chosen level to the next request",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("/effort low\r");
			await ui.wait(() => ui.screen().includes("本会话思考强度：low"), "initial effort set");
			ui.send("/effort\r");
			await ui.wait(() => ui.screen().includes("high") && ui.screen().includes("max"), "effort choices displayed");
			expect(ui.screen()).not.toContain('"available":');
			ui.send("\x1b[B\x1b");
			await ui.wait(() => !ui.screen().includes("选择思考强度"), "effort picker closed");
			ui.send("CHECK_CANCELLED_EFFORT\r");
			await ui.wait(() => f.requests.length === 1 && ui.idle(), "request after cancelling effort selection");
			expect(f.requests[0]).toHaveProperty("reasoning_effort", "low");

			ui.send("/effort\r");
			await ui.wait(
				() => ui.screen().includes("选择思考强度") && ui.screen().includes("max"),
				"effort picker reopened",
			);
			ui.send("\x1b[B\x1b[B\r");
			await ui.wait(() => ui.screen().includes("本会话思考强度：max"), "selected effort applied");
			ui.send("CHECK_SELECTED_EFFORT\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "request with chosen effort");
			expect(f.requests[1]).toHaveProperty("reasoning_effort", "max");
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	25_000,
);

test.skipIf(process.platform === "win32")(
	"real terminal temporarily loads a preset-excluded dollar skill and revokes it across new conversations",
	async () => {
		const f = await fixture();
		const file = path.join(f.home, "skills/brainstorming/SKILL.md");
		const presetFile = path.join(f.home, "presets/skill-limited/preset.json");
		const preset = JSON.stringify({
			...builtinPreset("bare"),
			id: "skill-limited",
			name: "skill-limited",
			tools: ["read"],
		});
		await Bun.write(
			file,
			"---\nname: brainstorming\ndescription: TEMP_SKILL_DESCRIPTION\n---\nTEMP_SKILL_NATIVE_BODY\n",
		);
		f.config.resources.skills = [file];
		await Bun.write(presetFile, preset);
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const ui = openTerminal(f.home, f.cwd, ["--preset", "skill-limited"]);
		try {
			await ui.ready();
			ui.send("$brainstorming ONCE_SKILL_ARGS\r");
			await ui.wait(
				() => ui.screen().includes("临时技能申请") && ui.screen().includes("仅加载这次"),
				"one-time skill approval",
			);
			expect(f.requests).toHaveLength(0);
			ui.send("\r");
			await ui.wait(() => f.requests.length === 1 && ui.idle(), "native one-time skill loaded");
			expect(JSON.stringify(f.requests[0]?.messages)).toContain("TEMP_SKILL_NATIVE_BODY");
			expect(JSON.stringify(f.requests[0]?.messages)).toContain("ONCE_SKILL_ARGS");
			ui.send("$brainstorming RUN_SKILL_ARGS\r");
			await ui.wait(
				() => ui.screen().includes("临时技能申请") && ui.screen().includes("仅加载这次"),
				"second invocation asks again",
			);
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "run skill grant");
			ui.send("/new\r");
			await ui.wait(
				() => ui.screen().includes("已开始空白会话") && ui.idle(),
				"new conversation retains Host grant",
			);
			ui.send("$brainstorming AFTER_NEW_SKILL_ARGS\r");
			await ui.wait(() => f.requests.length === 3 && ui.idle(), "native skill dispatch after new");
			expect(JSON.stringify(f.requests[2]?.messages)).toContain("AFTER_NEW_SKILL_ARGS");
			expect(JSON.stringify(f.requests[2]?.messages)).toContain("TEMP_SKILL_NATIVE_BODY");
			ui.send("/skills revoke brainstorming\r");
			await ui.wait(
				() => ui.screen().includes("撤销临时授权") && ui.screen().includes("取消"),
				"revoke skill confirmation",
			);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("已撤销") && ui.idle(), "skill revoked");
			ui.send("$brainstorming DENIED_SKILL_ARGS\r");
			await ui.wait(
				() => ui.screen().includes("临时技能申请") && ui.screen().includes("仅加载这次"),
				"revoked skill asks again",
			);
			ui.send("\x1b");
			await ui.wait(
				() =>
					ui.idle() && !ui.screen().includes("查看申请详情（只读）") && ui.screen().includes("未获得临时加载权限"),
				"denied skill leaves session idle",
			);
			expect(f.requests).toHaveLength(3);
			expect(await Bun.file(presetFile).text()).toBe(preset);
			// The denied invocation is restored to the editor. Clear that draft
			// before submitting /quit, which would otherwise append to it.
			ui.send("\x03");
			await ui.wait(() => !ui.screen().includes("DENIED_SKILL_ARGS"), "denied draft cleared");
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"real terminal MCP resource approvals keep tool, connection and one-shot operation scopes separate",
	async () => {
		const f = await fixture();
		const calls: string[] = [];
		let closed = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "DELETE") {
					closed++;
					return new Response(null, { status: 200 });
				}
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const body = (await request.json()) as { id?: string; method: string; params?: { name: string } };
				if (body.id === undefined) return new Response(null, { status: 202 });
				let result: unknown = {};
				if (body.method === "initialize")
					result = {
						protocolVersion: "2025-11-25",
						serverInfo: { name: "resource", version: "1" },
						capabilities: { tools: {} },
					};
				if (body.method === "tools/list")
					result = {
						tools: [
							{
								name: "lookup",
								inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
							},
						],
					};
				if (body.method === "tools/call") {
					calls.push(body.params!.name);
					result = { content: [{ type: "text", text: "PTY_MCP_RESOURCE_OK" }] };
				}
				return Response.json(
					{ jsonrpc: "2.0", id: body.id, result },
					{ headers: { "Mcp-Session-Id": "pty-resource" } },
				);
			},
		});
		f.config.permissions.allowNetwork = true;
		f.config.mcpServers = { library: { url: `http://127.0.0.1:${server.port}/mcp` } };
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const presetFile = path.join(f.home, "presets/mcp-limited/preset.json");
		const preset = JSON.stringify({
			...builtinPreset("bare"),
			id: "mcp-limited",
			name: "mcp-limited",
			tools: ["read"],
		});
		await Bun.write(presetFile, preset);
		f.callTool("request_mcp", {
			server: "library",
			tool: "lookup",
			arguments: { query: "once" },
			reason: "One explicit lookup",
		});
		const ui = openTerminal(f.home, f.cwd, ["--preset", "mcp-limited"]);
		try {
			await ui.ready();
			ui.send("MCP_RESOURCE_TASK\r");
			await ui.wait(() => ui.screen().includes("临时工具申请") && ui.screen().includes("mcp_call"), "MCP tool gate");
			ui.send("\r");
			await ui.wait(
				() => ui.screen().includes("临时 MCP 申请") && ui.screen().includes("connection"),
				"MCP resource connection gate",
			);
			expect(calls).toEqual([]);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("批准 mcp-connect:library"), "original connection approval");
			ui.send("\x1b[B\r");
			await ui.wait(
				() => ui.screen().includes("临时 MCP 申请") && ui.screen().includes("library/lookup"),
				"scoped MCP tool resource gate",
			);
			expect(calls).toEqual([]);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("批准 mcp-call:library/lookup"), "original MCP operation approval");
			expect(calls).toEqual([]);
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "MCP single operation complete");
			expect(calls).toEqual(["lookup"]);
			expect(closed).toBe(1);
			expect(f.requests.at(-1)?.tools?.some(tool => tool.function.name === "mcp_call")).toBe(false);
			expect(await Bun.file(presetFile).text()).toBe(preset);
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
			server.stop(true);
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"real terminal grants a disabled preset tool once or for the run and revokes it without changing the preset",
	async () => {
		const f = await fixture();
		const presetFile = path.join(f.home, "presets/limited/preset.json");
		const presetText = JSON.stringify({ ...builtinPreset("bare"), id: "limited", name: "limited", tools: ["read"] });
		await Bun.write(presetFile, presetText);
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		f.respond(request => {
			const index = request.messages.findLastIndex(message => message.role === "user");
			if (request.messages.slice(index + 1).some(message => message.role === "tool"))
				return { text: "TOOL_ACCESS_DONE" };
			const task = JSON.stringify(request.messages[index]?.content);
			const name = task.includes("ONCE")
				? "once"
				: task.includes("RUN")
					? "run"
					: task.includes("REVOKED")
						? "revoked"
						: "direct";
			const args = { path: `${name}.txt`, content: `PTY_${name.toUpperCase()}` };
			return name === "once" || name === "run"
				? {
						call: {
							name: "request_tool",
							arguments: { tool: "write", reason: "保存用户要求的项目记录", arguments: args },
						},
					}
				: { call: { name: "write", arguments: args } };
		});
		const ui = openTerminal(f.home, f.cwd, ["--preset", "limited"]);
		try {
			await ui.ready();
			ui.send("ONCE\r");
			await ui.wait(
				() => ui.screen().includes("临时工具申请") && ui.screen().includes("仅此次调用"),
				"once capability approval",
			);
			expect(await Bun.file(path.join(f.cwd, "once.txt")).exists()).toBe(false);
			ui.send("\x1b[B\x1b[B\x1b[B\r");
			await ui.wait(() => ui.screen().includes("临时工具申请详情"), "capability details");
			expect(await Bun.file(path.join(f.cwd, "once.txt")).exists()).toBe(false);
			ui.send("\x1b");
			await ui.wait(
				() => ui.screen().includes("查看申请详情（只读）") && !ui.screen().includes("临时工具申请详情 ·"),
				"return from capability details",
			);
			ui.send("\r");
			await ui.wait(
				() => ui.screen().includes("创建新文件") && ui.screen().includes("仅本次允许"),
				"original write approval after once",
			);
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "once write finished");
			expect(await Bun.file(path.join(f.cwd, "once.txt")).text()).toBe("PTY_ONCE");
			expect(f.requests.at(-1)?.tools?.some(tool => tool.function.name === "write")).toBe(false);
			ui.send("RUN\r");
			await ui.wait(
				() => ui.screen().includes("临时工具申请") && ui.screen().includes("本次Agent运行有效"),
				"run capability approval",
			);
			ui.send("\x1b[B\r");
			await ui.wait(
				() => ui.screen().includes("创建新文件") && ui.screen().includes("仅本次允许"),
				"original write approval after run",
			);
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 4 && ui.idle(), "run write finished");
			expect(await Bun.file(path.join(f.cwd, "run.txt")).text()).toBe("PTY_RUN");
			expect(f.requests.at(-1)?.tools?.some(tool => tool.function.name === "write")).toBe(true);
			ui.send("DIRECT\r");
			await ui.wait(
				() => ui.screen().includes("创建新文件") && ui.screen().includes("仅本次允许"),
				"direct write still needs operation approval",
			);
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 6 && ui.idle(), "direct run-authorized write finished");
			expect(await Bun.file(path.join(f.cwd, "direct.txt")).text()).toBe("PTY_DIRECT");
			ui.send("/tools revoke write\r");
			await ui.wait(
				() => ui.screen().includes("撤销临时授权") && ui.screen().includes("取消"),
				"revoke confirmation",
			);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("已撤销") && ui.idle(), "revoked run grant");
			ui.send("REVOKED\r");
			await ui.wait(() => f.requests.length === 8 && ui.idle(), "fabricated write after revoke rejected");
			expect(await Bun.file(path.join(f.cwd, "revoked.txt")).exists()).toBe(false);
			expect(f.requests.at(-1)?.tools?.some(tool => tool.function.name === "write")).toBe(false);
			ui.send("/tools list\r");
			await ui.wait(
				() => ui.screen().includes("工具状态 · 只读") && ui.screen().includes("关闭 · write"),
				"readable status after revoke",
			);
			await ui.capture("temporary-tools-revoked");
			ui.send("\x1b");
			await ui.wait(() => ui.idle(), "status closed");
			expect(await Bun.file(presetFile).text()).toBe(presetText);
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"55x16 terminal keeps the selected approval scope and rejection key visible",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		const target = "research/订单与用户管理/非常长的目标文件名-用户权限设置-Test-002.md";
		await fs.mkdir(path.dirname(path.join(f.cwd, target)), { recursive: true });
		f.callTools([{ name: "write", arguments: { path: target, content: "hello" } }]);
		const ui = openTerminal(f.home, f.cwd, [], { cols: 55, rows: 16 });
		try {
			await ui.ready();
			ui.send("CHECK_SMALL_APPROVAL\r");
			await ui.wait(() => ui.screen().includes("Esc 拒绝本次"), "approval");
			expect(ui.screen().replace(/\s+/g, "")).toContain(target);
			expect(ui.screen()).toContain("差异完整");
			ui.send("\x1b[B\x1b[B");
			await ui.wait(() => ui.screen().includes("› 直到下一条消息"), "selected grant");
			expect(ui.screen()).toContain("开始处理下一条消息（含引导）前有效");
			expect(ui.screen()).toContain("Enter 确认");
			expect(ui.screen()).toContain("Esc 拒绝本次");
			ui.send("\x1b");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "denied");
			expect(await Bun.file(path.join(f.cwd, target)).exists()).toBe(false);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"real Ink approval details return without granting, while create/overwrite/late edit remain explicit",
	async () => {
		const f = await fixture();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const before = `${"unchanged context\n".repeat(100)}OLD_LATE\n`;
		const after = `${"unchanged context\n".repeat(100)}NEW_LATE\n`;
		await Bun.write(path.join(f.cwd, "long.txt"), before);
		f.respond(request => {
			const index = request.messages.findLastIndex(message => message.role === "user");
			if (request.messages.slice(index + 1).some(message => message.role === "tool"))
				return { text: "APPROVAL_DONE" };
			const text = JSON.stringify(request.messages[index]?.content);
			return text.includes("LATE_EDIT")
				? { call: { name: "edit", arguments: { path: "long.txt", old_string: before, new_string: after } } }
				: {
						call: {
							name: "write",
							arguments: {
								path: "created.txt",
								content: text.includes("OVERWRITE") ? "OVERWRITE_NEW\n" : "CREATE_NEW\n",
							},
						},
					};
		});
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("DENY_CREATE\r");
			await ui.wait(
				() => ui.screen().includes("创建新文件") && ui.screen().includes("仅本次允许"),
				"create approval",
			);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("修改详情 · 只读 · 仍未批准"), "read-only details");
			await ui.capture("approval-details");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).exists()).toBe(false);
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "return to decision");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).exists()).toBe(false);
			ui.send("\x1b");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "rejected create completes");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).exists()).toBe(false);
			ui.send("ALLOW_CREATE\r");
			await ui.wait(() => ui.screen().includes("创建新文件") && ui.screen().includes("仅本次允许"), "allow create");
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 4 && ui.idle(), "created");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).text()).toBe("CREATE_NEW\n");
			ui.send("OVERWRITE\r");
			await ui.wait(
				() => ui.screen().includes("覆盖现有文件") && ui.screen().includes("仅本次允许"),
				"overwrite approval",
			);
			ui.send("\r");
			await ui.wait(
				() => ui.screen().includes("-CREATE_NEW") && ui.screen().includes("+OVERWRITE_NEW"),
				"overwrite diff",
			);
			await ui.capture("approval-overwrite");
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "return to overwrite decision");
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 6 && ui.idle(), "overwritten");
			expect(await Bun.file(path.join(f.cwd, "created.txt")).text()).toBe("OVERWRITE_NEW\n");
			ui.send("LATE_EDIT\r");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "late edit approval");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("-OLD_LATE") && ui.screen().includes("+NEW_LATE"), "late edit diff");
			await ui.capture("approval-late-edit");
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "return to late edit decision");
			ui.send("\x1b");
			await ui.wait(() => f.requests.length === 8 && ui.idle(), "cancelled edit");
			expect(await Bun.file(path.join(f.cwd, "long.txt")).text()).toBe(before);
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"real launcher A/B/A cold resume expands only the chosen dollar skill and restores its own history",
	async () => {
		const f = await fixture();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		for (const id of ["a", "b"]) {
			await Bun.write(path.join(f.cwd, `${id}.md`), `PTY_RULE_ONLY_${id.toUpperCase()}`);
			await Bun.write(
				path.join(f.cwd, `skill-${id}/SKILL.md`),
				`---\nname: preset-${id}\ndescription: Terminal skill ${id}\n---\nPTY_SKILL_BODY_ONLY_${id.toUpperCase()}\n`,
			);
			await Bun.write(
				path.join(f.home, `presets/${id}/preset.json`),
				JSON.stringify({
					...builtinPreset("bare"),
					id,
					name: id,
					tools: ["read"],
					resources: {
						instructions: [{ base: "workspace", path: `${id}.md` }],
						skills: [{ base: "workspace", path: `skill-${id}/SKILL.md` }],
						appendSystem: [],
					},
				}),
			);
		}
		f.respond(request => {
			const text = JSON.stringify(request.messages.findLast(message => message.role === "user")?.content);
			return {
				text: text.includes("PTY_A_RESUME") ? "A_RESUME_DONE" : text.includes("PTY_B") ? "B_DONE" : "A_DONE",
			};
		});
		let aSession: string | undefined;
		try {
			for (const [id, prompt, reply] of [
				["a", "$preset-a PTY_A", "A_DONE"],
				["b", "$preset-b PTY_B", "B_DONE"],
				["a", "PTY_A_RESUME", "A_RESUME_DONE"],
			] as const) {
				const requestCount = f.requests.length;
				const args = ["--preset", id, ...(aSession && id === "a" ? ["--resume", aSession] : [])];
				const ui = openTerminal(f.home, f.cwd, args);
				try {
					await ui.ready();
					ui.send(`${prompt}\r`);
					await ui.wait(
						() => f.requests.length === requestCount + 1 && ui.idle() && ui.screen().includes(reply),
						`${id} reply`,
					);
					await ui.capture(`preset-${id}-${requestCount}`);
					await ui.quit();
				} finally {
					await ui.close();
				}
				if (!aSession) {
					const directory = path.join(f.home, "presets/a/sessions");
					const files = (await fs.readdir(directory)).filter(file => file.endsWith(".jsonl"));
					expect(files).toHaveLength(1);
					aSession = path.join(directory, files[0]!);
				}
			}
			expect(JSON.stringify(f.requests[0])).toContain("PTY_RULE_ONLY_A");
			expect(JSON.stringify(f.requests[0])).toContain("PTY_SKILL_BODY_ONLY_A");
			expect(JSON.stringify(f.requests[1])).toContain("PTY_RULE_ONLY_B");
			expect(JSON.stringify(f.requests[1])).toContain("PTY_SKILL_BODY_ONLY_B");
			expect(JSON.stringify(f.requests[1])).not.toMatch(/PTY_RULE_ONLY_A|PTY_SKILL_BODY_ONLY_A|PTY_A/);
			expect(JSON.stringify(f.requests[2])).toContain("PTY_SKILL_BODY_ONLY_A");
			expect(JSON.stringify(f.requests[2])).not.toMatch(/PTY_RULE_ONLY_B|PTY_SKILL_BODY_ONLY_B|PTY_B/);
			expect(f.requestHeaders[2]?.sessionId).toBe(f.requestHeaders[0]?.sessionId);
			expect(f.requestHeaders[1]?.sessionId).not.toBe(f.requestHeaders[0]?.sessionId);
		} finally {
			await f.close();
		}
	},
	45_000,
);

const sandboxTest = process.env.MY_AGENT_SANDBOX_TEST === "1" && process.platform === "darwin" ? test : test.skip;
sandboxTest(
	"real Ink sandbox results expand long logs, retain nonzero exit and stop a background job",
	async () => {
		const f = await fixture();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		let runningId = "";
		let runningPid = 0;
		f.respond(request => {
			const index = request.messages.findLastIndex(message => message.role === "user");
			const results = request.messages.slice(index + 1).filter(message => message.role === "tool");
			if (results.length) return { text: "COMMAND_DONE" };
			const text = JSON.stringify(request.messages[index]?.content);
			return text.includes("STOP_TASK")
				? { call: { name: "job_stop", arguments: { id: runningId } } }
				: {
						call: {
							name: "bash",
							arguments: text.includes("BACKGROUND_TASK")
								? { command: "sleep 30", background: true }
								: {
										command:
											"printf 'START_OF_OUTPUT\\n'; for i in {1..140}; do printf 'progress-%03d\\n' \"$i\"; done; printf 'FINAL_FAILURE\\n'; exit 7",
									},
						},
					};
		});
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("LONG_OUTPUT_TASK\r");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "command approval");
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "foreground result");
			expect(ui.screen()).toContain("退出码 7");
			expect(ui.screen()).toContain("FINAL_FAILURE");
			await ui.capture("command-collapsed");
			const collapsed = (ui.screen().match(/progress-\d{3}/g) ?? []).length;
			ui.send("\x0f");
			await ui.wait(() => (ui.screen().match(/progress-\d{3}/g) ?? []).length > collapsed + 5, "expanded log");
			await ui.capture("command-expanded");
			ui.send("\x0f");
			ui.send("BACKGROUND_TASK\r");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "background approval");
			ui.send("\x1b[B\r");
			await ui.wait(() => f.requests.length === 4 && ui.idle(), "background result");
			const result = JSON.parse(
				String(f.requests.at(-1)!.messages.findLast(message => message.role === "tool")!.content),
			) as { id: string; pid: number; status: string };
			expect(result.status).toBe("running");
			runningId = result.id;
			runningPid = result.pid;
			ui.send("STOP_TASK\r");
			await ui.wait(() => f.requests.length === 6 && ui.idle(), "stopped result");
			expect(ui.screen()).toContain("已取消");
			expect(() => process.kill(runningPid, 0)).toThrow();
			await ui.capture("command-background-stopped");
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	45_000,
);

const macPresetTest = process.platform === "darwin" ? test : test.skip;
const down = (count: number) => "\x1b[B".repeat(count);

macPresetTest(
	"real Mac Ink preset editor cancels drafts, saves after preview and binds only the next launch",
	async () => {
		const f = await fixture();
		const configFile = path.join(f.home, "config.json");
		await Bun.write(configFile, JSON.stringify(f.config));
		const configBefore = await Bun.file(configFile).text();
		let ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
		try {
			await ui.ready();
			ui.send("/preset create cancelled\r");
			await ui.wait(() => ui.screen().includes("选择起始模板"), "new cancelled template");
			ui.send(`${down(3)}\r`);
			await ui.wait(() => ui.screen().includes("编辑预设 cancelled"), "cancelled draft");
			ui.send("\x1b");
			await ui.wait(() => !ui.screen().includes("编辑预设 cancelled"), "draft cancelled");
			expect(await Bun.file(path.join(f.home, "presets/cancelled/preset.json")).exists()).toBe(false);
			ui.send("/preset create edited\r");
			await ui.wait(() => ui.screen().includes("选择起始模板"), "new saved template");
			ui.send(`${down(2)}\r`);
			await ui.wait(() => ui.screen().includes("编辑预设 edited"), "editable draft");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("预设显示名称"), "name input");
			ui.send("Mac saved preset\r");
			const selected = () =>
				ui
					.screen()
					.match(/❯ ([^│\n]+)/)?.[1]
					?.trim();
			await ui.wait(() => selected() === "显示名称", "preset editor returned to its options");
			for (let moves = 0; selected() !== "预览并保存" && moves < 20; moves++) {
				const before = selected();
				ui.send(down(1));
				await ui.wait(() => !!selected() && selected() !== before, "next preset option selected");
			}
			expect(selected()).toBe("预览并保存");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("预设差异"), "save preview");
			expect(await Bun.file(path.join(f.home, "presets/edited/preset.json")).exists()).toBe(false);
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("保存预设？"), "explicit save decision");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("预设已保存"), "saved draft");
			const saved = await Bun.file(path.join(f.home, "presets/edited/preset.json")).json();
			expect(saved.name).toBe("Mac saved preset");
			ui.send("/preset edit edited\r");
			await ui.wait(() => ui.screen().includes("编辑预设 edited"), "edit existing");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("预设显示名称"), "existing name input");
			ui.send("Discard this name\r");
			await ui.wait(() => ui.screen().includes("编辑预设 edited"), "unsaved existing edit");
			ui.send("\x1b");
			await ui.wait(() => !ui.screen().includes("编辑预设 edited"), "existing edit cancelled");
			expect(await Bun.file(path.join(f.home, "presets/edited/preset.json")).json()).toEqual(saved);
			ui.send("/preset bind edited\r");
			await ui.wait(() => ui.screen().includes("已设置下次启动默认：edited"), "bound default");
			expect(ui.screen()).toContain("预设 bare ·");
			await ui.capture("mac-preset-editor-bound");
			await ui.quit();
			await ui.close();
			ui = openTerminal(f.home, f.cwd);
			await ui.ready();
			expect(ui.screen()).toContain("预设 edited ·");
			ui.send("DEFAULT_LAUNCH\r");
			await ui.wait(() => f.requests.length === 1 && ui.idle(), "default preset model reply");
			await ui.quit();
			expect(await Bun.file(configFile).text()).toBe(configBefore);
			expect(f.requests[0]?.tools).toBeUndefined();
			expect(
				(await fs.readdir(path.join(f.home, "presets/edited/sessions"))).filter(file => file.endsWith(".jsonl")),
			).toHaveLength(1);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	60_000,
);

macPresetTest(
	"real Mac Ink same-terminal A/B/resume A isolates resources, tools, history, journals and resets full grants",
	async () => {
		const f = await fixture();
		f.config.model!.key = "coding";
		f.config.models = [{ ...f.config.model!, key: "review" }];
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const configBefore = await Bun.file(path.join(f.home, "config.json")).text();
		for (const id of ["a", "b"]) {
			await Bun.write(path.join(f.cwd, `${id}.md`), `MAC_RULE_${id.toUpperCase()}_ONLY`);
			await Bun.write(
				path.join(f.home, `presets/${id}/preset.json`),
				JSON.stringify({
					...builtinPreset("bare"),
					id,
					name: id,
					tools: id === "a" ? ["read", "write"] : ["read", "ls"],
					model: { default: "coding", allowed: id === "a" ? ["coding", "review"] : ["coding"] },
					resources: { instructions: [{ base: "workspace", path: `${id}.md` }], skills: [], appendSystem: [] },
				}),
			);
		}
		f.respond(request => {
			const last = request.messages.findLastIndex(message => message.role === "user");
			const user = JSON.stringify(request.messages[last]?.content);
			if (user.includes("MAC_A_WRITE") && !request.messages.slice(last + 1).some(message => message.role === "tool"))
				return { call: { name: "write", arguments: { path: "a-only.txt", content: "A_LOCAL_FILE\n" } } };
			if (
				user.includes("MAC_DENIED_FULL") &&
				!request.messages.slice(last + 1).some(message => message.role === "tool")
			)
				return { call: { name: "write", arguments: { path: "../full-only.txt", content: "MUST_NOT_WRITE\n" } } };
			return {
				text: user.includes("MAC_A_RESUME")
					? "MAC_A_RESUMED"
					: user.includes("MAC_B")
						? "MAC_B_DONE"
						: "MAC_A_DONE",
			};
		});
		const ui = openTerminal(f.home, f.cwd, ["--preset", "a"]);
		try {
			await ui.ready();
			ui.send("/model review max\r");
			await ui.wait(() => ui.screen().includes("当前模型 review") && ui.idle(), "A connection and effort changed");
			ui.send("/permissions full\r");
			// Wait for the dialog body and its selector options, not only the
			// title: the Ink render can paint the title before the rest.
			await ui.wait(
				() =>
					ui.screen().includes("切换到完整授权（无沙箱）？") &&
					ui.screen().includes("命令不再使用沙箱隔离") &&
					ui.screen().includes("Yes") &&
					ui.screen().includes("No"),
				"full access pre-decision confirmation",
			);
			expect(ui.screen()).toContain("计划模式仍禁止写入和命令执行");
			// The cursor starts on "No"; move to "Yes" explicitly.
			ui.send("\x1b[A\r");
			await ui.wait(() => ui.screen().includes("本会话已完整授权"), "isolated full grant");
			expect(ui.screen()).toContain("完整授权（无沙箱）");
			ui.send("MAC_A_WRITE PRIVATE_A_HISTORY\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "A file-only full turn");
			expect(await Bun.file(path.join(f.cwd, "a-only.txt")).text()).toBe("A_LOCAL_FILE\n");
			const aId = f.requestHeaders[0]!.sessionId!;
			ui.send("/plan\r");
			await ui.wait(() => ui.screen().includes("计划模式：禁止写入"), "A plan on");
			ui.send("/preset use b --new\r");
			await ui.wait(() => ui.screen().includes("继续切换") && ui.screen().includes("运行命令"), "preset preview");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("z9t · 预设 b ·") && ui.idle(), "same terminal B activated");
			expect(ui.screen()).toContain("手动授权");
			expect(ui.screen()).toContain("计划");
			ui.send("MAC_B PRIVATE_B_HISTORY\r");
			await ui.wait(() => f.requests.length === 3 && ui.idle(), "B isolated turn");
			const bId = f.requestHeaders[2]!.sessionId!;
			expect(bId).not.toBe(aId);
			ui.send(`/resume ${aId}\r`);
			await ui.wait(
				() => ui.screen().includes("z9t · 预设 a · 计划 · 手动授权 · 模型连接 review") && ui.idle(),
				"same terminal A resumed with its model connection and manual approval",
			);
			ui.send("MAC_A_RESUME\r");
			await ui.wait(() => f.requests.length === 4 && ui.idle(), "resumed A turn");
			await ui.capture("mac-same-terminal-a-resumed");
			expect(f.requestHeaders[3]?.sessionId).toBe(aId);
			expect(f.requests[3]?.model).toBe(f.config.model!.id);
			const wire: { reasoning_effort?: string } = JSON.parse(JSON.stringify(f.requests[3]));
			expect(wire.reasoning_effort).toBe("max");
			const bRequest = JSON.stringify(f.requests[2]);
			const resumed = JSON.stringify(f.requests[3]);
			expect(bRequest).toContain("MAC_RULE_B_ONLY");
			expect(bRequest).not.toMatch(/MAC_RULE_A_ONLY|PRIVATE_A_HISTORY/);
			expect(resumed).toContain("MAC_RULE_A_ONLY");
			expect(resumed).toContain("PRIVATE_A_HISTORY");
			expect(resumed).not.toMatch(/MAC_RULE_B_ONLY|PRIVATE_B_HISTORY/);
			expect(f.requests[2]?.tools?.map(tool => tool.function.name).sort()).toEqual([
				"ls",
				"read",
				"request_mcp",
				"request_skill",
				"request_tool",
			]);
			expect(f.requests[3]?.tools?.map(tool => tool.function.name).sort()).toEqual([
				"read",
				"request_mcp",
				"request_skill",
				"request_tool",
				"write",
			]);
			ui.send("/plan\r");
			await ui.wait(() => ui.screen().includes("已进入执行模式"), "resume execution to check reset full scope");
			ui.send("MAC_DENIED_FULL\r");
			await ui.wait(
				() => f.requests.length === 6 && ui.idle(),
				"resumed A rejects out-of-workspace full-only write",
			);
			expect(JSON.stringify(f.requests[5]?.messages.filter(message => message.role === "tool"))).toContain(
				"目标超出工作区或允许范围",
			);
			expect(await Bun.file(path.join(f.root, "full-only.txt")).exists()).toBe(false);
			ui.send("/plan\r");
			await ui.wait(() => ui.screen().includes("预设 a · 计划 · 手动授权"), "restore tested plan state");
			await ui.quit();
			expect(await Bun.file(path.join(f.home, "config.json")).text()).toBe(configBefore);
			for (const [id, key] of [
				[aId, "review"],
				[bId, "coding"],
			]) {
				const manifest = await Bun.file(path.join(f.home, "state", id!, "manifest.json")).json();
				expect(manifest.runtime.model.model).toBe(key);
				expect(manifest.runtime.plan).toBe(true);
				expect(JSON.stringify(manifest.runtime)).not.toContain("full");
				if (id === aId) expect(manifest.runtime.model.effort).toBe("max");
			}
			const aFiles = (await fs.readdir(path.join(f.home, "presets/a/sessions"))).filter(file =>
				file.endsWith(".jsonl"),
			);
			const bFiles = (await fs.readdir(path.join(f.home, "presets/b/sessions"))).filter(file =>
				file.endsWith(".jsonl"),
			);
			expect(aFiles).toHaveLength(1);
			expect(bFiles).toHaveLength(1);
			expect(await Bun.file(path.join(f.home, "presets/a/sessions", aFiles[0]!)).text()).not.toContain(
				"PRIVATE_B_HISTORY",
			);
			expect(await Bun.file(path.join(f.home, "presets/b/sessions", bFiles[0]!)).text()).not.toContain(
				"PRIVATE_A_HISTORY",
			);
			const aJournal = await JournalStore.open(path.join(f.home, "state", aId));
			const bJournal = await JournalStore.open(path.join(f.home, "state", bId));
			try {
				expect(aJournal.list().map(change => path.basename(change.path))).toEqual(["a-only.txt"]);
				expect(bJournal.list()).toEqual([]);
			} finally {
				aJournal.close();
				bJournal.close();
			}
		} finally {
			await ui.close();
			await f.close();
		}
	},
	60_000,
);

macPresetTest(
	"real Mac Ink preparation cancellation and invalid target preserve the source and existing target bytes",
	async () => {
		const f = await fixture();
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		const rule = path.join(f.cwd, "target.md");
		await Bun.write(rule, "MAC_TARGET_RULE");
		await Bun.write(
			path.join(f.home, "presets/target/preset.json"),
			JSON.stringify({
				...builtinPreset("bare"),
				id: "target",
				name: "target",
				tools: ["read"],
				resources: { instructions: [{ base: "workspace", path: "target.md" }], skills: [], appendSystem: [] },
			}),
		);
		let ui = openTerminal(f.home, f.cwd, ["--preset", "target"]);
		let locked: Database | undefined;
		try {
			await ui.ready();
			ui.send("PRIVATE_TARGET_HISTORY\r");
			await ui.wait(() => f.requests.length === 1 && ui.idle(), "seed target history");
			const targetId = f.requestHeaders[0]!.sessionId!;
			await ui.quit();
			await ui.close();
			const sessions = path.join(f.home, "presets/target/sessions");
			const targetFile = path.join(
				sessions,
				(await fs.readdir(sessions)).find(file => file.endsWith(".jsonl"))!,
			);
			const targetManifest = path.join(f.home, "state", targetId, "manifest.json");
			const transcriptBefore = await Bun.file(targetFile).text();
			const manifestBefore = await Bun.file(targetManifest).text();
			locked = new Database(path.join(f.home, "state", targetId, "changes.sqlite"));
			locked.run("BEGIN EXCLUSIVE");
			ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
			await ui.ready();
			ui.send("PRIVATE_SOURCE_HISTORY\r");
			await ui.wait(() => f.requests.length === 2 && ui.idle(), "source turn");
			const sourceId = f.requestHeaders[1]!.sessionId!;
			ui.send(`/resume ${targetId}\r`);
			await ui.wait(() => ui.screen().includes("正在准备预设，输入已冻结"), "target preparation frozen");
			const storage = new FileSessionStorage();
			await ui.wait(() => {
				const lease = storage.claimSession(targetId, targetFile);
				if (!lease) return true;
				lease();
				return false;
			}, "prepared target owns its session before blocked SQLite initialization");
			expect(f.requests).toHaveLength(2);
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("交接已取消，原会话保留"), "preparation cancelled");
			locked.run("ROLLBACK");
			locked.close();
			locked = undefined;
			expect(await Bun.file(targetFile).text()).toBe(transcriptBefore);
			expect(await Bun.file(targetManifest).text()).toBe(manifestBefore);
			expect((await fs.readdir(sessions)).filter(file => file.endsWith(".jsonl"))).toEqual([
				path.basename(targetFile),
			]);
			ui.send("AFTER_CANCEL\r");
			await ui.wait(() => f.requests.length === 3 && ui.idle(), "source answers after cancellation");
			expect(f.requestHeaders[2]?.sessionId).toBe(sourceId);
			expect(JSON.stringify(f.requests[2])).toContain("PRIVATE_SOURCE_HISTORY");
			expect(JSON.stringify(f.requests[2])).not.toContain("PRIVATE_TARGET_HISTORY");
			await fs.unlink(rule);
			ui.send(`/resume ${targetId}\r`);
			await ui.wait(
				// The preparing child writes raw ENOENT to shared stderr before its failed IPC.
				// Only the source's Error notification follows release of the frozen input.
				() => ui.screen().includes("Error: ENOENT") && ui.idle(),
				"source reports target compilation failure after releasing frozen input",
			);
			expect(await Bun.file(targetFile).text()).toBe(transcriptBefore);
			expect(await Bun.file(targetManifest).text()).toBe(manifestBefore);
			ui.send("AFTER_TARGET_FAILURE");
			await ui.wait(
				() =>
					ui
						.screen()
						.split("\n")
						.some(line => line.includes("› AFTER_TARGET_FAILURE")),
				"source editor accepts the exact post-failure draft",
			);
			ui.send("\r");
			await ui.wait(() => f.requests.length === 4 && ui.idle(), "source answers after target rejection");
			expect(f.requestHeaders[3]?.sessionId).toBe(sourceId);
			expect(f.requests[3]?.messages.findLast(message => message.role === "user")?.content).toEqual([
				{ type: "text", text: "AFTER_TARGET_FAILURE" },
			]);
			expect(ui.screen()).toContain("预设 bare ·");
			await ui.capture("mac-preparation-cancel-target-failure");
			await ui.quit();
		} finally {
			locked?.close();
			await ui.close();
			await f.close();
		}
	},
	60_000,
);

macPresetTest(
	"real Mac Ink handoff has closed an approved local HTTP MCP connection by the time the next preset is ready",
	async () => {
		const f = await fixture();
		const methods: string[] = [];
		let closed = 0;
		const remote = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				if (request.method === "DELETE") {
					closed++;
					return new Response(null, { status: 200 });
				}
				if (request.method !== "POST") return new Response(null, { status: 405 });
				const body = (await request.json()) as { method: string; id?: number | string };
				methods.push(body.method);
				if (body.id === undefined) return new Response(null, { status: 202 });
				const result =
					body.method === "initialize"
						? {
								protocolVersion: "2025-11-25",
								serverInfo: { name: "mac-local", version: "1" },
								capabilities: { tools: {} },
							}
						: { tools: [] };
				return Response.json(
					{ jsonrpc: "2.0", id: body.id, result },
					{ headers: { "Mcp-Session-Id": "mac-local-session" } },
				);
			},
		});
		f.config.permissions.allowNetwork = true;
		f.config.mcpServers = { local: { type: "http", url: `http://127.0.0.1:${remote.port}/mcp` } };
		await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
		await Bun.write(
			path.join(f.home, "presets/mcp-a/preset.json"),
			JSON.stringify({
				...builtinPreset("bare"),
				id: "mcp-a",
				name: "mcp-a",
				tools: ["mcp_list", "mcp_call"],
				mcpServers: ["local"],
			}),
		);
		const ui = openTerminal(f.home, f.cwd, ["--preset", "mcp-a"]);
		try {
			await ui.ready();
			expect(methods).toEqual([]);
			ui.send("/mcp\r");
			await ui.wait(() => ui.screen().includes("MCP 外部工具"), "MCP menu");
			ui.send(`${down(1)}\r`);
			await ui.wait(() => ui.screen().includes("当前会话中的服务"), "MCP server picker");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("仅本次允许"), "explicit local MCP approval");
			expect(methods).toEqual([]);
			ui.send("\x1b[B\r");
			await ui.wait(
				() => methods.includes("tools/list") && ui.screen().includes("MCP 工具及参数"),
				"MCP connected tools",
			);
			expect(methods).toEqual(["initialize", "notifications/initialized", "tools/list"]);
			ui.send("\x1b");
			await ui.wait(() => !ui.screen().includes("MCP 工具及参数"), "MCP tool view closed");
			ui.send("/preset use chat --new\r");
			await ui.wait(
				() => ui.screen().includes("继续切换") && ui.screen().includes("写入文件：不可用"),
				"chat preset preview",
			);
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("z9t · 预设 chat ·") && ui.idle(), "MCP-free chat active");
			expect(closed).toBe(1);
			expect(f.requests).toEqual([]);
			await ui.capture("mac-mcp-closed-on-handoff");
			await ui.quit();
			expect(closed).toBe(1);
		} finally {
			await ui.close();
			remote.stop(true);
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"/redo leaves the failed turn and files alone until an explicit retry is chosen",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		const file = Bun.file(path.join(f.cwd, "check.txt"));
		await Bun.write(file, "original");
		f.failModel(401, "failed once");
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("RETRY_TEST\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("failed once"), "failed model turn");
			expect(ui.screen()).toContain("认证");
			expect(ui.screen()).toContain("/model");
			expect(ui.screen()).toContain("/retry");
			expect(ui.screen()).not.toContain("Dismissed when");
			f.recoverModel();
			for (const cancel of ["\r", "\x1b"]) {
				ui.send("/redo\r");
				await ui.wait(() => ui.screen().includes("确认重试") || f.requests.length > 1, "redo dialog");
				expect(f.requests).toHaveLength(1);
				expect(ui.screen()).toContain("重新请求模型");
				expect(ui.screen()).toContain("文件");
				ui.send(cancel);
				await ui.wait(() => !ui.screen().includes("确认重试"), "redo cancelled");
				expect(f.requests).toHaveLength(1);
				expect(await file.text()).toBe("original");
			}
			ui.send("/redo\r");
			await ui.wait(() => ui.screen().includes("确认重试"), "retry offered again");
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("LOCAL_PRODUCT_OK"), "confirmed retry");
			expect(f.requests).toHaveLength(2);
			expect(f.requests[1]!.messages.filter(message => message.role === "user")).toHaveLength(1);
			ui.send("/redo\r");
			await ui.wait(() => ui.screen().includes("没有可重试"), "no more failed turn");
			expect(ui.screen()).not.toContain("确认重试");
			expect(f.requests).toHaveLength(2);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"/hotkeys shows product actions and the actual terminal shortcuts in Chinese",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		const ui = openTerminal(f.home, f.cwd, [], { cols: 80, rows: 24 });
		try {
			await ui.ready();
			ui.send("/hotkeys\r");
			await ui.wait(
				() => ui.screen().includes("快捷键 · /help 查看命令") && ui.screen().includes("Esc 返回"),
				"hotkeys open",
			);
			expect(ui.screen()).toContain("操作面板");
			expect(ui.screen()).toMatch(/(?:Ctrl\+|⌃)P/);
			expect(ui.screen()).toContain("F2");
			expect(ui.screen()).toContain("排队");
			expect(ui.screen()).toContain("引导");
			expect(ui.screen()).not.toContain("Keyboard Shortcuts");
			ui.send("\x1b");
			await ui.wait(() => ui.idle(), "hotkeys closed");
			expect(f.requests).toHaveLength(0);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	30_000,
);

test.skipIf(process.platform === "win32")(
	"F2 distinguishes identical same-minute sessions and previews before switching",
	async () => {
		const f = await fixture();
		try {
			f.respond(() => ({ text: `REPLY_${f.requests.length}` }));
			const modified = new Date(2026, 5, 2, 10, 30);
			for (let i = 0; i < 2; i++) {
				const saved = await f.run();
				expect(saved.code, saved.stderr).toBe(0);
				await fs.utimes(saved.result.sessionFile, modified, modified);
			}
			const ui = openTerminal(f.home, f.cwd);
			try {
				await ui.ready();
				ui.send("PRODUCT_HISTORY\r");
				await ui.wait(() => ui.idle() && ui.screen().includes("REPLY_3"), "fresh reply");
				expect(ui.screen()).not.toContain("已载入历史");
				const ids = f.requestHeaders.map(header => header.sessionId!.slice(-8));
				expect(ui.screen()).toContain(ids[2]!);
				ui.send("\x1bOQ");
				await ui.wait(
					() => ui.screen().includes("会话 · 当前工作区") && ui.screen().includes("Esc 返回"),
					"session picker",
				);
				const rows = ui
					.screen()
					.split("\n")
					.filter(row => row.includes("PRODUCT_HISTORY") && row.includes("2 条消息"));
				expect(rows, ui.screen()).toHaveLength(2);
				const times = rows.map(row => row.match(/\d{4}-\d\d-\d\d \d\d:\d\d/)?.[0]);
				expect(times[0]).toBeDefined();
				expect(times[1]).toBe(times[0]);
				expect(rows.join("\n")).toContain(ids[0]!);
				expect(rows.join("\n")).toContain(ids[1]!);
				expect(ui.screen()).toContain(ids[2]!);
				ui.send(ids[0]! + "\t");
				await ui.wait(() => ui.screen().includes("REPLY_1"), "read-only preview");
				expect(ui.screen()).not.toContain("REPLY_2");
				expect(ui.screen()).toContain("会话 · 当前工作区");
				ui.send("\r");
				await ui.wait(
					() => ui.idle() && ui.screen().includes("已载入历史") && ui.screen().includes("REPLY_1"),
					"selected history",
				);
				expect(ui.screen()).toContain(`会话 #${ids[0]}`);
				expect(f.requests).toHaveLength(3);
				ui.send("/new\r");
				await ui.wait(() => ui.screen().includes("已开始空白会话") && ui.idle(), "new session");
				ui.send("NEW_TURN\r");
				await ui.wait(() => ui.screen().includes("REPLY_4") && ui.idle(), "reply after /new");
				expect(ui.screen()).not.toContain("已载入历史");
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"cold --resume paints the saved transcript once and the next request carries it",
	async () => {
		const f = await fixture();
		try {
			const old = await f.run();
			expect(old.code, old.stderr).toBe(0);
			expect(f.requests).toHaveLength(1);
			const ui = openTerminal(f.home, f.cwd, ["--resume", old.result.sessionFile]);
			try {
				await ui.ready();
				await ui.wait(() => ui.screen().includes("PRODUCT_HISTORY"), "restored transcript");
				const screen = ui.screen();
				// The replays must not duplicate the saved turn on the first screen.
				expect(screen.split("LOCAL_PRODUCT_OK").length - 1).toBe(1);
				expect(screen).toContain("已载入历史");
				expect(screen).toContain("预设 legacy");
				expect(screen).toContain("目录");
				expect(screen).toContain(await fs.realpath(f.cwd));
				expect(screen).toContain("权限 手动授权");
				expect(screen).not.toContain("从一个任务开始");
				expect(f.requests).toHaveLength(1);
				ui.send("AFTER_COLD_RESUME\r");
				await ui.wait(() => f.requests.length === 2 && ui.idle(), "request after cold resume");
				const wire = JSON.stringify(f.requests[1]?.messages);
				expect(wire).toContain("PRODUCT_HISTORY");
				expect(wire).toContain("AFTER_COLD_RESUME");
				expect(f.requestHeaders[1]?.sessionId).toBe(f.requestHeaders[0]?.sessionId);
				await ui.capture("cold-resume");
				await ui.quit();
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	45_000,
);

for (const size of [
	{ cols: 80, rows: 24 },
	{ cols: 120, rows: 40 },
])
	test.skipIf(process.platform === "win32")(
		`read-only /help starts at the top, pages to the end and keeps the draft at ${size.cols}x${size.rows}`,
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "help-document-")));
			const home = path.join(root, "home");
			const cwd = path.join(root, "workspace");
			// An empty repository is enough for the read-only diff. No git process,
			// user templates or inherited Git configuration are needed for setup.
			const gitDir = path.join(cwd, ".git");
			await fs.mkdir(path.join(gitDir, "objects"), { recursive: true });
			await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
			await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
			const ui = openTerminal(home, cwd, ["--demo"], size);
			try {
				await ui.ready();
				ui.send("/help\r");
				await ui.wait(
					// A terminal frame can arrive in several chunks. Wait for both rows before checking their order.
					() => {
						const page = ui.screen();
						return page.includes("命令帮助") && page.includes("/help — 显示当前产品支持的命令") && page.includes("/retry");
					},
					"help shows the first command and retry on the first page",
				);
				const first = ui.screen();
				expect(first.indexOf("/help — 显示当前产品支持的命令")).toBeGreaterThanOrEqual(0);
				expect(first.indexOf("/retry")).toBeGreaterThan(first.indexOf("/help — 显示当前产品支持的命令"));
				if (size.rows < 40) expect(first).not.toContain("技能单独使用 $名称");
				expect(first).not.toMatch(/Ctrl\+G|external editor|提交/);
				ui.send("\x1b[F");
				await ui.wait(() => ui.screen().includes("技能单独使用 $名称"), "help reaches the last line");
				expect(ui.screen()).not.toMatch(/Ctrl\+G|external editor|提交/);
				ui.send("\x1b");
				await ui.wait(() => !ui.screen().includes("命令帮助"), "help closed with Esc");
				// A draft that is not submitted survives a read-only document overlay.
				ui.send("KEEP_DRAFT_TEXT");
				await ui.wait(() => ui.screen().includes("KEEP_DRAFT_TEXT"), "draft typed");
				ui.send("\x10");
				await ui.wait(() => ui.screen().includes("操作面板"), "palette open");
				ui.send("\x1b[B\x1b[B\x1b[B\r");
				await ui.wait(() => ui.screen().includes("文件差异 · 只读"), "read-only diff open");
				expect(ui.screen()).not.toMatch(/Ctrl\+G|external editor|提交/);
				ui.send("\x1b");
				await ui.wait(() => !ui.screen().includes("文件差异 · 只读"), "read-only diff closed");
				expect(ui.screen()).toContain("KEEP_DRAFT_TEXT");
				await ui.capture(`help-document-${size.cols}x${size.rows}`);
				ui.send("\x15");
				await Bun.sleep(100);
				await ui.quit();
			} finally {
				await ui.close();
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		45_000,
	);

test.skipIf(process.platform === "win32")(
	"named-preset F2 A→B→A keeps the unsent draft in-process",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
			try {
				await ui.ready();
				ui.send("PRESET_DRAFT_HISTORY\r");
				await ui.wait(() => f.requests.length === 1 && ui.idle(), "A history turn");
				ui.send("UNSENT_F2_DRAFT");
				await ui.wait(() => ui.screen().includes("UNSENT_F2_DRAFT"), "draft typed");
				// F2 → new session B in the same named preset.
				ui.send("\x1bOQ");
				await ui.wait(() => ui.screen().includes("会话 · 当前工作区"), "session picker A→B");
				ui.send("\r");
				await ui.wait(
					() => ui.screen().includes("从一个任务开始") && ui.idle(),
					"new session in the same preset",
				);
				// Let the picker's dispatch/refresh finish so the next F2 is not
				// swallowed while the shell is still busy with /new.
				await Bun.sleep(400);
				// F2 → back to A: must stay in-process and restore the draft.
				ui.send("\x1bOQ");
				await ui.wait(
					() =>
						ui.screen().includes("会话 · 当前工作区") && ui.screen().includes("PRESET_DRAFT_HISTORY"),
					"session picker B→A",
				);
				await Bun.sleep(150);
				ui.send("\x1b[B\r");
				await ui.wait(
					() => ui.screen().includes("UNSENT_F2_DRAFT") && ui.screen().includes("PRESET_DRAFT_HISTORY"),
					"draft and history restored in A",
				);
				expect(ui.screen()).toContain("已载入历史");
				expect(ui.output()).not.toContain("正在准备预设");
				expect(f.requests).toHaveLength(1);
				await ui.capture("named-preset-draft-roundtrip");
				ui.send("\x15");
				await Bun.sleep(100);
				await ui.quit();
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	45_000,
);

test.skipIf(process.platform === "win32")(
	"cross-preset A→chat→bare carries a parked draft back to its session",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const png = path.join(f.root, "pasted.png");
			await Bun.write(
				png,
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					"base64",
				),
			);
			const ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
			try {
				await ui.ready();
				ui.send("BARE_HISTORY\r");
				await ui.wait(() => f.requests.length === 1 && ui.idle(), "bare history turn");
				const aId = f.requestHeaders[0]!.sessionId!;
				ui.send("PARKED_A_DRAFT ");
				ui.send(`\x1b[200~${png}\x1b[201~`);
				await ui.wait(
					() => ui.screen().includes("PARKED_A_DRAFT") && ui.screen().includes("🖼 #1"),
					"image draft typed in A",
				);
				// F2 parks A's draft behind a new session B in the same preset.
				ui.send("\x1bOQ");
				await ui.wait(() => ui.screen().includes("会话 · 当前工作区"), "session picker");
				ui.send("\r");
				await ui.wait(() => ui.screen().includes("从一个任务开始") && ui.idle(), "new session B");
				await Bun.sleep(400);
				// The active editor is empty; A's draft exists only in the parked map.
				const chatMark = ui.output().length;
				ui.send("/preset use chat --new\r");
				await ui.wait(
					() =>
						ui.screen().includes("切换到预设 chat") &&
						ui.screen().includes("继续切换") &&
						ui.screen().includes("取消"),
					"chat preset confirmation",
				);
				ui.send("\r");
				await ui.wait(
					() =>
						ui.screen().includes("z9t · 预设 chat ·") &&
						ui.idle() &&
						ui.output().slice(chatMark).includes("输入已就绪"),
					"chat handoff ready",
				);
				const bareMark = ui.output().length;
				ui.send("/preset use bare --new\r");
				await ui.wait(
					() =>
						ui.screen().includes("切换到预设 bare") &&
						ui.screen().includes("继续切换") &&
						ui.screen().includes("取消"),
					"bare preset confirmation",
				);
				ui.send("\r");
				await ui.wait(
					() =>
						ui.screen().includes("z9t · 预设 bare ·") &&
						ui.idle() &&
						ui.output().slice(bareMark).includes("输入已就绪"),
					"bare handoff ready",
				);
				ui.send(`/resume ${aId}\r`);
				await ui.wait(
					() =>
						ui.screen().includes("PARKED_A_DRAFT") &&
						ui.screen().includes("🖼 #1") &&
						ui.screen().includes("BARE_HISTORY") &&
						ui.idle(),
					"parked image draft restored after two handoffs",
				);
				expect(f.requests).toHaveLength(1);
				await ui.capture("cross-preset-parked-draft");
				ui.send("\x15");
				await Bun.sleep(100);
				await ui.quit();
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"keys typed while the preset handoff is frozen are reported by the target, not only on cancel",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
			try {
				await ui.ready();
				const chatMark = ui.output().length;
				ui.send("/preset use chat --new\r");
				await ui.wait(
					() =>
						ui.screen().includes("切换到预设 chat") &&
						ui.screen().includes("继续切换") &&
						ui.screen().includes("取消"),
					"chat preset confirmation",
				);
				ui.send("\r");
				await ui.wait(() => ui.screen().includes("正在准备预设，输入已冻结"), "handoff input frozen");
				for (let index = 0; index < 20; index++) {
					ui.send("x");
					await Bun.sleep(25);
				}
				await ui.wait(
					() =>
						ui.screen().includes("z9t · 预设 chat ·") &&
						ui.idle() &&
						ui.output().slice(chatMark).includes("输入已就绪"),
					"chat handoff ready",
				);
				expect(ui.output().slice(chatMark)).toContain("切换期间的按键未录入");
				await ui.quit();
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"cancelling the preset switch confirmation keeps the original session ready",
	async () => {
		const f = await fixture();
		try {
			await Bun.write(path.join(f.home, "config.json"), JSON.stringify(f.config));
			const ui = openTerminal(f.home, f.cwd, ["--preset", "bare"]);
			try {
				await ui.ready();
				ui.send("CANCEL_PRESET_HISTORY\r");
				await ui.wait(() => f.requests.length === 1 && ui.idle(), "original session history turn");
				const originalId = f.requestHeaders[0]!.sessionId!;
				const switchMark = ui.output().length;
				ui.send("/preset use chat --new\r");
				await ui.wait(
					() =>
						ui.screen().includes("切换到预设 chat") &&
						ui.screen().includes("继续切换") &&
						ui.screen().includes("取消"),
					"chat preset confirmation",
				);
				// Cursor starts on 继续切换; move to 取消 explicitly.
				ui.send("\x1b[B\r");
				await ui.wait(
					() =>
						!ui.screen().includes("继续切换") &&
						ui.screen().includes("z9t · 预设 bare ·") &&
						ui.idle(),
					"cancel returns to original session",
				);
				expect(ui.output().slice(switchMark)).not.toContain("输入已就绪");
				expect(f.requests).toHaveLength(1);
				ui.send("STILL_IN_BARE_SESSION\r");
				await ui.wait(() => f.requests.length === 2 && ui.idle(), "original session accepts next turn");
				expect(f.requestHeaders[1]?.sessionId).toBe(originalId);
				expect(f.requests[1]?.messages.findLast(message => message.role === "user")?.content).toEqual([
					{ type: "text", text: "STILL_IN_BARE_SESSION" },
				]);
				await ui.quit();
			} finally {
				await ui.close();
			}
		} finally {
			await f.close();
		}
	},
	60_000,
);

test.skipIf(process.platform === "win32")(
	"review a plan before sending an approved version in the terminal",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		f.respond(() => ({ text: f.requests.length === 1 ? "PLAN_TEXT_ONLY" : "PLAN_STARTED" }));
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("/plan on\r");
			await ui.wait(() => ui.screen().includes("禁止写入") && ui.idle(), "plan on");
			ui.send("只读方案\r");
			await ui.wait(() => ui.screen().includes("PLAN_TEXT_ONLY") && ui.idle(), "plan proposed");
			ui.send("/plan submit\r");
			await ui.wait(() => ui.screen().includes("已设为待审计划") && ui.idle(), "plan submitted");
			ui.send("/plan review\r");
			await ui.wait(() => ui.screen().includes("计划 · 第 1 版"), "read plan");
			ui.send("\x1b");
			await ui.wait(() => ui.screen().includes("确认并执行第 1 版"), "review decisions");
			expect(f.requests).toHaveLength(1);
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.screen().includes("PLAN_STARTED") && ui.idle(), "execution");
			expect(JSON.stringify(f.requests[1]?.messages.at(-1))).toContain("PLAN_TEXT_ONLY");
			await ui.quit();
		} finally {
			await ui.close();
			await f.close();
		}
	},
	40000,
);

test.skipIf(process.platform === "win32")(
	"terminal /undo --history previews an older file without changing either file when cancelled",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		f.respond(request => {
			if (request.messages.at(-1)?.role === "tool") return { text: "WRITE_DONE_" + f.requests.length };
			const path = f.requests.length === 1 ? "earlier.txt" : "newer.txt";
			return { call: { name: "write", arguments: { path, content: "content of " + path } } };
		});
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			for (const i of [1, 2]) {
				ui.send("WRITE_" + i + "\r");
				await ui.wait(() => ui.screen().includes("仅本次允许"), "confirm write");
				ui.send("\x1b[B\r");
				await ui.wait(() => ui.idle() && ui.screen().includes("WRITE_DONE_" + i * 2), "write complete");
			}
			ui.send("/fork\r");
			await ui.wait(() => ui.screen().includes("选择已完成的回复"), "branch picker");
			ui.send("\x1b[B\r");
			await ui.wait(
				() => ui.screen().includes("预览文件恢复") && ui.screen().includes("earlier.txt"),
				"linked file",
			);
			ui.send("\x1b");
			await ui.wait(() => ui.idle() && !ui.screen().includes("仅从此处创建对话分支"), "cancel branch");
			ui.send("/undo --history\r");
			await ui.wait(() => ui.screen().includes("文件修改与恢复"), "turn selector");
			ui.send("\r");
			await ui.wait(() => ui.screen().includes("恢复预览") && ui.screen().includes("earlier.txt"), "older preview");
			ui.send("\x1b");
			await ui.wait(() => ui.idle() && ui.screen().includes("已取消恢复"), "cancel preview");
			for (const file of ["earlier.txt", "newer.txt"])
				expect(await Bun.file(path.join(f.cwd, file)).text()).toContain("content of " + file);
			expect(f.requests).toHaveLength(4);
		} finally {
			await ui.close();
			await f.close();
		}
	},
	35_000,
);

test.skipIf(process.platform === "win32")(
	"custom service setup can be cancelled before login and from a conversation without sending a message",
	async () => {
		const f = await fixture();
		try {
			await saveConfig(f.home, f.config);
			const setup = openTerminal(f.home, f.cwd, ["connections"]);
			try {
				await setup.wait(() => setup.screen().includes("添加自定义连接"), "connection wizard");
				setup.send("\x1b");
				expect(await setup.exited).toBe(0);
			} finally {
				await setup.close();
			}
			const ui = openTerminal(f.home, f.cwd);
			try {
				await ui.ready();
				ui.send("/connections\r");
				await ui.wait(() => ui.screen().includes("添加自定义连接"), "open settings");
				ui.send("\x1b");
				await ui.wait(() => ui.idle() && !ui.screen().includes("添加自定义连接"), "dismiss");
				await ui.quit();
			} finally {
				await ui.close();
			}
			expect(f.requests).toHaveLength(0);
		} finally {
			await f.close();
		}
	},
	25000,
);

test.skipIf(process.platform === "win32")(
	"busy F2 parks a draft in the previewed session without sending it into a running request",
	async () => {
		const f = await fixture();
		await saveConfig(f.home, f.config);
		f.respond(() => (f.requests.length === 1 ? { text: "PREVIEW_REPLY" } : { text: "RUN_DONE", delayMs: 4500 }));
		const ui = openTerminal(f.home, f.cwd);
		try {
			await ui.ready();
			ui.send("PREVIEW_QUESTION\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("PREVIEW_REPLY"), "saved session");
			ui.send("/new\r");
			await ui.wait(() => ui.idle() && ui.screen().includes("已开始空白会话"), "new session");
			ui.send("ACTIVE_REQUEST\r");
			await ui.wait(() => f.requests.length === 2, "running request");
			ui.send("PRESERVE_ACTIVE_DRAFT");
			await ui.wait(() => ui.screen().includes("PRESERVE_ACTIVE_DRAFT"), "current draft");
			ui.send("\x1bOQ");
			await ui.wait(() => ui.screen().includes("会话 · 当前工作区"), "busy session list");
			ui.send("\x1b[B\r");
			await ui.wait(() => ui.screen().includes("PREVIEW_REPLY") && ui.screen().includes("起草"), "preview draft");
			ui.send("DRAFT_FOR_PREVIEW\r");
			await ui.wait(
				() => ui.screen().includes("PRESERVE_ACTIVE_DRAFT") && !ui.screen().includes("DRAFT_FOR_PREVIEW"),
				"back to owner",
			);
			await ui.wait(() => ui.idle() && ui.screen().includes("RUN_DONE"), "finished");
			ui.send("\x1bOQ");
			await ui.wait(() => ui.screen().includes("会话 · 当前工作区"), "select after completion");
			ui.send("\x1b[B\r");
			await ui.wait(
				() => ui.idle() && ui.screen().includes("DRAFT_FOR_PREVIEW") && ui.screen().includes("PREVIEW_REPLY"),
				"draft restored",
			);
			expect(f.requests).toHaveLength(2);
			expect(ui.screen()).not.toContain("PRESERVE_ACTIVE_DRAFT");
		} finally {
			await ui.close();
			await f.close();
		}
	},
	35_000,
);
