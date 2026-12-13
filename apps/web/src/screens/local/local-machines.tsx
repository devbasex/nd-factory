import { useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatDateTime } from "../../i18n/format.ts";
import { routePath } from "../../routes/route-table.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { useForegroundPolling } from "../shared/foreground-polling.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { ReloadFailedNotice } from "../shared/reload-failed.tsx";
import { lastHumanOf } from "./chunks.ts";
import { groupSessions, type MachineGroupData, type PlacementData, placementLabel, type SessionData, sessionKey } from "./group-sessions.ts";
import { machineNotices } from "./machine-notices.ts";
import { MachineDot, MachineNotices } from "./machine-status.tsx";
import { RunList, type RunRow } from "./run-list.tsx";
import { useForgetRemovedMachines } from "./session-cache.ts";
import { SessionStatusHint, useStatusNow } from "./session-status-view.tsx";

// R2 の「手元のマシン」のセクション（docs/nd-factory/detail/local-conversation.md の「画面の置き方」）。自分のマシン → 置き場（ホスト・各コンテナ）→
// オーガナイザーとレーンの 3 段で出し、行から R17 を開く。自分のマシンが無ければ何も出さない

/** 読み出しの間隔（local-conversation.md の決定 205） */
const POLL_MS = 2000;
// サーバーが手元の会話を持つ期間（最後のチャンクから）
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
// runs は、この項目ができる前に端末へ置いた写しには無い
type Listed = { machines: MachineRow[]; sessions: SessionRow[]; runs?: RunRow[] };

// 端末のキャッシュのチャンク（R17 が書く）から、行ごとの最後の人の発言を出す。行ごとに 1 回だけ読む
function useLastHumans(device: ScreenDevice | null, sessions: readonly SessionRow[]): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());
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
          const text = lastHumanOf((found.value as { items: ListRow<"local_messages.list">[] }).items);
          if (text !== null) setNames((prev) => new Map(prev).set(key, text));
        })
        .catch(() => {});
    }
  }, [device, sessions]);
  return names;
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
  const names = useLastHumans(io.device, sessions);
  const now = useStatusNow(io.clock);

  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={reload} />;
  if (value === null || value.machines.length === 0) return null;
  return (
    <section className="nd-local-machines" data-part="local-machines" aria-label={t("local.machines.title")}>
      <h2>{t("local.machines.title")}</h2>
      {read.kind === "rows" && read.failedAt !== null ? <ReloadFailedNotice at={read.failedAt} /> : null}
      {groupSessions(value.machines, sessions, names).map((group) => (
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
        <PlacementGroup key={placement.containerId} placement={placement} now={now} />
      ))}
    </div>
  );
}

function PlacementGroup({ placement, now }: { placement: PlacementData; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const label = placementLabel(
    placement.kind === "host" ? { kind: "host" } : { kind: "container", id: placement.containerId, name: placement.name },
  );
  const lastAt = placement.lastReceivedAt;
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
      <ul className="nd-local-rows">
        {placement.sessions.map((session) => (
          <SessionCard key={session.key} session={session} now={now} />
        ))}
      </ul>
    </div>
  );
}

function SessionCard({ session, now }: { session: SessionData; now: number }) {
  const { t, locale, timeZone } = useI18n();
  const { row } = session;
  const to = generatePath(routePath("R17"), { machineId: row.machine_id, containerId: row.container_id, sessionId: row.session_id });
  return (
    <li className="nd-local-row" data-local-session={row.session_id}>
      <Link to={to}>{session.nameIsStartedAt ? formatDateTime(session.name, { locale, timeZone }) : session.name}</Link>
      <p className="nd-local-meta">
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
