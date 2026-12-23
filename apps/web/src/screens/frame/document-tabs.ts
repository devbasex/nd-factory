import type { AddPanelPositionOptions, DockviewApi, IDockviewPanel } from "dockview-react";
import { type LayoutForm, PANEL_KINDS } from "../../ui/panels.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { type DocumentUrl, documentUrlOf } from "../documents/document-url.ts";
import { restGroup } from "./session-tabs.ts";

// 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）を Dockview に開く。先頭のタブに一覧、続けて 1 つの文書を 1 つのタブで置く

/** 一覧と文書のタブのパラメーター。to は、一覧ではリポジトリの節に出すリポジトリと版の URL、文書ではその文書の URL */
export type DocumentParams = { to: string };

/** 一覧と文書のタブの URL */
export const documentUrlOfPanel = (panel: Pick<IDockviewPanel, "params">): string => (panel.params as DocumentParams).to;

/** 開いている文書のタブ */
export const documentTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "document");

/** 見えている組をどれも下限より狭くせずに、右へ幅 minWidth の組を足せるか */
export const hasRoom = (api: DockviewApi, minWidth: number): boolean =>
  api.groups.filter((group) => group.api.isVisible).reduce((sum, group) => sum + group.minimumWidth, minWidth) <= api.width;

/**
 * 文書のパネルを新しく置く場所と幅。会話があればその右に半分の幅で分ける。会話を 2 つ並べていて場所が無ければ、見ている会話と別の会話の組に置く。
 * 会話が無ければページのある組に置く（ページは後で外す）。2 列の形では分けず、サイドバーのほかの組に置く
 */
function newPlace(api: DockviewApi, talk: IDockviewPanel | undefined, form: LayoutForm): { position?: AddPanelPositionOptions; initialWidth?: number } {
  const rest = form === "tablet" ? restGroup(api) : null;
  if (rest !== null) return { position: { referenceGroup: rest } };
  if (talk === undefined) return api.getPanel("session") === undefined ? {} : { position: { referencePanel: "session", direction: "right" } };
  const holdsChat = (group: IDockviewPanel["group"]) => group.panels.some((panel) => panel.api.component === "chat");
  if (!holdsChat(talk.group)) return { position: { referenceGroup: talk.group } };
  const other = hasRoom(api, PANEL_KINDS.document.minWidth) ? undefined : api.groups.find((group) => group !== talk.group && group.api.isVisible && holdsChat(group));
  if (other !== undefined) return { position: { referenceGroup: other } };
  const { width } = talk.group.api;
  return { position: { referenceGroup: talk.group, direction: "right" }, initialWidth: Math.max(PANEL_KINDS.document.minWidth, Math.min(Math.floor(width / 2), width - PANEL_KINDS.chat.minWidth)) };
}

/**
 * R22 の URL の中身を文書のパネルで開く。開いている文書ならそのタブへ移り、版や見出しの違いは同じタブに出す。文書のパネルが無ければ、会話の右に足す。
 * 文書を決めていない URL では一覧のタブを開く
 */
export function showDocument(api: DockviewApi, url: DocumentUrl, talk: IDockviewPanel | undefined, titles: { list: string; document: string }, form: LayoutForm): void {
  const minimumWidth = PANEL_KINDS.document.minWidth;
  let list = api.getPanel("documents");
  // 共有文書の URL はリポジトリを指さないので、同じプロジェクトなら一覧の選び方を変えない
  const listTo: DocumentParams = { to: url.list ?? documentsPath(url.projectId, {}) };
  if (list === undefined) {
    // 一覧だけを閉じていれば、文書のある組の先頭へ戻す
    const group = documentTabs(api)[0]?.group;
    const place = group === undefined ? newPlace(api, talk, form) : { position: { referenceGroup: group, index: 0 } };
    list = api.addPanel({ id: "documents", component: "documents", title: titles.list, minimumWidth, params: listTo, inactive: true, ...place });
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
    api.addPanel({ id: url.id, component: "document", title: titles.document, minimumWidth, params, position: { referenceGroup: group } });
    return;
  }
  if (documentUrlOfPanel(open) !== url.to) open.api.updateParameters(params);
  if (!open.api.isActive) open.api.setActive();
}
