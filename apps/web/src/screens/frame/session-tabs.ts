import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { chatPanelId, type LayoutForm, minWidthOf, type SessionIds, sessionOfPanel } from "../../ui/panels.ts";

// チャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）を Dockview に開く・入れ替える・固定する。
// URL が指す会話をタブで開き、無ければフォーカスのある会話の組にプレビューのタブとして足す。プレビューのタブは、次に開いた会話と入れ替わる

/** チャットのタブのパラメーター。preview が真のタブは、次に開いた会話と入れ替わる */
type ChatParams = { preview?: boolean };

/** プレビューのタブか */
export const isPreview = (panel: Pick<IDockviewPanel, "params">): boolean => (panel.params as ChatParams | undefined)?.preview === true;

/** プレビューのタブを固定する。固定したタブは、次に開いた会話と入れ替わらない */
export function pinTab(panel: Pick<IDockviewPanel, "params" | "api">): void {
  if (isPreview(panel)) panel.api.updateParameters({ preview: false } satisfies ChatParams);
}

/** 会話の組（チャットのタブかページを持つ組）か */
export const holdsTalk = (group: DockviewGroupPanel): boolean => group.panels.some((panel) => panel.api.component === "chat" || panel.api.component === "page");

/** 2 列の形の、サイドバーのほかのすべてをまとめた組。閉じたパネルだけが残って見えなくなっていれば、見せる。まだ無ければ null */
export function restGroup(api: DockviewApi): DockviewGroupPanel | null {
  const group = api.groups.find(({ panels }) => panels.every((panel) => panel.id !== "session"));
  if (group?.api.isVisible === false) group.api.setVisible(true);
  return group ?? null;
}

/** 新しいタブを足す組。2 列の形ではサイドバーのほかの組。自由に分けられる形では、フォーカスのある組が会話の組ならそこ、無ければ最後に会話にフォーカスのあった組、それも無ければ会話の組のどれか。会話の組が無ければ、設定のパネルのある組 */
export function talkGroup(api: DockviewApi, last: DockviewGroupPanel | null, form: LayoutForm): DockviewGroupPanel | null {
  if (form === "tablet") return restGroup(api);
  const active = api.activeGroup;
  if (active !== undefined && holdsTalk(active)) return active;
  if (last !== null && api.groups.includes(last) && holdsTalk(last)) return last;
  return api.groups.find(holdsTalk) ?? api.getPanel("settings")?.group ?? null;
}

/** 組の中の位置か、会話の組が無ければセッションの右 */
const placeIn = (api: DockviewApi, group: DockviewGroupPanel | null, index?: number) =>
  group !== null ? { referenceGroup: group, ...(index === undefined ? {} : { index }) } : api.getPanel("session") === undefined ? undefined : { referencePanel: "session", direction: "right" as const };

/** 準備の段階（R17 のコンテナと会話がどちらもセッションのコンテナの ID）を開いているタブのうち、動き始めた ids の会話のもの */
function preparingFor(api: DockviewApi, ids: SessionIds): IDockviewPanel | undefined {
  return api.panels.find((panel) => {
    const open = sessionOfPanel(panel.id);
    return open !== null && open.machine_id === ids.machine_id && open.container_id === open.session_id && open.container_id === ids.container_id;
  });
}

/**
 * 会話をタブで開く。開いていればそのタブへ移る（focus が偽なら、組の中で選ぶだけで、フォーカスのある組を替えない）。準備の段階のタブが動き始めた会話なら、そのタブを同じ場所で入れ替える。
 * ほかは会話の組にプレビューのタブとして足し、その組のプレビューのタブと入れ替える。ページ（会話のほかのルートの中身）は外す
 */
export function showSession(api: DockviewApi, ids: SessionIds, last: DockviewGroupPanel | null, title: string, focus: boolean, form: LayoutForm): IDockviewPanel {
  const id = chatPanelId(ids);
  const open = api.getPanel(id);
  if (open !== undefined) {
    if (!(focus ? open.api.isActive : open.api.isVisible)) open.api.setActive();
    removePage(api);
    return open;
  }
  const preparing = preparingFor(api, ids);
  const group = preparing?.group ?? talkGroup(api, last, form);
  const replaced = preparing ?? group?.panels.find(isPreview);
  const index = replaced === undefined || group === null ? undefined : group.panels.indexOf(replaced);
  const position = placeIn(api, group, index);
  const panel = api.addPanel({
    id,
    component: "chat",
    title,
    minimumWidth: minWidthOf("chat", form),
    params: { preview: replaced === undefined ? true : isPreview(replaced) } satisfies ChatParams,
    ...(position === undefined ? {} : { position }),
  });
  if (replaced !== undefined) api.removePanel(replaced);
  removePage(api);
  return panel;
}

/** 会話のほかのルートの中身（ページ）を、会話の組のタブで開く */
export function showPage(api: DockviewApi, last: DockviewGroupPanel | null, title: string, form: LayoutForm): void {
  const page = api.getPanel("page");
  if (page !== undefined) {
    if (!page.api.isActive) page.api.setActive();
    return;
  }
  const position = placeIn(api, talkGroup(api, last, form));
  api.addPanel({ id: "page", component: "page", title, minimumWidth: minWidthOf("page", form), ...(position === undefined ? {} : { position }) });
}

/** ページのタブを外す。会話・文書・問い合わせのパネルを開いている間は、ページに描く中身が無い */
export function removePage(api: DockviewApi): void {
  const page = api.getPanel("page");
  if (page !== undefined) api.removePanel(page);
}

/** 開いているチャットのタブ（左上の組から順に） */
export const chatTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "chat");
