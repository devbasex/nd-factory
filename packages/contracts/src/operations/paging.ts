import { z } from "zod";
import { idOf } from "../ids.ts";

// 一覧のアイテムのページ送りの項目（docs/nd-factory/detail/contracts.md の「ページ送り」）。limit は 1〜100 で、省けば既定の 50。
// cursor は前のページの next_cursor をそのまま渡す不透明な値
const PAGE_LIMIT_MAX = 100;

// 一覧のアイテムの、読むプロジェクトの絞り込み（docs/nd-factory/detail/contracts.md の「ページ送り」の project_ids）。省けば見られるすべて
export const projectsItem = {
  project_ids: z.array(idOf("prj")).min(1).max(PAGE_LIMIT_MAX).optional(),
};

// 読むプロジェクトを必ず指す一覧のアイテム。省いて見られるすべてを読む形を持たない。サーバーは指したプロジェクトを
// 主体（委任なら委任の範囲との重なり）で認可し、見えるプロジェクトのキーの下からだけ行を読む。見えないプロジェクトを
// 指したアイテムは 404 not_found にする（docs/nd-factory/detail/api.md の「認可」）
export const requiredProjectsItem = {
  project_ids: z.array(idOf("prj")).min(1).max(PAGE_LIMIT_MAX),
};

export const pageItem = {
  limit: z.int().min(1).max(PAGE_LIMIT_MAX).optional(),
  cursor: z.string().min(1).optional(),
};
