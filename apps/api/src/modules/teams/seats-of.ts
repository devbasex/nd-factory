import { readRow, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import { type SeatRow, seatCodec } from "@nd-factory/contracts/rows/teams";
import type { ScopeReader } from "@nd-factory/core/authorize";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 席の読み。席の索引（user-seats）は候補を出すだけで、席の行を強い整合で読み直して今も成り立つものだけを返す（決定 14）

export type SeatRead = { readonly row: SeatRow; readonly raw: StoredRow; readonly stored: StoredIdentity };

export function createSeatsOf(db: Db): ScopeReader["seatsOf"] {
  return async (userId) => {
    const seats: { teamId: Id<"team">; role: SeatRow["role"] }[] = [];
    let startKey: StoredRow | null = null;
    do {
      const page = await db.queryIndex("teams", "user-seats", { partition: { column: "user_id", value: userId } }, { startKey });
      for (const candidate of page.items) {
        const teamId = candidate["team_id"];
        if (typeof teamId !== "string") continue;
        const raw = await db.get("teams", { pk: `TEAM#${teamId}`, sk: `SEAT#${userId}` }, true);
        if (raw === null) continue;
        const read = readRow(seatCodec, raw);
        if (read.ok) seats.push({ teamId: teamId as Id<"team">, role: read.row.role });
      }
      startKey = page.lastKey;
    } while (startKey !== null);
    return seats;
  };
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
