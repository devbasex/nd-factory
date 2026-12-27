import { lazy, type ReactNode, Suspense, useContext, useMemo, useState } from "react";
import { ROUTES } from "../routes/route-table.ts";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import type { SideDocumentsProps } from "../screens/documents/side-documents.tsx";
import { byNameOrder } from "../screens/local/group-sessions.ts";
import type { SessionIds } from "../ui/panels.ts";
import { Loading } from "../ui/loading.tsx";
import { type FrameState, routeClientOf, type ScreenIo } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { DeviceOpeningContext } from "./device-context.ts";
import { FrameSourceContext, frameStateOf } from "./frame-data.ts";
import { GuardedScreen } from "./guarded-screen.tsx";
import { type ScreenProps, selfIdOf } from "./route-screen.tsx";

const DocumentsScreen = lazy(async () => ({ default: (await import("../screens/documents/documents.tsx")).DocumentsScreen }));

// 文書のルート（R22）。文書のパネルのタブは、URL の外でこのルートの部品を描く
const DOCUMENTS_ROUTE = ROUTES.find((route) => route.id === "R22")!;

/** 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）の 1 つのタブ */
export function DocumentTabScreen({ deps, state, io, projectId }: { deps: AppDeps; state: ReadyState; io: ScreenIo; projectId: string }) {
  const [client] = useState(() => routeClientOf("R22", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const params = { projectId };
  const frame: FrameState = { ...frameStateOf(source, "R22", params), deviceOpening };
  return (
    <GuardedScreen route={DOCUMENTS_ROUTE} io={io} reload={deps.reload}>
      {(used) => {
        const props = { client, io: used, role: frame.role(null), frame, self: selfIdOf(state), params };
        return <Suspense fallback={<Loading />}><DocumentsScreen {...props} /></Suspense>;
      }}
    </GuardedScreen>
  );
}

type DocumentListRead = Pick<SideDocumentsProps, "client" | "io" | "projects" | "retry" | "followed">;

/** 文書の一覧（docs/nd-factory/panel-layout-documents.md の「一覧の中身」）が読む値を用意し、children に渡す。サイドバーと、スマートフォンの幅のページが使う */
export function SideDocumentsScreen({ deps, state, io, talk, children }: Pick<ScreenProps, "deps" | "state" | "io"> & { talk: SessionIds | null; children: (read: DocumentListRead) => ReactNode }) {
  const [client] = useState(() => routeClientOf("R22", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const feed = useContext(SessionFeedContext);
  // 別の PC で再開したセッションは、再開した先のコンテナで引く
  const place = talk === null ? null : currentPlaceIn(feed, talk);
  const container = place === null ? undefined : feed.containers.find((c) => c.session_id === place.container_id && c.machine_id === place.machine_id);
  // 一覧を読み直せない間は、同じセッションで前に分かったプロジェクトのままにする。会話に合わせた一覧を閉じて読み直さないため
  const session = place?.container_id ?? null;
  const [known, setKnown] = useState<{ session: string | null; projectId: string | null }>({ session: null, projectId: null });
  if (container !== undefined && (known.session !== session || known.projectId !== container.project_id)) setKnown({ session, projectId: container.project_id });
  const held = known.session === session ? known.projectId : null;
  const followed = container?.project_id ?? (feed.kind === "ready" ? null : (held ?? (session !== null && feed.kind === "loading" ? undefined : null)));
  const projects = useMemo(() => (source.projects === null ? null : [...source.projects].sort(byNameOrder)), [source.projects]);
  return (
    <GuardedScreen route={DOCUMENTS_ROUTE} io={io} reload={deps.reload}>
      {(used) => (
        <Suspense fallback={<Loading />}>
          {children({ client, io: used, projects, retry: source.failed === true ? (source.reload ?? null) : null, followed })}
        </Suspense>
      )}
    </GuardedScreen>
  );
}
