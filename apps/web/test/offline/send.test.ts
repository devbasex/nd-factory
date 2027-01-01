// @vitest-environment node
import { type OperationDef, pendingShape, type SameTarget } from "@nd-factory/contracts/operation";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it } from "vitest";
import { seal, unseal } from "../../src/offline/crypto.ts";
import { nextSeq } from "../../src/offline/db.ts";
import { prepareGuard } from "../../src/offline/guarded-commit.ts";
import { operationClassOf } from "../../src/offline/operation-classes.ts";
import { buildItem } from "../../src/offline/item-build.ts";
import { createOutbox, type Outbox, type OutboxBody, type OutboxItem, outboxRowOf } from "../../src/offline/outbox.ts";
import { classifyResult, createSender } from "../../src/offline/send.ts";
import type { Round, SendEvent } from "../../src/offline/send-round.ts";
import type { SnapshotKind } from "../../src/offline/snapshot-kinds.ts";
import { z } from "zod";
import { testWrite } from "./drafts.ts";
import { ACCESS_LOST, denied, json, NOW, OPS, ok, sendSetup } from "./send-support.ts";
import { freshIndexedDb } from "./support.ts";

beforeEach(freshIndexedDb);

const HOUR = 3_600_000;
const reply = (status: number, item?: { status: number; reason: string }) => ({
  kind: "response" as const,
  status,
  retryAfter: null,
  date: null,
  owner: { userId: "u", fingerprint: "f" },
  result:
    status !== 200
      ? { ok: false as const, status: 0, reason: "response_invalid" }
      : { ok: true as const, results: [item === undefined ? { ok: true, item: { id: "x" } } : { ok: false, ...item }] as never },
});
const confirm = operationClassOf("project_transfers.create");
const classify = (over: Partial<Parameters<typeof classifyResult>[0]>) =>
  classifyResult({ cls: confirm, resent: false, idempotent: true, hasInput: true, reply: reply(200), ...over }).kind;

describe("段 2 の結果の判定", () => {
  it.each([
    ["成功", reply(200), "done"],
    ["version_mismatch", reply(200, { status: 409, reason: "version_mismatch" }), "reject"],
    ["state_mismatch", reply(200, { status: 409, reason: "state_mismatch" }), "reject"],
    ["1 回目の 403", reply(200, { status: 403, reason: "forbidden" }), "reject"],
    ["400", reply(200, { status: 400, reason: "item_invalid" }), "reject"],
    ["422", reply(200, { status: 422, reason: "idempotency_key_reused" }), "unknown"],
    ["in_progress", reply(200, { status: 409, reason: "in_progress" }), "retry"],
    ["429", reply(429), "retry"],
    ["503", reply(503), "retry"],
    ["401", reply(401), "auth"],
    ["形の違う 502", reply(502), "retry"],
    ["通信の失敗", { kind: "network" as const, owner: { userId: "u", fingerprint: "f" } }, "retry"],
  ])("%s", (_name, answer, kind) => {
    expect(classify({ reply: answer })).toBe(kind);
  });

  // 現状固定: 答えごとの、判定の値の全体
  const later = { kind: "retry", rateLimited: false, unsent: false };
  const outside = (status: number, result: object) => ({ ...reply(status), result: result as never });
  it.each([
    ["本文が API の形の 403", outside(403, { ok: false, status: 403, reason: "forbidden" }), { kind: "reject", hold: true, deny: true, result: { ok: false, status: 403, reason: "forbidden" } }],
    ["本文が API の形の 409", outside(409, { ok: false, status: 409, reason: "taken" }), { kind: "reject", hold: true, deny: false, result: { ok: false, status: 409, reason: "taken" } }],
    ["本文が API の形の 500", outside(500, { ok: false, status: 500, reason: "internal" }), later],
    ["本文の形が違う 403", outside(403, { ok: false, status: 0, reason: "response_invalid" }), later],
    ["本文の形が違う 200", outside(200, { ok: false, status: 0, reason: "response_invalid" }), later],
    ["結果の無い 200", outside(200, { ok: true, results: [] }), later],
    ["アイテムの 429", reply(200, { status: 429, reason: "rate_limited" }), later],
    ["アイテムの 503", reply(200, { status: 503, reason: "unavailable" }), later],
    ["アイテムの 422", reply(200, { status: 422, reason: "used" }), { kind: "unknown", deny: false, stop: false, result: { status: 422, reason: "used" } }],
    ["アイテムの in_progress", reply(200, { status: 409, reason: "in_progress" }), later],
    ["429", reply(429), { kind: "retry", rateLimited: true, unsent: true }],
  ])("%sの判定の値", (_name, answer, decision) => {
    expect(classifyResult({ cls: confirm, resent: false, idempotent: true, hasInput: false, reply: answer })).toEqual(decision);
  });

  it("再送の 404 は、権限の喪失を示さない理由の印に関わらず対象を保留の並びに足し、続きを止めない", () => {
    const answer = reply(200, { status: 404, reason: "not_found" });
    expect(classifyResult({ cls: confirm, resent: true, idempotent: true, hasInput: true, reply: answer, keepsAccess: () => true })).toEqual({ kind: "unknown", deny: true, stop: false, result: { status: 404, reason: "not_found" } });
  });

  it("再送の 403・404 は結果未確認、冪等キーを受けない操作の 503 も結果未確認で止める", () => {
    for (const status of [403, 404]) {
      expect(classify({ resent: true, reply: reply(200, { status, reason: "x" }) })).toBe("unknown");
    }
    expect(classifyResult({ cls: confirm, resent: false, idempotent: false, hasInput: true, reply: reply(503) })).toMatchObject({
      kind: "unknown",
      stop: true,
    });
    expect(classify({ cls: operationClassOf("users.update"), idempotent: false, reply: reply(503) })).toBe("retry");
  });

  it("権限の喪失を示さない理由の 403 は、初回も再送も対象を保留の並びに足さない", () => {
    const input = {
      cls: operationClassOf("organizer_messages.withdraw"),
      idempotent: false,
      hasInput: false,
      reply: reply(200, { status: 403, reason: "organizer_owner_only" }),
      keepsAccess: (reason: string) => reason === "organizer_owner_only",
    };
    expect(classifyResult({ ...input, resent: false })).toMatchObject({ kind: "reject", deny: false });
    expect(classifyResult({ ...input, resent: true })).toMatchObject({ kind: "unknown", deny: false });
  });

  it("入力を持たないキャッシュして送るの拒否は保留にしない", () => {
    const decision = classifyResult({
      cls: operationClassOf("notices.mark_read"),
      resent: false,
      idempotent: false,
      hasInput: false,
      reply: reply(200, { status: 404, reason: "not_found" }),
    });
    expect(decision).toMatchObject({ kind: "reject", hold: false, deny: true });
  });
});

describe("冪等キーを持たず、2 回実行すると結果が変わり得る操作の送り直し（#92）", () => {
  const decide = (answer: Parameters<typeof classifyResult>[0]["reply"], resent = false) =>
    classifyResult({ cls: operationClassOf("projects.archive"), resent, idempotent: false, hasInput: true, reply: answer });

  it.each([
    ["通信の失敗", { kind: "network" as const, owner: { userId: "u", fingerprint: "f" } }],
    ["503", reply(503)],
    ["本文が API の形でない 502", reply(502)],
    ["本文が API の形でない 200", { ...reply(200), result: { ok: false as const, status: 0, reason: "response_invalid" } }],
    ["HTTP 200 の本文のアイテムの 429", reply(200, { status: 429, reason: "too_many_requests" })],
  ])("%s では送り直さず、結果未確認で止める（受け入れ条件 11）", (_name, answer) => {
    expect(decide(answer)).toEqual({ kind: "unknown", deny: false, stop: true });
  });

  it.each([false, true])("要求全体の 429 は、実行されていないとして送り直しを待つ（resent=%s。受け入れ条件 12）", (resent) => {
    expect(decide(reply(429), resent)).toEqual({ kind: "retry", rateLimited: true, unsent: true });
  });
});

// 送る側の読み書きの直後に、ほかの処理（取り下げなど）を割り込ませる
type Hooks = {
  afterFind?: () => Promise<void>;
  afterMark?: (item: OutboxItem) => Promise<void>;
  afterApiTime?: () => Promise<void>;
  // 会話の写しの書き込みを用意した直後に、別のタブの読み直しで写しを書き換える回数
  conversationConflicts?: number;
  // 会話の写しを読んだ直後に、別のタブの読み直しを割り込ませる
  afterConversationRead?: () => Promise<void>;
  // 会話の写しを読んだ直後に、同じセッションのまま見られる対象の記録を書き直す回数
  authzChanges?: number;
  // 会話の写しを読んだ回数
  conversationReads: number;
  // noteSentItem が送る列の件を読んだ直後（書き込みのトランザクションの前）に、ほかの処理を割り込ませる
  afterNoteRead?: () => Promise<void>;
};

type SendSetup = Awaited<ReturnType<typeof sendSetup>>;

// 割り込みは 1 回だけ。呼ぶ前に外すので、割り込みの中で次の割り込みを仕掛けられる
function takeHook<K extends Exclude<keyof Hooks, "conversationReads">>(hooks: Hooks, key: K): Hooks[K] {
  const hook = hooks[key];
  delete hooks[key];
  return hook;
}

function racingWait(t: SendSetup, hooks: Hooks): SendSetup["wait"] {
  // 応答の時刻を書いた直後（件の反映の前）に、ほかのタブの処理を割り込ませる
  return {
    ...t.wait,
    writeApiTime: async (owner: Round["owner"], ms: number) => {
      const written = await t.wait.writeApiTime(owner, ms);
      await takeHook(hooks, "afterApiTime")?.();
      return written;
    },
  };
}

function racingOutbox(t: SendSetup, hooks: Hooks): Outbox {
  // noteSentItem だけは、送る列の行を読んだ直後に割り込めるデータベースで組む
  const watched = new Proxy(t.db, {
    get(target, prop) {
      if (prop === "get") {
        return async (...args: Parameters<typeof target.get>) => {
          const row = await target.get(...args);
          const hook = args[0] === "outbox" ? takeHook(hooks, "afterNoteRead") : undefined;
          if (hook !== undefined) await hook();
          return row;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  const noting = createOutbox({ db: watched, clock: { ...createClock(), epochMs: () => t.state.wall } });
  return {
    ...t.outbox,
    find: async (answerTag) => {
      const found = await t.outbox.find(answerTag);
      await takeHook(hooks, "afterFind")?.();
      return found;
    },
    markSendStarted: async (item, sentAt) => {
      const marked = await t.outbox.markSendStarted(item, sentAt);
      const hook = takeHook(hooks, "afterMark");
      if (marked !== null) await hook?.(marked);
      return marked;
    },
    noteSentItem: noting.noteSentItem,
  };
}

function racingCache(t: SendSetup, hooks: Hooks): SendSetup["cache"] {
  return {
    ...t.cache,
    readGuarded: async (guard, kind, targetId) => {
      const read = await t.cache.readGuarded(guard, kind, targetId);
      hooks.conversationReads += 1;
      await takeHook(hooks, "afterConversationRead")?.();
      const changes = hooks.authzChanges ?? 0;
      if (changes > 0) {
        hooks.authzChanges = changes - 1;
        const record = { generation: changes, allowedProjectIds: [], listedSeq: 0, mismatchProjectIds: [], mismatchSeq: null, denied: [] };
        await t.db.put("authz", { id: "authz", ...(await seal(t.keys.key, record)) });
      }
      return read;
    },
    prepareReplace: async (guard, kind, targetId, value, fetchSeq, receivedAt) => {
      const write = await t.cache.prepareReplace(guard, kind, targetId, value, fetchSeq, receivedAt);
      const conflicts = hooks.conversationConflicts ?? 0;
      if (conflicts > 0) {
        hooks.conversationConflicts = conflicts - 1;
        // 先映しした項目を残したまま、写しの行を書き直す
        await t.cache.applyOptimistic(guard, kind, targetId, (current) => current);
      }
      return write;
    },
  };
}

// 送る側と、送る列を 1 回送る run、保留の理由を読む held を組む。渡さない依存と Round の呼び出し先は、素通しか何もしないもの
function assembleSender(
  t: SendSetup,
  deps: Partial<Parameters<typeof createSender>[0]> = {},
  callbacks: Partial<Pick<Round, "revert" | "reconfirm" | "onAuth" | "report">> = {},
) {
  const round: Round = {
    owner: t.owner,
    mismatchProjectIds: new Set<string>(),
    apiNow: null,
    revert: async () => {},
    reconfirm: async () => {},
    onAuth: () => {},
    report: () => {},
    ...callbacks,
  };
  const sender = createSender({
    db: t.db,
    outbox: t.outbox,
    wait: t.wait,
    cache: t.cache,
    send: t.sender,
    clock: { ...createClock(), epochMs: () => t.state.wall },
    ops: OPS,
    perfNow: () => t.state.perf,
    wallNow: () => t.state.wall,
    log: { info: () => {}, warn: () => {} },
    notify: () => {},
    ...deps,
  });
  const run = async () => sender.sendQueue(round, (await t.outbox.readBatch()).items);
  const held = async () => (await t.db.getAll("held")).map((r) => r.holdReason);
  return { round, sender, run, held };
}

async function setup() {
  const t = await sendSetup();
  const events: SendEvent[] = [];
  const reverted: string[] = [];
  const counts = { reconfirm: 0, auth: 0 };
  const hooks: Hooks = { conversationReads: 0 };
  const { round, sender, run, held } = assembleSender(
    t,
    { outbox: racingOutbox(t, hooks), wait: racingWait(t, hooks), cache: racingCache(t, hooks) },
    {
      revert: async (item) => void reverted.push(item.targetId),
      reconfirm: async () => void (counts.reconfirm += 1),
      onAuth: () => void (counts.auth += 1),
      report: (event) => void events.push(event),
    },
  );
  const sent = () => t.writes().map((r) => (r.items[0] as { text: string }).text);
  return { ...t, round, sender, events, reverted, counts, run, held, sent, hooks };
}

describe("送る列を送る", () => {
  it("押した順に送り、冪等キーは受ける操作にだけ入れ、成功した件を消す", async () => {
    const t = await setup();
    await t.enqueue("users.update", "first");
    await t.enqueue("project_transfers.create", "second");
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["first", "second"]);
    expect(t.writes()[0]!.items[0]).not.toHaveProperty("idempotency_key");
    expect(t.writes()[1]!.items[0]).toHaveProperty("idempotency_key");
    expect(await t.db.count("outbox")).toBe(0);
    expect(t.events.map((e) => e.kind)).toEqual(["confirmed"]);
    t.db.close();
  });

  it("照合の値の無い確定待ちは送らず、保留へ移す", async () => {
    const t = await setup();
    const item = await t.enqueue("project_transfers.create", "bare");
    // 照合の値を持たずに保存された件
    const row = (await t.db.get("outbox", item.answerTag))!;
    const { check: _check, ...body } = await unseal<Record<string, unknown>>(t.keys.key, row);
    await t.db.put("outbox", { ...row, ...(await seal(t.keys.key, body)) });
    expect(await t.run()).toBe("done");
    expect(t.writes()).toEqual([]);
    expect(await t.held()).toEqual(["unmigrated"]);
    t.db.close();
  });

  it("確定待ちは、依頼の状態や資料が変わっていれば拒まれ、保留の件に入力を残す", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "state");
    await t.enqueue("project_transfers.create", "version", { check: { version: 3 } });
    t.replies.push(
      () => denied(409, "state_mismatch"),
      () => denied(409, "version_mismatch"),
    );
    expect(await t.run()).toBe("done");
    expect(t.writes()[1]!.items[0]).toMatchObject({ version: 3 });
    expect(await t.held()).toEqual(["rejected", "rejected"]);
    expect(t.events.map((e) => e.kind)).toEqual(["rejected", "rejected"]);
    t.db.close();
  });

  it("一時の失敗で後続を止め、次の回で同じ冪等キーで送り直す", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "first");
    await t.enqueue("project_transfers.create", "second");
    t.replies.push(() => new TypeError("offline"));
    expect(await t.run()).toBe("stopped");
    expect(t.sent()).toEqual(["first"]);
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["first", "first", "second"]);
    const [a, b] = t.writes().map((r) => (r.items[0] as { idempotency_key: string }).idempotency_key);
    expect(a).toBe(b);
    t.db.close();
  });

  it("429 は待機の期限を書いて止め、冪等キーを受けない操作は印を戻す", async () => {
    const t = await setup();
    await t.enqueue("users.update");
    t.replies.push(() => json({}, { status: 429, headers: { "retry-after": "30" } }));
    expect(await t.run()).toBe("stopped");
    expect(await t.wait.read()).toEqual({ retryUntil: NOW + 30_000, backoffMs: 0 });
    expect((await t.outbox.readBatch()).items[0]).toMatchObject({ sendStarted: false });
    t.db.close();
  });

  it("冪等キーを持たない確定待ちは、要求全体の 429 を重ねて受けても結果未確認にせず、待機の期限を書いて次の回で送り直す（#92 の受け入れ条件 12）", async () => {
    const t = await setup();
    await t.enqueue("projects.archive");
    const limited = () => json({}, { status: 429, headers: { "retry-after": "30" } });
    t.replies.push(limited, limited);
    for (let round = 0; round < 2; round += 1) {
      expect(await t.run()).toBe("stopped");
      expect(await t.wait.read()).toEqual({ retryUntil: NOW + 30_000, backoffMs: 0 });
      expect((await t.outbox.readBatch()).items[0]).toMatchObject({ sendStarted: false });
      expect(await t.held()).toEqual([]);
    }
    expect(await t.run()).toBe("done");
    expect(t.writes()).toHaveLength(3);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("成功の応答は、送る前に見た待機の期限だけを解き、応答を待つ間に別のタブが書いた期限は残す", async () => {
    const t = await setup();
    await t.wait.write(t.owner, { retryUntil: NOW - 1_000, backoffMs: 60_000 });
    await t.enqueue("users.update", "first");
    expect(await t.run()).toBe("done");
    expect(await t.wait.read()).toBeNull();
    await t.enqueue("users.update", "second");
    const later = { retryUntil: NOW + 90_000, backoffMs: 60_000 };
    t.replies.push(async () => {
      await t.wait.write(t.owner, later);
      return ok();
    });
    expect(await t.run()).toBe("done");
    expect(await t.db.count("outbox")).toBe(0);
    expect(await t.wait.read()).toEqual(later);
    t.db.close();
  });

  it("成功を反映する前にセッションが替われば、件も待機の期限も変えずに止める", async () => {
    const t = await setup();
    const waiting = { retryUntil: NOW - 1_000, backoffMs: 60_000 };
    await t.wait.write(t.owner, waiting);
    await t.enqueue("users.update", "first");
    t.hooks.afterApiTime = async () => void (t.state.flagged = true);
    expect(await t.run()).toBe("stopped");
    t.state.flagged = false;
    expect(await t.db.count("outbox")).toBe(1);
    expect(await t.wait.read()).toEqual(waiting);
    t.db.close();
  });

  it("401 は件を残して認証の回復へ渡す", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.replies.push(() => json({}, { status: 401 }));
    expect(await t.run()).toBe("stopped");
    expect(t.counts.auth).toBe(1);
    expect(await t.db.count("outbox")).toBe(1);
    t.db.close();
  });

  it("期限切れの確定待ちは送らず保留にして後続へ進む", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "old", { pressedFloor: NOW - 24 * HOUR });
    await t.enqueue("project_transfers.create", "new");
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["new"]);
    expect(await t.held()).toEqual(["expired"]);
    t.db.close();
  });

  it("時刻の読み出しが一時の失敗なら、件を残して止める", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.setTime(() => new TypeError("offline"));
    expect(await t.run()).toBe("stopped");
    expect(t.writes()).toEqual([]);
    expect((await t.outbox.readBatch()).items[0]).toMatchObject({ sendStarted: false });
    t.db.close();
  });

  it("時刻の読み出しに 60 秒かかれば 1 回だけ読み直し、まだ合わなければ印を戻して止める", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.setTime(() => {
      t.state.perf += 60_000;
      return json([{ ok: true, items: [], next_cursor: null }]);
    });
    expect(await t.run()).toBe("stopped");
    expect(t.requests.map((r) => r.name)).toEqual(["projects.list", "projects.list"]);
    expect((await t.outbox.readBatch()).items[0]).toMatchObject({ sendStarted: false, sentAt: null });
    t.db.close();
  });

  it("送り始めた冪等キーを受けない確定待ちは送り直さず、結果未確認にする", async () => {
    const t = await setup();
    const item = await t.enqueue("projects.archive");
    await t.outbox.markSendStarted(item, NOW);
    await t.run();
    expect(t.writes()).toEqual([]);
    expect(await t.held()).toEqual(["unknown-result"]);
    t.db.close();
  });

  it("所属の食い違いのプロジェクトの件に達したら、後続も残して止める", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "mix", { projectId: "p-mix" });
    await t.enqueue("project_transfers.create", "other");
    t.round.mismatchProjectIds = new Set(["p-mix"]);
    expect(await t.run()).toBe("stopped");
    expect(t.writes()).toEqual([]);
    expect(await t.db.count("outbox")).toBe(2);
    t.db.close();
  });

  it("403 は対象の表示を保留して確かめ直し、後続へ進む", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "first");
    await t.enqueue("project_transfers.create", "second");
    // 要求全体の理由（scope_insufficient など）は要素の結果に出ないので、操作が宣言した印の無い 403 を使う
    t.replies.push(() => denied(403, ACCESS_LOST));
    expect(await t.run()).toBe("done");
    expect(t.counts.reconfirm).toBe(1);
    expect(t.sent()).toEqual(["first", "second"]);
    expect(await t.held()).toEqual(["rejected"]);
    expect((await prepareGuard(t.db, t.owner))!.authz!.denied.map((d) => d.id)).toEqual(["p-example"]);
    t.db.close();
  });

  it("権限の喪失を示さない印のある 403 は、対象の表示を保留せず、確かめ直さない", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "first");
    t.replies.push(() => denied(403, "role_insufficient"));
    expect(await t.run()).toBe("done");
    expect(t.counts.reconfirm).toBe(0);
    expect(await t.held()).toEqual(["rejected"]);
    expect((await prepareGuard(t.db, t.owner))!.authz?.denied ?? []).toEqual([]);
    t.db.close();
  });

  it("キャッシュして送るの拒否は先映しを取り消す", async () => {
    const t = await setup();
    await t.enqueue("notices.mark_read", "n1", { projectId: null });
    t.replies.push(() => denied(409, "state_mismatch"));
    await t.run();
    expect(t.reverted).toEqual(["n1"]);
    expect(await t.db.count("outbox")).toBe(0);
    expect(await t.db.count("held")).toBe(0);
    t.db.close();
  });

  describe("続けて並んだ既読を 1 つの要求にまとめる（#3833）", () => {
    const marks = async (ids: readonly string[]) => {
      // 1 つのテストで何度か組めるよう、端末のデータベースを作り直す
      freshIndexedDb();
      const t = await setup();
      for (const id of ids) await t.enqueue("notices.mark_read", id, { projectId: null });
      const requested = () => t.writes().map((r) => r.items.map((item) => item["text"]));
      const left = async () => (await t.outbox.readBatch()).items.map(({ targetId, sendStarted }) => ({ targetId, sendStarted }));
      return { ...t, requested, left };
    };

    it("1 回で送り、成功した件をすべて消す", async () => {
      const t = await marks(["n1", "n2", "n3"]);
      expect(await t.run()).toBe("done");
      expect(t.requested()).toEqual([["n1", "n2", "n3"]]);
      expect(await t.left()).toEqual([]);
      t.db.close();
    });

    it("1 件が断られても、ほかの件は成功として消し、断られた件だけを知らせる", async () => {
      const t = await marks(["n1", "n2", "n3"]);
      const done = { ok: true, item: { id: "id-example" } };
      t.replies.push(() => json([done, { ok: false, status: 404, reason: "not_found" }, done]));
      expect(await t.run()).toBe("done");
      expect(await t.left()).toEqual([]);
      expect(t.events.map((e) => [e.kind, e.reason])).toEqual([["rejected", "not_found"]]);
      expect(t.reverted).toEqual(["n2"]);
      t.db.close();
    });

    it("通信の失敗では、どの件も残して次の回にまとめて送り直す", async () => {
      const t = await marks(["n1", "n2"]);
      t.replies.push(() => new TypeError("offline"));
      expect(await t.run()).toBe("stopped");
      expect((await t.left()).map((item) => item.targetId)).toEqual(["n1", "n2"]);
      expect(await t.run()).toBe("done");
      expect(t.requested()).toEqual([["n1", "n2"], ["n1", "n2"]]);
      expect(await t.left()).toEqual([]);
      t.db.close();
    });

    it("要求全体の 429 は、待機の期限を 1 回分だけ延ばし、どの件も送っていない件として残す", async () => {
      const waitAfter = async (ids: readonly string[]) => {
        const t = await marks(ids);
        t.replies.push(() => json({ reason: "too_many_requests" }, { status: 429 }));
        expect(await t.run()).toBe("stopped");
        expect(await t.left()).toEqual(ids.map((targetId) => ({ targetId, sendStarted: false })));
        const backoff = (await t.wait.read())?.backoffMs;
        t.db.close();
        return backoff;
      };
      const one = await waitAfter(["n1"]);
      expect(one).toBeGreaterThan(0);
      expect(await waitAfter(["n1", "n2", "n3"])).toBe(one);
    });

    it("送る直前にセッションが外れたら、送らずにどの件も送っていない件として残す", async () => {
      const t = await marks(["n1", "n2"]);
      t.state.flagged = true;
      expect(await t.run()).toBe("stopped");
      expect(t.requested()).toEqual([]);
      t.state.flagged = false;
      expect(await t.left()).toEqual([{ targetId: "n1", sendStarted: false }, { targetId: "n2", sendStarted: false }]);
      t.db.close();
    });

    it("API の上限を超える件は分け、同じ通知は同じ要求に 2 つ載せない", async () => {
      const ids = Array.from({ length: MAX_ITEMS + 1 }, (_, n) => `n${n}`);
      const many = await marks(ids);
      expect(await many.run()).toBe("done");
      expect(many.requested()).toEqual([ids.slice(0, MAX_ITEMS), ids.slice(MAX_ITEMS)]);
      many.db.close();
      const twice = await marks(["n1", "n2", "n1"]);
      expect(await twice.run()).toBe("done");
      expect(twice.requested()).toEqual([["n1", "n2"], ["n1"]]);
      twice.db.close();
    });
  });

  it("応答の前にフラグが立てば、レスポンスを捨てて件を残す", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.replies.push(() => {
      t.state.flagged = true;
      return ok();
    });
    expect(await t.run()).toBe("stopped");
    expect(await t.db.count("outbox")).toBe(1);
    t.db.close();
  });
});

describe("取り下げ", () => {
  it.each([
    ["already_withdrawn", "先に取り下げられていた", [{ message_id: "msg-1", withdrawn_at: "2026-01-02T03:10:00.000Z" }]],
    ["already_delivered", "オーガナイザーへ渡った", [{ message_id: "msg-1", withdrawn_at: null }]],
    ["already_delivered", "読み直せず、どちらか分からない", null],
  ])("もう渡したと拒まれた取り下げは、読み直した行で分けて %s で知らせる（%s）", async (reason, _label, rows) => {
    const t = await setup();
    t.round.revert = async () => rows;
    await t.enqueue("organizer_messages.withdraw", "msg-1");
    t.replies.push(() => denied(409, "already_delivered"));
    await t.run();
    expect(t.events).toMatchObject([{ kind: "rejected", operation: "organizer_messages.withdraw", reason }]);
    t.db.close();
  });

  it("未送信の件は消え、送り始めた件は保留になる", async () => {
    const t = await setup();
    const unsent = await t.enqueue("organizer_messages.create", "a");
    expect(await t.sender.withdraw(t.owner, unsent.answerTag)).toBe("removed");
    const started = await t.enqueue("project_transfers.create", "b");
    await t.outbox.markSendStarted(started, NOW);
    expect(await t.sender.withdraw(t.owner, started.answerTag)).toBe("held");
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(await t.sender.withdraw(t.owner, started.answerTag)).toBe("held");
    expect(t.writes()).toEqual([]);
    t.db.close();
  });

  it("送っている間に取り下げた会話の送信が成功すれば、返った項目の取り下げを足す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello");
    t.replies.push(async () => {
      expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
      return ok("msg-1");
    });
    await t.run();
    expect(await t.db.count("held")).toBe(0);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  it("成功を反映する直前に取り下げが保留へ移しても、同じ処理で返った項目の取り下げを足す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello");
    t.replies.push(() => {
      // 成功の反映が送る列を読んだ直後に、取り下げが件を保留へ移す
      t.hooks.afterFind = async () => void (await t.sender.withdraw(t.owner, item.answerTag));
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.db.count("held")).toBe(0);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  it("取り下げた会話の成功を反映する直前にセッションが替われば、保存の失敗にせず、取り下げを足さずに止める", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello");
    t.replies.push(async () => {
      expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
      // 成功の反映が件を読んだ直後に、別のタブでサインアウトが始まる
      t.hooks.afterFind = async () => void (t.state.flagged = true);
      return ok("msg-1");
    });
    expect(await t.run()).toBe("stopped");
    t.state.flagged = false;
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("送り始めの印の後、送る前に取り下げた件は、送らなかった件として保留から消す", async () => {
    const t = await setup();
    const item = await t.enqueue("users.update", "first");
    t.hooks.afterMark = async () => {
      expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
    };
    expect(await t.run()).toBe("done");
    expect(t.writes()).toEqual([]);
    expect(await t.db.count("held")).toBe(0);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("前の回で送った件が取り下げで保留へ移っていれば、送らずに結果未確認のまま残す", async () => {
    const t = await setup();
    const item = await t.enqueue("users.update", "first");
    const marked = (await t.outbox.markSendStarted(item, NOW))!;
    expect(await t.outbox.dropWithdrawnUnsent(marked)).toBe(false);
    expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
    expect(await t.outbox.dropWithdrawnUnsent({ ...marked, iv: new Uint8Array(12) })).toBe(false);
    expect(await t.held()).toEqual(["unknown-result"]);
    t.db.close();
  });

  // 写しの行を 1 つ置き換えて書き込む
  async function writeSnapshot(t: Awaited<ReturnType<typeof setup>>, kind: SnapshotKind, targetId: string, value: unknown) {
    const guard = (await prepareGuard(t.db, t.owner))!;
    const write = (await t.cache.prepareReplace(guard, kind, targetId, value, await nextSeq(t.db)))!;
    const tx = t.db.transaction(["keys", "login", "snapshots", "outbox", "held", "authz"], "readwrite");
    await write(tx);
    await tx.done;
  }

  // 会話の写しに、送る列の件を先映しした項目を置く
  async function project(t: Awaited<ReturnType<typeof setup>>, answerTag: string) {
    await writeSnapshot(t, "organizer-messages", "org-1", [{ answer_tag: answerTag }]);
  }

  it("成功の反映が先なら会話の写しの項目 ID で取り下げ、引けなければ確かめられないとする", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    await t.run();
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    expect(await t.sender.withdraw(t.owner, item.answerTag, conversation)).toBe("enqueued");
    expect((await t.outbox.readBatch()).items).toMatchObject([{ targetId: "id-example" }]);
    expect(await t.sender.withdraw(t.owner, "unknown-tag", conversation)).toBe("unconfirmed");
    t.db.close();
  });

  it("会話の写しの照合が続けて外れても、最後の回で返った項目の ID を写しに書いて件を消し、直後の取り下げをその ID で足す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 2;
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    expect(t.hooks.conversationConflicts).toBe(0);
    expect(await t.db.count("outbox")).toBe(0);
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    expect(await t.sender.withdraw(t.owner, item.answerTag, conversation)).toBe("enqueued");
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  it("会話の写しの照合が最後の回まで外れたら、返った ID を件に書いて後続の件を送り、次の回は送り直さずに写しに書く", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await t.enqueue("users.update", "after");
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["hello", "after"]);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ answerTag: item.answerTag, sentItemId: "msg-1" }]);
    const before = t.requests.length;
    expect(await t.run()).toBe("done");
    // 送り直しも時刻の読み直しもしない
    expect(t.requests.length).toBe(before);
    expect(await t.db.count("outbox")).toBe(0);
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    expect(await t.sender.withdraw(t.owner, item.answerTag, conversation)).toBe("enqueued");
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  it("返った ID を件に書いて残した後に取り下げると、保留へ移さずその ID で取り下げを足す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("enqueued");
    expect(await t.db.count("held")).toBe(0);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  // 送る列の件を、同じ中身のまま暗号化し直す（別のタブのそろえ方が送り始めた印を書き直したとき）
  async function rewriteQueued(t: Awaited<ReturnType<typeof setup>>, answerTag: string) {
    const found = await t.outbox.find(answerTag);
    expect(found?.held).toBe(false);
    expect(await t.outbox.markSendStarted(found!.item, NOW)).not.toBeNull();
  }

  // 保留の件を、同じ中身のまま暗号化し直す（送ったときに読んだ件とは iv が違う件になる）
  async function resealHeld(t: Awaited<ReturnType<typeof setup>>, answerTag: string) {
    const row = (await t.db.get("held", answerTag))!;
    await t.db.put("held", { ...row, ...(await seal(t.keys.key, await unseal(t.keys.key, row))) });
  }

  it("返った ID を件に書く途中で送る列の件が書き換わったら、読み直した件に ID を書いて後続の件を送る", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await t.enqueue("users.update", "after");
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => {
      t.hooks.afterNoteRead = () => rewriteQueued(t, item.answerTag);
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["hello", "after"]);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ answerTag: item.answerTag, sentItemId: "msg-1" }]);
    t.db.close();
  });

  it("返った ID を件に書くやり直しでも送る列の件が書き換わったら、件に ID を書かずに止め、後続の件を送らない", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await t.enqueue("users.update", "after");
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => {
      t.hooks.afterNoteRead = async () => {
        await rewriteQueued(t, item.answerTag);
        t.hooks.afterNoteRead = () => rewriteQueued(t, item.answerTag);
      };
      return ok("msg-1");
    });
    expect(await t.run()).toBe("stopped");
    expect(t.sent()).toEqual(["hello"]);
    const [left, after] = (await t.outbox.readBatch()).items;
    expect(left).toMatchObject({ answerTag: item.answerTag, sendStarted: true });
    expect(left!.sentItemId).toBeUndefined();
    expect(after).toMatchObject({ operation: "users.update", sendStarted: false });
    t.db.close();
  });

  it("返った ID を件に書く途中で取り下げが件を保留へ移したら、保留の件を消して返った項目の取り下げを足す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => {
      t.hooks.afterNoteRead = async () => {
        expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
      };
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.db.count("held")).toBe(0);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  it("返った ID を件に書く途中で保留へ移った件の iv が送ったときと違えば、保留の件を残し、取り下げを足さない", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    t.hooks.conversationConflicts = 3;
    t.replies.push(() => {
      t.hooks.afterNoteRead = async () => {
        expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
        await resealHeld(t, item.answerTag);
      };
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("成功を反映する前に保留へ移った件の iv が送ったときと違えば、保留の件を残し、取り下げを足さない", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello");
    t.replies.push(async () => {
      expect(await t.sender.withdraw(t.owner, item.answerTag)).toBe("held");
      await resealHeld(t, item.answerTag);
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("先映しが無いと読んだ後に別のタブの読み直しが先映しを書いたら、読み直して返った ID を写しに書く", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    t.replies.push(() => {
      t.hooks.afterConversationRead = () => project(t, item.answerTag);
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.db.count("outbox")).toBe(0);
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    expect(await t.sender.withdraw(t.owner, item.answerTag, conversation)).toBe("enqueued");
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  // 会話の写しの行を、復号できない中身に書き換える
  async function corrupt(t: Awaited<ReturnType<typeof setup>>) {
    const row = (await t.db.getAll("snapshots")).find((r) => r.kind === "organizer-messages")!;
    await t.db.put("snapshots", { ...row, data: new ArrayBuffer(32) });
  }

  // 会話とは別の、復号できる写しを置く
  async function other(t: Awaited<ReturnType<typeof setup>>) {
    await writeSnapshot(t, "self", "me", {});
  }

  it("送信の成功の後に会話の写しを復号できなければ、写しをすべて消し、同じセッションで読み直してから件を消す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    await corrupt(t);
    await other(t);
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    // 復号できなかったときの読み出しと、消した後の読み直し
    expect(t.hooks.conversationReads).toBe(2);
    expect(await t.db.count("snapshots")).toBe(0);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("写しを消す前に同じセッションで見られる対象の記録が替われば、写しに触れずに読み直し、新しい記録で消してから件を消す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    await corrupt(t);
    t.hooks.authzChanges = 1;
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    expect(t.hooks.authzChanges).toBe(0);
    expect(await t.db.count("snapshots")).toBe(0);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("写しを確かめられないまま最後の回を終えたら、返った ID を件に書いて残し、次の回で写しを消してから件を消す", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await t.enqueue("users.update", "after");
    await project(t, item.answerTag);
    await corrupt(t);
    t.hooks.authzChanges = 3;
    t.replies.push(() => ok("msg-1"));
    expect(await t.run()).toBe("done");
    expect(t.sent()).toEqual(["hello", "after"]);
    // 写しには触れていない
    expect(await t.db.count("snapshots")).toBe(1);
    expect((await t.outbox.readBatch()).items).toMatchObject([{ answerTag: item.answerTag, sentItemId: "msg-1" }]);
    const before = t.requests.length;
    expect(await t.run()).toBe("done");
    expect(t.requests.length).toBe(before);
    expect(await t.db.count("snapshots")).toBe(0);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("復号できない行を別のタブが消す前に置き換えていれば、写しを消さずに読み直し、返った ID を写しに書く", async () => {
    const t = await setup();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    await project(t, item.answerTag);
    await corrupt(t);
    await other(t);
    t.replies.push(() => {
      // 復号に失敗した直後に、別のタブの読み直しが会話の写しを書き直す
      t.hooks.afterConversationRead = async () => {
        const row = (await t.db.getAll("snapshots")).find((r) => r.kind === "organizer-messages")!;
        await t.db.delete("snapshots", row.id);
        await project(t, item.answerTag);
      };
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    // 会話とは別の写しは残る
    expect(await t.db.count("snapshots")).toBe(2);
    expect(await t.db.count("outbox")).toBe(0);
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    expect(await t.sender.withdraw(t.owner, item.answerTag, conversation)).toBe("enqueued");
    expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
    t.db.close();
  });

  // NOTE: 現状固定。投稿の成功の反映と取り下げの構造を変える前に、いまの出力で固定する（#2926）
  describe("途中でほかの処理が割り込んだときの扱い（現状固定）", () => {
    const conversation = { organizerId: "org-1", projectId: "p-example" };
    const waiting = { retryUntil: NOW - 1_000, backoffMs: 60_000 };

    async function posted() {
      const t = await setup();
      const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
      await project(t, item.answerTag);
      return { ...t, item };
    }

    // 成功が返した ID を件に書いて、送る列に残した状態
    async function noted() {
      const t = await posted();
      const also = async () => true;
      expect(await t.outbox.noteSentItem(t.owner, t.item.answerTag, t.item.iv, "msg-1", also)).toBe("noted");
      return t;
    }

    // 取り下げのアイテムを組めない操作の表で組んだ送る側
    const withoutWithdraw = (t: Omit<SendSetup, "sender">) => {
      const ops = OPS.map((o) => (o.name === "organizer_messages.withdraw" ? testWrite(o.name, { item: pendingShape("#1") }) : o));
      // 取り下げは API へ送らない
      const send = () => Promise.reject(new Error("取り下げが API へ送った"));
      return assembleSender({ ...t, sender: send }, { ops }).sender;
    };

    it("成功を反映する前に別のタブが件を消していれば、待機だけを解いて後続へ進む", async () => {
      const t = await posted();
      await t.enqueue("users.update", "after");
      await t.wait.write(t.owner, waiting);
      t.hooks.afterApiTime = () => t.db.delete("outbox", t.item.answerTag);
      expect(await t.run()).toBe("done");
      expect(t.sent()).toEqual(["hello", "after"]);
      expect(await t.wait.read()).toBeNull();
      expect(await t.db.count("outbox")).toBe(0);
      t.db.close();
    });

    it("保留へ移った投稿の成功は、写しの照合が外れたら読み直し、最後の回は写しを諦めて取り下げを足す", async () => {
      const t = await posted();
      t.hooks.conversationConflicts = 3;
      t.replies.push(async () => {
        expect(await t.sender.withdraw(t.owner, t.item.answerTag)).toBe("held");
        return ok("msg-1");
      });
      expect(await t.run()).toBe("done");
      expect(t.hooks.conversationConflicts).toBe(1);
      expect(await t.db.count("held")).toBe(0);
      expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
      expect((await t.cache.read("organizer-messages", "org-1"))?.value).toEqual([{ answer_tag: t.item.answerTag }]);
      t.db.close();
    });

    it("返った ID を件に書く途中でセッションが替われば、件に ID を書かずに止める", async () => {
      const t = await posted();
      t.hooks.conversationConflicts = 3;
      t.replies.push(() => {
        t.hooks.afterNoteRead = async () => void (t.state.flagged = true);
        return ok("msg-1");
      });
      expect(await t.run()).toBe("stopped");
      t.state.flagged = false;
      const [left] = (await t.outbox.readBatch()).items;
      expect(left).toMatchObject({ answerTag: t.item.answerTag });
      expect(left!.sentItemId).toBeUndefined();
      t.db.close();
    });

    it("返った ID を件に書く途中で別のタブが件を消したら、待機だけを解いて後続へ進む", async () => {
      const t = await posted();
      await t.wait.write(t.owner, waiting);
      t.hooks.conversationConflicts = 3;
      t.replies.push(() => {
        t.hooks.afterNoteRead = () => t.db.delete("outbox", t.item.answerTag);
        return ok("msg-1");
      });
      expect(await t.run()).toBe("done");
      expect(await t.wait.read()).toBeNull();
      expect(await t.db.count("outbox")).toBe(0);
      t.db.close();
    });

    it.each([
      [401, 1, false],
      [429, 0, true],
    ])("時刻の読み出しが %i なら、件を送らずに止める（認証の回復 %i 回・待機の期限 %s）", async (status, auth, waits) => {
      const t = await setup();
      await t.enqueue("project_transfers.create");
      t.setTime(() => json({}, { status }));
      expect(await t.run()).toBe("stopped");
      expect(t.writes()).toEqual([]);
      expect(t.counts.auth).toBe(auth);
      expect((await t.wait.read()) !== null).toBe(waits);
      expect((await t.outbox.readBatch()).items).toMatchObject([{ sendStarted: false }]);
      t.db.close();
    });

    it("返った ID を持つ件が取り下げの途中で書き換わったら、読み直してその ID の取り下げを足す", async () => {
      const t = await noted();
      t.hooks.afterFind = () => rewriteQueued(t, t.item.answerTag);
      expect(await t.sender.withdraw(t.owner, t.item.answerTag)).toBe("enqueued");
      expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
      t.db.close();
    });

    it("返った ID を持つ件の取り下げでセッションが替われば、件を変えずに失敗を投げる", async () => {
      const t = await noted();
      t.hooks.afterFind = async () => void (t.state.flagged = true);
      await expect(t.sender.withdraw(t.owner, t.item.answerTag)).rejects.toThrow();
      t.state.flagged = false;
      expect((await t.outbox.readBatch()).items).toMatchObject([{ answerTag: t.item.answerTag, sentItemId: "msg-1" }]);
      t.db.close();
    });

    it("返った ID を持つ件の取り下げのアイテムを組めなければ、元の件を保留の件にする", async () => {
      const t = await noted();
      const sender = withoutWithdraw(t);
      expect(await sender.withdraw(t.owner, t.item.answerTag)).toBe("held");
      expect(await t.held()).toEqual(["unknown-result"]);
      expect(await t.db.count("outbox")).toBe(0);
      // 保留の件になった後も、同じ答えを返して何も変えない
      expect(await sender.withdraw(t.owner, t.item.answerTag)).toBe("held");
      expect(await t.held()).toEqual(["unknown-result"]);
      t.db.close();
    });

    it("返った ID を持つ保留の件は、その ID の取り下げを足して保留から消す", async () => {
      const t = await noted();
      await withoutWithdraw(t).withdraw(t.owner, t.item.answerTag);
      expect(await t.sender.withdraw(t.owner, t.item.answerTag)).toBe("enqueued");
      expect(await t.held()).toEqual([]);
      expect((await t.outbox.readBatch()).items).toMatchObject([{ operation: "organizer_messages.withdraw", targetId: "msg-1" }]);
      t.db.close();
    });

    it("写しの項目 ID で取り下げるアイテムを組めなければ、確かめられないとし、会話が無くても同じに返す", async () => {
      const t = await posted();
      await t.run();
      expect(await withoutWithdraw(t).withdraw(t.owner, t.item.answerTag, conversation)).toBe("unconfirmed");
      expect(await t.sender.withdraw(t.owner, t.item.answerTag)).toBe("unconfirmed");
      expect(await t.db.count("outbox")).toBe(0);
      t.db.close();
    });
  });
});

// 件のアイテム（#28 の設計書の決定 4 の「冪等キーの発行元」）。アイテムの形を厳しくした操作の表で送る
describe("件のアイテム", () => {
  const strictWrite = (name: string, idempotencyKey: boolean, item: z.ZodType, sameTarget: SameTarget = "item"): OperationDef =>
    testWrite(name, { idempotencyKey, item, sameTarget });
  const ANSWER = strictWrite(
    "project_transfers.create",
    true,
    z.strictObject({ project_id: z.string(), text: z.string(), version: z.number(), idempotency_key: z.string() }),
    ["project_id"],
  );
  const WITHDRAW = strictWrite(
    "organizer_messages.withdraw",
    false,
    z.strictObject({ message_id: z.string(), organizer_id: z.string(), reason: z.string().optional() }),
  );
  const PENDING_WITHDRAW = testWrite("organizer_messages.withdraw", { item: pendingShape("#1") });

  async function strict(replace: OperationDef[] = [ANSWER, WITHDRAW]) {
    const t = await sendSetup();
    const ops = [...OPS.filter((o) => !replace.some((r) => r.name === o.name)), ...replace];
    const logs: string[] = [];
    const { sender: queue, run, held } = assembleSender(t, {
      ops,
      log: { info: (message) => void logs.push(message), warn: (message) => void logs.push(message) },
    });
    // #28 より前に置いた、item と localId を持たない件
    const legacy = async (over: Partial<OutboxBody> = {}) => {
      const body: OutboxBody = {
        operation: "project_transfers.create",
        targetId: "q-1",
        projectId: "p-example",
        input: { text: "旧い件" },
        check: { version: 1 },
        idempotencyKey: "key-legacy",
        pressedAt: NOW,
        pressedFloor: NOW,
        seq: await nextSeq(t.db),
        sendStarted: false,
        sentAt: null,
        ...over,
      };
      await t.db.add("outbox", await outboxRowOf(t.keys, body, "confirm"));
    };
    return { ...t, ops, queue, run, held, legacy, logs };
  }

  it("確定待ちに置いた承認は、つながった後に確定のときに組んだアイテムとキーのまま送り、id などを足さない", async () => {
    const t = await strict();
    const draft = { operation: "project_transfers.create", targetId: "q-1", projectId: "p-example", input: { text: "はい" }, check: { version: 2 }, pressedFloor: NOW };
    // 確定のときに、ルートの ID・照合の値・入力欄の値から共通の組み立てで組んだアイテム
    const built = buildItem(
      { operation: "project_transfers.create", fields: { text: "はい" }, ids: { project_id: "q-1" }, check: { version: 2 } },
      { clock: createClock(), ops: t.ops },
    );
    if (!built.ok) throw new Error("組めない");
    await t.outbox.enqueue(t.owner, { ...draft, item: built.item, localId: built.localId, idempotencyKey: built.idempotencyKey });
    expect(await t.run()).toBe("done");
    expect(t.writes().map((r) => r.items[0])).toEqual([built.item]);
    expect(built.item["idempotency_key"]).toBe(built.idempotencyKey);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("キーを持たない操作の件にも localId があり、送るアイテムに idempotency_key が無い", async () => {
    const t = await strict();
    const item = await t.enqueue("users.update", "me");
    expect(item.localId).toEqual(expect.any(String));
    expect(item.idempotencyKey).toBeNull();
    expect(await t.run()).toBe("done");
    expect(t.writes()[0]!.items[0]).not.toHaveProperty("idempotency_key");
    t.db.close();
  });

  it("旧形式のまだ送っていない件は、件のキーのまま新しい形式に組み直して送る", async () => {
    const t = await strict();
    await t.legacy();
    expect(await t.run()).toBe("done");
    expect(t.writes().map((r) => r.items[0])).toEqual([{ project_id: "q-1", text: "旧い件", version: 1, idempotency_key: "key-legacy" }]);
    expect(await t.db.count("outbox")).toBe(0);
    expect(t.logs).toContain("旧形式の送る列の件を扱った");
    t.db.close();
  });

  it("組み直せない旧形式の件は、入力を残した保留の件にして送らない", async () => {
    const t = await strict();
    await t.legacy({ input: { body: "形の合わない入力" } });
    expect(await t.run()).toBe("done");
    expect(t.writes()).toEqual([]);
    expect(await t.held()).toEqual(["unmigrated"]);
    t.db.close();
  });

  it("送った後の旧形式の件は組み直さず、結果の分からない保留の件にして送らない", async () => {
    const t = await strict();
    await t.legacy({ sendStarted: true, sentAt: NOW });
    expect(await t.run()).toBe("done");
    expect(t.writes()).toEqual([]);
    expect(await t.held()).toEqual(["unknown-result"]);
    t.db.close();
  });

  it("送信中に理由を添えて取り下げた会話の項目は、取り下げの件がその理由入りのアイテムを持ち、つながった後にそのまま送る", async () => {
    const t = await strict();
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    t.replies.push(async () => {
      expect(await t.queue.withdraw(t.owner, item.answerTag, undefined, "言い直す")).toBe("held");
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.db.count("held")).toBe(0);
    const [withdraw] = (await t.outbox.readBatch()).items;
    const expected = { message_id: "msg-1", organizer_id: "org-1", reason: "言い直す" };
    expect(withdraw).toMatchObject({ operation: "organizer_messages.withdraw", targetId: "msg-1", item: expected, idempotencyKey: null });
    expect(withdraw!.localId).toEqual(expect.any(String));
    expect(await t.run()).toBe("done");
    expect(t.writes().at(-1)!.items[0]).toEqual(expected);
    t.db.close();
  });

  it("取り下げのアイテムを組めなければ、取り下げの件を置かず、元の件を保留の件に残す", async () => {
    const t = await strict([ANSWER, PENDING_WITHDRAW]);
    const item = await t.enqueue("organizer_messages.create", "hello", { targetId: "org-1" });
    t.replies.push(async () => {
      expect(await t.queue.withdraw(t.owner, item.answerTag)).toBe("held");
      return ok("msg-1");
    });
    expect(await t.run()).toBe("done");
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(await t.db.count("outbox")).toBe(0);
    expect(t.logs).toContain("取り下げのアイテムを組めなかった");
    t.db.close();
  });
});

// NOTE: 現状固定。送信の照合で送らずに中止した応答（aborted）の扱いを、構造を変える前のいまの出力で固定する（#1132）
describe("送らずに中止した送信の扱い（現状固定）", () => {
  type Abort = "session" | "gone" | "stale-time" | "deadline";
  async function aborting(reason: Abort) {
    const t = await sendSetup();
    const events: SendEvent[] = [];
    let aborts = 0;
    const { run, held } = assembleSender(
      t,
      {
        send: async (call) => {
          if (call.name === "projects.list") return t.sender(call);
          aborts += 1;
          return { kind: "aborted", reason };
        },
      },
      { report: (event) => void events.push(event) },
    );
    return { ...t, run, held, events, aborts: () => aborts };
  }

  it("セッションが替わったら、送り始めの印を戻して件を残し、回を止める", async () => {
    const t = await aborting("session");
    await t.enqueue("users.update", "first");
    await t.enqueue("users.update", "second");
    expect(await t.run()).toBe("stopped");
    expect(t.aborts()).toBe(1);
    const items = (await t.outbox.readBatch()).items;
    expect(items.map((i) => i.sendStarted)).toEqual([false, false]);
    expect(t.events).toEqual([]);
    t.db.close();
  });

  it("回が終わっていたら、件を残したまま後続の件へ進む", async () => {
    const t = await aborting("gone");
    await t.enqueue("users.update", "first");
    await t.enqueue("users.update", "second");
    expect(await t.run()).toBe("done");
    expect(t.aborts()).toBe(2);
    const items = (await t.outbox.readBatch()).items;
    expect(items.map((i) => i.sendStarted)).toEqual([true, true]);
    expect(await t.held()).toEqual([]);
    t.db.close();
  });

  it("期限を過ぎたら、印を戻した件を期限切れの保留にして後続の件へ進む", async () => {
    const t = await aborting("deadline");
    await t.enqueue("users.update", "first");
    expect(await t.run()).toBe("done");
    expect(t.aborts()).toBe(1);
    expect(await t.held()).toEqual(["expired"]);
    expect(t.events.map((e) => e.kind)).toEqual(["expired"]);
    t.db.close();
  });

  it("時刻が古ければ 1 回だけ送り直し、それでも中止なら件を残して回を止める", async () => {
    const t = await aborting("stale-time");
    await t.enqueue("users.update", "first");
    expect(await t.run()).toBe("stopped");
    expect(t.aborts()).toBe(2);
    const items = (await t.outbox.readBatch()).items;
    expect(items.map((i) => i.sendStarted)).toEqual([false]);
    expect(await t.held()).toEqual([]);
    t.db.close();
  });
});
