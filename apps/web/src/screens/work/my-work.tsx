import { NDF_HOME_NAME } from "@nd-factory/contracts/ndf-home";
import { useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import type { DisplaySettings } from "../me.tsx";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { MATERIAL_OFF_KEY } from "../mission/material.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { NdfHomeBackup } from "./ndf-home-backup.tsx";
import { HomeChoice, useCreatedHome } from "./ndf-home-choice.tsx";
import { NdfHomeCreate } from "./ndf-home-create.tsx";
import { NdfHomeNow, type NdfHomeLeft } from "./ndf-home-now.tsx";
import { ThemeList } from "./theme-list.tsx";

// 設定の「アカウント」（R14）の「ndf-home」（docs/nd-factory/detail/work-repository.md）。ndf-home のリポジトリを登録するまでは、
// 作る・つなぐ欄と今あるものを選ぶ手順を、登録した後は今のリポジトリと「別のリポジトリに変更」「登録を解除」とテーマの一覧を出す。手順の途中は、1 人だけのチームと GitHub App の導入の今の状態から決めるので、
// 離れても続きから始まる

type Client = RouteClient<"R14">;

export type MyWorkProps = { client: Client; io: ScreenIo; frame: FrameState; projectId: string | null; reload: () => void; onSettings?: ((settings: DisplaySettings) => void) | undefined };

function Register({ client, io, frame, reload }: Omit<MyWorkProps, "projectId" | "onSettings">) {
  const { t } = useI18n();
  const returnTo = useLocation().pathname;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.failed" });
  const [created, setCreated] = useCreatedHome();
  const start = () => action.run("teams.create", { name: t("screens.work.teamName"), solo: true }, { ids: {} }, "screens.work.started");
  const teamId = frame.teams?.find((team) => team.solo === true)?.team_id;
  return (
    <section data-section="work-register">
      <p>{t("screens.work.lead")}</p>
      <p className="nd-note">{t("screens.work.storage")}</p>
      <ActionNotes action={action} online={io.online()} />
      {teamId === undefined ? (
        <>
          <h3>{t("screens.work.home.title")}</h3>
          {/* 作成して戻ったら続けられるように、作成と一緒に登録も始める */}
          <NdfHomeCreate
            name={NDF_HOME_NAME}
            onOpened={(name) => {
              setCreated(name);
              if (frame.teams !== null && io.online()) start();
            }}
          />
          <h3>{t("screens.work.home.existing")}</h3>
          {frame.teams === null ? (
            <p className="nd-note">{t(io.online() ? "common.loading" : "common.needsConnection")}</p>
          ) : (
            <p>
              <Button variant="primary" needsConnection={!io.online()} disabled={action.busy} onClick={start}>
                {t("screens.work.start")}
              </Button>
            </p>
          )}
        </>
      ) : (
        <HomeChoice
          {...{ client, io, teamId }}
          current={null}
          busy={action.busy}
          ready={frame.deviceOpening !== true}
          created={created}
          onCreated={setCreated}
          submitLabel="screens.work.register"
          onPick={(github_repo) => action.run("work_repositories.create", { github_repo }, { ids: { team_id: teamId } }, "screens.work.registered", reload)}
        />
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

type Left = NdfHomeLeft & { projectId: string };

// 登録した後の表示。リポジトリの今の名前は、テーマの一覧と一緒に GitHub から読む
function Registered({ client, io, frame, projectId, onSettings, onLeft }: Omit<MyWorkProps, "projectId" | "reload"> & { projectId: string; onLeft: (left: Left) => void }) {
  const [currentName, setCurrentName] = useState<string | null>(null);
  return (
    <>
      <NdfHomeNow {...{ client, io, projectId, currentName }} ready={frame.deviceOpening !== true} teamId={frame.projectTeams?.get(projectId) ?? null} onLeft={(left) => onLeft({ ...left, projectId })} />
      <NdfHomeBackup {...{ client, io, frame, projectId, onSettings }} repository={currentName} />
      <ThemeList {...{ client, io, projectId }} onRepository={setCurrentName} />
    </>
  );
}

// 設定の項目は閉じていても描かれるので、開くまで GitHub を読まない
export function MyWork({ projectId, ...props }: MyWorkProps) {
  const { t } = useI18n();
  const [search] = useSearchParams();
  // 解除したか、別のリポジトリに変えたプロジェクト。表示が替わった後も、したことを出す
  const [left, setLeft] = useState<Left | null>(null);
  if (search.get("item") !== "work") return null;
  const isSettled = left !== null && left.projectId !== projectId && (left.kind === "removed") === (projectId === null);
  return (
    <>
      {isSettled ? (
        <p className="nd-note" role="status" data-part={`work-${left.kind}`}>
          {left.kind === "removed" ? t("screens.work.remove.done") : t("screens.work.change.done", { repository: left.repository })}
        </p>
      ) : null}
      {projectId === null ? <Register {...props} /> : <Registered key={projectId} {...props} projectId={projectId} onLeft={setLeft} />}
      <MaterialSetting />
    </>
  );
}
