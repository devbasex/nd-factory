import type { CarryOmitted } from "@nd-factory/contracts/session-carry";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { connectFilesLink, openEditor } from "./editor-files-link.ts";

// 別の PC で再開したときに引き継がなかったものの一覧を、移した先の PC の nd ランタイムから受け取る（docs/nd-factory/session-move.md の「上限」）。
// 名前に仕事の中身が出るので、エディターの中継で暗号化して受け取り、端末の写しにもログにも残さない

/** 一覧を 1 回だけ受け取り、接続を閉じる。PC につながらないか、答えが来なければ null */
export async function readOmitted(client: RouteClient<"R17">, place: Pick<ListRow<"session_containers.list">, "machine_id" | "session_id">): Promise<readonly CarryOmitted[] | null> {
  const opened = await openEditor(client, place);
  if (typeof opened === "string") return null;
  const ignore = () => undefined;
  const link = connectFilesLink({ relayUrl: opened.relay_url, ticket: opened.ticket, connect: (url, protocols) => new WebSocket(url, protocols), onLinked: ignore, onClosed: ignore, onEvent: ignore });
  try {
    return await link.omitted();
  } finally {
    link.close();
    void client.call("session_editors.close", [{ ...place, editor_id: opened.editor_id as never }]).catch(ignore);
  }
}
