import type { DockviewApi, DockviewGroupPanel, IDockviewPanel } from "dockview-react";
import { chatPanelId, type DockKind, isEditorPanelId, type SessionIds, sessionOfPanel } from "../../ui/panels.ts";
import { pinOpenFile } from "../local/editor-open-files.ts";
import type { OpenHome } from "./panes.ts";

// チャットのタブ（docs/nd-factory/panel-layout.md の「セッションのタブ」）を Dockview に開く・入れ替える・固定する。
// URL が指す会話をタブで開き、つながる会話（中継が切り替えた前後の会話）のタブがあればそこへ移る。無ければ会話の出現場所にプレビューのタブとして足す。プレビューのタブは 1 つだけで、次に開いた会話と入れ替わる

/** つながる会話の、今の（最も新しい）会話を引く口。つながりの分からない会話は、そのまま返す */
export type CurrentOf = (ids: SessionIds) => SessionIds;

/** 2 つの会話が、つながる 1 本の会話のものか */
export const isSameTalk = (a: SessionIds, b: SessionIds, currentOf: CurrentOf): boolean => chatPanelId(currentOf(a)) === chatPanelId(currentOf(b));

/** チャット・文書・承認待ちの詳細・実行の詳細のタブのパラメーター。preview が真のタブは、次に開いた同じ種類の中身と入れ替わる */
export type PreviewParams = { preview?: boolean };

/** プレビューのタブか */
export const isPreview = (panel: Pick<IDockviewPanel, "params">): boolean => (panel.params as PreviewParams | undefined)?.preview === true;

/** プレビューのタブを固定する。固定したタブは、次に開いた中身と入れ替わらない。ファイルのタブは、置き場のファイルも固定する */
export function pinTab(panel: Pick<IDockviewPanel, "params" | "api">): void {
  if (isEditorPanelId(panel.api.id)) pinOpenFile(panel.api.id);
  if (isPreview(panel)) panel.api.updateParameters({ preview: false } satisfies PreviewParams);
}

/** 次に開いた中身と入れ替わるプレビューのタブを種類ごとに 1 つだけにし、ほかは閉じずに固定する。前の配置か前の形から引き継いだタブが重なったときに当たる */
export function keepOnePreview(api: DockviewApi): void {
  const kept = new Set<string>();
  for (const panel of api.panels.filter(isPreview)) {
    if (kept.has(panel.api.component)) pinTab(panel);
    kept.add(panel.api.component);
  }
}

/** group にタブを足す位置。入れ替えるタブ（replaced）が同じペインにあれば、その場所にする */
export const tabPosition = (group: DockviewGroupPanel, replaced: IDockviewPanel | undefined): { referenceGroup: DockviewGroupPanel; index?: number } => ({
  referenceGroup: group,
  ...(replaced?.group === group ? { index: group.panels.indexOf(replaced) } : {}),
});

/** 会話のペイン（チャットのタブかページを持つペイン）か */
export const holdsTalk = (group: DockviewGroupPanel): boolean => group.panels.some((panel) => panel.api.component === "chat" || panel.api.component === "page");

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
 * 会話をタブで開く。その会話かつながる会話を開いていれば、どのペインにあってもそのタブへ移る（shown が visible ならペインの中で選ぶだけで、フォーカスのあるペインを替えない。kept なら、隠れていてもそのままにする）。準備の段階のタブが動き始めた会話なら、そのタブを同じ場所で入れ替える。
 * ほかは会話の出現場所にプレビューのタブとして足し、前のプレビューのタブを、ほかのペインにあっても閉じる。ページ（会話のほかのルートの中身）は外す。
 * 会話のつながりがまだ分からない間（linksKnown が偽）は、開いているタブの続きかもしれないので入れ替えず、分かってから dropPreviews で外す
 */
export function showSession(api: DockviewApi, ids: SessionIds, title: string, shown: "active" | "visible" | "kept", openHome: OpenHome, currentOf: CurrentOf, linksKnown: boolean): IDockviewPanel {
  const open = tabOfTalk(api, ids, currentOf);
  if (open !== undefined) {
    if (shown === "active" ? !open.api.isActive : shown === "visible" && !open.api.isVisible) open.api.setActive();
    removePage(api);
    return open;
  }
  const preparing = preparingFor(api, ids);
  const group = preparing?.group ?? openHome("chat");
  const replaced = preparing ?? (linksKnown ? chatTabs(api).find(isPreview) : undefined);
  const panel = api.addPanel({
    id: chatPanelId(ids),
    component: "chat",
    title,
    params: { preview: replaced === undefined ? true : isPreview(replaced) } satisfies PreviewParams,
    position: tabPosition(group, replaced),
  });
  if (replaced !== undefined) api.removePanel(replaced);
  removePage(api);
  return panel;
}

/** 会話 ids のタブがプレビューなら、ほかのプレビューのタブを、どのペインにあっても外す */
export function dropPreviews(api: DockviewApi, ids: SessionIds, currentOf: CurrentOf): void {
  const shown = tabOfTalk(api, ids, currentOf);
  if (shown === undefined || !isPreview(shown)) return;
  for (const panel of chatTabs(api).filter((other) => other !== shown && isPreview(other))) api.removePanel(panel);
}

/** 会話のほかのルートの中身（ページ）を、出現場所のタブで開く */
export function showPage(api: DockviewApi, title: string, openHome: OpenHome): void {
  const page = api.getPanel("page");
  if (page !== undefined) {
    if (!page.api.isActive) page.api.setActive();
    return;
  }
  api.addPanel({ id: "page", component: "page", title, position: { referenceGroup: openHome("page") } });
}

/** ページのタブを外す。会話・文書・承認待ちの詳細を開いている間は、ページに描く中身が無い */
export function removePage(api: DockviewApi): void {
  const page = api.getPanel("page");
  if (page !== undefined) api.removePanel(page);
}

/** 開いているチャットのタブ（左上のペインから順に） */
export const chatTabs = (api: DockviewApi): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === "chat");

/** 開いている、その種類の詳細のタブ（左上のペインから順に） */
export const detailTabs = (api: DockviewApi, kind: DockKind): IDockviewPanel[] => api.panels.filter((panel) => panel.api.component === kind);
