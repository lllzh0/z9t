/** Exact base-ten digits of a finite number as serialized in a v1 card. */
export interface DecimalParts {
	digits: bigint;
	scale: number;
}

export function decimalParts(value: number): DecimalParts | undefined {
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
