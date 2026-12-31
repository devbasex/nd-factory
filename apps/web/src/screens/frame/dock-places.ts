import { useCallback, useEffect, useMemo, useState } from "react";
import { matchPath, useLocation, useNavigate, useNavigationType } from "react-router";
import { routePath } from "../../routes/route-table.ts";
import { type DetailPanelId, detailPanelId, type DetailTabId, type DockPanelId, isDetailPanelId, isDetailTabId, isSessionFilesId, isTalkDetailId, itemOfDetail, type RunPanelId, runPanelId, type SessionFilesId, sessionFilesId, type SessionIds, type TalkDetailId, testPanelId } from "../../ui/panels.ts";
import { PROGRESS_CLOSED_KEY } from "../local/progress-pane.ts";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { type PanelKind, panelOf, runSearchOf, runTarget, testTarget, withPanel } from "../local/side-panel.tsx";
import type { Place } from "../shared/place.tsx";
import { approvalKey, waitingPath } from "./bell-items.ts";

// 会話の横のパネル（進捗・実行の詳細・受け入れテストの詳細・承認待ちの詳細）が、それぞれどの場所を出しているか（docs/nd-factory/detail/panel-layout.md の
// 「進捗と承認待ちの詳細」）。URL はフォーカスのあるパネルだけを指すので、ほかのパネルの場所をここで覚える。
// 開いているファイルのタブは、置き場（screens/local/editor-open-files.ts）が持つので、ここでは URL が指しているセッションだけを持つ

/** URL の ?panel= の種類ごとの、パネルの配置で出すパネル。エディターはセッションで最後に見たファイルのタブに、承認待ちの詳細は行ごとの、実行の詳細と実行の会話は実行ごとの、受け入れテストの詳細はテストごとのパネルに出す。ターミナルは、640 px 未満だけが URL で開き、パネルの配置では会話を指すのと同じに読む（null） */
const DOCK_OF = { queue: "progress", scenarios: "scenarios", run: "run", talk: "run", test: "test", approval: "waiting", question: "waiting", verification: "waiting", editor: "editor", terminal: null } as const satisfies Record<PanelKind, "progress" | "scenarios" | "run" | "test" | "waiting" | "editor" | null>;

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
function dockPanelOf(at: Pick<Place, "pathname" | "search">): DockPanelId | SessionFilesId | null {
  const item = itemOf(at);
  if (item !== null) return detailPanelId(item);
  const ids = idsOfPath(at.pathname);
  const kind = ids === null ? null : panelOf(at.search);
  if (ids === null || kind === null) return null;
  const dock = DOCK_OF[kind];
  if (dock === null) return null;
  if (dock === "editor") return sessionFilesId(ids);
  if (dock === "run") return runIdOf(ids, at.search);
  if (dock === "test") return testIdOf(ids, at.search);
  return dock === "scenarios" ? dock : "progress";
}

/** 受け入れテストの詳細を指す後ろの値の、パネルの id */
function testIdOf(ids: SessionIds, search: string): TalkDetailId {
  const { repo, id } = testTarget(search);
  return testPanelId(ids, repo ?? "", id ?? "");
}

/** 実行の詳細か実行の会話を指す後ろの値の、パネルの id。実行の会話も、その実行の詳細と同じ id にする。どの実行のものでもない会話（計画の判断の会話）は、会話ごとにする */
function runIdOf(ids: SessionIds, search: string): RunPanelId {
  const { repo, name } = runTarget(search);
  const talk = name === null ? new URLSearchParams(search).get("talk") : null;
  return runPanelId(ids, repo ?? "", name ?? (talk === null ? "" : `talk:${talk}`));
}

/** その場所が指す、実行の詳細か受け入れテストの詳細のパネルの id。ほかの場所では null */
export function talkDetailOf(at: Pick<Place, "pathname" | "search">): TalkDetailId | null {
  const id = dockPanelOf(at);
  return id !== null && isTalkDetailId(id) ? id : null;
}

/** 覚えた URL（パスと後ろの値）が指す、実行の詳細か受け入れテストの詳細のパネルの id */
export const talkDetailOfUrl = (to: string): TalkDetailId | null => talkDetailOf(placeOfUrl(to));

function placeOfUrl(to: string): Pick<Place, "pathname" | "search"> {
  const [pathname, search] = to.split("?") as [string, string?];
  return { pathname, search: search === undefined ? "" : `?${search}` };
}

/** URL が指す、承認待ちの一覧の行。R16 の ?item=・R6・会話の資料（R17 の ?panel=approval など）のどれで開いても、同じ依頼なら同じ値にする。ほかの URL では null */
export function itemOf({ pathname, search }: Pick<Place, "pathname" | "search">): string | null {
  if (matchPath(routePath("R16"), pathname) !== null) return new URLSearchParams(search).get("item");
  const approvalId = matchPath(routePath("R6"), pathname)?.params["approvalId"];
  if (approvalId !== undefined) return approvalKey(approvalId);
  const kind = isSessionPath(pathname) ? panelOf(search) : null;
  return kind !== null && DOCK_OF[kind] === "waiting" ? approvalKey(new URLSearchParams(search).get("id") ?? "") : null;
}

/** 横のパネルが出している場所。@internal テストが場所を作るのに使う */
export type DockPlaces = {
  readonly progress: Place | null;
  // 最後にフォーカスのあった会話のシナリオ。ミッションのセッションのほかでは null
  readonly scenarios: Place | null;
  // 開いている承認待ちの詳細ごとの、R16 の場所
  readonly details: Readonly<Record<DetailPanelId, Place>>;
  // 最後に見た承認待ちの詳細。閉じたら null。サイドバーの一覧で、この行に印を付ける
  detail: DetailPanelId | null;
  // 開いている実行の詳細と受け入れテストの詳細ごとの場所。開いたセッションの、会話の URL（R17 の ?panel=run・talk・test）
  readonly runs: Readonly<Record<TalkDetailId, Place>>;
  // 最後に見た実行の詳細か受け入れテストの詳細。閉じたら null。進捗の一覧で、この行に印を付ける
  run: TalkDetailId | null;
  // 最後にフォーカスのあった会話のパス。進捗はこの会話に合わせる
  talk: string | null;
  // 進捗を、今の会話に合わせずに 1 つのセッションに固定しているか
  pinned: boolean;
  // URL が指すパネル。エディターの URL では、そのセッションのファイルのタブ
  url: DockPanelId | SessionFilesId | null;
};

/** @internal */
export const NO_PLACES: DockPlaces = { talk: null, pinned: false, url: null, progress: null, scenarios: null, details: {}, detail: null, runs: {}, run: null };

/** そのパネルが出している場所。開いていなければ null */
export function dockPlace(places: DockPlaces, id: DockPanelId): Place | null {
  if (id === "progress" || id === "scenarios") return places[id];
  return (isDetailPanelId(id) ? places.details[id] : places.runs[id]) ?? null;
}

/** 開いている承認待ちの詳細と、その場所。開いた順 @internal */
export const openDetails = ({ details }: DockPlaces): { id: DetailPanelId; place: Place }[] => (Object.keys(details) as DetailPanelId[]).map((id) => ({ id, place: details[id]! }));

/** 最後に見た承認待ちの詳細。覚えていなければ、後から開いたもの。1 つも開いていなければ null */
export const lastDetail = (places: DockPlaces): { id: DetailPanelId; place: Place } | null => openDetails(places).find(({ id }) => id === places.detail) ?? openDetails(places).at(-1) ?? null;

/** 開いている実行の詳細・受け入れテストの詳細と、その場所。開いた順 */
const openRuns = ({ runs }: DockPlaces): { id: TalkDetailId; place: Place }[] => (Object.keys(runs) as TalkDetailId[]).map((id) => ({ id, place: runs[id]! }));

/** 開いている詳細のタブ（承認待ちの詳細・実行の詳細・受け入れテストの詳細）と、その場所 */
export const openDetailTabs = (places: DockPlaces): { id: DetailTabId; place: Place }[] => [...openDetails(places), ...openRuns(places)];

/** 最後に見た詳細のタブ。承認待ちの詳細を先にし、無ければ実行の詳細か受け入れテストの詳細。1 つも開いていなければ null */
export const lastDetailTab = (places: DockPlaces): { id: DetailTabId; place: Place } | null => lastDetail(places) ?? openRuns(places).find(({ id }) => id === places.run) ?? openRuns(places).at(-1) ?? null;

/** 最後に見た実行の詳細か受け入れテストの詳細の行を指す、後ろの値。containerId のセッションのものでないか、閉じていれば空 */
export function shownRun({ runs, run }: DockPlaces, containerId: string): string {
  const place = run === null ? undefined : runs[run];
  return place === undefined || idsOfPath(place.pathname)?.container_id !== containerId ? "" : runSearchOf(place.search);
}

/** 開いている横のパネルと、その場所 */
export const openDocks = (places: DockPlaces): { id: DockPanelId; place: Place }[] =>
  (["progress", "scenarios", ...openDetailTabs(places).map(({ id }) => id)] as const).flatMap((id) => {
    const place = dockPlace(places, id);
    return place === null ? [] : [{ id, place }];
  });

/** 開いている横のパネルのうち、会話の部品が中身を描くもの（進捗とシナリオ） */
export const talkDocks = (places: DockPlaces): { id: DockPanelId; place: Place }[] => openDocks(places).filter(({ id }) => !isDetailTabId(id));

/** そのパネルの場所を替える。null で閉じる */
function withDock(places: DockPlaces, id: DockPanelId, place: Place | null): DockPlaces {
  if (id === "progress" || id === "scenarios") return { ...places, [id]: place };
  if (isDetailPanelId(id)) {
    const { [id]: _closed, ...others } = places.details;
    return place === null ? { ...places, details: others, detail: places.detail === id ? null : places.detail } : { ...places, details: { ...places.details, [id]: place } };
  }
  const { [id]: _closed, ...others } = places.runs;
  return place === null ? { ...places, runs: others, run: places.run === id ? null : places.run } : { ...places, runs: { ...places.runs, [id]: place } };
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

/** 会話のシナリオの場所。進捗と同じく、フォーカスを移さない。会話が無ければ閉じる */
const scenariosOf = (talk: string | null): Place | null => (talk === null ? null : { pathname: talk, search: withPanel("", { panel: "scenarios" }), state: { stay: true }, key: "" });

/** 開いているシナリオを、最後にフォーカスのあった会話に合わせる。固定は無い */
const withScenarios = (places: DockPlaces): DockPlaces => (places.scenarios === null || places.scenarios.pathname === places.talk ? places : { ...places, scenarios: scenariosOf(places.talk) });

/** URL が at に移った後の進捗（next）を、そのまま残すか。偽なら今の会話に合わせる */
function keepsProgress({ url, talk, pinned, progress }: DockPlaces, at: Place, byFocus: boolean): boolean {
  // 固定を外した後に、前の進捗へのフォーカスの移動が届いたら、今の会話に合わせたままにする
  if (url === "progress") return !byFocus || pinned || talk === at.pathname;
  return pinned || progress === null || progress.pathname === talk;
}

/**
 * 実行の詳細か受け入れテストの詳細を開いても、見ている会話を替えないか。開いている詳細の中を進むか選び直したときと、固定した進捗から開いたとき。
 * 会話のタブを閉じた後に残った詳細を選んでも、会話を開き直さない
 */
function staysBesideTalk({ runs, progress }: DockPlaces, url: DockPlaces["url"], at: Place, pinned: boolean): boolean {
  return url !== null && isTalkDetailId(url) && (runs[url] !== undefined || (pinned && progress?.pathname === at.pathname));
}

/** URL が at に移っても、見ている会話を替えないか */
function keepsTalk(places: DockPlaces, url: DockPlaces["url"], at: Place, { byFocus, pinned }: { byFocus: boolean; pinned: boolean }): boolean {
  // 会話のタブを閉じた後に残ったファイルのタブを選んでも、会話を開き直さない
  if (byFocus && url !== null && isSessionFilesId(url)) return true;
  if (staysBesideTalk(places, url, at, pinned)) return true;
  // 固定した進捗の中を進むときと、フォーカスが資料へ移っただけのときは、見ている会話を替えない
  return places.talk !== null && (byFocus || (url === "progress" && pinned));
}

/** URL が指すパネルを at に置き、最後に見た詳細を合わせる。URL がパネルを指さないか、ファイルのタブを指すなら、今のまま */
function withOpened(places: DockPlaces, url: DockPlaces["url"], at: Place): DockPlaces {
  if (url === null || isSessionFilesId(url)) return places;
  if (isDetailPanelId(url)) return { ...withDock(places, url, detailPlace(at, itemOfDetail(url))), detail: url };
  const opened = withDock(places, url, at);
  return isTalkDetailId(url) ? { ...opened, run: url } : opened;
}

/**
 * URL が at に移った後の、それぞれのパネルの場所。URL が指すパネルはその場所に、進捗は固定していなければ最後にフォーカスのあった会話に合わせ、ほかは今のまま残す。
 * 固定と違うセッションの進捗を開いたら、固定を外す。traveled は「戻る」「進む」で移ったかで、フォーカスの移動だった所へ戻るときも会話を開き直す @internal
 */
export function placeAt(places: DockPlaces, at: Place, traveled = false): DockPlaces {
  const url = dockPanelOf(at);
  const byFocus = !traveled && isByFocus(at);
  const pinned = places.pinned && (url !== "progress" || places.progress?.pathname === at.pathname);
  const talk = isSessionPath(at.pathname) && !keepsTalk(places, url, at, { byFocus, pinned }) ? at.pathname : places.talk;
  const next = withScenarios({ ...withOpened(places, url, at), url, talk, pinned });
  return keepsProgress(next, at, byFocus) ? next : { ...next, progress: following(talk) };
}

/** サイドバーの承認待ちの一覧が読む場所。最後に見た承認待ちの詳細を開いていれば、その行を選ぶ */
export const sideListPlace = ({ details, detail }: DockPlaces): Place => (detail === null ? undefined : details[detail]) ?? { pathname: waitingPath(), search: "", state: null, key: "" };

/** 会話 pathname を閉じたか見つからない後の場所。固定は外す。next は、代わりに見る会話 @internal */
export function withoutSession(places: DockPlaces, pathname: string, next: string | null): DockPlaces {
  const talk = places.talk === pathname ? next : places.talk;
  const { progress } = places;
  return withScenarios({
    ...places,
    talk,
    ...(progress?.pathname === pathname ? { progress: following(talk), pinned: false } : {}),
  });
}

/** 覚えた配置で開いていたもの。pin は進捗を固定した会話のパス、talk は会話のペインで選んでいた会話のパス、details は承認待ちの詳細、runs は実行の詳細・受け入れテストの詳細と、覚えた URL */
type KeptPlaces = { progress: boolean; scenarios: boolean; pin: string | null; talk: string | null; details: readonly DetailPanelId[]; runs: readonly { id: TalkDetailId; to: string }[] };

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
  const runs = Object.fromEntries(kept.runs.map(({ id, to }) => [id, { ...placeOfUrl(to), state: BY_FOCUS, key: "" }]));
  return {
    ...places,
    talk,
    progress,
    scenarios: places.scenarios ?? (kept.scenarios ? scenariosOf(talk) : null),
    runs: { ...runs, ...places.runs },
    details: { ...details, ...places.details },
    pinned: carried !== null && places.progress !== null ? places.pinned : kept.pin !== null && progress?.pathname === kept.pin,
  };
}

export type DockPanels = {
  places: DockPlaces;
  // 実行が動いている会話の進捗を、利用者が閉じていなければ開く
  offer: (pathname: string) => void;
  // 利用者が閉じていても、最後にフォーカスのあった会話の進捗とシナリオを開く
  reopen: () => void;
  // パネルを閉じる。URL がそのパネルを指していれば、会話へ移る。会話が無ければ残った詳細のタブへ、それも無ければ一覧へ移る
  close: (id: DockPanelId) => void;
  // 承認待ちの詳細の場所だけを外す。URL は変えないので、移り先は呼ぶ側が決める（layout-close.ts の closeDetail）
  drop: (id: DetailPanelId) => void;
  // 進捗を今のセッションに固定するか、固定を外して今の会話に合わせる
  togglePin: () => void;
  leave: (pathname: string, next: string | null) => void;
  restore: (kept: KeptPlaces, carried: CarriedFocus | null) => void;
};

/** 会話のシナリオの一覧を出すか。まだ分からなければ null */
export type HasScenarios = (ids: SessionIds) => boolean | null;

/** シナリオを閉じたことを覚える鍵 */
const SCENARIOS_CLOSED_KEY = "nd-scenarios-pane-closed";

/** URL が進捗を指す間の、URL と違う進捗の場所。同じなら null */
const movedProgress = ({ url, progress }: DockPlaces, pathname: string): Place | null => (url === "progress" && progress !== null && progress.pathname !== pathname ? progress : null);

/** URL が指す詳細の、URL と違う場所。同じか、詳細を指していなければ null */
function movedDetail(places: DockPlaces, pathname: string): Place | null {
  const shown = places.url !== null && isDetailPanelId(places.url) ? dockPlace(places, places.url) : null;
  return shown === null || shown.pathname === pathname ? null : shown;
}

/** 会話の横のパネルの場所を覚える。enabled は、パネルの配置で描く幅か。シナリオは、hasScenarios の会話を見ている間、利用者が閉じていなければいつも開く */
export function useDockPanels(enabled: boolean, hasScenarios: HasScenarios = () => false): DockPanels {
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
  const [scenariosClosed, setScenariosClosed] = useRememberedFlag(SCENARIOS_CLOSED_KEY);
  let now = kept.places;
  if (enabled && kept.seen !== location) {
    now = placeAt(kept.places, location, traveled);
    setKept({ places: now, seen: location });
  }
  const opened = enabled && now.url === "progress";
  useEffect(() => {
    if (opened) setClosed(false);
  }, [opened, location, setClosed]);
  const opensScenarios = enabled && now.url === "scenarios";
  useEffect(() => {
    if (opensScenarios) setScenariosClosed(false);
  }, [opensScenarios, location, setScenariosClosed]);
  // 出す会話か分かるまでは、覚えた配置か URL で開いたものをそのまま残す
  const talkIds = now.talk === null ? null : idsOfPath(now.talk);
  const offersScenarios = enabled && talkIds !== null && hasScenarios(talkIds);
  const places = useMemo((): DockPlaces => {
    if (offersScenarios === false) return now.scenarios === null ? now : { ...now, scenarios: null };
    return now.scenarios === null && offersScenarios === true && !scenariosClosed ? { ...now, scenarios: scenariosOf(now.talk) } : now;
  }, [now, offersScenarios, scenariosClosed]);

  const offer = useCallback((pathname: string) => setPlaces((p) => (closed || p.progress !== null || p.talk !== pathname ? p : { ...p, progress: queueAt(pathname) })), [closed, setPlaces]);
  const reopen = useCallback(() => {
    setClosed(false);
    setScenariosClosed(false);
    setPlaces((p) => (p.progress === null ? { ...p, progress: following(p.talk) } : p));
  }, [setClosed, setScenariosClosed, setPlaces]);
  const leave = useCallback((pathname: string, next: string | null) => setPlaces((p) => withoutSession(p, pathname, next)), [setPlaces]);
  const restore = useCallback((kept: KeptPlaces, carried: CarriedFocus | null) => setPlaces((p) => restored(p, kept, carried)), [setPlaces]);
  const { talk, url } = now;
  const close = useCallback(
    (id: DockPanelId) => {
      setPlaces((p) => ({ ...withDock(p, id, null), ...(id === "progress" ? { pinned: false } : {}) }));
      if (id === "progress") setClosed(true);
      if (id === "scenarios") setScenariosClosed(true);
      if (url !== id) return;
      const left = lastDetailTab(withDock(now, id, null))?.place;
      if (talk !== null) void navigate(talk, { replace: true });
      else if (left !== undefined) void navigate({ pathname: left.pathname, search: left.search }, { replace: true, state: BY_FOCUS });
      else void navigate(routePath("R2"), { replace: true, state: { showList: true } });
    },
    [navigate, now, setClosed, setScenariosClosed, setPlaces, talk, url],
  );
  // URL が替わるのは次の描き直しなので、外した詳細を指したままにしない。残すと、次の詳細を開くと読んで、ほかのプレビューのタブを入れ替える（layout-sync.ts の replacedDetail）
  const drop = useCallback((id: DetailPanelId) => setPlaces((p) => ({ ...withDock(p, id, null), url: p.url === id ? null : p.url })), [setPlaces]);
  const togglePin = useCallback(
    () => setPlaces((p) => (p.pinned ? { ...p, pinned: false, progress: p.progress?.pathname === p.talk ? p.progress : following(p.talk) } : { ...p, pinned: true })),
    [setPlaces],
  );
  // 進捗を見ている間に出すセッションが替わったら（固定を外したときなど）、URL も合わせる
  const moved = enabled ? movedProgress(now, location.pathname) : null;
  useEffect(() => {
    if (moved !== null) void navigate({ pathname: moved.pathname, search: moved.search }, { replace: true, state: BY_FOCUS });
  }, [moved, navigate]);
  // R6 か会話の資料の URL で開いたら、承認待ちの詳細の URL にそろえる。会話のタブを閉じても、読み直しても、同じ詳細を指し続ける
  const aligned = enabled ? movedDetail(now, location.pathname) : null;
  useEffect(() => {
    if (aligned !== null) void navigate({ pathname: aligned.pathname, search: aligned.search }, { replace: true, state: aligned.state });
  }, [aligned, navigate]);
  return useMemo(() => ({ places, offer, reopen, close, drop, togglePin, leave, restore }), [places, offer, reopen, close, drop, togglePin, leave, restore]);
}
