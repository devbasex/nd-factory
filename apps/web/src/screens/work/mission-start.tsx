import { SESSION_NAME_MAX } from "@nd-factory/contracts/rows/local";
import { useContext, useMemo, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { machineSettingsPath, type RouteId } from "../../routes/route-table.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { preparingPath } from "../local/new-session-dialog.tsx";
import { MISSION_PLACE, useGroupChoice } from "../local/group-choice.tsx";
import { MachineFix } from "../local/machine-fix.tsx";
import { BLOCK_KEYS, machineChoices } from "../local/new-session.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { NEW_TAB } from "../shared/refusal-next-step.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { AskDialog } from "../shared/settings-parts.tsx";

// テーマとフォルダと、セットアップの終わりのページから、ndf-home のミッションのセッションを始める（docs/nd-factory/mission-work.md の「今のページの扱い」）。
// テーマを指さずに consultations.create を送り、いつも新しいセッションを始める。始めたら準備の場所へ移り、会話が開くと、頼む文を入力欄に入れる（送らない）

/** 準備の場所へ渡す、会話が開いたときに入力欄へ入れる文。null は何も入れない */
type StartFill = { fill: string | null };

/** 渡された文。無いか形が違えば null */
export const fillOf = (state: unknown): string | null => {
  const fill = (state as Partial<StartFill> | null)?.fill;
  return typeof fill === "string" && fill !== "" ? fill : null;
};

/** ミッションのセッションを始める。マシンは、選べるものの先頭を初めから選ぶ。NDF の認証は読まずに選ばせ、足りなければ準備の段階が失敗として出す */
export function useMissionStart<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, projectId: string) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const navigate = useNavigate();
  const returnTo = useLocation().pathname;
  const teamId = feed.projects.find((p) => p.project_id === projectId)?.team_id ?? null;
  const choices = useMemo(() => machineChoices(feed.machines, teamId, () => "unknown"), [feed.machines, teamId]);
  const [machineId, setMachineId] = useState("");
  const picked = choices.find((c) => c.machine.machine_id === machineId && c.block === null) ?? choices.find((c) => c.block === null) ?? null;
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.work.mission.failed", reload: feed.reload });
  const group = useGroupChoice(feed, MISSION_PLACE);
  // name はセッションの名前（64 字まで）。folder は、theme.md がまだ無いフォルダをテーマにするときだけ渡す
  const start = (name: string, fill: string | null, folder?: string) => {
    if (picked === null || action.busy || !group.ready) return;
    const machine = picked.machine.machine_id;
    const values = { machine_id: machine, name: name.trim().slice(0, SESSION_NAME_MAX), ...(folder === undefined ? {} : { folder }), ...group.values };
    action.run("consultations.create", values, { ids: { project_id: projectId } }, "screens.work.mission.started", (item) => {
      const sessionId = item["session_id"];
      if (typeof sessionId === "string") void navigate(preparingPath(machine, sessionId), { state: { fill } satisfies StartFill });
    });
  };
  const machineField =
    choices.length === 0 ? (
      <p className="nd-note" data-part="mission-no-machine">
        {t("screens.work.mission.noMachine")} <Link to={machineSettingsPath(undefined)} {...NEW_TAB}>{t("screens.work.mission.machines")}</Link>
      </p>
    ) : choices.length === 1 && picked !== null ? null : (
      <div data-part="mission-machine">
        <SelectField
          label={t("screens.work.mission.machine")}
          value={picked?.machine.machine_id ?? ""}
          options={choices.map((c) => ({ value: c.machine.machine_id, label: c.block === null ? c.machine.name : `${c.machine.name}（${t(BLOCK_KEYS[c.block])}）`, disabled: c.block !== null }))}
          onChange={setMachineId}
        />
        {picked === null ? (
          <p className="nd-note">
            {choices.map((c) => (
              <MachineFix key={c.machine.machine_id} block={c.block} machine={c.machine} />
            ))}
          </p>
        ) : null}
      </div>
    );
  const fields = (
    <>
      {group.part}
      {machineField}
    </>
  );
  // 照合できない間に聞くダイアログ。使う部品は必ず置く（置き忘れると押しても何も起きない。#687）
  const dialog = <AskDialog action={action} />;
  return { start, fields, dialog, ready: picked !== null && !action.busy && group.ready, needsGroup: group.asks && !group.ready, action };
}
