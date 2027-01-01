import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineMarkCodec } from "@nd-factory/contracts/rows/local/change-marks";
import { dispatch } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { loginOf } from "./read-units-harness.ts";
import { human, INC, MCH, MEMBER, OWNER, PRJ, TEAM, world } from "./world.ts";

// サインアウトと席の削除が、済んだ後の次の要求から効くこと（docs/nd-factory/detail/cost.md の「変わったときの読み直し」、#3521）。
// 認証か認可の結果を要求をまたいで使い回すと落ちる

type World = ReturnType<typeof world>;

// 認証から通す 1 回の要求。読み手は、実行環境が使い回すのと同じに、要求をまたいで 1 つにする
const requester = (w: World, userId: typeof OWNER) => {
  const deps = { ...w.deps, auth: loginOf(w, userId) };
  return async (operation: string, item: object) => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: "header.claims.signature", items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return result.kind === "items" ? result.items[0] : result;
  };
};

describe("済んだ後の次の要求から断る", () => {
  it("サインアウトしたセッションの要求は、次から 401 session_ended", async () => {
    const send = requester(world(), OWNER);
    expect(await send("projects.get", { project_id: PRJ })).toMatchObject({ ok: true });
    expect(await send("sessions.delete", {})).toMatchObject({ ok: true });
    expect(await send("projects.get", { project_id: PRJ })).toEqual({ kind: "problem", status: 401, reason: "session_ended" });
  });

  it("サインアウトした人の要求には、次から変化の印を返さない", async () => {
    const w = world();
    w.table.seed("local", writeRow(machineMarkCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, machines: 3 }));
    const send = requester(w, OWNER);
    expect(await send("change_marks.get", { machine_id: MCH })).toMatchObject({ ok: true, item: { numbers: { machines: 3 } } });
    expect(await send("sessions.delete", {})).toMatchObject({ ok: true });
    expect(await send("change_marks.get", { machine_id: MCH })).toEqual({ kind: "problem", status: 401, reason: "session_ended" });
  });

  it("席を外した人の要求は、次から、チームのプロジェクトも承認の一覧も 404", async () => {
    const w = world();
    const send = requester(w, MEMBER);
    const asked = [["projects.get", { project_id: PRJ }], ["approvals.list", { project_ids: [PRJ], state: "waiting" }]] as const;
    for (const [operation, item] of asked) expect(await send(operation, item)).toMatchObject({ ok: true });
    expect(await w.read(human(OWNER), "seats.delete", { team_id: TEAM, user_id: MEMBER, version: 1 })).toMatchObject({ ok: true });
    for (const [operation, item] of asked) expect(await send(operation, item)).toMatchObject({ ok: false, status: 404 });
  });
});
