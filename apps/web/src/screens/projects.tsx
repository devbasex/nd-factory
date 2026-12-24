import { useContext, useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { type FrameState, roleFor, type RouteClient, type RouteScreenProps, type ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { projectSettingsPath, projectsPath, routePath } from "../routes/route-table.ts";
import { EmptyState } from "../ui/empty-state.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { Loading } from "../ui/loading.tsx";
import { includesWords } from "./frame/search-candidates.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { type ProjectDraft, ProjectNewScreen } from "./project-new.tsx";
import { ProjectSettingsScreen } from "./project-settings.tsx";
import { type Transfer, TransferRow } from "./project-transfer-row.tsx";
import { SettingsPlaceContext } from "./settings/attention.ts";
import { SettingsFrame } from "./settings/settings-frame.tsx";
import { FROM_LIST, usePaneFocus } from "./settings/settings-pane.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, KeptNote, rowsOf } from "./shared/settings-parts.tsx";

// 設定の「プロジェクト」。R27 はチームをまたいだ一覧・作成・移管の受け入れ、R28 は 1 つのプロジェクトの設定
// （docs/nd-factory/project-settings.md の「区分とページの形」）。一覧は枠が読んだ値だけで出し、読み出しを足さない

type Team = NonNullable<FrameState["teams"]>[number];

// 絞る欄を出す、プロジェクトの件数
const FILTER_FROM = 8;

// 一覧から最後に開いたプロジェクトと、そのときの一覧の履歴。同じ履歴へ戻ったときだけ、開いた行へフォーカスを戻す
let lastOpened: { key: string; projectId: string } | null = null;

// 1 つのチームへの、受け入れ待ちの移管。読むのは持ち主のチームだけ。無ければ何も出さない
function TeamTransfers({ client, io, team }: { client: RouteClient<"R27">; io: ScreenIo; team: Team }) {
  const { t } = useI18n();
  const teamId = team.team_id;
  const returnTo = projectsPath(teamId);
  const spec = useMemo(
    (): ReadSpec<"R27", Transfer[]> => ({
      reads: [{ op: "project_transfers.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      // ダミーは行を絞らないので、このチームへの移管だけを出す
      select: (parts) => ((parts["project_transfers.list"] ?? []) as Transfer[]).filter((r) => r.to_team_id === teamId),
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.team.states.failed" });
  const rows = rowsOf(read);
  // 受け入れた後は行が無くなるので、結果の文だけが残る
  const nothing = rows === "loading" || rows.length === 0;
  if (nothing && action.note === null && action.left === null && action.asked === null) return null;
  const title = t("screens.projects.transfers", { team: team.name });
  return (
    <section aria-label={title} data-transfers={teamId}>
      <h3>{title}</h3>
      <ActionNotes action={action} online={io.online()} />
      {rows === "unread" ? <p className="nd-note">{t("screens.team.items.unread")}</p> : null}
      {Array.isArray(rows) && rows.length > 0 ? (
        <ul className="nd-queue">
          {rows.map((r) => (
            <TransferRow key={r.transfer_id} teamId={teamId} transfer={r} owner io={io} action={action} reload={read.reload} />
          ))}
        </ul>
      ) : null}
      <AskDialog action={action} />
    </section>
  );
}

type Row = { id: string; name: string; primary: string | undefined; subs: number; words: string };

// 1 つのチームのプロジェクト。filtering の間は、当てはまる行だけを受け、作成のリンクを出さない
function TeamProjects({ team, rows, filtering, onCreate }: { team: Team; rows: readonly Row[]; filtering: boolean; onCreate: () => void }) {
  const { t } = useI18n();
  const { key } = useLocation();
  const owner = team.my_role === "owner";
  return (
    <section aria-label={team.name} data-team={team.team_id}>
      <h3>
        {team.name} <small className="nd-note">{t(owner ? "settings.team.roles.owner" : "settings.team.roles.member")}</small>
      </h3>
      {rows.length === 0 ? (
        <p className="nd-note">{t("screens.team.empty.projects")}</p>
      ) : (
        <ul className="nd-queue">
          {rows.map(({ id, name, primary, subs }) => (
            <li key={id} className="nd-queue-row" data-project={id}>
              <Link
                className="nd-link-block"
                to={projectSettingsPath(id)}
                state={FROM_LIST}
                data-opens={id}
                onClick={() => {
                  lastOpened = { key, projectId: id };
                }}
              >
                {name}
              </Link>
              {primary === undefined ? null : <span className="nd-note">{[primary, ...(subs === 0 ? [] : [t("screens.projects.subs", { count: subs })])].join(" ・ ")}</span>}
            </li>
          ))}
        </ul>
      )}
      {owner && !filtering ? (
        <Link className="nd-link-block" to={projectsPath(team.team_id, true)} state={FROM_LIST} data-opens={`new-${team.team_id}`} onClick={onCreate}>
          {t("screens.team.actions.createProject")}
        </Link>
      ) : null}
    </section>
  );
}

type Kept = { teamId: string; draft: ProjectDraft };
type ListProps = Omit<RouteScreenProps<"R27">, "role" | "params"> & { teams: readonly Team[]; projectTeams: ReadonlyMap<string, string> };

function ProjectList({ client, io, frame, self, teams, projectTeams }: ListProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { key, state: visit } = useLocation();
  const [search] = useSearchParams();
  const { repositories } = useContext(SessionFeedContext);
  const header = useContext(SettingsPlaceContext).teamId;
  const [query, setQuery] = useState("");
  // 0 件で自分から開いた作成の欄を、キャンセルで閉じたか
  const [closed, setClosed] = useState(false);
  // 作成をキャンセルして残した書きかけと、「入力に戻る」で開き直している書きかけ。ページの状態にだけ持つ
  const [kept, setKept] = useState<Kept | null>(null);
  const [restoring, setRestoring] = useState<Kept | null>(null);

  // 先頭は URL のチーム、無ければヘッダーで選んだチーム。1 人だけのチーム（ndf-home）は最後に置く
  const asked = search.get("team");
  const rank = (team: Team) => (team.team_id === asked ? 0 : team.solo === true ? 3 : team.team_id === header ? 1 : 2);
  const ordered = teams.toSorted((a, b) => rank(a) - rank(b));
  const owned = ordered.filter((team) => team.my_role === "owner");

  const empty = projectTeams.size === 0;
  const creating = search.get("new") === "1";
  const createIn = (creating ? (asked ?? owned[0]?.team_id) : empty && !closed ? owned[0]?.team_id : undefined) ?? null;
  const box = usePaneFocus(creating && createIn !== null ? `new-${createIn}` : null, lastOpened?.key === key ? lastOpened.projectId : (visit as { opened?: string } | null)?.opened);
  useEffect(() => {
    if (!creating) setRestoring(null);
  }, [creating]);
  const restore = () => {
    if (kept === null) return;
    setRestoring(kept);
    setKept(null);
    void navigate(projectsPath(kept.teamId, true), { state: FROM_LIST });
  };

  const rowsIn = (team: Team): Row[] =>
    [...projectTeams]
      .filter(([, teamId]) => teamId === team.team_id)
      .map(([id]) => {
        const own = repositories.filter((r) => r.project_id === id);
        const name = frame.projectNames.get(id) ?? id;
        return { id, name, primary: own.find((r) => r.primary === true)?.github_repo, subs: own.filter((r) => r.primary !== true).length, words: [name, ...own.map((r) => r.github_repo)].join("\n") };
      });
  const filtering = query.trim() !== "";
  const groups = ordered.map((team) => ({ team, rows: rowsIn(team).filter(({ words }) => !filtering || includesWords(words, query)) })).filter(({ rows }) => !filtering || rows.length > 0);

  return (
    <div ref={box} data-state={empty ? "empty" : "rows"}>
      {creating ? null : (
        <>
          <h2>{t("routes.projects.title")}</h2>
          {owned.map((team) => (
            <TeamTransfers key={team.team_id} client={client} io={io} team={team} />
          ))}
        </>
      )}
      {createIn !== null ? (
        <ProjectNewScreen
          key={createIn}
          {...{ client, io, frame, self }}
          role={roleFor("R9", { teamId: createIn }, teams, null)}
          params={{ teamId: createIn }}
          list={projectsPath(asked ?? undefined)}
          initial={restoring?.teamId === createIn ? restoring.draft : undefined}
          onKeep={(draft) => setKept({ teamId: createIn, draft })}
          onCancel={() => setClosed(true)}
        />
      ) : (
        <>
          {kept === null ? null : <KeptNote onRestore={restore} />}
          {teams.length === 0 ? <p>{t("screens.projects.none")}</p> : null}
          {owned.length === 0 ? (
            <p className="nd-note" data-part="owner-creates">
              {t("screens.projects.ownerCreates")}
            </p>
          ) : null}
          {projectTeams.size < FILTER_FROM ? null : (
            <input className="nd-settings-find" type="search" data-part="project-filter" aria-label={t("screens.projects.find")} placeholder={t("screens.projects.find")} value={query} onChange={(event) => setQuery(event.target.value)} />
          )}
          {filtering && groups.length === 0 ? (
            <p className="nd-note" role="status">
              {t("screens.projects.notFound")}
            </p>
          ) : null}
          {groups.map(({ team, rows }) => (
            <TeamProjects key={team.team_id} team={team} rows={rows} filtering={filtering} onCreate={() => setKept(null)} />
          ))}
        </>
      )}
    </div>
  );
}

/** R27 プロジェクトの一覧。つながらずに開いたら中身を出さない。開いた後に切れたときは、表示したまま残す */
export function ProjectsScreen({ client, io, frame, self }: RouteScreenProps<"R27">) {
  const online = io.online();
  const [readable, setReadable] = useState(online);
  if (online && !readable) setReadable(true);
  const { teams, projectTeams } = frame;
  let body;
  if (!readable) body = <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />;
  else if (teams !== null && projectTeams !== null) body = <ProjectList {...{ client, io, frame, self, teams, projectTeams }} />;
  else if (frame.failed === true) body = <ErrorNotice code="unavailable" {...(frame.reload === undefined ? {} : { onRetry: frame.reload })} />;
  else body = <Loading />;
  return (
    <SettingsFrame tab="projects" items={[]}>
      {body}
    </SettingsFrame>
  );
}

/**
 * R28 1 つのプロジェクトの設定。見えるかはサーバーが決め、見えないプロジェクトは無いものと同じに出す。
 * 枠が読んだ割り当て先のチームは、「チーム」の区分と、戻る一覧の先頭を決めるのに使う
 */
export function ProjectScreen(props: RouteScreenProps<"R28">) {
  const projectId = props.params["projectId"] ?? "";
  const teamId = props.frame.projectTeams?.get(projectId);
  // 一覧から開いたときと、作った後は、見出しへフォーカスを移す
  const visit = useLocation().state as { fromList?: unknown; created?: unknown } | null;
  const box = usePaneFocus(projectId, visit?.fromList === true || visit?.created === true ? null : projectId);
  return (
    <SettingsFrame tab="projects" items={[]} {...(teamId === undefined ? {} : { teamId })}>
      <div ref={box}>
        <ProjectSettingsScreen key={projectId} {...props} list={projectsPath(teamId)} />
      </div>
    </SettingsFrame>
  );
}
