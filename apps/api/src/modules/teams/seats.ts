import { readRow } from "@nd-factory/contracts/row-codec";
import { teamCodec, seatCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { checkIfVersion, cond, deleteIfVersion, replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed, ownersRemainAfter, pageOf, type SeatChange } from "./rules.ts";
import { humanId, readTeam } from "./teams.ts";
import { readTeamSeats, type SeatRead } from "./seats-of.ts";
import type { TeamModuleDeps } from "./index.ts";

// 席の 3 操作: seats.list・seats.update・seats.delete

type ListItem = { readonly team_id: Id<"team">; readonly limit?: number; readonly cursor?: string };
type ChangeItem = { readonly team_id: Id<"team">; readonly user_id: Id<"usr">; readonly version: number; readonly role?: "owner" | "member" };

async function displayNameOf(db: Db, userId: Id<"usr">): Promise<string> {
  const raw = await db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true);
  if (raw === null) return "";
  const read = readRow(userCodec, raw);
  return read.ok ? read.row.display_name : "";
}

export const seatsListHandler =
  (_deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ListItem;
    const seats = await readTeamSeats(ctx.db, item.team_id);
    const page = pageOf(seats, (s) => s.row.user_id, item);
    const items = [];
    for (const { row } of page.items) {
      items.push({ user_id: row.user_id, display_name: await displayNameOf(ctx.db, row.user_id as Id<"usr">), role: row.role, added_at: row.added_at, version: row.version });
    }
    return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
  };

// 席の行の identity（version と incarnation）が読んだときのままであること。書かない照らし（check）に使う
function seatUnchanged(seat: SeatRead): TransactItem {
  return checkIfVersion({
    table: "teams",
    key: { pk: seat.raw["pk"] as string, sk: seat.raw["sk"] as string },
    expect: { version: seat.stored.version, incarnation: seat.stored.incarnation },
    extra: cond.eq("role", "owner"),
    onConflict: "rebuild",
  });
}

// 残す持ち主の席を選ぶ。対象の席を除いた持ち主のうち、リクエストした人の席があればその席、
// なければ利用者の ID が最も小さい席。持ち主が残らなければ undefined
function pickKeeperSeat(seats: readonly SeatRead[], targetUserId: Id<"usr">, requester: Id<"usr">): SeatRead | undefined {
  const others = seats.filter((s) => s.row.user_id !== targetUserId && s.row.role === "owner");
  return others.find((s) => s.row.user_id === requester) ?? [...others].sort((a, b) => (a.row.user_id < b.row.user_id ? -1 : 1))[0];
}

// 席の変更・削除の共通の手順。読む → 版の照合 → 持ち主の判定 → 3 件（席・チームの行・残る持ち主の席の照らし）
async function changeSeat(item: ChangeItem, requester: Id<"usr">, db: Db, kind: "role" | "delete"): ReturnType<Handler> {
  const team = await readTeam(db, item.team_id);
  if (team === null) return { result: failed(404, "not_found"), writes: [] };
  const seats = await readTeamSeats(db, item.team_id);
  const target = seats.find((s) => s.row.user_id === item.user_id);
  if (target === undefined) return { result: failed(404, "not_found"), writes: [] };
  // 版の照合を、持ち主の人数の判定より先に行う
  if (target.row.version !== item.version) return { result: failed(409, "version_mismatch"), writes: [] };
  const change: SeatChange = kind === "role" ? { kind, userId: item.user_id, role: item.role as "owner" | "member" } : { kind, userId: item.user_id };
  if (!ownersRemainAfter(seats.map((s) => s.row), change)) return { result: failed(409, "last_owner"), writes: [] };

  const seatWrite =
    kind === "role"
      ? replaceRead({ table: "teams", codec: seatCodec, read: target, next: { ...target.row, role: change.role as "owner" | "member" }, onConflict: "version_mismatch" })
      : deleteIfVersion({ table: "teams", key: { pk: target.raw["pk"] as string, sk: target.raw["sk"] as string }, expect: { version: target.stored.version, incarnation: target.stored.incarnation }, onConflict: "version_mismatch" });
  // チームの行の version を 1 上げる。並んだ席の変更はここで取り合い、負けた方は組み直す
  const teamWrite = replaceRead({ table: "teams", codec: teamCodec, read: team, next: team.row, onConflict: "rebuild" });
  const writes: TransactItem[] = [seatWrite, teamWrite];

  // 新しい役割を持ち主にする変更は、対象の席そのものが持ち主として残るので、残る持ち主の照らしを入れない
  if (!(kind === "role" && change.role === "owner")) {
    const keeper = pickKeeperSeat(seats, item.user_id, requester);
    if (keeper === undefined) return { result: failed(409, "last_owner"), writes: [] };
    writes.push(seatUnchanged(keeper));
  }
  const result = kind === "role" ? { ok: true as const, item: { user_id: item.user_id, version: target.row.version + 1 } } : { ok: true as const, item: { user_id: item.user_id } };
  return { result, writes };
}

export const seatsUpdateHandler =
  (_deps: TeamModuleDeps): Handler =>
  (raw, ctx) =>
    changeSeat(raw as ChangeItem, humanId(ctx), ctx.db, "role");

export const seatsDeleteHandler =
  (_deps: TeamModuleDeps): Handler =>
  (raw, ctx) =>
    changeSeat(raw as ChangeItem, humanId(ctx), ctx.db, "delete");
