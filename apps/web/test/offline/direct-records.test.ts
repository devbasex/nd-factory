// @vitest-environment node
import { createClock } from "@nd-factory/core/clock";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthzRecord } from "../../src/offline/authz.ts";
import { seal } from "../../src/offline/crypto.ts";
import { createDirectRecords, type DirectWrite } from "../../src/offline/direct-records.ts";
import { createHeldStore, visibleFieldsOf } from "../../src/offline/held-store.ts";
import { freshIndexedDb, openDb, OTHER_USER, signedIn, USER } from "./support.ts";

// 直に送る書き込みの「送信中」の記録の端末側の置き場（#28 の設計書の「ページを離れた後の引き継ぎ」）。
// #12 の保留の件として暗号化して置き、同じ利用者・操作・対象の確認と登録を 1 つのトランザクションで行う

beforeEach(freshIndexedDb);

const RECORD: AuthzRecord = {
  generation: 1,
  allowedProjectIds: ["p-example"],
  listedSeq: 1,
  mismatchProjectIds: [],
  mismatchSeq: null,
  allowedTeamIds: [],
  teamsSeq: 1,
  denied: [],
};

// フロントの側の記録（UnconfirmedWrite）と同じく、置き場の知らない項目も本文ごと持つ
type Write = DirectWrite & { item: Record<string, unknown> | null; idempotencyKey: string | null; phase: "sending" | "stopped" };

const write = (over: Partial<Write> = {}): Write => ({
  id: "local-1",
  operation: "projects.create",
  userId: USER,
  target: JSON.stringify([["project_id", "p-example"]]),
  projectId: "p-example",
  item: { project_id: "p-example", issues: [1], idempotency_key: "key-1" },
  input: { issues: [1] },
  idempotencyKey: "key-1",
  sentAt: null,
  phase: "sending",
  ...over,
});

async function setup() {
  const db = await openDb();
  const { owner, keys } = await signedIn(db);
  const allow = async (over: Partial<AuthzRecord> = {}) =>
    void (await db.put("authz", { id: "authz", ...(await seal(keys.key, { ...RECORD, ...over })) }));
  await allow();
  let notified = 0;
  const records = createDirectRecords({ db, owner, clock: createClock(() => 1_700_000_000_000), notify: () => void notified++ });
  return { db, owner, keys, records, allow, notified: () => notified };
}

describe("createDirectRecords", () => {
  it("登録した記録を、同じ操作と対象の 2 度目の claim が本文ごと返す", async () => {
    const { db, records, notified } = await setup();
    await expect(records.claim(write(), false)).resolves.toEqual({ kind: "created" });
    expect(notified()).toBe(1);
    // 再読み込みか別のタブの押下。新しい件は足さない
    await expect(records.claim(write({ id: "local-2", idempotencyKey: "key-2" }), false)).resolves.toEqual({
      kind: "existing",
      write: write(),
    });
    expect(await db.count("held")).toBe(1);
    db.close();
  });

  it("保留の件の行として暗号化して置き、平文の列に対象の ID・冪等キー・本文を置かない", async () => {
    const { db, records } = await setup();
    await records.claim(write(), false);
    const [row] = await db.getAll("held");
    expect(row).toMatchObject({ kind: "direct", holdReason: "unknown-result" });
    const plain = JSON.stringify({ ...row, iv: undefined, data: undefined });
    for (const secret of ["p-example", "key-1", "projects.create", "local-1"]) expect(plain).not.toContain(secret);
    expect(new TextDecoder().decode(row!.data)).not.toContain("key-1");
    db.close();
  });

  it("anew の記録は残った件と並べて置き、次の claim は新しい方を返す", async () => {
    const { db, records } = await setup();
    await records.claim(write(), false);
    const second = write({ id: "local-2", idempotencyKey: "key-2", item: { project_id: "p-example", issues: [1], idempotency_key: "key-2" } });
    await expect(records.claim(second, true)).resolves.toEqual({ kind: "created" });
    expect(await db.count("held")).toBe(2);
    await expect(records.claim(write({ id: "local-3" }), false)).resolves.toEqual({ kind: "existing", write: second });
    db.close();
  });

  it("別の対象の記録は返さない", async () => {
    const { db, records } = await setup();
    await records.claim(write(), false);
    await expect(records.claim(write({ id: "local-2", target: JSON.stringify([["project_id", "p-other"]]) }), false)).resolves.toEqual({
      kind: "created",
    });
    db.close();
  });

  it("update は本文を書き換え、remove は記録を消す。消えた記録を update で作り直さない", async () => {
    const { db, records } = await setup();
    await records.claim(write(), false);
    await records.update(write({ phase: "stopped", sentAt: 1_700_000_000_500 }));
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toMatchObject({
      kind: "existing",
      write: { phase: "stopped", sentAt: 1_700_000_000_500 },
    });
    await records.remove(write());
    expect(await db.count("held")).toBe(0);
    await records.update(write({ phase: "stopped" }));
    expect(await db.count("held")).toBe(0);
    db.close();
  });

  it("セッションが端末の持ち主に合わないか、別の利用者の記録なら session を返して置かない", async () => {
    const { db, records } = await setup();
    await expect(records.claim(write({ userId: OTHER_USER }), false)).resolves.toEqual({ kind: "session" });
    const login = (await db.get("login", "login"))!;
    await db.put("login", { ...login, fingerprintTag: "other-session" });
    await expect(records.claim(write(), false)).resolves.toEqual({ kind: "session" });
    expect(await db.count("held")).toBe(0);
    db.close();
  });

  it("保留の件の一覧に、操作と入力を出し、見られる対象の記録で中身を絞る", async () => {
    const { db, owner, records } = await setup();
    await records.claim(write(), false);
    const [item] = await createHeldStore({ db, owner }).list();
    expect(item).toMatchObject({ kind: "direct", holdReason: "unknown-result", body: { operation: "projects.create" } });
    expect(visibleFieldsOf(item!, RECORD)).toMatchObject({
      operation: "projects.create",
      pressedAt: 1_700_000_000_000,
      content: { input: { issues: [1] }, projectId: "p-example" },
    });
    expect(visibleFieldsOf(item!, null).content).toBeNull();
    db.close();
  });

  it.each<[string, Partial<AuthzRecord>]>([
    ["一覧から外れた", { allowedProjectIds: [] }],
    ["失効を確かめている", { denied: [{ id: "p-example", deniedSeq: 2 }] }],
  ])("%sプロジェクトの残った記録は中身を返さず、新しい件も置かない。権限が戻れば返す", async (_name, lost) => {
    const { db, records, allow } = await setup();
    await records.claim(write(), false);
    await allow(lost);
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toEqual({ kind: "denied" });
    expect(await db.count("held")).toBe(1);
    await allow();
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toEqual({ kind: "existing", write: write() });
    db.close();
  });

  it("見られる対象の記録が無いか復号できなければ、残った記録の中身を返さない", async () => {
    const { db, records } = await setup();
    await records.claim(write(), false);
    await db.put("authz", { id: "authz", iv: new Uint8Array(12), data: new ArrayBuffer(32) });
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toEqual({ kind: "denied" });
    await db.delete("authz", "authz");
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toEqual({ kind: "denied" });
    db.close();
  });

  it("プロジェクトに属さない残った記録は、見られる対象の記録が無くても返す", async () => {
    const { db, records } = await setup();
    const own = write({ operation: "delegations.create", target: "[]", projectId: null });
    await records.claim(own, false);
    await db.delete("authz", "authz");
    await expect(records.claim({ ...own, id: "local-2" }, false)).resolves.toEqual({ kind: "existing", write: own });
    db.close();
  });

  it("保留の件の一覧で破棄した記録は、次の claim で返らない", async () => {
    const { db, owner, records } = await setup();
    await records.claim(write(), false);
    const [row] = await db.getAll("held");
    await createHeldStore({ db, owner }).discard(row!.answerTag);
    await expect(records.claim(write({ id: "local-2" }), false)).resolves.toEqual({ kind: "created" });
    db.close();
  });
});
