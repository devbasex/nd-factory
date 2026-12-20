import { useLocation, useSearchParams } from "react-router";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { MATERIAL_OFF_KEY } from "../mission/material.ts";
import { PrivateRepositoryChoice } from "../shared/private-repository.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { ThemeList } from "./theme-list.tsx";

// 設定の「アカウント」（R14）の「ndf-home」（docs/nd-factory/detail/work-repository.md）。ndf-home のリポジトリを登録するまでは手順を、
// 登録した後はテーマの一覧を出す。手順の途中は、1 人だけのチームと GitHub App の導入の今の状態から決めるので、離れても続きから始まる

type Client = RouteClient<"R14">;

export type MyWorkProps = { client: Client; io: ScreenIo; frame: FrameState; projectId: string | null; reload: () => void };

function Register({ client, io, frame, reload }: Omit<MyWorkProps, "projectId">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.failed" });
  const start = () => action.run("teams.create", { name: t("screens.work.teamName"), solo: true }, { ids: {} }, "screens.work.started");
  const teamId = frame.teams?.find((team) => team.solo === true)?.team_id;
  const register = (team_id: string, picked: string) => action.run("work_repositories.create", { github_repo: picked }, { ids: { team_id } }, "screens.work.registered", reload);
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
        <PrivateRepositoryChoice {...{ client, io, teamId, returnTo }} words="screens.work" name="work_repository">
          {(picked) => (
            <p>
              <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={() => register(teamId, picked)}>
                {t("screens.work.register")}
              </Button>
            </p>
          )}
        </PrivateRepositoryChoice>
      )}
      <AskDialog action={action} />
    </section>
  );
}

// ミッションモードの最初の画面に考える材料を出すか（docs/nd-factory/mission-work.md の「考える材料」）。端末ごとに覚え、既定は出す
function MaterialSetting() {
  const { t } = useI18n();
  const [off, setOff] = useRememberedFlag(MATERIAL_OFF_KEY);
  return (
    <p data-part="material-setting">
      <label>
        <input type="checkbox" checked={!off} onChange={(event) => setOff(!event.target.checked)} /> {t("screens.work.material")}
      </label>
    </p>
  );
}

// 設定の項目は閉じていても描かれるので、開くまで GitHub を読まない
export function MyWork({ projectId, ...props }: MyWorkProps) {
  const [search] = useSearchParams();
  if (search.get("item") !== "work") return null;
  return (
    <>
      {projectId === null ? <Register {...props} /> : <ThemeList client={props.client} io={props.io} projectId={projectId} />}
      <MaterialSetting />
    </>
  );
}
