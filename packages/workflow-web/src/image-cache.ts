/**
 * Byte-bounded cache for decoded history thumbnails. It stores data URLs, so
 * the budget counts the actual serialized string, not just the decoded bytes.
 */
export class BoundedImageCache<T> {
	readonly #items = new Map<string, T>();
	#bytes = 0;

	constructor(
		readonly maxBytes: number,
		readonly sizeOf: (value: T) => number,
	) {}

	get size(): number {
		return this.#items.size;
	}

	get byteSize(): number {
		return this.#bytes;
	}

	get(key: string): T | undefined {
		const value = this.#items.get(key);
		if (value === undefined) return undefined;
		this.#items.delete(key);
		this.#items.set(key, value);
		return value;
	}

	has(key: string): boolean {
		return this.#items.has(key);
	}

	set(key: string, value: T): string[] {
		this.delete(key);
		this.#items.set(key, value);
		this.#bytes += this.sizeOf(value);
		const evicted: string[] = [];
		// Keep the newly inserted value even if it alone exceeds the budget; a
		// single explicitly requested image should still be viewable.
		while (this.#bytes > this.maxBytes && this.#items.size > 1) {
			const oldest = this.#items.keys().next().value;
			if (oldest === undefined) break;
			this.delete(oldest);
			evicted.push(oldest);
		}
		return evicted;
	}

	delete(key: string): void {
		const value = this.#items.get(key);
		if (value === undefined) return;
		this.#items.delete(key);
		this.#bytes = Math.max(0, this.#bytes - this.sizeOf(value));
	}

	clear(): void {
		this.#items.clear();
		this.#bytes = 0;
	}
}

export interface HistoryImageState {
	status: "loading" | "ready" | "error";
	dataUrl?: string;
	bytes?: number;
	message?: string;
}

export type HistoryImageAction =
	| { kind: "ready"; dataUrl: string; bytes?: number }
	| { kind: "loading" }
	| { kind: "error"; message: string }
	| { kind: "load" };

/**
 * History thumbnails load only when the user asks for one. `action` is pure
 * with respect to the network: a repeated render sees `load`, but only an
 * explicit click calls `begin`. In-flight keys are de-duplicated and evicted
 * entries fall back to the same click-to-load state instead of refetching.
 */
export class HistoryImageStore {
	readonly #cache: BoundedImageCache<HistoryImageState>;
	readonly #inFlight = new Set<string>();
	readonly #tokens = new Map<string, number>();
	#nextToken = 0;

	constructor(maxBytes = 32 * 1024 * 1024) {
		this.#cache = new BoundedImageCache(maxBytes, value => (value.dataUrl?.length ?? 0) + (value.message?.length ?? 0));
	}

	get size(): number {
		return this.#cache.size;
	}

	get byteSize(): number {
		return this.#cache.byteSize;
	}

	get inFlight(): number {
		return this.#inFlight.size;
	}

	action(key: string): HistoryImageAction {
		const state = this.#cache.get(key);
		if (state?.status === "loading" || this.#inFlight.has(key)) return { kind: "loading" };
		if (state?.status === "ready" && state.dataUrl)
			return { kind: "ready", dataUrl: state.dataUrl, ...(state.bytes === undefined ? {} : { bytes: state.bytes }) };
		if (state?.status === "error") return { kind: "error", message: state.message ?? "图片读取失败。" };
		return { kind: "load" };
	}

	/** Starts one request and returns its token; undefined when one is already in flight. */
	begin(key: string): number | undefined {
		if (this.#inFlight.has(key) || this.#cache.get(key)?.status === "loading") return undefined;
		const token = ++this.#nextToken;
		this.#inFlight.add(key);
		this.#tokens.set(key, token);
		this.#cache.set(key, { status: "loading" });
		return token;
	}

	/** Applies a response only when it still owns the latest request for this key. */
	complete(key: string, token: number, state: { dataUrl: string; bytes?: number }): boolean {
		if (this.#tokens.get(key) !== token) return false;
		this.#tokens.delete(key);
		this.#inFlight.delete(key);
		this.#cache.set(key, { status: "ready", ...state });
		return true;
	}

	fail(key: string, token: number, message: string): boolean {
		if (this.#tokens.get(key) !== token) return false;
		this.#tokens.delete(key);
		this.#inFlight.delete(key);
		this.#cache.set(key, { status: "error", message });
		return true;
	}

	/** A stale response after a session/preview switch leaves no loading marker. */
	abandon(key: string, token?: number): void {
		if (token !== undefined && this.#tokens.get(key) !== token) return;
		this.#tokens.delete(key);
		this.#inFlight.delete(key);
		this.#cache.delete(key);
	}

	clear(): void {
		this.#cache.clear();
		this.#inFlight.clear();
		this.#tokens.clear();
	}
}
