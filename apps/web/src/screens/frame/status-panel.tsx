import { EntryPage } from "./entry-page.tsx";

// 「ステータス」パネル（issues/3553/design.md の「パネルの出し方」）。640 px 以上のパネルと、640 px 未満のページが同じ中身を描く

/** パネルの中身。所有PC のカードを並べる枠で、カードはまだ無い（#3902・#3903） */
export function StatusPanel() {
  return <div data-part="status-panel" />;
}

/** 640 px 未満で、人のマークのメニューから 1 つで開くページ */
export function StatusPage() {
  return (
    <EntryPage kind="status">
      <StatusPanel />
    </EntryPage>
  );
}
