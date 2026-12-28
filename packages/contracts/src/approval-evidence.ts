import { z } from "zod";
import { sha256Hex } from "./rows/common.ts";
import { askMaterial, askOption } from "./rows/decisions.ts";
import { githubRepo, utcDateTime } from "./values.ts";

// 承認の証拠（docs/nd-factory/detail/ndf-contract.md の「承認の証拠」）。本人がフロントで答えた承認を、nd ランタイムがミッションのセッションのコンテナに root で書き、NDF が読む。
// JSON Schema（schema/approval-evidence.schema.json）はここから作る。NDF が読む契約なので、項目を変えるときは version を上げる。kind の値を足すか、書かなくなった値を外すだけなら上げない（知らない値の証拠は、NDF がほかの承認に使わない）

/** 証拠と、照合を求める印を置く、コンテナの中のディレクトリ。ミッションのセッションにだけ作る */
export const APPROVAL_EVIDENCE_DIR = "/opt/nd-session/approvals";
/** 照合を求める印のファイルの名前と中身。`all` は、開発の承認の答え方の全部に証拠を求める */
export const APPROVAL_EVIDENCE_MODE = { file: "mode", text: "all\n" } as const;

export const approvalEvidence = z.strictObject({
  version: z.literal(1),
  request_id: z.union([askMaterial.shape.question_id, sha256Hex]).describe("依頼の ID。ndf ask の質問は質問の ID、ほかの承認は人が読んだ資料の要約値"),
  kind: z.enum(["requirement", "design", "release", "irreversible", "other"]).describe("承認の種類（要求・設計・リリース・取り返しのつかない操作・そのほかの人だけが答える承認）"),
  repository: githubRepo.describe("依頼のリポジトリ（owner/name）"),
  issue: z.int().min(1).nullable().describe("依頼の Issue の番号。Issue を持たないリリースと質問は null"),
  pull_request: z.url().nullable().describe("承認する Pull Request の URL。人が読んだ資料が 1 つに決めていなければ null"),
  head: z.string().regex(/^[0-9a-f]{7,64}$/).nullable().describe("人が読んだ資料の、先頭のコミット。資料に無ければ null"),
  answer: askOption.shape.label.nullable().describe("答え。承認は approved、却下は request_changes。質問は選んだ選択肢の名前で、選択肢を選ばず文だけで答えたら null"),
  answered_at: utcDateTime.describe("本人が答えた時刻（UTC）"),
});
export type ApprovalEvidence = z.infer<typeof approvalEvidence>;

/** 証拠 1 件のファイルの名前。同じ依頼へ答え直したら置き換える */
export const approvalEvidenceFile = (evidence: Pick<ApprovalEvidence, "request_id">): string => `${evidence.request_id}.json`;
