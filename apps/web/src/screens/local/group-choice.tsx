import type { AccountGroupRef, SessionAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import type { SessionFeed } from "./session-feed.ts";

// 始めるセッションが使うアカウントグループを選ぶ欄（docs/nd-factory/work-teams.md の「セッションが使うものの決め方」）。
// 選ばせるのは、フィーチャートグル account_groups が On で、2 つ以上ある人だけ。ほかの人には何も出さず、指定もしない

type ContainerRow = ListRow<"session_containers.list">;
type Groups = Pick<SessionFeed, "containers" | "accountGroups">;

/** 始める所。key が変わると、選んだものを捨てて欄の初めの値へ戻す。used は初めに入れておくもの、filled はそれを入れた訳、blank は空のときの説明 */
type StartPlace = { readonly key: string; readonly used?: SessionAccountGroupRef | undefined; readonly filled?: { readonly key: MessageKey; readonly project?: string }; readonly blank: MessageKey };

/** ミッションのセッションは、いつも空から選ぶ */
export const MISSION_PLACE: StartPlace = { key: "mission", blank: "screens.accountGroups.start.mission" };

/** 本人がそのプロジェクトで最後に始めたセッション。AI が始めて引き継いだものと、相談は数えない */
function lastStarted(containers: readonly ContainerRow[], projectId: string): ContainerRow | undefined {
  const own = containers.filter((c) => c.project_id === projectId && c.consultation == null && c.account_group !== undefined && c.account_group_inherited !== true);
  return own.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
}

/** プロジェクトのセッションを始める所。from は続ける元のセッション */
export function projectPlace(containers: readonly ContainerRow[], project: { readonly project_id: string; readonly name?: string } | undefined, from?: string): StartPlace {
  const key = `project ${project?.project_id ?? ""} ${from ?? ""}`;
  if (from !== undefined) return { key, used: containers.find((c) => c.session_id === from)?.account_group, filled: { key: "screens.accountGroups.start.continued" }, blank: "screens.accountGroups.start.choose" };
  const last = project === undefined ? undefined : lastStarted(containers, project.project_id);
  if (project === undefined || last === undefined) return { key, blank: "screens.accountGroups.start.first" };
  return { key, used: last.account_group, filled: { key: "screens.accountGroups.start.last", project: project.name ?? project.project_id }, blank: "screens.accountGroups.start.choose" };
}

/** 選んだもの。place は、選んだときの始める所の key */
export type ChosenGroup = { readonly place: string; readonly group: AccountGroupRef | undefined };

export type GroupChoice = {
  /** 選ばせているか。1 つだけの人と、トグルが Off の間は偽 */
  readonly asks: boolean;
  /** 始めてよいか。選ばせる人が選ぶまでと、2 つ以上あるかが分からない間は偽 */
  readonly ready: boolean;
  /** 欄に出ているもの。選ばせていないか、空なら無い */
  readonly group: AccountGroupRef | undefined;
  /** 始める操作へ送る値 */
  readonly values: { readonly account_group?: AccountGroupRef };
  readonly chosen: ChosenGroup;
  readonly part: ReactNode;
};

/** 選ぶ欄を作る。initial は、書きかけから戻ったときに選んでいたもの */
export function useGroupChoice({ accountGroups: { read, groups, reload } }: Pick<Groups, "accountGroups">, place: StartPlace, initial?: ChosenGroup): GroupChoice {
  const isOn = useContext(FeatureFlagsContext).get("account_groups") === true;
  // ほかの端末で足したものも選べるよう、始める所を開いたときに読み直す
  useEffect(() => {
    if (isOn) reload();
  }, [isOn, reload]);
  const startOf = (key: string): ChosenGroup => (initial?.place === key ? initial : { place: key, group: undefined });
  const [held, setHeld] = useState(() => startOf(place.key));
  const chosen = held.place === place.key ? held : startOf(place.key);
  if (chosen !== held) setHeld(chosen);

  if (!isOn || (read === "read" && groups.length < 2)) return { asks: false, ready: true, group: undefined, values: {}, chosen, part: null };
  if (read !== "read") return { asks: false, ready: false, group: undefined, values: {}, chosen, part: read === "failed" ? <ErrorNotice code="unavailable" onRetry={reload} /> : null };
  const known = (ref: SessionAccountGroupRef | undefined) => groups.find(({ account_group }) => account_group === ref)?.account_group;
  const picked = known(chosen.group);
  const group = picked ?? known(place.used);
  return {
    asks: true,
    ready: group !== undefined,
    group,
    values: group === undefined ? {} : { account_group: group },
    chosen,
    part: <GroupField groups={groups} group={group} place={place} isPicked={picked !== undefined} onChoose={(next) => setHeld({ place: place.key, group: next })} />,
  };
}

type FieldProps = { groups: Groups["accountGroups"]["groups"]; group: AccountGroupRef | undefined; place: StartPlace; isPicked: boolean; onChoose: (group: AccountGroupRef) => void };

function GroupField({ groups, group, place, isPicked, onChoose }: FieldProps) {
  const { t } = useI18n();
  const filled = isPicked ? undefined : place.filled;
  return (
    <div data-part="start-group">
      <SelectField
        label={t("screens.accountGroups.select")}
        value={group ?? ""}
        options={[...(group === undefined ? [{ value: "", label: t("screens.accountGroups.choose"), disabled: true }] : []), ...groups.map(({ account_group, name }) => ({ value: account_group, label: name }))]}
        onChange={(next) => onChoose(next as AccountGroupRef)}
      />
      <p className="nd-note" data-part="start-group-note">
        {group === undefined ? t(place.blank) : filled === undefined ? null : t(filled.key, { project: filled.project ?? "" })} {t("screens.accountGroups.start.fixed")}
      </p>
    </div>
  );
}
