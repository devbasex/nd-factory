import { readRow, rowReplaceOf } from "@nd-factory/contracts/row-codec";
import { type SeatRow, type TeamRow, seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { putIfAbsent, replaceIfVersion, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { selfIdOf } from "@nd-factory/core/auth";
import type { Db, Row } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { failed, pageOf } from "./rules.ts";
import { createSeatsOf, seatOf } from "./seats-of.ts";
import type { TeamModuleDeps } from "./index.ts";

// チームの 4 操作: teams.list・teams.get・teams.create・teams.update

// 新しいチームの初期値。料金プランは上限なしの 1 行。廃した実行の場所と推論の列は、前の版へ戻せるよう前の版の既定の値を書く（rows/teams.ts）
const NEW_TEAM_DEFAULTS = { plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed" } as const;

const teamKeyOf = (teamId: string) => ({ pk: `TEAM#${teamId}`, sk: "TEAM" });

// チームの行を強い整合で読む。無ければ null。形が合わない行は投げる（要求全体の 503）
export async function readTeam(db: Db, teamId: Id<"team">) {
  const raw = await db.get("teams", teamKeyOf(teamId), true);
  if (raw === null) return null;
  const read = readRow(teamCodec, raw);
  if (!read.ok) throw new Error(`チームの行の形が合わない: ${read.reason}`);
  return { row: read.row, raw, stored: read.stored };
}

// 1 人だけのチームか（I37）。印は作るときにだけ付き、後から変わらない
export const isSolo = async (db: Db, teamId: Id<"team">): Promise<boolean> => (await readTeam(db, teamId))?.row.solo === true;

const soloOf = ({ solo }: Pick<TeamRow, "solo">) => (solo === true ? { solo } : {});

const detailOf = (row: TeamRow) => ({ team_id: row.team_id, name: row.name, version: row.version, created_at: row.created_at, ...soloOf(row), ...(row.child_mode === true ? { child_mode: row.child_mode } : {}) });

type ListItem = { readonly limit?: number; readonly cursor?: string };
type GetItem = { readonly team_id: Id<"team"> };
type CreateItem = { readonly name: string; readonly solo?: true };
type UpdateItem = { readonly team_id: Id<"team">; readonly name: string; readonly version: number };

// 本人のログインの利用者。ミッションの証明に閉じる操作（招待・チームの削除）が使う
export function humanId(ctx: Parameters<Handler>[1]): Id<"usr"> {
  if (ctx.principal.kind !== "human") throw new Error("人の主体だけが呼べる操作");
  return ctx.principal.userId;
}

// 席を持つチームだけを返す。席の無いチームは載せない
export const teamsListHandler =
  (_deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ListItem;
    const seats = await createSeatsOf(ctx.db)(selfIdOf(ctx.principal));
    const rows: { team_id: Id<"team">; name: string; my_role: SeatRow["role"]; solo?: true }[] = [];
    for (const seat of seats) {
      const team = await readTeam(ctx.db, seat.teamId);
      if (team !== null) rows.push({ team_id: team.row.team_id as Id<"team">, name: team.row.name, my_role: seat.role, ...soloOf(team.row) });
    }
    const page = pageOf(rows, (r) => r.team_id, item);
    return { result: { ok: true, items: page.items, next_cursor: page.next_cursor }, writes: [] };
  };

// 席が無い、またはチームが無いときは 404 not_found（見えないものと無いものは同じ応答）
export const teamsGetHandler =
  (_deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const { team_id } = raw as GetItem;
    if ((await seatOf(ctx.db, team_id, selfIdOf(ctx.principal))) === null) return { result: failed(404, "not_found"), writes: [] };
    const team = await readTeam(ctx.db, team_id);
    if (team === null) return { result: failed(404, "not_found"), writes: [] };
    return { result: { ok: true, item: detailOf(team.row) }, writes: [] };
  };

// チームの行と、作った人の持ち主の席を 1 つのトランザクションで書く
export const teamsCreateHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const { name, ...item } = raw as CreateItem;
    const userId = selfIdOf(ctx.principal);
    const teamId = newId("team", deps.clock);
    const now = deps.clock.iso();
    const team = putIfAbsent({
      table: "teams",
      item: rowToCreate(teamCodec, { team_id: teamId, name, ...NEW_TEAM_DEFAULTS, ...soloOf(item), created_at: now, version: 1 }),
      onConflict: "state_mismatch",
    });
    const seat = putIfAbsent({
      table: "teams",
      item: rowToCreate(seatCodec, { team_id: teamId, user_id: userId, role: "owner", added_at: now, version: 1 }),
      onConflict: "state_mismatch",
    });
    return { result: { ok: true, item: { team_id: teamId } }, writes: [team, seat] };
  };

// 読んだチームの行を、読んだ version を条件に next へ書き換える件
export const teamReplace = (team: NonNullable<Awaited<ReturnType<typeof readTeam>>>, next: TeamRow): TransactItem =>
  replaceIfVersion({
    table: "teams",
    item: rowReplaceOf(teamCodec, team.raw, next) as Row,
    version: team.row.version,
    incarnation: team.row.incarnation,
    expect: { version: team.stored.version, incarnation: team.stored.incarnation },
    onConflict: "version_mismatch",
  });

// 持ち主だけが（認可が判定する）名前を、読んだ version を条件に変える
export const teamsUpdateHandler =
  (_deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as UpdateItem;
    const team = await readTeam(ctx.db, item.team_id);
    if (team === null) return { result: failed(404, "not_found"), writes: [] };
    if (team.row.version !== item.version) return { result: failed(409, "version_mismatch"), writes: [] };
    const write = teamReplace(team, { ...team.row, name: item.name });
    return { result: { ok: true, item: { team_id: item.team_id, version: team.row.version + 1 } }, writes: [write] };
  };
