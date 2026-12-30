import { readRow, sameValue } from "@nd-factory/contracts/row-codec";
import { localSessionFormsCodec, localSessionKey, type LocalSessionRow, type LocalSessionRowV2, sessionPositionCodec, sessionPositionKey, type SessionPositionRow } from "@nd-factory/contracts/rows/local";
import { cond, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import { overwrite, setsOf } from "../machines/machine-form.ts";

// 手元の会話の行の 2 つの形（issues/3522/design.md の決定 3・4・8）。版 1 は送り済みの位置と連番を同じ行に、版 2 は送り済みの位置の行に置く。
// ここの読み手が、どちらの形も同じ値にそろえる。書き手は版 2 だけを書き、版 1 の行は次の書き込みで版 2 へ移す

type Position = Pick<LocalSessionRow, "files" | "next_seq">;

/** 読んだ会話の行。whole は、版 1 の行が同じ行に持つ送り済みの位置。版 2 なら null で、readPosition が別の行から読む */
export type Conversation = Omit<LocalSessionRowV2, "schema_version" | "files" | "next_seq"> & { readonly whole: Position | null };

/** 保存してある会話の行をそろえる。読めない行（形が合わない版）は null */
export function assembleConversation(raw: StoredRow): Conversation | null {
  const read = readRow(localSessionFormsCodec, raw);
  if (!read.ok) return null;
  const { schema_version: _form, files, next_seq, ...row } = read.row;
  return { ...row, whole: read.from === 1 && files !== undefined && next_seq !== undefined ? { files, next_seq } : null };
}

/** 会話の送り済みの位置。期限（expire_at）を過ぎた files は無いものとして扱う。連番は、期限の後も行が残る間は続きから振る */
export type HeldPosition = Pick<SessionPositionRow, "files" | "next_seq" | "expire_at" | "version">;

/**
 * 会話の送り済みの位置を読む。会話の行より後に読む。先に読むと、間に進んだ会話の行の版と古い位置がそろい、位置を戻す書き込みが確定する。
 * 読めない行は投げる（まだ受けていないとみなして、同じ本文を 2 回受けない）
 */
export async function readPosition(db: Db, conversation: Conversation): Promise<HeldPosition> {
  if (conversation.whole !== null) return { ...conversation.whole, expire_at: conversation.expire_at, version: 0 };
  const raw = await db.get("local", sessionPositionKey(conversation), true);
  if (raw === null) return { files: {}, next_seq: 0, expire_at: 0, version: 0 };
  const read = readRow(sessionPositionCodec, raw);
  if (!read.ok) throw new Error("送り済みの位置の行を読めない");
  return read.row;
}

type Talk = Pick<SessionPositionRow, "machine_id" | "container_id" | "session_id" | "agent_id">;

/** 送り済みの位置の行の書き込み。会話の行の書き込みと同じトランザクションに足す */
export function positionWrite({ machine_id, container_id, session_id, agent_id }: Talk, position: HeldPosition): TransactItem {
  return overwrite(rowToCreate(sessionPositionCodec, { machine_id, container_id, session_id, ...(agent_id === undefined ? {} : { agent_id }), ...position }));
}

/** 会話の行が版 2 であることの条件。版 1 の行の一部だけを、版 2 の形で書かない */
export const IS_MOVED = cond.eq("schema_version", 2);

/**
 * 版 1 の会話を、値を変えずに 1 回の確定で版 2 へ移す。会話の行を書く直前に呼ぶ。版 2 はそのまま返す。
 * 移す書き込みが外れれば、行は読んだ形のまま残る。続く書き込みは IS_MOVED を条件に持つので、移っていない行には確定しない
 */
export async function moveConversation(db: Db, conversation: Conversation): Promise<Conversation> {
  const { whole, ...row } = conversation;
  if (whole === null) return conversation;
  await writeAtomically(db, [
    {
      table: "local",
      op: "update",
      key: localSessionKey(row),
      update: [...setsOf({ schema_version: 2 }), { kind: "remove", path: "files" }, { kind: "remove", path: "next_seq" }, { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
      onConflict: "fail",
      // 値を変えない
      marks: [],
    },
    positionWrite(row, { ...whole, expire_at: row.expire_at, version: 1 }),
  ]);
  return { ...row, whole: null, version: row.version + 1 };
}

// 確かめた時刻（state.at）だけが進んだときに、会話の行を書く間隔。フロントが今の状態とみなす 180 秒に、ハートビートの間隔（最長 70 秒）を足しても収まる
const CHECKED_AT_INTERVAL_MS = 60_000;

/** ハートビートの値で、会話の行の、確かめた時刻（state.at）のほかが変わったか */
export function hasNews(before: Conversation, after: Readonly<Record<string, unknown>> & Pick<Conversation, "state">): boolean {
  const { state, ...facts } = after;
  const saved: Readonly<Record<string, unknown>> = before;
  if (Object.entries(facts).some(([column, value]) => !sameValue(value, saved[column]))) return true;
  if (state === undefined || before.state === undefined) return state !== before.state;
  return !sameValue({ ...state, at: null }, { ...before.state, at: null });
}

/** ハートビートの値で会話の行を書くか。確かめた時刻のほかが変わっていればすぐ書き、時刻だけなら保存した時刻から 60 秒ごとに書く。どちらの時刻も PC の時計で付く */
export function isWorthSaving(before: Conversation, after: Readonly<Record<string, unknown>> & Pick<Conversation, "state">): boolean {
  if (hasNews(before, after)) return true;
  if (after.state === undefined || before.state === undefined) return false;
  // 時計を戻した PC でも、離れた時刻は書き直す
  return Math.abs(Date.parse(after.state.at) - Date.parse(before.state.at)) >= CHECKED_AT_INTERVAL_MS;
}
