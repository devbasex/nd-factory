import { PURGE_PENDING, teamPurgeMarkCodec } from "@nd-factory/contracts/rows/local";
import { cond, deleteIfVersion, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { TeamModuleDeps } from "./index.ts";
import { failed, ownersRemainAfter } from "./rules.ts";
import { pickKeeperSeat } from "./seats.ts";
import { ownerSeatUnchanged, readTeamSeats, requireOwner, type SeatRead } from "./seats-of.ts";
import { humanId, readTeam } from "./teams.ts";

// チームを消す（teams.delete。docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。
// 1 つのトランザクションで、チームの行と席を消し、チームの削除待ちの行を書く。招待・月の使った量・GitHub の導入などの残りの行は、
// 定期ジョブ（purgeTeam）が消す。割り当てたプロジェクトが残る間は断る（先にアーカイブするか移す）

// 割り当てたプロジェクトの数を数える関数（プロジェクトのモジュールの createProjectsOfTeams。modules/teams は modules/projects を読まないので、api-fn の配線が渡す）
export type ProjectsOfTeam = (db: Db, teamId: Id<"team">) => Promise<number>;

// 1 回の書き込みで消す席の上限。超えた分の席は定期ジョブが消す（チームの行が無い席は、どの読み出しにも載らない）
export const TEAM_DELETE_MAX_SEATS = 80;

type DeleteItem = { readonly team_id: Id<"team">; readonly version: number };

const seatDelete = (seat: SeatRead, extra?: ReturnType<typeof cond.eq>): TransactItem =>
  deleteIfVersion({
    table: "teams",
    key: { pk: String(seat.raw["pk"]), sk: String(seat.raw["sk"]) },
    expect: { version: seat.stored.version, incarnation: seat.stored.incarnation },
    ...(extra === undefined ? {} : { extra }),
    onConflict: "rebuild",
  });

// 読む → 持ち主の判定 → 版の照合 → 割り当てたプロジェクト。呼び出し元の席は、持ち主のままであることを条件に消す
export const teamsDeleteHandler =
  (deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as DeleteItem;
    const requester = humanId(ctx);
    const team = await readTeam(ctx.db, item.team_id);
    if (team === null) return { result: failed(404, "not_found"), writes: [] };
    const seats = await readTeamSeats(ctx.db, item.team_id);
    const owner = requireOwner(seats.find((s) => s.row.user_id === requester) ?? null);
    if (!owner.ok) return owner.refused;
    if (team.row.version !== item.version) return { result: failed(409, "version_mismatch"), writes: [] };
    if (deps.projectsOf === undefined) throw new Error("プロジェクトを数える関数が配線されていない");
    if ((await deps.projectsOf(ctx.db, item.team_id)) > 0) {
      deps.log?.info("チームの削除を断った", { result: "rejected", reason: "team_has_projects" });
      return { result: failed(409, "team_has_projects"), writes: [] };
    }
    const others = seats.filter((s) => s !== owner.seat).slice(0, TEAM_DELETE_MAX_SEATS - 1);
    const writes: TransactItem[] = [
      deleteIfVersion({
        table: "teams",
        key: { pk: String(team.raw["pk"]), sk: String(team.raw["sk"]) },
        expect: { version: team.stored.version, incarnation: team.stored.incarnation },
        onConflict: "version_mismatch",
      }),
      seatDelete(owner.seat, cond.eq("role", "owner")),
      ...others.map((s) => seatDelete(s)),
      putIfAbsent({ table: "local", item: rowToCreate(teamPurgeMarkCodec, { team_id: item.team_id, requested_at: ctx.clock.iso(), purge_pending: PURGE_PENDING }), onConflict: "state_mismatch" }),
    ];
    deps.log?.info("チームの削除を進めた", { result: "deleted", seats: seats.length });
    return { result: { ok: true, item: { team_id: item.team_id } }, writes };
  };

// ---- 退会で席を外す ----

// 利用者が席を持つチーム。gone は消したチーム（チームの行が無く、残りの席を定期ジョブが消す）で、持ち主の数を照らさない
type SeatedTeam = { readonly seats: readonly SeatRead[]; readonly gone: boolean };

// 利用者が席を持つチームを、席の索引（結果整合）の候補から引き、チームの席を強い整合で読み直す。席が今も無いチームは除く
async function seatedTeams(db: Db, userId: Id<"usr">): Promise<SeatedTeam[]> {
  const teams: SeatedTeam[] = [];
  const seen = new Set<string>();
  let startKey = null;
  do {
    const page = await db.queryIndex("teams", "user-seats", { partition: { column: "user_id", value: userId } }, { startKey });
    for (const candidate of page.items) {
      const teamId = candidate["team_id"];
      if (typeof teamId !== "string" || seen.has(teamId)) continue;
      seen.add(teamId);
      const seats = await readTeamSeats(db, teamId as Id<"team">);
      if (seats.some((s) => s.row.user_id === userId)) teams.push({ seats, gone: (await readTeam(db, teamId as Id<"team">)) === null });
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return teams;
}

// 1 つのチームの席を外す件。持ち主の席を外すときは、残る持ち主の席が変わっていないことも照らす（「持ち主を 0 人にしない」）。持ち主が残らなければ null
function seatWrites({ seats, gone }: SeatedTeam, userId: Id<"usr">): TransactItem[] | null {
  const own = seats.find((s) => s.row.user_id === userId);
  if (own === undefined) return [];
  if (gone) return [seatDelete(own)];
  if (!ownersRemainAfter(seats.map((s) => s.row), { kind: "delete", userId })) return null;
  if (own.row.role !== "owner") return [seatDelete(own)];
  const keeper = pickKeeperSeat(seats, userId);
  return keeper === undefined ? null : [seatDelete(own), ownerSeatUnchanged(keeper)];
}

/**
 * 退会（users.delete）で、利用者の席をすべて外す件を組む。ほかに持ち主のいないチームが 1 つでもあれば "last_owner"。
 * 書き込みは返すだけで、確定は退会のトランザクションが行う。api-fn の配線が利用者のモジュールへ渡す
 */
export async function releaseSeatsOf(db: Db, userId: Id<"usr">): Promise<readonly TransactItem[] | "last_owner"> {
  const writes: TransactItem[] = [];
  for (const team of await seatedTeams(db, userId)) {
    const items = seatWrites(team, userId);
    if (items === null) return "last_owner";
    writes.push(...items);
  }
  return writes;
}
