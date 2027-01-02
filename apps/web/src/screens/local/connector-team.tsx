import { type ReactNode, useContext, useState } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { SelectField } from "../../ui/select-field.tsx";
import type { SessionFeed } from "./session-feed.ts";

// ミッションのセッションがコネクタに使うチームを選ぶ欄。フィーチャートグル connectors が On の人にだけ出す。
// プロジェクトのセッションは、プロジェクトのチームを使うので選ばせない

/** 欄の「なし」の値。始める操作には送らない */
const NONE = "";

type ConnectorTeamChoice = {
  /** 始める操作へ送る値。「なし」なら空 */
  readonly values: { readonly connector_team_id?: string };
  readonly part: ReactNode;
};

/** 選ぶ欄を作る。初めの値は「なし」で、選べるのは本人が席を持つチームだけ */
export function useConnectorTeam(teams: SessionFeed["teams"]): ConnectorTeamChoice {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("connectors") === true;
  const [chosen, setChosen] = useState(NONE);
  if (!isOn) return { values: {}, part: null };
  // 選んだ後に席を外れたら、「なし」に戻す
  const teamId = teams?.find(({ team_id }) => team_id === chosen)?.team_id ?? NONE;
  return {
    values: teamId === NONE ? {} : { connector_team_id: teamId },
    part: (
      <div data-part="connector-team">
        <SelectField
          label={t("local.start.connectorTeam.label")}
          value={teamId}
          options={[{ value: NONE, label: t("local.start.connectorTeam.none") }, ...(teams ?? []).map(({ team_id, name }) => ({ value: team_id, label: name }))]}
          onChange={setChosen}
        />
        <p className="nd-note">{t("local.start.connectorTeam.note")}</p>
      </div>
    ),
  };
}
