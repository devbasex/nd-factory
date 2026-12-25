import { z } from "zod";
import type { Translator } from "../../i18n/translate.ts";

// 枠の中の選ぶ部品（element-picker.ts）との受け渡し（docs/nd-factory/element-pick.md の「枠との受け渡し」）。
// 動かしている文書のスクリプトは選ぶ部品のまねができるので、届いた値は信用せず、送り元・形・長さ・範囲を検査する

const nd = z.literal("element-pick");
const px = z.number().int().min(0).max(100_000);
// 範囲を外れた値は切り詰めずに捨てる。切り詰めると、違う要素を指すことがある
export const pickedValues = {
  selector: z.string().min(1).max(300).regex(/^\P{Cc}+$/u),
  text: z.string().max(200),
  width: px,
  height: px,
  frame_width: px,
};
const picked = z.object({
  nd,
  kind: z.literal("picked"),
  ...pickedValues,
  can_widen: z.boolean(),
  can_restore: z.boolean(),
});
// done は、Enter で選び終えた合図。添えるのは人だけなので、フロントはフォーカスを移すだけにする
const reply = z.discriminatedUnion("kind", [z.object({ nd, kind: z.literal("ready") }), z.object({ nd, kind: z.literal("cancel") }), z.object({ nd, kind: z.literal("done") }), picked]);

export type PickedElement = z.infer<typeof picked>;
export type PickReply = z.infer<typeof reply>;
export type PickCommand = { nd: "element-pick"; kind: "start" | "stop" | "widen" | "restore" };

// 帯と入力欄に出す、要素の文の長さ（字）
const NAME_MAX = 24;
const shorten = (text: string) => ([...text].length > NAME_MAX ? `${[...text].slice(0, NAME_MAX).join("")}…` : text);

/** 人に見せる、要素の呼び方。文が無ければ場所で示す */
export const elementName = (t: Translator, { text, selector, width, height }: Pick<PickedElement, "text" | "selector" | "width" | "height">): string =>
  text === "" ? t("screens.documents.pick.elementPlace", { name: selector, width, height }) : t("screens.documents.pick.elementText", { name: shorten(text), width, height });

/** 今の枠の中から届いた知らせ。ほかの送り元と、選ぶ部品のものでない知らせは null、形・長さ・範囲の外れた値は unusable */
export function readPickReply({ data, origin, source }: Pick<MessageEvent, "data" | "origin" | "source">, inner: Window | null): PickReply | "unusable" | null {
  // 隔離した枠の origin はいつも "null" になる
  if (inner === null || source !== inner || origin !== "null") return null;
  if (!z.object({ nd }).safeParse(data).success) return null;
  return reply.safeParse(data).data ?? "unusable";
}
