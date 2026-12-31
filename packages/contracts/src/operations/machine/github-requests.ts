import { z } from "zod";
import { idOf } from "../../ids.ts";
import { refusal, type RefusalCause } from "../../refusal.ts";
import { auditGithub } from "../../rows/audit.ts";
import { uuid } from "../../rows/common.ts";
import { githubPublication, githubRepositoryId, githubRequestRow, githubSendProblem, issueUrl } from "../../rows/local.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1597");

export const GITHUB_REQUESTS_OPERATIONS = [
  // GitHub の仲立ちが、本人への依頼・公開の文の結果・扱った書き込みを送り、許可と出してよい文を受け取る。宛先の名前と文は記録に残さない
  self("machine", "machine.github_requests.update", "write", { auditKeys: ["machine_id", "session_id"] }),
] as const;

// ---- GitHub の仲立ち（#1597。docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」） ----

export const GITHUB_ASK_BATCH_MAX = 8;
export const GITHUB_WRITE_BATCH_MAX = 40;
const githubTarget = githubRequestRow.pick({ session_id: true, request_id: true, repository: true, repository_id: true, visibility: true });
/** 本人への依頼 1 件。publication が null なら書き込み先の許可 */
export const githubAsk = z.strictObject({ ...githubTarget.shape, publication: githubPublication.nullable() });
export type GithubAsk = z.infer<typeof githubAsk>;
/**
 * 依頼を断った・待たせている理由と、次にすること。already_asked は同じ依頼がもうある（本人が断ったものと、出せたか分からない文を含む）、
 * visibility_mismatch は公開の範囲と頼み方（許可か文か）が合わない、session_closed は動いているミッションのセッションでない、
 * asks_full は答えを待つ依頼が上限にあり、本人がどれかに答えれば出し直さずに続く
 */
export const GITHUB_ASK_CAUSES = {
  already_asked: { result: "refused", reason: { code: "github_already_asked", status: 409, when: "always", ground: "corruption" }, next: "none" },
  visibility_mismatch: { result: "refused", reason: { code: "github_visibility_mismatch", status: 409, when: "always", ground: "irreversible" }, next: "fix" },
  session_closed: { result: "refused", reason: { code: "github_session_closed", status: 409, when: "always", ground: "corruption" }, next: "none" },
  asks_full: { result: "held", reason: { code: "github_asks_full", status: 409, when: "always", ground: "wait" }, next: "unblock" },
} as const satisfies Record<string, RefusalCause>;
/** 断ったか、待たせている依頼 1 件の結果 */
export const githubAskResult = refusal.extend({ ...githubTarget.pick({ session_id: true, request_id: true }).shape, result: refusal.shape.result.extract(["refused", "held"]) });
export type GithubAskResult = z.infer<typeof githubAskResult>;
/** 出した公開の文の結果。problem が null なら出した */
export const githubSendResult = z.strictObject({ session_id: idOf("ses"), request_id: uuid, url: issueUrl.nullable(), problem: githubSendProblem.nullable() });
export type GithubSendResult = z.infer<typeof githubSendResult>;
/** 仲立ちが扱った書き込み 1 件。操作の記録に 1 行ずつ残す */
export const githubWrite = z.strictObject({ session_id: idOf("ses"), ...auditGithub.shape });
export type GithubWrite = z.infer<typeof githubWrite>;
export const githubRequestsRequest = z.strictObject({ asks: z.array(githubAsk).max(GITHUB_ASK_BATCH_MAX), results: z.array(githubSendResult).max(GITHUB_ASK_BATCH_MAX), writes: z.array(githubWrite).max(GITHUB_WRITE_BATCH_MAX) });
export type GithubRequestsRequest = z.infer<typeof githubRequestsRequest>;
/** 本人が読んで確定した文。1 回だけ渡し、応答が届かなくても渡し直さない（二重に出さない） */
export const githubSend = z.strictObject({ ...githubTarget.shape, publication: githubPublication });
export type GithubSend = z.infer<typeof githubSend>;
/** 渡した後に結果が届かない文。GitHub を読むだけで、送り直さない。since は文を渡した時刻で、これより前からあるものは数えない */
export const githubCheck = z.strictObject({ ...githubSend.shape, since: utcDateTime });
export type GithubCheck = z.infer<typeof githubCheck>;
export const githubRequestsResponse = z.strictObject({
  // このマシンで今効いている、書き込み先の許可の全部。nd ランタイムは持っている許可をこれに置き換える
  grants: z.array(z.strictObject({ session_id: idOf("ses"), repository_id: githubRepositoryId })),
  publications: z.array(githubSend).max(GITHUB_ASK_BATCH_MAX),
  // github_check を知らせた nd ランタイムにだけ載せる。結果が届くまで、同じ文を何度でも渡す
  checks: z.array(githubCheck).max(GITHUB_ASK_BATCH_MAX).optional(),
  // refusal_result を知らせた nd ランタイムにだけ載せる。この要求の依頼のうち、断ったものと待たせているもの。無ければ項目ごと省く
  ask_results: z.array(githubAskResult).max(GITHUB_ASK_BATCH_MAX).optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type GithubRequestsResponse = z.infer<typeof githubRequestsResponse>;
