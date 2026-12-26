import { expect } from "bun:test";
import type { WireRequest } from "./helpers";

export const POLICY_HEADING = "## 回答展示策略";

export function textParts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content.flatMap(part => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []));
}

export function systemPromptText(request: WireRequest): string {
	return request.messages
		.filter(message => message.role === "system")
		.flatMap(message => textParts(message.content))
		.join("\n");
}

/** The mode-specific rules only; catalog, example, time and request ids are excluded. */
export function policySection(system: string): string {
	const start = system.indexOf(POLICY_HEADING);
	if (start < 0) return "";
	const section = system.slice(start);
	const nextHeading = section.slice(POLICY_HEADING.length).search(/\n## /u);
	return (nextHeading < 0 ? section : section.slice(0, POLICY_HEADING.length + nextHeading)).trim();
}

/** The heading and the protocol example alone do not tell the model when to use cards. */
export function expectAutoPolicy(system: string): void {
	const policy = policySection(system);
	expect(policy).toContain("回答展示策略（auto）");
	expect(policy).toMatch(/仅在.*比较.*趋势.*试算.*插入卡片/u);
	expect(policy).toContain("默认使用普通 Markdown");
	expect(policy).not.toContain("优先使用卡片");
	expect(system).toContain("```z9t-ui");
}
