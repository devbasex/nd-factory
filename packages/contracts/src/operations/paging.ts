import { z } from "zod";

// 一覧のアイテムのページ送りの項目（docs/design/api.md の「ページ送り」）。limit は 1〜100 で、省けば既定の 50。
// cursor は前のページの next_cursor をそのまま渡す不透明な値
const PAGE_LIMIT_MAX = 100;

export const pageItem = {
  limit: z.int().min(1).max(PAGE_LIMIT_MAX).optional(),
  cursor: z.string().min(1).optional(),
};
