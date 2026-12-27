import { z } from "zod";
import { idOf } from "../ids.ts";
import { ndfAccountName } from "../rows/local.ts";

// 通り道の形のうち、認証と文書の範囲。Claude アカウントのログインの待ちのコンテナを操作する

export const JOBS = {} as const;

export const OPERATIONS = [
  // ログインの待ちのコンテナを、本体のひな形で起こす。同じログインの残りは先に消す
  z.strictObject({ name: z.literal("login_container_create"), login_id: idOf("aul") }),
  // 待ちのコンテナの中で、ログインの 1 段目（claude-url）か 2 段目（claude-code）を打つ。input は、2 段目が標準入力で受ける認証コード。結果は commandOutcome
  z.strictObject({ name: z.literal("login_container_exec"), login_id: idOf("aul"), command: z.enum(["claude-url", "claude-code"]), account: ndfAccountName, input: z.string().max(65_536).optional() }),
  // 待ちのコンテナを消す。login_id が null なら、このマシンに残っているものをすべて消す
  z.strictObject({ name: z.literal("login_container_remove"), login_id: idOf("aul").nullable() }),
] as const;
