import { z } from "zod";
import { runtimeUpdateProblem } from "../../rows/local.ts";
import { ownedBy } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#700");

export const RUNTIME_UPDATES_OPERATIONS = [
  self("machine", "machine.runtime_updates.create", "write"),
] as const;

// ---- nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」） ----

// report は、進めている更新の段階か、失敗。省くと、入れる版があるかだけを聞く。
// このルートだけは、最小の版より古い nd ランタイムからも受ける（古い版が自分を更新できるように）
export const runtimeUpdateRequest = z.strictObject({
  report: z
    .strictObject({
      phase: z.enum(["fetching", "verifying", "replacing", "restarting", "failed"]),
      version: z.string().min(1).max(64),
      problem: runtimeUpdateProblem.optional(),
    })
    .refine((v) => (v.phase === "failed") === (v.problem !== undefined), { message: "problem は failed のときだけ" })
    .optional(),
});
export type RuntimeUpdateRequest = z.infer<typeof runtimeUpdateRequest>;
// 配っている版の配布物。manifest は、配布キーで署名した配布のマニフェスト（コンパクト JWS）で、nd ランタイムが自分で確かめる
export const runtimeRelease = z.strictObject({ version: z.string().min(1).max(64), url: z.string().min(1), manifest: z.string().min(1).max(4096) });
export type RuntimeRelease = z.infer<typeof runtimeRelease>;
// wanted は、今入れるか。requested は持ち主がフロントで求めた、auto は自動の更新、null は今は入れない。release が null なら、入れる版が無い
export const runtimeUpdateResponse = z.strictObject({
  release: runtimeRelease.nullable(),
  wanted: z.enum(["requested", "auto"]).nullable(),
  // 自動の更新がオンか。本体の版が変わらない更新（コンテナの部分だけ）を入れるかを、nd ランタイムが決める。機能 runtime_container を知らせた版にだけ載せる
  auto_update: z.boolean().optional(),
  request_interval_seconds: requestIntervalSeconds,
});
export type RuntimeUpdateResponse = z.infer<typeof runtimeUpdateResponse>;
