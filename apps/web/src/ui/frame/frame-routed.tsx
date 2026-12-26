import type { ReactNode } from "react";
import type { RoutedKind, TalkTarget } from "../panels.ts";
import { PageTitleContext } from "../top-bar.tsx";
import { FrameBody } from "./frame-body.tsx";

/** 設定とヘルプのパネルの中身と、開閉・フォーカスの口 */
export type RoutedPanels = {
  // 中身。閉じていれば null
  bodies: Readonly<Record<RoutedKind, ReactNode>>;
  // 今の URL が指すパネル。talk は会話のペインか文書のパネル
  focus: "talk" | RoutedKind;
  // 人がタブを選んだ。target は選んだタブ
  onFocus: (target: TalkTarget | RoutedKind) => void;
  // 設定かヘルプのタブを閉じた。next は、その後に見るタブ
  onClose: (kind: RoutedKind, next: TalkTarget) => void;
};

// 設定かヘルプのパネルの本文。会話の本文と同じ形の欄でパネルの中をスクロールする。同じ組の選んでいないタブは文書から外れる（Dockview の onlyWhenVisible）ので、
// 文書にある main は組を分けない限り 1 つである。本文へ飛ぶリンクの先（id）・知らせの帯・ページの題（h1）は、URL がそのパネルを指す間だけ持つ
export function FrameRouted({ kind, body, focused, banner }: { kind: RoutedKind; body: ReactNode; focused: boolean; banner: ReactNode }) {
  return (
    <FrameBody owner={focused} banner={banner} panel={kind}>
      <PageTitleContext value={focused}>{body}</PageTitleContext>
    </FrameBody>
  );
}
