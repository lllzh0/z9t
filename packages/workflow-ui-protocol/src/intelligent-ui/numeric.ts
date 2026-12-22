/**
 * Shared numeric rules for v1 controls and editable number fields.
 *
 * The protocol validator and the browser runtime both call `checkUiNumber`, so
 * bounds, global limits and step alignment cannot drift between initial state
 * and manual input. Field-text parsing and localized error wording stay in the
 * front end; display formatting stays in `formatUiNumber`.
 */

import { UI_MAX_ABS_VALUE } from "./contract";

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

interface DecimalParts {
	digits: bigint;
	scale: number;
}

function decimalParts(value: number): DecimalParts | undefined {
	if (!Number.isFinite(value)) return undefined;
	const text = String(Object.is(value, -0) ? 0 : value);
	const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(text);
	if (!match) return undefined;
	const fraction = match[3] ?? "";
	const exponent = match[4] ? Number(match[4]) : 0;
	let scale = fraction.length - exponent;
	let digits = BigInt(`${match[2]}${fraction}`);
	if (scale < 0) {
		digits *= 10n ** BigInt(-scale);
		scale = 0;
	}
	if (match[1]) digits = -digits;
	return { digits, scale };
}

/** Exact decimal alignment, avoiding binary artifacts like 0.3 - 0.1. */
function decimalAligned(value: number, base: number, step: number): boolean {
	const left = decimalParts(value);
	const origin = decimalParts(base);
	const unit = decimalParts(step);
	if (!left || !origin || !unit || unit.digits <= 0n) return false;
	const scale = Math.max(left.scale, origin.scale, unit.scale);
	const scaled = (parts: DecimalParts): bigint => parts.digits * 10n ** BigInt(scale - parts.scale);
	const stepDigits = scaled(unit);
	return (scaled(left) - scaled(origin)) % stepDigits === 0n;
}

function alignedToStep(value: number, base: number, step: number): boolean {
	if (decimalAligned(value, base, step)) return true;
	const quotient = (value - base) / step;
	if (!Number.isFinite(quotient)) return false;
	const distance = Math.abs(quotient - Math.round(quotient));
	// Fallback tolerance follows the actual quotient precision, never the range,
	// and stays strictly below half a step so genuine half steps are rejected.
	const tolerance = Math.min(0.25, 32 * Number.EPSILON * Math.max(1, Math.abs(quotient)));
	return distance <= tolerance;
}

function boundTolerance(left: number, right: number): number {
	return 4 * Number.EPSILON * Math.max(1, Math.abs(left), Math.abs(right));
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
	if (min !== undefined && value < min - boundTolerance(value, min)) return { ok: false, reason: "min", min };
	if (max !== undefined && value > max + boundTolerance(value, max)) return { ok: false, reason: "max", max };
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
