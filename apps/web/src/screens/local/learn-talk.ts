import { createContext, useEffect, useMemo, useState } from "react";
import type { ListRow, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { learnCallsOf } from "../../transcript/learn.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { conversationKey, type KeptDrafts, keptDrafts } from "./kept-draft.ts";
import type { LocalClient, TalkIds } from "./local-session-types.ts";

// 会話の中の学ぶ問いのカード（learn-card.tsx）が読む値。ビギナーモード（トグル guide.beginner_mode と合わせた結果）でだけ作る

type Understanding = ListRow<"understandings.list">;

export type LearnTalk = {
  client: LocalClient;
  io: ScreenIo;
  returnTo: string;
  online: boolean;
  /** カードで出すツールの呼び出しの ID */
  cards: ReadonlySet<string>;
  /** 「自分で説明できた」観点。まだ読めていなければ空 */
  explained: ReadonlySet<string>;
  /** このタブに残す、カードごとの進み */
  steps: KeptDrafts;
};

export const LearnContext = createContext<LearnTalk | null>(null);

const setOf = (joined: string): ReadonlySet<string> => new Set(joined.split(" ").filter((part) => part !== ""));

type Source = { client: LocalClient; io: ScreenIo; returnTo: string; online: boolean; units: readonly DisplayUnit[]; self: string | null; opened: TalkIds };

/** 学ぶ問いのカードの値と、読めた観点を受ける口。通常モードでは learn が null */
export function useLearnTalk({ client, io, returnTo, online, units, self, opened }: Source): { learn: LearnTalk | null; setExplained: (joined: string) => void } {
  const on = useI18n().guideMode === "beginner";
  // 会話が伸びるたびに作り直さないよう、中身が同じなら同じ集まりを渡す
  const calls = useMemo(() => (on ? learnCallsOf(units).join(" ") : ""), [on, units]);
  const cards = useMemo(() => setOf(calls), [calls]);
  const [joined, setExplained] = useState("");
  const explained = useMemo(() => setOf(joined), [joined]);
  // 入力欄の書きかけとは分けて置く。会話の一覧の「書きかけ」の印に数えない
  const steps = useMemo(() => keptDrafts(window.sessionStorage, self, `${conversationKey(opened)}/learn`), [self, opened]);
  const learn = useMemo<LearnTalk | null>(() => (on ? { client, io, returnTo, online, cards, explained, steps } : null), [on, client, io, returnTo, online, cards, explained, steps]);
  return { learn, setExplained };
}

/** 理解の記録を読み、「自分で説明できた」観点を空白でつないで渡す。カードのある会話でだけ置く */
export function LearnStages({ learn: { client, io, returnTo }, onRead }: { learn: LearnTalk; onRead: (joined: string) => void }) {
  const spec = useMemo(
    (): ReadSpec<"R17", Understanding[]> => ({
      reads: [{ op: "understandings.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => rowsOf<Understanding>(parts["understandings.list"]),
    }),
    [returnTo],
  );
  const rows = valueOf(useScreenRead(spec, client, io));
  const joined = rows?.flatMap(({ viewpoint, stage }) => (stage === "explained" ? [viewpoint] : [])).join(" ") ?? null;
  useEffect(() => {
    if (joined !== null) onRead(joined);
  }, [joined, onRead]);
  return null;
}
