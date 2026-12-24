import { useCallback, useEffect, useMemo, useState } from "react";
import { matchPath, useLocation, useNavigate, useNavigationType } from "react-router";
import { routePath } from "../../routes/route-table.ts";
import { type DockPanelId, type EditorPanelId, editorPanelId, type SessionIds } from "../../ui/panels.ts";
import { PROGRESS_CLOSED_KEY } from "../local/progress-pane.ts";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { type PanelKind, panelOf, withPanel } from "../local/side-panel.tsx";
import type { Place } from "../shared/place.tsx";
import { approvalKey, waitingPath } from "./bell-items.ts";

// 会話の横のパネル（進捗・問い合わせ・エディター）が、それぞれどの場所を出しているか（docs/nd-factory/detail/panel-layout.md の
// 「進捗と問い合わせのパネル」）。URL はフォーカスのあるパネルだけを指すので、ほかのパネルの場所をここで覚える

/** URL の ?panel= の種類ごとの、パネルの配置で出すパネル。エディターは、セッションのコンテナごとのパネルに出す */
const DOCK_OF = { queue: "progress", run: "progress", talk: "progress", approval: "waiting", question: "waiting", verification: "waiting", editor: "editor" } as const satisfies Record<PanelKind, "progress" | "waiting" | "editor">;

/** 会話のページ（R17）のパスか */
export const isSessionPath = (pathname: string): boolean => idsOfPath(pathname) !== null;

/** 会話のページ（R17）のパスが指す会話。ほかのパスでは null */
export function idsOfPath(pathname: string): SessionIds | null {
  const params = matchPath(routePath("R17"), pathname)?.params;
  return params === undefined ? null : { machine_id: params["machineId"]!, container_id: params["containerId"]!, session_id: params["sessionId"]! };
}

/** 行の指定の無い「承認待ち・問い合わせ」（R16）か。640 px 以上では、問い合わせのパネルでなくサイドバーの一覧で開く */
export const isWaitingList = ({ pathname, search }: Pick<Place, "pathname" | "search">): boolean => matchPath(routePath("R16"), pathname) !== null && !new URLSearchParams(search).has("item");

/** URL が指すパネル。会話そのものと、承認待ちの一覧と、ほかのページ（設定など）では null */
function dockPanelOf({ pathname, search }: Pick<Place, "pathname" | "search">): DockPanelId | null {
  if (isWaitingList({ pathname, search })) return null;
  if (matchPath(routePath("R16"), pathname) !== null || matchPath(routePath("R6"), pathname) !== null) return "waiting";
  const ids = idsOfPath(pathname);
  const kind = ids === null ? null : panelOf(search);
  if (ids === null || kind === null) return null;
  const dock = DOCK_OF[kind];
  return dock === "editor" ? editorPanelId(ids) : dock;
}

/** 横のパネルが出している場所。@internal テストが場所を作るのに使う */
export type DockPlaces = {
  readonly progress: Place | null;
  readonly waiting: Place | null;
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
export const NO_PLACES: DockPlaces = { talk: null, pinned: false, url: null, progress: null, waiting: null, editors: {} };

/** そのパネルが出している場所。開いていなければ null */
export const dockPlace = (places: DockPlaces, id: DockPanelId): Place | null => (id === "progress" || id === "waiting" ? places[id] : (places.editors[id] ?? null));

/** 開いている横のパネルと、その場所 */
export const openDocks = (places: DockPlaces): { id: DockPanelId; place: Place }[] =>
  (["progress", "waiting", ...(Object.keys(places.editors) as EditorPanelId[])] as const).flatMap((id) => {
    const place = dockPlace(places, id);
    return place === null ? [] : [{ id, place }];
  });

/** そのパネルの場所を替える。null で閉じる */
function withDock(places: DockPlaces, id: DockPanelId, place: Place | null): DockPlaces {
  if (id === "progress" || id === "waiting") return { ...places, [id]: place };
  const { [id]: _closed, ...others } = places.editors;
  return { ...places, editors: place === null ? others : { ...places.editors, [id]: place } };
}

/** 会話の資料の URL（R17 の ?panel=approval など）が指す、承認待ちの詳細の場所（R16 の ?item=）。資料のタブと根拠・通知は引き継ぐ。ほかの URL はそのまま返す */
function detailPlace(at: Place): Place {
  if (!isSessionPath(at.pathname)) return at;
  const from = new URLSearchParams(at.search);
  const params = new URLSearchParams({ item: approvalKey(from.get("id") ?? "") });
  for (const name of ["tab", "ev", "notice"]) if (from.has(name)) params.set(name, from.get(name)!);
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
  const next = { ...(url === null ? places : withDock(places, url, url === "waiting" ? detailPlace(at) : at)), url, talk, pinned };
  return keepsProgress(places, next, at, byFocus) ? next : { ...next, progress: following(talk) };
}

/** 承認待ちの一覧の場所。id があれば、その依頼の行を選ぶ */
const listPlace = (id: string | null): Place => {
  const [pathname, search] = (id === null ? waitingPath() : waitingPath(approvalKey(id))).split("?");
  return { pathname: pathname!, search: search === undefined ? "" : `?${search}`, state: { stay: true }, key: "" };
};

/** サイドバーの承認待ちの一覧が読む場所。at（問い合わせのパネルか URL の場所）が材料を出していれば、その行を選ぶ */
export function sideListPlace(at: Place | null): Place {
  if (at !== null && matchPath(routePath("R16"), at.pathname) !== null) return at;
  return listPlace((at === null ? null : matchPath(routePath("R6"), at.pathname)?.params["approvalId"]) ?? null);
}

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

/** 覚えた配置で開いていたもの。pin は進捗を固定した会話のパス、talk は会話のペインで選んでいた会話のパス */
type KeptPlaces = { progress: boolean; pin: string | null; talk: string | null };

/** 前の形から引き継ぐときの、フォーカスのあった横のパネル。ほかのパネルにあったか、どこにも無ければ null */
type CarriedFocus = { focus: DockPanelId | null };

/** 引き継いだパネルの場所。中身の部品が作り直されて開いたときと同じに動くので、フォーカスのあったパネルだけがフォーカスを受けるようにする */
function carriedPlaces(places: DockPlaces, { focus }: CarriedFocus): DockPlaces {
  return openDocks(places).reduce((next, { id, place }) => withDock(next, id, { ...place, state: { ...(place.state as object | null), stay: id !== focus, tab: false } }), places);
}

/** 覚えた配置で開いていたパネルを開き直す。URL が指すものを先にする。carried は、配置の形が替わり、前の形で開いていたパネルを引き継ぐときだけ渡す。引き継いだ進捗は、固定しているかも前の形のままにする。問い合わせは、どの行を出していたかを配置に覚えないので、空のまま開き直さない @internal */
export function restored(before: DockPlaces, kept: KeptPlaces, carried: CarriedFocus | null = null): DockPlaces {
  const places = carried === null ? before : carriedPlaces(before, carried);
  const talk = places.talk ?? kept.talk;
  const progress = places.progress ?? (kept.progress ? following(kept.pin ?? talk) : null);
  return {
    ...places,
    talk,
    progress,
    pinned: carried !== null && places.progress !== null ? places.pinned : kept.pin !== null && progress?.pathname === kept.pin,
  };
}

export type DockPanels = {
  places: DockPlaces;
  // 実行が動いている会話の進捗を、利用者が閉じていなければ開く
  offer: (pathname: string) => void;
  // 利用者が閉じていても、最後にフォーカスのあった会話の進捗を開く
  reopen: () => void;
  // パネルを閉じる。URL がそのパネルを指していれば、会話（無ければ一覧）へ移る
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
  const { talk, url, progress, waiting } = now;
  const close = useCallback(
    (id: DockPanelId) => {
      setPlaces((p) => ({ ...withDock(p, id, null), ...(id === "progress" ? { pinned: false } : {}) }));
      if (id === "progress") setClosed(true);
      if (url !== id) return;
      if (talk === null) void navigate(routePath("R2"), { replace: true, state: { showList: true } });
      else void navigate(talk, { replace: true });
    },
    [navigate, setClosed, setPlaces, talk, url],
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
  // 会話の資料の URL で開いたら、承認待ちの詳細の URL にそろえる。会話のタブを閉じても、読み直しても、同じ詳細を指し続ける
  const aligned = enabled && url === "waiting" && waiting !== null && waiting.pathname !== location.pathname ? waiting : null;
  useEffect(() => {
    if (aligned !== null) void navigate({ pathname: aligned.pathname, search: aligned.search }, { replace: true, state: aligned.state });
  }, [aligned, navigate]);
  return useMemo(() => ({ places: now, offer, reopen, close, togglePin, leave, restore }), [now, offer, reopen, close, togglePin, leave, restore]);
}
