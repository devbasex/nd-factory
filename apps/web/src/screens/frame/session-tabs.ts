import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { chatPanelId, type LayoutForm, minWidthOf, type SessionIds, sessionOfPanel } from "../../ui/panels.ts";

// チャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）を Dockview に開く・入れ替える・固定する。
// URL が指す会話をタブで開き、つながる会話（中継が切り替えた前後の会話）のタブがあればそこへ移る。無ければフォーカスのある会話の組にプレビューのタブとして足す。プレビューのタブは、次に開いた会話と入れ替わる

/** つながる会話の、今の（最も新しい）会話を引く口。つながりの分からない会話は、そのまま返す */
export type CurrentOf = (ids: SessionIds) => SessionIds;

/** 2 つの会話が、つながる 1 本の会話のものか */
export const isSameTalk = (a: SessionIds, b: SessionIds, currentOf: CurrentOf): boolean => chatPanelId(currentOf(a)) === chatPanelId(currentOf(b));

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
  const group = api.groups.find(({ panels }) => panels.every((panel) => panel.id !== "side"));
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

/** 組の中の位置か、会話の組が無ければサイドバーの右 */
const placeIn = (api: DockviewApi, group: DockviewGroupPanel | null, index?: number) =>
  group !== null ? { referenceGroup: group, ...(index === undefined ? {} : { index }) } : api.getPanel("side") === undefined ? undefined : { referencePanel: "side", direction: "right" as const };

/** 準備の段階（R17 のコンテナと会話がどちらもセッションのコンテナの ID）を開いているタブのうち、動き始めた ids の会話のもの */
function preparingFor(api: DockviewApi, ids: SessionIds): IDockviewPanel | undefined {
  return api.panels.find((panel) => {
    const open = sessionOfPanel(panel.id);
    return open !== null && open.machine_id === ids.machine_id && open.container_id === open.session_id && open.container_id === ids.container_id;
  });
}

/** その会話か、つながる会話を開いているチャットのタブ */
export function tabOfTalk(api: DockviewApi, ids: SessionIds, currentOf: CurrentOf): IDockviewPanel | undefined {
  return api.getPanel(chatPanelId(ids)) ?? chatTabs(api).find((panel) => isSameTalk(sessionOfPanel(panel.id)!, ids, currentOf));
}

/** 重なったタブを外し、見えていたか選んでいたなら、残すタブ（keep）を代わりに見せる。フォーカスのあるほかのパネルは替えない */
function replaceWith(api: DockviewApi, panel: IDockviewPanel, keep: IDockviewPanel): void {
  const active = api.activePanel;
  const visible = panel.api.isVisible;
  api.removePanel(panel);
  if (active === panel || (visible && !keep.api.isVisible)) keep.api.setActive();
  if (active !== undefined && active !== panel && !active.api.isActive) active.api.setActive();
}

/**
 * つながる会話のタブが 2 つ以上あれば 1 つにまとめる。保存した配置を読んだ後と、つながりが後から分かったときに当たる。
 * 書きかけのあるタブ、固定したタブ、左のタブの順に残す。書きかけは捨てないので、2 つ以上にあれば、送るか消すまでそのどれも残す
 */
export function mergeTabs(api: DockviewApi, currentOf: CurrentOf, hasDraft: (ids: SessionIds) => boolean): void {
  const byTalk = new Map<string, IDockviewPanel[]>();
  for (const panel of chatTabs(api)) {
    const key = chatPanelId(currentOf(sessionOfPanel(panel.id)!));
    byTalk.set(key, [...(byTalk.get(key) ?? []), panel]);
  }
  for (const tabs of byTalk.values()) {
    if (tabs.length < 2) continue;
    const drafted = tabs.filter((panel) => hasDraft(sessionOfPanel(panel.id)!));
    const keep = drafted[0] ?? tabs.find((panel) => !isPreview(panel)) ?? tabs[0]!;
    for (const panel of tabs) if (panel !== keep && !drafted.includes(panel)) replaceWith(api, panel, keep);
  }
}

/**
 * 会話をタブで開く。その会話かつながる会話を開いていればそのタブへ移る（focus が偽なら、組の中で選ぶだけで、フォーカスのある組を替えない）。準備の段階のタブが動き始めた会話なら、そのタブを同じ場所で入れ替える。
 * ほかは会話の組にプレビューのタブとして足し、その組のプレビューのタブと入れ替える。ページ（会話のほかのルートの中身）は外す。
 * 会話のつながりがまだ分からない間（linksKnown が偽）は、開いているタブの続きかもしれないので入れ替えず、分かってから dropPreviews で外す
 */
export function showSession(api: DockviewApi, ids: SessionIds, last: DockviewGroupPanel | null, title: string, focus: boolean, form: LayoutForm, currentOf: CurrentOf, linksKnown: boolean): IDockviewPanel {
  const open = tabOfTalk(api, ids, currentOf);
  if (open !== undefined) {
    if (!(focus ? open.api.isActive : open.api.isVisible)) open.api.setActive();
    removePage(api);
    return open;
  }
  const preparing = preparingFor(api, ids);
  const group = preparing?.group ?? talkGroup(api, last, form);
  const replaced = preparing ?? (linksKnown ? group?.panels.find(isPreview) : undefined);
  const index = replaced === undefined || group === null ? undefined : group.panels.indexOf(replaced);
  const position = placeIn(api, group, index);
  const panel = api.addPanel({
    id: chatPanelId(ids),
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

/** 会話 ids のタブがプレビューなら、同じ組のほかのプレビューのタブを外す */
export function dropPreviews(api: DockviewApi, ids: SessionIds, currentOf: CurrentOf): void {
  const shown = tabOfTalk(api, ids, currentOf);
  if (shown === undefined || !isPreview(shown)) return;
  for (const panel of shown.group.panels.filter((other) => other !== shown && isPreview(other))) api.removePanel(panel);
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
