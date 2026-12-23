import { NDF_HOME_NAME, type NdfHomeFound, ndfHomePlan } from "@nd-factory/contracts/ndf-home";
import { useMemo, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { MATERIAL_OFF_KEY } from "../mission/material.ts";
import { PrivateRepositoryChoice } from "../shared/private-repository.tsx";
import { type ReadSpec, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { NdfHomeCreate } from "./ndf-home-create.tsx";
import { NdfHomeNow } from "./ndf-home-now.tsx";
import { ThemeList } from "./theme-list.tsx";

// 設定の「アカウント」（R14）の「ndf-home」（docs/nd-factory/detail/work-repository.md）。ndf-home のリポジトリを登録するまでは、
// 作る・つなぐ欄と今あるものを選ぶ手順を、登録した後は今のリポジトリと「登録を解除」とテーマの一覧を出す。手順の途中は、1 人だけのチームと GitHub App の導入の今の状態から決めるので、
// 離れても続きから始まる

type Client = RouteClient<"R14">;

export type MyWorkProps = { client: Client; io: ScreenIo; frame: FrameState; projectId: string | null; reload: () => void };

type Register = (team_id: string, picked: string) => void;

// 作るか、つなぐか、空のものをそのまま使うか（docs/nd-factory/mission-work.md の「専用のリポジトリ」）。1 人だけのチームの導入で読める
// ndf-home の名前のリポジトリを読み、印のあるものは新しく作らずにつなぐ。印の無い、中身のあるものには書き込まず、空いている名前で作る
function HomePlan({ client, io, teamId, returnTo, register, busy }: { client: Client; io: ScreenIo; teamId: string; returnTo: string; register: Register; busy: boolean }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", NdfHomeFound[]> => ({
      reads: [{ op: "ndf_homes.list", item: { team_id: teamId }, pages: "all" }],
      offline: "unreadable",
      returnTo,
      select: (parts) => (parts["ndf_homes.list"] ?? []) as ListRow<"ndf_homes.list">[],
    }),
    [teamId, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code={read.reason ?? "unavailable"} onRetry={read.reload} />;
  const found = valueOf(read) ?? [];
  const plan = ndfHomePlan(found);
  if (plan.kind === "create") {
    // 同じ名前があっても印が無ければ、つながず別の名前を出す
    const unmarked = found.find((repository) => repository.github_repo.toLowerCase().endsWith(`/${NDF_HOME_NAME}`));
    return (
      <div data-part="ndf-home-plan" data-plan="create">
        {unmarked === undefined ? null : <p className="nd-note">{t("screens.work.home.unmarked", { repository: unmarked.github_repo })}</p>}
        <NdfHomeCreate key={plan.name} name={plan.name} />
      </div>
    );
  }
  return (
    <div data-part="ndf-home-plan" data-plan={plan.kind}>
      <p>{t(plan.kind === "connect" ? "screens.work.home.connectLead" : "screens.work.home.adoptLead", { repository: plan.github_repo })}</p>
      <p>
        <Button variant="primary" needsConnection={!io.online()} disabled={busy} onClick={() => register(teamId, plan.github_repo)}>
          {t(plan.kind === "connect" ? "screens.work.home.connect" : "screens.work.home.adopt")}
        </Button>
      </p>
    </div>
  );
}

function Register({ client, io, frame, reload }: Omit<MyWorkProps, "projectId">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.failed" });
  const start = () => action.run("teams.create", { name: t("screens.work.teamName"), solo: true }, { ids: {} }, "screens.work.started");
  const teamId = frame.teams?.find((team) => team.solo === true)?.team_id;
  const register: Register = (team_id, picked) => action.run("work_repositories.create", { github_repo: picked }, { ids: { team_id } }, "screens.work.registered", reload);
  return (
    <section data-section="work-register">
      <p>{t("screens.work.lead")}</p>
      <p className="nd-note">{t("screens.work.storage")}</p>
      <ActionNotes action={action} online={io.online()} />
      <h3>{t("screens.work.home.title")}</h3>
      {teamId === undefined ? <NdfHomeCreate name={NDF_HOME_NAME} /> : <HomePlan {...{ client, io, teamId, returnTo, register }} busy={action.busy} />}
      <h3>{t("screens.work.home.existing")}</h3>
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

// ミッションモードの最初のページに考える材料を出すか（docs/nd-factory/mission-work.md の「考える材料」）。端末ごとに覚え、既定は出す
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

// 登録した後の表示。リポジトリの今の名前は、テーマの一覧と一緒に GitHub から読む
function Registered({ client, io, projectId, onRemoved }: { client: Client; io: ScreenIo; projectId: string; onRemoved: () => void }) {
  const [currentName, setCurrentName] = useState<string | null>(null);
  return (
    <>
      <NdfHomeNow {...{ client, io, projectId, currentName, onRemoved }} />
      <ThemeList {...{ client, io, projectId }} onRepository={setCurrentName} />
    </>
  );
}

// 設定の項目は閉じていても描かれるので、開くまで GitHub を読まない
export function MyWork({ projectId, ...props }: MyWorkProps) {
  const { t } = useI18n();
  const [search] = useSearchParams();
  // 解除したプロジェクト。登録の前の表示に戻った後も、解除したことを出す
  const [removed, setRemoved] = useState<string | null>(null);
  if (search.get("item") !== "work") return null;
  return (
    <>
      {projectId === null && removed !== null ? (
        <p className="nd-note" role="status" data-part="work-removed">
          {t("screens.work.remove.done")}
        </p>
      ) : null}
      {projectId === null ? <Register {...props} /> : <Registered key={projectId} client={props.client} io={props.io} projectId={projectId} onRemoved={() => setRemoved(projectId)} />}
      <MaterialSetting />
    </>
  );
}
