import type { DockviewApi } from "dockview-react";
import type { DetailPanelId, EntryKind } from "../../ui/panels.ts";
import type { CarriedPanels } from "./carried-panels.ts";
import type { CurrentOf } from "./session-tabs.ts";

// 枠との口（panel-dock.ts）とパネルの配置（layout-*.ts）が共に読み書きする、配置の状態。パネルの配置で描かない幅でも読むので、Dockview は型だけを使う。
// 項目を足すときは、型と初期値に 1 行ずつ足す

export type DockState = {
  // 描いている配置の Dockview。描いていなければ null
  api: DockviewApi | null;
  // 最後に描いた配置が外れるときに残したパネル。次に描く形が違えば引き継ぐ
  carried: CarriedPanels | null;
  // 1 つずつ出す幅（パネルの配置で描かない幅）との間を移るときに、前の並べ方の本文にあったフォーカス
  focused: Element | null;
  // つながる会話の今の会話を引く口
  currentOf: CurrentOf;
  // 開いたら固定する詳細（承認待ちの詳細・実行の詳細）か文書のタブの id
  pinning: string | null;
  // 配置を描き終えたら開く、自分の入口から開く種類。無ければ null
  opening: EntryKind | null;
  // 開いているパネルが変わったら呼ぶ、枠の聞き手
  listeners: Set<() => void>;
  // 出現場所と大きさを初期値に戻す。配置が結ぶ
  layout: (api: DockviewApi) => void;
  // 自分の入口から開く種類のパネルを開く。配置が結ぶ
  openEntry: (api: DockviewApi, kind: EntryKind) => void;
  // 承認待ちの詳細を閉じる。配置が結ぶ
  closeDetail: (api: DockviewApi, id: DetailPanelId) => DetailPanelId | null;
};

/** 開いているパネルが変わったことを、枠へ知らせる */
export const reportOpened = ({ listeners }: DockState): void => listeners.forEach((listener) => listener());

/** 配置をまだ描いていないときの状態 */
export function initialDockState(): DockState {
  return {
    api: null,
    carried: null,
    focused: null,
    currentOf: (ids) => ids,
    pinning: null,
    opening: null,
    listeners: new Set(),
    layout: () => {},
    openEntry: () => {},
    closeDetail: () => null,
  };
}
