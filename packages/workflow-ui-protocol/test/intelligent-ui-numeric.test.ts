import { expect, test } from "bun:test";
import { parseUiCard } from "../src/intelligent-ui";

// Interpolate the source digits directly. JSON.stringify would round the very
// numbers the parser needs to reject before validating bounds and step.
function cardWithInitial(source: string): string {
	return `{"v":1,"type":"numberInput","label":"数量","bind":"n","min":0,"max":1e12,"step":0.0001,"state":{"n":${source}}}`;
}

test.each(["999999999999.99995", "1000000000000.00005", "1e-999999"])(
	"an initial value of %s cannot round onto a valid control tick (R5)",
	source => {
		expect(parseUiCard(cardWithInitial(source)).ok).toBe(false);
	},
);

test("decimal precision checks preserve scientific notation and ignore escaped text (R5)", () => {
	const label = '示例 "999999999999.99995" \\ 1e-999999';
	const json = cardWithInitial("100.0000E+10").replace('"数量"', JSON.stringify(label));
	expect(parseUiCard(json)).toMatchObject({ ok: true, card: { label, state: { n: 1e12 } } });
});
