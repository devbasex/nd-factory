import { lazy, Suspense, useState } from "react";
import type { TerminalRow } from "../../screens/local/terminal-panels.ts";
import { Loading } from "../../ui/loading.tsx";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import { routeClientOf } from "../operations.ts";
import { GuardedScreen, SESSION_ROUTE } from "../guarded-screen.tsx";
import type { ScreenProps } from "../route-screen.tsx";
import type { PanelInput } from "../session-panels.ts";

const TerminalPanel = lazy(async () => ({ default: (await import("../../screens/local/terminal-panel.tsx")).TerminalPanel }));

/** ターミナルのタブ（docs/nd-factory/terminal-panel.md）1 つの中身。会話のルート（R17）の操作で、会話のタブから離して描く */
function TerminalTabScreen({ deps, state, io, online, row }: Pick<ScreenProps, "deps" | "state" | "io" | "online"> & { row: TerminalRow }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => (
        <Suspense fallback={<Loading />}>
          <TerminalPanel client={client} io={used} online={online} row={row} />
        </Suspense>
      )}
    </GuardedScreen>
  );
}

export const panelOf = ({ deps, state, io, online }: PanelInput): Pick<FrameSessions, "terminal"> => ({
  terminal: (row) => <TerminalTabScreen deps={deps} state={state} io={io} online={online} row={row} />,
});
