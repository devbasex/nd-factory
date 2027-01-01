import { writeRow } from "@nd-factory/contracts/row-codec";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { invitationCodec, seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { purgeDeletedTeams, purgeTeam, type ScheduledDeps } from "../../src/entries/scheduled-fn.ts";
import { createProjectsOfTeams } from "../../src/modules/projects/rows.ts";
import { TEAM_DELETE_MAX_SEATS } from "../../src/modules/teams/delete.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { seedKidsRows } from "./kids-rows.ts";

// チームを消す（teams.delete。#131）。ハンドラーと偽の表で、消すもの・断る条件と、定期ジョブが残りの行を消し終えることを確かめる。値は作り物だけ

const NOW = Date.parse("2026-12-18T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const clock = createClock(() => NOW);
const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;
const TEAM = id("team", 1) as Id<"team">;
const OWNER = id("usr", 1) as Id<"usr">;
const MEMBER = id("usr", 2) as Id<"usr">;
const meta = { schema_version: 1 as const, incarnation: INC };

// api-fn と同じく、割り当てたプロジェクトをプロジェクトのモジュールで数える
const handlers = createTeamHandlers({ clock, projectsOf: async (db, teamId) => (await createProjectsOfTeams(db)([teamId])).length });
const ctxOf = (table: FakeTable, userId: Id<"usr">): HandlerContext =>
  ({
    principal: { kind: "human", userId, cognitoSub: "acme-sub", sessionId: "acme-jti", boundAuthTime: AT, authTime: 1 },
    authz: { decision: "allow", projectId: null, role: null },
    clock,
    db: table.db,
    sessionRevokedAt: null,
    checkRequester: (async () => true) as unknown as HandlerContext["checkRequester"],
    attemptId: "attempt",
  }) as unknown as HandlerContext;
const call = (table: FakeTable, userId: Id<"usr">, version = 1) => (handlers["teams.delete"] as Handler)({ team_id: TEAM, version }, ctxOf(table, userId));
const commit = (table: FakeTable, writes: readonly TransactItem[]) => writeAtomically(table.db, writes);

function seedTeam(table: FakeTable, members = 1): void {
  table.seed("teams", writeRow(teamCodec, { ...meta, version: 1, team_id: TEAM, name: "acme", plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  table.seed("teams", writeRow(seatCodec, { ...meta, version: 1, team_id: TEAM, user_id: OWNER, role: "owner", added_at: AT }));
  for (let n = 0; n < members; n += 1) table.seed("teams", writeRow(seatCodec, { ...meta, version: 1, team_id: TEAM, user_id: id("usr", 2 + n), role: "member", added_at: AT }));
  table.seed(
    "teams",
    writeRow(invitationCodec, { ...meta, version: 1, invitation_id: id("inv", 1), team_id: TEAM, email: "guest@example.com", role: "member", created_by: OWNER, created_at: AT, expires_at: AT }),
  );
  table.seed("teams", { pk: `TEAM#${TEAM}`, sk: "USAGE#2026-12", schema_version: 1 });
  table.seed("secrets", { pk: `HOLDER#${TEAM}`, sk: "SECRET#sec_1", schema_version: 1 });
  table.setIndex("projects", "team-projects", []);
}

function seedProject(table: FakeTable): void {
  table.seed(
    "projects",
    writeRow(projectCodec, {
      ...meta,
      version: 1,
      project_id: id("prj", 1),
      name: "acme-web",
      current_team_id: TEAM,
      current_assign_id: "6f1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a51",
      running_sprints: 0,
      gh_token_generation: 0,
      created_at: AT,
    }),
  );
  table.setIndex("projects", "team-projects", [{ current_team_id: TEAM, project_id: id("prj", 1) }]);
}

// スパースインデックス purge-pending は、本体のフラグの行から鍵と射影の列だけで作る
function withIndex(table: FakeTable): Db {
  return {
    ...table.db,
    async queryIndex(tbl, index, keyCond, opts) {
      if (index === "purge-pending") table.setIndex(tbl, index, table.rows(tbl).filter((row) => row["purge_pending"] !== undefined).map((row) => ({ pk: row["pk"], sk: row["sk"], purge_pending: row["purge_pending"] })));
      return table.db.queryIndex(tbl, index, keyCond, opts);
    },
  };
}

function scheduledDeps(table: FakeTable, remainingMs = () => 60_000): ScheduledDeps {
  return {
    db: withIndex(table),
    clock,
    log: createLogger({ request_id: "scheduled", fn: "scheduled-fn", endpoint: "scheduled" }, () => {}),
    remainingMs,
    buildRetire: () => [],
    closeApprovals: async () => {},
    noticeSilentMachines: async () => {},
    noticeSilentFronts: async () => {},
    settleTransfers: async () => {},
    purgeMovedSecrets: async () => {},
    closeConnection: async () => {},
    closeEditors: async () => {},
    removeCarries: async () => {},
    purgeLeftConsultations: async () => {},
    purgeExpiredCarries: async () => {},
  };
}

const teamRows = (table: FakeTable) => table.rows("teams").filter((r) => r["pk"] === `TEAM#${TEAM}`);

describe("teams.delete（チームを消す。#131）", () => {
  it("持ち主が消すと、チームの行と全員の席を消し、チームの削除待ちの行を書く。招待と月の使った量は定期ジョブまで残る", async () => {
    const table = fakeTable();
    seedTeam(table);
    const out = await call(table, OWNER);
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM } });
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toBeUndefined();
    expect(teamRows(table).filter((r) => String(r["sk"]).startsWith("SEAT#"))).toEqual([]);
    expect(teamRows(table).map((r) => r["sk"]).sort()).toEqual([`INVITE#${id("inv", 1)}`, "USAGE#2026-12"]);
    expect(table.row("local", { pk: `TEAM#${TEAM}`, sk: "PURGE_TEAM" })).toMatchObject({ team_id: TEAM, requested_at: new Date(NOW).toISOString(), purge_pending: "1" });
  });

  it("定期ジョブが、消したチームの区切りの残りの行（招待・月の使った量・チームのシークレット）と削除待ちの行を消す", async () => {
    const table = fakeTable();
    seedTeam(table);
    expect(await commit(table, (await call(table, OWNER)).writes)).toEqual({ ok: true });
    expect(await purgeDeletedTeams(scheduledDeps(table))).toEqual({ pulled: 1, done: 1, left: 0, overdue: 0 });
    expect(teamRows(table)).toEqual([]);
    expect(table.rows("secrets")).toEqual([]);
    expect(table.row("local", { pk: `TEAM#${TEAM}`, sk: "PURGE_TEAM" })).toBeUndefined();
  });

  it("前の版が書いたチャイルドモードの印・子ども・同意の行が残るチームも消せて、定期ジョブがその行も消す", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedKidsRows(table, TEAM, OWNER);
    const out = await call(table, OWNER);
    expect(out.result).toEqual({ ok: true, item: { team_id: TEAM } });
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(await purgeDeletedTeams(scheduledDeps(table))).toMatchObject({ done: 1, left: 0 });
    expect(teamRows(table)).toEqual([]);
  });

  it("残り時間が足りなければ削除待ちの行を残して partial、次の回が消し終える", async () => {
    const table = fakeTable();
    seedTeam(table);
    expect(await commit(table, (await call(table, OWNER)).writes)).toEqual({ ok: true });
    expect(await purgeTeam(scheduledDeps(table), TEAM, () => 1_000)).toBe("partial");
    expect(table.row("local", { pk: `TEAM#${TEAM}`, sk: "PURGE_TEAM" })).toBeDefined();
    expect(await purgeTeam(scheduledDeps(table), TEAM, () => 60_000)).toBe("done");
    expect(teamRows(table)).toEqual([]);
  });

  it("割り当てたプロジェクトが残る間は 409 team_has_projects で断り、何も書かない", async () => {
    const table = fakeTable();
    seedTeam(table);
    seedProject(table);
    expect(await call(table, OWNER)).toEqual({ result: { ok: false, status: 409, reason: "team_has_projects" }, writes: [] });
  });

  it("メンバーは 403 role_insufficient、席が無ければ 404、読んだ版が違えば 409 version_mismatch", async () => {
    const table = fakeTable();
    seedTeam(table);
    expect((await call(table, MEMBER)).result).toEqual({ ok: false, status: 403, reason: "role_insufficient" });
    expect((await call(table, id("usr", 9) as Id<"usr">)).result).toEqual({ ok: false, status: 404, reason: "not_found" });
    expect((await call(table, OWNER, 2)).result).toEqual({ ok: false, status: 409, reason: "version_mismatch" });
  });

  it("読んだ後に呼び出し元が持ち主でなくなれば確定しない（持ち主でない人がチームを消さない）", async () => {
    const table = fakeTable();
    seedTeam(table);
    const out = await call(table, OWNER);
    table.seed("teams", writeRow(seatCodec, { ...meta, version: 1, team_id: TEAM, user_id: OWNER, role: "member", added_at: AT }));
    expect((await commit(table, out.writes)).ok).toBe(false);
    expect(table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })).toBeDefined();
  });

  it("1 回の書き込みで消す席は上限までで、残りの席は定期ジョブが消す", async () => {
    const table = fakeTable();
    seedTeam(table, TEAM_DELETE_MAX_SEATS + 5);
    const out = await call(table, OWNER);
    expect(out.writes.filter((w) => w.op === "delete" && String(w.key.sk).startsWith("SEAT#"))).toHaveLength(TEAM_DELETE_MAX_SEATS);
    expect(await commit(table, out.writes)).toEqual({ ok: true });
    expect(await purgeTeam(scheduledDeps(table), TEAM, () => 60_000)).toBe("done");
    expect(teamRows(table)).toEqual([]);
  });
});
