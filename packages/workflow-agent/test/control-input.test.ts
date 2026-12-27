import { expect, test } from "bun:test";
import { classifyProductInput, parseProductCommand, parseProductSkill } from "../src/control/input";

const NO_CAPABILITIES = {};

test("slash commands parse separately from prompts and paths", () => {
	expect(parseProductCommand("/help")).toEqual({ name: "help", args: "" });
	expect(parseProductCommand("/plan 只读计划")).toEqual({ name: "plan", args: "只读计划" });
	expect(parseProductCommand("/model:deepseek-v4.1-flash")).toEqual({
		name: "model:deepseek-v4.1-flash",
		args: "",
	});
	expect(parseProductCommand("/e/myagent/my_agent")).toBeUndefined();
	expect(parseProductCommand("src/index.ts")).toBeUndefined();
});

test("dollar skill syntax parses separately from slash commands", () => {
	expect(parseProductSkill("$review 检查这个改动")).toEqual({ name: "review", args: "检查这个改动" });
	expect(parseProductSkill("  $review")).toEqual({ name: "review", args: "" });
	expect(parseProductSkill("$")).toBeUndefined();
	expect(parseProductSkill("/help")).toBeUndefined();
});

test("user text becomes a prompt and sets the user task", () => {
	const decision = classifyProductInput({ text: "修复这个 bug", source: "interactive" }, NO_CAPABILITIES);
	expect(decision).toEqual({ kind: "prompt", text: "修复这个 bug", userTask: "修复这个 bug" });
});

test("extension-origin text never becomes the user task", () => {
	const decision = classifyProductInput({ text: "模型注入的文本", source: "extension" }, NO_CAPABILITIES);
	expect(decision).toEqual({ kind: "prompt", text: "模型注入的文本" });
});

test("model-origin guarded commands stay handled and never reach the model", () => {
	for (const text of [
		"/model deepseek",
		"/connections",
		"/plan off",
		"/agent-plan",
		"/preset use x",
		"/resume",
		"/new",
		"/fork",
		"/goal 继续",
		"/permissions full",
		"/code-mode on",
		"/project resume 1",
	]) {
		const decision = classifyProductInput({ text, source: "extension" }, NO_CAPABILITIES);
		expect(decision.kind).toBe("handled");
		if (decision.kind === "handled") expect(decision.notice?.level).toBe("error");
	}
});

test("a registered skill routes to the native skill dispatcher", () => {
	const decision = classifyProductInput(
		{ text: "$review 检查这个改动", source: "interactive" },
		{ selectedSkills: ["review"], agentMenu: true },
	);
	expect(decision).toEqual({
		kind: "skill",
		text: "$review 检查这个改动",
		skill: { name: "review", args: "检查这个改动" },
		mode: "registered",
		userTask: "$review 检查这个改动",
	});
});

test("an available but unselected skill needs a temporary grant", () => {
	const decision = classifyProductInput(
		{ text: "$docs 写说明", source: "interactive" },
		{ availableSkills: ["docs"], selectedSkills: [] },
	);
	expect(decision.kind).toBe("skill");
	if (decision.kind === "skill") {
		expect(decision.mode).toBe("temporary");
		expect(decision.userTask).toBe("$docs 写说明");
	}
});

test("an unknown skill from the model is rejected instead of prompted", () => {
	const decision = classifyProductInput({ text: "$missing hi", source: "extension" }, { selectedSkills: [] });
	expect(decision.kind).toBe("handled");
});

test("a bare dollar sign explains the skill syntax without sending anything", () => {
	const decision = classifyProductInput({ text: "$", source: "interactive" }, NO_CAPABILITIES);
	expect(decision.kind).toBe("handled");
	if (decision.kind === "handled") expect(decision.restoreDraft).toBe(true);
});

test("shell variables and currency stay ordinary prompts", () => {
	for (const text of [
		"$HOME",
		"$HOME 的作用",
		"$HOME/project",
		"$PATH/bin",
		"$RANDOM",
		"$IFS 是什么意思",
		"$PS1 怎么设置",
		"$ZSH_VERSION",
		"$50 是价格",
	]) {
		const decision = classifyProductInput({ text, source: "interactive" }, NO_CAPABILITIES);
		expect(decision.kind, text).toBe("prompt");
	}
});

test("a registered skill wins over a shell-variable-looking name", () => {
	const selected = classifyProductInput(
		{ text: "$HOME 整理目录", source: "interactive" },
		{ selectedSkills: ["HOME"] },
	);
	expect(selected.kind).toBe("skill");
	const available = classifyProductInput(
		{ text: "$HOME 整理目录", source: "interactive" },
		{ availableSkills: ["HOME"], selectedSkills: [] },
	);
	expect(available.kind).toBe("skill");
	if (available.kind === "skill") expect(available.mode).toBe("temporary");
});

test("an unknown skill is rejected and asks the editor to restore the draft", () => {
	const decision = classifyProductInput({ text: "$SKILL_BAD 一段需求", source: "interactive" }, NO_CAPABILITIES);
	expect(decision.kind).toBe("handled");
	if (decision.kind === "handled") {
		expect(decision.notice?.level).toBe("error");
		expect(decision.restoreDraft).toBe(true);
	}
});

test("commands outside the surface whitelist keep the input and never call the model", () => {
	const decision = classifyProductInput(
		{ text: "/mcp temporary", source: "interactive" },
		{ commands: new Set(["help", "plan", "model", "effort", "permissions"]) },
	);
	expect(decision.kind).toBe("handled");
	if (decision.kind === "handled") {
		expect(decision.notice?.level).toBe("warning");
		expect(decision.notice?.message).toContain("/mcp");
	}
});

test("an argument-less /agent opens the terminal menu only when the surface supports it", () => {
	const menu = classifyProductInput({ text: "/agent", source: "interactive" }, { agentMenu: true });
	expect(menu).toEqual({ kind: "menu", text: "/agent", menu: "agent" });
	const withoutMenu = classifyProductInput({ text: "/agent", source: "interactive" }, { agentMenu: false });
	expect(withoutMenu.kind).toBe("command");
});

test("agent arguments still flow to the product command handler", () => {
	const decision = classifyProductInput({ text: "/agent plan", source: "interactive" }, { agentMenu: true });
	expect(decision.kind).toBe("command");
	if (decision.kind === "command") expect(decision.command).toEqual({ name: "agent", args: "plan" });
});
