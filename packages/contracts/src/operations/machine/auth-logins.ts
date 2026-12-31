import { z } from "zod";
import { idOf } from "../../ids.ts";
import { authLoginPhase, authLoginProblem, authPublicKey, authUrl, authUserCode, imageBuildSteps, NDF_AUTHS_MAX, ndfAccountName, ndfAuthKind, ndfAuthStatus, sealedCode } from "../../rows/local.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { batchItemResult, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#626");

export const AUTH_LOGINS_OPERATIONS = [
  self("machine", "machine.auth_logins.list", "write"),
  self("machine", "machine.auth_reports.create", "write", PERIODIC),
] as const;

// ---- NDF の認証のログイン（#626。machine-auth.md の「フロントからの認証」） ----

// removals は、認証を外す指示と取り消しを受けられる nd ランタイムだけが付ける。付けない前の版には、どちらも返さない
export const authLoginsRequest = z.strictObject({ removals: z.literal(true).optional() });
// requested は始めるログイン、sent は暗号文を受け取るログイン。暗号文は sent のときだけ載る。removal が付いたものは、ログインでなく認証を外す指示
export const machineAuthLogin = z.strictObject({
  login_id: idOf("aul"),
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  state: z.enum(["requested", "sent"]),
  sealed: sealedCode.nullable(),
  removal: z.literal(true).optional(),
});
export type MachineAuthLogin = z.infer<typeof machineAuthLogin>;
// cancelled は、フロントで取り消し、マシンがまだ止め終えたと知らせていないログイン（failed の cancelled を知らせるまで返す）
export const authLoginsResponse = z.strictObject({ logins: z.array(machineAuthLogin).max(NDF_AUTHS_MAX), cancelled: z.array(idOf("aul")).max(NDF_AUTHS_MAX).optional(), request_interval_seconds: requestIntervalSeconds });

// waiting は URL を出したこと（デバイスの形はコード、暗号文を戻す種類は公開鍵を添える）、received は暗号文を受け取ったこと（サーバーは暗号文を消す）。
// preparing は、受け取ったログインの URL を出す前の段階（初回の準備はイメージの組み立ての段を添える。分からなければ null）。準備の間は間隔ごとに送り直し、サーバーはそのたびに期限を延ばす
export const authReport = z.discriminatedUnion("kind", [
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("preparing"), phase: authLoginPhase, steps: imageBuildSteps.nullable() }),
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("waiting"), url: authUrl, user_code: authUserCode.nullable(), public_key: authPublicKey.nullable() }),
  z.strictObject({ login_id: idOf("aul"), kind: z.enum(["received", "succeeded"]) }),
  z.strictObject({ login_id: idOf("aul"), kind: z.literal("failed"), problem: authLoginProblem }),
]);
export type AuthReport = z.infer<typeof authReport>;
// statuses は、知らせる回のマシンの認証の状態のすべて。省くと前の値を保つ
export const authReportsRequest = z
  .strictObject({ reports: z.array(authReport).max(NDF_AUTHS_MAX), statuses: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX).optional() })
  .refine((v) => v.reports.length > 0 || v.statuses !== undefined, { message: "reports か statuses のどちらかを載せる" });
export const authReportsResponse = z.strictObject({ results: z.array(batchItemResult).max(NDF_AUTHS_MAX), request_interval_seconds: requestIntervalSeconds });
