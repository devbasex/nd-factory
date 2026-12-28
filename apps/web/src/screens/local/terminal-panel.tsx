import { useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { currentPlaceIn } from "./session-move-chain.ts";
import { SideResume } from "./side-resume.tsx";
import { TerminalDisplay } from "./terminal-display.tsx";
import { TerminalNotice } from "./terminal-notice.tsx";
import { type TerminalRow, useTerminalPanels } from "./terminal-panels.ts";

// ターミナルのタブ 1 つの中身（docs/nd-factory/terminal-panel.md）。端末の表示（terminal-display.tsx）とシェルの状態（terminal-tabs.ts）をつなぐ。
// 枠が描き先へ描き、タブを替えても動かしても作り直さないので、xterm.js とシェルはそのまま続く

type TerminalPanelProps = { client: RouteClient<"R17">; io: ScreenIo; online: boolean; row: TerminalRow };

/** 端末が出たときに、フォーカスを移してよいか。開いた直後は、タブか、1 つずつ出すパネルにフォーカスがある。ほかの所で打っている間は奪わない */
const mayFocus = (id: string): boolean => document.activeElement === null || document.activeElement.querySelector(`[data-layout-panel="${id}"], [data-terminal="${id}"]`) !== null;

export function TerminalPanel({ client, io, online, row: { id, number, talk, terminals } }: TerminalPanelProps) {
  const feed = useContext(SessionFeedContext);
  const { raised } = useTerminalPanels();
  const { block: before, tabs } = useSyncExternalStore(terminals.subscribe, terminals.getState);
  const container = containerOfRow(talk, feed.containers);
  const machine = feed.machines.find((one) => one.machine_id === talk.machine_id) ?? null;
  // 一覧は読み直すたびに別のオブジェクトになるが、開けるかの答えが同じなら check は何も知らせない
  useEffect(() => terminals.check({ online, container, machine }), [terminals, online, container, machine]);
  const status = tabs.find((tab) => tab.number === number)?.status;
  // 開けない理由が無くなるまでは、端末の表示を読み込まない。出した後は、出力を残す
  const [isDrawn, setDrawn] = useState(false);
  // limit は、もう 1 つ足せるかの理由で、開いているこのタブには当てない
  const own = before === "limit" ? null : before;
  if (own === null && !isDrawn) setDrawn(true);
  if (status === undefined) return null;
  const block = own ?? (status.kind === "blocked" ? status.block : null);
  return (
    <div className="nd-terminal-panel" data-terminal-state={status.kind}>
      {isDrawn ? (
        <TerminalDisplay
          onReady={(view, size, focus) => {
            terminals.start(number, client, view, size);
            if (mayFocus(id)) focus();
          }}
          onInput={(text) => terminals.input(number, text)}
          onResize={(size) => terminals.resize(number, size)}
        />
      ) : null}
      <TerminalNotice
        status={status}
        block={block}
        isLimited={before === "limit" && raised?.id === id && raised.isLimited}
        machine={machine}
        resume={machine === null || container === null ? null : <SideResume client={client} io={io} machine={machine} container={container} talk={currentPlaceIn(feed, talk)} />}
        onReopen={() => terminals.reopen(number)}
      />
    </div>
  );
}
