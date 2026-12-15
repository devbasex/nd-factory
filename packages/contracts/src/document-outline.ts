import { z } from "zod";
import { gitBranch, repoDirectory, repoPath } from "./values.ts";

// 文書ビューアが読むリポジトリの文書（docs/nd-factory/detail/documents.md）。目次のファイルの形と、リポジトリごとの設定の値

/** 文書の置き場の直下に置く目次のファイルの名前 */
export const OUTLINE_FILE = "nd-docs.json";

/** 目次の段の数。一番上を 1 段目と数える */
export const OUTLINE_DEPTH = 3;

const title = z.string().min(1).max(300);

export type OutlineNode = { readonly title?: string | undefined; readonly path?: string | undefined; readonly children?: readonly OutlineNode[] | undefined };

// path は目次のファイルからの相対。path と title のどちらかを必ず持つ
const nodeOf = (depth: number): z.ZodType<OutlineNode> =>
  z
    .strictObject({
      title: title.optional(),
      path: repoPath.optional(),
      children: (depth < OUTLINE_DEPTH ? z.array(nodeOf(depth + 1)) : z.never()).optional(),
    })
    .refine((node) => node.title !== undefined || node.path !== undefined, { message: "title か path が要る" });

export const documentOutline = z.strictObject({ version: z.literal(1), documents: z.array(nodeOf(1)) });

/** 読むブランチ。null はリポジトリの既定のブランチ */
export const docBranch = gitBranch.nullable();

/** 文書の置き場 */
export const docPaths = z.array(repoDirectory).min(1).max(10);

/** 設定していないリポジトリの文書の置き場 */
export const DEFAULT_DOC_PATHS: readonly string[] = ["docs"];
