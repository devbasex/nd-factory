import { z } from "zod";
import { idOf } from "../../ids.ts";
import { rowCodec } from "../../row-codec.ts";
import { commitSha, githubRepo, repoDirectory, utcDateTime } from "../../values.ts";
import { expireAt, overwriteRow, type RowKey } from "../common.ts";
import { sessionProblem } from "./session-problems.ts";

// 相談の、既存のプロジェクトへ伝えることと、push していない差分の行

// 仕事のリポジトリの相談のセッションの印（docs/nd-factory/mission-work.md の「相談のコンテナ」）。web は、Web の検索を許すかを選んでいた前の行に残る値で、使わない（Web はいつも使える）。
// folder は、theme.md がまだ無いテーマ（「テーマにする」「新しく考えはじめる」）で、AI が theme.md の案を置くフォルダ。今あるテーマの相談には無い。
// materials は、人が「材料を足す」で選んだプロジェクト（docs/nd-factory/mission-work.md の「材料を足す」）。選んでいなければ無い。
// mission は、「新しいセッション」で始めたミッションのセッション（docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// 1 人がいくつでも持て、ブランチ mission/<セッションの ID> を既定のブランチから起こし、区切りのコミットを Pull Request でマージする。theme_id は始めたときに付けた新しい ID
export const CONSULTATION_MATERIALS_MAX = 5;
export const consultation = z.strictObject({ theme_id: idOf("thm"), web: z.boolean().optional(), folder: repoDirectory.optional(), materials: z.array(idOf("prj")).max(CONSULTATION_MATERIALS_MAX).optional(), mission: z.literal(true).optional() });
/** ミッションのセッションのブランチ。セッションごとに 1 つで、既定のブランチから起こす */
export const missionBranch = (sessionId: string): string => `mission/${sessionId}`;
export type Consultation = z.infer<typeof consultation>;
// 最後に指示した push。problem は失敗の種類で、失敗していなければ null。base は、人が読んだ差分の元のコミット（空のリポジトリなら null）。
// base を知らない前の版で指示した push には無い
export const consultationPush = z.strictObject({ commit: commitSha, base: commitSha.nullable().optional(), state: z.enum(["pushing", "pushed", "failed"]), problem: sessionProblem.nullable() });

// ---- 既存のプロジェクトへ伝える（docs/nd-factory/mission-work.md の「開発へ渡す」） ----

// 1 回に渡す Issue の数の上限（方針の見直しの Issue を除く）と、題と本文の長さの上限
export const HANDOVER_ISSUES_MAX = 5;
export const HANDOVER_TITLE_MAX = 256;
export const HANDOVER_BODY_MAX = 8_000;
// 方針（MVV）の見直しを頼むとき、ほかの Issue の本文の末尾に付ける前提の行。{mvv_issue} は、先に作った見直しの Issue の番号に替わる。
// 人はこの行も含めて読む。替わるのは番号だけである
export const MVV_ISSUE_REF = "{mvv_issue}";
export const MVV_PREREQUISITE = `\n\n## 着手の条件\n\n- after: #${MVV_ISSUE_REF}\n`;
export const handoverText = z.strictObject({ title: z.string().trim().min(1).max(HANDOVER_TITLE_MAX), body: z.string().min(1).max(HANDOVER_BODY_MAX + MVV_PREREQUISITE.length) });
export type HandoverText = z.infer<typeof handoverText>;
// 渡す文。mvv は方針の見直しの Issue で、頼まなければ null。作るのは mvv が先で、issues はその後に並べた順
export const handoverTexts = z.strictObject({ issues: z.array(handoverText).min(1).max(HANDOVER_ISSUES_MAX), mvv: handoverText.nullable() });
export type HandoverTexts = z.infer<typeof handoverTexts>;
// 作った Issue の URL
export const issueUrl = z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).max(300);
// 最後に指示した、既存のプロジェクトへ渡す Issue。private は人が読んだときの送信先の公開の範囲、count は作る Issue の数（方針の見直しを含む）。
// texts は、nd ランタイムへ渡すまでだけ持つ。渡したら消し、もう一度は渡さない（応答が無くても二重に作らない）。
// waiting は渡す前、creating は渡した後、created は全部を作った、failed は作れなかった（urls は途中までに作ったもの）
export const consultationHandover = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  private: z.boolean(),
  count: z.int().min(1).max(HANDOVER_ISSUES_MAX + 1),
  texts: handoverTexts.optional(),
  state: z.enum(["waiting", "creating", "created", "failed"]),
  urls: z.array(issueUrl).max(HANDOVER_ISSUES_MAX + 1),
  problem: sessionProblem.nullable(),
});
export type ConsultationHandover = z.infer<typeof consultationHandover>;

// ---- 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」） ----

// 1 つの差分のファイルの数と、差分の本文の合計（UTF-8 のバイト）の上限。超えたら complete を偽にし、フロントから push させない
export const CONSULTATION_DIFF_FILES_MAX = 100;
export const CONSULTATION_DIFF_BYTES_MAX = 192 * 1024;
/** 差分の本文の合計（UTF-8 のバイト）。nd ランタイムが切るときと、API が受けるときに数える */
export const diffBytes = (files: readonly { patch: string | null }[]): number => files.reduce((sum, f) => sum + (f.patch === null ? 0 : new TextEncoder().encode(f.patch).length), 0);
// 変わったファイル 1 つ。patch は `git diff` の @@ から後の本文で、文字でないファイル（画像など）は null
export const consultationDiffFile = z.strictObject({ path: z.string().min(1).max(1024), change: z.enum(["added", "modified", "deleted"]), patch: z.string().nullable() });
// commit は作業場所の先頭、base は GitHub から最後に取り込んだブランチと共通の祖先（空のリポジトリなら null）。
// behind は、GitHub のブランチが base より先へ進んでいる（ほかの所で書かれた）。complete が偽なら、上限を超えて全部を載せていない
// 本文の合計の上限は、受けるとき（machine-endpoint.ts）に確かめる。JSON Schema に出る形は refinement を使わない
export const consultationDiff = z.strictObject({ commit: commitSha, base: commitSha.nullable(), behind: z.boolean(), complete: z.boolean(), files: z.array(consultationDiffFile).max(CONSULTATION_DIFF_FILES_MAX) });
export type ConsultationDiff = z.infer<typeof consultationDiff>;

// 相談の、push していない差分の行（MACHINE#<マシン> / DIFF#<セッションの ID>）。nd ランタイムが送った最新の差分で丸ごと上書きし、差分が無くなるか、
// セッションを削除すると消す。会話と同じく、最後に届いてから 7 日で消える
export const consultationDiffRow = overwriteRow(1, {
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  diff: consultationDiff,
  received_at: utcDateTime,
  expire_at: expireAt,
});
export type ConsultationDiffRow = z.infer<typeof consultationDiffRow>;
export const consultationDiffKey = (row: Pick<ConsultationDiffRow, "machine_id" | "session_id">): RowKey => ({ pk: `MACHINE#${row.machine_id}`, sk: `DIFF#${row.session_id}` });
export const consultationDiffCodec = rowCodec({ latest: { version: 1, schema: consultationDiffRow }, writeVersion: 1, keyOf: consultationDiffKey });
