import { useContext } from "react";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import type { EditorPanelId } from "../../ui/panels.ts";
import { idsOfPath } from "../frame/dock-places.ts";
import { FileSearchContext } from "../frame/panel-dock.ts";
import { useOpenFiles } from "./editor-open-files.ts";
import { EditorPanel } from "./editor-panel.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { containerOfRow } from "./session-list.ts";
import { SideResume } from "./side-resume.tsx";

/** パネルの配置のファイルのタブ 1 つの中身。会話のタブから離して枠が描くので、会話のタブを閉じても残る。name は、そのセッションの名前 */
export function EditorFileView({ client, io, id, name }: { client: RouteClient<"R17">; io: ScreenIo; id: EditorPanelId; name: string | null }) {
  const feed = useContext(SessionFeedContext);
  const fileSearch = useContext(FileSearchContext);
  const row = useOpenFiles().rows.find((one) => one.id === id);
  const talk = row === undefined ? null : idsOfPath(row.talk);
  if (row === undefined || talk === null) return null;
  const container = containerOfRow({ machine_id: row.machine_id, container_id: row.session_id }, feed.containers);
  if (container === null) return null;
  const machine = feed.machines.find((one) => one.machine_id === row.machine_id) ?? null;
  return (
    <EditorPanel
      client={client}
      machine={machine}
      container={container}
      id={id}
      name={name}
      onFind={fileSearch === null ? null : fileSearch.open}
      resume={machine === null ? null : <SideResume client={client} io={io} machine={machine} container={container} talk={talk} />}
    />
  );
}
