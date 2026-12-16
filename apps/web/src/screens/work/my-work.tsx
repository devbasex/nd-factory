import { READERS_MAX } from "@nd-factory/contracts/operations";
import { type ReactNode, useMemo, useState } from "react";
import { generatePath, Link, useLocation, useSearchParams } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { type ReadSpec, type ScreenReadView, useScreenRead, valueOf } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { ThemeList } from "./theme-list.tsx";

// 設定の「アカウント」（R14）の「自分の仕事」（docs/nd-factory/detail/work-repository.md）。仕事のリポジトリを登録するまでは手順を、
// 登録した後はテーマの一覧を出す。手順の途中は、1 人だけのチームと GitHub App の導入の今の状態から決めるので、離れても続きから始まる

type Installation = ListRow<"github_installations.list">;
type Client = RouteClient<"R14">;

const NEW_REPOSITORY = "https://github.com/new?visibility=private";

// 選んだリポジトリを渡すと、GitHub で読める人の数も読む
function useInstallations(client: Client, io: ScreenIo, returnTo: string, teamId: string, readersOf?: string): ScreenReadView<Installation[]> {
  const spec = useMemo(
    (): ReadSpec<"R14", Installation[]> => ({
      reads: [{ op: "github_installations.list", item: { team_id: teamId, ...(readersOf === undefined ? {} : { readers_of: readersOf }) }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["github_installations.list"] ?? []) as Installation[],
    }),
    [teamId, readersOf, returnTo],
  );
  return useScreenRead(spec, client, io);
}

const External = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noopener noreferrer">
    {children}
  </a>
);

type StepProps = { client: Client; io: ScreenIo; teamId: string; returnTo: string };

// 選んだリポジトリを GitHub で読める人の数。会社の組織に置く人もいるので、伝えるだけで止めない
function Readers({ client, io, teamId, returnTo, repository, children }: StepProps & { repository: string; children: ReactNode }) {
  const { t } = useI18n();
  const read = useInstallations(client, io, returnTo, teamId, repository);
  if (read.kind === "loading") return <Loading />;
  const people = (valueOf(read) ?? []).find((i) => i.readers !== null)?.readers ?? null;
  return (
    <>
      <p role="status" data-part="readers">
        {people === null
          ? t("screens.work.readers.unknown")
          : people <= 1
            ? t("screens.work.readers.one")
            : t(people === READERS_MAX ? "screens.work.readers.full" : "screens.work.readers.many", { people })}
      </p>
      {people !== null && people <= 1 ? null : (
        <p>
          <External href={`https://github.com/${repository}/settings/access`}>{t("screens.work.readers.open")}</External>
        </p>
      )}
      {children}
    </>
  );
}

function ChooseRepository({ client, io, teamId, returnTo, action, onRegistered }: StepProps & { action: SettingsAction; onRegistered: () => void }) {
  const { t } = useI18n();
  const read = useInstallations(client, io, returnTo, teamId);
  const [picked, setPicked] = useState<string | null>(null);
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  const usable = (valueOf(read) ?? []).filter((i) => i.state === "active");
  const choosable = new Set(usable.flatMap((i) => i.private_repositories));
  const repositories = [...new Set(usable.flatMap((i) => i.repositories))];
  const register = () => action.run("work_repositories.create", { github_repo: picked }, { ids: { team_id: teamId } }, "screens.work.registered", onRegistered);
  return (
    <>
      {repositories.length === 0 ? (
        <p>{t("screens.work.noRepositories")}</p>
      ) : (
        <fieldset className="nd-choices">
          <legend>{t("screens.work.choose")}</legend>
          {repositories.map((name) => (
            <label key={name} className="nd-choice">
              <input type="radio" name="work_repository" value={name} checked={picked === name} disabled={!choosable.has(name)} onChange={() => setPicked(name)} />
              <span>
                {name}
                {choosable.has(name) ? null : <small className="nd-note"> {t("screens.work.notPrivate")}</small>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {picked === null ? null : (
        <Readers key={picked} {...{ client, io, teamId, returnTo }} repository={picked}>
          <p>
            <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={register}>
              {t("screens.work.register")}
            </Button>
          </p>
        </Readers>
      )}
      <p>
        <Link to={`${generatePath(routePath("R9"), { teamId })}?item=github`}>{t(repositories.length === 0 ? "screens.work.connect" : "screens.work.connectMore")}</Link>
      </p>
      <p>
        <External href={NEW_REPOSITORY}>{t("screens.work.new")}</External>
      </p>
    </>
  );
}

export type MyWorkProps = { client: Client; io: ScreenIo; frame: FrameState; projectId: string | null; reload: () => void };

function Register({ client, io, frame, reload }: Omit<MyWorkProps, "projectId">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const places = () => frame.reloadPlaces?.();
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.failed", reload: places });
  const start = () => action.run("teams.create", { name: t("screens.work.teamName"), solo: true }, { ids: {} }, "screens.work.started");
  const teamId = frame.teams?.find((team) => team.solo === true)?.team_id;
  return (
    <section data-section="work-register">
      <p>{t("screens.work.lead")}</p>
      <p className="nd-note">{t("screens.work.storage")}</p>
      <ActionNotes action={action} online={io.online()} />
      {frame.teams === null ? (
        <p className="nd-note">{t(io.online() ? "common.loading" : "common.needsConnection")}</p>
      ) : teamId === undefined ? (
        <p>
          <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={start}>
            {t("screens.work.start")}
          </Button>
        </p>
      ) : (
        <ChooseRepository {...{ client, io, teamId, returnTo, action }} onRegistered={reload} />
      )}
      <AskDialog action={action} />
    </section>
  );
}

// 設定の項目は閉じていても描かれるので、開くまで GitHub を読まない
export function MyWork({ projectId, ...props }: MyWorkProps) {
  const [search] = useSearchParams();
  if (search.get("item") !== "work") return null;
  return projectId === null ? <Register {...props} /> : <ThemeList client={props.client} io={props.io} projectId={projectId} />;
}
