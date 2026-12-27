import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isTerminalTextAssistantAnswer } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import { digest, redact } from "../storage";
import executePlan from "../prompts/execute-plan.md" with { type: "text" };

const PLAN = "z9t.plan.answer";
const APPLIED = "z9t.plan.started";
export interface PlanDocument {
	id: string;
	version: number;
	text: string;
	started?: boolean;
}

// Store references, not a second copy of the conversation. The marker is
// never sent to a model and only makes sense on the originating branch.
export function recordPlan(manager: SessionManager): void {
	const entry = manager.getBranchView().findLast(item => item.type === "message");
	if (entry?.type !== "message" || !isTerminalTextAssistantAnswer(entry.message)) return;
	manager.appendCustomEntry(PLAN, entry.id);
}

const cache = new WeakMap<SessionManager, { leaf: string | null; docs: PlanDocument[] }>();
export function planDocuments(manager: SessionManager): PlanDocument[] {
	const leaf = manager.getLeafId();
	const previous = cache.get(manager);
	if (previous && previous.leaf === leaf) return previous.docs;
	const docs: PlanDocument[] = [];
	for (const marker of manager.getBranchView()) {
		if (marker.type !== "custom" || typeof marker.data !== "string") continue;
		if (marker.customType === APPLIED) {
			const last = docs.at(-1);
			if (last && last.id === marker.data) last.started = true;
			continue;
		}
		if (marker.customType !== PLAN) continue;
		const entry = manager.getEntry(marker.data);
		if (entry?.type !== "message" || !isTerminalTextAssistantAnswer(entry.message)) continue;
		const raw = entry.message.content
			.filter(item => item.type === "text")
			.map(item => item.text)
			.join("\n");
		const text = sanitizeText(String(redact(raw))).trim();
		if (!text) continue;
		const id = digest(JSON.stringify([manager.getSessionId(), marker.id, text]));
		docs.push({ id, version: docs.length + 1, text });
	}
	cache.set(manager, { leaf, docs });
	return docs;
}

export function latestPlan(manager: SessionManager) {
	const doc = planDocuments(manager).at(-1);
	return doc && { id: doc.id, version: doc.version, started: doc.started };
}

export function readPlan(manager: SessionManager, id: string) {
	const docs = planDocuments(manager);
	const document = docs.find(doc => doc.id === id);
	if (!document) throw new Error("找不到该版本的计划，请重新打开。");
	if (document.text.length > 128000) throw new Error("计划过长，请查看原回复并让模型缩短后重新提交。");
	return { document, versions: docs.map(({ id, version, started }) => ({ id, version, started })) };
}

export function executionPrompt(manager: SessionManager, id: string): string {
	const latest = latestPlan(manager);
	if (!latest || latest.id !== id || latest.started) throw new Error("计划已更新或执行过，请重新核对最新版本。");
	const { document } = readPlan(manager, id);
	// Model-generated @paths must not be interpreted as user requests to attach local files.
	const text = JSON.stringify(document.text).replaceAll("@", "\\u0040");
	return prompt.render(executePlan, { version: document.version, text });
}

export function markStarted(manager: SessionManager, id: string): void {
	manager.appendCustomEntry(APPLIED, id);
}
