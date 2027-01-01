import { type ReactNode, useContext, useEffect, useState } from "react";
import { Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type FormatOpts, formatDateTime } from "../../i18n/format.ts";
import { projectSettingsPath } from "../../routes/route-table.ts";
import { Menu, MenuGroup, MenuItem, MenuLink } from "../../ui/menu.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TimeText } from "../../ui/time-text.tsx";
import { NARROW_MEDIA, useMedia } from "../documents/media.ts";
import { groupNameOf } from "../shared/account-groups.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";
import { FirstGuideMenuItem } from "./first-guide.tsx";
import type { FirstGuide } from "./first-guide-state.tsx";
import { GithubDialog, GithubMenuItem } from "./github-requests.tsx";
import { dataOf, type NamedSessionRow, placementLabel, type SessionData, stateAsOf } from "./group-sessions.ts";
import type { SessionQueue } from "./queue-view.ts";
import { SessionFeedContext } from "./session-feed.ts";
import { ControlButtons, ControlGroup, ControlItems, ControlNotices, ForceMode, type SessionControl } from "./session-control.tsx";
import { isContainerStopped, isStarting, type ListState } from "./session-list.ts";
import { containerPath, sessionPath, STATE_BADGES } from "./session-nav.tsx";
import { currentContainer } from "./session-move-chain.ts";
import { canRename, HeadName, ShortIdCopy } from "./session-rename.tsx";
import { statusCells } from "./session-status.ts";
import { useStatusNow } from "./session-status-view.tsx";
import { TerminalDialog } from "./terminal-dialog.tsx";

// 会話（R17）の見出し（docs/nd-factory/detail/local-conversation.md の「見出し」）。名前（押すとその場で直せる）・短いセッション ID・状態・置き場・ブランチと、
// 「再開」・「⋯」（表示・ツール・セッション・削除）・進捗を開くボタンを置く

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;
type LocalClient = RouteClient<"R17">;

const ENDED_BADGE = { tone: "neutral", labelKey: "local.list.ended" } as const;
const NONE: ReadonlyMap<string, string> = new Map();
const dataOfRow = (row: NamedSessionRow): SessionData => dataOf(row, NONE, NONE);

/** 会話が終わったか、コンテナが止まっているか準備の途中である。文を渡す先が動いていない */
export const isSessionStopped = (machine: MachineRow | null, row: SessionRow, container: ContainerRow | null): boolean =>
  isContainerStopped({ places: machine?.places ?? [] }, row, container) || isStarting(container) || row.state?.kind === "ended";

// 見出しの名前。届いていなければ起動の時刻
function nameLabel(data: SessionData, format: FormatOpts): string {
  return data.nameIsStartedAt ? formatDateTime(data.name, format) : data.name;
}

type HeadProps = {
  // セッションのプロジェクト。分からなければ null で、名前を出さない
  project?: { project_id: string; name?: string } | null;
  client: LocalClient;
  io: ScreenIo;
  machine: MachineRow | null;
  session: NamedSessionRow;
  branch: string | null;
  // 一覧と同じ決め方の状態
  state: ListState;
  // 会話だけが終わり、同じセッションで別の会話が動いている。「停止中」と出さない
  ended: boolean;
  // セッションのコンテナ。フロントから始めたセッションでなければ null
  container: ContainerRow | null;
  // 停止・再開・削除の口。入力欄の場所の「再開」と同じものを使う。フロントから始めたセッションでなければ null
  control: SessionControl | null;
  // 操作の進みと理由を、入力欄の上に出しているか（見出しには出さない）
  noticesDocked: boolean;
  // 最後に読んだセッションのキュー。サブリポジトリを取得か計画へ加えられない理由を出すのに使う
  queue?: SessionQueue | null;
  // コンテナの一覧を読み直す
  reload: () => void;
  // 進捗を開くボタン
  panelToggle: ReactNode;
  // 内部の行と思考を出すかの切り替え。「⋯」の中に置く
  detailToggle: ReactNode;
  // サブパネルの「シナリオ」を開く。出さない会話では null
  onScenarios: (() => void) | null;
  // 最初の 1 件の案内。閉じていれば、開き直す項目を「⋯」に出す
  guide?: FirstGuide | null;
};

// ワークスペースの表示。ブランチの届いていない会話では、会話ログから取ったものを添える
function workspaceOf(session: SessionRow, branch: string | null, now: number): string | undefined {
  const workspace = statusCells(session.status, now).cells.find((cell) => cell.id === "workspace");
  return session.status?.workspace?.branch ? workspace?.text : [workspace?.text, branch].filter(Boolean).join("・");
}

// 見出しの置き場の行。使っているアカウントグループの名前（2 つ以上の人だけ）・プロジェクトの名前（押すとその設定を開く）・マシンと置き場・フォルダ・ワークスペース・最終受信・状態を確認した時刻
function PlaceLine({ project = null, machine, session, branch, group, folder, now }: Pick<HeadProps, "project" | "machine" | "session" | "branch"> & { group: string | null; folder: string | null; now: number }) {
  const { t } = useI18n();
  const where = workspaceOf(session, branch, now);
  const place = placementLabel(session.container_id, session.place.name);
  const asOf = machine === null ? null : stateAsOf(machine, session, now);
  return (
    <p className="nd-note">
      {group === null ? null : (
        <>
          <b data-part="account-group">{group}</b>
          {" ・ "}
        </>
      )}
      {project?.name === undefined ? null : (
        <>
          <Link className="nd-inline" to={projectSettingsPath(project.project_id)} title={t("local.session.projectSettings")} data-part="project">
            {project.name}
          </Link>
          {" ・ "}
        </>
      )}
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

// ndf-home のリポジトリが GitHub で公開に変わったことの知らせ（docs/nd-factory/detail/work-repository.md の「private でなくなったときの知らせ」）。
// 知らせるだけで、何も止めない。読めなかったときは、公開とは言えないので何も出さない
function ExposedLine({ client, projectId, online }: { client: LocalClient; projectId: string; online: boolean }) {
  const { t } = useI18n();
  const [repository, setRepository] = useState<string | null>(null);
  useEffect(() => {
    if (!online) return;
    return untilCleanup(
      client.call("themes.list", [{ project_id: projectId }]),
      (reply) => {
        const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
        const set = first?.ok === true ? first.items[0] : undefined;
        setRepository(set?.private === false ? set.repository : null);
      },
      () => setRepository(null),
    );
  }, [client, projectId, online]);
  return repository === null ? null : (
    <p className="nd-note" role="status" data-part="exposed">
      {t("screens.work.exposed", { repository })}{" "}
      <a className="nd-inline" href={`https://github.com/${repository}/settings`} target="_blank" rel="noopener noreferrer">
        {t("screens.work.exposedOpen")}
      </a>
    </p>
  );
}

export function LocalSessionHead({ project = null, client, io, machine, session, branch, state, ended, container, control, noticesDocked, queue = null, reload, panelToggle, detailToggle, onScenarios, guide = null }: HeadProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const feed = useContext(SessionFeedContext);
  const { accountGroups } = feed;
  const now = useStatusNow(io.clock);
  const data = dataOfRow(session);
  const label = nameLabel(data, i18n);
  const narrow = useMedia(NARROW_MEDIA);
  const [terminal, setTerminal] = useState(false);
  const [github, setGithub] = useState(false);
  const mission = container?.consultation?.mission === true;
  // 元のミッション。ミッションから始めていないか、元のセッションがもう無ければ undefined
  const origin = container?.mission_session_id === undefined ? undefined : currentContainer(feed.containers, container.mission_session_id);
  // 「設定を進める」の一覧を出さない間も、「新しく作成」の一覧を開けるよう、パネルの名前で出す
  const setsUp = useContext(FeatureFlagsContext).get("mission_scenarios") === true;
  // GitHub への書き込みの依頼は、ミッションのセッションだけにある
  const githubProps = mission ? { client, io, machineId: session.machine_id, sessionId: container.session_id, returnTo: sessionPath(session) } : null;
  return (
    <header className="nd-local-head">
      <div className="nd-chat-head">
        <StatusBadge {...(ended && state === "stopped" ? ENDED_BADGE : STATE_BADGES[state])} />
        {container === null || !canRename(container) ? (
          <h1>{label}</h1>
        ) : (
          <HeadName client={client} io={io} container={container} shown={data.nameIsStartedAt ? "" : data.name} label={label} returnTo={sessionPath(session)} reload={reload} />
        )}
        <ShortIdCopy container={container} />
        {session.role === "conductor" ? <StatusBadge tone="neutral" labelKey="local.session.roleConductor" /> : null}
        <div className="nd-local-actions">
          {control === null ? null : <ControlButtons control={control} only={["resume", "unpause"]} />}
          <Menu className="nd-head-menu" label="⋯" name={t("local.control.menuOf", { name: label })}>
            {(close) => (
              <>
                {/* スマートフォンの幅では、見出しの名前の幅を残すため、短いセッション ID のコピーをここへ移す */}
                {narrow && container?.short_id != null ? (
                  <MenuGroup>
                    <ShortIdCopy container={container} inMenu />
                  </MenuGroup>
                ) : null}
                {origin === undefined ? null : (
                  <MenuGroup>
                    <MenuLink icon="undo" to={containerPath(feed, origin)} onSelect={close}>
                      {t("local.session.originMission")}
                    </MenuLink>
                  </MenuGroup>
                )}
                <MenuGroup labelKey="local.control.group.view">{detailToggle}</MenuGroup>
                <MenuGroup labelKey="local.control.group.tools">
                  {control === null ? null : <ControlItems control={control} only={["give"]} after={close} />}
                  <MenuItem
                    icon="terminal"
                    onSelect={() => {
                      close();
                      setTerminal(true);
                    }}
                  >
                    {t("local.session.terminal")}
                  </MenuItem>
                  {onScenarios === null ? null : (
                    <MenuItem
                      icon="move"
                      onSelect={() => {
                        close();
                        onScenarios();
                      }}
                    >
                      {t(setsUp ? "screens.mission.setupTitle" : "local.panel.scenarios")}
                    </MenuItem>
                  )}
                  <FirstGuideMenuItem guide={guide} online={io.online()} onSelect={close} />
                  {githubProps === null ? null : (
                    <GithubMenuItem
                      {...githubProps}
                      onSelect={() => {
                        close();
                        setGithub(true);
                      }}
                    />
                  )}
                </MenuGroup>
                {control === null ? null : (
                  <ForceMode control={control}>
                    {(force, toggle) => (
                      <>
                        <ControlGroup labelKey="local.control.group.session" control={control} only={["restart", "pause", "unpause", "stop"]} after={close} force={force} tail={toggle} />
                        <ControlGroup control={control} only={["delete"]} after={close} force={force} />
                      </>
                    )}
                  </ForceMode>
                )}
              </>
            )}
          </Menu>
          {panelToggle}
        </div>
      </div>
      {control === null ? null : <ControlNotices control={control} docked={noticesDocked} queue={queue} />}
      {terminal ? <TerminalDialog machine={machine} session={session} container={container} online={io.online()} onClose={() => setTerminal(false)} /> : null}
      {github && githubProps !== null ? <GithubDialog {...githubProps} onClose={() => setGithub(false)} /> : null}
      <PlaceLine project={project} machine={machine} session={session} branch={branch} group={groupNameOf(accountGroups, container?.account_group, t)} folder={data.folder} now={now} />
      {container?.consultation == null ? null : <ExposedLine key={container.project_id} client={client} projectId={container.project_id} online={io.online()} />}
    </header>
  );
}
