// @vitest-environment node
import { createClock } from "@nd-factory/core/clock";
import { describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { ScreenIo } from "../src/app/operations.ts";
import type { ApiReply, ApiSender, SessionOwner } from "../src/offline/api-transport.ts";
import type { HeldItem } from "../src/offline/held-store.ts";
import { recheckHeld } from "../src/screens/shared/held-recheck.ts";
import type { DirectRecords, UnconfirmedWrite } from "../src/screens/shared/write.ts";

// 結果の分からないまま残った直の送信の記録を、ページを開いたとき・つながったとき・保留の一覧を開いたときに確かめ直す（#1840）

const OWNER: SessionOwner = { userId: "usr_example-a", fingerprint: "fp-a" };
const NOW = 1_700_000_000_000;

const response = (item: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [item] } as never, retryAfter: null, date: null, owner: OWNER });

// 初回の応答を失って残った承認の回答の記録
const LEFT: UnconfirmedWrite = {
  id: "w-1",
  operation: "approvals.answer",
  userId: OWNER.userId,
  target: JSON.stringify([["approval_id", "apr_example"], ["project_id", "prj_example"]]),
  projectId: "prj_example",
  item: { approval_id: "apr_example", project_id: "prj_example", answer: "reply", option: "承認する", version: 3, material_digest: "0".repeat(64), idempotency_key: "key-1" },
  input: { answer: "reply", option: "承認する" },
  idempotencyKey: "key-1",
  resend: "with_body",
  phase: "stopped",
  sentAt: NOW,
  sentPerf: 0,
  lastReply: null,
};

const heldOf = (write: UnconfirmedWrite, kind: HeldItem["kind"] = "direct"): HeldItem => ({ answerTag: write.id, holdReason: "unknown-result", kind, body: { direct: write } as never });

function worldOf(o: { online?: boolean; locked?: boolean; answered?: Record<string, unknown> } = {}) {
  const rows = new Map([[LEFT.id, LEFT]]);
  const records: DirectRecords = {
    claim: async (write) => {
      const found = rows.get(write.id);
      return found === undefined ? { kind: "created" } : { kind: "existing", write: found };
    },
    update: async (write) => void (rows.has(write.id) && rows.set(write.id, write)),
    remove: async (write) => void rows.delete(write.id),
  };
  const calls: { name: string; items: readonly unknown[] }[] = [];
  const answer = { word: "reply", option: "承認する", reason: null, step: null, answered_by_name: "acme", answered_at: "2026-12-21T15:48:00.000Z", ...o.answered };
  const send: ApiSender = async ({ name, items }) => {
    calls.push({ name, items });
    // 回答の送り直しはまた応答を失い、依頼を読むと答え済み
    if (name === "approvals.answer") return { kind: "network", owner: OWNER };
    return response({ ok: true, item: { approval_id: "apr_example", title: "版上げ", state: "answered", version: 4, answer } });
  };
  const io: ScreenIo = {
    online: () => o.online ?? true,
    readTime: async () => ({ reply: response({ ok: true }), apiNow: NOW, since: { perf: 0, wall: NOW } }),
    device: { records, begin: async () => null, deny: async () => "held" } as unknown as ScreenDevice,
    auth: { current: () => OWNER, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: createClock(() => NOW),
    selfName: () => "acme",
  };
  // 別のタブが確かめている間は、ロックを取れない
  const locks = { request: async (_name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn(o.locked === true ? null : {}) } as unknown as LockManager;
  const blind = { getItem: () => null, setItem: () => {} };
  const run = (items: HeldItem[]) => recheckHeld({ io, send, list: async () => items, locks, blind, returnTo: "/" });
  return { rows, calls, run };
}

describe("recheckHeld", () => {
  it("応答だけを失った回答は、同じキーで確かめ直して答え済みと分かれば記録を消す。新しいキーは作らない", async () => {
    const { rows, calls, run } = worldOf();
    await run([heldOf(LEFT)]);
    expect(rows.size).toBe(0);
    const answers = calls.filter((c) => c.name === "approvals.answer");
    expect(answers).toHaveLength(1);
    expect(answers[0]!.items).toEqual([LEFT.item]);
  });

  it("別の回答で確定していれば記録を残す", async () => {
    const { rows, run } = worldOf({ answered: { option: "見送る" } });
    await run([heldOf(LEFT)]);
    expect([...rows.values()]).toMatchObject([{ checked: { state: "answered", answer: { option: "見送る" } } }]);
  });

  it("つながっていないときと、別のタブが確かめているときは送らない。送る列の件は確かめ直さない", async () => {
    const offline = worldOf({ online: false });
    await offline.run([heldOf(LEFT)]);
    expect(offline.calls).toEqual([]);
    const locked = worldOf({ locked: true });
    await locked.run([heldOf(LEFT)]);
    expect(locked.calls).toEqual([]);
    expect(locked.rows.size).toBe(1);
    const queued = worldOf();
    await queued.run([heldOf(LEFT, "confirm")]);
    expect(queued.calls).toEqual([]);
  });
});
