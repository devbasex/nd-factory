import { useContext, useEffect, useRef, useState } from "react";
import type { RouteClient } from "../../app/operations.ts";
import { forgetSessionFiles } from "./editor-connection.ts";
import { seatedContainers, type SessionFeed, SessionFeedContext } from "./session-feed.ts";
import { containerKey, containerOfRow } from "./session-list.ts";
import { claimTerminals, restoreTerminals, useTerminalPanels } from "./terminal-panels.ts";
import type { KeptTerminal } from "./terminal-record.ts";

// ログインの間に 1 つだけ置き、見えていないタブも含めて、ターミナルを今のセッションの状態に合わせる（docs/nd-factory/terminal-panel-reload.md の「読み込み直した後の流れ」）

/** ターミナルを戻してよいセッションの鍵。まだ分からなければ null。つながらないか読めない間は、端末にある写しで決める */
function openableOf({ kind, facts, failedAt, projectsRead, teams, projects, containers }: SessionFeed, online: boolean): ReadonlySet<string> | null {
  const isCurrent = facts !== null && projectsRead !== "reading";
  if (!isCurrent && (kind !== "ready" || (online && failedAt === null))) return null;
  return new Set((isCurrent && projectsRead === "read" ? seatedContainers(containers, teams ?? [], projects) : containers).map(containerKey));
}

const keyOf = ({ machine_id, container_id }: KeptTerminal): string => containerKey({ machine_id, session_id: container_id });

export function useTerminalKeeper({ client, owner, online }: { client: RouteClient<"R17">; owner: string | null; online: boolean }): void {
  const feed = useContext(SessionFeedContext);
  const { rows } = useTerminalPanels();
  const [claimed, setClaimed] = useState<readonly KeptTerminal[] | null>(null);
  useEffect(() => void claimTerminals(owner).then(setClaimed), []);
  const openable = openableOf(feed, online);
  // 写しで決めて戻したセッション。今の一覧を読めたら、無くなっていたものを消す
  const unconfirmed = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    // 戻すものが無ければ、一覧を待たない
    if (claimed === null || (claimed.length > 0 && openable === null)) return;
    const kept = claimed.filter((tab) => openable?.has(keyOf(tab)));
    restoreTerminals(client, kept);
    setClaimed(null);
    if (feed.facts === null) unconfirmed.current = new Set(kept.map(keyOf));
  }, [claimed, openable === null]);
  useEffect(() => {
    if (feed.facts === null || openable === null || unconfirmed.current.size === 0) return;
    const gone = [...unconfirmed.current].filter((key) => !openable.has(key));
    unconfirmed.current = new Set();
    forgetSessionFiles((key) => gone.includes(key));
  }, [feed]);
  // 一覧は読み直すたびに別のオブジェクトになるが、開けるかの答えが同じなら check は何も知らせない
  const { containers, machines } = feed;
  useEffect(() => {
    for (const { talk, terminals } of rows) {
      terminals.check({ online, container: containerOfRow(talk, containers), machine: machines.find(({ machine_id }) => machine_id === talk.machine_id) ?? null });
    }
  }, [rows, online, containers, machines]);
}
