import { useCallback, useEffect, useMemo, useState } from "react";
import { matchPath, useLocation, useNavigate, useNavigationType } from "react-router";
import { routePath } from "../../routes/route-table.ts";
import { type DetailPanelId, detailPanelId, type DockPanelId, type EditorPanelId, editorPanelId, isDetailPanelId, itemOfDetail, type SessionIds } from "../../ui/panels.ts";
import { PROGRESS_CLOSED_KEY } from "../local/progress-pane.ts";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { type PanelKind, panelOf, withPanel } from "../local/side-panel.tsx";
import type { Place } from "../shared/place.tsx";
import { approvalKey, waitingPath } from "./bell-items.ts";

// 会話の横のパネル（進捗・承認待ちの詳細・エディター）が、それぞれどの場所を出しているか（docs/nd-factory/detail/panel-layout.md の
// 「進捗と承認待ちの詳細」）。URL はフォーカスのあるパネルだけを指すので、ほかのパネルの場所をここで覚える

/** URL の ?panel= の種類ごとの、パネルの配置で出すパネル。エディターはセッションのコンテナごとの、承認待ちの詳細は行ごとのパネルに出す */
const DOCK_OF = { queue: "progress", run: "progress", talk: "progress", approval: "waiting", question: "waiting", verification: "waiting", editor: "editor" } as const satisfies Record<PanelKind, "progress" | "waiting" | "editor">;

/** 会話のページ（R17）のパスか */
export const isSessionPath = (pathname: string): boolean => idsOfPath(pathname) !== null;

/** 会話のページ（R17）のパスが指す会話。ほかのパスでは null */
export function idsOfPath(pathname: string): SessionIds | null {
  const params = matchPath(routePath("R17"), pathname)?.params;
  return params === undefined ? null : { machine_id: params["machineId"]!, container_id: params["containerId"]!, session_id: params["sessionId"]! };
}

/** 行の指定の無い「承認待ち・問い合わせ」（R16）か。640 px 以上では、サイドバーの一覧で開く */
export const isWaitingList = ({ pathname, search }: Pick<Place, "pathname" | "search">): boolean => matchPath(routePath("R16"), pathname) !== null && !new URLSearchParams(search).has("item");

/** URL が指すパネル。会話そのものと、承認待ちの一覧と、ほかのページ（設定など）では null */
function dockPanelOf(at: Pick<Place, "pathname" | "search">): DockPanelId | null {
  const item = itemOf(at);
  if (item !== null) return detailPanelId(item);
  const ids = idsOfPath(at.pathname);
  const kind = ids === null ? null : panelOf(at.search);
  if (ids === null || kind === null) return null;
  return DOCK_OF[kind] === "editor" ? editorPanelId(ids) : "progress";
}

/** URL が指す、承認待ちの一覧の行。R16 の ?item=・R6・会話の資料（R17 の ?panel=approval など）のどれで開いても、同じ依頼なら同じ値にする。ほかの URL では null */
function itemOf({ pathname, search }: Pick<Place, "pathname" | "search">): string | null {
  if (matchPath(routePath("R16"), pathname) !== null) return new URLSearchParams(search).get("item");
  const approvalId = matchPath(routePath("R6"), pathname)?.params["approvalId"];
  if (approvalId !== undefined) return approvalKey(approvalId);
  const kind = isSessionPath(pathname) ? panelOf(search) : null;
  return kind !== null && DOCK_OF[kind] === "waiting" ? approvalKey(new URLSearchParams(search).get("id") ?? "") : null;
}

/** 横のパネルが出している場所。@internal テストが場所を作るのに使う */
export type DockPlaces = {
  readonly progress: Place | null;
  // 開いている承認待ちの詳細ごとの、R16 の場所
  readonly details: Readonly<Record<DetailPanelId, Place>>;
  // 最後に見た承認待ちの詳細。閉じたら null。サイドバーの一覧で、この行に印を付ける
  detail: DetailPanelId | null;
  // 開いているエディターごとの、開いた会話の場所
  readonly editors: Readonly<Record<EditorPanelId, Place>>;
  // 最後にフォーカスのあった会話のパス。進捗はこの会話に合わせる
  talk: string | null;
  // 進捗を、今の会話に合わせずに 1 つのセッションに固定しているか
  pinned: boolean;
  // URL が指すパネル
  url: DockPanelId | null;
};

/** @internal */
export const NO_PLACES: DockPlaces = { talk: null, pinned: false, url: null, progress: null, details: {}, detail: null, editors: {} };

/** そのパネルが出している場所。開いていなければ null */
export const dockPlace = (places: DockPlaces, id: DockPanelId): Place | null => (id === "progress" ? places.progress : ((isDetailPanelId(id) ? places.details[id] : places.editors[id]) ?? null));

/** 開いている承認待ちの詳細と、その場所。開いた順 */
export const openDetails = ({ details }: DockPlaces): { id: DetailPanelId; place: Place }[] => (Object.keys(details) as DetailPanelId[]).map((id) => ({ id, place: details[id]! }));

/** 最後に見た承認待ちの詳細。覚えていなければ、後から開いたもの。1 つも開いていなければ null */
export const lastDetail = (places: DockPlaces): { id: DetailPanelId; place: Place } | null => openDetails(places).find(({ id }) => id === places.detail) ?? openDetails(places).at(-1) ?? null;

/** 開いている横のパネルと、その場所 */
export const openDocks = (places: DockPlaces): { id: DockPanelId; place: Place }[] =>
  (["progress", ...openDetails(places).map(({ id }) => id), ...(Object.keys(places.editors) as EditorPanelId[])] as const).flatMap((id) => {
    const place = dockPlace(places, id);
    return place === null ? [] : [{ id, place }];
  });

/** そのパネルの場所を替える。null で閉じる */
function withDock(places: DockPlaces, id: DockPanelId, place: Place | null): DockPlaces {
  if (id === "progress") return { ...places, progress: place };
  if (isDetailPanelId(id)) {
    const { [id]: _closed, ...others } = places.details;
    return place === null ? { ...places, details: others, detail: places.detail === id ? null : places.detail } : { ...places, details: { ...places.details, [id]: place } };
  }
  const { [id]: _closed, ...others } = places.editors;
  return { ...places, editors: place === null ? others : { ...places.editors, [id]: place } };
}

/** 行 item の承認待ちの詳細の場所（R16 の ?item=）。R6 と会話の資料の URL もこの形にそろえ、行の指し方（会話の資料の panel・id）だけを替え、資料のタブ・根拠・通知とほかの後ろの値は引き継ぐ */
function detailPlace(at: Place, item: string): Place {
  if (matchPath(routePath("R16"), at.pathname) !== null) return at;
  const params = new URLSearchParams({ item });
  for (const [name, value] of new URLSearchParams(at.search)) if (!["item", "panel", "id"].includes(name)) params.set(name, value);
  return { ...at, pathname: routePath("R16"), search: `?${params}` };
}

/** フォーカスの移動で URL を合わせたときの、履歴の状態。中身を開き直したのではないので、会話もフォーカスも動かさない */
export const BY_FOCUS = { stay: true, byFocus: true } as const;
/** フォーカスの移動で合わせた URL か */
export const isByFocus = ({ state }: Pick<Place, "state">): boolean => (state as { byFocus?: unknown } | null)?.byFocus === true;

/** 会話の進捗の場所。利用者が開いたのではないので、フォーカスを移さない */
const queueAt = (pathname: string): Place => ({ pathname, search: withPanel("", { panel: "queue" }), state: { stay: true }, key: "" });

/** 今の会話に合わせた進捗。会話が無ければ閉じる */
const following = (talk: string | null): Place | null => (talk === null ? null : queueAt(talk));

/** URL が at に移った後の進捗（next）を、そのまま残すか。偽なら今の会話に合わせる */
function keepsProgress(before: DockPlaces, { url, talk, pinned, progress }: DockPlaces, at: Place, byFocus: boolean): boolean {
  // 固定を外した後に、前の進捗へのフォーカスの移動が届いたら、今の会話に合わせたままにする
  if (url === "progress") return !byFocus || pinned || talk === at.pathname;
  if (pinned || progress === null) return true;
  // 実行の詳細から「戻る」で会話へ戻ったら、進捗の一覧へ戻す
  const left = !byFocus && before.url === "progress" && url === null && isSessionPath(at.pathname);
  return progress.pathname === talk && !left;
}

/**
 * URL が at に移った後の、それぞれのパネルの場所。URL が指すパネルはその場所に、進捗は固定していなければ最後にフォーカスのあった会話に合わせ、ほかは今のまま残す。
 * 固定と違うセッションの進捗を開いたら、固定を外す。traveled は「戻る」「進む」で移ったかで、フォーカスの移動だった所へ戻るときも会話を開き直す @internal
 */
export function placeAt(places: DockPlaces, at: Place, traveled = false): DockPlaces {
  const url = dockPanelOf(at);
  const byFocus = !traveled && isByFocus(at);
  const pinned = places.pinned && (url !== "progress" || places.progress?.pathname === at.pathname);
  // 固定した進捗の中を進むときと、フォーカスが資料へ移っただけのときは、見ている会話を替えない
  const keepsTalk = places.talk !== null && (byFocus || (url === "progress" && pinned));
  const talk = isSessionPath(at.pathname) && !keepsTalk ? at.pathname : places.talk;
  const detail = url !== null && isDetailPanelId(url) ? url : null;
  const opened = url === null ? places : withDock(places, url, detail === null ? at : detailPlace(at, itemOfDetail(detail)));
  const next = { ...opened, detail: detail ?? opened.detail, url, talk, pinned };
  return keepsProgress(places, next, at, byFocus) ? next : { ...next, progress: following(talk) };
}

/** サイドバーの承認待ちの一覧が読む場所。最後に見た承認待ちの詳細を開いていれば、その行を選ぶ */
export const sideListPlace = ({ details, detail }: DockPlaces): Place => (detail === null ? undefined : details[detail]) ?? { pathname: waitingPath(), search: "", state: null, key: "" };

/** 会話 pathname を閉じたか見つからない後の場所。固定は外し、その会話のエディターは閉じる。next は、代わりに見る会話 @internal */
export function withoutSession(places: DockPlaces, pathname: string, next: string | null): DockPlaces {
  const talk = places.talk === pathname ? next : places.talk;
  const { progress, editors } = places;
  return {
    ...places,
    talk,
    ...(progress?.pathname === pathname ? { progress: following(talk), pinned: false } : {}),
    editors: Object.fromEntries(Object.entries(editors).filter(([, place]) => place.pathname !== pathname)),
  };
}

/** 覚えた配置で開いていたもの。pin は進捗を固定した会話のパス、talk は会話のペインで選んでいた会話のパス、details は承認待ちの詳細 */
type KeptPlaces = { progress: boolean; pin: string | null; talk: string | null; details: readonly DetailPanelId[] };

/** 前の形から引き継ぐときの、フォーカスのあった横のパネル。ほかのパネルにあったか、どこにも無ければ null */
type CarriedFocus = { focus: DockPanelId | null };

/** 引き継いだパネルの場所。中身の部品が作り直されて開いたときと同じに動くので、フォーカスのあったパネルだけがフォーカスを受けるようにする */
function carriedPlaces(places: DockPlaces, { focus }: CarriedFocus): DockPlaces {
  return openDocks(places).reduce((next, { id, place }) => withDock(next, id, { ...place, state: { ...(place.state as object | null), stay: id !== focus, tab: false } }), places);
}

/** 覚えた配置で開いていたパネルを開き直す。URL が指すものを先にする。carried は、配置の形が替わり、前の形で開いていたパネルを引き継ぐときだけ渡す。引き継いだ進捗は、固定しているかも前の形のままにする @internal */
export function restored(before: DockPlaces, kept: KeptPlaces, carried: CarriedFocus | null = null): DockPlaces {
  const places = carried === null ? before : carriedPlaces(before, carried);
  const talk = places.talk ?? kept.talk;
  const progress = places.progress ?? (kept.progress ? following(kept.pin ?? talk) : null);
  // 開いていた詳細は、id が指す行で開き直す。利用者が開いたのではないので、フォーカスを移さない
  const details = Object.fromEntries(kept.details.map((id) => [id, { pathname: waitingPath(), search: `?${new URLSearchParams({ item: itemOfDetail(id) })}`, state: BY_FOCUS, key: "" }]));
  return {
    ...places,
    talk,
    progress,
    details: { ...details, ...places.details },
    pinned: carried !== null && places.progress !== null ? places.pinned : kept.pin !== null && progress?.pathname === kept.pin,
  };
}

export type DockPanels = {
  places: DockPlaces;
  // 実行が動いている会話の進捗を、利用者が閉じていなければ開く
  offer: (pathname: string) => void;
  // 利用者が閉じていても、最後にフォーカスのあった会話の進捗を開く
  reopen: () => void;
  // パネルを閉じる。URL がそのパネルを指していれば、会話へ移る。会話が無ければ残った承認待ちの詳細へ、それも無ければ一覧へ移る
  close: (id: DockPanelId) => void;
  // 進捗を今のセッションに固定するか、固定を外して今の会話に合わせる
  togglePin: () => void;
  leave: (pathname: string, next: string | null) => void;
  restore: (kept: KeptPlaces, carried: CarriedFocus | null) => void;
};

/** 会話の横のパネルの場所を覚える。enabled は、パネルの配置で描く幅か */
export function useDockPanels(enabled: boolean): DockPanels {
  const location = useLocation();
  const navigate = useNavigate();
  const traveled = useNavigationType() === "POP";
  // 場所と、それを求めた URL の場所は 1 つの state に置く。別に置くと、offer などの更新が残っている間に URL が移ったとき、
  // React が残りの更新を当て直して場所だけを前の値へ戻し、移った先を開かないままになる
  const [kept, setKept] = useState<{ places: DockPlaces; seen: Place | null }>({ places: NO_PLACES, seen: null });
  const setPlaces = useCallback((change: (places: DockPlaces) => DockPlaces) => {
    setKept((k) => {
      const places = change(k.places);
      return places === k.places ? k : { ...k, places };
    });
  }, []);
  const [closed, setClosed] = useRememberedFlag(PROGRESS_CLOSED_KEY);
  let now = kept.places;
  if (enabled && kept.seen !== location) {
    now = placeAt(kept.places, location, traveled);
    setKept({ places: now, seen: location });
  }
  const opened = enabled && now.url === "progress";
  useEffect(() => {
    if (opened) setClosed(false);
  }, [opened, location, setClosed]);

  const offer = useCallback((pathname: string) => setPlaces((p) => (closed || p.progress !== null || p.talk !== pathname ? p : { ...p, progress: queueAt(pathname) })), [closed, setPlaces]);
  const reopen = useCallback(() => {
    setClosed(false);
    setPlaces((p) => (p.progress === null ? { ...p, progress: following(p.talk) } : p));
  }, [setClosed, setPlaces]);
  const leave = useCallback((pathname: string, next: string | null) => setPlaces((p) => withoutSession(p, pathname, next)), [setPlaces]);
  const restore = useCallback((kept: KeptPlaces, carried: CarriedFocus | null) => setPlaces((p) => restored(p, kept, carried)), [setPlaces]);
  const { talk, url, progress } = now;
  const close = useCallback(
    (id: DockPanelId) => {
      setPlaces((p) => ({ ...withDock(p, id, null), ...(id === "progress" ? { pinned: false } : {}) }));
      if (id === "progress") setClosed(true);
      if (url !== id) return;
      const left = lastDetail(withDock(now, id, null))?.place;
      if (talk !== null) void navigate(talk, { replace: true });
      else if (left !== undefined) void navigate({ pathname: left.pathname, search: left.search }, { replace: true, state: BY_FOCUS });
      else void navigate(routePath("R2"), { replace: true, state: { showList: true } });
    },
    [navigate, now, setClosed, setPlaces, talk, url],
  );
  const togglePin = useCallback(
    () => setPlaces((p) => (p.pinned ? { ...p, pinned: false, progress: p.progress?.pathname === p.talk ? p.progress : following(p.talk) } : { ...p, pinned: true })),
    [setPlaces],
  );
  // 進捗を見ている間に出すセッションが替わったら（固定を外したときなど）、URL も合わせる
  const moved = enabled && url === "progress" && progress !== null && progress.pathname !== location.pathname ? progress : null;
  useEffect(() => {
    if (moved !== null) void navigate({ pathname: moved.pathname, search: moved.search }, { replace: true, state: BY_FOCUS });
  }, [moved, navigate]);
  // R6 か会話の資料の URL で開いたら、承認待ちの詳細の URL にそろえる。会話のタブを閉じても、読み直しても、同じ詳細を指し続ける
  const shown = enabled && url !== null && isDetailPanelId(url) ? dockPlace(now, url) : null;
  const aligned = shown !== null && shown.pathname !== location.pathname ? shown : null;
  useEffect(() => {
    if (aligned !== null) void navigate({ pathname: aligned.pathname, search: aligned.search }, { replace: true, state: aligned.state });
  }, [aligned, navigate]);
  return useMemo(() => ({ places: now, offer, reopen, close, togglePin, leave, restore }), [now, offer, reopen, close, togglePin, leave, restore]);
}
