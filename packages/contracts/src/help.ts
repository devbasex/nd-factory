import { z } from "zod";
import { githubRepo } from "./values.ts";

// ヘルプの目次（docs/nd-factory/help.md の「目次のデータ」）。JSON Schema（schema/help.schema.json・help-page.schema.json）はここから作る

/** 2 つのデータの置き場（リポジトリの根からの相対） */
export const HELP_PATH = "docs/nd-factory/help.json";
export const HELP_PAGE_PATH = "docs/nd-factory/help-page.json";

const repository = githubRepo.optional().describe("文書のあるリポジトリ（owner/repo）。書かなければ nd-factory");
const path = z.string().regex(/^[^/]/).describe("文書の場所（リポジトリの根からの相対パス）");
const url = z.string().regex(/^https?:\/\//);
const globs = z.array(z.string().min(1));
const row = {
  title: z.string().min(1).describe("目次に出す日本語の題"),
  summary: z.string().min(1).describe("目次に出す日本語の 1 行の説明"),
  section: z.string().min(1).describe("目次の中の分類"),
};

const helpDocument = z.strictObject({ ...row, repository, path, covers: globs.min(1).describe("文書が説明する機能のコードの範囲（文書のあるリポジトリの git の glob）。NDF の巡回が読む") });
const helpExternal = z.strictObject({ ...row, external: z.literal(true).describe("外部の資料の印。巡回も検査も、行き先を見ない"), url });

/**
 * `help.json` の形。NDF の巡回が読む形（devbasex/ai-plugins の `doc-catalog.schema.json`）の中で、
 * 分類と covers を必須にする。NDF の形に無い項目は足せないので、フロントだけの値は `help-page.json` に置く
 */
export const helpCatalog = z.strictObject({
  version: z.literal(1),
  include: z.array(z.strictObject({ repository, paths: globs.describe("目次に載せる文書の範囲（git の glob）"), exclude: z.array(path).optional().describe("範囲にあっても載せない文書") })),
  documents: z.array(z.union([helpDocument, helpExternal])).describe("目次の行（フロントに出す順）"),
});
export type HelpCatalog = z.infer<typeof helpCatalog>;

const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
// 日本語の題と説明は help.json だけが持つ。ここへ写せないよう、ASCII の文字だけを受ける
const english = z.string().regex(/^[ -~]+$/);
const en = z.strictObject({ title: english, summary: english }).describe("英語の題と説明");

/** `help-page.json` の形。目次の行は、文書ならリポジトリとパス、外部の資料なら URL、分類なら名前で引く */
export const helpPage = z.strictObject({
  version: z.literal(1),
  source: z
    .strictObject({ repository: githubRepo, commit: z.string().regex(/^[0-9a-f]{40}$/), tag: z.string().regex(/^ndf--v\d+\.\d+\.\d+$/) })
    .describe("取り込む NDF の文書の版。Renovate が commit と tag を正式版のタグごとに上げる"),
  sections: z.array(z.strictObject({ section: row.section, id, en: english.describe("英語の名前") })),
  documents: z.array(
    z.strictObject({
      repository,
      path,
      id: id.describe("URL に出る名前。ファイルを動かしても変えない"),
      audience: z.enum(["user", "operator", "contributor"]).describe("読む人（使う人・設置と運用をする人・直す人）"),
      first: z.literal(true).optional().describe("最初に読む 1 本"),
      en,
    }),
  ),
  external: z.array(z.strictObject({ url, en })),
  excluded: z.array(z.strictObject({ repository, path, reason: z.string().min(1).describe("載せない理由") })),
});
export type HelpPage = z.infer<typeof helpPage>;

/** 2 つのデータの行を対にする鍵。同じリポジトリの同じ文書なら同じになる */
export const helpKey = (document: { repository?: string | undefined; path: string }): string => `${document.repository ?? ""}:${document.path}`;
