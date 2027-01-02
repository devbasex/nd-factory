import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { type ReactNode, useContext, useId } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatBytes, formatNumber, formatShortDateTime, formatTimeOfDay } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { machineSettingsPath } from "../../routes/route-table.ts";
import { machineStateKey } from "../local/machine-status.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { useSessionName } from "../local/session-nav.tsx";
import { freeText } from "../local/storage-notice.ts";
import { useMachineValue } from "./machine-value.ts";
import { type CpuHigh, isStatusStale, type StatusPart, warningsOf } from "./status-judgement.ts";
import { StatusSourceContext } from "./status-source.ts";
import type { StatusView } from "./status-timing.ts";
import { otherCounts, roleTotals, sessionCounts, sizeRows, totalSize } from "./status-totals.ts";

// 「ステータス」パネルの、所有PC 1 台分のカード（docs/nd-factory/detail/machine-status.md の「カードの中身」）

type Machine = ListRow<"machines.list">;
type SessionStatus = NonNullable<MachineStatus["sessions"]>[number];
type StorageKind = NonNullable<Machine["storage"]>["kind"];
type IsStale = (part: StatusPart, measuredAt: string) => boolean;

/** OS の名前。所有PC の一覧は OS を持たないので、ストレージの測り方の種類から決める */
const OS_KEYS: Readonly<Record<StorageKind, MessageKey | null>> = {
  docker_desktop_mac: "machineStatus.os.mac",
  docker_desktop_linux: "machineStatus.os.linux",
  docker_engine_linux: "machineStatus.os.linux",
  docker_desktop_wsl: "machineStatus.os.wsl",
  docker_engine_wsl: "machineStatus.os.wsl",
  other: null,
};
const osKeyOf = (machine: Machine): MessageKey | null => (machine.storage == null ? null : OS_KEYS[machine.storage.kind]);

export function MachineCard({ machine, view }: { machine: Machine; view: StatusView }) {
  const { t, now, ...format } = useI18n();
  const online = useContext(StatusSourceContext)?.online ?? false;
  const title = useId();
  // 送信を一時停止している PC も、中継を開けない
  const isMachineOnline = machine.state === "online" && !machine.paused;
  const { status, cpuHigh, isLoading, refused } = useMachineValue(machine.machine_id, online && isMachineOnline, view);
  const connected = online && isMachineOnline && refused !== "machine_offline";
  const isStale: IsStale = (part, measuredAt) => isStatusStale(part, measuredAt, { online: connected, view, now: now() });
  const os = osKeyOf(machine);
  const isOutdated = refused === "runtime_outdated";
  const shown = isOutdated ? null : status;
  const isOld = shown !== null && isStale("light", shown.measured_at);
  return (
    <article className="nd-machine-status-card" data-machine={machine.machine_id} aria-labelledby={title}>
      <header>
        <h2 id={title}>{machine.name}</h2>
        <span className="nd-note">{[...(os === null ? [] : [t(os)]), t(machineStateKey(machine))].join(t("machineStatus.and"))}</span>
        {shown === null || isOld ? null : (
          <span className="nd-note" data-part="status-pace">
            {t("machineStatus.valueAt", { at: formatTimeOfDay(shown.measured_at, format) })}
            {t("machineStatus.and")}
            {view === "active" ? t("machineStatus.everySeconds", { count: shown.next_after_seconds }) : t("machineStatus.everyHalfHour")}
          </span>
        )}
      </header>
      {isOutdated ? (
        <p data-state="outdated">
          {t("machineStatus.outdated")} <Link to={machineSettingsPath(machine.machine_id)}>{t("machineStatus.openMachines")}</Link>
        </p>
      ) : shown === null ? (
        <Unread isLoading={isLoading} online={online} connected={connected} refused={refused} />
      ) : (
        <>
          {isOld ? (
            <p className="nd-machine-status-old" data-part="status-old">
              {t("machineStatus.old")}
              {connected ? null : t(online ? "machineStatus.machineOffline" : "machineStatus.frontOffline")}
              {t("machineStatus.lastMeasured", { at: formatShortDateTime(shown.measured_at, now(), format) })}
            </p>
          ) : null}
          <WholeMachine status={shown} cpuHigh={cpuHigh} isStale={isStale} />
          <Roles status={shown} />
          <Sessions machineId={machine.machine_id} status={shown} isStale={isStale} />
        </>
      )}
    </article>
  );
}

/** 一度も受け取っていないときの、値の代わりの文 */
function Unread({ isLoading, online, connected, refused }: { isLoading: boolean; online: boolean; connected: boolean; refused: string | null }) {
  const { t } = useI18n();
  if (isLoading) return <p data-state="loading">{t("machineStatus.loading")}</p>;
  const next = !online ? "frontOffline" : !connected ? "machineOffline" : refused === "editors_unavailable" ? "unavailable" : "retry";
  return (
    <p data-state="first">
      {t("machineStatus.first")}
      {t(`machineStatus.next.${next}`)}
    </p>
  );
}

/** 測れなかった値の文。0 と見分けられるよう、数の代わりに出す */
function Unmeasured({ notYet = false }: { notYet?: boolean }) {
  const { t } = useI18n();
  return <span data-unread="">{t(notYet ? "machineStatus.notYet" : "machineStatus.unmeasured")}</span>;
}

/** 注意の印。色だけに頼らず、文字を添える */
const Mark = ({ children }: { children: string }) => (
  <strong className="nd-machine-status-mark" data-part="status-mark">
    <span aria-hidden="true">⚠ </span>
    {children}
  </strong>
);

/** 数値 1 つ。value が null なら、測れなかった。mark は注意の印の文字 */
function Tile({ part, name, value, mark = null, children }: { part: string; name: string; value: string | null; mark?: string | null; children?: ReactNode }) {
  return (
    <div data-tile={part} data-warned={mark === null ? undefined : ""}>
      <dt>
        {name} {mark === null ? null : <Mark>{mark}</Mark>}
      </dt>
      <dd>
        <b>{value ?? <Unmeasured />}</b>
        {children == null ? null : <small>{children}</small>}
      </dd>
    </div>
  );
}

type Swap = NonNullable<MachineStatus["swap"]>;

/** 数値の欄に共通の文。注意の印・全体の大きさ・使っている Swap */
function useTileTexts() {
  const { t, locale } = useI18n();
  return {
    markOf: (isWarned: boolean) => (isWarned ? t("machineStatus.warned") : null),
    totalOf: (bytes: number) => t("machineStatus.total", { size: formatBytes(bytes, locale) }),
    usedOf: (swap: Swap) => (swap.total_bytes === 0 ? t("machineStatus.noSwap") : formatBytes(swap.used_bytes, locale)),
  };
}

function WholeMachine({ status, cpuHigh, isStale }: { status: MachineStatus; cpuHigh: CpuHigh; isStale: IsStale }) {
  const { t, locale } = useI18n();
  const { markOf, totalOf, usedOf } = useTileTexts();
  const warned = warningsOf(status, cpuHigh);
  const { cpu, memory, swap, docker } = status;
  return (
    <section data-part="status-machine">
      <h3>{t("machineStatus.whole")}</h3>
      <dl className="nd-machine-status-tiles">
        {/* 切り上げると、注意の境に届いていない値が届いたように見えるので、切り捨てる */}
        <Tile part="cpu" name={t("machineStatus.cpu")} value={cpu === null ? null : t("machineStatus.percent", { value: Math.floor(cpu.used_percent) })} mark={markOf(warned.cpu)}>
          {cpu === null ? null : t("machineStatus.cores", { count: cpu.cores })}
          {warned.cpu ? `${t("machineStatus.and")}${t("machineStatus.cpuHigh")}` : null}
        </Tile>
        <Tile part="memory" name={t("machineStatus.memory")} value={memory === null ? null : formatBytes(memory.available_bytes, locale)} mark={markOf(warned.memory)}>
          {memory === null ? null : totalOf(memory.total_bytes)}
        </Tile>
        <Tile part="swap" name={t("machineStatus.swap")} value={swap === null ? null : usedOf(swap)} mark={markOf(warned.swap)}>
          {swap === null || swap.total_bytes === 0 ? null : totalOf(swap.total_bytes)}
        </Tile>
        <StorageTile storage={status.storage} isStale={isStale} />
        {docker === undefined ? null : <DockerTile docker={docker} warned={warned} />}
        <ContainerTiles status={status} />
      </dl>
    </section>
  );
}

/** Docker が仮想マシンの中で動く PC の、その仮想マシンの空きメモリと Swap */
function DockerTile({ docker: { memory, swap }, warned }: { docker: NonNullable<MachineStatus["docker"]>; warned: ReturnType<typeof warningsOf> }) {
  const { t, locale } = useI18n();
  const { markOf, totalOf, usedOf } = useTileTexts();
  return (
    <Tile part="docker" name={t("machineStatus.dockerMemory")} value={memory === null ? null : formatBytes(memory.available_bytes, locale)} mark={markOf(warned.dockerMemory)}>
      {memory === null ? null : `${totalOf(memory.total_bytes)}${t("machineStatus.and")}`}
      <span data-part="docker-swap">
        {t("machineStatus.swap")} {warned.dockerSwap ? <Mark>{t("machineStatus.warned")}</Mark> : null}{" "}
        {swap === null ? <Unmeasured /> : swap.total_bytes === 0 ? usedOf(swap) : `${usedOf(swap)} / ${formatBytes(swap.total_bytes, locale)}`}
      </span>
    </Tile>
  );
}

/** セッションのコンテナと、それ以外のコンテナの数 */
function ContainerTiles({ status }: { status: MachineStatus }) {
  const { t } = useI18n();
  const counts = status.sessions === null ? null : sessionCounts(status.sessions);
  const others = otherCounts(status);
  return (
    <>
      <Tile part="sessions" name={t("machineStatus.sessionContainers")} value={counts === null ? null : t("machineStatus.containers", { count: counts.running })}>
        {counts === null ? null : counts.stopped === 0 ? t("machineStatus.noStopped") : t("machineStatus.stopped", { count: counts.stopped })}
      </Tile>
      <Tile part="others" name={t("machineStatus.otherContainers")} value={others === null ? null : t("machineStatus.containers", { count: others.all })}>
        {others === null ? null : t("machineStatus.helpers", { count: others.helpers })}
      </Tile>
    </>
  );
}

/** ストレージの空き。段階は nd ランタイムの見張りの値をそのまま使い、ここでは決めない */
function StorageTile({ storage, isStale }: { storage: MachineStatus["storage"]; isStale: IsStale }) {
  const { t, now, ...format } = useI18n();
  const name = t("machineStatus.storage");
  if (storage === null) return <Tile part="storage" name={name} value={null} />;
  const stage = t(`storage.stages.${storage.stage}`);
  const isNormal = storage.stage === "normal";
  const sizeOf = (bytes: number) => t("machineStatus.gigabytes", { size: freeText(bytes) });
  return (
    <Tile part="storage" name={name} value={sizeOf(storage.free_bytes)} mark={isNormal ? null : stage}>
      {t("machineStatus.total", { size: sizeOf(storage.total_bytes) })}
      {isNormal ? `${t("machineStatus.and")}${stage}` : null}
      {isStale("storage", storage.measured_at) ? <OldAt>{t("machineStatus.measuredAt", { at: formatShortDateTime(storage.measured_at, now(), format) })}</OldAt> : null}
    </Tile>
  );
}

/** 欄ごとの、古い値の印と測った時刻 */
function OldAt({ children }: { children: string }) {
  const { t } = useI18n();
  return (
    <span className="nd-machine-status-old-part" data-part="status-old-part">
      {t("machineStatus.old")}
      {children}
    </span>
  );
}

function Roles({ status }: { status: MachineStatus }) {
  const { t, locale } = useI18n();
  const totals = roleTotals(status);
  return (
    <section data-part="status-roles">
      <h3>{t("machineStatus.roles.title")}</h3>
      {totals === null ? (
        <p>
          <Unmeasured />
        </p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th scope="col">{t("machineStatus.roles.role")}</th>
                <th scope="col">{t("machineStatus.roles.ai")}</th>
                <th scope="col">{t("machineStatus.roles.processes")}</th>
              </tr>
            </thead>
            <tbody>
              {totals.rows.map(({ role, ai, processes }) => (
                <tr key={role} data-role={role}>
                  <th scope="row">{t(`machineStatus.roles.${role}`)}</th>
                  <td>{formatNumber(ai, locale)}</td>
                  <td>{formatNumber(processes, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {totals.missing ? (
            <p className="nd-note" data-part="roles-missing">
              {t("machineStatus.roles.missing")}
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

function Sessions({ machineId, status: { sessions, sessions_remaining: remaining }, isStale }: { machineId: string; status: MachineStatus; isStale: IsStale }) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  const sessionName = (sessionId: string) => {
    const container = feed.containers.find((found) => found.machine_id === machineId && found.session_id === sessionId);
    return container === undefined ? t("machineStatus.unknownSession") : nameOf(container);
  };
  return (
    <section data-part="status-sessions">
      <h3>{t("machineStatus.perSession")}</h3>
      {sessions === null ? (
        <p>
          <Unmeasured />
        </p>
      ) : sessions.length === 0 ? (
        <p className="nd-note">{t("machineStatus.noSessions")}</p>
      ) : (
        sessions.map((session) => <SessionSizes key={session.session_id} session={session} name={sessionName(session.session_id)} isStale={isStale} />)
      )}
      {remaining === undefined ? null : <p className="nd-note">{t("machineStatus.remaining", { count: remaining })}</p>}
    </section>
  );
}

/** セッションのコンテナ 1 つの大きさ。初めは閉じ、閉じていても名前と全体の大きさを出す */
function SessionSizes({ session, name, isStale }: { session: SessionStatus; name: string; isStale: IsStale }) {
  const { t, now, ...format } = useI18n();
  const { container_sizes: whole, workspace_sizes: inner } = session;
  const sizeOf = (bytes: number | null | undefined) => (bytes == null ? <Unmeasured notYet={bytes === undefined} /> : formatBytes(bytes, format.locale));
  const labelOf = (part: ReturnType<typeof sizeRows>[number]["part"]) => {
    if (part !== "worktree" || !inner) return t(`machineStatus.sizes.${part}`);
    return inner.worktrees === null ? t("machineStatus.sizes.worktreeUncounted") : t("machineStatus.sizes.worktrees", { count: inner.worktrees });
  };
  const measured = [
    { key: "machineStatus.sizes.wholeAt", at: whole?.measured_at },
    { key: "machineStatus.sizes.innerAt", at: inner?.measured_at },
  ] as const;
  return (
    <details data-session={session.session_id}>
      <summary>
        <span>
          {name}
          {session.running ? null : ` ${t("machineStatus.isStopped")}`}
        </span>
        <span data-part="status-total">{sizeOf(totalSize(session))}</span>
      </summary>
      <dl>
        {sizeRows(session).map(({ part, bytes }) => (
          <div key={part} data-size={part}>
            <dt>{labelOf(part)}</dt>
            <dd>{sizeOf(bytes)}</dd>
          </div>
        ))}
      </dl>
      {measured.map(({ key, at }) => {
        if (at === undefined) return null;
        const text = t(key, { at: formatShortDateTime(at, now(), format) });
        return (
          <p key={key} className="nd-note" data-part="status-measured">
            {isStale("heavy", at) ? <OldAt>{text}</OldAt> : text}
          </p>
        );
      })}
    </details>
  );
}
