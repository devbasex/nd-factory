import type { DockviewApi, IDockviewPanel } from "dockview-react";
import type { DocumentUrl } from "../documents/document-url.ts";
import type { OpenHome } from "./panes.ts";
import { isPreview, type PreviewParams, tabPosition } from "./session-tabs.ts";

// 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）を Dockview に開く。1 つの文書を 1 つのタブで置く

/** 文書のタブのパラメーター。to はその文書の URL */
export type DocumentParams = PreviewParams & { to: string };

/** 文書のタブの URL */
export const documentUrlOfPanel = (panel: Pick<IDockviewPanel, "params">): string => (panel.params as DocumentParams).to;

/** 開いている文書のタブ */
export const documentTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "document");

/**
 * 文書を指す URL の中身を文書のタブで開く。開いている文書ならそのタブへ移り、版や見出しの違いは同じタブに出す。無ければ出現場所に足し、前のプレビューのタブを、ほかのペインにあっても閉じる。
 * isNewPreview は、足すタブをプレビューのタブにするか（一覧の行のダブルクリックで開いたら偽）。足すときだけ呼ぶ。
 * stay は、一覧で版を替えただけか。もう見えている文書なら、フォーカスのあるパネルを替えない
 */
export function showDocument(api: DockviewApi, url: DocumentUrl & { id: string }, title: string, openHome: OpenHome, stay: boolean, isNewPreview: (id: string) => boolean): void {
  const open = api.getPanel(url.id);
  if (open === undefined) {
    const replaced = documentTabs(api).find(isPreview);
    const params: DocumentParams = { to: url.to, preview: isNewPreview(url.id) };
    api.addPanel({ id: url.id, component: "document", title, params, position: tabPosition(openHome("document"), replaced) });
    if (replaced !== undefined) api.removePanel(replaced);
    return;
  }
  if (documentUrlOfPanel(open) !== url.to) open.api.updateParameters({ to: url.to } satisfies DocumentParams);
  if (!open.api.isActive && !(stay && open.api.isVisible)) open.api.setActive();
}
