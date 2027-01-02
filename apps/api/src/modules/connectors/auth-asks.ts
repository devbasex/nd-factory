import { CONNECTORS } from "@nd-factory/contracts/connectors";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { connectorAppCodec, connectorAppKey, connectorAuthRequestCodec, connectorAuthRequestKey, type ConnectorAuthRequestRow, connectorLimitCodec, connectorLimitKey } from "@nd-factory/contracts/rows/connectors";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { load, type Loaded } from "../projects/rows.ts";
import { companyDomainsOf } from "./companies.ts";
import type { Admission, AuthAsk, AuthBlock, ConnectorGrant } from "./ports.ts";

// 認証の依頼の行の読み書き（docs/nd-factory/connector-auth-requests.md）。中継が依頼を作るか今ある依頼に加え、つなぐ操作が消す

const TABLE = "connectors";
// 使われなくなった行を片付けるまでの長さ。書くたびに延びる
const LIFETIME_MS = 90 * 24 * 60 * 60_000;
// 並べるセッションの数。行の上限（400 KB）を超えさせない。超えた分は古いものから落とす
const SESSIONS_MAX = 200;
// 並んだほかの呼び出しに書き込みで負けたとき、読み直す回数
const ATTEMPTS = 8;

type AskDeps = { readonly db: Db; readonly log: Pick<Logger, "warn">; readonly clock: Clock };
type RowRef = Pick<ConnectorAuthRequestRow, "holder_id" | "team_id" | "connector">;

const readRequest = (db: Db, ref: RowRef): Promise<Loaded<ConnectorAuthRequestRow> | null> => load(db, connectorAuthRequestCodec, connectorAuthRequestKey(ref), TABLE);

/** 本人が認証しても、このチームでは使えるようにならない理由。認証すれば進むなら null */
export async function authBlockOf({ db, log }: Pick<AskDeps, "db" | "log">, connectorId: string, teamId: Id<"team">): Promise<Exclude<AuthBlock, "open_project"> | null> {
  const limit = await load(db, connectorLimitCodec, connectorLimitKey({ holder_id: teamId, connector: connectorId }), TABLE);
  if (limit?.row.limit === "stopped") return "stopped_by_team";
  const declared = CONNECTORS.find(({ id }) => id === connectorId);
  if (declared?.type !== "oauth") return null;
  // ドメインの行を読めないときも、つなぐ操作が domain_missing で断る
  if (declared.company_claim !== undefined && ((await companyDomainsOf({ db }, log, teamId)) ?? []).length === 0) return "domain_missing";
  if (declared.app === "team" && (await load(db, connectorAppCodec, connectorAppKey({ holder_id: teamId, connector: connectorId }), TABLE)) === null) return "app_missing";
  return null;
}

/** 依頼に待つセッションを足した行。待つセッションが居なくなった後なら、新しい依頼として始める */
function joined(before: ConnectorAuthRequestRow | undefined, ref: RowRef, session_id: string, clock: Clock) {
  const now = clock.iso();
  const open = before !== undefined && before.waiting.length > 0 ? before : undefined;
  return {
    ...ref,
    request_id: open?.request_id ?? newId("car", clock),
    created_at: open?.created_at ?? now,
    waiting: [...(open?.waiting ?? []), { session_id, asked_at: now }].slice(-SESSIONS_MAX),
    declined_session_ids: before?.declined_session_ids ?? [],
    updated_at: now,
    expire_at: expireAtSeconds(clock.epochMs() + LIFETIME_MS),
  };
}

/** セッションを、本人の認証を待つものとして、依頼を作るか今ある依頼に加える。認証しても進まない相手と、「今回は認証しない」と答えられたセッションからは作らない */
export async function askForAuth(deps: AskDeps, { userId, sessionId, teamId, isOpen }: Admission, { connector, connection }: ConnectorGrant): Promise<AuthAsk> {
  // チームの決まらないセッションは、中継が先に断る
  if (teamId === null) throw new Error("認証を頼むセッションのチームが無い");
  const { db, clock } = deps;
  const block = await authBlockOf(deps, connector.id, teamId as Id<"team">);
  if (block !== null) return { kind: "blocked", block };
  // 新しくつないでも、公開のリポジトリを含むプロジェクトでは、本人が選ぶまで使えない
  if (connection === null && (await isOpen())) return { kind: "blocked", block: "open_project" };

  const ref = { holder_id: userId, team_id: teamId, connector: connector.id };
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const read = await readRequest(db, ref);
    if (read?.row.declined_session_ids.includes(sessionId) === true) return { kind: "declined" };
    if (read?.row.waiting.some(({ session_id }) => session_id === sessionId) === true) return { kind: "requested", requestId: read.row.request_id };
    const next = joined(read?.row, ref, sessionId, clock);
    const write =
      read === null
        ? putIfAbsent({ table: TABLE, item: rowToCreate(connectorAuthRequestCodec, { version: 1, ...next }), onConflict: "fail" })
        : replaceRead({ table: TABLE, codec: connectorAuthRequestCodec, read, next: { ...read.row, ...next }, onConflict: "fail" });
    if ((await writeAtomically(db, [write])).ok) return { kind: "requested", requestId: next.request_id };
  }
  throw new Error("認証の依頼の行を書けない");
}

/** 「今回は認証しない」と答えた依頼の書き込み。待っていたセッションからは、本人が認証するまで依頼を作らない */
export function declineWrite(read: Loaded<ConnectorAuthRequestRow>, clock: Clock): TransactItem {
  const { row } = read;
  const declined_session_ids = [...new Set([...row.declined_session_ids, ...row.waiting.map(({ session_id }) => session_id)])].slice(-SESSIONS_MAX);
  const next = { ...row, waiting: [], declined_session_ids, updated_at: clock.iso(), expire_at: expireAtSeconds(clock.epochMs() + LIFETIME_MS) };
  return replaceRead({ table: TABLE, codec: connectorAuthRequestCodec, read, next, onConflict: "rebuild" });
}

/** 本人が認証した接続の依頼を消す書き込み。接続の書き込みと 1 回のトランザクションで確定させる。「今回は認証しない」の答えも一緒に消える */
export async function settleAuthRequest(db: Db, { holder_id, team_id, connector }: Pick<RowRef, "holder_id" | "connector"> & { readonly team_id?: string | undefined }): Promise<readonly TransactItem[]> {
  const read = team_id === undefined ? null : await readRequest(db, { holder_id, team_id, connector });
  return read === null ? [] : [deleteIfVersion({ table: TABLE, key: connectorAuthRequestKey(read.row), expect: read.stored, onConflict: "rebuild" })];
}
