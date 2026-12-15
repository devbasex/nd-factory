// @vitest-environment node
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it } from "vitest";
import { type AuthzRecord, type ListsRead } from "../../src/offline/authz.ts";
import { AUTHZ_GENERATION_KEY, type GenerationStore, generationStoreOf } from "../../src/offline/authz-generation.ts";
import { createCacheStore } from "../../src/offline/cache-store.ts";
import { seal, tagOf, unseal } from "../../src/offline/crypto.ts";
import { nextSeq } from "../../src/offline/db.ts";
import { type Guard, prepareGuard } from "../../src/offline/guarded-commit.ts";
import { createOutbox } from "../../src/offline/outbox.ts";
import { applyRevocation, holdDenied, planRevocation, readLocalIndex } from "../../src/offline/revocation.ts";
import { freshIndexedDb, openDb, signedIn } from "./support.ts";
import { drafted } from "./drafts.ts";

beforeEach(freshIndexedDb);

const read = (projects: { id: string; teamId: string }[], teams: string[] | null = ["t-a"]): ListsRead => ({
  projects,
  projectsStartSeq: 100,
  listedSeq: 101,
  teams: teams === null ? null : { ids: teams, startSeq: 102, endSeq: 103 },
  mismatchSeq: 104,
});

async function setup() {
  const db = await openDb();
  const { keys, owner } = await signedIn(db);
  const outbox = createOutbox({ db, clock: createClock() });
  const notified: string[] = [];
  const cache = createCacheStore({ db, wallNow: () => 1_000, log: { warn: () => {} }, notify: () => {} });
  const put = async (kind: "approval" | "notices", id: string, value: unknown) => {
    const guard = (await prepareGuard(db, owner))!;
    const write = (await cache.prepareReplace(guard, kind, id, value, await nextSeq(db)))!;
    const tx = db.transaction(["keys", "login", "snapshots", "outbox", "held", "authz"], "readwrite");
    await write(tx);
    await tx.done;
  };
  const enqueue = (projectId: string, targetId: string) =>
    outbox.enqueue(owner, drafted({ operation: "project_transfers.create", targetId, projectId, input: { text: "example" }, check: { version: 1 } }));
  const record = async () => unseal<AuthzRecord>(keys.key, (await db.get("authz", "authz"))!);
  const { storage, generation } = memoryGeneration();
  const apply = async (lists: ListsRead, seen?: number | null) => {
    const guard = (await prepareGuard(db, owner))!;
    const plan = planRevocation(lists, await readLocalIndex(guard, lists));
    return applyRevocation(guard, plan, { notify: () => void notified.push("authz"), generation, seen });
  };
  return { db, keys, owner, outbox, cache, put, enqueue, record, apply, notified, storage, generation };
}

// タブの間で共有する localStorage の代わり
function memoryGeneration() {
  const storage = new Map<string, string>();
  const generation: GenerationStore = generationStoreOf(() => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
  }));
  return { storage, generation };
}

describe("失効の反映", () => {
  it("見られないプロジェクトの写しと、プロジェクトをまたぐ写しを消し、送る列の件を保留に移して記録を書く", async () => {
    const { db, put, enqueue, apply, record, notified, cache } = await setup();
    await put("approval", "s-lost", { project_id: "p-lost" });
    await put("approval", "s-kept", { project_id: "p-kept" });
    await put("notices", "n", { items: [] });
    await enqueue("p-lost", "q1");
    await enqueue("p-kept", "q2");

    expect(await apply(read([{ id: "p-kept", teamId: "t-a" }]))).toBe("committed");

    expect(await cache.read("approval", "s-lost")).toBeNull();
    expect(await cache.read("approval", "s-kept")).not.toBeNull();
    expect(await cache.read("notices", "n")).toBeNull();
    expect(await db.count("outbox")).toBe(1);
    expect((await db.getAll("held")).map((r) => r.holdReason)).toEqual(["revoked"]);
    expect(await record()).toMatchObject({ allowedProjectIds: ["p-kept"], listedSeq: 101 });
    expect(notified).toEqual(["authz"]);
    db.close();
  });

  it("食い違いのプロジェクトは写しを消すが、送る列の件は残す", async () => {
    const { db, put, enqueue, apply, record, cache } = await setup();
    await put("approval", "s", { project_id: "p-mix" });
    await enqueue("p-mix", "q");
    await apply(read([{ id: "p-mix", teamId: "t-gone" }]));
    expect(await cache.read("approval", "s")).toBeNull();
    expect(await db.count("outbox")).toBe(1);
    expect(await db.count("held")).toBe(0);
    expect(await record()).toMatchObject({ allowedProjectIds: [], mismatchProjectIds: ["p-mix"] });
    db.close();
  });

  it("読んだ後に記録が書き換わっていれば stale で何も書かない", async () => {
    const { db, owner, enqueue, apply } = await setup();
    await enqueue("p-lost", "q");
    const guard = (await prepareGuard(db, owner))!;
    const lists = read([]);
    const plan = planRevocation(lists, await readLocalIndex(guard, lists));
    await apply(read([{ id: "p-lost", teamId: "t-a" }]));
    expect(await applyRevocation(guard, plan, { notify: () => {} })).toBe("stale");
    expect(await db.count("outbox")).toBe(1);
    db.close();
  });

  it("送るのを一度も始めていない受け入れの確定待ちは残す", async () => {
    const { db, owner, outbox, apply } = await setup();
    await outbox.enqueue(
      owner,
      drafted({
        operation: "project_transfers.accept",
        targetId: "tr",
        projectId: "p-new",
        input: {},
        check: { version: 1 },
        transfer: { teamId: "t-a", transferId: "tr" },
      }),
    );
    await apply(read([]));
    expect(await db.count("outbox")).toBe(1);
    db.close();
  });
});

describe("403・404 の対象の保留", () => {
  it("件を保留の件に移すのと denied の記録を 1 度に書き、写しは消さない", async () => {
    const { db, keys, owner, put, enqueue, record, cache } = await setup();
    await put("approval", "s", { project_id: "p-a" });
    const item = await enqueue("p-a", "q");
    const guard = (await prepareGuard(db, owner))!;
    const result = await holdDenied(guard, {
      id: "p-a",
      item: { answerTag: item.answerTag, outcome: { kind: "hold", reason: "rejected", result: { status: 403, reason: "forbidden" } } },
      notify: () => {},
    });
    expect(result).toBe("held");
    expect(await db.count("outbox")).toBe(0);
    const [held] = await db.getAll("held");
    expect(held?.holdReason).toBe("rejected");
    expect(await unseal(keys.key, held!)).toMatchObject({ result: { status: 403, reason: "forbidden" } });
    expect((await record()).denied.map((d) => d.id)).toEqual(["p-a"]);
    expect(await cache.read("approval", "s")).not.toBeNull();
    expect(await db.get("snapshots", await tagOf(keys.tagKey, "approval", "s"))).toBeDefined();
    db.close();
  });

  it("保存できたら held を返し、新しく足したプロジェクトのときだけ失効の世代を進めて記録にも書く", async () => {
    const { db, owner, record, generation, storage } = await setup();
    const notified: string[] = [];
    const hold = async (id: string) =>
      holdDenied((await prepareGuard(db, owner))!, { id, notify: () => void notified.push(id), generation });
    expect(await hold("p-a")).toBe("held");
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    expect((await record()).generation).toBe(1);
    // 既に保留の並びにあるプロジェクトを足し直しただけでは進めない
    expect(await hold("p-a")).toBe("held");
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    expect((await record()).generation).toBe(1);
    expect(await hold("p-b")).toBe("held");
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("2");
    expect((await record()).generation).toBe(2);
    expect(notified).toEqual(["p-a", "p-a", "p-b"]);
    db.close();
  });

  it("同じセッションの token の取り直しと重なった stale は stale を返し、保留を書かず世代も進めない", async () => {
    const { db, keys, owner, generation, storage } = await setup();
    const guard = (await prepareGuard(db, owner))!;
    // writeRefreshed と同じく、同じ指紋のままログインの行を暗号化し直す（IV だけが変わる）
    const login = (await db.get("login", "login"))!;
    await db.put("login", { ...login, ...(await seal(keys.key, {})) });
    expect(await holdDenied(guard, { id: "p-a", notify: () => {}, generation })).toBe("stale");
    expect(await db.get("authz", "authz")).toBeUndefined();
    expect(storage.has(AUTHZ_GENERATION_KEY)).toBe(false);
    // 読み直した控えでやり直せば保存できる
    expect(await holdDenied((await prepareGuard(db, owner))!, { id: "p-a", notify: () => {}, generation })).toBe("held");
    db.close();
  });

  it.each([
    [
      "別のセッションに替わった",
      async (db: Awaited<ReturnType<typeof openDb>>, guard: Guard) => {
        const login = (await db.get("login", "login"))!;
        const fingerprintTag = await tagOf(guard.keys.tagKey, "fp-other");
        await db.put("login", { ...login, fingerprintTag, ...(await seal(guard.keys.key, {})) });
      },
    ],
    ["サインアウトした", async (db: Awaited<ReturnType<typeof openDb>>) => void (await db.delete("login", "login"))],
  ])("%s stale は session を返す", async (_, change) => {
    const { db, owner, generation, storage } = await setup();
    const guard = (await prepareGuard(db, owner))!;
    await change(db, guard);
    expect(await holdDenied(guard, { id: "p-a", notify: () => {}, generation })).toBe("session");
    expect(storage.has(AUTHZ_GENERATION_KEY)).toBe(false);
    db.close();
  });
});

describe("失効の世代", () => {
  const two = [
    { id: "p-a", teamId: "t-a" },
    { id: "p-b", teamId: "t-a" },
  ];

  it("割り当てを外されたプロジェクトがあると、記録と nd-authz-gen の両方の世代を進める", async () => {
    const { db, apply, record, storage } = await setup();
    await apply(read(two));
    expect(storage.has(AUTHZ_GENERATION_KEY)).toBe(false);
    expect((await record()).generation).toBe(0);
    await apply(read([two[0]!]));
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    expect(await record()).toMatchObject({ generation: 1, allowedProjectIds: ["p-a"] });
    db.close();
  });

  it("許す集合と保留の並びが同じ定期の確かめでは世代を進めない", async () => {
    const { db, apply, record, storage } = await setup();
    await apply(read(two));
    await apply(read([two[0]!]));
    for (let i = 0; i < 3; i++) await apply(read([two[0]!]));
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    expect((await record()).generation).toBe(1);
    db.close();
  });

  it("読み始める前に読んだ世代までを記録が反映し、localStorage の世代を超えない", async () => {
    const { db, apply, record, storage } = await setup();
    // ほかのタブのメモリの保留が、記録に入らない失効の世代を進めた
    storage.set(AUTHZ_GENERATION_KEY, "5");
    await apply(read(two), 5);
    expect((await record()).generation).toBe(5);
    // 読んでいる途中に進んだ世代は、記録に取り込まない
    storage.set(AUTHZ_GENERATION_KEY, "6");
    await apply(read(two), 5);
    expect((await record()).generation).toBe(5);
    // 世代が消されていれば、記録の世代を下げる
    storage.delete(AUTHZ_GENERATION_KEY);
    await apply(read(two), 6);
    expect((await record()).generation).toBe(0);
    db.close();
  });

  it("世代が壊れていても、進めるときは記録の世代の次を書いて直す", async () => {
    const { db, apply, record, storage } = await setup();
    await apply(read(two));
    storage.set(AUTHZ_GENERATION_KEY, "broken");
    await apply(read([two[0]!]));
    expect(storage.get(AUTHZ_GENERATION_KEY)).toBe("1");
    expect((await record()).generation).toBe(1);
    db.close();
  });
});
