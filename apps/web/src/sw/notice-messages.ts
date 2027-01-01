import { z } from "zod";

// 通知の、Service Worker と開いているページの間のやり取りの形（docs/nd-factory/detail/web-data.md の「通知と一覧」）。

/** Service Worker からページへ。listed は依頼の行を一覧に出すよう頼み（返事は添えた port へ送る）、open は押した通知の指すページを開くよう頼む */
export const noticeRequest = z.discriminatedUnion("type", [z.object({ type: z.literal("notice-listed"), tag: z.string() }), z.object({ type: z.literal("notice-open"), url: z.string() })]);
export type NoticeRequest = z.infer<typeof noticeRequest>;

/** ページから Service Worker へ。開いたページが、タブの印を知らせる */
export type NoticeTab = { type: "notice-tab"; tab: string };

/** ページから Service Worker へ。listed は一覧に行が出た、closed は依頼がもう答えを待っていない */
export type NoticeReply = "listed" | "closed";
