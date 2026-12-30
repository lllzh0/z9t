import { expect, test } from "bun:test";
import { currentCriteria, reviseCriteria, recordEvidence, criterionResults, signOff } from "../src/acceptance";

const clean = { kind: "commit" as const, commit: "fixture-head" };
const edited = { kind: "working" as const, base: "fixture-head", digest: "changed" };
const at = 100;
const source = { kind: "test" as const, id: "suite", revision: "1", available: true };
const context = { revisionRef: clean, sources: [source], runId: "run-1" };
const original = reviseCriteria([], [{ text: "显示结果" }, { text: "显示结果" }, { text: "保留草稿" }], at);
const [first, second, third] = currentCriteria(original).items;
const proof = recordEvidence(original, [], {
	...context,
	id: "result",
	criterionIds: [first.id],
	criteriaVersion: 1,
	verdict: "pass",
	summary: "✓ 第一个同名条件",
	source,
	at: 101,
});
test("C-03 identical wording has independent identities, and reordering preserves the earlier signed scope", () => {
	expect(first.id).not.toBe(second.id);
	expect(criterionResults(original, proof, context).map(x => x.state)).toEqual(["pass", "untested", "untested"]);
	const signed = signOff(original, proof, context, {
		confirmed: true,
		summary: "只签收有依据的部分，其余保留例外",
		exceptions: [
			{ criterionId: second.id, reason: "只检查了第一项" },
			{ criterionId: third.id, reason: "未验证输入场景" },
		],
	});
	const reordered = reviseCriteria(original, [second, first, third], 103);
	expect(currentCriteria(reordered).version).toBe(2);
	expect(currentCriteria(reordered).items.map(x => x.id)).toEqual([second.id, first.id, third.id]);
	expect(signed.criteriaVersion).toBe(1);
	expect(signed.conditions.map(c => c.state)).toEqual(["pass", "untested", "untested"]);
	expect(criterionResults(reordered, proof, context).map(c => c.state)).toEqual(["untested", "stale", "untested"]);
	expect(reviseCriteria(reordered, [second, first, third], 104)).toBe(reordered);
	expect(() => reviseCriteria(reordered, [first, first], 105)).toThrow();
});
test("C-04 changes to dirty files, unknown versions, missing artifacts and different sources cannot keep a green result", () => {
	for (const ctx of [
		{ ...context, revisionRef: edited },
		{ ...context, revisionRef: { kind: "unknown" as const } },
		{ ...context, sources: [] },
		{ ...context, sources: [{ ...source, available: false }] },
		{ ...context, sources: [{ ...source, revision: "2" }] },
		{ ...context, runId: "new-run" },
	])
		expect(criterionResults(original, proof, ctx)[0].state).toBe("stale");
	expect(criterionResults(original, proof, { ...context, sources: [] })[0].canOpen).toBe(false);
	expect(criterionResults(original, proof, context)[0].state).toBe("pass");
});
test("failure forbids sign-off, missing coverage needs explicit reasons, and an agent cannot sign", () => {
	const bad = recordEvidence(original, proof, {
		...context,
		id: "failure",
		criterionIds: [third.id],
		criteriaVersion: 1,
		verdict: "fail",
		summary: "断言失败",
		source,
		at: 108,
	});
	const decision = {
		confirmed: true,
		summary: "人工验收",
		exceptions: [
			{ criterionId: second.id, reason: "手动覆盖" },
			{ criterionId: third.id, reason: "外部依赖" },
		],
	};
	expect(() => signOff(original, bad, context, decision)).toThrow("失败");
	expect(() => signOff(original, proof, context, { ...decision, exceptions: [] })).toThrow("例外");
	expect(() => signOff(original, proof, context, { ...decision, confirmed: false })).toThrow("确认");
	expect(() =>
		recordEvidence(original, [], {
			...context,
			id: "a",
			criterionIds: ["no-such-id"],
			criteriaVersion: 1,
			verdict: "pass",
			summary: "未知条件",
			source,
			at: 103,
		}),
	).toThrow();
});
