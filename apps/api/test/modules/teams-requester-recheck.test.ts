import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { invitationCodec, seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectKey, type CognitoSubjectRow } from "@nd-factory/contracts/rows/users";
import type { AuthSetup } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";

// 認可を通した後、確定の前に呼び出し元 A の席が変わる場面（#363）。dispatch（認可・組み直し）と本物のチームのハンドラーを、偽の表の上でつなぐ

const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as Id<"team">;
const INVITATION = "inv_01890a5d-ac96-774b-bcce-000000000001" as Id<"inv">;
const usr = (n: number) => `usr_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as Id<"usr">;
const [A, B, C, D] = [usr(1), usr(2), usr(3), usr(4)] as const;
const IDEMPOTENCY_KEY = "0193a1b2-0000-7000-8000-000000000001";

// 持ち主 A・B・C とメンバー D のチームと、取り下げられる招待が 1 つ
function world() {
  const table = fakeTable();
  const common = { schema_version: 1, version: 1, incarnation: INC } as const;
  table.seed("teams", writeRow(teamCodec, { ...common, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  table.seed("teams", writeRow(invitationCodec, { ...common, invitation_id: INVITATION, team_id: TEAM, email: "guest@example.com", role: "member", created_by: B, created_at: AT, expires_at: "2026-12-20T00:00:00.000Z" }));
  const users = [A, B, C, D];
  for (const userId of users) {
    table.seed("teams", writeRow(seatCodec, { ...common, team_id: TEAM, user_id: userId, role: userId === D ? "member" : "owner", added_at: AT }));
    // 要求元の照らし（dispatch）が見る対応の行
    table.seed("users", { ...cognitoSubjectKey({ cognito_sub: `sub-${userId}` } as CognitoSubjectRow), user_id: userId, bound_auth_time: AT });
  }
  table.setIndex("teams", "user-seats", users.map((user_id) => ({ sk: `SEAT#${user_id}`, user_id, team_id: TEAM })));

  // teams の表への次の確定の直前に 1 回だけ差し込む処理
  let beforeCommit: (() => Promise<unknown>) | null = null;
  const db: Db = {
    ...table.db,
    async transactWrite(items) {
      const hook = beforeCommit;
      if (hook !== null && items.some((i) => i.table === "teams")) {
        beforeCommit = null;
        await hook();
      }
      return table.db.transactWrite(items);
    },
  };
  const clock = createClock(() => Date.parse("2026-12-10T03:04:05.000Z"));
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createTeamHandlers({ clock }),
    scope: createApiScope(db),
    auth: {} as AuthSetup, // 主体を渡すので認証は通らない
    db,
    clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => undefined),
  };
  const call = async (userId: Id<"usr">, operation: string, item: unknown): Promise<unknown> => {
    const principal = { kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: `jti-${userId}`, boundAuthTime: AT, authTime: 1 } as const;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return result.kind === "items" ? result.items[0] : result;
  };
  const teamRows = () => table.rows("teams");
  return { call, teamRows, raceWith: (hook: () => Promise<unknown>) => (beforeCommit = hook) };
}

const seat = (user_id: Id<"usr">, extra: object = {}) => ({ team_id: TEAM, user_id, version: 1, ...extra });
const OPERATION_CASES: [string, string, object][] = [
  ["持ち主を外す", "seats.delete", seat(C)],
  ["メンバーを外す", "seats.delete", seat(D)],
  ["持ち主をメンバーにする", "seats.update", seat(C, { role: "member" })],
  ["メンバーを持ち主にする", "seats.update", seat(D, { role: "owner" })],
  ["招待を作る", "invitations.create", { team_id: TEAM, email: "new@example.com", role: "owner", idempotency_key: IDEMPOTENCY_KEY }],
  ["招待を取り下げる", "invitations.delete", { team_id: TEAM, invitation_id: INVITATION }],
];

describe.each(OPERATION_CASES)("呼び出し元の席が確定の前に変わる: %s（%s）", (_label, operation, item) => {
  it.each([
    ["メンバーに下げられたら 403 role_insufficient", "seats.update", seat(A, { role: "member" }), { ok: false, status: 403, reason: "role_insufficient" }],
    ["外されたら 404 not_found", "seats.delete", seat(A), { ok: false, status: 404, reason: "not_found" }],
  ])("%s で、A の変更は何も確定しない", async (_name, raceOperation, raceItem, refused) => {
    const w = world();
    let afterRace: unknown = null;
    w.raceWith(async () => {
      expect(await w.call(B, raceOperation, raceItem)).toMatchObject({ ok: true });
      afterRace = w.teamRows();
    });
    expect(await w.call(A, operation, item)).toEqual(refused);
    expect(afterRace).not.toBeNull();
    expect(w.teamRows()).toEqual(afterRace);
  });

  it("呼び出し元が持ち主のままなら、ほかの席の変更と重なっても組み直して確定する", async () => {
    const w = world();
    w.raceWith(() => w.call(B, "seats.update", seat(B, { role: "member" })));
    expect(await w.call(A, operation, item)).toMatchObject({ ok: true });
  });
});
