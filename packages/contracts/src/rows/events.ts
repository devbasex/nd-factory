import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { githubIssueRef, utcDateTime } from "../values.ts";
import { ISSUE_STEP, type RowKey, seqKey, versionlessRow } from "./common.ts";

// db-events の行（進捗の事象）。スプリントと一緒に廃止し（#632）、サービスはこの表を読み書きしない。
// 表と保存済みの行は消さないので、行の形だけを残す（rows/sprints.ts と同じ）

// 進捗の事象の種類。課題の状態の移りと、レーンの割り当て・続き・取り消しの求め・取り消し・失敗
const progressEventKind = z.enum(["assigned", "resumed", "canceling", "canceled", "failed", "running", "waiting_human", "stopped", "done", "partial", "unreadable"]);

// 進捗の事象（PROJECT#<プロジェクト>#SPRINT#<スプリント> / SEQ#<連番>）。連番はスプリントの中で 1 から上がる
export const progressEventRow = versionlessRow(1, {
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  seq: z.int().min(1),
  generation: z.int().min(0),
  kind: progressEventKind,
  occurred_at: utcDateTime,
  // 課題の事象だけが持つ、課題・工程・PR の番号。止まった理由の文は持たない（持ち主だけに見せるため）
  issue: githubIssueRef.optional(),
  step: ISSUE_STEP.optional(),
  pr: z.int().min(1).optional(),
});
export type ProgressEventRow = z.infer<typeof progressEventRow>;
export const progressEventKey = (row: Pick<ProgressEventRow, "project_id" | "sprint_id" | "seq">): RowKey => ({ pk: `PROJECT#${row.project_id}#SPRINT#${row.sprint_id}`, sk: `SEQ#${seqKey(row.seq)}` });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const progressEventCodec = rowCodec({ latest: { version: 1, schema: progressEventRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: progressEventKey });
