import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { Menu } from "../../ui/menu.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { dataOf, isPlaceStopped, type SessionData, stateAsOf, timeOf } from "./group-sessions.ts";
import { listStateOf } from "./session-list.ts";
import { sessionPath, STATE_BADGES } from "./session-nav.tsx";
import { statusCells } from "./session-status.ts";
import { SessionStatusBar, useStatusNow } from "./session-status-view.tsx";
import { withoutPanel } from "./side-panel.tsx";

// 会話（R17）の見出し。名前・状態・置き場・ブランチ・使用率と、「過去の会話」「ターミナル」を置く

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type LocalClient = RouteClient<"R17">;

const NONE: ReadonlyMap<string, string> = new Map();
const dataOfRow = (row: SessionRow): SessionData => dataOf(row, NONE, NONE);

const stateOf = (machine: MachineRow | null, row: SessionRow) => listStateOf(row, isPlaceStopped({ places: machine?.places ?? [] }, row.container_id, [row]));

/** 会話が終わったか、コンテナが止まっている。文を渡す先が動いていない */
export const isSessionStopped = (machine: MachineRow | null, row: SessionRow): boolean => stateOf(machine, row) === "stopped";

// 画面が作ったセッションのコンテナの ID。コンテナの名前と、中の tmux の名前が決まっている（machines.md の「セッションのコンテナ」）
const SESSION_CONTAINER = /^ses_/;

/** 会話につなぐコマンド。画面が作ったコンテナでは動いている端末へ入り、ほかでは作業フォルダーで会話を続ける。テストが使う @internal */
export function connectCommand(row: Pick<SessionRow, "container_id" | "session_id">): { command: string; attach: boolean } {
  return SESSION_CONTAINER.test(row.container_id)
    ? { command: `docker exec -it nd-${row.container_id} tmux -L ndf-lanes attach -t session`, attach: true }
    : { command: `claude --resume ${row.session_id}`, attach: false };
}

// 見出しの名前。届いていなければ起動の時刻
function SessionName({ data }: { data: SessionData }) {
  const { locale, timeZone } = useI18n();
  return data.nameIsStartedAt ? formatDateTime(data.name, { locale, timeZone }) : data.name;
}

// 同じ置き場の、ほかの終わった会話。開いたときに読む
async function readPast(client: LocalClient, machine: MachineRow | null, current: SessionRow): Promise<readonly SessionData[]> {
  const rows: SessionRow[] = [];
  const read = async (cursor: string | null): Promise<string | null> => {
    const reply = await client.call("local_sessions.list", [{ machine_id: current.machine_id, ...(cursor === null ? {} : { cursor }) }]);
    const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (first?.ok !== true) throw new Error("read");
    rows.push(...first.items);
    return first.next_cursor;
  };
  for (let cursor = await read(null); cursor !== null; cursor = await read(cursor));
  return rows
    .filter((row) => row.container_id === current.container_id && row.session_id !== current.session_id && row.agent_id === null && isSessionStopped(machine, row))
    .sort((a, b) => timeOf(b.last_chunk_at) - timeOf(a.last_chunk_at))
    .map(dataOfRow);
}

type PastProps = { client: LocalClient; online: boolean; machine: MachineRow | null; session: SessionRow };

function PastList({ client, online, machine, session, onPick }: PastProps & { onPick: () => void }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const [found, setFound] = useState<readonly SessionData[] | "loading" | "failed">("loading");
  // 開いている間に届いた新しい行では読み直さない
  const [target] = useState({ machine, session });
  useEffect(() => {
    if (!online) return;
    let alive = true;
    readPast(client, target.machine, target.session).then(
      (rows) => alive && setFound(rows),
      () => alive && setFound("failed"),
    );
    return () => {
      alive = false;
    };
  }, [client, online, target]);
  if (typeof found === "string") {
    return <p className="nd-note">{t(!online ? "common.needsConnection" : found === "loading" ? "common.loading" : "local.session.pastFailed")}</p>;
  }
  if (found.length === 0) return <p className="nd-note">{t("local.session.pastEmpty")}</p>;
  return (
    <ul>
      {found.map((data) => (
        <li key={data.key}>
          <Link to={`${sessionPath(data.row)}${withoutPanel(search)}`} onClick={onPick}>
            <span>
              <SessionName data={data} />
            </span>
            {data.row.last_chunk_at === null ? null : (
              <span className="nd-note">
                <TimeText iso={data.row.last_chunk_at} mode="relative" />
              </span>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Terminal({ session }: { session: SessionRow }) {
  const { t } = useI18n();
  const { command, attach } = connectCommand(session);
  return (
    <>
      <p>{t(attach ? "local.session.terminalAttach" : "local.session.terminalResume")}</p>
      <div className="nd-scroll nd-code" tabIndex={0}>
        <pre>{command}</pre>
      </div>
      <CopyButton text={command} labelKey="copy.command" />
    </>
  );
}

type HeadProps = { client: LocalClient; io: ScreenIo; machine: MachineRow | null; session: SessionRow; branch: string | null };

export function LocalSessionHead({ client, io, machine, session, branch }: HeadProps) {
  const { t } = useI18n();
  const now = useStatusNow(io.clock);
  const workspace = statusCells(session.status, now).cells.find((cell) => cell.id === "workspace");
  // ブランチの届いていない会話では、会話ログから取ったものを添える
  const where = session.status?.workspace?.branch ? workspace?.text : [workspace?.text, branch].filter(Boolean).join("・");
  const place = session.place.kind === "host" ? t("local.session.placeHost") : (session.place.name ?? session.container_id.slice(0, 12));
  const data = dataOfRow(session);
  const asOf = machine === null ? null : stateAsOf(machine, session, now);
  return (
    <header className="nd-local-head">
      <div className="nd-chat-head">
        <StatusBadge {...STATE_BADGES[stateOf(machine, session)]} />
        <h1>
          <SessionName data={data} />
        </h1>
        {session.role === "conductor" ? <StatusBadge tone="neutral" labelKey="local.session.roleConductor" /> : null}
        <div className="nd-local-actions">
          <Menu label={t("local.session.past")}>{(close) => <PastList client={client} online={io.online()} machine={machine} session={session} onPick={close} />}</Menu>
          <Menu label={t("local.session.terminal")}>{() => <Terminal session={session} />}</Menu>
        </div>
      </div>
      <p className="nd-note">
        {machine === null ? place : t("local.session.place", { machine: machine.name, place })}
        {data.folder === null || where?.includes(data.folder) ? null : ` ・ ${data.folder}`}
        {where ? ` ・ ${where}` : null}
        {session.last_chunk_at === null ? null : (
          <>
            {" ・ "}
            {t("local.session.lastReceived")} <TimeText iso={session.last_chunk_at} mode="relative" />
          </>
        )}
        {asOf === null ? null : (
          <>
            {" ・ "}
            {t("local.session.stateAsOf")} <TimeText iso={asOf} mode="relative" />
          </>
        )}
      </p>
      <SessionStatusBar status={session.status} now={now} />
    </header>
  );
}
