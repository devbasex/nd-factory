import { readRow } from "@nd-factory/contracts/row-codec";
import { connectorAuthRequestCodec, type ConnectorAuthRequestRow, connectorConnectionCodec, type ConnectorConnectionRow } from "@nd-factory/contracts/rows/connectors";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { errorNameOf } from "@nd-factory/core/log";
import { load, type Loaded } from "../projects/rows.ts";
import { readTeam } from "../teams/teams.ts";
import { clearAbandonedRequest } from "./auth-asks.ts";
import { type Removal, type RemovalDeps, revokeAndDelete, rowKeyOf } from "./removal.ts";

// 退会・席を外れたとき・チームの削除の後に残るコネクタの行を消す定期の処理（docs/nd-factory/connectors.md の「消し方」）。
// 待つセッションがすべて終わった認証の依頼も、ここで片付ける（docs/nd-factory/connector-auth-requests.md の「知らせと片付け」）。
// 接続は、相手へ取り消しを求めてから消し、届かなくても消す。消す対象は今の利用者・チーム・席の行から決めるので、
// 席とチームを変える側は印を残さず、途中で止まっても次の回が続きを消す

export type PurgeConnectorsDeps = RemovalDeps;

const TABLE = "connectors";
// 表 connectors を読む 1 頁の行の数
const SCAN_PAGE = 100;
const TEAM_HOLDER = "HOLDER#team_";

type Held = {
  readonly connections: Loaded<ConnectorConnectionRow>[];
  readonly requests: Loaded<ConnectorAuthRequestRow>[];
  // チームの上限・アプリの登録・その秘密の鍵。チームごと
  readonly teamRows: Map<Id<"team">, RowKey[]>;
  readonly unreadable: number;
};

// 接続とチームの行を集める。残り時間が足りなければ null。形を読めない接続は消さない
async function heldRows(db: Db, outOfTime: () => boolean): Promise<Held | null> {
  const connections: Held["connections"] = [];
  const requests: Held["requests"] = [];
  const teamRows: Held["teamRows"] = new Map();
  let unreadable = 0;
  let startKey: RowKey | null = null;
  do {
    if (outOfTime()) return null;
    const page: Awaited<ReturnType<Db["scan"]>> = await db.scan(TABLE, { limit: SCAN_PAGE, startKey, consistent: true });
    for (const raw of page.items) {
      const key = rowKeyOf(raw);
      if (key.pk.startsWith(TEAM_HOLDER)) {
        const teamId = key.pk.slice("HOLDER#".length) as Id<"team">;
        teamRows.set(teamId, [...(teamRows.get(teamId) ?? []), key]);
      } else if (key.sk?.startsWith("CONNECTION#")) {
        const read = readRow(connectorConnectionCodec, raw);
        if (read.ok) connections.push({ row: read.row, raw, stored: read.stored });
        else unreadable += 1;
      } else if (key.sk?.startsWith("AUTH_REQUEST#")) {
        const read = readRow(connectorAuthRequestCodec, raw);
        if (read.ok) requests.push({ row: read.row, raw, stored: read.stored });
        else unreadable += 1;
      }
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return { connections, requests, teamRows, unreadable };
}

// 接続を残してよいか。本人が居て、チームのアプリで結んだ接続なら、そのチームが在り、つないだときの席が続いていること。
// 席を外れて入り直した人の前の接続も消すため、席に入った時刻をつないだ時刻と比べる
async function isKept(db: Db, { holder_id, app, connected_at }: ConnectorConnectionRow): Promise<boolean> {
  if ((await db.get("users", { pk: `USER#${holder_id}`, sk: "USER" }, true)) === null) return false;
  if (app.kind !== "team") return true;
  if ((await readTeam(db, app.team_id as Id<"team">)) === null) return false;
  const seat = await load(db, seatCodec, { pk: `TEAM#${app.team_id}`, sk: `SEAT#${holder_id}` }, "teams");
  return seat !== null && Date.parse(seat.row.added_at) <= Date.parse(connected_at);
}

// 接続 1 つを確かめ、残せなければ取り消しを求めてから消す。changed は次の回が消す
const removeConnection = async (deps: PurgeConnectorsDeps, connection: Loaded<ConnectorConnectionRow>): Promise<Removal | "kept"> => ((await isKept(deps.db, connection.row)) ? "kept" : revokeAndDelete(deps, connection));

/** 残り時間が足りて失敗が無ければ、居ない利用者の接続・外れた席のチームのアプリで結んだ接続・消したチームの行・待つセッションがすべて終わった認証の依頼が残らない */
export async function purgeConnectors(deps: PurgeConnectorsDeps, outOfTime: () => boolean): Promise<void> {
  const { db, log } = deps;
  const held = await heldRows(db, outOfTime);
  if (held === null) {
    log.warn("残り時間が足りず、コネクタの行を読み終えなかった");
    return;
  }
  const counts = { revoked: 0, unrevoked: 0, left: 0, teams: 0, requests: 0 };
  const failures = new Set<string>();
  // 接続の残るチーム。取り消しにアプリの登録と秘密が要るので、接続を消し終えるまでチームの行を残す
  const inUse = new Set<string>();
  for (const connection of held.connections) {
    let removal: Removal | "kept" = "changed";
    try {
      if (!outOfTime()) removal = await removeConnection(deps, connection);
    } catch (error) {
      failures.add(errorNameOf(error));
    }
    if (removal === "revoked" || removal === "unrevoked") {
      counts[removal] += 1;
      continue;
    }
    if (removal === "changed") counts.left += 1;
    if (connection.row.app.kind === "team") inUse.add(connection.row.app.team_id);
  }
  for (const [teamId, keys] of held.teamRows) {
    if (inUse.has(teamId) || outOfTime()) continue;
    try {
      if ((await readTeam(db, teamId)) !== null) continue;
      const { ok } = await writeAtomically(db, keys.map((key): TransactItem => ({ table: TABLE, op: "delete", key, condition: cond.exists("pk"), onConflict: "fail" })), log);
      if (ok) counts.teams += 1;
      else counts.left += 1;
    } catch (error) {
      failures.add(errorNameOf(error));
    }
  }
  for (const request of held.requests) {
    if (outOfTime()) break;
    try {
      const outcome = await clearAbandonedRequest(deps, request);
      if (outcome === "cleared") counts.requests += 1;
      if (outcome === "busy") counts.left += 1;
    } catch (error) {
      failures.add(errorNameOf(error));
    }
  }
  if (Object.values(counts).some((count) => count > 0)) log.info("残せないコネクタの行を消した", counts);
  if (failures.size > 0 || held.unreadable > 0) log.warn("消し終えられないコネクタの行がある", { errors: [...failures].sort().join(","), unreadable: held.unreadable });
}
