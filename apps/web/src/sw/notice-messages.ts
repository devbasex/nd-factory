import { z } from "zod";

// 通知の、Service Worker と開いているページの間のやり取りの形（docs/nd-factory/detail/web-data.md の「通知と一覧」）。

// 結果の名前と例外の種類の名前。文は空白か記号を含むので、この形に合わない
const result = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/).catch("unknown");
const noticePress = z.object({
  /** 押した時刻（UTC のミリ秒） */
  at: z.number(),
  /** 開いていた窓の数。一覧を読み終えていなければ null */
  windows: z.number().int().nullable(),
  /** 前に出そうとした窓ごとの結果。waiting は終わりを待っている、focused は前に出た、not_focused は成功と返ったが前に出ていない、ほかは例外の種類 */
  focus: z.array(result),
  /** 新しく開いた結果。waiting は終わりを待っている、opened は開いた、no_window は開いた窓が返らない、ほかは例外の種類。開こうとしなければ null */
  opened: result.nullable(),
});
/** 通知を押した後の段階 */
export type NoticePress = z.infer<typeof noticePress>;

/** Service Worker からページへ。listed は依頼の行を一覧に出すよう頼み（返事は添えた port へ送る。確かめの依頼は、その場に出すよう頼むだけで port を添えない）、open は押した通知の指すページを開くよう頼む。presses は通知を押した後の段階を知らせる */
export const noticeRequest = z.discriminatedUnion("type", [
  z.object({ type: z.literal("notice-listed"), tag: z.string() }),
  z.object({ type: z.literal("notice-open"), url: z.string() }),
  z.object({ type: z.literal("notice-presses"), presses: z.array(noticePress) }),
]);
export type NoticeRequest = z.infer<typeof noticeRequest>;

/** ページから Service Worker へ。開いたページと、見えるようになったページが、タブの印を知らせる */
export type NoticeTab = { type: "notice-tab"; tab: string };

/** ページから Service Worker へ。listed は一覧に行が出た、closed は依頼がもう答えを待っていない */
export type NoticeReply = "listed" | "closed";
