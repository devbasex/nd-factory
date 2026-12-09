// @vitest-environment node
import { defineOperation, okItem, type OperationDef, pendingShape, type SameTarget } from "@nd-factory/contracts/operation";
import { createClock } from "@nd-factory/core/clock";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildItem, rebuildLegacy } from "../../src/offline/item-build.ts";

// アイテムの共通の組み立て（#28 の詳細設計の「書き込み」の buildItem・rebuildLegacy）

const write = (name: string, idempotencyKey: boolean, item: z.ZodType, targetId: string | null = null, sameTarget: SameTarget = "item"): OperationDef =>
  defineOperation({
    name,
    features: ["F1"],
    access: "write",
    delegationKind: "run",
    idempotencyKey,
    item,
    sameTarget,
    result: okItem(z.object({ id: z.string() })),
    targetId,
    owner: "#1",
  });

const OPS: OperationDef[] = [
  write(
    "questions.answer",
    true,
    z.strictObject({ question_id: z.string(), text: z.string(), version: z.number(), idempotency_key: z.string() }),
    null,
    ["question_id"],
  ),
  write("projects.close", false, z.strictObject({ project_id: z.string(), reason: z.string().optional(), version: z.number() }), null, ["project_id"]),
  write("projects.transfer_accept", false, z.strictObject({ project_id: z.string(), transfer_id: z.string() })),
  write("teams.update", false, z.strictObject({ team_id: z.string(), owner_id: z.string(), name: z.string() })),
  defineOperation({
    name: "notices.mark_read",
    features: ["F1"],
    access: "write",
    delegationKind: "run",
    item: pendingShape("#1"),
    result: okItem(z.object({ id: z.string() })),
    owner: "#1",
  }),
];
const clock = createClock();
const d = { clock, ops: OPS };

describe("buildItem", () => {
  it("冪等キーを持つ操作にだけ idempotency_key を 1 つ入れ、返すキーと同じにする", () => {
    const built = buildItem(
      { operation: "questions.answer", fields: { text: "はい" }, ids: { question_id: "q-1" }, check: { version: 3 } },
      d,
    );
    expect(built).toMatchObject({ ok: true, item: { question_id: "q-1", text: "はい", version: 3 } });
    if (!built.ok) throw new Error("組めない");
    expect(built.idempotencyKey).toEqual(expect.any(String));
    expect(built.item["idempotency_key"]).toBe(built.idempotencyKey);
    expect(built.localId).not.toBe(built.idempotencyKey);
  });

  it("キーを持たない操作にも localId を作り、アイテムに idempotency_key を入れない", () => {
    const built = buildItem({ operation: "projects.close", fields: {}, ids: { project_id: "p-1" }, check: { version: 1 } }, d);
    expect(built).toMatchObject({ ok: true, item: { project_id: "p-1", version: 1 }, idempotencyKey: null });
    if (!built.ok) throw new Error("組めない");
    expect(built.item).not.toHaveProperty("idempotency_key");
    expect(built.localId).toEqual(expect.any(String));
  });

  it("押すたびに別の localId とキーを作る", () => {
    const input = { operation: "questions.answer", fields: { text: "a" }, ids: { question_id: "q" }, check: { version: 1 } };
    const [a, b] = [buildItem(input, d), buildItem(input, d)];
    if (!a.ok || !b.ok) throw new Error("組めない");
    expect(a.localId).not.toBe(b.localId);
    expect(a.idempotencyKey).not.toBe(b.idempotencyKey);
  });

  it("形に外れると ok: false で外れた項目を返す", () => {
    const missing = buildItem({ operation: "questions.answer", fields: { text: "a" }, ids: { question_id: "q" } }, d);
    expect(missing).toMatchObject({ ok: false, issues: [{ path: ["version"] }] });
    const extra = buildItem({ operation: "projects.close", fields: { id: "x" }, ids: { project_id: "p" }, check: { version: 1 } }, d);
    expect(extra.ok).toBe(false);
  });

  it("操作が無いか、アイテムの形が未定か、入力欄の値がオブジェクトでなければ組めない", () => {
    expect(buildItem({ operation: "nothing.here", fields: {}, ids: {} }, d).ok).toBe(false);
    expect(buildItem({ operation: "notices.mark_read", fields: {}, ids: {} }, d).ok).toBe(false);
    expect(buildItem({ operation: "projects.close", fields: "x", ids: { project_id: "p" }, check: { version: 1 } }, d).ok).toBe(false);
  });
});

describe("rebuildLegacy", () => {
  const legacy = {
    operation: "questions.answer",
    targetId: "q-1",
    projectId: "p-1",
    input: { text: "はい" },
    check: { version: 2 },
    idempotencyKey: "key-legacy",
  };

  it("まだ送っていない旧形式の件を、件のキーのまま新しい形式で組む", () => {
    expect(rebuildLegacy(legacy, d)).toEqual({
      ok: true,
      item: { question_id: "q-1", text: "はい", version: 2, idempotency_key: "key-legacy" },
    });
  });

  it("キーを持たない操作では、件のプロジェクトと移行の ID も入れ、キーを入れない", () => {
    const accept = {
      ...legacy,
      operation: "projects.transfer_accept",
      targetId: "p-1",
      input: {},
      check: undefined,
      transfer: { teamId: "t-1", transferId: "tr-1" },
    };
    expect(rebuildLegacy(accept, d)).toEqual({ ok: true, item: { project_id: "p-1", transfer_id: "tr-1" } });
  });

  it("組めない件で ok: false を返す", () => {
    // 入力の形が新しい形と合わない
    expect(rebuildLegacy({ ...legacy, input: { body: "旧い名前" } }, d)).toEqual({ ok: false });
    // 対象の ID の項目を 1 つに決められない
    expect(rebuildLegacy({ ...legacy, operation: "teams.update", input: { name: "n" }, check: undefined }, d)).toEqual({ ok: false });
    // 形が未定か、操作が無い
    expect(rebuildLegacy({ ...legacy, operation: "notices.mark_read" }, d)).toEqual({ ok: false });
    expect(rebuildLegacy({ ...legacy, operation: "nothing.here" }, d)).toEqual({ ok: false });
  });
});
