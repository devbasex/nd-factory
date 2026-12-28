import { useContext, useEffect, useMemo } from "react";
import { FeatureFlagsContext, type FeatureFlagValues } from "../../app/feature-flags.ts";
import { type DockPanels, talkDocks } from "../frame/dock-places.ts";
import { DockPanelsContext } from "../frame/panel-hosts.tsx";
import { SessionTabContext } from "../frame/session-tab.ts";
import { hasScenarioPanel } from "../mission/mission-scenarios.tsx";
import { type Place, usePlace } from "../shared/place.tsx";
import type { ContainerRow, SessionRow, TalkIds } from "./local-session-types.ts";
import { conversationWith } from "./session-chain.ts";
import { type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { sessionPath } from "./session-nav.tsx";
import { type PanelKind, panelOf } from "./side-panel.tsx";

/** フィーチャートグルが Off で出さないパネル */
type HiddenKinds = ReadonlySet<PanelKind>;

/** 後ろの値が指すパネル。受け入れテストの詳細とシナリオとターミナルは、フィーチャートグルが Off の間は出さない */
function shownKind(search: string, hidden: HiddenKinds): PanelKind | null {
  const kind = panelOf(search);
  return kind === null || hidden.has(kind) ? null : kind;
}

const hiddenKinds = (flags: FeatureFlagValues, scenariosOn: boolean): HiddenKinds =>
  new Set<PanelKind>([...(flags.get("acceptance_tests") === true ? [] : (["test"] as const)), ...(flags.get("terminal_panel") === true ? [] : (["terminal"] as const)), ...(scenariosOn ? [] : (["scenarios"] as const))]);

/** この会話の中身を出す、横のパネル。横のパネルは、切り替わる前の会話の URL で開いたままのことがあるので、つながるどの会話を指していても、この会話のものとして描く */
const docksOf = (dock: DockPanels | null, ownPaths: ReadonlySet<string>) => (dock === null ? [] : talkDocks(dock.places).filter(({ place }) => ownPaths.has(place.pathname)));

/** 会話の中に描くパネル（requested）と、進捗の、URL の後ろの値と種類。パネルの配置で描かない幅では、実行の詳細も同じ欄に描く */
function panelPlaces(location: Place, dock: DockPanels | null, progressPlace: Place | null, hidden: HiddenKinds) {
  if (dock === null) {
    const kind = shownKind(location.search, hidden);
    return { requested: kind, progressSearch: location.search, progressKind: kind };
  }
  const progressSearch = progressPlace?.search ?? "";
  return { requested: null, progressSearch, progressKind: shownKind(progressSearch, hidden) };
}

/** 前の会話とのつながりを出すのに、止まった置き場の会話も読む。別の PC から移ってきた会話が、元の PC の会話とまだつながっていなければ真を返す */
function usePastLink(feed: SessionFeed, linked: boolean, rows: readonly SessionRow[], movedFrom: ContainerRow["moved_from"]): boolean {
  // 一覧に無い会話（止まった置き場の会話）を開いている間は、前の会話とのつながりを出せるよう止まった置き場の会話も読む（#1267）
  const { watchPast } = feed;
  const unlisted = feed.kind === "ready" && !linked;
  // 別の PC から移ってきた会話も、元の PC の会話（止まった置き場にある）とつながるまで読む
  const unjoined = movedFrom !== undefined && linked && !rows.some((row) => row.machine_id === movedFrom);
  const needsPast = unlisted || unjoined;
  useEffect(() => (needsPast ? watchPast() : undefined), [needsPast, watchPast]);
  return unjoined;
}

export type TalkPlace = ReturnType<typeof useTalkPlace>;

/** 開いた会話の、URL と横のパネルの場所と、枠の一覧でのつながり */
export function useTalkPlace(machineId: string, containerId: string, sessionId: string) {
  // パネルの配置のチャットのタブでは、URL が指していない会話は、自分のパスと空の後ろの値を読む（screens/frame/panel-layout.tsx の ChatSlot）
  const tab = useContext(SessionTabContext);
  const location = usePlace();
  // パネルの配置で描く幅では、進捗のパネルがこの会話を指していれば、その中身を描く。実行の詳細とファイルのタブは会話から離して枠が描く（run-detail.tsx・editor-file-view.tsx）。ほかの幅では null で、URL が指すパネルを 1 つ、会話の中に描く
  const dock = useContext(DockPanelsContext);
  const feed = useContext(SessionFeedContext);
  const opened = useMemo<TalkIds>(() => ({ machine_id: machineId, container_id: containerId, session_id: sessionId }), [machineId, containerId, sessionId]);
  // 中継が会話を切り替えても、URL は開いたときのまま、1 本の会話の続きを読む
  const linked = useMemo(() => conversationWith([...feed.rows, ...feed.movedAway], opened), [feed.rows, feed.movedAway, opened]);
  const rows = useMemo(() => (linked === undefined ? [] : [...linked.earlier, linked.row]), [linked]);
  const ownPaths = new Set([location.pathname, sessionPath(opened), ...rows.map(sessionPath)]);
  const ownDocks = docksOf(dock, ownPaths);
  const progressPlace = ownDocks.find(({ id }) => id === "progress")?.place ?? null;
  const flags = useContext(FeatureFlagsContext);
  const held = containerOfRow(opened, feed.containers);
  const scenariosOn = hasScenarioPanel(held, flags);
  const panels = panelPlaces(location, dock, progressPlace, hiddenKinds(flags, scenariosOn));
  const movedFrom = feed.followsMoves ? held?.moved_from : undefined;
  const unjoined = usePastLink(feed, linked !== undefined, rows, movedFrom);
  return { tab, owner: tab?.owner ?? true, location, dock, feed, opened, rows, ownPaths, ownDocks, progressPlace, ...panels, flags, scenariosOn, movedFrom, unjoined, expired: linked?.expired === true };
}
