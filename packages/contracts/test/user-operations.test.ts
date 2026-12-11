import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type OperationDef, withoutOnceOnly } from "../src/operation.ts";
import { operationByName } from "../src/operations/index.ts";

// 自分の設定（R14）の操作の形（#28 の受け入れ条件 16）

const UUID = "01935b4e-7c2a-7d10-8f3e-00000000f001";
const PROJECT = `prj_${UUID}`;

const op = (name: string): OperationDef => operationByName(name)!;
const accepts = (name: string, value: unknown) => (op(name).item as z.ZodType).safeParse(value).success;
type Row = Record<string, unknown>;
type Login = { idp: string; is_current: boolean };
const selfOf = (doc: unknown) => (doc as { item: Row & { logins: Login[] } }).item;

describe("users.get", () => {
  it("アイテムは空で、normal はサインインの手段を 2 つ持ち、今のログインは 1 つだけ", () => {
    expect(accepts("users.get", {})).toBe(true);
    const self = selfOf(op("users.get").examples!.normal![0]);
    expect(self.logins.map((l) => l.idp)).toEqual(["google", "github"]);
    expect(self.logins.filter((l) => l.is_current)).toHaveLength(1);
  });

  it("edge はサインインの手段が最後の 1 つだけで、empty は呼び名が未設定でサインインの手段が 1 つ", () => {
    expect(selfOf(op("users.get").examples!.edge![0]).logins).toHaveLength(1);
    expect(selfOf(op("users.get").examples!.empty)["display_name"]).toBe("");
    expect(selfOf(op("users.get").examples!.empty).logins).toHaveLength(1);
  });
});

describe("ログインの連携の解除の予約（#106）", () => {
  it("logins.delete の理由のコードに 409 login_delete_in_progress がある（受け入れ条件 2）", () => {
    expect(op("logins.delete").reasons).toContainEqual({ code: "login_delete_in_progress", status: 409, when: "always" });
  });

  it("users.get のログインは delete_pending（真偽値・必須）を持ち、見本はどれも false（受け入れ条件 11）", () => {
    const examples = op("users.get").examples!;
    const docs = [...examples.normal!, ...examples.edge!, examples.empty];
    for (const doc of docs) {
      for (const login of selfOf(doc).logins as unknown as Row[]) expect(login["delete_pending"]).toBe(false);
    }
    const result = op("users.get").result as z.ZodType;
    const normal = selfOf(examples.normal![0]);
    const withPending = (value: unknown) => ({ ok: true, item: { ...normal, logins: normal.logins.map((l) => ({ ...l, delete_pending: value })) } });
    expect(result.safeParse(withPending(true)).success).toBe(true);
    expect(result.safeParse(withPending("true")).success).toBe(false);
    const dropped = { ok: true, item: { ...normal, logins: normal.logins.map(({ delete_pending: _d, ...rest }: Row) => rest) } };
    expect(result.safeParse(dropped).success).toBe(false);
  });
});

describe("logins.delete のアイテム", () => {
  const base = { idp: "github", subject: "acme-github", bound_auth_time: "2026-01-02T03:04:05.000Z", idempotency_key: UUID };

  it("外すログインの組と、一覧で読んだ bound_auth_time と冪等キーを持つ", () => {
    expect(accepts("logins.delete", base)).toBe(true);
    const { bound_auth_time: _b, ...noBound } = base;
    expect(accepts("logins.delete", noBound)).toBe(false);
    const { idempotency_key: _k, ...noKey } = base;
    expect(accepts("logins.delete", noKey)).toBe(false);
  });

  it("結果の照会の項目 result_only は省くか true だけを受け、false は形に通らない（#158 の受け入れ条件 1）", () => {
    expect(accepts("logins.delete", { ...base, result_only: true })).toBe(true);
    expect(accepts("logins.delete", base)).toBe(true);
    expect(accepts("logins.delete", { ...base, result_only: false })).toBe(false);
    expect(accepts("logins.delete", { ...base, result_only: "true" })).toBe(false);
  });

  it("生成する形に result_only があり、必須ではない（#158 の受け入れ条件 1）", () => {
    const schema = z.toJSONSchema(op("logins.delete").item as z.ZodType) as { properties: Row; required: string[] };
    expect(schema.properties["result_only"]).toMatchObject({ type: "boolean", const: true });
    expect(schema.required).not.toContain("result_only");
  });

  it("定義が項目の名前を持ち、理由のコードに 409 result_unknown がある（#158 の受け入れ条件 1）", () => {
    expect(op("logins.delete").resultOnlyField).toBe("result_only");
    expect(op("logins.delete").reasons).toContainEqual({ code: "result_unknown", status: 409, when: "always" });
  });
});

describe("delegations.create", () => {
  const fields = { client_name: "acme-ci", kind: "read", scope_local_machines: false, project_ids: [PROJECT], expires_at: "2026-01-09T03:04:05.000Z" };

  it("入力欄はクライアントの名前（1〜64 字）・種類・プロジェクト（1 つ以上）・期限で、冪等キーの無いアイテムは受けない", () => {
    expect(accepts("delegations.create", { ...fields, idempotency_key: UUID })).toBe(true);
    expect(accepts("delegations.create", fields)).toBe(false);
    expect(accepts("delegations.create", { ...fields, client_name: "a".repeat(65), idempotency_key: UUID })).toBe(false);
    expect(accepts("delegations.create", { ...fields, project_ids: [], idempotency_key: UUID })).toBe(false);
    // 範囲に自分の手元のマシンを選んだ委任（scope_local_machines が true）だけ、プロジェクトを 1 つも選ばずに作れる
    expect(accepts("delegations.create", { ...fields, scope_local_machines: true, project_ids: [], idempotency_key: UUID })).toBe(true);
  });

  it("token は 1 度だけ返す値で、冪等の鍵の 2 回目は null になる", () => {
    expect(op("delegations.create").onceOnly).toEqual(["item.token"]);
    const first = op("delegations.create").examples!.normal![0] as { item: { token: string | null } };
    expect(first.item.token).not.toBeNull();
    expect(withoutOnceOnly(first, op("delegations.create").onceOnly).item.token).toBeNull();
  });
});

describe("delegations.revoke・delegations.list", () => {
  it("取り消しの理由は任意で、空の理由は受けない", () => {
    const base = { delegation_id: `dlg_${UUID}` };
    expect(accepts("delegations.revoke", base)).toBe(true);
    expect(accepts("delegations.revoke", { ...base, reason: "作り物の理由" })).toBe(true);
    expect(accepts("delegations.revoke", { ...base, reason: "" })).toBe(false);
  });

  it("一覧の見本は token を持たない", () => {
    const page = op("delegations.list").examples!.normal![0] as { items: Row[] };
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((row) => !("token" in row))).toBe(true);
  });
});
