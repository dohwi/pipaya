import { describe, expect, test } from "bun:test";
import { fcmMessage } from "../src/push.ts";

const payload = { id: "n1", at: 1, source: "pipaya", title: "Task completed", sessionId: "s1", kind: "task_completed" } as any;

describe("push message", () => {
  test("Android is told which status-bar icon to draw", () => {
    const m = fcmMessage("tok", payload, "android") as any;
    expect(m.android.notification.icon).toBe("ic_stat_pipaya");
    expect(m.android.notification.tag).toBe("s1");
  });
  test("Android is told to use the high-importance channel, so the push pops up with a sound", () => {
    const m = fcmMessage("tok", payload, "android") as any;
    expect(m.android.notification.channelId).toBe("pipaya_alerts");
    expect(m.android.priority).toBe("high");
  });
  test("carries only the title, an optional body and ids: nothing from the conversation", () => {
    const m = fcmMessage("tok", { ...payload, body: undefined }, "android") as any;
    expect(m.notification).toEqual({ title: "Task completed" });
    expect(Object.keys(m.data).sort()).toEqual(["kind", "notificationId", "sessionId", "source"]);
  });
  test("iOS gets no Android settings", () => {
    const m = fcmMessage("tok", payload, "ios") as any;
    expect(m.android).toBeUndefined(); expect(m.apns.payload.aps.threadId).toBe("s1");
  });
});

import { fcmClearMessage } from "../src/push.ts";
test("the clear message is data-only, so Android hands it to the app instead of showing it", () => {
  const at = 1_900_000_000_123;
  const m = fcmClearMessage("tok", "s1", at);
  const alert = fcmMessage("tok", { ...payload, at }, "android");
  expect(alert.android?.notification.eventTimestamp.getTime()).toBe(Number(m.data.through));
  expect(m).not.toHaveProperty("notification");
  expect(m.data).toEqual({ type: "clear", sessionId: "s1", through: String(at) });
});
