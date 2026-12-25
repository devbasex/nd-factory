import { readRow } from "@nd-factory/contracts/row-codec";
import { teamCodec, seatCodec } from "@nd-factory/contracts/rows/teams";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { deleteIfVersion, replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import { isSelf, selfIdOf } from "@nd-factory/core/auth";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed, ownersRemainAfter, pageOf, type SeatChange } from "./rules.ts";
import { loginsOf } from "./invitations.ts";
import { readTeam } from "./teams.ts";
import { ownerSeatUnchanged, readTeamSeats, requireOwner, type SeatRead } from "./seats-of.ts";
import type { TeamModuleDeps } from "./index.ts";

// 席の 4 操作: seats.list・seats.update・seats.delete・seats.leave

type ListItem = { readonly team_id: Id<"team">; readonly limit?: number; readonly cursor?: string };
type ChangeItem = { readonly team_id: Id<"team">; readonly user_id: Id<"usr">; readonly version: number; readonly role?: "owner" | "member" };

export async function displayNameOf(db: Db, userId: Id<"usr">): Promise<string> {
  const raw = await db.get("users", { pk: `USER#${userId}`, sk: "USER" }, true);
  if (raw === null) return "";
  const read = readRow(userCodec, raw);
  return read.ok ? read.row.display_name : "";
}

// サインインのアカウントの表示。表示を持つ最初のログインの値で、どのログインも持たなければ undefined
const accountLabelOf = async (db: Db, userId: Id<"usr">): Promise<string | undefined> => (await loginsOf(db, userId)).find((l) => l.accountLabel !== undefined)?.accountLabel;

// アカウントの表示は、持ち主本人（ミッションの証明を含む）が読むときだけ、呼び名の無い席に入れる。メンバーと委任（AI）には返さない
export const seatsListHandler =
  (_deps: TeamModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ListItem;
    const seats = await readTeamSeats(ctx.db, item.team_id);
    const { principal } = ctx;
    const byOwner = isSelf(principal) && seats.some((s) => s.row.user_id === principal.userId && s.row.role === "owner");
    const page = pageOf(seats, (s) => s.row.user_id, item);
    const items = [];
    for (const { row } of page.items) {
      const userId = row.user_id as Id<"usr">;
      const displayName = await displayNameOf(ctx.db, userId);
      const accountLabel = byOwner && displayName === "" ? await accountLabelOf(ctx.db, userId) : undefined;
      items.push({ user_id: userId, display_name: displayName, ...(accountLabel === undefined ? {} : { account_label: accountLabel }), role: row.role, added_at: row.added_at, version: row.version });
    }
    return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
  };

// 自分の席を変えるときに残す持ち主の席。ほかの持ち主のうち、利用者の ID が最も小さい席。持ち主が残らなければ undefined
export function pickKeeperSeat(seats: readonly SeatRead[], targetUserId: Id<"usr">): SeatRead | undefined {
  const others = seats.filter((s) => s.row.user_id !== targetUserId && s.row.role === "owner");
  return others.sort((a, b) => (a.row.user_id < b.row.user_id ? -1 : 1))[0];
}

// 席の変更・削除の共通の手順。読む → 呼び出し元の判定 → 版の照合 → 持ち主の判定 → 3 件まで（席・チームの行・持ち主の席の照らし）
async function changeSeat(item: ChangeItem, requester: Id<"usr">, db: Db, kind: "role" | "delete"): ReturnType<Handler> {
  const team = await readTeam(db, item.team_id);
  if (team === null) return { result: failed(404, "not_found"), writes: [] };
  const seats = await readTeamSeats(db, item.team_id);
  const owner = requireOwner(seats.find((s) => s.row.user_id === requester) ?? null);
  if (!owner.ok) return owner.refused;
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

  if (item.user_id !== requester) {
    // 呼び出し元が持ち主のままであること。残る持ち主の照らしも兼ねる
    writes.push(ownerSeatUnchanged(owner.seat));
  } else if (!(kind === "role" && change.role === "owner")) {
    // 自分の席を変えるときは、席の書き込みの版の条件が呼び出し元の照らしを兼ねるので、残る持ち主だけを照らす。
    // 持ち主のままにする変更は、その席が持ち主として残るので照らしを足さない
    const keeper = pickKeeperSeat(seats, item.user_id);
    if (keeper === undefined) return { result: failed(409, "last_owner"), writes: [] };
    writes.push(ownerSeatUnchanged(keeper));
  }
  const result = kind === "role" ? { ok: true as const, item: { user_id: item.user_id, version: target.row.version + 1 } } : { ok: true as const, item: { user_id: item.user_id } };
  return { result, writes };
}

export const seatsUpdateHandler =
  (_deps: TeamModuleDeps): Handler =>
  (raw, ctx) =>
    changeSeat(raw as ChangeItem, selfIdOf(ctx.principal), ctx.db, "role");

export const seatsDeleteHandler =
  (_deps: TeamModuleDeps): Handler =>
  (raw, ctx) =>
    changeSeat(raw as ChangeItem, selfIdOf(ctx.principal), ctx.db, "delete");

// 自分の席を外す（チームから抜ける）。役割を問わず本人が呼べる。持ち主が抜けるときは、ほかの持ち主が残ることを照らし、
// 残らなければ 409 last_owner で断る。席が無ければ 404（認可と同じ断り方）
async function leaveTeam(teamId: Id<"team">, requester: Id<"usr">, db: Db): ReturnType<Handler> {
  const team = await readTeam(db, teamId);
  if (team === null) return { result: failed(404, "not_found"), writes: [] };
  const seats = await readTeamSeats(db, teamId);
  const own = seats.find((s) => s.row.user_id === requester);
  if (own === undefined) return { result: failed(404, "not_found"), writes: [] };
  if (!ownersRemainAfter(seats.map((s) => s.row), { kind: "delete", userId: requester })) return { result: failed(409, "last_owner"), writes: [] };
  const writes: TransactItem[] = [
    deleteIfVersion({ table: "teams", key: { pk: own.raw["pk"] as string, sk: own.raw["sk"] as string }, expect: { version: own.stored.version, incarnation: own.stored.incarnation }, onConflict: "rebuild" }),
    replaceRead({ table: "teams", codec: teamCodec, read: team, next: team.row, onConflict: "rebuild" }),
  ];
  // 持ち主が抜けるときは、残る持ち主の席が変わっていないことを照らす。メンバーが抜けても持ち主の数は変わらない
  if (own.row.role === "owner") {
    const keeper = pickKeeperSeat(seats, requester);
    if (keeper === undefined) return { result: failed(409, "last_owner"), writes: [] };
    writes.push(ownerSeatUnchanged(keeper));
  }
  return { result: { ok: true, item: { team_id: teamId } }, writes };
}

export const seatsLeaveHandler =
  (_deps: TeamModuleDeps): Handler =>
  (raw, ctx) =>
    leaveTeam((raw as { readonly team_id: Id<"team"> }).team_id, selfIdOf(ctx.principal), ctx.db);
