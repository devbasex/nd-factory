import { createContext } from "react";

/** 詳細のタブ（承認待ちの詳細・実行の詳細・受け入れテストの詳細。docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」）の中身が、自分のタブへ知らせる口 */
export type DetailTab = {
  // タブに出す題（その行か実行かテストの題）。まだ分からないか、見られない依頼では null
  named: (title: string | null) => void;
  // 開いた行が見つからないか、見られない。URL がほかへ移ったら、タブを外す
  gone: () => void;
  // この詳細を出さない（フィーチャートグルが Off）。URL が指していても、すぐタブを外す
  close: () => void;
};

/** パネルの配置で描く幅だけ渡す。ほかの幅では null */
export const DetailTabContext = createContext<DetailTab | null>(null);
