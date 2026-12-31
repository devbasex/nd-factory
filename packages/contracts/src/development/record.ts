import { z } from "zod";
import { idOf } from "../ids.ts";
import { commitSha, githubRepo, repoPath } from "../values.ts";

// 移行の記録（ndf-home の developments/<日付>-<短い名前>/record.json）の形（issues/3476/design.md の「移行の記録」）。
// 作ったものの ID だけを持つ。どこまで進んだかは書かず、ID と今の状態から毎回決める（packages/core/src/development/next-step.ts）

/** 移行の記録を置く、ndf-home の根のフォルダ */
export const DEVELOPMENTS_FOLDER = "developments";

/** 移行を始めた所 */
export const DEVELOPMENT_ORIGINS = ["conversation", "onboarding", "add_project"] as const;

/**
 * 作るのを頼んだ Issue。key は Issue の文の終わりに残す印で、GitHub へ頼む前に決める。応答が無くても、この印でできていないかを確かめ、二重に作らない。
 * url は、できたことを確かめてから入る
 */
export const askedIssue = z.strictObject({ key: z.uuid(), url: z.url({ protocol: /^https$/ }).optional() });

/**
 * 始めた開発のセッション。key は作成を頼む冪等キーで、頼む前に決める。session_id が無い間は、始まったかをまだ確かめていない。
 * 断られたら消し、次は新しい key で頼む（サーバーは、同じ key には前の断りを返す）
 */
export const startedSession = z.strictObject({ key: z.uuid(), project_id: idOf("prj"), machine_id: idOf("mch"), session_id: idOf("ses").optional() });

/** 知らない項目は落とさずに断る。落として書き戻すと、新しい版が残した ID が消え、二重に作るため */
export const developmentRecord = z.strictObject({
  key: z.uuid(),
  theme: idOf("thm").nullable(),
  from: z.enum(DEVELOPMENT_ORIGINS),
  /** 使うリポジトリ。名前は GitHub に作成を頼む前に、数の ID はあることを確かめた後に入る。made は、空いている名前でこの移行が作ったもの */
  repository: z.strictObject({ name: githubRepo, id: z.int().positive().optional(), made: z.literal(true).optional() }).optional(),
  project_id: idOf("prj").optional(),
  /** 渡してよい印の付いたコミットと、印の ID */
  confirmed: z.strictObject({ commit: commitSha, confirmation_id: z.string().min(1) }).optional(),
  /** 渡す文書を入れたコミットか Pull Request の番号と、置いたフォルダ（docs か、同じパスに別のファイルがあったときの docs/<短い名前>） */
  documents: z.union([z.strictObject({ commit: commitSha, folder: repoPath }), z.strictObject({ pull: z.int().positive(), folder: repoPath })]).optional(),
  ndf_pull: z.int().positive().optional(),
  issues: z.array(askedIssue.extend({ file: repoPath })),
  session: startedSession.optional(),
});
export type DevelopmentRecord = z.infer<typeof developmentRecord>;
