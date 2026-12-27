import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PanelHosts } from "../../screens/frame/panel-hosts.tsx";
import { ROUTED_KINDS, type RoutedKind, type TalkTarget } from "../panels.ts";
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
function FrameRouted({ kind, body, focused, banner }: { kind: RoutedKind; body: ReactNode; focused: boolean; banner: ReactNode }) {
  return (
    <FrameBody owner={focused} banner={banner} panel={kind}>
      <PageTitleContext value={focused}>{body}</PageTitleContext>
    </FrameBody>
  );
}

type FrameRoutedTabsProps = {
  hosts: PanelHosts;
  routed: RoutedPanels | null;
  paneled: boolean;
  // パネルの配置で、そのパネルが見えているか
  shown: Readonly<Record<RoutedKind, boolean>>;
  banner: ReactNode;
};

/**
 * 設定とヘルプのパネルを描き先へ描く。1 つずつ出す幅では、URL が指すものだけを描く。
 * URL が会話を指している間の設定（前に開いた URL のまま残した中身）は、見えている間だけ描く。見えないパネルは描かず（docs/nd-factory/panel-layout.md の「見えないパネル」）、
 * 隠れた設定が自分の操作の続きで URL を移すなどの動きをしない。ヘルプは読むだけなので、隠れている間も残し、読んでいた文書と位置を保つ
 */
export function FrameRoutedTabs({ hosts, routed, paneled, shown, banner }: FrameRoutedTabsProps): ReactNode {
  return ROUTED_KINDS.map((kind) => {
    const body = routed?.bodies[kind] ?? null;
    const focused = routed?.focus === kind;
    if (body === null || !(focused || (paneled && (kind === "help" || shown[kind])))) return null;
    return createPortal(<FrameRouted kind={kind} body={body} focused={focused} banner={banner} />, hosts[kind], kind);
  });
}
