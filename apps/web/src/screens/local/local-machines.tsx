import { useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatDateTime } from "../../i18n/format.ts";
import { routePath } from "../../routes/route-table.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge, type StatusBadgeProps } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { ReloadFailedNotice } from "../shared/reload-failed.tsx";
import { lastBranchOf, lastHumanOf } from "./chunks.ts";
import { groupSessions, type MachineGroupData, type PlacementData, placementLabel, type SessionData, sessionKey, type SessionStateKind, splitByState, stateAsOf, stateKindOf } from "./group-sessions.ts";
import { machineNotices } from "./machine-notices.ts";
import { MachineDot, MachineNotices } from "./machine-status.tsx";
import { RunList, type RunRow } from "./run-list.tsx";
import { useForgetRemovedMachines } from "./session-cache.ts";
import { SessionStatusHint, useStatusNow } from "./session-status-view.tsx";

// R2 の「手元のマシン」のセクション（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）。自分のマシン → 置き場（ホスト・各コンテナ）→
// 会話の 3 段で出し、行から R17 を開く。会話は返事待ち・作業中・待機中の順に並べ、終わったものは畳む。自分のマシンが無ければ何も出さない

/** 読み出しの間隔（local-conversation.md の決定 205） */
const POLL_MS = 2000;
// サーバーが手元の会話を持つ期間（最後のチャンクから）
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
// runs は、この項目ができる前に端末へ置いた写しには無い
const STATE_BADGES: Record<Exclude<SessionStateKind, "unknown">, StatusBadgeProps> = {
  asking: { tone: "waiting", labelKey: "local.session.state.asking" },
  working: { tone: "running", labelKey: "local.session.state.working" },
  waiting: { tone: "pending", labelKey: "local.session.state.waiting" },
  ended: { tone: "done", labelKey: "local.session.state.ended" },
};
type Listed = { machines: MachineRow[]; sessions: SessionRow[]; runs?: RunRow[] };

type LastSeen = { names: ReadonlyMap<string, string>; branches: ReadonlyMap<string, string> };

// 端末のキャッシュのチャンク（R17 が書く）から、行ごとの最後の人の発言とブランチを出す。行ごとに 1 回だけ読む
function useLastSeen(device: ScreenDevice | null, sessions: readonly SessionRow[]): LastSeen {
  const [seen, setSeen] = useState<LastSeen>(() => ({ names: new Map(), branches: new Map() }));
  const asked = useRef(new Set<string>());
  useEffect(() => {
    if (device === null) return;
    for (const row of sessions) {
      const key = sessionKey(row);
      if (row.agent_id !== null || asked.current.has(key)) continue;
      asked.current.add(key);
      // 読めなくても行は出せるので、失敗は起動の時刻の名前のままにする
      void device
        .readSnapshot("local-messages", key)
        .then((found) => {
          if (found.kind !== "value") return;
          const { items } = found.value as { items: ListRow<"local_messages.list">[] };
          const [text, branch] = [lastHumanOf(items), lastBranchOf(items)];
          setSeen((prev) => ({
            names: text === null ? prev.names : new Map(prev.names).set(key, text),
            branches: branch === null ? prev.branches : new Map(prev.branches).set(key, branch),
          }));
        })
        .catch(() => {});
    }
  }, [device, sessions]);
  return seen;
}

export function LocalMachinesSection({ client, io }: { client: RouteClient<"R2">; io: ScreenIo }) {
  const { t } = useI18n();
  // 読み出しの最中は読み直さない（読み直しは前の読み出しの結果を捨てるので、遅い回線で出なくなる）
  const inflight = useRef(0);
  const counted = useMemo(
    (): RouteClient<"R2"> => ({
      call: async (name, items, options) => {
        inflight.current += 1;
        try {
          return await client.call(name, items, options);
        } finally {
          inflight.current -= 1;
        }
      },
    }),
    [client],
  );
  const spec = useMemo(
    (): ReadSpec<"R2", Listed> => ({
      reads: [
        { op: "machines.list", item: {}, pages: "all" },
        { op: "local_sessions.list", item: {}, pages: "all" },
        { op: "local_runs.list", item: {}, pages: "all" },
      ],
      snapshot: { kind: "local-sessions", targetId: "list" },
      offline: "readable",
      returnTo: "/",
      select: (parts) => ({
        machines: rowsOf<MachineRow>(parts["machines.list"]),
        sessions: rowsOf<SessionRow>(parts["local_sessions.list"]),
        runs: rowsOf<RunRow>(parts["local_runs.list"]),
      }),
    }),
    [],
  );
  const read = useScreenRead(spec, counted, io);
  const reload = read.reload;
  useForegroundPolling(async () => {
    if (inflight.current === 0 && io.online()) reload();
  }, POLL_MS);
  const value = valueOf(read);
  useForgetRemovedMachines(io.device, value);
  const sessions = useMemo(() => value?.sessions ?? [], [value?.sessions]);
  const { names, branches } = useLastSeen(io.device, sessions);
  const now = useStatusNow(io.clock);

  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={reload} />;
  if (value === null || value.machines.length === 0) return null;
  return (
    <section className="nd-local-machines" data-part="local-machines" aria-label={t("local.machines.title")}>
      <h2>{t("local.machines.title")}</h2>
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {groupSessions(value.machines, sessions, names, branches).map((group) => (
        <MachineGroup key={group.machine.machine_id} group={group} runs={(value.runs ?? []).filter((run) => run.machine_id === group.machine.machine_id)} now={now} />
      ))}
      <p className="nd-note">{t("local.machines.containerNote")}</p>
      <p className="nd-note">{t("local.machines.hiddenNote")}</p>
    </section>
  );
}

function MachineGroup({ group, runs, now }: { group: MachineGroupData; runs: readonly RunRow[]; now: number }) {
  const { t } = useI18n();
  const { machine, placements } = group;
  return (
    <div className="nd-machine" data-machine={machine.machine_id}>
      <h3>
        <MachineDot machine={machine} /> {machine.name}
      </h3>
      <p className="nd-note">
        {machine.last_heartbeat_at === null ? (
          t("local.machines.noHeartbeat")
        ) : (
          <>
            {t("local.session.lastReceived")} <TimeText iso={machine.last_heartbeat_at} mode="relative" />
          </>
        )}
      </p>
      <MachineNotices
        notices={machineNotices(machine)}
        action={(notice) =>
          notice.kind === "outdated" ? (
            <Link className="nd-link-block" to={routePath("R14")}>
              {t("local.notices.updateSteps")}
            </Link>
          ) : null
        }
      />
      <RunList runs={runs} />
      {placements.length === 0 ? <p className="nd-note">{t("local.machines.noSessions")}</p> : null}
      {placements.map((placement) => (
        <PlacementGroup key={placement.containerId} machine={machine} placement={placement} now={now} />
      ))}
    </div>
  );
}

function PlacementGroup({ machine, placement, now }: { machine: MachineRow; placement: PlacementData; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const label = placementLabel(
    placement.kind === "host" ? { kind: "host" } : { kind: "container", id: placement.containerId, name: placement.name },
  );
  const lastAt = placement.lastReceivedAt;
  const { live, unknown, ended } = splitByState(placement.sessions, (session) => session.row);
  const cards = (sessions: readonly SessionData[]) => (
    <ul className="nd-local-rows">
      {sessions.map((session) => (
        <SessionCard key={session.key} session={session} asOf={stateAsOf(machine, session.row, now)} now={now} />
      ))}
    </ul>
  );
  return (
    <div className="nd-placement" data-placement={placement.containerId}>
      <h4 title={label.title === "" ? undefined : label.title}>{label.text ?? t("local.session.placeHost")}</h4>
      {placement.stopped ? (
        <p>
          <StatusBadge tone="stopped" labelKey="local.session.stopped" />
          {lastAt === null ? null : (
            <span className="nd-note">
              {t("local.machines.readableUntil", {
                at: formatDateTime(lastAt, { locale, timeZone }),
                date: formatDate(new Date(Date.parse(lastAt) + KEPT_MS).toISOString(), { locale, timeZone }),
              })}
            </span>
          )}
        </p>
      ) : null}
      {live.length === 0 ? null : cards(live)}
      {unknown.length === 0 ? null : (
        <div data-part="unknown-sessions">
          <h5>{t("local.machines.unknown")}</h5>
          <p className="nd-note">{t("local.machines.unknownNote")}</p>
          {cards(unknown)}
        </div>
      )}
      {ended.length === 0 ? null : (
        <details className="nd-local-ended" data-part="ended-sessions">
          <summary>{t("local.machines.ended", { count: String(ended.length) })}</summary>
          {cards(ended)}
        </details>
      )}
    </div>
  );
}

function SessionCard({ session, asOf, now }: { session: SessionData; asOf: string | null; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const { row } = session;
  const kind = stateKindOf(row);
  const to = generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });
  return (
    <li className="nd-local-row" data-local-session={row.session_id} data-state={kind}>
      <Link to={to}>{session.nameIsStartedAt ? formatDateTime(session.name, { locale, timeZone }) : session.name}</Link>
      <p className="nd-local-meta">
        {kind === "unknown" ? null : <StatusBadge {...STATE_BADGES[kind]} />}
        {asOf === null ? null : (
          <span className="nd-note" data-part="state-as-of">
            {t("local.session.stateAsOf")} <TimeText iso={asOf} mode="relative" />
          </span>
        )}
        {session.branch === null ? null : <span data-part="branch">{t("local.session.branch", { branch: session.branch })}</span>}
        <StatusBadge tone="neutral" labelKey="local.session.sourceBadge" />
        <StatusBadge tone="neutral" labelKey={row.role === "organizer" ? "local.session.roleOrganizer" : "local.session.roleConductor"} />
        {row.last_chunk_at === null ? null : (
          <span className="nd-note">
            {t("local.session.lastReceived")} <TimeText iso={row.last_chunk_at} mode="relative" />
          </span>
        )}
        <SessionStatusHint status={row.status} now={now} />
      </p>
      {session.lastHuman === null || session.lastHuman === session.name ? null : <p className="nd-note nd-local-last">{session.lastHuman}</p>}
    </li>
  );
}
