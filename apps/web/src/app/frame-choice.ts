import { createContext } from "react";
import { routePath } from "../routes/route-table.ts";
import type { SessionFeed } from "../screens/local/session-feed.ts";
import type { ListMode } from "../screens/local/session-nav.tsx";
import type { SidePane } from "../screens/frame/side-pane.ts";
import { SIDE_WIDTH } from "../ui/side-width.ts";

// 移っても残す、枠の選び方（一覧の並べ方・選んだチーム・サイドバーの開閉・幅・選んだ中身）
export type FrameChoice = { mode: ListMode; setMode: (mode: ListMode) => void; teamId: string | null; setTeam: (teamId: string | null) => void; side: SidePane };

export const FrameChoiceContext = createContext<FrameChoice>({ mode: "state", setMode: () => {}, teamId: null, setTeam: () => {}, side: { open: true, width: SIDE_WIDTH.default, kind: "session", toggle: () => {}, setWidth: () => {}, show: () => {} } });

// 席を失ったチームを選んだままなら「すべてのチーム」にする
export const seatedTeam = (feed: SessionFeed, teamId: string | null): string | null => (feed.teams?.some((team) => team.team_id === teamId) === true ? teamId : null);

// 設定の「プロジェクト」で開く path。Ready が決め、区分のタブとアカウントのメニューが同じ値を使う
export const ProjectsEntryContext = createContext(routePath("R27"));
