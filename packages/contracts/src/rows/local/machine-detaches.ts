import { z } from "zod";
import { capacity } from "../../capacity.ts";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { overwriteRow, type RowKey, sha256Hex, uuid } from "../common.ts";

// つながっている PC の切り離し（docs/nd-factory/detail/pc-stops.md の「つながっている PC の切り離しの受け渡し」）。
// 進みはマシンの行の detach、変更の一覧と選んだ答えは別の行に置く。マシンの行は要求のたびに書き直すので、大きくしない

/** 変更の一覧の上限。1 件は最大でも約 1.5 KB で、答えを合わせても DynamoDB の 1 行（400 KB）に収まる */
export const DETACH_CHANGES_MAX = 200;
const DETACH_PATH_MAX = 300;

/** 残し方。push する・PC に書き出す・捨てる */
export const detachChoice = z.enum(["push", "export", "discard"]);
export type DetachChoice = z.infer<typeof detachChoice>;

// 確かめた数と、中身の要約値（数が同じままの書き足しに気づくため）
const counted = {
  changes: z.int().min(0),
  commits: z.int().min(0),
  stashes: z.int().min(0),
  digest: sha256Hex,
};

/**
 * PC に残っている変更の 1 件。change_id は PC が付ける、同じ場所なら変わらない ID。repository はセッションのメインリポジトリ、path は作業場所からの場所（表示に使う）。
 * kind はリポジトリ・リポジトリの外に置いたファイル・よけてある前の作業場所・中を読めない作業場所。choices は選べる残し方、unknown は数えられない所があるか
 */
export const detachChange = z.strictObject({
  change_id: sha256Hex,
  session_id: idOf("ses"),
  repository: githubRepo.nullable(),
  kind: z.enum(["repo", "files", "earlier", "volume"]),
  path: z.string().max(DETACH_PATH_MAX),
  choices: z.array(detachChoice).min(1).max(detachChoice.options.length),
  unknown: z.boolean(),
  ...counted,
});
export type DetachChange = z.infer<typeof detachChange>;
export const detachChanges = z
  .array(detachChange)
  .max(DETACH_CHANGES_MAX)
  .refine((changes) => new Set(changes.map(({ change_id }) => change_id)).size === changes.length, { message: "change_id が重なっている" });

/** 変更の 1 件に選んだ答え。数と要約値は、利用者が確かめた一覧のもの */
export const detachAnswer = z.strictObject({ change_id: sha256Hex, choice: detachChoice, ...counted });
export type DetachAnswer = z.infer<typeof detachAnswer>;

/** 一覧を送り直した理由。中身が変わった・選んだとおりに残せなかった */
export const detachRelistCause = z.enum(["changed", "save_failed"]);
/** 一覧を作れなかった理由。Docker を呼べない・一覧の上限を超えた */
export const detachFailure = z.enum(["docker_unavailable", "too_many_changes"]);

/** 持ち主が選ぶ、登録を解除する理由の種類 */
export const ownerRemovalKind = z.enum(["no_longer_used", "compromised"]);

/**
 * 切り離しの進み。stopping は PC が止めて変更を数え終えるまで、choosing は答えを待っている、answered は答えを受けて PC がまだ取りかかっていない、
 * saving は PC が選んだとおりに残している（終えると PC が登録の解除を頼むので、行ごと消える）、failed は一覧を作れなかった
 */
export const machineDetach = z.strictObject({
  detach_id: uuid,
  phase: z.enum(["stopping", "choosing", "answered", "saving", "failed"]),
  problem: z.enum([...detachRelistCause.options, ...detachFailure.options]).nullable(),
  // problem が too_many_changes のときの、今の値・上限・減らし方。前の版の nd ランタイムが知らせた進みには無い
  capacity: capacity.optional(),
  removal_kind: ownerRemovalKind,
  // 最後に進んだ時刻
  at: utcDateTime,
});
export type MachineDetach = z.infer<typeof machineDetach>;

// マシンごとに 1 行（MACHINE#<マシン> / DETACH_CHANGES）。PC が一覧を送るたびに上書きし、答えを空に戻す
export const detachChangesRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  detach_id: uuid,
  changes: detachChanges,
  answers: z.array(detachAnswer).max(DETACH_CHANGES_MAX).nullable(),
  updated_at: utcDateTime,
});
export type DetachChangesRow = z.infer<typeof detachChangesRow>;
export const detachChangesKey = (row: Pick<DetachChangesRow, "machine_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: "DETACH_CHANGES" });
export const detachChangesCodec = rowCodec({ latest: { version: 1, schema: detachChangesRow }, writeVersion: 1, keyOf: detachChangesKey });
