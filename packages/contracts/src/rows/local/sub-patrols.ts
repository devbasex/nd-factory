import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { githubRepo, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";

// サブリポジトリごとの巡回（docs/nd-factory/detail/ndf-settings.md の「サブリポジトリの巡回」）の値の形と、変更の行。
// 値の正本は、メインのリポジトリの NDF の設定 `queue.sub_patrols` である。NDF の形との変換は packages/core の sub-patrols.ts だけに置く

export const SUB_PATROL_REPOSITORIES_MAX = 32;
export const SUB_PATROL_KINDS_MAX = 16;
export const SUB_PATROL_TRIGGERS_MAX = 32;
// NDF の設定の語（巡回の種類・契機）。読むときは、NDF が足した知らない語も落とさない
const word = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const seconds = z.number().positive().max(Number.MAX_SAFE_INTEGER);
const days = z.number().min(0).max(Number.MAX_SAFE_INTEGER);

// 選べる種類と、種類ごとの頻度。trigger は巡回を始める契機（NDF の頻度の項目）、every はその値で、数え方は NDF と同じ。書かない契機は NDF の既定に任せる
const every = <T extends string, V extends z.ZodType<number>>(trigger: T, value: V) => z.strictObject({ trigger: z.literal(trigger), every: value });
const kindOf = <K extends string, F extends z.ZodType<{ trigger: string; every: number }>>(kind: K, frequency: F) => z.strictObject({ kind: z.literal(kind), frequency: z.array(frequency).max(3) });
const chosenKind = z.discriminatedUnion("kind", [
  kindOf("discover", every("interval_seconds", seconds)),
  kindOf("debt", z.discriminatedUnion("trigger", [every("merged_pulls", z.int().min(0).max(100)), every("days", days), every("audit_days", days)])),
  kindOf("health", every("interval_seconds", seconds)),
  kindOf("stocktake", every("interval_seconds", seconds)),
  kindOf("docs", every("changed_lines", z.int().min(1))),
]);
// 種類の無い「選ぶ」は、NDF では「巡回しない」と同じ値になり、選んだつもりと食い違う。同じ種類を 2 回書いた値は、サーバーが断る
const chosenKinds = z.array(chosenKind).min(1).max(5);

const none = z.strictObject({ mode: z.literal("none") });
const sameAsMain = z.strictObject({ mode: z.literal("same_as_main") });
// 選ぶ値。none は巡回しない、same_as_main はメインと同じ、chosen は種類と頻度を選ぶ
export const subPatrolValue = z.discriminatedUnion("mode", [none, sameAsMain, z.strictObject({ mode: z.literal("chosen"), kinds: chosenKinds })]);
export type SubPatrolValue = z.infer<typeof subPatrolValue>;
// 読んだ値。unset は、メインのリポジトリの設定に、このサブリポジトリの名前が無いこと
export const subPatrolReading = z.discriminatedUnion("mode", [z.strictObject({ mode: z.literal("unset") }), none, sameAsMain, z.strictObject({ mode: z.literal("chosen"), kinds: z.array(z.strictObject({ kind: word, frequency: z.array(z.strictObject({ trigger: word, every: z.number() })).max(SUB_PATROL_TRIGGERS_MAX) })).min(1).max(SUB_PATROL_KINDS_MAX) })]);
export type SubPatrolReading = z.infer<typeof subPatrolReading>;

// 変更 1 つ。expected は、フロントで見ていた値（変更中の値があれば、それ）。宛て先の値がこれと違えば書かない
export const subPatrolChange = z.strictObject({ repository: githubRepo, value: subPatrolValue, expected: subPatrolReading });
export type SubPatrolChange = z.infer<typeof subPatrolChange>;

// サブリポジトリを取得か計画へ加えられない理由（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。サブリポジトリごとに今の理由を 1 つだけ持つ。
// clone_failed は取得できない、patrols_unread はメインのリポジトリの巡回の設定を読めない、patrol_unset は巡回の値がまだ無い、leave_failed は値が無いのに計画から外せない、
// issue_authors_open は公開リポジトリでだれの Issue でも流す設定になっている、join_failed は NDF が計画へ加えなかった。at は、その理由が初めて起きた時刻
export const subProblemCode = z.enum(["clone_failed", "patrols_unread", "patrol_unset", "leave_failed", "issue_authors_open", "join_failed"]);
export type SubProblemCode = z.infer<typeof subProblemCode>;
export const subProblem = z.strictObject({ repository: githubRepo, code: subProblemCode, at: utcDateTime });
export type SubProblem = z.infer<typeof subProblem>;
// プロジェクトの設定の写しのリポジトリの数の上限（SESSION_PROJECT_REPOSITORIES_MAX）と同じにし、理由を切り落とさない
export const SUB_PROBLEMS_MAX = 100;

// 次の巡回の時期（`ndf supervisor --status` の `sub_patrols`）。契機のどれか 1 つに当たれば始まる。
// every は頻度の値、at は時間で決まる次の日時、left は量で決まる次の巡回までの残り。at と left は片方だけが値を持つ
export const subPatrolTimes = z.array(z.strictObject({ kind: word, triggers: z.array(z.strictObject({ trigger: z.string().min(1).max(64), every: z.number(), at: utcDateTime.nullable(), left: z.int().min(0).nullable() })).max(SUB_PATROL_TRIGGERS_MAX) })).max(SUB_PATROL_KINDS_MAX);
export type SubPatrolTimes = z.infer<typeof subPatrolTimes>;

// サブリポジトリごとの、最も新しい変更の在りか（PROJECT#<プロジェクト> / SUB_PATROL#<owner/name の小文字>）。変更の行は、受けた人の PC の下にある。
// チームのほかの人にも変更中の値を返せるよう、変更の行の場所だけを持つ。中身は写さない
export const subPatrolPointerRow = overwriteRow(1, { project_id: idOf("prj"), repository: githubRepo, machine_id: idOf("mch"), change_id: idOf("nsc"), expire_at: expireAt });
export type SubPatrolPointerRow = z.infer<typeof subPatrolPointerRow>;
export const subPatrolPointerKey = (row: Pick<SubPatrolPointerRow, "project_id" | "repository">): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `SUB_PATROL#${row.repository.toLowerCase()}` });
export const subPatrolPointerCodec = rowCodec({ latest: { version: 1, schema: subPatrolPointerRow }, writeVersion: 1, keyOf: subPatrolPointerKey });
