// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { seal, tagOf } from "../../src/offline/crypto.ts";
import { createCacheStore, SNAPSHOT_TTL_MS } from "../../src/offline/cache-store.ts";
import { commitGuarded, type Guard, prepareGuard } from "../../src/offline/guarded-commit.ts";
import { projectIdsOf, type SnapshotKind, snapshotKindOf } from "../../src/offline/snapshot-kinds.ts";
import { freshIndexedDb, openDb, signedIn } from "./support.ts";

beforeEach(freshIndexedDb);

async function setup() {
  const db = await openDb();
  const { keys, owner } = await signedIn(db);
  let now = 1_000_000;
  const log = { warn: vi.fn() };
  const notify = vi.fn();
  const store = createCacheStore({ db, wallNow: () => now, log, notify });
  const guard = async () => (await prepareGuard(db, owner))!;
  const replace = async (kind: SnapshotKind, id: string, value: unknown, fetchSeq: number) => {
    const g: Guard = await guard();
    const write = await store.prepareReplace(g, kind, id, value, fetchSeq);
    return write === null ? null : commitGuarded(g, write);
  };
  return { db, keys, store, guard, replace, log, notify, advance: (ms: number) => void (now += ms) };
}

const approval = (title: string) => ({ project_id: "p-example", title });

describe("写しにする種類の表", () => {
  it("表の操作は種類を返し、表に無い操作は null", () => {
    expect(snapshotKindOf("approvals.list")).toBe("approvals-list");
    expect(snapshotKindOf("approvals.get")).toBe("approval");
    expect(snapshotKindOf("audit_records.list")).toBeNull();
    expect(snapshotKindOf("usage.get")).toBeNull();
  });

  it("中身が含むプロジェクトの ID を重ねずに集める", () => {
    const rows = { items: [{ project_id: "p-1" }, { project_id: "p-2" }, { project_id: "p-1" }] };
    expect(projectIdsOf("approvals-list", rows).sort()).toEqual(["p-1", "p-2"]);
    expect(projectIdsOf("approvals-list", { items: [] })).toEqual([]);
  });
});

describe("写しの大きさの上限（limited）", () => {
  const chunk = (seq: number, size: number) => ({ seq, body: "a".repeat(size) });
  const read = async (replace: Awaited<ReturnType<typeof setup>>["replace"], store: Awaited<ReturnType<typeof setup>>["store"], items: unknown[]) => {
    await replace("local-messages", "t-1", { ok: true, items, next_cursor: null }, 1);
    return ((await store.read("local-messages", "t-1"))!.value as { items: { seq: number }[] }).items.map((i) => i.seq);
  };

  it("maxBytes の無い種類は、今のまま後ろから件数の上限で落とす", async () => {
    const { db, store, replace } = await setup();
    const items = Array.from({ length: 201 }, (_, i) => ({ id: i }));
    await replace("organizer-messages", "o-1", { items }, 1);
    const kept = ((await store.read("organizer-messages", "o-1"))!.value as { items: { id: number }[] }).items;
    expect(kept).toHaveLength(200);
    expect(kept[0]!.id).toBe(0);
    db.close();
  });

  it("本文の合計がちょうど上限なら落とさない", async () => {
    const { db, store, replace } = await setup();
    const half = 2 * 1024 * 1024;
    await expect(read(replace, store, [chunk(1, half), chunk(2, half)])).resolves.toEqual([1, 2]);
    db.close();
  });

  it("1 バイト超えると、最も古い 1 件を落とす", async () => {
    const { db, store, replace } = await setup();
    const half = 2 * 1024 * 1024;
    await expect(read(replace, store, [chunk(1, half), chunk(2, half), chunk(3, 1)])).resolves.toEqual([2, 3]);
    db.close();
  });

  it("件数は新しい方の 200 件を残す", async () => {
    const { db, store, replace } = await setup();
    const seqs = await read(replace, store, Array.from({ length: 205 }, (_, i) => chunk(i, 1)));
    expect(seqs).toHaveLength(200);
    expect(seqs[0]).toBe(5);
    expect(seqs.at(-1)).toBe(204);
    db.close();
  });

  it("1 件が上限を超えていても、新しい 1 件は残す", async () => {
    const { db, store, replace } = await setup();
    await expect(read(replace, store, [chunk(1, 1), chunk(2, 5 * 1024 * 1024)])).resolves.toEqual([2]);
    db.close();
  });
});

describe("端末のキャッシュ", () => {
  it("置いた写しを読め、IndexedDB の中身に平文の ID と中身が無い", async () => {
    const { db, store, replace } = await setup();
    await expect(replace("approval", "apr-example", approval("example-title"), 5)).resolves.toBe("committed");
    await expect(store.read("approval", "apr-example")).resolves.toEqual({
      value: approval("example-title"),
      receivedAt: 1_000_000,
      fetchSeq: 5,
    });
    const [raw] = await db.getAll("snapshots");
    const plain = JSON.stringify(raw) + new TextDecoder().decode(raw!.data);
    for (const secret of ["apr-example", "p-example", "example-title"]) expect(plain).not.toContain(secret);
    db.close();
  });

  it("ちょうど 14 日までは出し、過ぎたら出さずに消す", async () => {
    const { db, store, replace, advance } = await setup();
    await replace("self", "me", { name: "example" }, 1);
    advance(SNAPSHOT_TTL_MS);
    await expect(store.read("self", "me")).resolves.not.toBeNull();
    await expect(store.purgeExpired()).resolves.toBe(0);
    advance(1);
    await expect(store.read("self", "me")).resolves.toBeNull();
    await expect(store.lastReceivedAt()).resolves.toBe(1_000_000);
    await expect(store.purgeExpired()).resolves.toBe(1);
    await expect(db.count("snapshots")).resolves.toBe(0);
    db.close();
  });

  it("表に無い種類と、古い番号のレスポンスは書かない", async () => {
    const { db, store, replace } = await setup();
    await expect(replace("audit" as SnapshotKind, "a", {}, 1)).resolves.toBeNull();
    await replace("approval", "s", approval("new"), 8);
    await expect(replace("approval", "s", approval("old"), 7)).resolves.toBeNull();
    expect((await store.read("approval", "s"))?.value).toEqual(approval("new"));
    db.close();
  });

  it("手順の間に行が書き換わると stale", async () => {
    const { db, store, guard, replace } = await setup();
    const g = await guard();
    const write = (await store.prepareReplace(g, "approval", "s", approval("slow"), 2))!;
    await replace("approval", "s", approval("fast"), 3);
    await expect(commitGuarded(g, write)).resolves.toBe("stale");
    expect((await store.read("approval", "s"))?.value).toEqual(approval("fast"));
    db.close();
  });

  it("見られるプロジェクトの記録に合わないレスポンスは書かない", async () => {
    const { db, keys, replace } = await setup();
    const record = { generation: 1, allowedProjectIds: [], listedSeq: 10, mismatchProjectIds: [], mismatchSeq: null, denied: [] };
    await db.put("authz", { id: "authz", ...(await seal(keys.key, record)) });
    await expect(replace("approval", "s", approval("x"), 9)).resolves.toBeNull();
    await expect(replace("approval", "s", approval("x"), 11)).resolves.toBe("committed");
    db.close();
  });

  it("削除の印は写しが無いものとして扱い、古い成功で作り直さない", async () => {
    const { db, store, guard, replace, notify } = await setup();
    await replace("approval", "s", approval("x"), 2);
    await store.markGone(await guard(), "approval", "s", 5);
    await expect(store.read("approval", "s")).resolves.toBeNull();
    await expect(store.lastReceivedAt()).resolves.toBeNull();
    expect(notify).toHaveBeenCalledWith({ type: "gone" });
    await expect(replace("approval", "s", approval("old"), 4)).resolves.toBeNull();
    await expect(replace("approval", "s", approval("new"), 6)).resolves.toBe("committed");
    // 後の番号の写しには、前の 404 を当てない
    await store.markGone(await guard(), "approval", "s", 5);
    await expect(store.read("approval", "s")).resolves.not.toBeNull();
    db.close();
  });

  it("先映しは番号を変えず、写しが無ければ何もしない", async () => {
    const { db, store, guard, replace } = await setup();
    await replace("self", "me", { name: "a" }, 3);
    await store.applyOptimistic(await guard(), "self", "me", () => ({ name: "b" }));
    await store.applyOptimistic(await guard(), "self", "none", () => ({ name: "c" }));
    await expect(store.read("self", "me")).resolves.toMatchObject({ value: { name: "b" }, fetchSeq: 3 });
    await expect(db.count("snapshots")).resolves.toBe(1);
    db.close();
  });

  it("件数の上限を超える項目は古い方から落とす", async () => {
    const { db, store, replace } = await setup();
    const items = Array.from({ length: 101 }, (_, i) => ({ project_id: "p-example", n: i }));
    await replace("notices", "p-example", { items }, 1);
    const saved = (await store.read("notices", "p-example"))!.value as { items: { n: number }[] };
    // 一覧は新しい順に返る
    expect(saved.items).toHaveLength(100);
    expect(saved.items.at(-1)?.n).toBe(99);
    db.close();
  });

  it("プロジェクト単位で消し、またぐ写しも消す", async () => {
    const { db, keys, store, guard, replace } = await setup();
    await replace("approval", "a", approval("a"), 1);
    await replace("approvals-list", "all", { items: [{ project_id: "p-example" }, { project_id: "p-other" }] }, 1);
    await replace("approval", "b", { project_id: "p-other" }, 1);
    const tag = await tagOf(keys.tagKey, "p-example");
    await commitGuarded(await guard(), (tx) => store.dropProjects(tx, [tag]));
    await expect(db.count("snapshots")).resolves.toBe(1);
    db.close();
  });

  it("復号できない写しがあれば、全写しを消して null", async () => {
    const { db, store, replace, log } = await setup();
    await replace("self", "me", {}, 1);
    await replace("approval", "s", approval("x"), 1);
    const rows = await db.getAll("snapshots");
    const self = rows.find((r) => r.kind === "self")!;
    await db.put("snapshots", { ...self, data: new ArrayBuffer(32) });
    await expect(store.read("self", "me")).resolves.toBeNull();
    await expect(db.count("snapshots")).resolves.toBe(0);
    expect(log.warn).toHaveBeenCalledWith(expect.any(String), { kind: "self" });
    db.close();
  });

  it("端末のデータの持ち主がいなければ、写しも受け取った時刻も null", async () => {
    const db = await openDb();
    const store = createCacheStore({ db, wallNow: () => 0, log: { warn: vi.fn() }, notify: vi.fn() });
    await expect(store.read("self", "me")).resolves.toBeNull();
    await expect(store.lastReceivedAt()).resolves.toBeNull();
    db.close();
  });

  it("表に無い種類には、削除の印を置かない", async () => {
    const { db, store, guard, notify } = await setup();
    const unknown = "audit" as SnapshotKind;
    await store.markGone(await guard(), unknown, "a", 5);
    await expect(store.prepareGone(await guard(), unknown, "a", 5)).resolves.toBeNull();
    await expect(db.count("snapshots")).resolves.toBe(0);
    expect(notify).not.toHaveBeenCalled();
    db.close();
  });

  it("最後に受け取った時刻は、復号できない写しを飛ばして数え、消さない", async () => {
    const { db, store, replace, advance } = await setup();
    await replace("approval", "s", approval("x"), 1);
    advance(5);
    await replace("self", "me", {}, 2);
    const self = (await db.getAll("snapshots")).find((r) => r.kind === "self")!;
    await db.put("snapshots", { ...self, data: new ArrayBuffer(32) });
    await expect(store.lastReceivedAt()).resolves.toBe(1_000_000);
    await expect(db.count("snapshots")).resolves.toBe(2);
    db.close();
  });
});
