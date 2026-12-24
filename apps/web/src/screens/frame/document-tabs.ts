import type { DockviewApi, IDockviewPanel } from "dockview-react";
import type { LayoutForm } from "../../ui/panels.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { type DocumentUrl, documentUrlOf } from "../documents/document-url.ts";
import { openPane } from "./panes.ts";

// 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）を Dockview に開く。先頭のタブに一覧、続けて 1 つの文書を 1 つのタブで置く

/** 一覧と文書のタブのパラメーター。to は、一覧ではリポジトリの節に出すリポジトリと版の URL、文書ではその文書の URL */
export type DocumentParams = { to: string };

/** 一覧と文書のタブの URL */
export const documentUrlOfPanel = (panel: Pick<IDockviewPanel, "params">): string => (panel.params as DocumentParams).to;

/** 開いている文書のタブ */
export const documentTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "document");

/**
 * R22 の URL の中身を文書のパネルで開く。開いている文書ならそのタブへ移り、版や見出しの違いは同じタブに出す。文書のパネルが無ければ、サブペインに足す。
 * 文書を決めていない URL では一覧のタブを開く
 */
export function showDocument(api: DockviewApi, url: DocumentUrl, titles: { list: string; document: string }, form: LayoutForm): void {
  let list = api.getPanel("documents");
  // 共有文書の URL はリポジトリを指さないので、同じプロジェクトなら一覧の選び方を変えない
  const listTo: DocumentParams = { to: url.list ?? documentsPath(url.projectId, {}) };
  if (list === undefined) {
    // 一覧だけを閉じていれば、文書のあるペインの先頭へ戻す
    const group = documentTabs(api)[0]?.group;
    const position = group === undefined ? { referenceGroup: openPane(api, "sub", form) } : { referenceGroup: group, index: 0 };
    list = api.addPanel({ id: "documents", component: "documents", title: titles.list, params: listTo, inactive: true, position });
  } else if (url.list !== null || documentUrlOf(documentUrlOfPanel(list))?.projectId !== url.projectId) {
    list.api.updateParameters(listTo);
  }
  const params: DocumentParams = { to: url.to };
  if (url.id === null) {
    if (!list.api.isActive) list.api.setActive();
    return;
  }
  const open = api.getPanel(url.id);
  if (open === undefined) {
    const active = api.activePanel;
    const group = active?.api.component === "document" ? active.group : list.group;
    api.addPanel({ id: url.id, component: "document", title: titles.document, params, position: { referenceGroup: group } });
    return;
  }
  if (documentUrlOfPanel(open) !== url.to) open.api.updateParameters(params);
  if (!open.api.isActive) open.api.setActive();
}
