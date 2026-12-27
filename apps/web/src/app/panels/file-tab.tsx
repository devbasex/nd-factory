import { lazy, Suspense, useState } from "react";
import type { EditorPanelId } from "../../ui/panels.ts";
import { Loading } from "../../ui/loading.tsx";
import type { FrameSessions } from "../../ui/frame/frame-chat.tsx";
import { routeClientOf } from "../operations.ts";
import { GuardedScreen, SESSION_ROUTE } from "../guarded-screen.tsx";
import type { ScreenProps } from "../route-screen.tsx";
import type { PanelInput } from "../session-panels.ts";

const EditorFileView = lazy(async () => ({ default: (await import("../../screens/local/editor-file-view.tsx")).EditorFileView }));

/** ファイルのタブ（docs/nd-factory/editor-tabs.md）1 つの中身。会話のルート（R17）の操作で、会話のタブから離して描く */
function FileTabScreen({ deps, state, io, id, name }: Pick<ScreenProps, "deps" | "state" | "io"> & { id: EditorPanelId; name: string | null }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => (
        <Suspense fallback={<Loading />}>
          <EditorFileView client={client} io={used} id={id} name={name} />
        </Suspense>
      )}
    </GuardedScreen>
  );
}

export const panelOf = ({ deps, state, io }: PanelInput): Pick<FrameSessions, "file"> => ({
  file: (id, name) => <FileTabScreen deps={deps} state={state} io={io} id={id} name={name} />,
});
