import type { ComponentProps, ReactNode } from "react";
import type { HasScenarios } from "../../screens/frame/dock-places.ts";
import { DockPanelsContext } from "../../screens/frame/panel-hosts.tsx";
import type { TerminalRow } from "../../screens/local/terminal-panels.ts";
import { type DetailPanelId, type DetailTabId, type EditorPanelId, isDetailPanelId, type SessionIds, type SideKindId } from "../panels.ts";
import { FrameBody } from "./frame-body.tsx";

/** サイドバーのリポジトリのツリーか検索。talk は今見ている会話、openEditor は、その会話のセッションで最後に見たファイルのタブを出す */
type FrameFiles = { kind: Extract<SideKindId, "workspace" | "search">; talk: SessionIds | null; openEditor: () => void };

/** 会話のペインと承認待ちの詳細の中身と題（パネルの配置で描く幅だけで使う） */
export type FrameSessions = {
  // ページのタブに中身を描くルートか。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
  page: boolean;
  // 1 つの会話を描く
  render: (ids: SessionIds) => ReactNode;
  // 承認待ちの詳細を 1 つ描く。出す行は、中身が読む場所（PlaceContext）で決まる
  waiting: () => ReactNode;
  // 実行の詳細を 1 つ描く。path は、開いた実行のセッションの会話のパス
  run: (path: string) => ReactNode;
  // 受け入れテストの詳細を 1 つ描く。path は、開いたセッションの会話のパス
  test: (path: string) => ReactNode;
  // 枠が読んだ一覧から、承認待ちの詳細の題を引く。一覧に無いか、題の無い行では null
  detailTitleOf: (id: DetailPanelId) => string | null;
  // サイドバーに出す承認待ちの一覧を描く
  waitingList: () => ReactNode;
  // サイドバーに出すリポジトリのツリーか検索を描く
  files: (props: FrameFiles) => ReactNode;
  // 開いているファイルを 1 つ描く。name は、そのセッションの名前
  file: (id: EditorPanelId, name: string | null) => ReactNode;
  // 開いているターミナルを 1 つ描く
  terminal: (row: TerminalRow) => ReactNode;
  // タブの題と入力欄の「（名前）へ送る」に出すセッションの名前を引く
  nameOf: (ids: SessionIds) => string | null;
  // 中継の切り替えでつながる会話の、今の会話を引く
  currentOf: (ids: SessionIds) => SessionIds;
  // 会話のつながりが分かっているか。一覧を初めて読み終えるまでは偽
  linksKnown: boolean;
  // その会話に、シナリオの一覧を出すか
  hasScenarios: HasScenarios;
  // その会話の欄に書きかけが残っているか
  hasDraft: (ids: SessionIds) => boolean;
  // ページのタブの題
  pageTitle: string;
};

/** チャットのタブの中身を描く口。会話の部品は、自分の会話を指す横のパネルの中身を、そのパネルの描き先へ描く */
export const chatBodies = (sessions: FrameSessions | undefined, banner: ReactNode, dockPanels: ComponentProps<typeof DockPanelsContext>["value"], titles: Readonly<Partial<Record<DetailTabId, string | null>>>) => ({
  chat: (ids: SessionIds, owner: boolean) => (
    <DockPanelsContext value={dockPanels}>
      <FrameBody owner={owner} banner={banner}>
        {sessions?.render(ids)}
      </FrameBody>
    </DockPanelsContext>
  ),
  nameOf: sessions?.nameOf ?? (() => null),
  currentOf: sessions?.currentOf ?? ((ids: SessionIds) => ids),
  linksKnown: sessions?.linksKnown ?? true,
  hasDraft: sessions?.hasDraft ?? (() => false),
  detailTitleOf: (id: DetailTabId) => titles[id] ?? (isDetailPanelId(id) ? sessions?.detailTitleOf(id) : null) ?? null,
});
