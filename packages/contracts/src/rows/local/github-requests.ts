import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey, uuid } from "../common.ts";
import { HANDOVER_TITLE_MAX, issueUrl } from "./consultations.ts";

// GitHub の仲立ちの依頼の行

// ---- GitHub の仲立ち（#1597。docs/nd-factory/mission-work.md の「読み書きの範囲と守り」） ----

/** GitHub のリポジトリの数値の ID。名前と持ち主が変わっても変わらない */
export const githubRepositoryId = z.int().min(1);
export const githubVisibility = z.enum(["private", "internal", "public"]);
export type GithubVisibility = z.infer<typeof githubVisibility>;
export const PUBLICATION_BODY_MAX = 20_000;
const publicationBody = z.string().min(1).max(PUBLICATION_BODY_MAX);
/** 公開か internal のリポジトリへ出す文。Issue を作るか、Issue か Pull Request にコメントする */
export const githubPublication = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("issue"), title: z.string().trim().min(1).max(HANDOVER_TITLE_MAX), body: publicationBody }),
  z.strictObject({ action: z.literal("comment"), number: z.int().min(1), body: publicationBody }),
]);
export type GithubPublication = z.infer<typeof githubPublication>;

// 依頼の進み。asked 仲立ちが頼んだ → allowed 本人が許した / denied 断った。公開の文は、許した後に sending マシンへ 1 回だけ渡した → sent 出した / failed 出せなかった
export const githubRequestState = z.enum(["asked", "allowed", "denied", "sending", "sent", "failed"]);
export type GithubRequestState = z.infer<typeof githubRequestState>;
/** 出せなかった理由。repository_changed は宛先か公開の範囲が読んだときと違う、unknown は出せたか分からない */
export const githubSendProblem = z.enum(["repository_changed", "failed", "unknown"]);
export type GithubSendProblem = z.infer<typeof githubSendProblem>;
/** 依頼と許可を残す長さ（秒）。最後に変わってから 7 日 */
export const GITHUB_REQUEST_TTL_SECONDS = 7 * 86_400;

// ミッションのセッションが GitHub へ書く前の、本人への依頼 1 件（MACHINE#<マシン> / GITHUB#<セッション>#<依頼の ID>）。上書き。
// publication が null なら書き込み先の許可で、許可はこのセッションの間だけ効き、取り消せる
export const githubRequestRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  request_id: uuid,
  repository: githubRepo,
  repository_id: githubRepositoryId,
  visibility: githubVisibility,
  publication: githubPublication.nullable(),
  state: githubRequestState,
  // 本人の答えを、マシンへ渡したか
  delivered: z.boolean(),
  url: issueUrl.nullable(),
  problem: githubSendProblem.nullable(),
  // 出せなかった文を、本人が「閉じる」で会話の末尾から外した（#2044）
  dismissed: z.literal(true).optional(),
  created_at: utcDateTime,
  updated_at: utcDateTime,
  expire_at: expireAt,
});
export type GithubRequestRow = z.infer<typeof githubRequestRow>;
export const githubRequestKey = (row: Pick<GithubRequestRow, "machine_id" | "session_id" | "request_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `GITHUB#${row.session_id}#${row.request_id}` });
export const githubRequestCodec = rowCodec({ latest: { version: 1, schema: githubRequestRow }, writeVersion: 1, keyOf: githubRequestKey });
