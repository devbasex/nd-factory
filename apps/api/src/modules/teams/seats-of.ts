import { readRow, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import { childCodec, childKey, type SeatRow, seatCodec } from "@nd-factory/contracts/rows/teams";
import type { ScopeReader } from "@nd-factory/core/authorize";
import { checkIfVersion, cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed } from "./rules.ts";

// 席の読み。席の索引（user-seats）は候補を出すだけで、席の行を強い整合で読み直して今も成り立つものだけを返す（決定 14）

export type SeatRead = { readonly row: SeatRow; readonly raw: StoredRow; readonly stored: StoredIdentity };

// 利用者の属するチームの候補を、席の行と子どもの利用者の行に分ける
async function candidateTeams(db: Db, userId: Id<"usr">): Promise<{ readonly seated: Id<"team">[]; readonly child: Id<"team">[] }> {
  const teams = { seated: [] as Id<"team">[], child: [] as Id<"team">[] };
  let startKey: StoredRow | null = null;
  do {
    const page = await db.queryIndex("teams", "user-seats", { partition: { column: "user_id", value: userId } }, { startKey });
    for (const candidate of page.items) {
      const teamId = candidate["team_id"];
      if (typeof teamId !== "string") continue;
      const isChild = candidate["sk"] === childKey({ team_id: teamId, user_id: userId }).sk;
      teams[isChild ? "child" : "seated"].push(teamId as Id<"team">);
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return teams;
}

export function createSeatsOf(db: Db): ScopeReader["seatsOf"] {
  return async (userId) => {
    const { seated, child } = await candidateTeams(db, userId);
    // 子どもの利用者は席を持たない。席の行があっても、子どもとして絞る
    if (child.length > 0) return [];
    const seats: { teamId: Id<"team">; role: SeatRow["role"] }[] = [];
    for (const teamId of seated) {
      const seat = await seatOf(db, teamId, userId);
      if (seat !== null) seats.push({ teamId, role: seat.row.role });
    }
    return seats;
  };
}

// 子どもの利用者の属するチーム。子どもの行が無ければ null。外した子どもか、行の形が合わないか、2 つのチームにあれば、何も見せない（teamId が null）
export function createChildOf(db: Db): ScopeReader["childOf"] {
  return async (userId) => {
    const rows: { readonly teamId: Id<"team">; readonly usable: boolean }[] = [];
    for (const teamId of (await candidateTeams(db, userId)).child) {
      const { pk, sk } = childKey({ team_id: teamId, user_id: userId });
      const raw = await db.get("teams", { pk, sk }, true);
      if (raw === null) continue;
      const read = readRow(childCodec, raw);
      rows.push({ teamId, usable: read.ok && read.row.removed_at === undefined });
    }
    const [only, ...others] = rows;
    if (only === undefined) return null;
    return { teamId: others.length === 0 && only.usable ? only.teamId : null };
  };
}

// 1 人の席を強い整合で読む。席が無いか、行の形が合わなければ null（席が無いものとして扱う）
export async function seatOf(db: Db, teamId: Id<"team">, userId: Id<"usr">): Promise<SeatRead | null> {
  const raw = await db.get("teams", { pk: `TEAM#${teamId}`, sk: `SEAT#${userId}` }, true);
  if (raw === null) return null;
  const read = readRow(seatCodec, raw);
  return read.ok ? { row: read.row, raw, stored: read.stored } : null;
}

// 持ち主だけの操作の呼び出し元の判定。dispatch は組み直しの呼び直しで認可を判定し直さないため、ハンドラーが呼ばれるたびに
// 読み直した席で判定する。断り方は認可（core の authorize）と同じで、席が無ければ 404、持ち主でなければ 403
export function requireOwner(seat: SeatRead | null): { readonly ok: true; readonly seat: SeatRead } | { readonly ok: false; readonly refused: HandlerOutput } {
  if (seat === null) return { ok: false, refused: { result: failed(404, "not_found"), writes: [] } };
  if (seat.row.role !== "owner") return { ok: false, refused: { result: failed(403, "role_insufficient"), writes: [] } };
  return { ok: true, seat };
}

// 席が読んだとき（version と incarnation）のまま、持ち主であることの書かない照らし。外れたら組み直す
export function ownerSeatUnchanged(seat: SeatRead): TransactItem {
  return checkIfVersion({
    table: "teams",
    key: { pk: seat.raw["pk"] as string, sk: seat.raw["sk"] as string },
    expect: { version: seat.stored.version, incarnation: seat.stored.incarnation },
    extra: cond.eq("role", "owner"),
    onConflict: "rebuild",
  });
}

// チームの席を、ページを最後まで強い整合で読む。形を外れた行は読み飛ばさず投げる（持ち主の数を誤らないため）
export async function readTeamSeats(db: Db, teamId: Id<"team">): Promise<SeatRead[]> {
  const out: SeatRead[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await db.query("teams", { partition: { column: "pk", value: `TEAM#${teamId}` }, sort: { column: "sk", op: "begins_with", value: "SEAT#" } }, { consistent: true, startKey });
    for (const raw of page.items) {
      const read = readRow(seatCodec, raw);
      if (!read.ok) throw new Error(`席の行の形が合わない: ${read.reason}`);
      out.push({ row: read.row, raw, stored: read.stored });
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}
