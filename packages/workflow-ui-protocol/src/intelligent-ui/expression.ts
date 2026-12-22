/**
 * Restricted arithmetic expressions for v1 cards.
 *
 * Grammar (lowest to highest precedence):
 *   additive       := multiplicative (("+" | "-") multiplicative)*
 *   multiplicative := unary (("*" | "/") unary)*
 *   unary          := ("+" | "-") unary | primary
 *   primary        := number | variable | call | "(" additive ")"
 *   call           := ("min" "(" a "," b ")" | "max" "(" a "," b ")"
 *                    | "abs" "(" x ")" | "round" "(" x "," integer-literal ")" )
 *
 * No eval, no Function, no assignment, no property access and no implicit
 * concatenation. Expressions are parsed once and the compiled tree is reused.
 */

import {
	UI_MAX_ABS_VALUE,
	UI_MAX_EXPR_CHARS,
	UI_MAX_EXPR_DEPTH,
	UI_MAX_EXPR_NODES,
	UI_MAX_EXPR_TOKENS,
	UI_VARIABLE_NAME_PATTERN,
	UI_FORBIDDEN_VARIABLE_NAMES,
	type UiState,
} from "./contract";

type ExpressionNode =
	| { kind: "number"; value: number }
	| { kind: "variable"; name: string }
	| { kind: "unary"; op: "+" | "-"; arg: ExpressionNode }
	| { kind: "binary"; op: "+" | "-" | "*" | "/"; left: ExpressionNode; right: ExpressionNode }
	| { kind: "call"; name: "min" | "max" | "abs" | "round"; args: ExpressionNode[]; digits?: number };

export interface UiCompiledExpression {
	readonly source: string;
	readonly node: ExpressionNode;
}

export type UiExpressionError = "syntax" | "unknown_variable" | "arity" | "limit";

export type UiExpressionCompileResult =
	| { ok: true; compiled: UiCompiledExpression }
	| { ok: false; reason: UiExpressionError };

interface Token {
	kind: "number" | "identifier" | "operator" | "lparen" | "rparen" | "comma";
	value: string;
	position: number;
}

class ExpressionError extends Error {
	readonly reason: UiExpressionError;
	constructor(reason: UiExpressionError) {
		super(reason);
		this.reason = reason;
	}
}

function fail(reason: UiExpressionError): never {
	throw new ExpressionError(reason);
}

function tokenize(expr: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	while (index < expr.length) {
		const char = expr[index]!;
		if (char === " " || char === "\t" || char === "\n" || char === "\r") {
			index++;
			continue;
		}
		if (char >= "0" && char <= "9") {
			const start = index++;
			while (index < expr.length && expr[index]! >= "0" && expr[index]! <= "9") index++;
			if (expr[index] === ".") {
				index++;
				const fractionStart = index;
				while (index < expr.length && expr[index]! >= "0" && expr[index]! <= "9") index++;
				if (index === fractionStart) fail("syntax");
			}
			tokens.push({ kind: "number", value: expr.slice(start, index), position: start });
		} else if (/[A-Za-z_]/.test(char)) {
			const start = index++;
			while (index < expr.length && /[A-Za-z0-9_]/.test(expr[index]!)) index++;
			tokens.push({ kind: "identifier", value: expr.slice(start, index), position: start });
		} else if (char === "+" || char === "-" || char === "*" || char === "/") {
			tokens.push({ kind: "operator", value: char, position: index });
			index++;
		} else if (char === "(") {
			tokens.push({ kind: "lparen", value: char, position: index });
			index++;
		} else if (char === ")") {
			tokens.push({ kind: "rparen", value: char, position: index });
			index++;
		} else if (char === ",") {
			tokens.push({ kind: "comma", value: char, position: index });
			index++;
		} else {
			fail("syntax");
		}
		if (tokens.length > UI_MAX_EXPR_TOKENS) fail("limit");
	}
	return tokens;
}

class Parser {
	readonly #tokens: readonly Token[];
	readonly #variables: ReadonlySet<string>;
	#position = 0;
	#nodes = 0;

	constructor(tokens: readonly Token[], variables: ReadonlySet<string>) {
		this.#tokens = tokens;
		this.#variables = variables;
	}

	#peek(): Token | undefined {
		return this.#tokens[this.#position];
	}

	#next(): Token | undefined {
		return this.#tokens[this.#position++];
	}

	#node(depth: number): void {
		if (depth > UI_MAX_EXPR_DEPTH) fail("limit");
		if (++this.#nodes > UI_MAX_EXPR_NODES) fail("limit");
	}

	parse(): ExpressionNode {
		const node = this.#additive(0);
		if (this.#position !== this.#tokens.length) fail("syntax");
		return node;
	}

	#additive(depth: number): ExpressionNode {
		let left = this.#multiplicative(depth);
		for (;;) {
			const token = this.#peek();
			if (!token || token.kind !== "operator" || (token.value !== "+" && token.value !== "-")) break;
			this.#next();
			this.#node(depth);
			const right = this.#multiplicative(depth);
			left = { kind: "binary", op: token.value, left, right };
		}
		return left;
	}

	#multiplicative(depth: number): ExpressionNode {
		let left = this.#unary(depth);
		for (;;) {
			const token = this.#peek();
			if (!token || token.kind !== "operator" || (token.value !== "*" && token.value !== "/")) break;
			this.#next();
			this.#node(depth);
			const right = this.#unary(depth);
			left = { kind: "binary", op: token.value, left, right };
		}
		return left;
	}

	#unary(depth: number): ExpressionNode {
		const token = this.#peek();
		if (token && token.kind === "operator" && (token.value === "+" || token.value === "-")) {
			this.#next();
			this.#node(depth);
			return { kind: "unary", op: token.value, arg: this.#unary(depth + 1) };
		}
		return this.#primary(depth);
	}

	#primary(depth: number): ExpressionNode {
		const token = this.#next();
		if (!token) fail("syntax");
		if (token.kind === "number") {
			this.#node(depth);
			const value = Number(token.value);
			if (!Number.isFinite(value)) fail("limit");
			return { kind: "number", value };
		}
		if (token.kind === "lparen") {
			const inner = this.#additive(depth + 1);
			const closing = this.#next();
			if (!closing || closing.kind !== "rparen") fail("syntax");
			return inner;
		}
		if (token.kind === "identifier") {
			const following = this.#peek();
			if (following?.kind === "lparen") {
				return this.#call(token.value, depth);
			}
			this.#node(depth);
			if (
				token.value.length === 0 ||
				token.value.length > 32 ||
				!UI_VARIABLE_NAME_PATTERN.test(token.value) ||
				UI_FORBIDDEN_VARIABLE_NAMES.has(token.value)
			)
				fail("unknown_variable");
			if (!this.#variables.has(token.value)) fail("unknown_variable");
			return { kind: "variable", name: token.value };
		}
		fail("syntax");
	}

	#call(name: string, depth: number): ExpressionNode {
		if (name !== "min" && name !== "max" && name !== "abs" && name !== "round") fail("unknown_variable");
		this.#node(depth);
		const open = this.#next();
		if (!open || open.kind !== "lparen") fail("syntax");
		const args: ExpressionNode[] = [];
		const expected = name === "abs" ? 1 : 2;
		if (this.#peek()?.kind !== "rparen") {
			for (;;) {
				args.push(this.#additive(depth + 1));
				const separator = this.#peek();
				if (separator?.kind === "comma") {
					this.#next();
					if (args.length >= expected) fail("arity");
					continue;
				}
				break;
			}
		}
		const closing = this.#next();
		if (!closing || closing.kind !== "rparen") fail("syntax");
		if (args.length !== expected) fail("arity");
		if (name === "round") {
			const digitsNode = args[1]!;
			if (digitsNode.kind !== "number" || !Number.isInteger(digitsNode.value) || digitsNode.value < 0 || digitsNode.value > 6)
				fail("syntax");
			return { kind: "call", name, args, digits: digitsNode.value };
		}
		return { kind: "call", name, args };
	}
}

/** Compile one expression against the declared variable names. Parsing happens once. */
export function compileUiExpression(
	expr: unknown,
	variables: ReadonlySet<string>,
): UiExpressionCompileResult {
	if (typeof expr !== "string") return { ok: false, reason: "syntax" };
	if (expr.length === 0 || expr.length > UI_MAX_EXPR_CHARS) return { ok: false, reason: "limit" };
	try {
		const tokens = tokenize(expr);
		if (!tokens.length) return { ok: false, reason: "syntax" };
		const node = new Parser(tokens, variables).parse();
		return { ok: true, compiled: { source: expr, node } };
	} catch (error) {
		if (error instanceof ExpressionError) return { ok: false, reason: error.reason };
		return { ok: false, reason: "syntax" };
	}
}

function withinBound(value: number): boolean {
	return Number.isFinite(value) && Math.abs(value) <= UI_MAX_ABS_VALUE;
}

function shiftDecimalExponent(value: number, digits: number): number {
	const text = String(value);
	const exponentIndex = text.indexOf("e");
	if (exponentIndex === -1) return Number(`${text}e${digits}`);
	const exponent = Number(text.slice(exponentIndex + 1)) + digits;
	return Number(`${text.slice(0, exponentIndex)}e${exponent}`);
}

/**
 * Decimal rounding with half away from zero. Shifting through the shortest
 * decimal string avoids binary artifacts such as 1.005 * 100 === 100.4999…,
 * so round(1.005, 2) is 1.01 and round(-1.005, 2) is -1.01.
 */
function roundHalfAwayFromZero(value: number, digits: number): number | undefined {
	if (!Number.isFinite(value)) return undefined;
	const sign = value < 0 ? -1 : 1;
	const magnitude = Math.abs(value);
	const shifted = shiftDecimalExponent(magnitude, digits);
	if (!Number.isFinite(shifted)) return undefined;
	const rounded = Math.floor(shifted + 0.5);
	if (!Number.isFinite(rounded)) return undefined;
	const result = sign * shiftDecimalExponent(rounded, -digits);
	if (!Number.isFinite(result)) return undefined;
	return Object.is(result, -0) ? 0 : result;
}

function evaluateNode(node: ExpressionNode, state: UiState): number | undefined {
	switch (node.kind) {
		case "number":
			return withinBound(node.value) ? node.value : undefined;
		case "variable": {
			if (!Object.hasOwn(state, node.name)) return undefined;
			const value = state[node.name];
			if (typeof value !== "number" || !withinBound(value)) return undefined;
			return value;
		}
		case "unary": {
			const value = evaluateNode(node.arg, state);
			if (value === undefined) return undefined;
			const result = node.op === "-" ? -value : value;
			return withinBound(result) ? result : undefined;
		}
		case "binary": {
			const left = evaluateNode(node.left, state);
			if (left === undefined) return undefined;
			const right = evaluateNode(node.right, state);
			if (right === undefined) return undefined;
			let result: number;
			switch (node.op) {
				case "+":
					result = left + right;
					break;
				case "-":
					result = left - right;
					break;
				case "*":
					result = left * right;
					break;
				case "/":
					if (right === 0) return undefined;
					result = left / right;
					break;
			}
			return withinBound(result) ? result : undefined;
		}
		case "call": {
			const values: number[] = [];
			for (const arg of node.args) {
				const value = evaluateNode(arg, state);
				if (value === undefined) return undefined;
				values.push(value);
			}
			let result: number;
			switch (node.name) {
				case "min":
					result = Math.min(values[0]!, values[1]!);
					break;
				case "max":
					result = Math.max(values[0]!, values[1]!);
					break;
				case "abs":
					result = Math.abs(values[0]!);
					break;
				case "round": {
					const rounded = roundHalfAwayFromZero(values[0]!, node.digits ?? 0);
					if (rounded === undefined) return undefined;
					result = rounded;
					break;
				}
			}
			return withinBound(result) ? result : undefined;
		}
	}
}

/** Evaluate a previously compiled expression; returns undefined for runtime errors. */
export function evaluateCompiledUiExpression(
	compiled: UiCompiledExpression,
	state: UiState = {},
): number | undefined {
	try {
		return evaluateNode(compiled.node, state);
	} catch {
		return undefined;
	}
}

/**
 * Convenience wrapper used by tests and simple callers. Invalid syntax, unknown
 * variables, arity errors and runtime failures (division by zero, overflow)
 * all yield undefined.
 */
export function evaluateUiExpression(expr: string, state: UiState = {}): number | undefined {
	const variables = new Set(Object.keys(state));
	const result = compileUiExpression(expr, variables);
	return result.ok ? evaluateCompiledUiExpression(result.compiled, state) : undefined;
}
