import type { Location } from "react-router";
import type { SessionIds } from "../ui/panels.ts";
import type { FrameSessions } from "../ui/frame/frame-chat.tsx";
import type { FrameChoice } from "./frame-choice.ts";
import type { ScreenProps } from "./route-screen.tsx";

/** パネルの中身が使う、枠の値。visitOf は、その会話を開いたときの URL を引く（今の URL のまま描く会話では null） */
export type PanelInput = Pick<ScreenProps, "deps" | "state" | "io" | "online"> & { side: FrameChoice["side"]; visitOf: (ids: SessionIds) => Location | null };

/** 中身を描く口でなく、枠が一覧と URL から決める値 */
type FrameFact = "page" | "detailTitleOf" | "nameOf" | "currentOf" | "linksKnown" | "hasScenarios" | "hasDraft" | "pageTitle";

const PANEL_FILES = import.meta.glob<(input: PanelInput) => Partial<FrameSessions>>("./panels/*.tsx", { eager: true, import: "panelOf" });

/**
 * パネルとサイドバーの中身を描く口。panels/ の 1 ファイルが 1 件で、書き出しの panelOf が、受け持つ口だけを返す
 * （欠けと重なりは test/session-panels.test.ts が落とす）
 */
export const sessionPanels = (input: PanelInput): Omit<FrameSessions, FrameFact> =>
  Object.assign({}, ...Object.values(PANEL_FILES).map((panelOf) => panelOf(input))) as Omit<FrameSessions, FrameFact>;
