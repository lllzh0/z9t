import { expect, test } from "bun:test";
import {
	MAX_INTERACTION_OPTION_CHARS,
	MAX_INTERACTION_OPTIONS,
	MAX_INTERACTION_TITLE_CHARS,
} from "@z9t/workflow-ui-protocol";
import { askUserPrompt } from "../src/runtime/ask-user";

test("501-character questions and option labels are accepted and trimmed", () => {
	const question = `  ${"问".repeat(501)}  `;
	const options = Array.from({ length: MAX_INTERACTION_OPTIONS }, (_, index) =>
		index === 0 ? `  ${"选".repeat(501)}  ` : `选项 ${index}`,
	);
	const prompt = askUserPrompt({ question, options });
	expect(prompt.question).toBe("问".repeat(501));
	expect(prompt.options?.[0]).toBe("选".repeat(501));
	expect(prompt.options).toHaveLength(MAX_INTERACTION_OPTIONS);
});

test("oversized questions and too many options fail with a model-visible error", () => {
	expect(() => askUserPrompt({ question: "问".repeat(MAX_INTERACTION_TITLE_CHARS + 1) })).toThrow("问题过长");
	expect(() =>
		askUserPrompt({
			question: "问题",
			options: Array.from({ length: MAX_INTERACTION_OPTIONS + 1 }, (_, index) => `选项 ${index}`),
		}),
	).toThrow("最多");
	expect(() =>
		askUserPrompt({ question: "问题", options: ["x".repeat(MAX_INTERACTION_OPTION_CHARS + 1)] }),
	).toThrow("选项过长");
});

test("blank or invalid options never open a card", () => {
	expect(() => askUserPrompt({ question: "  " })).toThrow("问题不能为空");
	expect(() => askUserPrompt({ question: "问题", options: ["  "] })).toThrow("选项不能为空");
	for (const option of ["ok\0bad", "line\nbreak", "tab\there", "esc\x1b[31m", "del\x7f"]) {
		expect(() => askUserPrompt({ question: "问题", options: [option] })).toThrow("控制字符");
	}
});
