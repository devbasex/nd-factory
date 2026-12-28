import { useState } from "react";
import { ApprovalsScreen } from "../../screens/approvals.tsx";
import { frameClientOf, readAllPages, routeClientOf } from "../operations.ts";
import { type ScreenProps, selfIdOf } from "../route-screen.tsx";

// 承認待ちの一覧を読む口。プロジェクトごとに読むので、見られるプロジェクトを枠の操作（projects.list）で読む口も持つ
export function useApprovalsSource({ deps, state }: Pick<ScreenProps, "deps" | "state">) {
  const [client] = useState(() => routeClientOf("R16", deps.sender(state.api)));
  const [projects] = useState(() => {
    const frameClient = frameClientOf(deps.sender(state.api));
    return () => readAllPages(frameClient, "projects.list");
  });
  return { client, projects };
}

export function ApprovalsRoute({ deps, state, frame, io, params }: ScreenProps) {
  const { client, projects } = useApprovalsSource({ deps, state });
  const self = selfIdOf(state);
  return <ApprovalsScreen client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} projects={projects} />;
}

export { ApprovalsRoute as RouteScreen };
