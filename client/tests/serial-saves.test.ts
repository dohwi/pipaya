import { describe, expect, test } from "bun:test";
import { serialSaves } from "../src/lib/serial-saves";

const later = <T = unknown>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("serialSaves", () => {
  test("a save asked for while another is running waits for it instead of being dropped", async () => {
    const drained: boolean[] = [];
    const queue = serialSaves((f) => drained.push(f));
    const first = later<boolean>();
    const order: string[] = [];
    const a = queue(() => (order.push("model"), first.promise));
    const b = queue(() => (order.push("strength"), true));
    await flush();
    expect(order).toEqual(["model"]);
    expect(drained).toEqual([]);
    first.resolve(true);
    expect(await a).toBe(true);
    expect(await b).toBe(true);
    expect(order).toEqual(["model", "strength"]);
    expect(drained).toEqual([false]);
  });

  test("a failed save (false or thrown) skips the ones queued behind it and reports failure once", async () => {
    const drained: boolean[] = [];
    const queue = serialSaves((f) => drained.push(f));
    const ran: string[] = [];
    const first = later<boolean>();
    const a = queue(() => (ran.push("a"), first.promise));
    const b = queue(() => (ran.push("b"), true));
    first.resolve(false);
    expect(await a).toBe(false);
    expect(await b).toBe(false);
    expect(ran).toEqual(["a"]);
    expect(drained).toEqual([true]);

    // the next round starts clean
    const c = queue(() => {
      ran.push("c");
      throw new Error("boom");
    });
    expect(await c).toBe(false);
    const d = queue(() => (ran.push("d"), undefined));
    expect(await d).toBe(true);
    expect(ran).toEqual(["a", "c", "d"]);
    expect(drained).toEqual([true, true, false]);
  });

  test("a rejected save does not leave the queue stuck", async () => {
    const drained: boolean[] = [];
    const queue = serialSaves((f) => drained.push(f));
    const first = later<boolean>();
    const a = queue(() => first.promise);
    first.reject(new Error("network"));
    expect(await a).toBe(false);
    expect(await queue(() => true)).toBe(true);
    expect(drained).toEqual([true, false]);
  });
});
