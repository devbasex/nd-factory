import { type ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { CopyButton } from "../../ui/copy-button.tsx";
import { Menu } from "../../ui/menu.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { dataOf, placementLabel, type SessionData, stateAsOf, timeOf } from "./group-sessions.ts";
import { conversationsOf } from "./session-chain.ts";
import { ControlButtons, ControlNotices, useSessionControl } from "./session-control.tsx";
import { isContainerStopped, isStarting, type ListState } from "./session-list.ts";
import { sessionPath, STATE_BADGES } from "./session-nav.tsx";
import { canRename, RenameForm, ShortIdCopy } from "./session-rename.tsx";
import { statusCells } from "./session-status.ts";
import { useStatusNow } from "./session-status-view.tsx";
import { withoutPanel } from "./side-panel.tsx";

// 会話（R17）の見出し。名前・短いセッション ID・状態・置き場・ブランチと、「名前」「過去の会話」「ターミナル」を置く

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

const ENDED_BADGE = { tone: "neutral", labelKey: "local.list.ended" } as const;
const NONE: ReadonlyMap<string, string> = new Map();
const dataOfRow = (row: SessionRow): SessionData => dataOf(row, NONE, NONE);

/** 会話が終わったか、コンテナが止まっているか準備の途中である。文を渡す先が動いていない */
export const isSessionStopped = (machine: MachineRow | null, row: SessionRow, container: ContainerRow | null): boolean =>
  isContainerStopped({ places: machine?.places ?? [] }, row, container) || isStarting(container) || row.state?.kind === "ended";

// 画面が作ったセッションのコンテナの ID。コンテナの名前と、NDF が中で起こす tmux のサーバー（`ndf-lanes`）の名前が決まっている（machines.md の「セッションのコンテナ」）
const SESSION_CONTAINER = /^ses_/;

// セッションのコンテナの中で、会話の端末へ入るコマンド。F8 でシェルに出た後に、会話へ戻るときにも打つ
const ATTACH = "tmux -L ndf-lanes attach -t session";

/** 会話につなぐコマンド。画面が作ったコンテナでは動いている端末へ入り（`docker exec` の既定の `TERM` では 24 bit 色が出ないので渡す）、ほかでは作業フォルダーで会話を続ける。テストが使う @internal */
export function connectCommand(row: Pick<SessionRow, "container_id" | "session_id">): { command: string; attach: boolean } {
  return SESSION_CONTAINER.test(row.container_id)
    ? { command: `docker exec -it -e TERM=xterm-256color nd-${row.container_id} ${ATTACH}`, attach: true }
    : { command: `claude --resume ${row.session_id}`, attach: false };
}

// 見出しの名前。届いていなければ起動の時刻
function SessionName({ data }: { data: SessionData }) {
  const { locale, timeZone } = useI18n();
  return data.nameIsStartedAt ? formatDateTime(data.name, { locale, timeZone }) : data.name;
}

// 同じ置き場の、ほかの終わった会話。開いたときに読む
async function readPast(client: LocalClient, machine: MachineRow | null, current: SessionRow, container: ContainerRow | null): Promise<readonly SessionData[]> {
  const rows: SessionRow[] = [];
  const read = async (cursor: string | null): Promise<string | null> => {
    const reply = await client.call("local_sessions.list", [{ machine_id: current.machine_id, ...(cursor === null ? {} : { cursor }) }]);
    const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (first?.ok !== true) throw new Error("read");
    rows.push(...first.items);
    return first.next_cursor;
  };
  for (let cursor = await read(null); cursor !== null; cursor = await read(cursor));
  return conversationsOf(rows)
    .map(({ row }) => row)
    .filter((row) => row.container_id === current.container_id && row.session_id !== current.session_id && isSessionStopped(machine, row, container))
    .sort((a, b) => timeOf(b.last_chunk_at) - timeOf(a.last_chunk_at))
    .map(dataOfRow);
}

type PastProps = { client: LocalClient; online: boolean; machine: MachineRow | null; session: SessionRow; container: ContainerRow | null };

function PastList({ client, online, machine, session, container, onPick }: PastProps & { onPick: () => void }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const [found, setFound] = useState<readonly SessionData[] | "loading" | "failed">("loading");
  // 開いている間に届いた新しい行では読み直さない
  const [target] = useState({ machine, session, container });
  useEffect(() => {
    if (!online) return;
    let alive = true;
    readPast(client, target.machine, target.session, target.container).then(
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
      {attach ? (
        <>
          <p className="nd-note">{t("local.session.terminalShell", { command: ATTACH })}</p>
          <p className="nd-note">{t("local.session.terminalSelect")}</p>
        </>
      ) : null}
    </>
  );
}

type HeadProps = {
  client: LocalClient;
  io: ScreenIo;
  machine: MachineRow | null;
  session: SessionRow;
  branch: string | null;
  // 一覧と同じ決め方の状態
  state: ListState;
  // 会話だけが終わり、同じセッションで別の会話が動いている。「停止中」と出さない
  ended: boolean;
  // セッションのコンテナ。画面から始めたセッションでなければ null
  container: ContainerRow | null;
  // コンテナのプロジェクトのチーム。分からなければ null
  teamId: string | null;
  // コンテナの一覧を読み直す
  reload: () => void;
  // 補助パネルを開閉するボタン
  panelToggle: ReactNode;
  // 内部の行と思考を出すかの切り替え
  detailToggle: ReactNode;
};

// ワークスペースの表示。ブランチの届いていない会話では、会話ログから取ったものを添える
function workspaceOf(session: SessionRow, branch: string | null, now: number): string | undefined {
  const workspace = statusCells(session.status, now).cells.find((cell) => cell.id === "workspace");
  return session.status?.workspace?.branch ? workspace?.text : [workspace?.text, branch].filter(Boolean).join("・");
}

// 見出しの置き場の行。マシンと置き場・フォルダ・ワークスペース・最終受信・状態を確認した時刻
function PlaceLine({ machine, session, branch, folder, now }: Pick<HeadProps, "machine" | "session" | "branch"> & { folder: string | null; now: number }) {
  const { t } = useI18n();
  const where = workspaceOf(session, branch, now);
  const place = placementLabel(session.container_id, session.place.name);
  const asOf = machine === null ? null : stateAsOf(machine, session, now);
  return (
    <p className="nd-note">
      {machine === null ? place : t("local.session.place", { machine: machine.name, place })}
      {folder === null || where?.includes(folder) ? null : ` ・ ${folder}`}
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
  );
}

export function LocalSessionHead({ client, io, machine, session, branch, state, ended, container, teamId, reload, panelToggle, detailToggle }: HeadProps) {
  const { t } = useI18n();
  const now = useStatusNow(io.clock);
  const control = useSessionControl({ client, io, container, machine, teamId, returnTo: sessionPath(session), reload });
  const data = dataOfRow(session);
  return (
    <header className="nd-local-head">
      <div className="nd-chat-head">
        <StatusBadge {...(ended && state === "stopped" ? ENDED_BADGE : STATE_BADGES[state])} />
        <h1>
          <SessionName data={data} />
        </h1>
        <ShortIdCopy container={container} />
        {session.role === "conductor" ? <StatusBadge tone="neutral" labelKey="local.session.roleConductor" /> : null}
        <div className="nd-local-actions">
          {container === null || !canRename(container) ? null : (
            <Menu label={t("local.rename.menu")}>{() => <RenameForm client={client} io={io} container={container} shown={data.nameIsStartedAt ? "" : data.name} returnTo={sessionPath(session)} reload={reload} />}</Menu>
          )}
          <Menu label={t("local.session.past")}>{(close) => <PastList client={client} online={io.online()} machine={machine} session={session} container={container} onPick={close} />}</Menu>
          <Menu className="nd-terminal-menu" label={t("local.session.terminal")}>{() => <Terminal session={session} />}</Menu>
          {control === null || control.kinds.length === 0 ? null : (
            <>
              <Menu label={t("local.control.menu")}>{() => <ControlButtons control={control} only={["stop", "delete"]} />}</Menu>
              <ControlButtons control={control} only={["resume"]} />
            </>
          )}
          {detailToggle}
          {panelToggle}
        </div>
      </div>
      {control === null ? null : <ControlNotices control={control} />}
      <PlaceLine machine={machine} session={session} branch={branch} folder={data.folder} now={now} />
    </header>
  );
}
