// @vitest-environment node
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it } from "vitest";
import { AUTHZ_GENERATION_KEY, generationStoreOf } from "../../src/offline/authz-generation.ts";
import type { AuthzRecord } from "../../src/offline/authz.ts";
import { seal, unseal } from "../../src/offline/crypto.ts";
import { createSender } from "../../src/offline/send.ts";
import { createSync, type ListResult, type ReadTicket, type ScreenRead, type SyncDeps } from "../../src/offline/sync.ts";
import { denied, NOW, OPS, sendSetup } from "./send-support.ts";
import { freshIndexedDb } from "./support.ts";

beforeEach(freshIndexedDb);

const found = <T>(items: T[]): ListResult<T> => ({ kind: "ok", items });
const empty: ScreenRead = { kind: "ok", snapshots: [], missing: [] };

async function setup() {
  const t = await sendSetup();
  const order: string[] = [];
  const logs: unknown[] = [];
  // 認証の回復を頼んだ利用者と、通し終えた回の数
  const auths: string[] = [];
  const rounds = { count: 0 };
  let online = true;
  const listeners = new Set<() => void>();
  const timers: { fn: () => void; ms: number }[] = [];
  const visibility = new Set<() => void>();
  const readers: SyncDeps["readers"] = {
    projects: async () => (order.push("projects"), found([{ id: "p-example", teamId: "t-a" }])),
    teams: async () => (order.push("teams"), found([{ id: "t-a" }])),
    transfers: async () => (order.push("transfers"), found([{ id: "tr-1" }])),
    screen: async () => (order.push("screen"), empty),
    lists: async () => (order.push("lists"), empty),
    target: async () => "temporary",
  };
  // タブの間で共有する localStorage の代わり
  const storage = new Map<string, string>();
  const generation = generationStoreOf(() => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  }));
  const log = {
    info: (message: string, fields?: unknown) => void logs.push([message, fields]),
    warn: (message: string, fields?: unknown) => void logs.push([message, fields]),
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
    log,
    notify: () => {},
  });
  const sync = createSync({
    db: t.db,
    outbox: t.outbox,
    wait: t.wait,
    cache: t.cache,
    sender,
    readers,
    ops: OPS,
    owner: () => t.owner,
    connectivity: {
      online: () => online,
      subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    },
    document: {
      visibilityState: "visible",
      addEventListener: (_type: string, fn: () => void) => void visibility.add(fn),
      removeEventListener: (_type: string, fn: () => void) => void visibility.delete(fn),
    } as unknown as SyncDeps["document"],
    timers: {
      setInterval: (fn, ms) => timers.push({ fn, ms }),
      clearInterval: () => void (timers.length = 0),
    },
    wallNow: () => t.state.wall,
    log,
    notify: () => {},
    onAuth: (owner) => void auths.push(owner.userId),
    onEvent: () => {},
    onRound: () => void (rounds.count += 1),
    generation,
    holdInMemory: (projectId) => {
      order.push(`memory:${projectId}`);
      storage.set(AUTHZ_GENERATION_KEY, String((generation.read() ?? 0) + 1));
    },
  });
  const held = async () => (await t.db.getAll("held")).map((r) => r.holdReason);
  const record = async () => {
    const row = await t.db.get("authz", "authz");
    return row === undefined ? null : unseal<AuthzRecord>(t.keys.key, row);
  };
  // 同じセッションの token の取り直しと同じく、同じ指紋のままログインの行を暗号化し直す
  const reseal = async () => {
    const login = (await t.db.get("login", "login"))!;
    await t.db.put("login", { ...login, ...(await seal(t.keys.key, {})) });
  };
  // 失効の記録を書く排他ロックを先に取り、待っている書き手が来たらログインの行を書き換えて放す。times 回、競合させる
  const conflict = async (times: number) => {
    for (let i = 0; i < times; i++) {
      await navigator.locks.request("nd-authz", { mode: "exclusive" }, async () => {
        while (!((await navigator.locks.query()).pending ?? []).some((lock) => lock.name === "nd-authz")) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        await reseal();
      });
    }
  };
  return {
    ...t,
    sync,
    readers,
    order,
    logs,
    auths,
    rounds,
    timers,
    listeners,
    visibility,
    held,
    record,
    storage,
    reseal,
    conflict,
    setOnline: (v: boolean) => void (online = v),
  };
}

const approval = (targetId: string, value: Record<string, unknown> = {}): Extract<ScreenRead, { kind: "ok" }> => ({
  kind: "ok",
  snapshots: [{ kind: "approval", targetId, value: { project_id: "p-example", ...value } }],
  missing: [],
});
const gone = (targetId: string): Extract<ScreenRead, { kind: "ok" }> => ({
  kind: "ok",
  snapshots: [],
  missing: [{ kind: "approval", targetId, projectId: "p-example" }],
});
const onProject = [{ project: "p-example" }];

const accept = { transfer: { teamId: "t-new", transferId: "tr-1" }, projectId: "p-new" };

describe("そろえ方", () => {
  it("段 1、段 2、段 3、段 4 の順に打つ", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.replies.push(() => void t.order.push("send"));
    expect(await t.sync.runOnce()).toMatchObject({ kind: "done", sent: "done", reloadFailedAt: null });
    expect(t.order).toEqual(["projects", "teams", "send", "screen", "lists"]);
    t.db.close();
  });

  it("つながっていなければ確定待ちを送らず、つながった後に送る", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    t.setOnline(false);
    expect(await t.sync.runOnce()).toEqual({ kind: "offline" });
    expect(t.requests).toEqual([]);
    expect(await t.db.count("outbox")).toBe(1);
    t.setOnline(true);
    await t.sync.runOnce();
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("見られる対象の記録を復号できなければ、記録と写しを消し、送る列を残したまま読み直す", async () => {
    const t = await setup();
    t.readers.screen = async () => approval("apr-1");
    await t.sync.runOnce();
    expect(await t.db.count("snapshots")).toBeGreaterThan(0);
    await t.enqueue("project_transfers.create");
    const row = (await t.db.get("authz", "authz"))!;
    await t.db.put("authz", { ...row, data: new Uint8Array(32).buffer });
    t.setOnline(false);
    expect(await t.sync.runOnce()).toEqual({ kind: "offline" });
    expect([await t.db.count("authz"), await t.db.count("snapshots"), await t.db.count("outbox")]).toEqual([0, 0, 1]);
    t.setOnline(true);
    expect(await t.sync.runOnce()).toMatchObject({ kind: "done", sent: "done" });
    expect(await t.record()).not.toBeNull();
    t.db.close();
  });

  it("projects.list を読み切れなければ、何も消さず送らない", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "q", { projectId: "p-other" });
    t.readers.projects = async () => ({ kind: "temporary" });
    expect(await t.sync.runOnce()).toMatchObject({ kind: "failed", reloadFailedAt: NOW });
    expect(await t.db.count("outbox")).toBe(1);
    expect(t.writes()).toEqual([]);
    t.db.close();
  });

  it("projects.list を読み切れない回は、送り始めたまま結果の無い件も保留へ移さない", async () => {
    const t = await setup();
    const item = await t.enqueue("projects.archive", "c");
    await t.outbox.markSendStarted(item, NOW);
    t.readers.projects = async () => ({ kind: "temporary" });
    expect(await t.sync.runOnce()).toMatchObject({ kind: "failed" });
    expect(await t.db.count("outbox")).toBe(1);
    expect(await t.held()).toEqual([]);
    t.readers.projects = async () => found([{ id: "p-example", teamId: "t-a" }]);
    await t.sync.runOnce();
    expect(await t.held()).toEqual(["unknown-result"]);
    expect(t.writes()).toEqual([]);
    t.db.close();
  });

  it("初回の送信の sentAt には、段 1 の一覧の応答で受けた最後の Date を使う", async () => {
    const t = await setup();
    const date = "Wed, 25 Nov 2026 23:00:00 GMT";
    t.readers.teams = async () => ({ kind: "ok", items: [{ id: "t-a" }], date });
    await t.enqueue("organizer_messages.create", "hello");
    // 送信の応答を失う
    t.replies.push(() => new TypeError("network"));
    await t.sync.runOnce();
    expect((await t.outbox.readBatch()).items).toMatchObject([{ sendStarted: true, sentAt: Date.parse(date) }]);
    await expect(t.wait.readApiTime()).resolves.toBe(Date.parse(date));
    t.db.close();
  });

  // NOTE: 現状固定（#3061 のリファクタリングの前に、回が途中で止まるときの段と報告を固定する）。根拠は仕様でなく今の出力
  it.each([
    ["projects", 1, "skipped", []],
    ["teams", 1, "skipped", ["projects"]],
    ["screen", 3, "done", ["projects", "teams"]],
    ["lists", 4, "done", ["projects", "teams", "screen"]],
  ] as const)("%s の読み出しで認証が切れると、段 %i で回を止めて認証の回復を頼む", async (reader, stage, sent, before) => {
    const t = await setup();
    t.readers[reader] = async () => ({ kind: "auth" });
    expect(await t.sync.runOnce()).toEqual({ kind: "stopped", sent, reloadFailedAt: null });
    expect(t.auths).toEqual([t.owner.userId]);
    expect(t.order).toEqual(before);
    expect(t.logs).toContainEqual(["そろえ方の回を止めた", { stage, reason: "認証の回復を待つ" }]);
    expect(t.rounds.count).toBe(1);
    t.db.close();
  });

  it("写しの読み出しが一時の失敗なら、続きの段を打ち、読み直せなかった時刻を返す（現状固定）", async () => {
    const t = await setup();
    t.readers.screen = async () => ({ kind: "temporary" });
    expect(await t.sync.runOnce()).toEqual({ kind: "done", sent: "done", reloadFailedAt: NOW });
    expect(t.order).toEqual(["projects", "teams", "lists"]);
    expect(t.rounds.count).toBe(1);
    t.db.close();
  });

  it("前の回で受けた Date は、次の回の初回の送信に持ち越さない（現状固定）", async () => {
    const t = await setup();
    t.readers.teams = async () => ({ kind: "ok", items: [{ id: "t-a" }], date: "Wed, 25 Nov 2026 23:00:00 GMT" });
    await t.sync.runOnce();
    t.readers.teams = async () => found([{ id: "t-a" }]);
    await t.enqueue("organizer_messages.create", "hello");
    t.replies.push(() => new TypeError("network"));
    await t.sync.runOnce();
    const [item] = (await t.outbox.readBatch()).items;
    expect(item).toMatchObject({ sendStarted: true });
    expect(item!.sentAt).not.toBe(Date.parse("Wed, 25 Nov 2026 23:00:00 GMT"));
    t.db.close();
  });

  it("見られなくなったプロジェクトの件は送らず保留に移し、場所の一覧を置き換える", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "q", { projectId: "p-lost" });
    await t.sync.runOnce();
    expect(t.writes()).toEqual([]);
    expect(await t.held()).toEqual(["revoked"]);
    expect((await t.cache.read("places", "places"))?.value).toEqual({
      teams: [{ id: "t-a" }],
      projects: [{ project_id: "p-example", team_id: "t-a" }],
    });
    t.db.close();
  });

  it("場所の一覧の写しは、プロジェクトの名前を持つ", async () => {
    const t = await setup();
    t.readers.projects = async () => found([{ id: "p-example", teamId: "t-a", name: "acme-web" }]);
    await t.sync.runOnce();
    expect((await t.cache.read("places", "places"))?.value).toEqual({
      teams: [{ id: "t-a" }],
      projects: [{ project_id: "p-example", team_id: "t-a", name: "acme-web" }],
    });
    t.db.close();
  });

  it("前の回の場所の一覧にあったプロジェクトを失うと、場所の一覧を置き換えて失効を反映する", async () => {
    const t = await setup();
    t.readers.projects = async () => found([{ id: "p-example", teamId: "t-a" }, { id: "p-lost", teamId: "t-a" }]);
    await t.sync.runOnce();
    t.readers.projects = async () => found([{ id: "p-example", teamId: "t-a" }]);
    expect(await t.sync.runOnce()).toMatchObject({ kind: "done" });
    expect((await t.record())?.allowedProjectIds).toEqual(["p-example"]);
    expect((await t.cache.read("places", "places"))?.value).toEqual({
      teams: [{ id: "t-a" }],
      projects: [{ project_id: "p-example", team_id: "t-a" }],
    });
    t.db.close();
  });

  it("受け入れは、受け入れ待ちに移行があれば送り、無ければ保留にする", async () => {
    const t = await setup();
    await t.enqueue("projects.archive", "kept", accept);
    await t.enqueue("projects.archive", "gone", { ...accept, transfer: { teamId: "t-new", transferId: "tr-gone" } });
    await t.sync.runOnce();
    expect(t.writes().map((r) => (r.items[0] as { text: string }).text)).toEqual(["kept"]);
    expect(await t.held()).toEqual(["transfer-unavailable"]);
    t.db.close();
  });

  it("受け入れ待ちの一覧が一時の失敗なら件を残して送らず、403 ならチームの表示を保留する", async () => {
    const t = await setup();
    await t.enqueue("projects.archive", "a", accept);
    t.readers.transfers = async () => ({ kind: "temporary" });
    expect(await t.sync.runOnce()).toMatchObject({ sent: "skipped" });
    expect(await t.db.count("outbox")).toBe(1);

    t.readers.transfers = async () => ({ kind: "denied" });
    await t.sync.runOnce();
    expect(await t.held()).toEqual(["transfer-unavailable"]);
    const { unseal } = await import("../../src/offline/crypto.ts");
    const record = await unseal<{ denied: { id: string }[] }>(t.keys.key, (await t.db.get("authz", "authz"))!);
    expect(record.denied.map((d) => d.id)).toContain("t-new");
    t.db.close();
  });

  it("待機の期限までは段 2 だけを打たない", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create");
    await t.wait.write(t.owner, { retryUntil: NOW + 1, backoffMs: 0 });
    expect(await t.sync.runOnce()).toMatchObject({ sent: "skipped" });
    expect(t.order).toEqual(["projects", "teams", "screen", "lists"]);
    t.state.wall = NOW + 1;
    expect(await t.sync.runOnce()).toMatchObject({ sent: "done" });
    t.db.close();
  });

  it("錠を取れない回は何もせず、フラグがあれば読まない", async () => {
    const t = await setup();
    await navigator.locks.request("nd-sync", async () => {
      expect(await t.sync.runOnce()).toEqual({ kind: "busy" });
    });
    t.state.flagged = true;
    expect(await t.sync.runOnce()).toEqual({ kind: "flagged" });
    expect(t.order).toEqual([]);
    t.db.close();
  });

  it("読めた写しに、送る列に残るキャッシュして送るの件を重ねて書き、返らない行を消す", async () => {
    const t = await setup();
    await t.enqueue("users.update", "me", { projectId: null, input: { name: "new" } });
    t.replies.push(() => new TypeError("offline"));
    t.readers.screen = async () => ({
      ...empty,
      kind: "ok",
      snapshots: [{ kind: "self", targetId: "me", value: { name: "old" } }],
    });
    await t.sync.runOnce();
    expect((await t.cache.read("self", "me"))?.value).toEqual({ name: "new" });
    t.db.close();
  });

  it("アイテムの 404 は 1 件の写しを消して表示を保留し、一覧を読み直して確かめる", async () => {
    const t = await setup();
    t.readers.screen = async () => ({
      kind: "ok",
      snapshots: [{ kind: "approval", targetId: "s1", value: { project_id: "p-example" } }],
      missing: [],
    });
    await t.sync.runOnce();
    t.order.length = 0;
    t.readers.screen = async () => ({
      kind: "ok",
      snapshots: [],
      missing: [{ kind: "approval", targetId: "s1", projectId: "p-example" }],
    });
    await t.sync.runOnce();
    expect(await t.cache.read("approval", "s1")).toBeNull();
    expect(t.order.filter((name) => name === "projects")).toHaveLength(2);
    t.db.close();
  });

  it("拒まれたキャッシュして送るの対象を読み直せなければ、写しを消す", async () => {
    const t = await setup();
    t.readers.screen = async () => ({ ...empty, kind: "ok", snapshots: [{ kind: "self", targetId: "me", value: { name: "x" } }] });
    await t.sync.runOnce();
    t.readers.screen = async () => ({ kind: "temporary" });
    t.readers.target = async () => ({ kind: "self", targetId: "me", value: null });
    await t.enqueue("users.update", "me", { projectId: null });
    t.replies.push(() => denied(409, "state_mismatch"));
    await t.sync.runOnce();
    expect(await t.cache.read("self", "me")).toBeNull();
    t.db.close();
  });

  it("開いたとき・つながったとき・見えるようになったとき・30 秒ごとに起こし、止められる", async () => {
    const t = await setup();
    const stop = t.sync.start();
    expect(t.timers.map((timer) => timer.ms)).toEqual([30_000]);
    expect(t.listeners.size).toBe(1);
    expect(t.visibility.size).toBe(1);
    await t.sync.idle();
    t.order.length = 0;
    t.timers[0]!.fn();
    await t.sync.idle();
    expect(t.order[0]).toBe("projects");
    stop();
    expect([t.timers.length, t.listeners.size, t.visibility.size]).toEqual([0, 0, 0]);
    t.db.close();
  });

  it("ログに ID と入力を出さない", async () => {
    const t = await setup();
    await t.enqueue("project_transfers.create", "secret-input");
    t.replies.push(() => denied(409, "state_mismatch"));
    await t.sync.runOnce();
    const text = JSON.stringify(t.logs);
    expect(t.logs.length).toBeGreaterThan(0);
    for (const secret of ["secret-input", "p-example", "target-example", "token-a", "usr_example-a"]) {
      expect(text).not.toContain(secret);
    }
    t.db.close();
  });

  it("段 5 の 404 の保存が競合すると、削除の印から作り直して保存してから一覧を読み直す", async () => {
    const t = await setup();
    t.readers.screen = async () => approval("s1");
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    t.order.length = 0;
    const conflicted = t.conflict(1);
    expect(await t.sync.apply(ticket, gone("s1"), [], () => {})).toBe("shown");
    await conflicted;
    expect(await t.cache.read("approval", "s1")).toBeNull();
    // 読み直した projects.list が返したので、保留を解いた
    expect((await t.record())?.denied.map((d) => d.id)).toEqual([]);
    expect(t.order).toEqual(["projects", "teams"]);
    t.db.close();
  });
});

describe("フロントの読み出しの入口", () => {
  it("送る前に番号と今のセッションを取り、端末のデータの持ち主が無ければ null", async () => {
    const t = await setup();
    t.storage.set(AUTHZ_GENERATION_KEY, "4");
    const ticket = (await t.sync.begin())!;
    expect(ticket).toMatchObject({ generation: 4, owner: { userId: t.owner.userId, fingerprint: t.owner.fingerprint } });
    expect((await t.sync.begin())!.fetchSeq).toBeGreaterThan(ticket.fetchSeq);
    await t.db.delete("login", "login");
    expect(await t.sync.begin()).toBeNull();
    t.db.close();
  });

  it("判定を通ると写しを置き換え、共有ロックの内側で show を 1 回呼ぶ", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    const shown: string[] = [];
    const show = () => {
      shown.push("show");
      // show の間に失効を書きにくる排他ロックは、show が戻った後にしか取れない
      void navigator.locks.request("nd-authz", { mode: "exclusive" }, async () => void shown.push("exclusive"));
    };
    expect(await t.sync.apply(ticket, approval("s1"), onProject, show)).toBe("shown");
    await navigator.locks.request("nd-authz", { mode: "exclusive" }, async () => {});
    expect(shown).toEqual(["show", "exclusive"]);
    expect((await t.cache.read("approval", "s1"))?.value).toEqual({ project_id: "p-example" });
    t.db.close();
  });

  it("送った後に失効が反映された読み出しは、写しにも表示にも出さない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    t.readers.projects = async () => found([]);
    await t.sync.runOnce();
    expect(t.storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    let shown = 0;
    expect(await t.sync.apply(ticket, approval("s1"), onProject, () => void shown++)).toBe("dropped");
    expect(shown).toBe(0);
    expect(await t.cache.read("approval", "s1")).toBeNull();
    t.db.close();
  });

  // #449。token の取り直しがログインの行を暗号化し直すと、写しの書き込みは別の書き込みと重なって確定できない。
  // 古い応答と同じに退けると、写しも表示も無いままフロントが読み込み中で残る
  it("写しの書き込みがログインの行の暗号化し直しと重なっても、書き直して写しを置き、表示する", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    const prepare = t.cache.prepareReplace.bind(t.cache);
    let resealed = 0;
    t.cache.prepareReplace = async (...args: Parameters<typeof prepare>) => {
      const write = await prepare(...args);
      if (resealed++ === 0) await t.reseal();
      return write;
    };
    let shown = 0;
    expect(await t.sync.apply(ticket, approval("s1", { name: "new" }), onProject, () => void shown++)).toBe("shown");
    expect(resealed).toBe(2);
    expect(shown).toBe(1);
    expect((await t.cache.read("approval", "s1"))?.value).toMatchObject({ name: "new" });
    t.db.close();
  });

  it("写しの書き込みが重なり続けたら、上限で退けて写しを置かない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    const prepare = t.cache.prepareReplace.bind(t.cache);
    t.cache.prepareReplace = async (...args: Parameters<typeof prepare>) => {
      const write = await prepare(...args);
      await t.reseal();
      return write;
    };
    expect(await t.sync.apply(ticket, approval("s1"), onProject, () => {})).toBe("dropped");
    expect(await t.cache.read("approval", "s1")).toBeNull();
    t.db.close();
  });

  it("後に送った読み出しが先に反映されていれば、古い応答で写しも表示も戻さない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const older = (await t.sync.begin())!;
    const newer = (await t.sync.begin())!;
    let shown = 0;
    expect(await t.sync.apply(newer, approval("s1", { name: "new" }), onProject, () => void shown++)).toBe("shown");
    expect(await t.sync.apply(older, approval("s1", { name: "old" }), onProject, () => void shown++)).toBe("dropped");
    expect(shown).toBe(1);
    expect((await t.cache.read("approval", "s1"))?.value).toMatchObject({ name: "new" });
    t.db.close();
  });

  it("より新しい削除の印がある対象の古い成功は出さず、古い 404 は何も書かない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const older = (await t.sync.begin())!;
    const newer = (await t.sync.begin())!;
    let shown = 0;
    await t.sync.apply(newer, approval("s1"), onProject, () => void shown++);
    // 古い 404 は保存済みの行より古いので捨て、一覧も読み直さない
    t.order.length = 0;
    const before = await t.record();
    expect(await t.sync.apply(older, gone("s1"), onProject, () => void shown++)).toBe("dropped");
    expect(shown).toBe(1);
    expect(t.order).toEqual([]);
    expect(await t.record()).toEqual(before);
    expect(await t.cache.read("approval", "s1")).not.toBeNull();

    // 新しい 404 の後に届いた古い成功は出さない
    const third = (await t.sync.begin())!;
    const fourth = (await t.sync.begin())!;
    t.readers.projects = async () => (t.order.push("projects"), { kind: "temporary" });
    expect(await t.sync.apply(fourth, gone("s1"), onProject, () => {})).toBe("held");
    expect(t.order).toEqual(["projects"]);
    shown = 0;
    expect(await t.sync.apply(third, approval("s1"), onProject, () => void shown++)).toBe("dropped");
    expect(shown).toBe(0);
    expect(await t.cache.read("approval", "s1")).toBeNull();
    t.db.close();
  });

  it("送ったセッションが今のセッションと違えば、何も書かずに session を返す", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    const other: ReadTicket = { ...ticket, owner: { ...ticket.owner, fingerprint: "fp-other" } };
    let shown = 0;
    expect(await t.sync.apply(other, approval("s1"), onProject, () => void shown++)).toBe("session");
    await t.db.delete("login", "login");
    expect(await t.sync.apply(ticket, approval("s1"), onProject, () => void shown++)).toBe("session");
    expect(shown).toBe(0);
    expect(await t.db.count("snapshots")).toBe(1);
    t.db.close();
  });

  it("記録に入っていない失効の世代が進んでいるか、世代を読めなければ held を返して出さない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    let shown = 0;
    // ほかのタブのメモリの保留が世代だけを進めた
    t.storage.set(AUTHZ_GENERATION_KEY, "3");
    expect(await t.sync.apply((await t.sync.begin())!, approval("s1"), onProject, () => void shown++)).toBe("held");
    t.storage.set(AUTHZ_GENERATION_KEY, "broken");
    expect(await t.sync.apply((await t.sync.begin())!, approval("s1"), onProject, () => void shown++)).toBe("held");
    expect(shown).toBe(0);
    // projects.list を読み直した記録は、読み始める前の世代までを反映する
    t.storage.set(AUTHZ_GENERATION_KEY, "3");
    await t.sync.runOnce();
    expect(await t.sync.apply((await t.sync.begin())!, approval("s1"), onProject, () => void shown++)).toBe("shown");
    expect(shown).toBe(1);
    t.db.close();
  });

  it("保留中のプロジェクトの読み出しは held を返して出さない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    t.readers.projects = async () => ({ kind: "temporary" });
    expect(await t.sync.deny((await t.sync.begin())!, "p-example")).toBe("held");
    let shown = 0;
    expect(await t.sync.apply((await t.sync.begin())!, { ...approval("s1"), snapshots: [] }, onProject, () => void shown++)).toBe(
      "held",
    );
    expect(shown).toBe(0);
    t.db.close();
  });
});

describe("直に送った書き込みの拒否", () => {
  it("保留の並びに足して世代を進め、保存の後に projects.list を全ページ読み、返らなければ写しを消す", async () => {
    const t = await setup();
    await t.sync.runOnce();
    await t.sync.apply((await t.sync.begin())!, approval("s1"), onProject, () => {});
    const ticket = (await t.sync.begin())!;
    t.order.length = 0;
    t.readers.projects = async () => (t.order.push("projects"), found([]));
    expect(await t.sync.deny(ticket, "p-example")).toBe("held");
    expect(t.order).toEqual(["projects", "teams"]);
    expect(await t.cache.read("approval", "s1")).toBeNull();
    expect(t.storage.get(AUTHZ_GENERATION_KEY)).toBe("2");
    expect((await t.record())?.generation).toBe(2);
    t.db.close();
  });

  it("projects.list を読み切れなければ保留を続ける", async () => {
    const t = await setup();
    await t.sync.runOnce();
    await t.sync.apply((await t.sync.begin())!, approval("s1"), onProject, () => {});
    t.readers.projects = async () => ({ kind: "temporary" });
    expect(await t.sync.deny((await t.sync.begin())!, "p-example")).toBe("held");
    expect((await t.record())?.denied.map((d) => d.id)).toEqual(["p-example"]);
    expect(await t.cache.read("approval", "s1")).not.toBeNull();
    t.db.close();
  });

  it("段 1 の書き込みと競合すると、同じセッションでやり直して保存してから読み直す", async () => {
    const t = await setup();
    await t.sync.runOnce();
    t.order.length = 0;
    t.readers.projects = async () => (t.order.push("projects"), { kind: "temporary" });
    const conflicted = t.conflict(2);
    expect(await t.sync.deny((await t.sync.begin())!, "p-example")).toBe("held");
    await conflicted;
    expect(t.order).toEqual(["projects"]);
    expect((await t.record())?.denied.map((d) => d.id)).toEqual(["p-example"]);
    t.db.close();
  });

  it("やり直しの上限まで競合すると、メモリの保留と合図に切り替えてから読み直す", async () => {
    const t = await setup();
    await t.sync.runOnce();
    t.order.length = 0;
    const conflicted = t.conflict(4);
    expect(await t.sync.deny((await t.sync.begin())!, "p-example")).toBe("memory");
    await conflicted;
    expect(t.order).toEqual(["memory:p-example", "projects", "teams"]);
    expect((await t.record())?.denied).toEqual([]);
    expect(t.storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    t.db.close();
  });

  it("セッションを切り替えた後は session を返し、保留も読み直しもしない", async () => {
    const t = await setup();
    await t.sync.runOnce();
    const ticket = (await t.sync.begin())!;
    t.order.length = 0;
    await t.db.delete("login", "login");
    expect(await t.sync.deny(ticket, "p-example")).toBe("session");
    const other: ReadTicket = { ...ticket, owner: { ...ticket.owner, userId: "usr_example-b" } };
    expect(await t.sync.deny(other, "p-example")).toBe("session");
    expect(t.order).toEqual([]);
    expect((await t.record())?.denied).toEqual([]);
    expect(t.storage.has(AUTHZ_GENERATION_KEY)).toBe(false);
    t.db.close();
  });
});
