import { expect, test } from "bun:test";
import { BoundedImageCache, HistoryImageStore } from "../src/image-cache";

test("history image cache evicts by actual data URL bytes", () => {
	const cache = new BoundedImageCache<{ dataUrl: string }>(10, value => value.dataUrl.length);
	cache.set("a", { dataUrl: "aaaa" });
	cache.set("b", { dataUrl: "bbbb" });
	cache.set("c", { dataUrl: "cccc" });
	expect(cache.size).toBe(2);
	expect(cache.has("a")).toBe(false);
	expect(cache.byteSize).toBe(8);
	cache.get("b");
	expect(cache.set("d", { dataUrl: "dddd" })).toEqual(["c"]);
	expect(cache.has("b")).toBe(true);
	expect(cache.has("d")).toBe(true);
	cache.set("big", { dataUrl: "x".repeat(100) });
	expect(cache.has("big")).toBe(true);
	expect(cache.size).toBe(1);
	cache.clear();
	expect(cache.size).toBe(0);
	expect(cache.byteSize).toBe(0);
});

test("13+ history images load only on click and render rounds never refetch", () => {
	const store = new HistoryImageStore(2_000);
	const keys = Array.from({ length: 13 }, (_, index) => `image-${index}`);
	let requests = 0;

	for (let round = 0; round < 200; round++) {
		for (const key of keys) expect(store.action(key).kind).toBe("load");
	}
	expect(requests).toBe(0);

	for (const key of keys) {
		if (store.action(key).kind !== "load") continue;
		requests++;
		const token = store.begin(key);
		expect(token).toBeNumber();
		expect(store.begin(key)).toBeUndefined();
		expect(store.complete(key, token!, { dataUrl: `data:image/png;base64,${"A".repeat(500)}`, bytes: 500 })).toBe(true);
	}
	expect(requests).toBe(13);
	expect(store.inFlight).toBe(0);

	for (let round = 0; round < 200; round++) {
		for (const key of keys) {
			const action = store.action(key);
			expect(["ready", "load"]).toContain(action.kind);
		}
	}
	expect(requests).toBe(13);
	expect(store.byteSize).toBeLessThanOrEqual(2_000);
});

test("abandon and stale tokens cannot overwrite a newer request", () => {
	const store = new HistoryImageStore();
	const first = store.begin("image")!;
	store.abandon("image", first);
	expect(store.action("image").kind).toBe("load");
	expect(store.inFlight).toBe(0);
	expect(store.complete("image", first, { dataUrl: "data:image/png;base64,AAAA" })).toBe(false);

	const second = store.begin("image")!;
	expect(second).not.toBe(first);
	expect(store.complete("image", first, { dataUrl: "data:image/png;base64,OLD" })).toBe(false);
	expect(store.action("image").kind).toBe("loading");
	expect(store.complete("image", second, { dataUrl: "data:image/png;base64,NEW" })).toBe(true);
	expect(store.action("image")).toMatchObject({ kind: "ready", dataUrl: "data:image/png;base64,NEW" });
});

test("retry after an error keeps the loading marker until the new response arrives", () => {
	const store = new HistoryImageStore();
	const first = store.begin("image")!;
	expect(store.fail("image", first, "会话已变化")).toBe(true);
	expect(store.action("image")).toMatchObject({ kind: "error", message: "会话已变化" });
	const retry = store.begin("image")!;
	expect(store.action("image").kind).toBe("loading");
	expect(store.complete("image", retry, { dataUrl: "data:image/png;base64,AAAA", bytes: 3 })).toBe(true);
	expect(store.action("image")).toMatchObject({ kind: "ready", bytes: 3 });
});

test("error messages count toward the byte budget and eviction during a load is recoverable", () => {
	const store = new HistoryImageStore(150);
	const first = store.begin("first")!;
	store.complete("first", first, { dataUrl: `data:image/png;base64,${"A".repeat(100)}` });
	const second = store.begin("second")!;
	expect(store.action("second").kind).toBe("loading");
	store.complete("second", second, { dataUrl: `data:image/png;base64,${"B".repeat(100)}` });
	expect(store.byteSize).toBeLessThanOrEqual(150);
	const failed = store.begin("failed")!;
	expect(store.fail("failed", failed, "X".repeat(80))).toBe(true);
	expect(store.byteSize).toBeGreaterThanOrEqual(80);
	expect(store.action("failed")).toMatchObject({ kind: "error" });
});
