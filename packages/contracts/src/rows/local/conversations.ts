import { z } from "zod";
import { idOf } from "../../ids.ts";
import { localSessionStatus } from "../../local-session-status.ts";
import { rowCodec } from "../../row-codec.ts";
import { sessionCommands } from "../../session-commands.ts";
import { utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, restCount, type RowKey, sha256Hex, versionlessRow } from "../common.ts";
import { agentId, fileId, OPEN_QUESTIONS_MAX, questionId, wrapperId } from "./conversation-ids.ts";
import { authUrl, authUserCode } from "./ndf-auths.ts";
import { storedContainerId } from "./shared.ts";

// 手元の会話・チャンク・末尾・状態・最終閲覧時刻の行

// 1 つの要求で送るチャンクの数と、復号した本文の合計の上限
export const BATCH_MAX_CHUNKS = 16;
export const BATCH_BODY_LIMIT = 1_048_576;
// 消したコンテナのディレクトリを消すまでの日数
export const SWEEP_AFTER_DAYS = 30;
export const STORED_DAYS_MAX = 31;
// 1 台のマシンの、セッションの状態の行の数の上限。満ちたら最も前に書いた行から入れ替える
export const LOCAL_STATUS_ROWS_MAX = 256;

// 会話の役。organizer は人が話す会話、conductor は Issue の実行、butler は依頼を捌く専用の会話（docs/nd-factory/detail/decisions.md の「バトラーに替える」）。
// butler は人が話す会話に数えず、会話の一覧に出さない
export const localRole = z.enum(["organizer", "conductor", "butler"]);
export type LocalRole = z.infer<typeof localRole>;
/** 会話の一覧に出す会話か。バトラーの会話は出さない（中身はターミナルの接続で見る） */
export const isListedConversation = (row: { readonly role: LocalRole }): boolean => row.role !== "butler";
export const gapReason = z.enum(["missing", "paused"]);

// 手元の会話の行のソートキーの部分。本体は SESSION#<コンテナの ID>#<ラッパーの ID>、
// サブエージェントの会話は本体の後ろに #SUB#<エージェントの ID> を付ける（本体の行と本体のチャンクの行の後ろに並ぶ）
type SessionPart = { readonly container_id: string; readonly session_id: string; readonly agent_id?: string | undefined };

function sessionSort(row: SessionPart): string {
  const base = `SESSION#${row.container_id}#${row.session_id}`;
  return row.agent_id === undefined ? base : `${base}#SUB#${row.agent_id}`;
}

// 会話の状態（machine-conversations.md の「会話の状態」）。asking は返事待ち、working は作業中、waiting は指示待ち、ended は終わった。
// at は、マシンがその状態だと最後に確かめた時刻（ended は、終わったと分かった時刻）
export const localSessionStateKind = z.enum(["asking", "working", "waiting", "ended"]);
export type LocalSessionStateKind = z.infer<typeof localSessionStateKind>;
// 端末の選択画面の種類（nd ランタイムが決まった語で見分ける）。account はアカウントの確認、trust はフォルダーの信頼の確認、permission はツールの許可、
// other は見分けられない選択画面。画面の文にはメールアドレスやコマンドが入りうるので送らず、この名前だけを送る
export const terminalWaitingKind = z.enum(["account", "trust", "permission", "other"]);
export type TerminalWaitingKind = z.infer<typeof terminalWaitingKind>;
// terminal_waiting は、端末が選択画面（Claude Code のお知らせ・許可の確認など）の答えを待っている印。フロントからは答えられない
// browser_approval は、会話のコマンド（gh auth refresh など）が待っている、ブラウザーでの承認。承認されるか期限が切れると載らなくなる
export const browserApproval = z.strictObject({
  // 待っているコマンド（引数の値は載せない）
  command: z.string().min(1).max(64),
  url: authUrl,
  code: authUserCode,
  expires_at: utcDateTime,
  // コマンドが始まった時刻。送らない版の nd ランタイムの会話には無い
  since: utcDateTime.optional(),
});
export type BrowserApproval = z.infer<typeof browserApproval>;
// since は、作業中の会話が今の作業を始めた時刻。background は、会話が最後に応答を終えたときに残っていた裏の作業（背景のコマンドなど）の数と、
// そのうち最も早く見つけた時刻で、指示待ちの会話だけが持つ。どちらも、送らない版の nd ランタイムの会話には無い
export const localSessionStateShape = {
  kind: localSessionStateKind,
  at: utcDateTime,
  terminal_waiting: z.literal(true).optional(),
  // nd ランタイムが、選択画面を初めて見つけた時刻。送らない版の nd ランタイムの会話には無い
  terminal_waiting_since: utcDateTime.optional(),
  // 選択画面の種類。送らない版の nd ランタイムの会話には無い
  terminal_waiting_kind: terminalWaitingKind.optional(),
  browser_approval: browserApproval.optional(),
  since: utcDateTime.optional(),
  background: z.strictObject({ count: z.int().min(1), since: utcDateTime }).optional(),
};

const sessionFile = z.object({
  next_offset: z.int().min(0),
  last: z.object({ offset: z.int().min(0), length: z.int().min(1), sha256: sha256Hex }).optional(),
  last_at: utcDateTime,
});
const positionColumns = {
  // 会話ログの ID ごとの送り済みの位置。32 個まで（個数の上限は書き手が守る。JSON Schema に出る形は refinement を使わない）
  files: z.record(fileId, sessionFile),
  // 次に振る連番の下限（行を作った時刻のミリ秒の値から始める）
  next_seq: z.int().min(0),
};

const sessionColumns = {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  container_name: z.string().min(1).max(64).optional(),
  // 本体の会話の行だけが持つ、container_id と同じ値。索引 listed-sessions に、サブエージェントの会話を載せないための写し（#2950）
  listed_container_id: storedContainerId.optional(),
  session_id: wrapperId,
  agent_id: agentId.optional(),
  parent_file_id: fileId.optional(),
  tool_use_id: z.string().min(1).max(128).optional(),
  name: z.string().max(128),
  role: localRole,
  started_at: utcDateTime,
  ndf_version: z.string().min(1).max(32).optional(),
  last_chunk_at: utcDateTime.optional(),
  // 最後のハートビートで開いていた問い
  open_questions: z.array(questionId).max(OPEN_QUESTIONS_MAX).optional(),
  // 最後のハートビートで、open_questions を上限で切って載せなかった残りの数。切っていなければ無い
  open_questions_remaining: restCount,
  // 最後のハートビートで知らせた会話の状態。状態を送らない版の nd ランタイムの会話と、プロセスの分からない会話には無い
  state: z.object(localSessionStateShape).optional(),
  // 中継が、同じセッションの中で新しい会話へ切り替えたときの、前の会話の ID（local-conversation.md の「続きの会話」）。つなぎはここにだけ持つ
  continues: wrapperId.optional(),
  // 会話で使える命令の、前の置き場。今は別の行（sessionCommandsRow）に書き、ハートビートを受けたときに移す。
  // 移す前に終わった会話の行が期限で消えたら（反映から 31 日の後）消す（#2123）
  commands: sessionCommands.optional(),
  expire_at: expireAt,
};
// 手元の会話（MACHINE#<マシン> / SESSION#…）。上書き。版 1 は送り済みの位置も同じ行に持つ
export const localSessionRow = overwriteRow(1, { ...sessionColumns, ...positionColumns });
export type LocalSessionRow = z.infer<typeof localSessionRow>;

// 手元の会話の行の版 2（issues/3522/design.md の決定 4）。送り済みの位置と連番は、送り済みの位置の行（sessionPositionRow）にある。
// 版 1 の行をこの形へ上げても値を失わないよう、形の上では省ける列として残す。読み書きは apps/api の modules/local/conversation-form.ts が形の違いを吸収する
export const localSessionRowV2 = overwriteRow(2, { ...sessionColumns, files: positionColumns.files.optional(), next_seq: positionColumns.next_seq.optional() });
export type LocalSessionRowV2 = z.infer<typeof localSessionRowV2>;

// 送り済みの位置の行（MACHINE#<マシン> / FILES#<コンテナの ID>#<ラッパーの ID>[#SUB#<エージェントの ID>]）。上書き。版 2 の会話だけが持ち、本文を受けたときに書く。
// 書くときは会話の行の版も同じトランザクションで上げるので、並んだ書き込みは会話の行の版が断る
export const sessionPositionRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  agent_id: agentId.optional(),
  ...positionColumns,
  // 会話の行と同じ期限
  expire_at: expireAt,
});
export type SessionPositionRow = z.infer<typeof sessionPositionRow>;
export const sessionPositionKey = (row: Pick<SessionPositionRow, "machine_id" | "container_id" | "session_id" | "agent_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: sessionSort(row).replace(/^SESSION#/, "FILES#") });

/** 今の会話を選ぶのに見る会話の値。フロントの一覧の行（state は null になりうる）と、サーバーの会話の行の両方が当たる */
type ConversationFacts = { readonly started_at: string; readonly state?: { readonly kind: LocalSessionStateKind } | null | undefined };

/**
 * セッションのコンテナの今の会話（local-conversation.md の「セッションの一覧」）。渡すのは、そのコンテナの人が話す会話（オーガナイザーの本体）だけにする。
 * 終わっていない会話があればその中で最も新しく始まったもの、すべて終わっていれば最も新しく始まったものにする。
 * 状態の届いていない会話（前の版の nd ランタイム）は、終わったと分からないので終わっていない方に数える。フロントとサーバーで同じ決め方を使う（#1462）
 */
export function currentConversationOf<T extends ConversationFacts>(rows: readonly T[]): T | null {
  const newest = (candidates: readonly T[]): T | null =>
    candidates.reduce<T | null>((last, row) => (last === null || Date.parse(row.started_at) > Date.parse(last.started_at) ? row : last), null);
  return newest(rows.filter((row) => row.state?.kind !== "ended")) ?? newest(rows);
}
export const localSessionKey = (row: Pick<LocalSessionRow, "machine_id" | "container_id" | "session_id" | "agent_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: sessionSort(row) });

// チャンクの連番の桁（受けた時刻のミリ秒の値が入る）
export const CHUNK_SEQ_DIGITS = 16;

export function chunkSeqKey(seq: number): string {
  if (!Number.isInteger(seq) || seq < 0 || String(seq).length > CHUNK_SEQ_DIGITS) throw new RangeError(`連番は 0 以上 ${CHUNK_SEQ_DIGITS} 桁までの整数: ${seq}`);
  return String(seq).padStart(CHUNK_SEQ_DIGITS, "0");
}

// チャンク（MACHINE#<マシン> / <手元の会話の行のソートキー>#CHUNK#<連番>）。作った後に書き換えない。本文から作った値を持たない。
// 本文（body）は Binary で、欠落範囲のマーカー（gap）では持たない
export const chunkRow = versionlessRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  agent_id: agentId.optional(),
  seq: z.int().min(0),
  file_id: fileId,
  offset: z.int().min(0),
  length: z.int().min(1),
  // 欠落範囲のマーカーでは空の文字列
  sha256: z.union([sha256Hex, z.literal("")]),
  read_at: utcDateTime,
  received_at: utcDateTime,
  gap: z.boolean(),
  gap_reason: gapReason.optional(),
  body: z.instanceof(Uint8Array).optional(),
  expire_at: expireAt,
});
export type ChunkRow = z.infer<typeof chunkRow>;
export const chunkKey = (row: ChunkRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `${sessionSort(row)}#CHUNK#${chunkSeqKey(row.seq)}` });

// 末尾（MACHINE#<マシン> / TAIL#<コンテナの ID>#<ラッパーの ID>#<会話ログの ID>）。手元の会話の行と TTL を分けるため別の行にする。上書き
export const tailRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  file_id: fileId,
  // 次のオフセットの直前の最大 4,096 バイト
  tail: z.instanceof(Uint8Array),
  tail_since: utcDateTime,
  expire_at: expireAt,
});
export type TailRow = z.infer<typeof tailRow>;
export const tailKey = (row: TailRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `TAIL#${row.container_id}#${row.session_id}#${row.file_id}` });

// セッションの状態（MACHINE#<マシン> / STATUS#<コンテナの ID>#<ラッパーの ID>）。上書き
export const statusRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  status: localSessionStatus,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type StatusRow = z.infer<typeof statusRow>;

// 会話で使える命令（MACHINE#<マシン> / COMMANDS#<コンテナの ID>#<ラッパーの ID>）。上書き。nd ランタイムが変わったときだけ送り、最新の 1 つを残す。
// 数十 KB になりうるので、一覧とハートビートのたびに読み書きする会話の行と分ける（読み書きの費用は、使う列でなく行の大きさで決まる。#2123）
export const sessionCommandsRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  container_id: storedContainerId,
  session_id: wrapperId,
  commands: sessionCommands,
  // commands の Skill を上限で切って載せなかった残りの数。commands の中に足すと、前の版の読み手（知らない項目を断る）が行を読めなくなる
  skills_remaining: restCount,
  expire_at: expireAt,
});
export type SessionCommandsRow = z.infer<typeof sessionCommandsRow>;
export const sessionCommandsKey = (row: Pick<SessionCommandsRow, "machine_id" | "container_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `COMMANDS#${row.container_id}#${row.session_id}` });
export const statusKey = (row: StatusRow): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `STATUS#${row.container_id}#${row.session_id}` });

// 0.4.3 までの nd ランタイムが書かせた、PC で直に動かした ndf run の一覧（MACHINE#<マシン> / RUNS）。もう読み書きしない。
// 行の移行が知らない行として止まらないよう、最小の版を 0.3.0 に上げた反映から 30 日たち、行が期限で消えるまで残す
export const runsRow = overwriteRow(1, { machine_id: idOf("mch"), runs: z.array(z.unknown()), expire_at: expireAt });
export type RunsRow = z.infer<typeof runsRow>;
export const runsKey = (row: Pick<RunsRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "RUNS" });

// 最終閲覧時刻（USER#<利用者> / LOCAL_READ）。マシンの行とは別の行にし、マシンの行の条件つきの書き込みと競合させない。1 日で TTL
export const readMarkRow = overwriteRow(1, {
  user_id: idOf("usr"),
  read_at: utcDateTime,
  expire_at: expireAt,
});
export type ReadMarkRow = z.infer<typeof readMarkRow>;
export const readMarkKey = (row: ReadMarkRow): RowKey => ({ pk: `USER#${row.user_id}`, sk: "LOCAL_READ" });
export const localSessionCodec = rowCodec({ latest: { version: 1, schema: localSessionRow }, writeVersion: 1, keyOf: localSessionKey });
// 手元の会話の行。版 1 と版 2 の両方を読み、版 2 で作る。版 1 の行は、次の書き込みで送り済みの位置の行と一緒に版 2 へ移す
export const localSessionFormsCodec = rowCodec({
  latest: { version: 2, schema: localSessionRowV2 },
  previous: {
    version: 1,
    schema: localSessionRow,
    upgrade: (row) => ({ ...row, schema_version: 2 }),
    // 版 2 で保存した行は、分けた値を持たないので版 1 へ下げられない（downgradable を false にし、書き手は呼ばない）
    downgrade: (row: LocalSessionRowV2) => ({ ...row, schema_version: 1 }) as LocalSessionRow,
  },
  writeVersion: 2,
  downgradable: false,
  keyOf: localSessionKey,
});
export const sessionPositionCodec = rowCodec({ latest: { version: 1, schema: sessionPositionRow }, writeVersion: 1, keyOf: sessionPositionKey });
export const chunkCodec = rowCodec({ latest: { version: 1, schema: chunkRow }, writeVersion: 1, keyOf: chunkKey });
export const tailCodec = rowCodec({ latest: { version: 1, schema: tailRow }, writeVersion: 1, keyOf: tailKey });
export const sessionCommandsCodec = rowCodec({ latest: { version: 1, schema: sessionCommandsRow }, writeVersion: 1, keyOf: sessionCommandsKey });
export const statusCodec = rowCodec({ latest: { version: 1, schema: statusRow }, writeVersion: 1, keyOf: statusKey });
export const runsCodec = rowCodec({ latest: { version: 1, schema: runsRow }, writeVersion: 1, keyOf: runsKey });
export const readMarkCodec = rowCodec({ latest: { version: 1, schema: readMarkRow }, writeVersion: 1, keyOf: readMarkKey });
