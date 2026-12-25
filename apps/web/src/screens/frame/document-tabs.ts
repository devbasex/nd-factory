import type { DockviewApi, IDockviewPanel } from "dockview-react";
import type { DocumentUrl } from "../documents/document-url.ts";
import type { OpenHome } from "./panes.ts";

// 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）を Dockview に開く。1 つの文書を 1 つのタブで置く

/** 文書のタブのパラメーター。to はその文書の URL */
export type DocumentParams = { to: string };

/** 文書のタブの URL */
export const documentUrlOfPanel = (panel: Pick<IDockviewPanel, "params">): string => (panel.params as DocumentParams).to;

/** 開いている文書のタブ */
export const documentTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "document");

/**
 * 文書を指す URL の中身を文書のタブで開く。開いている文書ならそのタブへ移り、版や見出しの違いは同じタブに出す。無ければ出現場所に足す。
 * stay は、一覧で版を替えただけか。もう見えている文書なら、フォーカスのあるパネルを替えない
 */
export function showDocument(api: DockviewApi, url: DocumentUrl & { id: string }, title: string, openHome: OpenHome, stay: boolean): void {
  const params: DocumentParams = { to: url.to };
  const open = api.getPanel(url.id);
  if (open === undefined) {
    api.addPanel({ id: url.id, component: "document", title, params, position: { referenceGroup: openHome("document") } });
    return;
  }
  if (documentUrlOfPanel(open) !== url.to) open.api.updateParameters(params);
  if (!open.api.isActive && !(stay && open.api.isVisible)) open.api.setActive();
}
