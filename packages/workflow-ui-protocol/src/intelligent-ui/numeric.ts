/**
 * Shared numeric rules for v1 controls and editable number fields.
 *
 * The protocol validator and the browser runtime both call `checkUiNumber`, so
 * bounds, global limits and step alignment cannot drift between initial state
 * and manual input. Field-text parsing and localized error wording stay in the
 * front end; display formatting stays in `formatUiNumber`.
 */

import { UI_MAX_ABS_VALUE } from "./contract";
import { decimalParts, type DecimalParts } from "./decimal";

export interface UiNumericConstraints {
	min?: number;
	max?: number;
	step?: number;
}

export type UiNumberResult =
	| { ok: true; value: number }
	| { ok: false; reason: "invalid" | "limit" }
	| { ok: false; reason: "min"; min: number }
	| { ok: false; reason: "max"; max: number }
	| { ok: false; reason: "step"; base: number; step: number };

/** Never treat more than a billionth of a step as floating-point noise. */
const STEP_TOLERANCE_DENOMINATOR = 1_000_000_000n;

/**
 * Accept a decimal only if its value survives conversion to the editable JS
 * number. Compare significant digits and exponent without expanding an
 * arbitrary user-supplied exponent or converting the whole draft to BigInt.
 */
export function parseUiDecimal(source: string): number | undefined {
	const value = Number(source);
	if (!Number.isFinite(value)) return undefined;
	if (String(value) === source) return value;
	const parts = /^-?(\d*)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(source);
	if (!parts || (!parts[1] && !parts[2])) return undefined;
	const fraction = parts[2] ?? "";
	const digits = (parts[1] + fraction).replace(/^0+/u, "");
	if (!digits) return value;
	if (value === 0) return undefined;
	const exponent = Number(parts[3] ?? 0) + digits.length - fraction.length - 1;
	const [mantissa, power] = Math.abs(value).toExponential().split("e");
	const significant = mantissa!.replace(".", "");
	if (exponent !== Number(power) || !digits.startsWith(significant)) return undefined;
	return /[1-9]/u.test(digits.slice(significant.length)) ? undefined : value;
}

/** Exact decimal alignment, avoiding binary artifacts like 0.3 - 0.1. */
function alignedToStep(value: number, base: number, step: number): boolean {
	// Overflow is invalid even if decimal division happens to be exact.
	if (!Number.isFinite((value - base) / step)) return false;
	const left = decimalParts(value);
	const origin = decimalParts(base);
	const unit = decimalParts(step);
	if (!left || !origin || !unit || unit.digits <= 0n) return false;
	const scale = Math.max(left.scale, origin.scale, unit.scale);
	const scaled = (parts: DecimalParts): bigint => parts.digits * 10n ** BigInt(scale - parts.scale);
	const stepDigits = scaled(unit);
	const delta = scaled(left) - scaled(origin);
	const magnitude = delta < 0n ? -delta : delta;
	const remainder = magnitude % stepDigits;
	if (remainder === 0n) return true;

	// Compare the exact distance to the nearer tick. Float subtraction can erase
	// a half step entirely. Allow 32 * EPSILON (2^-47) of ordinary calculation
	// noise, capped at a billionth of a step even with very large step counts.
	const distance = remainder * 2n <= stepDigits ? remainder : stepDigits - remainder;
	const reference = magnitude > stepDigits ? magnitude : stepDigits;
	return distance * (1n << 47n) <= reference && distance * STEP_TOLERANCE_DENOMINATOR <= stepDigits;
}

function boundTolerance(value: number, bound: number, step: number | undefined): number {
	const noise = 4 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(bound));
	return step === undefined ? noise : Math.min(noise, step / Number(STEP_TOLERANCE_DENOMINATOR));
}

/**
 * Validate one finite number against global limits, optional local bounds and
 * an optional step based at `min` (or 0). Non-finite values and non-finite or
 * non-positive steps are rejected before any range comparison.
 */
export function checkUiNumber(value: unknown, constraints: UiNumericConstraints = {}): UiNumberResult {
	if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, reason: "invalid" };
	if (Math.abs(value) > UI_MAX_ABS_VALUE) return { ok: false, reason: "limit" };
	const { min, max, step } = constraints;
	if (min !== undefined && (typeof min !== "number" || !Number.isFinite(min) || Math.abs(min) > UI_MAX_ABS_VALUE))
		return { ok: false, reason: "invalid" };
	if (max !== undefined && (typeof max !== "number" || !Number.isFinite(max) || Math.abs(max) > UI_MAX_ABS_VALUE))
		return { ok: false, reason: "invalid" };
	if (step !== undefined && (typeof step !== "number" || !Number.isFinite(step) || !(step > 0)))
		return { ok: false, reason: "invalid" };
	if (min !== undefined && max !== undefined && !(min < max)) return { ok: false, reason: "invalid" };
	if (min !== undefined && min - value > boundTolerance(value, min, step)) return { ok: false, reason: "min", min };
	if (max !== undefined && value - max > boundTolerance(value, max, step)) return { ok: false, reason: "max", max };
	if (step !== undefined) {
		const base = min ?? 0;
		if (!alignedToStep(value, base, step)) return { ok: false, reason: "step", base, step };
	}
	return { ok: true, value };
}

/**
 * Editable decimal text for a number field: ungrouped, never exponential, and
 * directly readable by the draft parser.
 */
export function formatUiInputNumber(value: number): string {
	if (!Number.isFinite(value)) return "";
	const safe = Object.is(value, -0) ? 0 : value;
	const text = String(safe);
	if (!/[eE]/u.test(text)) return text;
	const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/u.exec(text);
	if (!match) return text;
	const [, sign = "", integer = "", fraction = "", exponentText = ""] = match;
	const digits = `${integer}${fraction}`;
	const point = integer.length + Number(exponentText);
	if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
	if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
	return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}
