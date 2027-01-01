import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { MissionNote, useWorkProject } from "../local/new-session-dialog.tsx";
import { ActionNotes } from "../shared/settings-parts.tsx";
import { useMissionStart } from "../work/mission-start.tsx";

// セットアップの終わりのページの「残りの設定を続ける」（docs/nd-factory/mission-scenarios.md の「セットアップからのつなぎ」）。
// ミッションのセッションを始め、「シナリオ」に「設定を進める」の並ぶ会話へ移る。会話へは何も送らない。
// 出すかどうか（フィーチャートグル mission_scenarios）は、呼び手が決める

type ContinueProps = { client: RouteClient<"R2">; io: ScreenIo; online: boolean };

export function SetupContinue(props: ContinueProps) {
  const { t } = useI18n();
  const workProjectId = useWorkProject(props.client, props.io);
  return (
    <section aria-label={t("screens.setup.continue.action")} data-part="setup-continue">
      {/* ndf-home の作成は「あとで」にできるので、終わりのページでもまだ無いことがある */}
      {typeof workProjectId === "string" ? <StartMission {...props} projectId={workProjectId} lead="screens.setup.continue.lead" action="screens.setup.continue.action" name="screens.mission.setupTitle" /> : <MissionNote workProjectId={workProjectId} onClose={() => {}} />}
    </section>
  );
}

type StartMissionProps = ContinueProps & { projectId: string; lead: MessageKey; action: MessageKey; name: MessageKey };

/** ミッションのセッションを 1 回で始めるボタン。name は始めるセッションの名前 */
export function StartMission({ client, io, online, projectId, lead, action, name }: StartMissionProps) {
  const { t } = useI18n();
  const starter = useMissionStart(client, io, projectId);
  return (
    <>
      <p className="nd-note">{t(lead)}</p>
      {starter.fields}
      <p>
        <Button variant="primary" needsConnection={!online} disabled={!starter.ready} onClick={() => starter.start(t(name), null)}>
          {t(action)}
        </Button>
      </p>
      <ActionNotes action={starter.action} online={online} />
      {starter.dialog}
    </>
  );
}
