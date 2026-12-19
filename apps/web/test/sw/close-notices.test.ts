// @vitest-environment node
import { describe, expect, it } from "vitest";
import { closeNotices } from "../../src/sw/close-notices.ts";

// 答えた依頼の通知を、依頼の ID の tag で閉じる（#1329）

function workers(tags: readonly string[]) {
  const closed: string[] = [];
  const shown = tags.map((tag) => ({ tag, close: () => void closed.push(tag) }));
  const registration = { getNotifications: async ({ tag }: { tag: string }) => shown.filter((n) => n.tag === tag) };
  return { closed, workers: { getRegistration: async () => registration } };
}

describe("答えた依頼の通知を閉じる", () => {
  it("その依頼の tag の通知だけを閉じ、ほかの依頼の通知は残す", async () => {
    const fake = workers(["apr_a", "apr_b"]);
    await closeNotices("apr_a", fake.workers);
    expect(fake.closed).toEqual(["apr_a"]);
  });

  it("Service Worker が無いか、読めなくても答えを止めない", async () => {
    await expect(closeNotices("apr_a", undefined)).resolves.toBeUndefined();
    await expect(closeNotices("apr_a", { getRegistration: async () => undefined })).resolves.toBeUndefined();
    await expect(closeNotices("apr_a", { getRegistration: () => Promise.reject(new Error("denied")) })).resolves.toBeUndefined();
  });
});
