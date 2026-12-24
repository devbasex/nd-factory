import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { createContext, useContext } from "react";
import { useNavigate } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import type { EditorOpener } from "../local/editor-open.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { isSessionStopped } from "../local/session-head.tsx";
import { containerOfRow } from "../local/session-list.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { listedAtPlace } from "../local/session-place.ts";
import { withPanel } from "../local/side-panel.tsx";
import { isInputRefused } from "../shared/dev-container-input.tsx";

// 承認待ちの詳細から会話へ頼むこと（docs/nd-factory/detail/panel-layout.md の「進捗と問い合わせのパネル」）。詳細は会話のタブから離して描くので、
// 会話の部品を直に呼べない。枠が 1 つだけ持ち、会話の部品（local-session.tsx）が受け取ったら消す。会話のタブが無ければ、開いて読み終えるまで残る

/** path は頼む会話のパス。draft は入力欄へ足す下書き、file はエディターのパネルで開くファイル */
export type TalkRequest = { path: string } & ({ draft: string } | { file: EditorFileTarget });

/** パネルの配置で描く幅だけ渡す。ほかの幅では null で、会話の部品が資料を自分で描く */
export const TalkRequestContext = createContext<readonly [TalkRequest | null, (next: TalkRequest | null) => void] | null>(null);

type DetailTalk = {
  // 会話の入力欄に下書きを入れ、会話のタブへ移る。送れない会話では null
  ask: ((draft: string) => void) | null;
  // 会話のエディターのパネルでファイルを開く。開けない会話では null
  openFile: EditorOpener | null;
};

/** 依頼の置き場（place）の会話へ頼む口 */
export function useDetailTalk(place: ListRow<"approvals.list">["place"]): DetailTalk {
  const { rows, machines, containers } = useContext(SessionFeedContext);
  const request = useContext(TalkRequestContext);
  const navigate = useNavigate();
  const row = place === null ? undefined : listedAtPlace(place, rows)?.row;
  if (request === null || row === undefined) return { ask: null, openFile: null };
  const [, send] = request;
  const path = sessionPath(row);
  const machine = machines.find((m) => m.machine_id === row.machine_id) ?? null;
  const container = containerOfRow(row, containers);
  const sendable = row.role !== "conductor" && !isInputRefused(machine, row.container_id) && !isSessionStopped(machine, row, container);
  return {
    ask: !sendable
      ? null
      : (draft) => {
          send({ path, draft });
          void navigate(path);
        },
    openFile:
      machine === null || container === null
        ? null
        : (file) => {
            send({ path, file });
            void navigate({ pathname: path, search: withPanel("", { panel: "editor" }) }, { state: { stay: true } });
          },
  };
}
