// @vitest-environment node
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STATE_TARGET } from "../../src/app/device-copies.ts";
import { createDeviceView, type DeviceViewDeps } from "../../src/app/device-view.ts";
import { forgetRemovedStatuses, keepStatus, readKeptStatus } from "../../src/screens/status/status-copies.ts";
import { createSystemMessageHistory } from "../../src/ui/system-message-history.ts";
import { createSystemMessages } from "../../src/ui/system-messages.ts";
import { AUTHZ_GENERATION_KEY, generationStoreOf } from "../../src/offline/authz-generation.ts";
import { deleteDeviceData, settleForSignout } from "../../src/offline/erase.ts";
import { lockNameOf } from "../../src/offline/direct-records.ts";
import type { ListResult, ScreenRead } from "../../src/offline/sync.ts";
import { NOW, OPS, sendSetup } from "./send-support.ts";
import { freshIndexedDb, openDb } from "./support.ts";
import { drafted } from "./drafts.ts";

// フロントと端末のデータをつなぐ部品。押す・送る・確定と食い違い・取り下げ・保留の件数を、フロントが読む形で確かめる

beforeEach(freshIndexedDb);

const found = <T>(items: T[]): ListResult<T> => ({ kind: "ok", items });
const empty: ScreenRead = { kind: "ok", snapshots: [], missing: [] };

async function setup({ apiTime = NOW as number | null, onStale = () => {}, warn = (_msg: string, _fields?: Record<string, unknown>) => {} } = {}) {
  const t = await sendSetup();
  // 前に受けた API の Date。押したときの期限の下限になる
  if (apiTime !== null) await t.wait.writeApiTime(t.owner, apiTime);
  let online = true;
  const listeners = new Set<() => void>();
  const channel = new Set<() => void>();
  const posted: number[] = [];
  const storage = new Map<string, string>();
  // どれかのタブが持つ直の送信の記録のロックの名前
  const heldLocks = new Set<string>();
  const deps: DeviceViewDeps = {
    db: t.db,
    clock: { ...createClock(), epochMs: () => t.state.wall },
    perfNow: () => t.state.perf,
    owner: t.owner,
    send: t.sender,
    ops: OPS,
    readers: {
      projects: async () => found([{ id: "p-example", teamId: "t-a" }]),
      teams: async () => found([{ id: "t-a" }]),
      transfers: async () => found([]),
      screen: async () => empty,
      lists: async () => empty,
      target: async () => "temporary",
    },
    connectivity: {
      online: () => online,
      subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    },
    document: { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} },
    timers: { setInterval: () => 1, clearInterval: () => {} },
    channel: {
      post: () => void posted.push(1),
      subscribe: (fn) => (channel.add(fn), () => void channel.delete(fn)),
    },
    log: { info: () => {}, warn },
    onAuth: () => {},
    onStale,
    generation: generationStoreOf(() => ({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    })),
    locks: { query: async () => ({ held: [...heldLocks].map((name) => ({ name, mode: "exclusive" as const, clientId: "tab" })), pending: [] }) },
  };
  const view = createDeviceView(deps);
  const draft = (targetId: string, operation = "project_transfers.create") =>
    drafted({
      operation,
      targetId,
      projectId: "p-example",
      input: { text: targetId },
      check: { version: 3 },
    });
  const connect = async (value: boolean) => {
    online = value;
    for (const fn of listeners) fn();
    await view.idle();
  };
  return { ...t, view, deps, draft, connect, channel, storage, posted, heldLocks };
}

const approval: Extract<ScreenRead, { kind: "ok" }> = {
  kind: "ok",
  snapshots: [{ kind: "approval", targetId: "s1", value: { project_id: "p-example", name: "example" } }],
  missing: [],
};

describe("システムメッセージの履歴の置き場", () => {
  it("暗号化した写しに置いて読み直せ、サインアウトですべて消える", async () => {
    const t = await setup();
    const open = async () => {
      const history = createSystemMessageHistory({ epochMs: () => NOW });
      history.attach(t.view.screen);
      await history.idle();
      return history;
    };
    const history = await open();
    createSystemMessages(() => ({ getItem: () => null, setItem: () => {} }), history.record).sync(
      ["pc-1"],
      [{ scope: "pc-1", kind: "collector", mark: "docker", style: "action", title: "acme-pc", record: { lines: [{ key: "local.notices.dockerUnavailable" }], targets: [{ machine_id: "pc-1" }] } }],
    );
    await history.idle();
    expect((await open()).snapshot()).toEqual(history.snapshot());
    expect(history.snapshot()).toHaveLength(1);
    const [row] = await t.db.getAll("snapshots");
    expect(new TextDecoder().decode(row!.data)).not.toContain("dockerUnavailable");

    await settleForSignout(t.db, "signout-example");
    await expect(deleteDeviceData(t.db, "signout-example", { onBlocked: () => {} })).resolves.toBe("deleted");
    const next = await openDb();
    expect(await next.count("snapshots")).toBe(0);
    next.close();
  });
});

describe("「ステータス」パネルの最後の値の置き場", () => {
  const status = (cores: number): MachineStatus => ({ measured_at: "2026-01-02T00:00:00.000Z", next_after_seconds: 10, cpu: { used_percent: 1, cores }, memory: null, swap: null, storage: null, other_containers: null, sessions: null });

  it("所有PC ごとに最後の 1 件だけを暗号化して置き、サインアウトですべて消える", async () => {
    const t = await setup();
    const { screen } = t.view;
    expect(await readKeptStatus(screen, "pc-1")).toBeNull();
    await keepStatus(screen, "pc-1", status(1));
    await keepStatus(screen, "pc-1", status(2));
    await keepStatus(screen, "pc-2", status(3));
    expect(await Promise.all(["pc-1", "pc-2"].map((id) => readKeptStatus(screen, id)))).toEqual([status(2), status(3)]);
    const rows = await t.db.getAll("snapshots");
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(new TextDecoder().decode(row.data)).not.toContain("measured_at");

    await settleForSignout(t.db, "signout-example");
    await expect(deleteDeviceData(t.db, "signout-example", { onBlocked: () => {} })).resolves.toBe("deleted");
    const next = await openDb();
    expect(await next.count("snapshots")).toBe(0);
    next.close();
  });

  it("登録を解除した所有PC の値だけが消え、登録のある所有PC の値とほかの写しは残る", async () => {
    const t = await setup();
    const { screen } = t.view;
    await screen.remember("setup-done", { done: true });
    await keepStatus(screen, "pc-1", status(1));
    await keepStatus(screen, "pc-2", status(2));
    await forgetRemovedStatuses(screen, ["pc-2"]);
    expect(await Promise.all(["pc-1", "pc-2"].map((id) => readKeptStatus(screen, id)))).toEqual([null, status(2)]);
    expect(await screen.readSnapshot("setup-done", STATE_TARGET)).toMatchObject({ kind: "value" });
    expect(await t.db.count("snapshots")).toBe(2);
    t.db.close();
  });
});

describe("フロントと端末のデータ", () => {
  it("つながっていないときに押すと確定待ちになり、送らず、確定と出さない。期限は押してから 24 時間", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await t.view.idle();
    expect(t.writes()).toEqual([]);
    expect(t.view.snapshot().pending).toMatchObject([
      { targetId: "q-1", operation: "project_transfers.create", deadline: new Date(NOW + 24 * 3600_000).toISOString() },
    ]);
    expect(t.view.snapshot().results).toEqual([]);
    stop();
    t.db.close();
  });

  it("つながった後に読んだときの version を付けて送り、確定と出して確定待ちから消す", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await t.connect(true);
    expect(t.writes()).toMatchObject([{ name: "project_transfers.create", items: [{ id: "q-1", version: 3 }] }]);
    expect(t.view.snapshot().pending).toEqual([]);
    expect(t.view.snapshot().results).toMatchObject([{ kind: "confirmed", targetId: "q-1" }]);
    stop();
    t.db.close();
  });

  it("状態が変わっていれば食い違いを出し、保留の件数に入れる", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    t.replies.push(() => new Response(JSON.stringify([{ ok: false, status: 409, reason: "state_mismatch" }])));
    await t.connect(true);
    expect(t.view.snapshot().results).toMatchObject([{ kind: "rejected", targetId: "q-1", reason: "state_mismatch" }]);
    expect(t.view.snapshot().held).toBe(1);
    expect((await t.view.heldStore.list())[0]?.body?.input).toEqual({ text: "q-1" });
    expect(await t.view.readHeld()).toMatchObject([{ content: { input: { text: "q-1" } } }]);
    // フロントは拒否の理由を 1 度だけ受け取り、知らせはそこで外れる
    expect(t.view.screen.takeRejection("q-2")).toBeNull();
    expect(t.view.screen.takeRejection("q-1")).toBe("state_mismatch");
    expect(t.view.screen.takeRejection("q-1")).toBeNull();
    expect(t.view.snapshot().results).toEqual([]);
    stop();
    t.db.close();
  });

  it("キャッシュして送るは、つながった後に押した順で送る", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    for (const id of ["n-1", "n-2", "n-3"]) await t.view.press(t.draft(id, "notices.mark_read"));
    expect(t.view.snapshot().queued).toBe(3);
    await t.connect(true);
    expect(t.writes().flatMap((r) => r.items.map((item) => item["id"]))).toEqual(["n-1", "n-2", "n-3"]);
    expect(t.view.snapshot().queued).toBe(0);
    stop();
    t.db.close();
  });

  it("つながっているときにまとめて押した件は、最後の件を置いてから 1 つの要求で送る（#3833）", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(true);
    await t.view.screen.press(t.draft("n-1", "notices.mark_read"), true);
    await t.view.idle();
    expect(t.writes()).toEqual([]);
    await t.view.screen.press(t.draft("n-2", "notices.mark_read"));
    await t.view.idle();
    expect(t.writes().map((r) => r.items.map((item) => item["id"]))).toEqual([["n-1", "n-2"]]);
    stop();
    t.db.close();
  });

  it("フロントの口の pending は、確定待ちの件の対象の ID だけを返す", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await t.view.press(t.draft("n-1", "notices.mark_read"));
    expect(await t.view.screen.pending()).toEqual(["q-1"]);
    stop();
    t.db.close();
  });

  it("フロントの口の pendingOf は、対象の確定待ちの件の答えの ID と期限を返し、watch は件が変わると呼ぶ", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    const watched = vi.fn();
    const unwatch = t.view.screen.watch(watched);
    await t.view.press(t.draft("q-1"));
    expect(watched).toHaveBeenCalled();
    const entry = t.view.snapshot().pending[0]!;
    expect(await t.view.screen.pendingOf("q-1")).toEqual({ answerTag: entry.answerTag, deadline: entry.deadline });
    expect(await t.view.screen.pendingOf("q-2")).toBeNull();
    unwatch();
    watched.mockClear();
    await t.view.withdraw(entry.answerTag);
    expect(watched).not.toHaveBeenCalled();
    expect(await t.view.screen.pendingOf("q-1")).toBeNull();
    stop();
    t.db.close();
  });

  it("まとめて押した件のまとまりは、端末のデータを開き直しても pendingOf が返す", async () => {
    const t = await setup();
    await t.connect(false);
    const together = { id: "press-1", targetIds: ["q-1", "q-2"] };
    await t.view.press({ ...t.draft("q-1"), together });
    t.db.close();
    const db = await openDb();
    expect(await createDeviceView({ ...t.deps, db }).screen.pendingOf("q-1")).toMatchObject({ together });
    db.close();
  });

  it("つながっているときに押すと、30 秒を待たずに送る", async () => {
    const t = await setup();
    await t.view.press(t.draft("q-1"));
    await t.view.idle();
    expect(t.writes()).toHaveLength(1);
    t.db.close();
  });

  it("そろえ方の回の途中に押した件も、その回が終わったら 30 秒を待たずに送る", async () => {
    const t = await setup();
    let reached = () => {};
    const reading = new Promise<void>((resolve) => (reached = resolve));
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    // 送る件を決めた後の、ページの読み直しの所で回を止める
    vi.spyOn(t.deps.readers, "screen").mockImplementationOnce(async () => {
      reached();
      await released;
      return { kind: "ok", snapshots: [], missing: [] };
    });
    const stop = t.view.start();
    await reading;
    await t.view.press(t.draft("n-1", "notices.mark_read"));
    await t.view.press(t.draft("n-2", "notices.mark_read"));
    expect(t.writes()).toHaveLength(0);
    release();
    await t.view.idle();
    expect(t.writes().flatMap((r) => r.items.map((item) => item["id"]))).toEqual(["n-1", "n-2"]);
    expect(await t.db.count("outbox")).toBe(0);
    stop();
    t.db.close();
  });

  it("API の Date を一度も受けていない端末で押した確定待ちは、送らずに期限切れの保留にする", async () => {
    const t = await setup({ apiTime: null });
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await t.connect(true);
    expect(t.writes()).toEqual([]);
    expect(t.view.snapshot().results).toMatchObject([{ kind: "expired", targetId: "q-1" }]);
    expect(t.view.snapshot().held).toBe(1);
    stop();
    t.db.close();
  });

  it("取り下げた確定待ちは送らない", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await t.view.withdraw(t.view.snapshot().pending[0]!.answerTag);
    expect(t.view.snapshot().pending).toEqual([]);
    await t.connect(true);
    expect(t.writes()).toEqual([]);
    stop();
    t.db.close();
  });

  it("照合の値がそろわない確定待ちは保存せず、対象の読み直しを求める", async () => {
    const t = await setup();
    const { check: _check, ...bare } = t.draft("q-1");
    await t.view.press(bare);
    expect(t.view.snapshot().results).toMatchObject([{ kind: "check-missing", targetId: "q-1" }]);
    expect(t.view.snapshot().pending).toEqual([]);
    expect(t.writes()).toEqual([]);
    t.db.close();
  });

  it("保存できなければ保存の失敗を出し、先に進まない", async () => {
    const t = await setup();
    await t.view.press(t.draft("x", "teams.create"));
    expect(t.view.snapshot().results).toMatchObject([{ kind: "save-failed", targetId: "x" }]);
    expect(t.writes()).toEqual([]);
    t.db.close();
  });

  it("ほかのタブの知らせで読み直し、購読者へ知らせる", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(false);
    await t.view.idle();
    const heard = vi.fn();
    t.view.subscribe(heard);
    // ほかのタブが足した件
    await t.outbox.enqueue(t.owner, t.draft("q-other"));
    for (const fn of t.channel) fn();
    await vi.waitFor(() => expect(t.view.snapshot().pending).toHaveLength(1));
    expect(heard).toHaveBeenCalled();
    stop();
    expect(t.channel.size).toBe(0);
    t.db.close();
  });

  it("別のタブでログインが替わった後の読み直しは、送る列を読まずに件と件数を消し、起動の照合へ戻す", async () => {
    const onStale = vi.fn();
    const t = await setup({ onStale });
    const stop = t.view.start();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    expect(t.view.snapshot().pending).toHaveLength(1);
    // 別のタブが別のセッションでログインの行を書き直した
    const login = (await t.db.get("login", "login"))!;
    await t.db.put("login", { ...login, fingerprintTag: "other-session" });
    // 読めない行があっても、照合が外れたタブは保留へ移さない
    const row = (await t.db.getAll("outbox"))[0]!;
    await t.db.put("outbox", { ...row, data: new ArrayBuffer(32) });
    for (const fn of t.channel) fn();
    await t.view.idle();
    expect(t.view.snapshot()).toMatchObject({ pending: [], queued: 0, held: 0, quarantined: null });
    expect(onStale).toHaveBeenCalled();
    await expect(t.db.count("held")).resolves.toBe(0);
    await expect(t.view.readHeld()).resolves.toBe("stale");
    stop();
    t.db.close();
  });
});

describe("フロントの読み書きの入口", () => {
  it("番号を取って読み出しを写しに置き、判定を通った写しを世代と一緒に返す", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    expect(await screen.readSnapshot("approval", "s1")).toEqual({ kind: "none" });
    const ticket = (await screen.begin())!;
    let shown = 0;
    expect(await screen.apply(ticket, approval, [{ project: "p-example" }], () => void shown++)).toBe("shown");
    expect(shown).toBe(1);
    expect(await screen.readSnapshot("approval", "s1")).toMatchObject({
      kind: "value",
      value: { name: "example" },
      receivedAt: NOW,
      generation: 0,
    });
    t.db.close();
  });

  it("保留中のプロジェクトの写しと、記録に入っていない失効の世代があるときの写しは held にする", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    await screen.apply((await screen.begin())!, approval, [{ project: "p-example" }], () => {});
    t.storage.set(AUTHZ_GENERATION_KEY, "7");
    expect(await screen.readSnapshot("approval", "s1")).toEqual({ kind: "held" });
    t.storage.set(AUTHZ_GENERATION_KEY, "0");
    t.deps.readers.projects = async () => ({ kind: "temporary" });
    expect(await screen.deny((await screen.begin())!, "p-example")).toBe("held");
    expect(await screen.readSnapshot("approval", "s1")).toEqual({ kind: "held" });
    t.db.close();
  });

  it("別のタブでログインが替わっていれば、写しを返さずに session にする", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    await screen.apply((await screen.begin())!, approval, [{ project: "p-example" }], () => {});
    const login = (await t.db.get("login", "login"))!;
    await t.db.put("login", { ...login, fingerprintTag: "other-session" });
    expect(await screen.readSnapshot("approval", "s1")).toEqual({ kind: "session" });
    expect(await screen.begin()).toBeNull();
    t.db.close();
  });

  it("フロントの入口の records は、直の送信の記録を保留の件として置き、件数・一覧・ほかのタブへの知らせに出す", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(true);
    const records = t.view.screen.records;
    const write = {
      id: "local-1",
      operation: "projects.create",
      userId: t.owner.userId,
      target: JSON.stringify([["project_id", "p-example"]]),
      projectId: "p-example",
      input: { issues: [1] },
      sentAt: null,
    };
    const posted = t.posted.length;
    await expect(records.claim(write, false)).resolves.toEqual({ kind: "created" });
    await t.view.idle();
    expect(t.posted.length).toBeGreaterThan(posted);
    expect(t.view.snapshot().held).toBe(1);
    await expect(t.view.readHeld()).resolves.toMatchObject([{ holdReason: "unknown-result", operation: "projects.create" }]);
    // 別のタブ（同じデータベースの別の口）からも同じ記録が返る
    await expect(records.claim({ ...write, id: "local-2" }, false)).resolves.toEqual({ kind: "existing", write });
    await records.remove(write);
    await t.view.idle();
    expect(t.view.snapshot().held).toBe(0);
    stop();
    t.db.close();
  });

  // 直に送る書き込みの送信中の記録（フロントの書き込みの部品が記録のロックを取ってから置く）
  const sendingWrite = (userId: string) => ({
    id: "local-1",
    operation: "teams.create",
    userId,
    target: JSON.stringify([]),
    projectId: null,
    input: { name: "carul" },
    sentAt: null,
    phase: "sending" as const,
  });

  it("ほかのタブが送っている最中の記録は、保留の件数にも一覧にも入れず、結果が分からないまま止めたら入れる", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(true);
    const write = sendingWrite(t.owner.userId);
    // 送っているタブが記録のロックを持つ
    t.heldLocks.add(await lockNameOf(write));
    await expect(t.view.screen.records.claim(write, false)).resolves.toEqual({ kind: "created" });
    await t.view.idle();
    expect(t.view.snapshot().held).toBe(0);
    await expect(t.view.readHeld()).resolves.toEqual([]);
    // 送り直しの上限か期限を過ぎ、結果が分からないまま止めた
    await t.view.screen.records.update({ ...write, phase: "stopped" });
    await t.view.idle();
    expect(t.view.snapshot().held).toBe(1);
    await expect(t.view.readHeld()).resolves.toMatchObject([{ holdReason: "unknown-result", operation: "teams.create" }]);
    stop();
    t.db.close();
  });

  it("送っている途中でページを閉じて残った記録は、開き直すと保留の件数と一覧に出る", async () => {
    const t = await setup();
    const stop = t.view.start();
    await t.connect(true);
    const write = sendingWrite(t.owner.userId);
    t.heldLocks.add(await lockNameOf(write));
    await t.view.screen.records.claim(write, false);
    await t.view.idle();
    expect(t.view.snapshot().held).toBe(0);
    stop();
    // ページを閉じるとロックが放される。記録は送信中のまま残る
    t.heldLocks.clear();
    const reopened = createDeviceView(t.deps);
    const stopAgain = reopened.start();
    await reopened.idle();
    expect(reopened.snapshot().held).toBe(1);
    await expect(reopened.readHeld()).resolves.toMatchObject([{ holdReason: "unknown-result", operation: "teams.create" }]);
    stopAgain();
    t.db.close();
  });

  it("フロントの入口の press は送る列へ置き、件の答えの ID を返す", async () => {
    const t = await setup();
    await t.connect(false);
    const tag = await t.view.screen.press(t.draft("q-1"));
    expect(t.view.snapshot().pending).toEqual([expect.objectContaining({ answerTag: tag })]);
    t.db.close();
  });

  // 会話の写し（organizer_messages.list の行の並び）を置く
  const conversation = (rows: unknown[]): Extract<ScreenRead, { kind: "ok" }> => ({
    kind: "ok",
    snapshots: [{ kind: "organizer-messages", targetId: "org-1", value: rows }],
      missing: [],
  });
  const posted = () =>
    drafted({ operation: "organizer_messages.create", targetId: "org-1", projectId: "p-example", input: { kind: "question", body: "作り物の質問" } });

  it("会話への投稿は、件を足すのと同じトランザクションで会話の写しの末尾に答えの ID つきの行を先映しする", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    const row = { message_id: "msg-1", project_id: "p-example", kind: "answer", body: "作り物の答え" };
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    await t.connect(false);
    const tag = (await screen.press(posted()))!;
    const found = await screen.readSnapshot("organizer-messages", "org-1");
    expect(found).toMatchObject({ kind: "value", value: [row, { answer_tag: tag, message_id: null, kind: "question", body: "作り物の質問" }] });
    // 読み直して写しを置き換えても、送る列にある間は重ねる
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject({ value: [row, { answer_tag: tag }] });
    // 送る前に取り下げると、送る列の件も先映しした行も消える
    expect(await screen.withdraw(tag, { organizerId: "org-1", projectId: "p-example" })).toBe("removed");
    expect(await t.db.count("outbox")).toBe(0);
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject({ value: [row] });
    t.db.close();
  });

  it("先映しした行を足す・外す書き込みは、写しの受け取った時刻を変えない（14 日の期限を延ばさない）", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    const row = { message_id: "msg-1", project_id: "p-example", kind: "answer", body: "作り物の答え" };
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    await t.connect(false);
    t.state.wall = NOW + 86_400_000;
    const tag = (await screen.press(posted()))!;
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject({ receivedAt: NOW });
    await screen.withdraw(tag, { organizerId: "org-1", projectId: "p-example" });
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject({ receivedAt: NOW, value: [row] });
    t.db.close();
  });

  it("最後に開いた会話をフロントの状態として端末のキャッシュに置き、読み出せる", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    await screen.apply((await screen.begin())!, conversation([]), [{ project: "p-example" }], () => {});
    await screen.remember("last-conversation", { organizer_id: "org-1", project_id: "p-example" });
    expect(await screen.readSnapshot("last-conversation", STATE_TARGET)).toMatchObject({
      kind: "value",
      value: { organizer_id: "org-1", project_id: "p-example" },
    });
    t.db.close();
  });

  it("空の会話へ投稿した写しはプロジェクトのタグを持ち、見る権限を失うと消える", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    await screen.apply((await screen.begin())!, conversation([]), [{ project: "p-example" }], () => {});
    await t.connect(false);
    await screen.press(posted());
    const stop = t.view.start();
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject({
      value: [{ project_id: "p-example", organizer_id: "org-1" }],
    });
    t.deps.readers.projects = async () => found([]);
    await t.connect(true);
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toEqual({ kind: "none" });
    stop();
    t.db.close();
  });

  it("取り下げは写しに先映しして読み直しでも重ね、送る列から無くなるまで送り終わりを知らせない", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    const row = { message_id: "msg-1", project_id: "p-example", kind: "instruction", body: "作り物の指示", withdrawn_at: null };
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    await t.connect(false);
    const draft = drafted({ operation: "organizer_messages.withdraw", targetId: "msg-1", projectId: "p-example", input: {} });
    await screen.press({ ...draft, item: { message_id: "msg-1", organizer_id: "org-1" } });
    const withdrawn = { value: [{ message_id: "msg-1", withdrawn_at: new Date(NOW).toISOString() }] };
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject(withdrawn);
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    expect(await screen.readSnapshot("organizer-messages", "org-1")).toMatchObject(withdrawn);
    let done = false;
    const sent = screen.sent("org-1").then(() => void (done = true));
    const stop = t.view.start();
    await t.view.refresh();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    await t.connect(true);
    await sent;
    expect(await t.db.count("outbox")).toBe(0);
    stop();
    t.db.close();
  });

  it("送り終えた後の投稿をつながっているときに取り下げると、30 秒を待たずに送る", async () => {
    const t = await setup();
    await t.connect(true);
    const { screen } = t.view;
    const row = { message_id: "msg-1", answer_tag: "tag-sent", project_id: "p-example", kind: "instruction", body: "作り物の指示", withdrawn_at: null };
    await screen.apply((await screen.begin())!, conversation([row]), [{ project: "p-example" }], () => {});
    await expect(screen.withdraw("tag-sent", { organizerId: "org-1", projectId: "p-example" })).resolves.toBe("enqueued");
    await t.view.idle();
    expect(t.writes()).toHaveLength(1);
    expect(await t.db.count("outbox")).toBe(0);
    t.db.close();
  });

  it("会話の写しが無ければ先映しせずに件だけを送る列へ置く", async () => {
    const t = await setup();
    await t.connect(false);
    const tag = await t.view.screen.press(posted());
    expect(tag).not.toBeNull();
    expect(await t.db.count("outbox")).toBe(1);
    expect(await t.view.screen.readSnapshot("organizer-messages", "org-1")).toEqual({ kind: "none" });
    t.db.close();
  });
});

// 構造を変える前の動きの固定（#3108）。根拠は直す前のコードの出力である
describe("フロントと端末のデータの今の動き", () => {
  // 別のタブが別のセッションでログインの行を書き直した
  const replaceLogin = async (t: Awaited<ReturnType<typeof setup>>) => {
    const login = (await t.db.get("login", "login"))!;
    await t.db.put("login", { ...login, fingerprintTag: "other-session" });
  };

  it("操作の結果は新しい順に 5 件まで持ち、dismiss はその鍵の結果だけを外す", async () => {
    const t = await setup();
    for (const id of ["x-1", "x-2", "x-3", "x-4", "x-5", "x-6"]) await t.view.press(t.draft(id, "teams.create"));
    const { results } = t.view.snapshot();
    expect(results.map(({ key, targetId }) => [key, targetId])).toEqual([[6, "x-6"], [5, "x-5"], [4, "x-4"], [3, "x-3"], [2, "x-2"]]);
    t.view.dismiss(4);
    expect(t.view.snapshot().results.map(({ key }) => key)).toEqual([6, 5, 3, 2]);
    t.db.close();
  });

  it("takeRejection は、最後の結果が拒否でなければ null を返して知らせを残す", async () => {
    const t = await setup();
    await t.view.press(t.draft("x", "teams.create"));
    expect(t.view.screen.takeRejection("x")).toBeNull();
    expect(t.view.snapshot().results).toMatchObject([{ kind: "save-failed", targetId: "x" }]);
    t.db.close();
  });

  it("フロントの口の subscribe は、確定待ちが増えただけでは呼ばず、保留の件数が変わると呼ぶ", async () => {
    const t = await setup();
    await t.connect(false);
    await t.view.refresh();
    const heard = vi.fn();
    const stop = t.view.screen.subscribe(heard);
    await t.view.press(t.draft("q-1"));
    expect(heard).not.toHaveBeenCalled();
    const write = { id: "local-1", operation: "teams.create", userId: t.owner.userId, target: "[]", projectId: null, input: {}, sentAt: null };
    await t.view.screen.records.claim(write, false);
    await t.view.idle();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(await t.view.heldItems()).toHaveLength(1);
    stop();
    await t.view.screen.records.remove(write);
    await t.view.idle();
    expect(heard).toHaveBeenCalledTimes(1);
    t.db.close();
  });

  it("見られる対象の記録が書き換わると authzMark が増え、変わらない読み直しでは増えない", async () => {
    const t = await setup();
    await t.view.refresh();
    const before = t.view.snapshot().authzMark;
    const stop = t.view.start();
    await t.connect(true);
    await t.view.refresh();
    const after = t.view.snapshot().authzMark;
    expect(after).toBeGreaterThan(before);
    await t.view.refresh();
    expect(t.view.snapshot().authzMark).toBe(after);
    stop();
    t.db.close();
  });

  it("このタブで受けた API の Date も、押した時刻の下限になる", async () => {
    const t = await setup({ apiTime: null });
    await t.connect(true);
    await t.view.press(t.draft("n-1", "notices.mark_read"));
    await t.view.idle();
    // 端末に残した時刻を消し、タブの中の時刻だけにする
    await t.connect(false);
    await t.db.delete("wait", "api-time");
    t.state.perf += 1_500;
    await t.view.press(t.draft("q-1"));
    const [item] = (await t.outbox.readBatch()).items;
    expect(item).toMatchObject({ targetId: "q-1", pressedFloor: NOW + 1_500 });
    t.db.close();
  });

  it("ログインが替わった後は、保留の中身と確定待ちを返さず、フロントの状態を置かず、送り終わりも知らせない", async () => {
    const t = await setup();
    await t.connect(false);
    await t.view.press(t.draft("q-1"));
    await replaceLogin(t);
    const done = vi.fn();
    void t.view.screen.sent("org-1").then(done);
    await t.view.refresh();
    await expect(t.view.heldItems()).resolves.toEqual([]);
    await expect(t.view.screen.pendingOf("q-1")).resolves.toBeNull();
    await t.view.screen.remember("last-conversation", { organizer_id: "org-1", project_id: "p-example" });
    await expect(t.db.count("snapshots")).resolves.toBe(0);
    await expect(t.view.screen.press(t.draft("q-2"))).resolves.toBeNull();
    expect(done).not.toHaveBeenCalled();
    t.db.close();
  });

  it("端末のデータを読み書きできないときは、例外にせず、例外の名前だけを記録に残す", async () => {
    const warn = vi.fn();
    const t = await setup({ warn });
    t.db.close();
    await t.view.refresh();
    await t.view.screen.remember("selected-team", { team_id: "t-a" });
    await expect(t.view.press(t.draft("q-1"))).resolves.toBeNull();
    const failed = { error: "InvalidStateError" };
    expect(warn.mock.calls).toEqual([
      ["端末のデータを読めない", failed],
      ["フロントの状態を保存できない", { kind: "selected-team", ...failed }],
      ["操作を保存できない", { operation: "project_transfers.create", ...failed }],
    ]);
  });

  it("stale は起動の照合へ戻す合図だけを出す", async () => {
    const onStale = vi.fn();
    const t = await setup({ onStale });
    const before = t.view.snapshot();
    t.view.stale();
    expect(onStale).toHaveBeenCalledTimes(1);
    expect(t.view.snapshot()).toBe(before);
    t.db.close();
  });
});
