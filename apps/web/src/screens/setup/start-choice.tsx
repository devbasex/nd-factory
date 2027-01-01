import { FIRST_REPOSITORY_NAME } from "@nd-factory/contracts/values";
import { type ReactNode, useContext, useState } from "react";
import { generatePath, Link, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { NewSessionDialog, NewSessionWriterContext, useWorkProjectRead } from "../local/new-session-dialog.tsx";
import { useRememberedText } from "../local/remembered-flag.ts";
import type { SessionFeed } from "../local/session-feed.ts";
import { GithubConnect } from "../project-new-github.tsx";
import { PrivateRepositoryCreate } from "../work/ndf-home-create.tsx";
import { openedInvitation } from "./opened-invitation.ts";
import { StartMission } from "./setup-continue.tsx";
import type { SetupState } from "./setup-feed.ts";
import { isInvited, type SetupProgress, type StartKind } from "./setup-steps.ts";

// 始まりの選択（docs/nd-factory/first-guide.md の「始まりの選択」）。「今あるリポジトリを任せる」か「新しく作る」を選ぶ所で、セットアップの初め・
// 準備が済んだ後の最後のステップ・セッションが無いトップ（R2）に、同じ並びで出す。トグル first_guide が On のときだけ、呼び手が出す

type Teams = FrameState["teams"];

// ---- 並びと、始まり 1 つの枠 ----

function Starts({ title, note, children }: { title: MessageKey; note?: MessageKey; children: ReactNode }) {
  const { t } = useI18n();
  return (
    <section aria-label={t(title)} data-part="starts">
      <h2>{t(title)}</h2>
      <div className="nd-starts">{children}</div>
      {note === undefined ? null : <p className="nd-note">{t(note)}</p>}
    </section>
  );
}

type StartId = StartKind | "join";
type CardProps = { id: StartId; lead?: ReactNode; badge?: ReactNode };

function CardHead({ id, lead, badge }: CardProps) {
  const { t } = useI18n();
  return (
    <>
      <span>
        <b>{t(`screens.start.${id}.title`)}</b> {badge}
      </span>
      {lead === undefined ? null : <small>{lead}</small>}
    </>
  );
}

/** 押すと選べる始まり */
function StartPick({ pressed, onPress, ...head }: CardProps & { pressed: boolean; onPress: () => void }) {
  return (
    <button type="button" className="nd-start" data-start={head.id} aria-pressed={pressed} onClick={onPress}>
      <CardHead {...head} />
    </button>
  );
}

/** 始めるボタンを中に置く始まり */
function StartCard({ children, ...head }: CardProps & { children?: ReactNode }) {
  return (
    <div className="nd-start" data-start={head.id}>
      <CardHead {...head} />
      {children}
    </div>
  );
}

// ---- 招待された人 ----

const JoinedBadge = () => <StatusBadge tone="done" labelKey="screens.start.join.joined" />;

/** 招待リンクを開いて、まだ参加していない人の道。開いていた招待のページへ戻る。ほかの人には何も出さない */
function PendingJoin({ io, teams }: { io: ScreenIo; teams: Teams }) {
  const { t } = useI18n();
  const userId = io.auth.current()?.userId;
  const invitation = openedInvitation(userId);
  // 別の端末で参加していれば、もう出さない
  if (invitation === null || teams === null || teams.some((team) => team.team_id === invitation.teamId)) return null;
  const to = `${generatePath(routePath("R9"), { teamId: invitation.teamId })}?${new URLSearchParams({ invitation: invitation.invitationId })}`;
  return (
    <StartCard id="join" lead={t("screens.start.join.lead")}>
      <p>
        <Link className="nd-button" data-variant="primary" to={to}>
          {t("screens.start.join.open")}
        </Link>
      </p>
    </StartCard>
  );
}

// ---- セットアップの初め ----

/**
 * セットアップの初めに出すか。GitHub との接続が済んだ後は、最後のステップでもう一度選べるので出さない。
 * 参加して持ち主のチームが無い人には、自分で始める道を選べるよう、最後まで出す
 */
const showsFirstStarts = ({ steps, joined }: SetupProgress): boolean => {
  const isDone = (id: string) => steps.some((step) => step.id === id && step.state === "done");
  return !isDone("session") && (joined.length > 0 || !isDone("github"));
};

type FirstStartsProps = { progress: SetupProgress; setup: SetupState; io: ScreenIo; teams: Teams };

/** セットアップのステップの上に出す選択。選ばなくても、下の手順をそのまま進められる */
export function FirstStarts({ progress, setup, io, teams }: FirstStartsProps) {
  const { t } = useI18n();
  const { start, chooseStart } = setup;
  if (!showsFirstStarts(progress)) return null;
  const isJoined = progress.joined.length > 0;
  const unchosen = isJoined ? "screens.start.optionalJoined" : "screens.start.optional";
  return (
    <Starts title="screens.start.title" note={start === null ? unchosen : "screens.start.changeable"}>
      {isJoined ? (
        <StartPick
          id="join"
          lead={t("screens.start.join.joinedLead", { teams: progress.joined.join(t("screens.setup.separator")) })}
          badge={<JoinedBadge />}
          pressed={start === null}
          onPress={() => chooseStart(null)}
        />
      ) : (
        <PendingJoin io={io} teams={teams} />
      )}
      {(["existing", "new"] as const).map((id) => (
        <StartPick key={id} id={id} lead={t(`screens.start.${id}.lead`)} pressed={start === id} onPress={() => chooseStart(id)} />
      ))}
    </Starts>
  );
}

// ---- 準備が済んだ後の「新しく作る」 ----

// GitHub の作成ページで作る欄を開いているか。開いていれば、作成ページを開いたときの名前（まだなら空文字）。GitHub から戻ると読み直すので、端末に覚える
const CREATING_KEY = "nd-first-guide-creating";
const useCreating = () => useRememberedText(CREATING_KEY);

type NewStartProps = { client: RouteClient<"R2">; io: ScreenIo; online: boolean; onCreate: () => void; children?: ReactNode };

/**
 * 会話で作れれば、ミッションのセッションを始める。ndf-home が無いか、シナリオの「新しく作成」（トグル onboarding）が Off なら、GitHub の作成ページで作る
 * 道（onCreate と children）にする。ndf-home があるかを読めないときも、始められるよう GitHub の側にする
 */
function NewStart({ client, io, online, onCreate, children }: NewStartProps) {
  const { t } = useI18n();
  const canTalk = useContext(FeatureFlagsContext).get("onboarding") === true;
  const { projectId, failed } = useWorkProjectRead(client, io);
  if (canTalk && typeof projectId === "string") {
    return (
      <StartCard id="new">
        <StartMission {...{ client, io, online, projectId }} lead="screens.start.new.talkLead" action="screens.start.new.action" name="screens.start.new.title" />
      </StartCard>
    );
  }
  const reading = canTalk && projectId === undefined && !failed;
  return (
    <StartCard id="new" lead={t("screens.start.new.githubLead")}>
      {(reading ? undefined : children) ?? (
        <p>
          <Button disabled={reading} onClick={onCreate}>
            {t("screens.start.new.action")}
          </Button>
        </p>
      )}
    </StartCard>
  );
}

type ReadyStartsProps = {
  clients: { team: RouteClient<"R9">; session: RouteClient<"R2"> };
  io: ScreenIo;
  online: boolean;
  frame: FrameState;
  // 作ったリポジトリを使えるようにするチーム。無ければ GitHub の作成ページだけを出す
  teamId: string | undefined;
  reload: () => void;
  // 今ある開始のボタン。made は、今使えるようにしたリポジトリ
  existing: (made: string | null) => ReactNode;
};

/** 準備が済み、セッションが無い人の最後のステップ。「今ある」の側に今の開始のボタンをそのまま置くので、操作の数は増えない */
export function ReadyStarts({ clients, io, online, frame, teamId, reload, existing }: ReadyStartsProps) {
  const [creating, setCreating] = useCreating();
  const [made, setMade] = useState<string | null>(null);
  const onLinked = (added: readonly string[]) => {
    setMade(added.find((repo) => repo.toLowerCase().endsWith(`/${creating?.toLowerCase()}`)) ?? added[0] ?? null);
    setCreating(null);
    reload();
  };
  return (
    <Starts title="screens.start.readyTitle">
      <PendingJoin io={io} teams={frame.teams} />
      <StartCard id="existing">{existing(made)}</StartCard>
      <NewStart client={clients.session} io={io} online={online} onCreate={() => setCreating("")}>
        {creating === null ? undefined : (
          <div data-part="start-create">
            <PrivateRepositoryCreate name={creating === "" ? FIRST_REPOSITORY_NAME : creating} part="first-repository-create" note="screens.setup.steps.repository.nameNote" onOpened={setCreating} />
            {creating === "" || teamId === undefined ? null : (
              <GithubConnect
                client={clients.team}
                io={io}
                teamId={teamId}
                returnTo={routePath("R18")}
                back={routePath("R18")}
                ready={frame.deviceOpening !== true}
                onLinked={onLinked}
                home={{ wanted: creating, label: "screens.work.home.allow" }}
              />
            )}
          </div>
        )}
      </NewStart>
    </Starts>
  );
}

// ---- トップ ----

type HomeStartsProps = { feed: SessionFeed; teams: Teams; online: boolean; chooseStart: SetupState["chooseStart"] };

/** セッションが無いトップ。「今ある」は「新しいセッション」を、リポジトリの作業を選んだ形で開く。会話で作れない「新しく作る」は、作る欄のあるセットアップへ移る */
export function HomeStarts({ feed, teams, online, chooseStart }: HomeStartsProps) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const writer = useContext(NewSessionWriterContext);
  const [, setCreating] = useCreating();
  const [opening, setOpening] = useState(false);
  if (writer === null) return null;
  const create = () => {
    chooseStart("new");
    setCreating("");
    void navigate(routePath("R18"));
  };
  const joined = teams !== null && isInvited(teams) ? teams.map((team) => team.name) : [];
  return (
    <>
      <Starts title="screens.start.title">
        {joined.length > 0 ? (
          <StartCard id="join" lead={t("screens.start.join.joinedLead", { teams: joined.join(t("screens.setup.separator")) })} badge={<JoinedBadge />} />
        ) : (
          <PendingJoin io={writer.io} teams={teams} />
        )}
        <StartCard id="existing" lead={t("screens.start.existing.lead")}>
          <p>
            <Button variant="primary" onClick={() => setOpening(true)}>
              {t("screens.start.existing.action")}
            </Button>
          </p>
        </StartCard>
        <NewStart client={writer.client} io={writer.io} online={online} onCreate={create} />
      </Starts>
      <NewSessionDialog open={opening} onClose={() => setOpening(false)} feed={feed} teamId={null} owned={(teams ?? []).filter((team) => team.my_role === "owner")} kind="project" />
    </>
  );
}
