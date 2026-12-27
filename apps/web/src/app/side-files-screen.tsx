import { lazy, Suspense, useContext, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { SideFilesProps } from "../screens/local/side-files.tsx";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import { sessionNameOf } from "../screens/local/session-nav.tsx";
import { Loading } from "../ui/loading.tsx";
import { routeClientOf } from "./operations.ts";
import { GuardedScreen, SESSION_ROUTE } from "./guarded-screen.tsx";
import type { ScreenProps } from "./route-screen.tsx";

const SideFiles = lazy(async () => ({ default: (await import("../screens/local/side-files.tsx")).SideFiles }));

/** リポジトリのツリーと検索（docs/nd-factory/panel-layout.md の「リポジトリと検索」）。会話のルート（R17）の操作で読む。named なら、どのセッションのリポジトリかをツリーの上に出す */
export function SideFilesScreen({ deps, state, io, named = false, ...props }: Pick<ScreenProps, "deps" | "state" | "io"> & Omit<SideFilesProps, "client" | "io" | "name"> & { named?: boolean }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const i18n = useI18n();
  const feed = useContext(SessionFeedContext);
  // 別の PC で再開したセッションは、再開した先のリポジトリを出す
  const talk = props.talk === null ? null : currentPlaceIn(feed, props.talk);
  const name = talk === null ? null : sessionNameOf([...feed.rows, ...feed.movedAway], talk, i18n);
  const place = named && props.kind === "workspace" && name !== null ? i18n.t("frame.panels.workspaceOf", { name }) : null;
  return (
    <>
      {place === null ? null : (
        <p className="nd-files-place" title={place}>
          {place}
        </p>
      )}
      <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
        {(used) => (
          <Suspense fallback={<Loading />}>
            <SideFiles {...props} client={client} io={used} talk={talk} name={name} />
          </Suspense>
        )}
      </GuardedScreen>
    </>
  );
}
