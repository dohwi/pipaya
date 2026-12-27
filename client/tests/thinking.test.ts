import { describe, expect, test } from "bun:test";
import { availableThinkingLevels, clampThinkingLevel, createSerialQueue, startingThinkingLevel, stepThinkingLevel } from "../src/lib/thinking";
import type { ModelInfo } from "../src/lib/types";

const deepseekFlash: ModelInfo = {
  provider: "openrouter",
  id: "deepseek/deepseek-4.1-flash",
  name: "Deepseek 4.1 Flash",
  reasoning: true,
  thinkingLevels: ["low", "high", "xhigh", "max"],
  contextWindow: 128_000,
  maxTokens: 16_000,
  vision: false,
  configured: true,
};

const cappedModel: ModelInfo = {
  provider: "custom",
  id: "capped",
  name: "Capped",
  reasoning: true,
  thinkingLevels: ["low", "medium"],
  contextWindow: 64_000,
  maxTokens: 8_000,
  vision: false,
  configured: true,
};

const plainModel: ModelInfo = {
  provider: "custom",
  id: "plain",
  name: "Plain",
  reasoning: false,
  thinkingLevels: [],
  contextWindow: 64_000,
  maxTokens: 8_000,
  vision: false,
  configured: true,
};

describe("thinking level helpers", () => {
  test("clampThinkingLevel picks the nearest supported strength when a model lacks medium", () => {
    expect(clampThinkingLevel("medium", deepseekFlash)).toBe("high");
    expect(clampThinkingLevel("off", deepseekFlash)).toBe("low");
    expect(clampThinkingLevel("minimal", deepseekFlash)).toBe("low");
    expect(clampThinkingLevel("low", deepseekFlash)).toBe("low");
    expect(clampThinkingLevel("high", deepseekFlash)).toBe("high");
    expect(clampThinkingLevel("xhigh", deepseekFlash)).toBe("xhigh");
    expect(clampThinkingLevel("max", deepseekFlash)).toBe("max");
  });

  test("clampThinkingLevel falls back to the highest supported strength when above range", () => {
    expect(clampThinkingLevel("high", cappedModel)).toBe("medium");
    expect(clampThinkingLevel("max", cappedModel)).toBe("medium");
    expect(clampThinkingLevel("off", cappedModel)).toBe("low");
  });

  test("clampThinkingLevel leaves non-reasoning or unrestricted models unchanged", () => {
    expect(clampThinkingLevel("medium", plainModel)).toBe("medium");
    expect(clampThinkingLevel("high", undefined)).toBe("high");
    expect(clampThinkingLevel("medium", { reasoning: true, thinkingLevels: [] })).toBe("medium");
  });

  test("startingThinkingLevel clamps default and fallback levels to supported strengths", () => {
    expect(startingThinkingLevel(deepseekFlash)).toBe("high");
    expect(startingThinkingLevel({ ...deepseekFlash, defaultThinkingLevel: "low" })).toBe("low");
    expect(startingThinkingLevel({ ...deepseekFlash, defaultThinkingLevel: "medium" })).toBe("high");
    expect(startingThinkingLevel(plainModel)).toBeUndefined();
    expect(startingThinkingLevel(undefined)).toBeUndefined();
  });

  test("stepThinkingLevel moves one supported level and wraps at both ends", () => {
    expect(stepThinkingLevel("low", deepseekFlash, 1)).toBe("high");
    expect(stepThinkingLevel("high", deepseekFlash, -1)).toBe("low");
    expect(stepThinkingLevel("max", deepseekFlash, 1)).toBe("low");
    expect(stepThinkingLevel("low", deepseekFlash, -1)).toBe("max");
    // a level the model does not list steps to its nearest supported neighbour on that side
    expect(stepThinkingLevel("medium", deepseekFlash, 1)).toBe("high");
    expect(stepThinkingLevel("medium", deepseekFlash, -1)).toBe("low");
    expect(stepThinkingLevel("max", cappedModel, -1)).toBe("medium");
    expect(stepThinkingLevel("max", cappedModel, 1)).toBe("low");
    expect(stepThinkingLevel("medium", cappedModel, 1)).toBe("low");
    expect(stepThinkingLevel("low", cappedModel, -1)).toBe("medium");
    expect(stepThinkingLevel("off", { thinkingLevels: ["high", "low", "off"] }, -1)).toBe("high");
  });

  test("stepThinkingLevel does nothing without two distinct supported levels", () => {
    for (const dir of [1, -1] as const) {
      expect(stepThinkingLevel("low", undefined, dir)).toBeUndefined();
      expect(stepThinkingLevel("low", plainModel, dir)).toBeUndefined();
      expect(stepThinkingLevel("low", { thinkingLevels: ["low"] }, dir)).toBeUndefined();
      expect(stepThinkingLevel("medium", { thinkingLevels: ["low", "low"] }, dir)).toBeUndefined();
    }
  });

  test("availableThinkingLevels preserves canonical order", () => {
    expect(availableThinkingLevels({ thinkingLevels: ["max", "low", "high"] })).toEqual(["low", "high", "max"]);
    expect(availableThinkingLevels(plainModel)).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  test("createSerialQueue runs rapid switches in order and recovers after a failure", async () => {
    const enqueue = createSerialQueue();
    const trace: string[] = [];
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const p1 = enqueue(async () => {
      trace.push("start-1");
      markFirstStarted();
      await firstGate;
      trace.push("end-1");
      return 1;
    });
    const p2 = enqueue(async () => {
      trace.push("start-2");
      throw new Error("boom");
    });
    const p3 = enqueue(async () => {
      trace.push("start-3");
      return 3;
    });

    await firstStarted;
    expect(trace).toEqual(["start-1"]);
    releaseFirst();

    expect(await p1).toBe(1);
    await expect(p2).rejects.toThrow("boom");
    expect(await p3).toBe(3);
    expect(trace).toEqual(["start-1", "end-1", "start-2", "start-3"]);
  });
});
