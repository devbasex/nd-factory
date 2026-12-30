import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type OperationDef, withoutOnceOnly } from "../src/operation.ts";
import { operationByName } from "../src/operations/index.ts";

// アカウントの設定（R14）の操作の形（#28 の受け入れ条件 16）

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
    expect(op("logins.delete").reasons).toContainEqual({ code: "login_delete_in_progress", status: 409, when: "always", ground: "wait" });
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
    expect(op("logins.delete").reasons).toContainEqual({ code: "result_unknown", status: 409, when: "always", ground: "irreversible" });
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

describe("users.update の入力（#4 の受け入れ条件 23）", () => {
  const base = { display_name: "acme", locale: "ja", time_zone: "Asia/Tokyo", version: 1 };

  it("32 字の呼び名は受け、33 字は拒む。0 字は未設定として受ける", () => {
    expect(accepts("users.update", base)).toBe(true);
    expect(accepts("users.update", { ...base, display_name: "a".repeat(32) })).toBe(true);
    expect(accepts("users.update", { ...base, display_name: "a".repeat(33) })).toBe(false);
    expect(accepts("users.update", { ...base, display_name: "" })).toBe(true);
  });

  it("空の時刻帯・対応しない言語・IANA の名前の形でない値を拒む", () => {
    expect(accepts("users.update", { ...base, time_zone: "" })).toBe(false);
    expect(accepts("users.update", { ...base, time_zone: "JST" })).toBe(false);
    expect(accepts("users.update", { ...base, time_zone: "+09:00" })).toBe(false);
    expect(accepts("users.update", { ...base, locale: "fr" })).toBe(false);
    expect(accepts("users.update", { ...base, version: 0 })).toBe(false);
    expect(accepts("users.update", { ...base, extra: 1 })).toBe(false);
  });
});

describe("時刻帯の無い日時（#4 の受け入れ条件 25。I15）", () => {
  it("時刻帯の無い日時はスキーマの正本の検証で拒まれる。通るようにするとこのテストが落ちる", () => {
    const item = { idp: "github", subject: "acme-github", idempotency_key: UUID };
    expect(accepts("logins.delete", { ...item, bound_auth_time: "2026-01-02T03:04:05.000Z" })).toBe(true);
    expect(accepts("logins.delete", { ...item, bound_auth_time: "2026-01-02T03:04:05" })).toBe(false);
    expect(accepts("logins.delete", { ...item, bound_auth_time: "2026-01-02T03:04:05+09:00" })).toBe(false);
  });
});

describe("サインインの操作の形（#4）", () => {
  it("5 つの操作は形が決まり、sessions.create・login_links.create・logins.create は冪等キーのないアイテムを受けない", () => {
    for (const name of ["sessions.create", "sessions.delete", "users.update", "login_links.create", "logins.create"]) {
      expect(op(name).owner).toBe("#4");
      expect(op(name).examples?.normal?.length ?? 0).toBeGreaterThan(0);
    }
    expect(accepts("sessions.create", { idempotency_key: UUID })).toBe(true);
    expect(accepts("sessions.create", {})).toBe(false);
    // 「新しく始める」の印は真だけを受ける（#720）
    expect(accepts("sessions.create", { idempotency_key: UUID, start_new: true })).toBe(true);
    expect(accepts("sessions.create", { idempotency_key: UUID, start_new: false })).toBe(false);
    expect(accepts("sessions.delete", {})).toBe(true);
    expect(accepts("login_links.create", { idp: "github", idempotency_key: UUID })).toBe(true);
    expect(accepts("login_links.create", { idp: "gitlab", idempotency_key: UUID })).toBe(false);
    expect(accepts("login_links.create", { idp: "github" })).toBe(false);
  });

  it("logins.create は交換のアイテム（state・code）と確定のアイテム（state・confirm: true）を受ける", () => {
    const state = "01935b4e-7c2a-7d10-8f3e-00000000f0b1";
    expect(accepts("logins.create", { state, code: "acme-code", idempotency_key: UUID })).toBe(true);
    expect(accepts("logins.create", { state, confirm: true, idempotency_key: UUID })).toBe(true);
    expect(accepts("logins.create", { state, confirm: false, idempotency_key: UUID })).toBe(false);
    expect(accepts("logins.create", { state, code: "acme-code", confirm: true, idempotency_key: UUID })).toBe(false);
    expect(accepts("logins.create", { state, idempotency_key: UUID })).toBe(false);
    expect(op("logins.create").secretInput).toBe(true);
  });
});

describe("理由のコード（#4）", () => {
  const codes = (name: string) => op(name).reasons.map((r) => r.code);

  it("logins.delete は last_login を持つ", () => {
    expect(op("logins.delete").reasons).toContainEqual({ code: "last_login", status: 409, when: "always", ground: "irreversible" });
  });

  it("invitations.accept は 3 つ、invitations.delete は 2 つの招待の状態の理由を持つ", () => {
    expect(codes("invitations.accept")).toEqual(expect.arrayContaining(["invitation_accepted", "invitation_withdrawn", "invitation_expired"]));
    expect(codes("invitations.delete")).toEqual(expect.arrayContaining(["invitation_accepted", "invitation_withdrawn"]));
    expect(codes("invitations.delete")).not.toContain("invitation_expired");
    for (const r of [...op("invitations.accept").reasons, ...op("invitations.delete").reasons]) expect(r.status).toBe(409);
  });

  it("logins.create はつなぐ流れの理由 link_invalid・already_linked・account_unidentifiable を持つ", () => {
    expect(codes("logins.create")).toEqual(expect.arrayContaining(["link_invalid", "already_linked", "account_unidentifiable"]));
    expect(codes("login_links.create")).toContain("link_invalid");
  });

  it("last_owner はこの課題で足さず、席の 2 操作の既存の定義を使う", () => {
    expect(codes("seats.update")).toContain("last_owner");
    expect(codes("seats.delete")).toContain("last_owner");
    expect(codes("invitations.create")).not.toContain("last_owner");
  });
});

describe("招待のメールアドレス（#4）", () => {
  const item = { team_id: `team_${UUID}`, role: "member", idempotency_key: UUID };

  it("invitations.create の入力は前後の空白を除いて小文字へそろえ、空と 255 字以上を拒む", () => {
    const schema = op("invitations.create").item as z.ZodType;
    expect(schema.parse({ ...item, email: " Guest@Example.com " })).toMatchObject({ email: "guest@example.com" });
    expect(accepts("invitations.create", { ...item, email: "" })).toBe(false);
    expect(accepts("invitations.create", { ...item, email: `${"a".repeat(243)}@example.com` })).toBe(false);
  });
});
