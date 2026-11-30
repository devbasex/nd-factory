import { z } from "zod";
import { idOf } from "../ids.ts";

// 一覧のアイテムのページ送りの項目（docs/design/api.md の「ページ送り」）。limit は 1〜100 で、省けば既定の 50。
// cursor は前のページの next_cursor をそのまま渡す不透明な値
const PAGE_LIMIT_MAX = 100;

// 一覧のアイテムの、読むプロジェクトの絞り込み（docs/design/api.md の「ページ送り」の project_ids）。省けば見られるすべて
export const projectsItem = {
  project_ids: z.array(idOf("prj")).min(1).max(PAGE_LIMIT_MAX).optional(),
};

export const pageItem = {
  limit: z.int().min(1).max(PAGE_LIMIT_MAX).optional(),
  cursor: z.string().min(1).optional(),
};
