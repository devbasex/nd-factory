import { describe, expect, it } from "vitest";
import { type Capacity, CAPACITY_RULES, type CapacityCode, capacity, capacityFor } from "../src/capacity.ts";
import { itemFailure } from "../src/item-failure.ts";
import { itemReasonsOf, resultSchemaOf } from "../src/operation.ts";
import { operationByName, OPERATIONS } from "../src/operations/index.ts";
import { approvalResponse, approvalTriageResult, heartbeatResponse } from "../src/operations/machine-endpoint.ts";
import { GITHUB_ASK_CAUSES } from "../src/operations/machine/github-requests.ts";
import { ITEM_REASONS, REQUEST_REASONS, type ReasonDef, requestProblem, requestProblemOf } from "../src/reasons.ts";
import { refusal, type RefusalCause } from "../src/refusal.ts";
import { INPUT_HELD_REASONS } from "../src/rows/local/inputs.ts";
import { type ReasonRow, refusalFaults, refusalsInExamples, refusalsInSource, sourceFilesOf } from "./refusal-faults.ts";

const MEMORY = { result: "refused", reason: "memory_limit", next: "reduce", detail: { now: 18, limit: 16, unit: "GB" } };

describe("断った・待たせた・減らした結果の形", () => {
  it.each([
    ["上限の数を持つ断り", MEMORY],
    ["待たせている結果", { result: "held", reason: "machine_offline", next: "wait" }],
    ["人が妨げを除けば続く、待たせている結果", { result: "held", reason: "terminal_draft", next: "unblock" }],
    ["残りの数を持つ、減らした結果", { result: "reduced", reason: "too_many_items", next: "none", detail: { remaining: 3 } }],
  ])("受ける: %s", (_label, value) => {
    expect(refusal.parse(value)).toEqual(value);
  });

  it.each([
    ["もう終わっている（closed）", { ...MEMORY, result: "closed" }],
    ["次にすることが無い", { result: "refused", reason: "memory_limit" }],
    ["コードでなく文の理由", { ...MEMORY, reason: "メモリが足りない" }],
    ["detail の決めていない項目", { ...MEMORY, detail: { ...MEMORY.detail, project: "acme" } }],
    ["detail の自由な文", { ...MEMORY, detail: { ...MEMORY.detail, unit: "acme のメモリ" } }],
    ["応答に載せない ground", { ...MEMORY, ground: "capacity" }],
  ])("受けない: %s", (_label, value) => {
    expect(refusal.safeParse(value).success).toBe(false);
  });
});

describe("理由が、断ってよい理由のどれに当たるか", () => {
  const reasons: readonly ReasonDef[] = [...REQUEST_REASONS, ...ITEM_REASONS, ...OPERATIONS.flatMap((op) => op.reasons)];

  const table: readonly ReasonRow[] = [...reasons, ...Object.entries(INPUT_HELD_REASONS).map(([code, { ground }]) => ({ code, ground })), ...Object.values(GITHUB_ASK_CAUSES).map(({ reason }) => reason)];

  // ground は型でも必須だが、型を外して足した行（as や、組み立てた行）も見つける
  it("理由の表と、契約の見本と、アプリのコードに書いた結果が、決まりのとおり", () => {
    const written = ["packages/contracts/src", "apps/api/src", "apps/nd-runtime/src"].flatMap(sourceFilesOf).flatMap(refusalsInSource);
    expect(written.map(({ reason }) => reason)).toContain("not_found");
    const held = Object.keys(INPUT_HELD_REASONS).map((reason) => ({ result: "held", reason }));
    expect(refusalFaults(table, [...held, ...OPERATIONS.flatMap((op) => refusalsInExamples(op.examples)), ...written])).toEqual([]);
  });

  it.each([
    ["ground の無い理由", [{ code: "bad" }], "", "bad: ground が無い"],
    ["表に無い理由のコード", [], '{ result: "held", reason: "bad", next: "wait" }', "bad: 理由の表に無い"],
    ["ground が wait の理由で断る", [{ code: "bad", ground: "wait" }], '{ result: "refused", reason: "bad", next: "wait" }', "bad: 待てば通る理由（ground が wait）で断っている"],
  ] as const)("見本の悪いコードを足すと見つける: %s", (_label, rows, source, fault) => {
    expect(refusalFaults([...table, ...rows], refusalsInSource(source))).toEqual([expect.stringContaining(fault)]);
  });

  it("契約の見本に足した悪い結果も見つける", () => {
    expect(refusalFaults(table, refusalsInExamples({ normal: [{ item: { hold: { result: "refused", reason: "machine_offline", next: "wait" } } }] }))).toHaveLength(1);
  });

  it("通さない理由を渡す型は、ground が wait の理由の refused と、ground の無い行を受けない（型の検査が見る）", () => {
    const row = { code: "bad", status: 409, when: "always" } as const;
    const held: RefusalCause = { result: "held", reason: { ...row, ground: "wait" }, next: "wait" };
    // @ts-expect-error 待てば通る理由では断れない
    const refused: RefusalCause = { result: "refused", reason: { ...row, ground: "wait" }, next: "wait" };
    // @ts-expect-error ground は必須
    const groundless: RefusalCause = { result: "held", reason: row, next: "wait" };
    expect([held, refused, groundless]).toHaveLength(3);
  });

  it("同じコードの ground は、どの操作でも同じ", () => {
    const grounds = new Map(reasons.map((r) => [r.code, r.ground]));
    expect(reasons.filter((r) => grounds.get(r.code) !== r.ground).map((r) => r.code)).toEqual([]);
  });

  it("どの操作の失敗の結果の形も、ground を受けない", () => {
    const accepted = OPERATIONS.flatMap((op) => {
      const schema = itemFailure(itemReasonsOf(op));
      return itemReasonsOf(op).flatMap(({ code, status, ground }) => {
        const failure = { ok: false, status, reason: code };
        expect(schema.safeParse(failure).success).toBe(true);
        return schema.safeParse({ ...failure, ground }).success ? [`${op.name}: ${code}`] : [];
      });
    });
    expect(accepted).toEqual([]);
  });
});

describe("待っても通らない上限で断るときの、今の値・上限・減らし方（#3566）", () => {
  const OVER = { now: 65, limit: 64, unit: "items", reduce: "remove" };

  it("失敗の結果は、ground が capacity の理由だけが持て、無くても読める", () => {
    const wrong = OPERATIONS.flatMap((op) => {
      const schema = itemFailure(itemReasonsOf(op));
      return itemReasonsOf(op).flatMap(({ code, status, ground }: ReasonDef) => {
        const accepted = schema.safeParse({ ok: false, status, reason: code, capacity: OVER }).success;
        return accepted === (ground === "capacity") ? [] : [`${op.name}: ${code}`];
      });
    });
    expect(wrong).toEqual([]);
  });

  it.each([
    ["減らし方が無い", { now: 65, limit: 64, unit: "items" }],
    ["上限が無い", { now: 65, unit: "items", reduce: "remove" }],
    ["減らし方が自由な文", { ...OVER, reduce: "acme を消す" }],
  ])("3 つのどれかが欠けるか、決めた値でなければ受けない: %s", (_label, value) => {
    expect(capacity.safeParse(value).success).toBe(false);
  });

  // 理由の表から流すので、ground が capacity の理由を足して減らし方と単位を決めないと落ちる。まだ API に断る所の無い理由も含む
  it("ground が capacity の理由は、どれも減らし方と、今の値・上限の単位が表で決まっている", () => {
    const codes = new Set([...REQUEST_REASONS, ...ITEM_REASONS, ...OPERATIONS.flatMap((op) => op.reasons)].filter(({ ground }: ReasonDef) => ground === "capacity").map(({ code }) => code));
    expect(codes).toContain("monthly_cap_reached");
    // 結果か進みの中で too_many_changes を返す 2 つの断る所は、理由の表に無い
    expect(Object.keys(CAPACITY_RULES).sort()).toEqual([...codes, "machine_detach_changes", "setting_import_changes"].sort());
    for (const [code, { reduce, units }] of Object.entries(CAPACITY_RULES)) {
      expect(units.length, code).toBeGreaterThan(0);
      for (const unit of units) expect(capacity.parse(capacityFor(code as CapacityCode, 2, 1, unit as never)), code).toEqual({ now: 2, limit: 1, unit, reduce });
    }
  });

  it("単位を渡さなければ、表の初めの単位で出す", () => {
    expect(capacityFor("plugin_too_large", 3, 2)).toMatchObject({ unit: "bytes" });
    expect(capacityFor("plugin_too_large", 3, 2, "items")).toMatchObject({ unit: "items" });
  });

  it("要求全体の誤りは、値を付けて返せ、読む側に届く", () => {
    const { status, body } = requestProblem("too_many_items", { ...OVER, reduce: "split" } as Capacity);
    expect(requestProblemOf(status, body)).toMatchObject({ reason: "too_many_items", capacity: { now: 65, limit: 64, reduce: "split" } });
    expect(requestProblem("too_many_items").body).not.toHaveProperty("capacity");
  });
});

describe("待たせている承認と断った承認の形（#3493）", () => {
  const HOLD = { result: "held", reason: "repository_unregistered", next: "register" };
  const interval = { request_interval_seconds: 60 };
  const PLACE = { container_id: "ses_01890a5d-ac96-774b-bcce-000000000001", digest: "3f9a1c7e".repeat(8) };

  it.each([
    ["受けた", { result: "recorded" }, true],
    ["もう待っていない", { result: "closed" }, true],
    ["待たせている", HOLD, true],
    ["断った", { result: "refused", reason: "not_found", next: "none" }, true],
    ["理由の無い、待たせている結果", { result: "held" }, false],
    ["承認では使わない、減らした結果", { ...HOLD, result: "reduced" }, false],
  ])("承認を送った応答: %s", (_label, value, accepted) => {
    expect(approvalResponse.safeParse({ ...value, ...interval }).success).toBe(accepted);
  });

  it("捌く返しの応答は、待たせている結果と、今までの断りの両方を受ける", () => {
    for (const value of [HOLD, { result: "refused", status: 409, reason: "triage_closed" }]) expect(approvalTriageResult.parse(value)).toEqual(value);
  });

  it("ハートビートの応答は、待たせている承認の一覧と残りの数を持て、無くても読める", () => {
    const held = { approvals_held: [{ ...PLACE, reason: HOLD.reason, next: HOLD.next }], approvals_held_remaining: 2 };
    expect(heartbeatResponse.parse({ ...interval, ...held })).toMatchObject(held);
    expect(heartbeatResponse.safeParse(interval).success).toBe(true);
  });

  it("一覧と詳細は hold を持て、無い応答（今の API）も読める", () => {
    for (const name of ["approvals.list", "approvals.get"]) {
      const op = operationByName(name)!;
      const [sample] = op.examples!.normal as [{ item?: object; items?: object[] }];
      const withHold = (hold: object) => (sample.items === undefined ? { ...sample, item: { ...sample.item, ...hold } } : { ...sample, items: sample.items.map((row) => ({ ...row, ...hold })) });
      for (const hold of [{}, { hold: null }, { hold: HOLD }]) expect([name, resultSchemaOf(op).safeParse(withHold(hold)).success]).toEqual([name, true]);
      expect(resultSchemaOf(op).safeParse(withHold({ hold: { ...HOLD, result: "refused" } })).success).toBe(false);
    }
  });

  it("未登録のリポジトリは、断りでなく待たせる理由（409）で、approvals.answer が持つ", () => {
    expect(operationByName("approvals.answer")!.reasons.find(({ code }) => code === HOLD.reason)).toMatchObject({ status: 409, ground: "wait" });
  });
});
