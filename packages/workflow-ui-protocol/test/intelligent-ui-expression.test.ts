import { describe, expect, test } from "bun:test";
import { UI_MAX_EXPR_CHARS } from "../src/intelligent-ui/contract";
import {
	compileUiExpression,
	evaluateCompiledUiExpression,
	evaluateUiExpression,
} from "../src/intelligent-ui/expression";

describe("evaluateUiExpression", () => {
	test("respects operator precedence, unary signs and parentheses", () => {
		expect(evaluateUiExpression("2+3*4")).toBe(14);
		expect(evaluateUiExpression("-(2+3)*4")).toBe(-20);
		expect(evaluateUiExpression("2*(3+4)-5/2")).toBe(11.5);
		expect(evaluateUiExpression("--3")).toBe(3);
		expect(evaluateUiExpression("+-3")).toBe(-3);
		expect(evaluateUiExpression("1.5*2")).toBe(3);
		expect(evaluateUiExpression("10-4-3")).toBe(3);
		expect(evaluateUiExpression("100/10/2")).toBe(5);
	});

	test("reads declared state variables and rejects unnamed ones", () => {
		expect(evaluateUiExpression("requests * price * months", { requests: 1000, price: 0.02, months: 1 })).toBe(20);
		expect(evaluateUiExpression("missing + 1", { other: 1 })).toBeUndefined();
		expect(evaluateUiExpression("a + b", { a: 1, b: 2 })).toBe(3);
		// Prototype properties are never variables.
		expect(evaluateUiExpression("toString()", {})).toBeUndefined();
		expect(evaluateUiExpression("constructor", {})).toBeUndefined();
	});

	test("supports min, max, abs and decimal round with half away from zero", () => {
		expect(evaluateUiExpression("min(3, 5)")).toBe(3);
		expect(evaluateUiExpression("max(3, 5)")).toBe(5);
		expect(evaluateUiExpression("abs(-2.5)")).toBe(2.5);
		expect(evaluateUiExpression("round(1.005, 2)")).toBe(1.01);
		expect(evaluateUiExpression("round(-1.005, 2)")).toBe(-1.01);
		expect(evaluateUiExpression("round(1.0049, 2)")).toBe(1);
		expect(evaluateUiExpression("round(2.675, 2)")).toBe(2.68);
		expect(evaluateUiExpression("round(2.5, 0)")).toBe(3);
		expect(evaluateUiExpression("round(-2.5, 0)")).toBe(-3);
		expect(evaluateUiExpression("round(1.2345678, 6)")).toBe(1.234568);
		expect(evaluateUiExpression("round(12345.6, 0)")).toBe(12346);
	});

	test("rounds tiny decimal values without exponent collisions or negative zero", () => {
		const cases = [
			["round(0.0000005, 6)", 0.000001],
			["round(-0.0000005, 6)", -0.000001],
			["round(0.0000001, 2)", 0],
			["round(-0.0000001, 2)", 0],
			["round(1.005, 2)", 1.01],
			["round(-1.005, 2)", -1.01],
		] as const;
		for (const [expr, expected] of cases) {
			const result = evaluateUiExpression(expr);
			expect(result).toBe(expected);
			if (expected === 0) expect(Object.is(result, -0)).toBe(false);
		}
		expect(evaluateUiExpression("round(x, 6)", { x: 0.0000005 })).toBe(0.000001);
		expect(evaluateUiExpression("round(x, 6)", { x: -0.0000005 })).toBe(-0.000001);
		expect(evaluateUiExpression("round(x, 2)", { x: 0.0000001 })).toBe(0);
		expect(evaluateUiExpression("round(x, 2)", { x: -0.0000001 })).toBe(0);
		expect(evaluateUiExpression("round(1 / 2000000, 6)")).toBe(0.000001);
		expect(evaluateUiExpression("round(-1 / 2000000, 6)")).toBe(-0.000001);
		expect(evaluateUiExpression("round(1 / 10000000, 2)")).toBe(0);
	});

	test("round leaves already precise large values unchanged in subsequent calculations", () => {
		for (const x of [5_000_000_000.000001, -5_000_000_000.000001, 90_000_000_000.00009]) {
			expect(evaluateUiExpression("round(x, 6) - x", { x })).toBe(0);
		}
		expect(evaluateUiExpression("round(0.49999999999999994, 0)")).toBe(0);
	});

	test("returns undefined for runtime division by zero, overflow and invalid values", () => {
		expect(evaluateUiExpression("1/0")).toBeUndefined();
		expect(evaluateUiExpression("a / b", { a: 1, b: 0 })).toBeUndefined();
		expect(evaluateUiExpression("1e12 * 1e12")).toBeUndefined();
		expect(evaluateUiExpression("999999999999 * 2")).toBeUndefined();
		expect(evaluateUiExpression("999999999999 + 1")).toBe(1e12);
		expect(evaluateUiExpression("x", { x: Number.POSITIVE_INFINITY })).toBeUndefined();
	});

	test("rejects invalid syntax, unknown functions and wrong arity", () => {
		for (const expr of [
			"",
			"1 +",
			"* 2",
			"(1 + 2",
			"1 + 2)",
			"1 2",
			"min(1)",
			"min(1, 2, 3)",
			"abs()",
			"abs(1, 2)",
			"round(1)",
			"round(1, 2, 3)",
			"round(1, 7)",
			"round(1, -1)",
			"round(1, x)",
			"unknown(1)",
			"a.b",
			"a[0]",
			"a = 1",
			"min(1; 2)",
			"'1'",
			'"1"',
			"1 % 2",
			"1 ** 2",
			"constructor",
			"prototype",
			"eval('1')",
			"Function('return 1')()",
			"globalThis",
			"1e3",
			".5",
			"1.",
		]) {
			expect(evaluateUiExpression(expr)).toBeUndefined();
		}
	});

	test("enforces length, token, node and nesting limits with boundary cases", () => {
		// 63 tokens: 32 numbers + 31 '+'. The 64th token (leading '-') only negates the first number.
		const base = Array.from({ length: 32 }, () => "1").join("+");
		expect(evaluateUiExpression(base)).toBe(32);
		expect(evaluateUiExpression(`-${base}`)).toBe(30);
		// Parentheses count as two tokens but add no nodes, isolating the token limit.
		expect(compileUiExpression(`(${base})`, new Set())).toEqual({ ok: false, reason: "limit" });

		const maxChars = "1".repeat(UI_MAX_EXPR_CHARS);
		expect(compileUiExpression(maxChars, new Set()).ok).toBe(true);
		expect(compileUiExpression("1".repeat(UI_MAX_EXPR_CHARS + 1), new Set())).toEqual({
			ok: false,
			reason: "limit",
		});

		// 12 nested parentheses are allowed; 13 are rejected.
		const nested = (depth: number) => `${"(".repeat(depth)}1${")".repeat(depth)}`;
		expect(evaluateUiExpression(nested(12))).toBe(1);
		expect(compileUiExpression(nested(13), new Set())).toEqual({ ok: false, reason: "limit" });

		// A long chain of unary minus signs is also bounded by depth.
		expect(evaluateUiExpression(`${"-".repeat(12)}1`)).toBe(1);
		expect(compileUiExpression(`${"-".repeat(20)}1`, new Set())).toEqual({ ok: false, reason: "limit" });
	});

	test("reuses a compiled expression tree across evaluations", () => {
		const result = compileUiExpression("round(a + b * 2, 2)", new Set(["a", "b"]));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(evaluateCompiledUiExpression(result.compiled, { a: 1, b: 2 })).toBe(5);
		expect(evaluateCompiledUiExpression(result.compiled, { a: 1, b: 2.5 })).toBe(6);
		expect(evaluateCompiledUiExpression(result.compiled, { a: 1, b: 0 })).toBe(1);
	});

	test("unknown variables fail at compile time rather than evaluation", () => {
		expect(compileUiExpression("a + b", new Set(["a"]))).toEqual({ ok: false, reason: "unknown_variable" });
		expect(compileUiExpression("a + 1", new Set(["a"]))).toEqual({
			ok: true,
			compiled: expect.objectContaining({ source: "a + 1" }),
		});
	});
});
