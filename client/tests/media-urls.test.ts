import { describe, expect, spyOn, test } from "bun:test";
import { MediaUrls, SharedMediaCache } from "../src/lib/media-urls";

test("duplicate media slots share the download and revoke their URL exactly once", async () => {
	const cache = new MediaUrls(), revoke = spyOn(URL, "revokeObjectURL");
	try {
		let loads = 0;
		const read = async () => { loads++; return new Blob(["media"]); };
		const a = cache.get("same", read), b = cache.get("same", read);
		expect(a).toBe(b);
		const src = await a;
		expect(await cache.get("same", read)).toBe(src);
		expect(loads).toBe(1);
		cache.dispose(); cache.dispose();
		expect(revoke.mock.calls).toEqual([[src]]);
	} finally { revoke.mockRestore(); }
});

test("failed downloads retry, and late results after disposal create no URL", async () => {
	const cache = new MediaUrls();
	await expect(cache.get("file", () => { throw new Error("offline"); })).rejects.toThrow("offline");
	const gate = Promise.withResolvers<Blob>();
	let received: AbortSignal | undefined;
	const late = cache.get("file", (signal) => { received = signal; return gate.promise; });
	await Promise.resolve();
	cache.dispose();
	expect(received?.aborted).toBe(true);
	gate.resolve(new Blob());
	await expect(late).rejects.toHaveProperty("name", "AbortError");
});

test("SharedMediaCache reuses URLs across callers, touches LRU on peek, evicts oldest and retries failures", async () => {
	const cache = new SharedMediaCache(2);
	const revoke = spyOn(URL, "revokeObjectURL");
	try {
		let loads = 0;
		expect(cache.peek("a")).toBeNull();
		const p1 = cache.get("a", async () => { loads++; return new Blob(["a"]); });
		const p2 = cache.get("a", async () => { loads++; return new Blob(["a2"]); });
		expect(p1).toBe(p2);
		const urlA = await p1;
		expect(loads).toBe(1);
		expect(cache.peek("a")).toBe(urlA);

		const urlB = await cache.get("b", async () => new Blob(["b"]));
		// Touch "a" so "b" becomes the oldest entry before inserting "c".
		expect(cache.peek("a")).toBe(urlA);
		await cache.get("c", async () => new Blob(["c"]));
		expect(revoke.mock.calls).toEqual([[urlB]]);
		expect(cache.peek("b")).toBeNull();
		expect(cache.peek("a")).toBe(urlA);

		// Failed load does not poison the cache and prefetch swallows errors.
		cache.prefetch("err", async () => { throw new Error("boom"); });
		await Bun.sleep(0);
		expect(cache.peek("err")).toBeNull();
		const urlErr = await cache.get("err", async () => new Blob(["ok"]));
		expect(urlErr).toBeTruthy();

		cache.dispose();
	} finally { revoke.mockRestore(); }
});

test("SharedMediaCache aborts fetch when the only waiter cancels, and keeps going while another waiter remains", async () => {
	const cache = new SharedMediaCache(4);
	// Single caller aborts -> underlying fetch receives abort signal
	const gate1 = Promise.withResolvers<Blob>();
	let sig1: AbortSignal | undefined;
	const c1 = new AbortController();
	const p1 = cache.get("only", (s) => { sig1 = s; return gate1.promise; }, c1.signal);
	await Promise.resolve();
	expect(sig1?.aborted).toBe(false);
	c1.abort();
	await expect(p1).rejects.toHaveProperty("name", "AbortError");
	expect(sig1?.aborted).toBe(true);
	gate1.resolve(new Blob(["late"]));
	await Bun.sleep(0);
	expect(cache.peek("only")).toBeNull();

	// Two callers share one fetch: aborting caller A must not abort caller B
	const gate2 = Promise.withResolvers<Blob>();
	let sig2: AbortSignal | undefined;
	const ca = new AbortController();
	const cb = new AbortController();
	const pa = cache.get("shared", (s) => { sig2 = s; return gate2.promise; }, ca.signal);
	const pb = cache.get("shared", (s) => { sig2 = s; return gate2.promise; }, cb.signal);
	await Promise.resolve();
	ca.abort();
	await expect(pa).rejects.toHaveProperty("name", "AbortError");
	expect(sig2?.aborted).toBe(false);
	gate2.resolve(new Blob(["ok"]));
	expect(await pb).toBeTruthy();
	cache.dispose();
});

test("SharedMediaCache revalidates via ETag (304 keeps URL, 200 swaps URL and notifies subscribers)", async () => {
	let clock = 1_000;
	const cache = new SharedMediaCache(8, () => clock);
	const revoke = spyOn(URL, "revokeObjectURL");
	try {
		const key = `http://s\x00sess-1\x00${1280}\x00out/chart.png`;
		const seenEtags: (string | null)[] = [];
		const updates: string[] = [];
		let badSubCalls = 0;

		const unsubBad = cache.subscribe(key, () => {
			badSubCalls++;
			throw new Error("subscriber boom");
		});
		const unsub = cache.subscribe(key, (u) => updates.push(u));

		// Initial load stores URL + ETag
		const url1 = await cache.get(key, async (_s, etag) => {
			seenEtags.push(etag);
			return { status: "ok", blob: new Blob(["v1"]), etag: '"e1"' };
		});
		expect(seenEtags).toEqual([null]);
		expect(updates).toEqual([url1]);
		expect(badSubCalls).toBe(1);

		// Within minIntervalMs -> skipped without network call
		clock += 500;
		const still1 = await cache.revalidate(
			key,
			async () => {
				throw new Error("should not call loader within minIntervalMs");
			},
			undefined,
			{ minIntervalMs: 1500 },
		);
		expect(still1).toBe(url1);

		// Past minIntervalMs -> sends stored ETag; 304 keeps exact same URL and does not notify subscribers
		clock += 2000;
		const same = await cache.revalidate(
			key,
			async (_s, etag) => {
				seenEtags.push(etag);
				return { status: "not_modified", etag: '"e1"' };
			},
			undefined,
			{ minIntervalMs: 1500 },
		);
		expect(same).toBe(url1);
		expect(seenEtags).toEqual([null, '"e1"']);
		expect(updates).toEqual([url1]);

		// Overwrite on disk -> 200 swaps URL, notifies subscribers, retires old URL (revoked on dispose)
		clock += 2000;
		const url2 = await cache.revalidate(
			key,
			async (_s, etag) => {
				seenEtags.push(etag);
				return { status: "ok", blob: new Blob(["v2"]), etag: '"e2"' };
			},
			undefined,
			{ minIntervalMs: 1500 },
		);
		expect(url2).not.toBe(url1);
		expect(cache.peek(key)).toBe(url2);
		expect(seenEtags).toEqual([null, '"e1"', '"e1"']);
		expect(updates).toEqual([url1, url2]);
		expect(revoke).not.toHaveBeenCalled();

		// Error during revalidation preserves existing cached URL
		clock += 2000;
		await expect(
			cache.revalidate(key, async () => {
				throw new Error("offline");
			}),
		).rejects.toThrow("offline");
		expect(cache.peek(key)).toBe(url2);

		unsub();
		unsubBad();
		cache.dispose();
		// Both active url2 and retired url1 are revoked on dispose
		expect(revoke.mock.calls.flat().sort()).toEqual([url1, url2].sort());
	} finally {
		revoke.mockRestore();
	}
});

test("SharedMediaCache invalidateSession bypasses cooldown, handles in-flight races, and evictSession isolates sessions", async () => {
	const clock = 10_000;
	const cache = new SharedMediaCache(8, () => clock);
	const revoke = spyOn(URL, "revokeObjectURL");
	try {
		const k1 = `http://s\x00sess-a\x00${1280}\x00img.png`;
		const k2 = `http://s\x00sess-b\x00${1280}\x00img.png`;
		const invalidated: string[] = [];
		const off = cache.onSessionInvalidate("sess-a", () => invalidated.push("sess-a"));

		const u1 = await cache.get(k1, async () => ({ status: "ok", blob: new Blob(["a1"]), etag: '"a1"' }));
		const u2 = await cache.get(k2, async () => ({ status: "ok", blob: new Blob(["b1"]), etag: '"b1"' }));

		// Invalidate sess-a: new views skip the stale URL and revalidate even within minIntervalMs
		cache.invalidateSession("sess-a");
		expect(invalidated).toEqual(["sess-a"]);
		expect(cache.peek(k1)).toBeNull();

		let callsA = 0;
		let callsB = 0;
		const u1b = await cache.get(k1, async (_s, etag) => {
			callsA++;
			expect(etag).toBe('"a1"');
			return { status: "ok", blob: new Blob(["a2"]), etag: '"a2"' };
		});
		const u2b = await cache.get(k2, async () => {
			callsB++;
			return { status: "ok", blob: new Blob(["b2"]), etag: '"b2"' };
		});
		expect(callsA).toBe(1);
		expect(callsB).toBe(0);
		expect(u1b).not.toBe(u1);
		expect(u2b).toBe(u2);

		// In-flight race: a caller requesting fresh data after invalidation starts a fresh request instead of joining the pre-invalidation one
		const gateOld = Promise.withResolvers<{ status: "ok"; blob: Blob; etag: string }>();
		let loaderCalls = 0;
		const stalePending = cache.revalidate(
			k1,
			() => {
				loaderCalls++;
				return gateOld.promise;
			},
			undefined,
			{ minIntervalMs: 0 },
		);
		await Promise.resolve();
		cache.invalidateSession("sess-a");
		const freshPending = cache.revalidate(
			k1,
			async () => {
				loaderCalls++;
				return { status: "ok", blob: new Blob(["fresh-after-invalidation"]), etag: '"a3"' };
			},
			undefined,
			{ minIntervalMs: 0 },
		);
		const uFresh = await freshPending;
		expect(loaderCalls).toBe(2);
		expect(cache.peek(k1)).toBe(uFresh);

		// Completing the older pre-invalidation request afterwards must not clobber the newer entry
		gateOld.resolve({ status: "ok", blob: new Blob(["stale-late-arrival"]), etag: '"a2"' });
		expect(await stalePending).toBe(uFresh);
		expect(cache.peek(k1)).toBe(uFresh);

		// Next get returns uFresh immediately without needing another network round trip
		let postRaceCalls = 0;
		const u1c = await cache.get(k1, async () => {
			postRaceCalls++;
			return { status: "ok", blob: new Blob(["should-not-run"]), etag: '"a99"' };
		});
		expect(u1c).toBe(uFresh);
		expect(postRaceCalls).toBe(0);

		// Invalidating sess-b does not affect sess-a's in-flight freshness
		const gateA = Promise.withResolvers<{ status: "ok"; blob: Blob; etag: string }>();
		const pendingA = cache.revalidate(k1, () => gateA.promise, undefined, { minIntervalMs: 0 });
		await Promise.resolve();
		cache.invalidateSession("sess-b");
		gateA.resolve({ status: "ok", blob: new Blob(["a-isolated"]), etag: '"a4"' });
		const uA4 = await pendingA;
		let extraCalls = 0;
		expect(
			await cache.get(k1, async () => {
				extraCalls++;
				return { status: "ok", blob: new Blob(["should-not-run"]), etag: '"a5"' };
			}),
		).toBe(uA4);
		expect(extraCalls).toBe(0);

		// 200 response carrying the same non-null ETag preserves the existing blob URL (no unnecessary swap)
		const sameEtagUrl = await cache.revalidate(
			k1,
			async () => ({ status: "ok", blob: new Blob(["same-bytes"]), etag: '"a4"' }),
			undefined,
			{ minIntervalMs: 0 },
		);
		expect(sameEtagUrl).toBe(uA4);

		// evictSession drops only sess-a and keeps sess-b intact
		cache.evictSession("sess-a");
		expect(cache.peek(k1)).toBeNull();
		expect(cache.peek(k2)).toBeNull(); // still invalidated, but the ETag and bytes survive
		expect(await cache.get(k2, async (_, tag) => {
			expect(tag).toBe('"b1"');
			return { status: "not_modified" };
		})).toBe(u2);
		expect(cache.peek(k2)).toBe(u2);
		expect(revoke.mock.calls.flat()).toContain(uA4);
		expect(revoke.mock.calls.flat()).not.toContain(u2);

		off();
		cache.dispose();
	} finally {
		revoke.mockRestore();
	}
});

test("an overwrite during the first load never publishes obsolete bytes, even before a slot subscribes", async () => {
	const cache = new SharedMediaCache();
	const key = "host\0session\0image-full\0chart.png";
	const gate = Promise.withResolvers<Blob>();
	const updates: string[] = [];
	cache.subscribe(key, url => updates.push(url));
	try {
		let calls = 0;
		const pending = cache.get(key, async () => ++calls === 1 ? gate.promise : new Blob(["latest"]));
		await Promise.resolve();
		cache.invalidateSession("session");
		gate.resolve(new Blob(["obsolete"]));
		const url = await pending;
		expect(calls).toBe(2);
		expect(updates).toEqual([url]);
		expect(await (await fetch(url)).text()).toBe("latest");
	} finally { cache.dispose(); }
});

test("stream prefetch and final render bypass an obsolete request even with a cooldown", async () => {
	const cache = new SharedMediaCache();
	const key = "host\0session\0preview\0chart.png";
	const gate = Promise.withResolvers<{ status: "not_modified" }>();
	try {
		const first = await cache.get(key, async () => ({ status: "ok", blob: new Blob(["old"]), etag: "v1" }));
		const late = cache.revalidate(key, () => gate.promise);
		await Promise.resolve();
		cache.invalidateSession("session");
		const calls: (string | null)[] = [];
		cache.prefetch(key, async (_, tag) => {
			calls.push(tag);
			return { status: "ok", blob: new Blob(["new"]), etag: "v2" };
		}, { minIntervalMs: 1500 });
		const current = cache.revalidate(key, async () => { throw new Error("duplicate"); }, undefined, { minIntervalMs: 1500 });
		await Promise.resolve();
		expect(calls).toEqual(["v1"]);
		gate.resolve({ status: "not_modified" });
		expect(await late).toBe(await current);
		expect(cache.peek(key)).not.toBe(first);
		expect(cache.peek(key)).toBe(await current);
	} finally { cache.dispose(); }
});

test("an immediate remount does not join the previous view's cancelled load", async () => {
	const cache = new SharedMediaCache();
	const ctl = new AbortController();
	try {
		const first = cache.get("file", async () => new Blob(), ctl.signal);
		ctl.abort();
		const next = cache.get("file", async () => new Blob(["current"]));
		await expect(first).rejects.toHaveProperty("name", "AbortError");
		expect(await next).toBe(cache.peek("file"));
	} finally { cache.dispose(); }
});

test("SharedMediaCache recovers if an entry is LRU-evicted while a 304 revalidation is in flight", async () => {
	const cache = new SharedMediaCache(1);
	try {
		const urlA = await cache.get("a", async () => ({ status: "ok", blob: new Blob(["a1"]), etag: '"e1"' }));
		const gate = Promise.withResolvers<void>();
		const receivedEtags: (string | null)[] = [];

		const reval = cache.revalidate("a", async (_s, etag) => {
			receivedEtags.push(etag);
			if (etag === '"e1"') {
				await gate.promise;
				return { status: "not_modified", etag: '"e1"' };
			}
			return { status: "ok", blob: new Blob(["a-refetched"]), etag: '"e1"' };
		});
		await Promise.resolve();
		// Evict "a" while revalidation is in flight
		await cache.get("b", async () => ({ status: "ok", blob: new Blob(["b"]), etag: '"eb"' }));
		expect(cache.peek("a")).toBeNull();

		gate.resolve();
		const recovered = await reval;
		expect(recovered).not.toBe(urlA);
		expect(receivedEtags).toEqual(['"e1"', null]);
		expect(cache.peek("a")).toBe(recovered);
		cache.dispose();
	} finally {
		cache.dispose();
	}
});

describe("SharedMediaCache prefetch failure memory", () => {
	test("a picture that keeps failing is asked for a bounded number of times, not once per frame", async () => {
		let clock = 1_000;
		const cache = new SharedMediaCache(8, () => clock);
		try {
			let loads = 0;
			const broken = async () => {
				loads++;
				throw new Error("404");
			};
			for (let frame = 0; frame < 120; frame++) {
				cache.prefetch("bad", broken, { minIntervalMs: 1500 });
				clock += 16; // ~60 fps: one call per streamed frame
				await Bun.sleep(0);
			}
			expect(loads).toBeLessThan(6);
			// Not forgotten: after the longest wait it is tried again.
			clock += 30_000;
			cache.prefetch("bad", broken, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			expect(loads).toBeGreaterThan(1);
		} finally {
			cache.dispose();
		}
	});

	test("the wait starts at the caller's interval, doubles, and stops at about 30 s", async () => {
		let clock = 0;
		const cache = new SharedMediaCache(8, () => clock);
		try {
			let loads = 0;
			const broken = async () => {
				loads++;
				throw new Error("404");
			};
			const attempt = async () => {
				cache.prefetch("bad", broken, { minIntervalMs: 1500 });
				await Bun.sleep(0);
			};
			await attempt(); // the first failure is remembered at t = 0
			expect(loads).toBe(1);
			let wait = 1500;
			for (let tries = 0; tries < 8; tries++) {
				const before = loads;
				clock += wait - 1; // one millisecond short of the wait: still remembered
				await attempt();
				expect(loads).toBe(before);
				clock += 1; // the wait is over: it tries again
				await attempt();
				expect(loads).toBe(before + 1);
				wait = Math.min(30_000, wait * 2);
			}
		} finally {
			cache.dispose();
		}
	});

	test("a success clears the memory", async () => {
		let clock = 0;
		const cache = new SharedMediaCache(8, () => clock);
		try {
			let loads = 0;
			const failing = async () => {
				loads++;
				throw new Error("404");
			};
			cache.prefetch("file", failing, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			expect(loads).toBe(1);
			// A caller that really needs it gets through (get never consults the memory), and that success clears it.
			await cache.get("file", async () => ({ status: "ok", blob: new Blob(["ok"]), etag: '"e"' }));
			clock += 1500;
			cache.prefetch("file", failing, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			expect(loads).toBe(2);
		} finally {
			cache.dispose();
		}
	});

	test("get() and revalidate() are never held back by it", async () => {
		const clock = 1_000;
		const cache = new SharedMediaCache(8, () => clock);
		try {
			let loads = 0;
			const failing = async () => {
				loads++;
				throw new Error("404");
			};
			cache.prefetch("shot", failing, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			expect(loads).toBe(1);
			await expect(cache.get("shot", failing)).rejects.toThrow("404");
			expect(loads).toBe(2);
			cache.invalidate((key) => key === "shot");
			await expect(cache.revalidate("shot", failing)).rejects.toThrow("404");
			expect(loads).toBe(3);
		} finally {
			cache.dispose();
		}
	});

	test("an abort is not a failure", async () => {
		const clock = 1_000;
		const cache = new SharedMediaCache(8, () => clock);
		try {
			let loads = 0;
			const aborted = async () => {
				loads++;
				throw new DOMException("Aborted", "AbortError");
			};
			cache.prefetch("clip", aborted, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			cache.prefetch("clip", aborted, { minIntervalMs: 1500 });
			await Bun.sleep(0);
			expect(loads).toBe(2);
		} finally {
			cache.dispose();
		}
	});

	test("invalidate, invalidateSession, evictSession and dispose clear it", async () => {
		const clock = 1_000;
		const cache = new SharedMediaCache(8, () => clock);
		const key = `http://s\x00sess-x\x00${1280}\x00out/missing.png`;
		try {
			let loads = 0;
			const failing = async () => {
				loads++;
				throw new Error("404");
			};
			const attempt = async () => {
				cache.prefetch(key, failing, { minIntervalMs: 1500 });
				await Bun.sleep(0);
			};
			for (const clear of [
				() => cache.invalidate((k) => k === key),
				() => cache.invalidateSession("sess-x"),
				() => cache.evictSession("sess-x"),
			]) {
				await attempt();
				const before = loads;
				clear(); // the file may exist by now
				await attempt();
				expect(loads).toBe(before + 1);
			}
			await attempt();
			const before = loads;
			cache.dispose();
			await attempt();
			expect(loads).toBe(before + 1);
		} finally {
			cache.dispose();
		}
	});

	test("the memory stays bounded", async () => {
		const cache = new SharedMediaCache(8);
		try {
			for (let i = 0; i < 50; i++) {
				cache.prefetch(`key-${i}`, async () => {
					throw new Error("404");
				}, { minIntervalMs: 1500 });
				await Bun.sleep(0);
			}
			const failures = (cache as unknown as { failures: Map<string, unknown> }).failures;
			expect(failures.size).toBeLessThanOrEqual(8);
		} finally {
			cache.dispose();
		}
	});
});
