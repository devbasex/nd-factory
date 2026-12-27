import { z } from "zod";
import { idOf } from "../../ids.ts";
import { sha256Hex } from "../../rows/common.ts";
import { agentId, BATCH_BODY_LIMIT, containerId, INPUT_IMAGES_MAX, questionAnswers, questionId, wrapperId } from "../../rows/local.ts";

// ---- 収集コンテナとのやりとり（nd ランタイムと収集コンテナの間の形。サービスへは送らない） ----

const cursor = z.strictObject({
  container_id: containerId,
  agent_id: agentId.optional(),
  path: z.string().min(1),
  device: z.number(),
  inode: z.number(),
  offset: z.int().min(0),
});

// 手元の会話へ渡す文。text は、出所を示す 1 行を頭に付けたもの
export const sessionMessage = z.strictObject({ input_id: idOf("inp"), text: z.string().min(1) });
export type SessionMessage = z.infer<typeof sessionMessage>;

export const collectRequest = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("collect"),
    cursors: z.array(cursor),
    max_bytes: z.int().min(1).max(BATCH_BODY_LIMIT),
    // この時刻（ミリ秒）から後に書かれた会話ログの一覧も返させる（一時停止の記録を送らない範囲へ変換する回だけ）
    changed_since: z.int().min(0).optional(),
  }),
  // 開発コンテナの問いへ答えを置く。answer が null なら、確定した答えの後片付けをする
  z.strictObject({
    op: z.literal("answer"),
    container_id: containerId,
    session_id: wrapperId,
    question_id: questionId,
    answer: z.strictObject({ input_id: idOf("inp"), answers: questionAnswers }).nullable(),
  }),
  // 開発コンテナの会話へ文を置く。message が null なら、確定した文の後片付けをする。cancel があれば、置いてあるその文だけを、hook が受け取る前なら外す
  z.strictObject({ op: z.literal("message"), container_id: containerId, session_id: wrapperId, message: sessionMessage.nullable(), cancel: idOf("inp").optional() }),
  // 会話の文に添える画像 1 枚を、共有ディレクトリの images/<入力の ID>/ に書かせる。body は base64
  z.strictObject({
    op: z.literal("image"),
    container_id: containerId,
    session_id: wrapperId,
    input_id: idOf("inp"),
    number: z.int().min(1).max(INPUT_IMAGES_MAX),
    extension: z.enum(["png", "jpg", "gif", "webp"]),
    body: z.string().min(1),
  }),
  z.strictObject({ op: z.literal("sweep"), docker_ids: z.array(z.string().min(1)), now: z.int().min(0) }),
  // 実行の会話の会話ログを、offset から 1 チャンク読む（#1458）。path はコンテナの会話ログの置き場（projects/）の下の「<フォルダ>/<会話の ID>.jsonl」
  z.strictObject({ op: z.literal("talk"), container_id: containerId, path: z.string().regex(/^[^/\\]+\/[A-Za-z0-9_-]{1,128}\.jsonl$/), offset: z.int().min(0) }),
]);
export type CollectRequest = z.infer<typeof collectRequest>;

// 読めなかったものは理由の種類だけを返す。outside_volume は会話ログの実パスが /nd-relay/<コンテナの ID>/ の外にあるもの（設計書の決定 23）
const skipped = z.strictObject({ skipped: z.enum(["unreadable", "too_large", "invalid_json", "rejected_path", "outside_volume"]) });

const collectSession = z.union([
  z.strictObject({
    container_id: containerId,
    // セッションファイルの中身
    file: z.record(z.string(), z.unknown()),
    subagents: z.array(z.strictObject({ path: z.string().min(1), agent_id: agentId, tool_use_id: z.string().min(1).max(128).optional() })),
  }),
  skipped.extend({ container_id: containerId }),
]);

const collectStatus = z.union([
  z.strictObject({ container_id: containerId, session_id: wrapperId, status: z.record(z.string(), z.unknown()) }),
  skipped.extend({ container_id: containerId, session_id: wrapperId }),
]);

// 共有ディレクトリにある問い 1 つの状態。answer は置いてある答えの入力の ID、result は確定した答えの入力の ID と、その答えが通ったか
export const questionState = z.strictObject({
  session_id: wrapperId,
  question_id: questionId,
  open: z.boolean(),
  answer: idOf("inp").nullable(),
  result: z.strictObject({ input_id: idOf("inp"), delivered: z.boolean() }).nullable(),
});
export type QuestionState = z.infer<typeof questionState>;

// 会話の文の受け渡しの状態。phase は、文を待っている（idle）・作業中（busy）・受け取れない（closed）。
// message は置いてある文の、handed は待っていた hook が受け取った文の、入力の ID。landed は、handed の文が会話ログに載ったか（確かめられなければ無い）
export const messageState = z.strictObject({
  session_id: wrapperId,
  phase: z.enum(["idle", "busy", "closed"]),
  message: idOf("inp").nullable(),
  handed: idOf("inp").nullable(),
  landed: z.boolean().optional(),
});
export type MessageState = z.infer<typeof messageState>;

const collectRead = z.strictObject({
  path: z.string().min(1),
  device: z.number(),
  inode: z.number(),
  size: z.int().min(0),
  // readChunk の結果（本文は base64）
  offset: z.int().min(0),
  body: z.string(),
  prev_tail_sha256: z.union([sha256Hex, z.literal("")]),
});

const changedLog = z.strictObject({
  path: z.string().min(1),
  size: z.int().min(0),
  // 最後に書かれた時刻と、作られた時刻（分からなければ 0）。ミリ秒
  modified_at: z.int(),
  created_at: z.int(),
});

export const collectResponse = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("collect"),
    // /nd-relay の下のコンテナ。container.json を読めたか・container.json の name・最後に変わった時刻
    containers: z.array(
      z.strictObject({
        container_id: containerId,
        container_json: z.boolean(),
        container_name: z.string().min(1).max(64).nullable(),
        changed_at: z.int().min(0).nullable(),
        docker_container_id: z.string().min(1).optional(),
      }),
    ),
    sessions: z.array(collectSession),
    statuses: z.array(collectStatus),
    reads: z.array(collectRead),
    // changed_since から後に書かれた会話ログ（本文は読まない）。一覧を作れなかったコンテナは載せない
    changed_logs: z.array(z.strictObject({ container_id: containerId, logs: z.array(changedLog) })).optional(),
    questions: z.array(questionState.extend({ container_id: containerId })).optional(),
    messages: z.array(messageState.extend({ container_id: containerId })).optional(),
  }),
  z.strictObject({ op: z.literal("answer") }),
  // 文を置いた後の状態。コンテナが無ければ null
  z.strictObject({ op: z.literal("message"), state: messageState.nullable() }),
  // 書いた画像の、コンテナの中の絶対パス。その会話が無いか、書けなければ null
  z.strictObject({ op: z.literal("image"), path: z.string().min(1).nullable() }),
  // 消したコンテナの ID の並び
  z.strictObject({ op: z.literal("sweep"), removed: z.array(containerId) }),
  // body は offset からのチャンクの base64（増えていないか、行の途中なら空）。missing は会話ログが無い（gone）か、置き場の外にある・リンクである（outside）
  z.strictObject({ op: z.literal("talk"), body: z.string(), missing: z.enum(["gone", "outside"]).optional() }),
]);
export type CollectResponse = z.infer<typeof collectResponse>;
