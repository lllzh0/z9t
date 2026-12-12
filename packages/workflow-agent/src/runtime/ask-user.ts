import {
	MAX_INTERACTION_OPTION_CHARS,
	MAX_INTERACTION_OPTIONS,
	MAX_INTERACTION_TITLE_CHARS,
} from "@z9t/workflow-ui-protocol";

export interface AskUserPrompt {
	question: string;
	options?: string[];
}

/** C0 controls and DEL cannot survive the option-label protocol parser. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * The model owns ask_user input, so reject oversized or empty fields here with
 * a visible tool error before an interaction is created. The pending-card
 * validator uses the same bounds; a mismatch would otherwise drop the card and
 * strand the model waiting for an answer.
 */
export function askUserPrompt(input: { question: string; options?: readonly string[] }): AskUserPrompt {
	const question = input.question.trim();
	if (!question) throw new Error("问题不能为空。");
	if (question.includes("\0")) throw new Error("问题包含无效字符，请重新提问。");
	if (question.length > MAX_INTERACTION_TITLE_CHARS)
		throw new Error(`问题过长（最多 ${MAX_INTERACTION_TITLE_CHARS} 字），请拆成更短的问题。`);
	if (input.options === undefined) return { question };
	if (input.options.length > MAX_INTERACTION_OPTIONS)
		throw new Error(`选项最多 ${MAX_INTERACTION_OPTIONS} 个，请减少选项或改用自由回答。`);
	const options = input.options.map(option => option.trim());
	if (options.some(option => !option)) throw new Error("选项不能为空字符串。");
	if (options.some(option => CONTROL_CHARS.test(option)))
		throw new Error("选项包含换行、制表符或其它控制字符；请改成单行文本。");
	if (options.some(option => option.length > MAX_INTERACTION_OPTION_CHARS))
		throw new Error(`选项过长（每个最多 ${MAX_INTERACTION_OPTION_CHARS} 字），请缩短选项。`);
	return { question, options };
}
