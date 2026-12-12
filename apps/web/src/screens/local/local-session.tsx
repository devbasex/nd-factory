import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { routePath } from "../../routes/route-table.ts";
import type { ChunkIn, DisplayUnit } from "../../transcript/types.ts";
import { findSubagent } from "../../transcript/subagent.ts";
import { type TranscriptStream, useTranscript } from "../../transcript/use-transcript.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { ConversationFlow } from "../conversation.tsx";
import { startForegroundPolling, useForegroundPolling } from "../shared/foreground-polling.ts";
import { type SubagentSource } from "./tool-view.tsx";
import { UnitView } from "./unit-view.tsx";

// R17 手元の会話（#399 の詳細設計の「画面」「状態と性能」）。末尾の 1 ページから開き、2 秒ごとに新しい方へ読んで末尾に足す。
// チャンクを解析して表示単位にまとめるのは Web Worker（useTranscript）で、この画面は単位を受けて描くだけにする

/** 読み出しの間隔（remote.md の決定 205） */
const POLL_MS = 2000;

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type MessageRow = ListRow<"local_messages.list">;
type LocalClient = RouteClient<"R17">;

// 応答 1 件の読み方。404 は登録解除・本人でない・セッションが消えた、のどれでも「見つかりません」にする
type Page<T> = { kind: "ok"; items: readonly T[]; next: string | null } | { kind: "notFound" } | { kind: "error" };

function pageOf<T>(reply: Awaited<ReturnType<LocalClient["call"]>>): Page<T> {
  if (reply.kind !== "response") return { kind: "error" };
  if (!reply.result.ok) return reply.status === 404 ? { kind: "notFound" } : { kind: "error" };
  const first = reply.result.results[0] as { ok: boolean; status?: number; items?: readonly T[]; next_cursor?: string | null } | undefined;
  if (first === undefined) return { kind: "error" };
  if (!first.ok) return first.status === 403 || first.status === 404 ? { kind: "notFound" } : { kind: "error" };
  return { kind: "ok", items: first.items ?? [], next: first.next_cursor ?? null };
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 会話ログの ID は「パスの SHA-256 の先頭 16 字-世代」。世代は ID の末尾の番号
function generationOf(fileId: string): number {
  return Number(/-(\d+)$/.exec(fileId)?.[1] ?? 0);
}

function toChunk(row: MessageRow): ChunkIn {
  return {
    seq: row.seq,
    fileId: row.file_id,
    generation: generationOf(row.file_id),
    startOffset: row.offset,
    length: row.length,
    body: row.body === null ? null : decodeBase64(row.body),
    gapReason: row.gap ? (row.gap_reason ?? "missing") : null,
  };
}

const newestOf = (rows: readonly MessageRow[]): number | null => (rows.length === 0 ? null : Math.max(...rows.map((r) => r.seq)));

function unitLabelKey(unit: DisplayUnit): "human" | "assistant" | "tool" | "system" | "other" {
  switch (unit.kind) {
    case "human":
    case "command":
      return "human";
    case "assistant":
      return "assistant";
    case "tool_result":
      return "tool";
    case "system":
    case "gap":
    case "file_switch":
      return "system";
    default:
      return "other";
  }
}

// 末尾の単位が増えた・伸びたときに変わる値（末尾へ送る契機）
function followKeyOf(units: readonly DisplayUnit[]): string | null {
  const last = units.at(-1);
  if (last === undefined) return null;
  const size = last.kind === "assistant" ? last.blocks.length + last.blocks.filter((b) => b.type === "tool_use" && b.result !== null).length : 0;
  return `${units.length}:${last.key}:${size}`;
}

/** 流れの下端の固定の領域。問いの帯（#400）と入力欄（#401）の置き場所。#399 は両方 null を渡す */
function LocalSessionSlots({ role, questionBar, composer }: { role: "organizer" | "conductor"; questionBar: ReactNode; composer: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="nd-chat-slots" data-role={role}>
      {questionBar}
      {role === "conductor" ? <p className="nd-note">{t("local.session.readOnly")}</p> : composer}
    </div>
  );
}

/** 見出し。名前・役割・置き場・最後に受けた時刻（status の行は後の単位が足す） */
function LocalSessionHeader({ machine, session }: { machine: MachineRow | null; session: SessionRow }) {
  const { t } = useI18n();
  const place = session.place.kind === "host" ? t("local.session.placeHost") : (session.place.name ?? session.container_id.slice(0, 12));
  const stopped = session.place_state === "stopped" || session.place_state === "removed";
  return (
    <header className="nd-local-head">
      <p className="nd-chat-head">
        <strong>{session.name}</strong>
        <StatusBadge tone="neutral" labelKey="local.session.sourceBadge" />
        <StatusBadge tone="neutral" labelKey={session.role === "organizer" ? "local.session.roleOrganizer" : "local.session.roleConductor"} />
        {stopped ? <StatusBadge tone="stopped" labelKey="local.session.stopped" /> : null}
      </p>
      <p className="nd-note">
        {machine === null ? place : t("local.session.place", { machine: machine.name, place })}
        {session.last_chunk_at === null ? null : (
          <>
            {" ・ "}
            {t("local.session.lastReceived")} <TimeText iso={session.last_chunk_at} mode="relative" />
          </>
        )}
      </p>
    </header>
  );
}

type ReadStatus = "loading" | "ready" | "notFound";

function useLocalSession(client: LocalClient, machineId: string, containerId: string, sessionId: string) {
  const transcript = useTranscript(`${machineId}/${containerId}/${sessionId}`);
  const [machine, setMachine] = useState<MachineRow | null>(null);
  const [session, setSession] = useState<SessionRow | null>(null);
  const [agents, setAgents] = useState<readonly SessionRow[]>([]);
  const [siblings, setSiblings] = useState<readonly SessionRow[]>([]);
  const [status, setStatus] = useState<ReadStatus>("loading");
  const [olderMore, setOlderMore] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const latest = useRef(transcript);
  latest.current = transcript;

  // 読んだ位置。epoch が変わったら（Worker を作り直したら）最新のページから読み直す
  const position = useRef<{ epoch: number; loaded: boolean; newest: number | null; tick: number; gone: boolean }>({ epoch: -1, loaded: false, newest: null, tick: 0, gone: false });
  // 読み出しと「古い分を読む」の入れ違いで連番の順を崩さない
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const serial = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = chain.current.then(task, task);
    chain.current = next.catch(() => {});
    return next;
  }, []);

  const messages = useCallback(
    async (item: { direction: "older" | "newer"; cursor?: string; agent_id?: string }) =>
      pageOf<MessageRow>(await client.call("local_messages.list", [{ machine_id: machineId as never, container_id: containerId, session_id: sessionId, ...item }])),
    [client, machineId, containerId, sessionId],
  );

  const loadLatest = useCallback(async () => {
    const page = await messages({ direction: "older" });
    if (page.kind === "notFound") {
      position.current.gone = true;
      setStatus("notFound");
      return;
    }
    if (page.kind === "error") throw new Error("read");
    const reload = await latest.current.append(page.items.map(toChunk), true);
    position.current.loaded = true;
    position.current.newest = newestOf(page.items);
    setOlderMore(page.next !== null);
    if (reload.length > 0) position.current.loaded = false;
  }, [messages]);

  const readNewer = useCallback(async () => {
    // 新しい方の行を落としている間は、新しい方へ読まない
    if (latest.current.trimmedAfter !== null) return;
    for (let guard = 0; guard < 20; guard += 1) {
      const cursor = position.current.newest;
      const page = await messages(cursor === null ? { direction: "older" } : { direction: "newer", cursor: String(cursor) });
      if (page.kind === "notFound") {
        position.current.gone = true;
        setStatus("notFound");
        return;
      }
      if (page.kind === "error") throw new Error("read");
      // 前の読み出しより後に届いた古い応答は捨てる
      const fresh = page.items.filter((row) => cursor === null || row.seq > cursor);
      if (fresh.length > 0) {
        const reload = await latest.current.append(fresh.map(toChunk), page.next === null);
        position.current.newest = newestOf(fresh) ?? position.current.newest;
        if (reload.length > 0) {
          position.current.loaded = false;
          return;
        }
      }
      if (page.next === null) return;
    }
  }, [messages]);

  const read = useCallback(async () => {
    const pos = position.current;
    if (pos.gone) return;
    const sessions = pageOf<SessionRow>(await client.call("local_sessions.list", [{ machine_id: machineId as never, container_id: containerId, session_id: sessionId }]));
    if (sessions.kind === "error") throw new Error("read");
    const body = sessions.kind === "ok" ? sessions.items.find((row) => row.agent_id === null) : undefined;
    if (body === undefined) {
      pos.gone = true;
      setStatus("notFound");
      return;
    }
    setSession(body);
    // マシンの状態（つながっていない）は添え書きのために読む。読めなくても会話は読む
    const machines = pageOf<MachineRow>(await client.call("machines.list", [{}]));
    setMachine(machines.kind === "ok" ? (machines.items.find((m) => m.machine_id === body.machine_id) ?? null) : null);
    if (sessions.kind === "ok") setAgents(sessions.items.filter((row) => row.agent_id !== null));
    // 左の一覧の段は、5 回に 1 回だけ読み直す
    if (pos.tick % 5 === 0) {
      const all = pageOf<SessionRow>(await client.call("local_sessions.list", [{ machine_id: machineId as never }]));
      if (all.kind === "ok") setSiblings(all.items.filter((row) => row.agent_id === null));
    }
    pos.tick += 1;
    await serial(async () => {
      if (pos.epoch !== latest.current.epoch) {
        pos.epoch = latest.current.epoch;
        pos.loaded = false;
        pos.newest = null;
      }
      if (!pos.loaded) {
        await latest.current.reset();
        await loadLatest();
      } else {
        await readNewer();
      }
    });
    if (!pos.gone) setStatus("ready");
  }, [client, machineId, containerId, sessionId, serial, loadLatest, readNewer]);

  const polling = useForegroundPolling(read, POLL_MS);

  const loadOlder = useCallback(async () => {
    setOlderFailed(false);
    await serial(async () => {
      const cursor = latest.current.oldestSeq;
      if (cursor === null) return;
      try {
        const page = await messages({ direction: "older", cursor: String(cursor) });
        if (page.kind !== "ok") throw new Error("read");
        if (page.items.length > 0) await latest.current.prepend(page.items.map(toChunk));
        setOlderMore(page.next !== null && page.items.length > 0);
      } catch {
        setOlderFailed(true);
      }
    });
  }, [messages, serial]);

  const loadNewer = useCallback(async () => {
    await serial(async () => {
      const cursor = latest.current.trimmedAfter;
      if (cursor === null) return;
      const page = await messages({ direction: "newer", cursor: String(cursor) });
      if (page.kind !== "ok") return;
      await latest.current.append(page.items.map(toChunk), page.next === null);
      position.current.newest = newestOf(page.items) ?? position.current.newest;
    });
  }, [messages, serial]);

  // 最新の 1 ページから読み直す
  const backToLatest = useCallback(async () => {
    await serial(async () => {
      await latest.current.reset();
      await loadLatest();
    });
  }, [serial, loadLatest]);

  return { transcript, machine, session, agents, siblings, status, olderMore, olderFailed, polling, loadOlder, loadNewer, backToLatest, retry: read };
}

// 開いたサブエージェントの会話。本体と同じく末尾の 1 ページから読み、開いている間は 2 秒ごとに新しい方へ読む
function openSubagent(
  client: LocalClient,
  scope: { machineId: string; containerId: string; sessionId: string },
  row: { agent_id: string | null },
  transcript: () => { openStream(agentId: string): TranscriptStream },
): { subscribe(onUnits: (units: readonly DisplayUnit[]) => void): () => void } {
  const agentId = row.agent_id ?? "";
  return {
    subscribe(onUnits) {
      const stream = transcript().openStream(agentId);
      const off = stream.subscribe(onUnits);
      let newest: number | null = null;
      const call = async (item: { direction: "older" | "newer"; cursor?: string }) =>
        pageOf<MessageRow>(
          await client.call("local_messages.list", [{ machine_id: scope.machineId as never, container_id: scope.containerId, session_id: scope.sessionId, agent_id: agentId, ...item }]),
        );
      const read = async () => {
        for (let guard = 0; guard < 20; guard += 1) {
          const page = await call(newest === null ? { direction: "older" } : { direction: "newer", cursor: String(newest) });
          if (page.kind !== "ok") throw new Error("read");
          const fresh = page.items.filter((m) => newest === null || m.seq > newest);
          if (fresh.length > 0) {
            await stream.append(fresh.map(toChunk), page.next === null);
            newest = newestOf(fresh) ?? newest;
          }
          if (page.next === null || newest === null) return;
        }
      };
      const stop = startForegroundPolling(read, POLL_MS);
      return () => {
        stop();
        off();
        stream.close();
      };
    },
  };
}

type LocalSessionProps = { client: LocalClient; io: ScreenIo; machineId: string; containerId: string; sessionId: string };

/** R17。見出し・マシンの状態の文言・流れ（ConversationFlow と UnitView）・問いの帯と入力欄の置き場所を並べる @internal */
export function LocalSession({ client, io, machineId, containerId, sessionId }: LocalSessionProps) {
  const { t, locale, timeZone } = useI18n();
  const location = useLocation();
  const s = useLocalSession(client, machineId, containerId, sessionId);
  const { transcript, machine, session } = s;

  // サブエージェントの会話の行を引く表と、開く入口。画面の再描画で作り直さない（開いた会話の購読を切らさない）
  const agentsRef = useRef(s.agents);
  agentsRef.current = s.agents;
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const subagents = useMemo<SubagentSource>(
    () => ({
      find: (call) => findSubagent({ id: call.id, resultAgentId: call.resultAgentId, containerId, sessionId }, agentsRef.current),
      open: (row) => openSubagent(client, { machineId, containerId, sessionId }, row, () => transcriptRef.current),
    }),
    [client, machineId, containerId, sessionId],
  );

  const head = <TopBar title={t("routes.localSession.title")} description={session?.name} />;
  if (s.status === "notFound") {
    return (
      <>
        {head}
        <EmptyState kind="notFound" nextTo={routePath("R2")} />
      </>
    );
  }
  if (s.status === "loading" || session === null) {
    // 読めたことが無いとき。つながっていなければ読めないことを、読み出しが失敗したなら失敗を言う
    let body = <Loading />;
    if (!io.online()) body = <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
    else if (!s.polling.online) body = <ErrorNotice code="unavailable" onRetry={() => void s.retry().catch(() => {})} />;
    return (
      <>
        {head}
        {body}
      </>
    );
  }

  const units = transcript.units;
  const offline = machine?.state === "offline";
  const lastAt = machine?.last_heartbeat_at ?? null;
  const items = units.map((unit) => ({
    key: unit.key,
    node: (
      <li>
        <article
          aria-label={t("local.session.unitAria", {
            kind: t(`local.session.unit.${unitLabelKey(unit)}`),
            at: "at" in unit && unit.at !== null ? formatDateTime(unit.at, { locale, timeZone }) : "",
          })}
        >
          <UnitView unit={unit} images={transcript.images} sources={transcript.sources} subagents={subagents} />
        </article>
      </li>
    ),
  }));
  const behind = transcript.trimmedAfter !== null;

  return (
    <div className="nd-local-session" data-state="rows">
      {head}
      <aside className="nd-local-list" aria-label={t("local.session.back")}>
        <ul>
          {s.siblings.map((row) => (
            <li key={`${row.container_id}/${row.session_id}`}>
              <Link
                to={`/m/${row.machine_id}/c/${row.container_id}/sessions/${row.session_id}${location.search}`}
                aria-current={row.container_id === containerId && row.session_id === sessionId ? "page" : undefined}
              >
                {row.name}
              </Link>
            </li>
          ))}
        </ul>
      </aside>
      <div className="nd-local-main">
        <p className="nd-back">
          <Link to={routePath("R2")} state={{ showList: true }}>
            {t("local.session.back")}
          </Link>
        </p>
        <LocalSessionHeader machine={machine} session={session} />
        {offline ? (
          <p className="nd-note" role="note" data-notice="machine-offline">
            {lastAt === null ? t("local.session.machineOfflineNever") : t("local.session.machineOffline", { at: formatDateTime(lastAt, { locale, timeZone }) })}
          </p>
        ) : null}
        {!io.online() ? <p className="nd-note">{t("local.session.olderOffline")}</p> : null}
        <section className="nd-chat" aria-label={t("local.session.flow")}>
          {transcript.failed ? <Loading /> : null}
          {units.length === 0 && !transcript.failed ? <p className="nd-note">{t("local.session.empty")}</p> : null}
          <ConversationFlow
            label={t("local.session.flow")}
            olderLabel={t("local.session.older")}
            dataState="messages"
            followKey={followKeyOf(units)}
            onLoadOlder={transcript.hasOlder || s.olderMore ? () => void s.loadOlder() : null}
            unseenLabel={(count) => t("local.session.unseen", { count })}
            items={items}
          />
          {s.olderFailed ? <p className="nd-note" role="status">{t("local.session.olderFailed")}</p> : null}
          {behind ? (
            <p className="nd-chat-newer">
              <Button onClick={() => void s.loadNewer()}>{t("local.session.newer")}</Button>
              <Button onClick={() => void s.backToLatest()}>{t("local.session.latest")}</Button>
            </p>
          ) : null}
          <LocalSessionSlots role={session.role} questionBar={null} composer={null} />
        </section>
      </div>
    </div>
  );
}

/** ルートの値から R17 の画面を組む */
export function LocalSessionScreen({ client, io, params }: RouteScreenProps<"R17">) {
  const machineId = params["machineId"] ?? "";
  const containerId = params["containerId"] ?? "";
  const sessionId = params["sessionId"] ?? "";
  return <LocalSession key={`${machineId}/${containerId}/${sessionId}`} client={client} io={io} machineId={machineId} containerId={containerId} sessionId={sessionId} />;
}
