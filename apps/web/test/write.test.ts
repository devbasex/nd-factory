// @vitest-environment node
import { okItem, type OperationDef } from "@nd-factory/contracts/operation";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { type ApiReply, createGuardedSender, type SessionOwner } from "../src/offline/api-transport.ts";
import { RESPONSE_TIMEOUT_MS } from "../src/offline/deadline.ts";
import type { Draft } from "../src/offline/outbox.ts";
import type { ReadTicket } from "../src/offline/sync.ts";
import type { RouteId } from "../src/routes/route-table.ts";
import {
  BLIND_KEY,
  createUnconfirmedStore,
  createWriter,
  deniedProjectOf,
  type DirectRecords,
  type SubmitContext,
  isUnappliedEnd,
  judgeReread,
  RESEND_LIMIT,
  resendWaitMs,
  type UnconfirmedStore,
  type UnconfirmedWrite,
  type WriteOutcome,
  type WriterOptions,
} from "../src/screens/shared/write.ts";
import { classifyDirect, type DirectVerdict } from "../src/screens/shared/write-send.ts";
import { testWrite } from "./offline/drafts.ts";

// フロントの書き込み（#28 の詳細設計の「書き込み」）。操作の 3 つの区分で送り分け、直の送信の結果を 3 つに分け、
// 結果の分からない送信を同じキーで送り直し、ページを離れても引き継ぐ

const OWNER: SessionOwner = { userId: "usr_example-a", fingerprint: "fp-a" };

// 形の決まった書き込みの操作はまだ無いので、テストの中で testWrite で組む。結果の既定は id のほかの項目も受ける形にする
const op = (name: string, def: Parameters<typeof testWrite>[1] & { item: z.ZodType }): OperationDef =>
  testWrite(name, { result: okItem(z.object({ id: z.string() }).loose()), ...def });

const OPS: OperationDef[] = [
  op("approvals.answer", {
    idempotencyKey: true,
    sameTarget: ["approval_id"],
    item: z.strictObject({
      approval_id: z.string(),
      project_id: z.string(),
      answer: z.string(),
      option: z.string().optional(),
      reason: z.string().optional(),
      version: z.number(),
      material_digest: z.string(),
      idempotency_key: z.string(),
    }),
    reasons: [
      { code: "monthly_cap_reached", status: 403, when: "always", ground: "capacity", keepsAccess: true },
    ],
  }),
  op("projects.create", {
    idempotencyKey: true,
    item: z.strictObject({ team_id: z.string(), name: z.string(), idempotency_key: z.string() }),
  }),
  op("projects.archive", { item: z.strictObject({ project_id: z.string(), version: z.number() }), sameTarget: ["project_id"] }),
  op("notices.mark_read", { item: z.strictObject({ notice_id: z.string() }) }),
  op("delegations.create", {
    idempotencyKey: true,
    onceOnly: ["item.token"],
    item: z.strictObject({ label: z.string(), idempotency_key: z.string() }),
    result: okItem(z.object({ id: z.string(), token: z.string().nullable() })),
  }),
  op("notification_targets.create", {
    idempotencyKey: true,
    secretInput: true,
    item: z.strictObject({ value: z.string(), idempotency_key: z.string() }),
  }),
];

// 送信の口が送った後の応答（classifyDirect が受ける形）
type Sent = Exclude<ApiReply, { kind: "aborted" }>;

const response = (status: number, result: unknown, extra: Partial<Extract<ApiReply, { kind: "response" }>> = {}): Sent => ({
  kind: "response",
  status,
  result: result as never,
  retryAfter: null,
  date: null,
  owner: OWNER,
  ...extra,
});
const itemOk = (item: unknown) => response(200, { ok: true, results: [{ ok: true, item }] });
const itemFail = (status: number, reason: string) => response(200, { ok: true, results: [{ ok: false, status, reason }] });
const whole = (status: number, reason: string, retryAfter: string | null = null) =>
  response(status, { ok: false, status, reason }, { retryAfter });
const NETWORK: Sent = { kind: "network", owner: OWNER };
const INVALID = response(200, { ok: false, status: 0, reason: "response_invalid" });
const list = (items: unknown[]) => response(200, { ok: true, results: [{ ok: true, items, next_cursor: null }] });

type Call = { name: string; items: readonly Record<string, unknown>[]; options?: { timed?: { since: { perf: number; wall: number } } } };
type Handler = (name: string, items: readonly Record<string, unknown>[], n: number) => ApiReply | Promise<ApiReply>;

function clientOf(handler: Handler) {
  const calls: Call[] = [];
  const client = {
    call: async (name: string, items: readonly Record<string, unknown>[], options?: Call["options"]) => {
      calls.push({ name, items, ...(options === undefined ? {} : { options }) });
      return handler(name, items, calls.filter((c) => c.name === name).length);
    },
  } as unknown as RouteClient<RouteId>;
  return { client, calls };
}

// 時刻の読み出しの作り物。読んだ回数を数える
function ioOf(over: Partial<ScreenIo> = {}) {
  let now = 1_700_000_000_000;
  const clock = createClock(() => now);
  const reads = { n: 0 };
  const io: ScreenIo = {
    online: () => true,
    readTime: async () => {
      reads.n++;
      return { reply: itemOk({}), apiNow: now, since: { perf: reads.n, wall: now } };
    },
    device: null,
    auth: {
      current: () => OWNER,
      isCurrent: async () => true,
      refresh: async () => false,
      signin: async () => {},
      sessionEnded: async () => {},
    },
    clock,
    ...over,
  };
  return { io, reads, advance: (ms: number) => (now += ms) };
}

// Web Locks の作り物。複数のタブで 1 つを共有し、ifAvailable で取れなければ null で呼ぶ
function locksOf() {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, options: { ifAvailable?: boolean }, fn: (lock: unknown) => Promise<unknown>) => {
      if (held.has(name)) return fn(null);
      held.add(name);
      try {
        return await fn({ name });
      } finally {
        held.delete(name);
      }
    },
  } as unknown as LockManager;
  return { locks, held };
}

// ロックを放すのは非同期なので、放した後の数は 1 回待ってから見る
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function storageOf() {
  const map = new Map<string, string>();
  return { map, storage: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) } };
}

// 端末のデータベースの記録の作り物。利用者・操作・対象で 1 件にし、本文ごと持つ
function recordsOf(): DirectRecords & { rows: Map<string, UnconfirmedWrite> } {
  const rows = new Map<string, UnconfirmedWrite>();
  return {
    rows,
    async claim(write, anew) {
      const found = [...rows.values()].find((r) => r.userId === write.userId && r.operation === write.operation && r.target === write.target);
      if (found !== undefined && !anew) return { kind: "existing", write: found };
      rows.set(write.id, write);
      return { kind: "created" };
    },
    async update(write) {
      if (rows.has(write.id)) rows.set(write.id, write);
    },
    async remove(write) {
      rows.delete(write.id);
    },
  };
}

function storeOf(o: { records?: DirectRecords | null; locks?: LockManager; blind?: ReturnType<typeof storageOf>; wallNow?: () => number } = {}) {
  return createUnconfirmedStore({
    records: o.records ?? null,
    blind: (o.blind ?? storageOf()).storage,
    locks: o.locks ?? locksOf().locks,
    wallNow: o.wallNow ?? (() => 1_700_000_000_000),
  });
}

// 待ちは数えるだけで、実際には待たない
function writerOf(client: RouteClient<RouteId>, io: ScreenIo, over: Partial<WriterOptions> = {}) {
  const waits: number[] = [];
  const store = over.store ?? storeOf({ records: recordsOf() });
  const writer = createWriter(client, io, {
    returnTo: "/approvals/a-1",
    store,
    ops: OPS,
    perfNow: () => 0,
    sleep: async (ms) => {
      waits.push(ms);
      return true;
    },
    ...over,
  });
  return { writer, waits, store };
}

const close = (writer: ReturnType<typeof writerOf>["writer"]) =>
  writer.submit("projects.archive", {}, { ids: { project_id: "p-1" }, check: { version: 1 } });

const createProject = (writer: ReturnType<typeof writerOf>["writer"]) =>
  writer.submit("projects.create", { name: "acme-1" }, { ids: { team_id: "t-1" } });

const APPROVE: { values: unknown; ctx: SubmitContext } = {
  values: { answer: "approved" },
  ctx: { ids: { approval_id: "a-1", project_id: "p-1" }, check: { version: 3, material_digest: "d1g3st00" } },
};

// 端末のデータの口の作り物。送る列へ置いた件と、拒否で渡したプロジェクトを持つ
function deviceOf() {
  const pressed: Draft[] = [];
  const denied: { ticket: ReadTicket; projectId: string }[] = [];
  const ticket: ReadTicket = { fetchSeq: 7, generation: 1, owner: OWNER };
  const device = {
    begin: async () => ticket,
    apply: async () => "shown",
    deny: async (t: ReadTicket, projectId: string) => {
      denied.push({ ticket: t, projectId });
      return "held";
    },
    readSnapshot: async () => ({ kind: "none" }),
    press: async (draft: Draft) => {
      pressed.push(draft);
      return `tag-${pressed.length}`;
    },
    subscribe: () => () => {},
  } as unknown as ScreenDevice;
  return { device, pressed, denied, ticket };
}

describe("classifyDirect", () => {
  it("GitHub の上限の 503 は、API が書く前に断ったものなので、送り直さずに理由を出せるよう拒否にする", () => {
    expect(classifyDirect(itemFail(503, "github_rate_limited"), false)).toMatchObject({ kind: "rejected", status: 503, reason: "github_rate_limited", scope: "item" });
    expect(classifyDirect(itemFail(503, "github_rate_limited"), true)).toMatchObject({ kind: "unknown", next: "stop" });
  });

  it("上限で断られたら、API が返した今の値・上限・減らし方を持ち、返さなければ持たない", () => {
    const capacity = { now: 65, limit: 64, unit: "items", reduce: "remove" } as const;
    const item = itemFail(409, "machine_limit_reached");
    const full = { ...item, result: { ok: true, results: [{ ok: false, status: 409, reason: "machine_limit_reached", capacity }] } } as typeof item;
    const request = whole(400, "too_many_items");
    const over = { ...request, result: { ok: false, status: 400, reason: "too_many_items", capacity } } as typeof request;
    for (const reply of [full, over]) expect(classifyDirect(reply, false)).toMatchObject({ kind: "rejected", capacity });
    expect(classifyDirect(item, false)).not.toHaveProperty("capacity");
  });

  it("初回のアイテムの成功で確定した", () => {
    expect(classifyDirect(itemOk({ id: "x" }), false)).toMatchObject({ kind: "confirmed", item: { ok: true, item: { id: "x" } } });
  });

  it("初回のアイテムの 400・403・404・409・422 と要求全体の 429 は確定していない", () => {
    for (const status of [400, 403, 404, 409, 422]) {
      expect(classifyDirect(itemFail(status, "x"), false)).toMatchObject({ kind: "rejected", status, scope: "item" });
    }
    expect(classifyDirect(whole(429, "too_many_requests", "3"), false)).toMatchObject({ kind: "rejected", status: 429, scope: "request" });
  });

  it("in_progress・5xx・通信の失敗・HTTP 200 の response_invalid は確定したか分からず、送り直す", () => {
    for (const reply of [itemFail(409, "in_progress"), itemFail(503, "unavailable"), whole(503, "unavailable"), NETWORK, INVALID]) {
      expect(classifyDirect(reply, false)).toMatchObject({ kind: "unknown", next: "again" });
      expect(classifyDirect(reply, true)).toMatchObject({ kind: "unknown", next: "again" });
    }
  });

  it("送り直しのアイテムの 403 は確定しませんでしたと扱わず、送り直しをやめて読み直す", () => {
    expect(classifyDirect(itemFail(403, "scope_insufficient"), true)).toMatchObject({ kind: "unknown", next: "stop", status: 403 });
    expect(classifyDirect(itemFail(409, "version_mismatch"), true)).toMatchObject({ kind: "unknown", next: "stop" });
  });

  it("送り直しの要求全体の 429 は待って送り直す", () => {
    expect(classifyDirect(whole(429, "too_many_requests", "5"), true)).toMatchObject({ kind: "unknown", next: "wait", retryAfter: "5" });
  });

  it.each([false, true])("決めた形でない本文の 429 は、理由を too_many_requests と読み替える（送り直し: %s）", (resent) => {
    const reply = response(429, { ok: false, status: 0, reason: "response_invalid" }, { retryAfter: "5" });
    expect(classifyDirect(reply, resent)).toEqual(classifyDirect(whole(429, "too_many_requests", "5"), resent));
  });

  it.each([200, 403, 502])("429 でない %i の response_invalid は、理由を読み替えない", (status) => {
    const reply = response(status, { ok: false, status: 0, reason: "response_invalid" });
    expect(classifyDirect(reply, false)).toMatchObject({ kind: "unknown", next: "again", status: 0, reason: "response_invalid" });
  });

  it("401 は認証", () => {
    expect(classifyDirect(whole(401, "unauthorized"), false)).toEqual({ kind: "auth" });
  });
});

describe("deniedProjectOf", () => {
  const approve = OPS[0]!;
  const item = { approval_id: "a-1", project_id: "p-1" };
  it("承認のアイテムの 403 と 404 でプロジェクトの ID を返す", () => {
    expect(deniedProjectOf(approve, item, classifyDirect(itemFail(403, "scope_insufficient"), false), null)).toBe("p-1");
    expect(deniedProjectOf(approve, item, classifyDirect(itemFail(404, "not_found"), true), null)).toBe("p-1");
    expect(deniedProjectOf(approve, { approval_id: "a-1" }, classifyDirect(itemFail(404, "not_found"), false), "p-9")).toBe("p-9");
  });

  it("role_insufficient と monthly_cap_reached（権限の喪失を示さない理由）では null", () => {
    expect(deniedProjectOf(approve, item, classifyDirect(itemFail(403, "role_insufficient"), false), null)).toBeNull();
    expect(deniedProjectOf(approve, item, classifyDirect(itemFail(403, "monthly_cap_reached"), false), null)).toBeNull();
  });

  it("プロジェクトに属さない操作・要求全体の拒否・ほかの状態では null", () => {
    const notice = OPS[3]!;
    expect(deniedProjectOf(notice, { notice_id: "n" }, classifyDirect(itemFail(404, "not_found"), false), null)).toBeNull();
    expect(deniedProjectOf(approve, item, classifyDirect(whole(403, "human_only"), false), null)).toBeNull();
    expect(deniedProjectOf(approve, item, classifyDirect(itemFail(409, "version_mismatch"), false), null)).toBeNull();
  });
});

describe("isUnappliedEnd と judgeReread", () => {
  const sent = { approval_id: "a-1", project_id: "p-1", version: 3 };
  const waiting = { state: "waiting", version: 3 };
  const unapplied = classifyDirect(itemFail(409, "version_mismatch"), true);
  const notEnded: (DirectVerdict | null)[] = [
    classifyDirect(itemFail(409, "in_progress"), true),
    classifyDirect(itemFail(400, "item_invalid"), true),
    classifyDirect(itemFail(422, "idempotency_key_reused"), true),
    classifyDirect(whole(429, "too_many_requests"), true),
    classifyDirect(whole(503, "unavailable"), true),
    classifyDirect(NETWORK, true),
    null,
    classifyDirect(itemFail(403, "scope_insufficient"), true),
    classifyDirect(itemFail(404, "not_found"), true),
  ];

  it("未適用の終了は、送り直しのアイテムの 409 で理由が in_progress でないときだけ", () => {
    expect(isUnappliedEnd(unapplied)).toBe(true);
    for (const v of notEnded) expect(isUnappliedEnd(v)).toBe(false);
    // 初回の 409 は送り直しの応答でない
    expect(isUnappliedEnd(classifyDirect(itemFail(409, "version_mismatch"), false))).toBe(false);
  });

  it("待っていて version が同じなら、未適用の終了のときだけ確定していない、ほかは処理中か分からない", () => {
    expect(judgeReread("approvals.answer", sent, unapplied, waiting)).toBe("not_confirmed");
    for (const v of notEnded) expect(judgeReread("approvals.answer", sent, v, waiting)).toBe("in_progress");
  });

  it("答え済みの依頼は changed で、確定とは扱わない", () => {
    expect(judgeReread("approvals.answer", sent, unapplied, { state: "answered", version: 4 })).toBe("changed");
  });

  it("移行・招待の行", () => {
    expect(judgeReread("project_transfers.create", { version: 2 }, null, { transfer: { team_id: "t-2" }, version: 3 })).toBe("changed");
    expect(judgeReread("project_transfers.create", { version: 2 }, unapplied, { transfer: null, version: 2 })).toBe("not_confirmed");
    expect(judgeReread("invitations.accept", { team_id: "t-1" }, null, [{ team_id: "t-1", my_role: "member" }])).toBe("changed");
    expect(judgeReread("invitations.accept", { team_id: "t-1" }, null, [])).toBe("unknown");
  });

  it("表に無い操作・読み直しの失敗・version の違いは判断できない", () => {
    expect(judgeReread("projects.archive", { version: 1 }, unapplied, { state: "open", version: 1 })).toBe("unknown");
    expect(judgeReread("projects.create", { team_id: "t" }, unapplied, { items: [] })).toBe("unknown");
    expect(judgeReread("approvals.answer", sent, unapplied, undefined)).toBe("unknown");
    expect(judgeReread("approvals.answer", sent, unapplied, { state: "waiting", version: 9 })).toBe("unknown");
  });
});

describe("resendWaitMs", () => {
  it("1・2・4・8・16 秒で、5 回目からは 16 秒で止める", () => {
    expect([1, 2, 3, 4, 5, 6].map((n) => resendWaitMs(n, NETWORK, 0))).toEqual([1000, 2000, 4000, 8000, 16000, 16000]);
  });

  it("429 は Retry-After に任せ、無ければ既定の待ち時間", () => {
    expect(resendWaitMs(1, whole(429, "too_many_requests", "7"), 0)).toBe(7000);
    expect(resendWaitMs(1, whole(429, "too_many_requests"), 0)).toBe(60_000);
  });
});

describe("Writer.submit の送り分け", () => {
  it("確定待ちをつながっていないときに確定待ちへ置き、確定のときのアイテムとキーをそのまま渡す", async () => {
    const { device, pressed } = deviceOf();
    const { io } = ioOf({ online: () => false, device });
    const { client, calls } = clientOf(() => itemOk({}));
    const { writer } = writerOf(client, io);
    const check = { version: 3, material_digest: "d1g3st00" };
    const outcome = await writer.submit("approvals.answer", { answer: "approved" }, { ids: APPROVE.ctx.ids, check });
    expect(outcome).toEqual({ kind: "pending" });
    expect(calls).toEqual([]);
    const draft = pressed[0]!;
    expect(draft).toMatchObject({ operation: "approvals.answer", targetId: "a-1", projectId: "p-1", check });
    expect(draft.item).toMatchObject({ approval_id: "a-1", version: 3, material_digest: "d1g3st00", answer: "approved" });
    expect(draft.item["idempotency_key"]).toBe(draft.idempotencyKey);
    // 押した後にフロントの値が変わっても、置いたアイテムは変わらない
    check.version = 4;
    expect(draft.item["version"]).toBe(3);
  });

  it("照合の値がそろわない確定待ちは置かずに共通のエラー", async () => {
    const { device, pressed } = deviceOf();
    const { io } = ioOf({ online: () => false, device });
    const { writer } = writerOf(clientOf(() => itemOk({})).client, io);
    const outcome = await writer.submit("approvals.answer", { answer: "approved" }, { ids: APPROVE.ctx.ids, check: { version: 3 } });
    expect(outcome).toEqual({ kind: "failed" });
    expect(pressed).toEqual([]);
  });

  it("送る列へ保存できなければ、送ったことにせず failed を返す", async () => {
    const { device } = deviceOf();
    const { io } = ioOf({ device: { ...device, press: async () => null } });
    const { client } = clientOf(() => itemOk({}));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("notices.mark_read", undefined, { ids: { notice_id: "n-1" } })).toEqual({ kind: "failed" });
  });

  it("キャッシュして送る操作は端末のデータがあれば送る列へ置く", async () => {
    const { device, pressed } = deviceOf();
    const { io } = ioOf({ device });
    const { client, calls } = clientOf(() => itemOk({}));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("notices.mark_read", undefined, { ids: { notice_id: "n-1" } })).toEqual({ kind: "queued", answerTag: "tag-1" });
    expect(pressed[0]).toMatchObject({ operation: "notices.mark_read", targetId: "n-1", idempotencyKey: null });
    expect(calls).toEqual([]);
  });

  it("まとめて送る操作は、API の上限までを 1 つの要求に載せ、結果を件の順に返す（#3833）", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((_name, items) =>
      response(200, { ok: true, results: items.map(({ notice_id }) => (notice_id === "n-1" ? { ok: false, status: 404, reason: "not_found" } : { ok: true, item: { notice_id } })) }),
    );
    const { writer } = writerOf(client, io);
    const ids = Array.from({ length: MAX_ITEMS + 1 }, (_, n) => `n-${n}`);
    const outcomes = await writer.submitAll("notices.mark_read", ids.map((notice_id) => ({ ids: { notice_id } })));
    expect(calls.map((c) => c.items.map((item) => item["notice_id"]))).toEqual([ids.slice(0, MAX_ITEMS), ids.slice(MAX_ITEMS)]);
    expect(outcomes.map((o) => o.kind)).toEqual(ids.map((id) => (id === "n-1" ? "rejected" : "confirmed")));
  });

  it("結果の分からない既読は記録を残さず、もう一度送れる（#3833）", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((_name, items, n) => (n === 1 ? NETWORK : response(200, { ok: true, results: items.map((item) => ({ ok: true, item })) })));
    const { writer } = writerOf(client, io);
    const ctxs = ["n-1", "n-2"].map((notice_id) => ({ ids: { notice_id } }));
    expect((await writer.submitAll("notices.mark_read", ctxs)).map((o) => o.kind)).toEqual(["unconfirmed", "unconfirmed"]);
    expect((await writer.submitAll("notices.mark_read", ctxs)).map((o) => o.kind)).toEqual(["confirmed", "confirmed"]);
    expect(calls).toHaveLength(2);
  });

  it("端末のデータが無くつながっていなければ送る列へ置かず offline", async () => {
    const { io } = ioOf({ online: () => false });
    const { client, calls } = clientOf(() => itemOk({}));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("notices.mark_read", undefined, { ids: { notice_id: "n-1" } })).toEqual({ kind: "offline" });
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toEqual({ kind: "offline" });
    expect(await close(writer)).toEqual({ kind: "offline" });
    expect(calls).toEqual([]);
  });

  it("組んだアイテムが形に外れると送らずに共通のエラー", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({}));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("approvals.answer", { answer: "approved", extra: 1 }, APPROVE.ctx)).toEqual({ kind: "failed" });
    expect(calls).toEqual([]);
  });
});

describe("Writer.submit の直の送信", () => {
  it("キーを持たない操作は時刻を読まずに送る。キーを持つ操作は初回の前に 1 度読む", async () => {
    const { io, reads } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "x" }));
    const { writer } = writerOf(client, io);
    expect(await close(writer)).toMatchObject({ kind: "confirmed" });
    expect(reads.n).toBe(0);
    expect(calls[0]!.items[0]).toEqual({ project_id: "p-1", version: 1 });
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toMatchObject({ kind: "confirmed" });
    expect(reads.n).toBe(1);
  });

  it("409 in_progress を受けると同じアイテムと同じキーで送り直し、成功で確定した", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((_n, _i, n) => (n < 3 ? itemFail(409, "in_progress") : itemOk({ id: "x" })));
    const onChecking = vi.fn();
    const { writer, waits, store } = writerOf(client, io);
    const outcome = await writer.submit("approvals.answer", APPROVE.values, { ...APPROVE.ctx, onChecking });
    expect(outcome).toMatchObject({ kind: "confirmed" });
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => JSON.stringify(c.items)))).toHaveProperty("size", 1);
    expect(calls[0]!.items[0]!["idempotency_key"]).toEqual(expect.any(String));
    expect(waits).toEqual([1000, 2000]);
    expect(onChecking).toHaveBeenCalled();
    // 確定したら記録を消し、次の押下を止めない
    const again = await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx);
    expect(again).toMatchObject({ kind: "confirmed" });
    expect(store.blinded()).toBe(false);
  });

  it("版の照合の無い初めての操作は、端末のデータを使えればそのまま送り、一覧を読み直さない", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "s-1" }));
    const frame = clientOf(() => list([]));
    expect(await createProject(writerOf(client, io, { store: storeOf({ records: recordsOf() }), frame: frame.client as never }).writer)).toMatchObject({ kind: "confirmed" });
    expect(calls).toHaveLength(1);
    expect(frame.calls).toHaveLength(0);
  });

  it("送り直しは、直前に読んだ時刻の読み出しを始めた時点を timed で送信の口へ渡す。初回は渡さない", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((_n, _i, n) => (n < 3 ? itemFail(409, "in_progress") : itemOk({ id: "x" })));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toMatchObject({ kind: "confirmed" });
    // 初回の前に 1 度、送り直しのたびに 1 度読む（読んだ回数を perf に入れてある）
    expect(calls.map((c) => c.options)).toEqual([undefined, { timed: { since: { perf: 2, wall: expect.any(Number) } } }, { timed: { since: { perf: 3, wall: expect.any(Number) } } }]);
  });

  it("送り直しが時刻の新しさの照合（stale-time）で送られなかったら、時刻を読み直して同じアイテムとキーで 1 度だけ送り直す", async () => {
    const { io, reads } = ioOf();
    const { client, calls } = clientOf((_n, _i, n) =>
      n === 1 ? itemFail(409, "in_progress") : n === 2 ? { kind: "aborted", reason: "stale-time" } : itemOk({ id: "x" }),
    );
    const { writer, waits } = writerOf(client, io);
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toMatchObject({ kind: "confirmed" });
    expect(calls).toHaveLength(3);
    expect(new Set(calls.map((c) => JSON.stringify(c.items)))).toHaveProperty("size", 1);
    expect(reads.n).toBe(3);
    expect(calls[2]!.options).toEqual({ timed: { since: { perf: 3, wall: expect.any(Number) } } });
    // 照合で送らなかった分は待ちを足さない
    expect(waits).toEqual([1000]);
  });

  it("時刻の読み直しの後も stale-time なら、記録を残して aborted を返す", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((_n, _i, n) => (n === 1 ? itemFail(409, "in_progress") : { kind: "aborted", reason: "stale-time" }));
    const records = recordsOf();
    const { writer } = writerOf(client, io, { store: storeOf({ records }) });
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toEqual({ kind: "aborted" });
    expect(calls).toHaveLength(3);
    expect([...records.rows.values()]).toMatchObject([{ phase: "stopped" }]);
  });

  it("409 in_progress が上限まで続くと、読み直して「確定したかを確かめられませんでした」の結果を返す", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((name) =>
      name === "approvals.get" ? itemOk({ state: "waiting", version: 3 }) : itemFail(409, "in_progress"),
    );
    const { writer, waits } = writerOf(client, io);
    const outcome: WriteOutcome = await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx);
    expect(outcome).toMatchObject({ kind: "unconfirmed", row: "in_progress", state: { state: "waiting", version: 3 } });
    expect(calls.filter((c) => c.name === "approvals.answer")).toHaveLength(1 + RESEND_LIMIT);
    expect(calls.at(-1)).toMatchObject({ name: "approvals.get", items: [{ approval_id: "a-1" }] });
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000]);
    if (outcome.kind !== "unconfirmed") throw new Error("結果が違う");
    expect(outcome.pending).toMatchObject({ resend: "with_body", phase: "stopped", operation: "approvals.answer" });
  });

  it("送り直しの 409 version_mismatch で止め、待っていて同じ version なら確定していない（押し直せる）", async () => {
    const { io } = ioOf();
    const { client } = clientOf((name, _i, n) =>
      name === "approvals.get" ? itemOk({ state: "waiting", version: 3 }) : n === 1 ? NETWORK : itemFail(409, "version_mismatch"),
    );
    const { writer, store } = writerOf(client, io);
    const outcome = await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx);
    expect(outcome).toMatchObject({ kind: "unconfirmed", row: "not_confirmed" });
    // 確定していないと分かったら記録を消し、次の押下で新しいキーを作れる
    const second = await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx);
    expect(second.kind).not.toBe("resume");
    expect(store.blinded()).toBe(false);
  });

  it("時間切れの後は、同じ中身と同じキーで送り直し、サーバーが 2 度行わないようにする（#3469）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const bodies: string[] = [];
      const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => {
        bodies.push(String(init?.body));
        return bodies.length === 1 ? new Promise(() => {}) : Promise.resolve(Response.json([{ ok: true, item: { id: "p-1" } }]));
      });
      const sender = createGuardedSender({ baseUrl: "https://api.example.invalid", fetch, ops: OPS, session: async () => ({ accessToken: "token-a", ...OWNER }), check: async () => null });
      const { io } = ioOf();
      const { client } = clientOf((name, items) => sender({ name, items }));
      const outcome = createProject(writerOf(client, io).writer);
      while (bodies.length === 0) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS);
      expect(await outcome).toMatchObject({ kind: "confirmed", item: { item: { id: "p-1" } } });
      expect(bodies).toHaveLength(2);
      expect(JSON.parse(bodies[0]!)[0].idempotency_key).toEqual(expect.any(String));
      expect(bodies[1]).toBe(bodies[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("初回の 409 は確定していないとして理由を返し、送り直さない", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemFail(409, "version_mismatch"));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toEqual({
      kind: "rejected",
      status: 409,
      reason: "version_mismatch",
      retryAfter: null,
    });
    expect(calls).toHaveLength(1);
  });

  it("初回のアイテムの 403 で、端末のデータがあれば送信を始めた時点の番号でそろえ方の deny へ渡す", async () => {
    const { device, denied, ticket } = deviceOf();
    const { io } = ioOf({ device });
    const { client } = clientOf(() => itemFail(403, "scope_insufficient"));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toMatchObject({ kind: "rejected", status: 403 });
    expect(denied).toEqual([{ ticket, projectId: "p-1" }]);
  });

  it("端末のデータが無いときの拒否はメモリの保留へ渡す。role_insufficient は渡さない", async () => {
    const { io } = ioOf();
    const hold = { hold: vi.fn(async () => {}) };
    const { client } = clientOf((_n, items) =>
      items[0]!["answer"] === "approved" ? itemFail(404, "not_found") : itemFail(403, "role_insufficient"),
    );
    const { writer } = writerOf(client, io, { hold });
    await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx);
    await writer.submit("approvals.answer", { answer: "rejected", reason: "直す" }, APPROVE.ctx);
    expect(hold.hold.mock.calls).toEqual([["p-1"]]);
  });

  it("キーを持たない操作の結果が分からないときは送り直さず、読み直して確かめる場所を返す", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => whole(503, "unavailable"));
    const { writer } = writerOf(client, io);
    const outcome = await close(writer);
    expect(outcome).toMatchObject({ kind: "unconfirmed", row: "unknown", checkAt: "R28", pending: { resend: "state_only" } });
    expect(calls.filter((c) => c.name === "projects.archive")).toHaveLength(1);
  });

  it("送り直しの前の期限を過ぎていれば送り直さない", async () => {
    let apiNow: number | null = 1_700_000_000_000;
    const { io } = ioOf({ readTime: async () => ({ reply: itemOk({}), apiNow, since: { perf: 0, wall: 0 } }) });
    const { client, calls } = clientOf(() => {
      apiNow = null;
      return NETWORK;
    });
    const { writer } = writerOf(client, io);
    const started = await createProject(writer);
    expect(started).toMatchObject({ kind: "unconfirmed", row: "unknown" });
    expect(calls.filter((c) => c.name === "projects.create")).toHaveLength(1);
  });

  it("送信の口が aborted を返したら記録を消してロックを放し、送り直さない", async () => {
    const { io } = ioOf();
    const shared = locksOf();
    const { client, calls } = clientOf(() => ({ kind: "aborted", reason: "session" }));
    const store = storeOf({ records: recordsOf(), locks: shared.locks });
    const { writer } = writerOf(client, io, { store });
    expect(await createProject(writer)).toEqual({ kind: "aborted" });
    expect(calls).toHaveLength(1);
    await flush();
    expect(shared.held.size).toBe(0);
  });

  it("初回の成功の応答を失った委任の発行で、送り直しの成功の token が null なら tokenLost", async () => {
    const { io } = ioOf();
    const { client } = clientOf((_n, _i, n) => (n === 1 ? NETWORK : itemOk({ id: "dlg-1", token: null })));
    const { writer } = writerOf(client, io);
    expect(await writer.submit("delegations.create", { label: "ci" }, { ids: {} })).toMatchObject({
      kind: "confirmed",
      tokenLost: true,
      item: { item: { id: "dlg-1" } },
    });
  });

  it("初回の成功は token があれば tokenLost を付けない", async () => {
    const { io } = ioOf();
    const { client } = clientOf(() => itemOk({ id: "dlg-1", token: "tok" }));
    const { writer } = writerOf(client, io);
    const outcome = await writer.submit("delegations.create", { label: "ci" }, { ids: {} });
    expect(outcome).toMatchObject({ kind: "confirmed" });
    expect(outcome).not.toHaveProperty("tokenLost");
  });

  it("ページを離れたら待ちを止め、記録を残す", async () => {
    const { io } = ioOf();
    const records = recordsOf();
    const controller = new AbortController();
    const { client, calls } = clientOf(() => NETWORK);
    const { writer } = writerOf(client, io, {
      store: storeOf({ records }),
      signal: controller.signal,
      sleep: async () => {
        controller.abort();
        return false;
      },
    });
    const outcome = await createProject(writer);
    expect(outcome).toMatchObject({ kind: "unconfirmed", row: "unknown" });
    expect(calls).toHaveLength(1);
    expect([...records.rows.values()]).toMatchObject([{ operation: "projects.create", phase: "stopped", input: { name: "acme-1" } }]);
  });
});

// projects.archive は冪等キーを持たず、REPEATABLE（繰り返しても結果が増えない操作）にも無い
describe("冪等キーを持たず、2 回実行すると結果が変わり得る操作の直の送信（#92）", () => {
  const TOO_MANY = whole(429, "too_many_requests", "3");

  function setup(handler: Handler) {
    const { io } = ioOf({ auth: { ...ioOf().io.auth, refresh: async () => true } });
    const { client, calls } = clientOf(handler);
    const records = recordsOf();
    const { writer, waits } = writerOf(client, io, { store: storeOf({ records }) });
    return { writer, waits, records, calls };
  }

  it.each([
    ["通信の失敗", NETWORK],
    ["503", whole(503, "unavailable")],
    ["本文が API の形でない 502", response(502, { ok: false, status: 0, reason: "response_invalid" })],
    ["本文が API の形でない 200", INVALID],
    ["HTTP 200 の本文のアイテムの 429", itemFail(429, "too_many_requests")],
  ])("%s では送り直さず、読み直しの結果を返す（受け入れ条件 11）", async (_name, reply) => {
    expect(classifyDirect(reply, false)).toMatchObject({ kind: "unknown" });
    const { writer, waits, records, calls } = setup(() => reply);
    expect(await close(writer)).toMatchObject({ kind: "unconfirmed", row: "unknown", checkAt: "R28" });
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
    expect([...records.rows.values()]).toMatchObject([{ operation: "projects.archive", phase: "stopped" }]);
  });

  it.each([
    ["初回", [TOO_MANY]],
    ["401 の後の送り直し", [whole(401, "unauthorized"), TOO_MANY]],
  ])("%sで受けた要求全体の 429 は確定していないとして返し、記録を残さず押し直せる（受け入れ条件 12）", async (_name, replies) => {
    expect(classifyDirect(TOO_MANY, false)).toMatchObject({ kind: "rejected", scope: "request", status: 429 });
    const { writer, waits, records, calls } = setup((_op, _items, n) => replies[n - 1] ?? itemOk({ id: "x" }));
    expect(await close(writer)).toEqual({ kind: "rejected", status: 429, reason: "too_many_requests", retryAfter: "3" });
    expect(calls).toHaveLength(replies.length);
    expect(waits).toEqual([]);
    expect(records.rows.size).toBe(0);
    expect(await close(writer)).toMatchObject({ kind: "confirmed" });
  });
});

describe("送った後にセッションが替わったとき（#290）", () => {
  const issue = (writer: ReturnType<typeof writerOf>["writer"]) => writer.submit("delegations.create", { label: "ci" }, { ids: {} });

  // 最後の応答が着く直前に、別の利用者へ切り替わる
  function switching(replies: ApiReply[]) {
    let current = true;
    const { io } = ioOf({ auth: { ...ioOf().io.auth, isCurrent: async () => current } });
    const { client, calls } = clientOf((_op, _items, n) => {
      if (n >= replies.length) current = false;
      return replies[n - 1] ?? itemOk({ id: "x", token: "tok" });
    });
    const records = recordsOf();
    const hold = { hold: vi.fn(async () => {}) };
    return { ...writerOf(client, io, { store: storeOf({ records }), hold }), calls, records, hold };
  }

  it.each<[string, ApiReply[]]>([
    ["初回の成功", [itemOk({ id: "dlg-1", token: "tok" })]],
    ["初回の拒否", [itemFail(409, "version_mismatch")]],
    ["送り直しの成功", [NETWORK, itemOk({ id: "dlg-1", token: "tok" })]],
    ["送り直しの拒否", [NETWORK, itemFail(409, "version_mismatch")]],
  ])("%sはフロントへ渡さず、token も渡らない", async (_name, replies) => {
    const { writer, calls } = switching(replies);
    expect(await issue(writer)).toEqual({ kind: "aborted" });
    expect(calls).toHaveLength(replies.length);
  });

  it("結果の分からない応答では、確かめていることも出さず、送り直しも読み直しもせずに記録を残す", async () => {
    const { writer, calls, waits, records } = switching([NETWORK]);
    const onChecking = vi.fn();
    expect(await writer.submit("approvals.answer", APPROVE.values, { ...APPROVE.ctx, onChecking })).toEqual({ kind: "aborted" });
    expect(onChecking).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(waits).toEqual([]);
    expect([...records.rows.values()]).toMatchObject([{ phase: "stopped" }]);
  });

  it("権限の喪失を示す拒否でも、今のセッションのプロジェクトを保留しない", async () => {
    const { writer, hold } = switching([itemFail(404, "not_found")]);
    expect(await writer.submit("approvals.answer", APPROVE.values, APPROVE.ctx)).toEqual({ kind: "aborted" });
    expect(hold.hold).not.toHaveBeenCalled();
  });

  it("残った件の確かめ直しの結果も渡さない", async () => {
    const { writer, records } = switching([itemOk({ id: "dlg-1", token: null })]);
    const left: UnconfirmedWrite = {
      id: "w-1",
      operation: "delegations.create",
      userId: OWNER.userId,
      target: "[]",
      projectId: null,
      item: { label: "ci", idempotency_key: "k-1" },
      input: { label: "ci" },
      idempotencyKey: "k-1",
      resend: "with_body",
      phase: "stopped",
      sentAt: 1_700_000_000_000,
      sentPerf: 0,
      lastReply: null,
    };
    records.rows.set(left.id, left);
    expect(await writer.recheck(left)).toEqual({ kind: "aborted" });
  });
});

// 端末のデータを使えないタブ（照合できない間）の押下。人に聞く前にフロントが確かめる（press-check.ts）
describe("照合できない間の押下", () => {
  const blindStore = () => storeOf({ records: null });
  const TEAM_OPS: OperationDef[] = [
    ...OPS,
    op("teams.create", { idempotencyKey: true, item: z.strictObject({ name: z.string(), idempotency_key: z.string() }) }),
    op("github_installations.start", { idempotencyKey: true, item: z.strictObject({ team_id: z.string(), idempotency_key: z.string() }) }),
  ];
  const createTeam = (writer: ReturnType<typeof writerOf>["writer"]) => writer.submit("teams.create", { name: "carul" }, { ids: {} });

  it("同じ名前のチームが無ければ、聞かずに作る", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "x", team_id: "team_new" }));
    const frame = clientOf(() => list([{ team_id: "team_a", name: "acme", my_role: "owner" }]));
    const { writer } = writerOf(client, io, { store: blindStore(), frame: frame.client as never, ops: TEAM_OPS });
    expect(await createTeam(writer)).toMatchObject({ kind: "confirmed" });
    expect(frame.calls.map((c) => c.name)).toEqual(["teams.list"]);
    expect(calls.map((c) => c.name)).toEqual(["teams.create"]);
  });

  it("同じ名前のチームがあれば送らず、その名前・作られた時刻・開く先を返して聞く", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf((name) => (name === "teams.get" ? itemOk({ team_id: "team_c", name: "carul", version: 1, created_at: "2026-12-15T00:00:00.000Z" }) : itemOk({ id: "x" })));
    const frame = clientOf(() => list([{ team_id: "team_c", name: "carul", my_role: "owner" }]));
    const { writer } = writerOf(client, io, { store: blindStore(), frame: frame.client as never, ops: TEAM_OPS });
    expect(await createTeam(writer)).toEqual({
      kind: "ask",
      ask: { why: "found", words: "team", found: { name: "carul", createdAt: "2026-12-15T00:00:00.000Z", open: "/t/team_c" } },
    });
    expect(calls.map((c) => c.name)).toEqual(["teams.get"]);
    // 「もう 1 つ作る」は聞かずに新しいキーで送る
    expect(await writer.startAnew({ op: "teams.create", values: { name: "carul" }, ctx: { ids: {} } })).toMatchObject({ kind: "confirmed" });
    expect(calls.map((c) => c.name)).toEqual(["teams.get", "teams.create"]);
  });

  it("一覧を読み直せなければ送らず、確かめられない理由を返して聞く", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "x" }));
    const frame = clientOf(() => NETWORK);
    const { writer } = writerOf(client, io, { store: blindStore(), frame: frame.client as never, ops: TEAM_OPS });
    expect(await createTeam(writer)).toEqual({ kind: "ask", ask: { why: "unreadable", words: "team" } });
    // 枠のクライアントが無くても読めないとする
    expect(await createTeam(writerOf(client, io, { store: blindStore(), ops: TEAM_OPS }).writer)).toEqual({ kind: "ask", ask: { why: "unreadable", words: "team" } });
    expect(calls).toHaveLength(0);
  });

  it("同じチームの同じ名前のプロジェクトがあれば聞き、ほかのチームの同じ名前は数えない", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "x" }));
    const rows = [{ project_id: "p-1", team_id: "t-2", name: "acme-1" }];
    const frame = clientOf(() => list(rows));
    const { writer } = writerOf(client, io, { store: blindStore(), frame: frame.client as never });
    expect(await createProject(writer)).toMatchObject({ kind: "confirmed" });
    rows.push({ project_id: "p-2", team_id: "t-1", name: "acme-1" });
    expect(await createProject(writer)).toEqual({
      kind: "ask",
      ask: { why: "found", words: "project", found: { name: "acme-1", createdAt: null, open: "/p/p-2/settings" } },
    });
    expect(calls).toHaveLength(1);
  });

  it("2 回送っても結果が増えない操作は、聞かずに送る", async () => {
    const { io } = ioOf();
    const { client, calls } = clientOf(() => itemOk({ id: "x" }));
    const { writer } = writerOf(client, io, { store: blindStore(), ops: TEAM_OPS });
    expect(await writer.submit("github_installations.start", {}, { ids: { team_id: "t-1" } })).toMatchObject({ kind: "confirmed" });
    expect(calls).toHaveLength(1);
  });

  it("確かめる方法の無い操作は、何が 2 回起きるかを返して聞く。端末のデータを開いている途中は聞かずに送る", async () => {
    const { client, calls } = clientOf(() => itemOk({ id: "x", token: "tok" }));
    const unusable = ioOf({ deviceWaiting: () => false }).io;
    expect(await writerOf(client, unusable, { store: blindStore() }).writer.submit("delegations.create", { label: "l" }, { ids: {} })).toEqual({
      kind: "ask",
      ask: { why: "twice", twice: "write.check.twice.delegations_create" },
    });
    expect(calls).toHaveLength(0);
    const waiting = ioOf({ deviceWaiting: () => true }).io;
    expect(await writerOf(client, waiting, { store: blindStore() }).writer.submit("delegations.create", { label: "l" }, { ids: {} })).toMatchObject({ kind: "confirmed" });
    expect(calls).toHaveLength(1);
  });

  it("端末のデータを開いている途中に作る操作を押すと、一覧を読み直して聞かずに送る", async () => {
    const { io } = ioOf({ deviceWaiting: () => true });
    const { client, calls } = clientOf(() => itemOk({ id: "x" }));
    const frame = clientOf(() => list([]));
    const { writer } = writerOf(client, io, { store: blindStore(), frame: frame.client as never, ops: TEAM_OPS });
    expect(await createTeam(writer)).toMatchObject({ kind: "confirmed" });
    expect(frame.calls).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });
});

describe("Writer.recheck と startAnew", () => {
  it("残った件のプロジェクトを見られなければ、送らずに見つからないときの理由を返し、ロックを放す", async () => {
    const { io } = ioOf();
    const shared = locksOf();
    const { client, calls } = clientOf(() => itemOk({ id: "s-1" }));
    const records: DirectRecords = { ...recordsOf(), claim: async () => ({ kind: "denied" }) };
    const { writer } = writerOf(client, io, { store: storeOf({ records, locks: shared.locks }) });
    expect(await createProject(writer)).toEqual({ kind: "rejected", status: 404, reason: "not_found", retryAfter: null });
    expect(calls).toEqual([]);
    await flush();
    expect(shared.held.size).toBe(0);
  });

  it("残った件があれば新しく組まずに残った件を返し、確かめ直すは同じキーで 1 回だけ送る", async () => {
    const { io } = ioOf();
    const records = recordsOf();
    let fail = true;
    const { client, calls } = clientOf(() => (fail ? NETWORK : itemOk({ id: "s-1" })));
    const store = storeOf({ records });
    const first = writerOf(client, io, { store }).writer;
    const stopped = await createProject(first);
    if (stopped.kind !== "unconfirmed") throw new Error("結果が違う");
    const key = stopped.pending.idempotencyKey;
    // 再読み込みの後。このタブのロックは放され、端末のデータベースの記録だけが残る
    const reloaded = writerOf(client, io, { store: storeOf({ records }) }).writer;
    const resumed = await reloaded.submit("projects.create", { name: "acme-2" }, { ids: { team_id: "t-1" } });
    expect(resumed).toMatchObject({ kind: "resume", pending: { idempotencyKey: key } });
    if (resumed.kind !== "resume") throw new Error("結果が違う");
    fail = false;
    const before = calls.length;
    expect(await reloaded.recheck(resumed.pending)).toMatchObject({ kind: "confirmed" });
    expect(calls.slice(before)).toHaveLength(1);
    expect(calls.at(-1)!.items[0]).toMatchObject({ idempotency_key: key, name: "acme-1" });
    expect(records.rows.size).toBe(0);
  });

  it("秘密の項目を持つ件は本文を残さず、確かめ直すで送り直さない", async () => {
    const { io } = ioOf();
    const records = recordsOf();
    const { client, calls } = clientOf(() => NETWORK);
    const { writer } = writerOf(client, io, { store: storeOf({ records }) });
    const outcome = await writer.submit("notification_targets.create", { value: "sk-example" }, { ids: {} });
    expect(outcome).toMatchObject({ kind: "unconfirmed" });
    const [row] = [...records.rows.values()];
    expect(row).toMatchObject({ item: null, resend: "state_only" });
    expect(JSON.stringify(row)).not.toContain("sk-example");
    const before = calls.length;
    expect(await writer.recheck(row!)).toMatchObject({ kind: "unconfirmed" });
    expect(calls.slice(before).filter((c) => c.name === "notification_targets.create")).toEqual([]);
  });

  it("別のスプリントとして始めるは新しいキーで送り、残った件は残す", async () => {
    const { io } = ioOf();
    const records = recordsOf();
    let n = 0;
    const { client, calls } = clientOf(() => (n++ === 0 ? NETWORK : itemOk({ id: "s-2" })));
    const { writer } = writerOf(client, io, { store: storeOf({ records }), sleep: async () => false });
    const stopped = await createProject(writer);
    if (stopped.kind !== "unconfirmed") throw new Error("結果が違う");
    expect(await writer.startAnew(stopped.pending)).toMatchObject({ kind: "confirmed" });
    const keys = calls.filter((c) => c.name === "projects.create").map((c) => c.items[0]!["idempotency_key"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect([...records.rows.values()]).toMatchObject([{ idempotencyKey: stopped.pending.idempotencyKey }]);
  });
});

// 応答だけを失った承認の回答を、残った記録から確かめ直す（#1840）。回答した人・回答の種類・選択肢・理由が記録と同じなら届いたとする
describe("結果の分からない承認の回答の確かめ直し", () => {
  const REPLY = { values: { answer: "reply", option: "承認する" }, ctx: APPROVE.ctx };
  const answeredWith = (answer: Record<string, unknown>) =>
    itemOk({ approval_id: "a-1", title: "版上げの PR のマージ", state: "answered", version: 4, answer: { word: "reply", option: "承認する", reason: null, step: null, answered_by_name: "acme", answered_at: "2026-12-21T15:48:00.000Z", ...answer } });

  // 初回は応答を失い、送り直しを待たずにページを離れた。残った記録を、開き直した後の別の口で確かめ直す
  async function leftAfterLost(read: () => ApiReply, answerReply: () => ApiReply = () => NETWORK, selfName: string | null = "acme") {
    const records = recordsOf();
    const { client, calls } = clientOf((name) => (name === "approvals.get" ? read() : answerReply()));
    const first = writerOf(client, ioOf().io, { store: storeOf({ records }), sleep: async () => false });
    const lost = await first.writer.submit("approvals.answer", REPLY.values, REPLY.ctx);
    if (lost.kind !== "unconfirmed") throw new Error("結果が違う");
    const [left] = [...records.rows.values()];
    const reopened = writerOf(client, ioOf({ selfName: () => selfName }).io, { store: storeOf({ records }) }).writer;
    return { outcome: await reopened.recheck(left!), records, calls, key: left!.idempotencyKey };
  }
  const answers = (calls: Call[]) => calls.filter((c) => c.name === "approvals.answer");

  it("同じ人が同じ中身で答え済みなら、届いたとして記録を消し、確定を返す", async () => {
    const { outcome, records } = await leftAfterLost(() => answeredWith({}));
    expect(outcome).toEqual({ kind: "confirmed", item: { approval_id: "a-1", state: "answered", version: 4 } });
    expect(records.rows.size).toBe(0);
  });

  it("確かめ直しは新しいキーを作らず、記録と同じキーと本文で 1 回だけ送り直す", async () => {
    const { calls, key } = await leftAfterLost(() => answeredWith({}));
    expect(answers(calls)).toHaveLength(2);
    expect(answers(calls).map((c) => c.items[0]!["idempotency_key"])).toEqual([key, key]);
    expect(answers(calls)[1]!.items[0]).toMatchObject({ answer: "reply", option: "承認する" });
  });

  it("同じキーの送り直しが成功すれば、読み直さずに記録を消す", async () => {
    let n = 0;
    const { outcome, records, calls } = await leftAfterLost(() => answeredWith({}), () => (n++ === 0 ? NETWORK : itemOk({ approval_id: "a-1", state: "answered", version: 4 })));
    expect(outcome).toMatchObject({ kind: "confirmed" });
    expect(records.rows.size).toBe(0);
    expect(calls.filter((c) => c.name === "approvals.get")).toHaveLength(1);
  });

  it("選択肢・理由・回答した人のどれかが違えば、確定した回答を記録に添えて残す", async () => {
    for (const differs of [{ option: "見送る" }, { reason: "来週に見直す" }, { answered_by_name: "other" }, { word: "approved", option: null }]) {
      const { outcome, records } = await leftAfterLost(() => answeredWith(differs));
      expect(outcome).toMatchObject({ kind: "unconfirmed", row: "changed" });
      expect([...records.rows.values()]).toMatchObject([{ checked: { state: "answered", title: "版上げの PR のマージ", answer: { answered_by_name: "acme", ...differs } } }]);
    }
  });

  it("自分の名前を読めなければ、同じ中身でも届いたと言わずに残す", async () => {
    const { outcome, records } = await leftAfterLost(() => answeredWith({}), () => NETWORK, null);
    expect(outcome).toMatchObject({ kind: "unconfirmed" });
    expect(records.rows.size).toBe(1);
  });

  it("取り下げられた依頼とまだ待っている依頼は、そのことを記録に添えて残す", async () => {
    const withdrawn = await leftAfterLost(() => itemOk({ approval_id: "a-1", title: "版上げ", state: "canceled", version: 4, answer: null }));
    expect([...withdrawn.records.rows.values()]).toMatchObject([{ checked: { state: "withdrawn", title: "版上げ", answer: null } }]);
    const waiting = await leftAfterLost(() => itemOk({ approval_id: "a-1", title: "版上げ", state: "waiting", version: 3, answer: null }));
    expect(waiting.outcome).toMatchObject({ kind: "unconfirmed", row: "in_progress" });
    expect([...waiting.records.rows.values()]).toMatchObject([{ checked: { state: "waiting", title: "版上げ" } }]);
  });

  it("依頼を読めない（見る権限を失った）ときは、題も回答も記録に添えない", async () => {
    const { records } = await leftAfterLost(() => itemFail(404, "not_found"));
    expect([...records.rows.values()]).toMatchObject([{ checked: { state: "unreadable", title: null, answer: null } }]);
  });
});

describe("createUnconfirmedStore", () => {
  const write = (over: Partial<UnconfirmedWrite> = {}): UnconfirmedWrite => ({
    id: "w-1",
    operation: "projects.create",
    userId: OWNER.userId,
    target: JSON.stringify([["project_id", "p-1"]]),
    projectId: "p-1",
    item: { project_id: "p-1", issues: [1], idempotency_key: "k-1" },
    input: { name: "acme-1" },
    idempotencyKey: "k-1",
    resend: "with_body",
    phase: "sending",
    sentAt: null,
    sentPerf: null,
    lastReply: null,
    ...over,
  });

  it("初回の応答を待つ間に別のタブで claim すると busy で、新しく送らない", async () => {
    const shared = locksOf();
    const records = recordsOf();
    const a = storeOf({ records, locks: shared.locks });
    const b = storeOf({ records, locks: shared.locks });
    expect(await a.claim(write())).toMatchObject({ kind: "claimed" });
    expect(await b.claim(write({ id: "w-2" }))).toEqual({ kind: "busy" });
  });

  it("片方のタブだけが端末のデータを使えなくても、2 つの claim は同時に成功しない", async () => {
    const shared = locksOf();
    const withDb = storeOf({ records: recordsOf(), locks: shared.locks });
    const blind = storeOf({ records: null, locks: shared.locks });
    expect(await blind.claim(write())).toMatchObject({ kind: "claimed" });
    expect(await withDb.claim(write({ id: "w-2" }))).toEqual({ kind: "busy" });
  });

  it("端末のデータが無いとき、localStorage に乱数と時刻の印だけを置き、対象の ID・キー・本文を置かない", async () => {
    const blind = storageOf();
    const store = storeOf({ records: null, blind });
    const got = await store.claim(write());
    expect(got.kind).toBe("claimed");
    const raw = blind.map.get(BLIND_KEY)!;
    expect(raw).not.toContain("p-1");
    expect(raw).not.toContain("k-1");
    expect(raw).not.toContain(OWNER.userId);
    const marks = JSON.parse(raw) as Record<string, unknown>[];
    expect(marks).toHaveLength(1);
    expect(Object.keys(marks[0]!).sort()).toEqual(["n", "until"]);
    expect(store.blinded()).toBe(true);
  });

  it("記録をメモリにだけ持つ間は新しい版への切り替えを止め、確定すると放す", async () => {
    let holding = 0;
    const hold = () => ((holding += 1), () => void (holding -= 1));
    const store = createUnconfirmedStore({ records: null, blind: storageOf().storage, locks: locksOf().locks, wallNow: () => 0, hold });
    const got = await store.claim(write());
    expect(holding).toBe(1);
    if (got.kind !== "claimed") throw new Error("登録できない");
    await store.settle(got.claim);
    expect(holding).toBe(0);
  });

  it("端末のデータが無いタブを再読み込みした後、ほかのタブの blinded が真になり、保持期間を過ぎた印は消す", async () => {
    const blind = storageOf();
    let now = 1_700_000_000_000;
    await storeOf({ records: null, blind, wallNow: () => now }).claim(write());
    // 再読み込みでメモリとロックは消え、印だけが残る
    const other = storeOf({ records: recordsOf(), blind, wallNow: () => now });
    expect(other.blinded()).toBe(true);
    now += 24 * 60 * 60 * 1000 + 1;
    expect(other.blinded()).toBe(false);
    expect(blind.map.get(BLIND_KEY)).toBe("[]");
  });

  it("release で記録とロックと自分の印を放し、同じ利用者が通常の操作を始められる", async () => {
    const shared = locksOf();
    const blind = storageOf();
    const store = storeOf({ records: null, locks: shared.locks, blind });
    const got = await store.claim(write());
    if (got.kind !== "claimed") throw new Error("取れない");
    await store.release(got.claim);
    await flush();
    expect(shared.held.size).toBe(0);
    expect(JSON.parse(blind.map.get(BLIND_KEY)!)).toEqual([]);
    const other = storeOf({ records: recordsOf(), locks: shared.locks, blind });
    expect(other.blinded()).toBe(false);
    expect(await other.claim(write({ id: "w-2" }))).toMatchObject({ kind: "claimed" });
  });

  it("端末のデータがあれば、ロックが空いた後に別のタブから同じ件を引ける", async () => {
    const shared = locksOf();
    const records = recordsOf();
    const a = storeOf({ records, locks: shared.locks });
    const got = await a.claim(write());
    if (got.kind !== "claimed") throw new Error("取れない");
    await a.update(got.claim, write({ phase: "stopped" }));
    await a.leave();
    const b: UnconfirmedStore = storeOf({ records, locks: shared.locks });
    expect(await b.claim(write({ id: "w-2" }))).toMatchObject({ kind: "existing", pending: { id: "w-1", phase: "stopped" } });
  });
});
