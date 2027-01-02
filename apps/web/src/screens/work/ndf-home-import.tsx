import type { Capacity } from "@nd-factory/contracts/capacity";
import { SETTING_IMPORT_ITEMS_MAX } from "@nd-factory/contracts/rows/local/setting-proposals";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useLocation } from "react-router";
import type { FrameState, ListRow, OneItem, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { accountValueText, applyInOrder, ChangedValues, PlanChangeRow, titleOf, useAccountChanges } from "../local/setting-plans.tsx";
import type { DisplaySettings } from "../me.tsx";
import { digestText } from "../me-notifications.tsx";
import { CapacityNote } from "../shared/capacity-note.tsx";
import { destinationName, KIND_KEYS } from "../shared/destination-name.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// 控えとの差分から選んで取り込む欄（docs/nd-factory/detail/settings-backup.md の「取り込みの表示」）。選んだ項目を取り込みの案にし、
// 案の変更のうち、本人が選んだものだけを 1 件ずつ確定する。シークレットは、登録し直すものとして名前だけを出す

type Backup = OneItem<"settings_backups.get">;
type Difference = Backup["differences"][number];
type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Target = ListRow<"notification_targets.list">;
type Receiving = Pick<Target, "show_details" | "digest" | "digest_hours">;
/** 出せない項目と、その理由。上限で断られたものは、今の値・上限・減らし方も持つ */
type Left = { readonly title: string; readonly reason: string; readonly capacity?: Capacity | undefined };

const REASONS = {
  not_json: "screens.work.import.reason.not_json",
  too_large: "screens.work.import.reason.too_large",
  unknown_key: "screens.work.import.reason.unknown_key",
  shape_invalid: "screens.work.import.reason.shape_invalid",
  secret_like: "screens.work.import.reason.secret_like",
  machine_value: "screens.work.import.reason.machine_value",
  email: "screens.work.import.reason.email",
  server_value: "screens.work.import.reason.server_value",
  duplicated: "screens.work.import.reason.duplicated",
  nothing_to_change: "screens.work.import.reason.nothing_to_change",
  current_withheld: "screens.work.import.reason.current_withheld",
  not_importable: "screens.work.import.reason.not_importable",
  team_to_confirm: "screens.work.import.reason.team_to_confirm",
  destination_missing: "screens.work.import.reason.destination_missing",
  project_not_created: "screens.work.import.reason.project_not_created",
  too_many_changes: "screens.work.import.reason.too_many_changes",
} as const satisfies Record<string, MessageKey>;
// 控えの検査と案の作成だけが返す理由は上の表から、確定で呼ぶ操作の理由は共通の文言から引く
const importReasonKey = (reason: string): MessageKey => (Object.hasOwn(REASONS, reason) ? REASONS[reason as keyof typeof REASONS] : reasonKey(reason));

const receivingText = (t: I18n["t"], value: Receiving): string => `${t(value.show_details ? "screens.me.targets.withDetails" : "screens.me.targets.withoutDetails")}・${digestText(t, value)}`;

type AccountValue = Extract<Difference, { file: "account" }>["backup"];
function accountText(i18n: I18n, value: AccountValue): string {
  if (value.key === "notification") return receivingText(i18n.t, value);
  return accountValueText(i18n, value.key === "language" ? "locale" : value.key, value.value);
}

type TeamValue = Extract<Difference, { file: "teams" }>["backup"];
const teamText = (t: I18n["t"], { name, solo }: TeamValue): string => (solo === true ? t("screens.work.import.items.solo", { name }) : name);

type ProjectValue = Extract<Difference, { file: "projects" }>["backup"];
function projectText(t: I18n["t"], { name, repositories, shared_documents }: ProjectValue): string {
  const text = `${name} (${repositories.map(({ github_repo }) => github_repo).join(" ")})`;
  return shared_documents === undefined ? text : t("screens.work.import.items.documents", { text, repository: shared_documents });
}

/** 差分 1 件の「項目: 今の値 → 控えの値」 */
function differenceTitle(i18n: I18n, difference: Difference): string {
  const { t } = i18n;
  const none = t("screens.work.import.none");
  const line = (label: string, before: string, after: string): string => t("local.settingPlans.value", { label, before, after });
  if (difference.file === "account") {
    const { current, backup } = difference;
    const label = backup.key === "notification" ? t("screens.work.import.items.notification", { kind: t(KIND_KEYS[backup.kind]) }) : t(`fields.users_update.${backup.key === "language" ? "locale" : backup.key}.label`);
    return line(label, current.length === 0 ? none : current.map((value) => accountText(i18n, value)).join(" / "), accountText(i18n, backup));
  }
  // 応答に出せない今の値は、あることだけを示す
  const before = (text: string | undefined): string => (difference.current_withheld ? t("screens.work.import.withheld") : (text ?? none));
  switch (difference.file) {
    case "ndf_user":
      return line(difference.key, before(difference.current ?? undefined), difference.backup);
    case "teams":
      return line(t("screens.work.import.items.team"), before(difference.current === null ? undefined : teamText(t, difference.current)), teamText(t, difference.backup));
    case "projects":
      return line(t("screens.work.import.items.project"), before(difference.current === null ? undefined : projectText(t, difference.current)), projectText(t, difference.backup));
  }
}

type Ref = Pick<Backup["refused"][number], "file" | "index">;
const refKey = ({ file, index }: Ref): string => `${file}/${index}`;
/** 値を出せない項目の、ファイルと位置での呼び方 */
const refTitle = (t: I18n["t"], { file, index }: Ref): string => t("screens.work.import.files.nth", { file: t(`screens.work.import.files.${file}`), number: index + 1 });

/** 取り込めない項目と、全体を受けないファイル */
const refusedOf = (t: I18n["t"], { files, refused }: Backup): Left[] => [
  ...files.flatMap((file) => (file.state === "refused" ? [{ title: t(`screens.work.import.files.${file.file}`), reason: file.reason }] : [])),
  ...refused.map((item) => ({ title: item.key ?? refTitle(t, item), reason: item.reason })),
];

/** 書き直すと控えから消えるものが残っているか。サーバーが取り込みの終わりを断る条件と同じものを数える */
export const hasRemaining = ({ files, differences, secrets, refused }: Backup): boolean => differences.length + secrets.length + refused.length > 0 || files.some(({ state }) => state === "refused");

/** 同じ上限で断られた行が続くときは、終わりの行にだけ数を出す */
const isLastOfLimit = ({ reason, capacity }: Left, next: Left | undefined): boolean => next?.reason !== reason || next.capacity?.now !== capacity?.now || next.capacity?.limit !== capacity?.limit;

function LeftList({ title, part, rows }: { title: MessageKey; part: string; rows: readonly Left[] }) {
  const { t } = useI18n();
  return rows.length === 0 ? null : (
    <div data-part={part}>
      <h4>{t(title)}</h4>
      <ul>
        {rows.map((row, index) => (
          <li key={index}>
            {t("screens.work.import.refused.row", { title: row.title, reason: t(importReasonKey(row.reason)) })}
            {row.capacity !== undefined && isLastOfLimit(row, rows[index + 1]) ? <CapacityNote capacity={row.capacity} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

type ChoiceProps = { backup: Backup; online: boolean; busy: boolean; onSubmit: (chosen: readonly Difference[]) => void };

/** 差分の一覧。はじめはすべて選んであり、外した項目は取り込まない */
function Differences({ backup, online, busy, onSubmit }: ChoiceProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const [skipped, setSkipped] = useState<readonly string[]>([]);
  // 1 回に送れる数を超えた分は、この案を確定した後の差分にもう一度出る
  const chosen = backup.differences.filter((difference) => !skipped.includes(refKey(difference))).slice(0, SETTING_IMPORT_ITEMS_MAX);
  return (
    <>
      {backup.differences.length === 0 ? null : (
        <>
          <p className="nd-note">{t("screens.work.import.lead")}</p>
          {backup.differences.map((difference) => {
            const key = refKey(difference);
            return (
              <div key={key} className="nd-setting-change" data-difference={key}>
                <label>
                  <input type="checkbox" checked={!skipped.includes(key)} disabled={busy} onChange={(event) => setSkipped(event.target.checked ? skipped.filter((other) => other !== key) : [...skipped, key])} />
                  <span>{differenceTitle(i18n, difference)}</span>
                </label>
                {difference.file === "projects" && difference.team_to_confirm !== null ? (
                  <p className="nd-note">
                    {difference.team_to_confirm.backup_team === null ? t("screens.work.import.items.backupTeamUnknown") : t("screens.work.import.items.backupTeam", { team: difference.team_to_confirm.backup_team })}
                  </p>
                ) : null}
              </div>
            );
          })}
          <p>
            <Button variant="primary" needsConnection={!online} disabled={busy || chosen.length === 0} onClick={() => onSubmit(chosen)}>
              {t("screens.work.import.submit", { count: chosen.length })}
            </Button>
          </p>
        </>
      )}
      {backup.secrets.length === 0 ? null : (
        <div data-part="import-secrets">
          <h4>{t("screens.work.import.secrets.title")}</h4>
          <p className="nd-note">{t("screens.work.import.secrets.lead")}</p>
          <ul>
            {backup.secrets.map(({ index, name, account_group }) => (
              <li key={index}>{account_group === "choose" ? t("screens.work.import.secrets.chooseGroup", { name }) : name}</li>
            ))}
          </ul>
          <Link className="nd-link-block" to={`${routePath("R14")}?item=secrets`}>
            {t("screens.work.import.secrets.open")}
          </Link>
        </div>
      )}
      <LeftList title="screens.work.import.refused.title" part="import-refused" rows={refusedOf(t, backup)} />
    </>
  );
}

/** 案の変更 1 件の見出し。取り込みの案だけの種類のほかは、会話の案と同じ文にする */
function planTitle(i18n: I18n, { change, before, names }: PlanChange, targets: readonly Target[]): string {
  const { t } = i18n;
  const project = names.project ?? t("local.settingPlans.unknown");
  const none = t("screens.work.import.none");
  switch (change.kind) {
    case "ndf_user_setting":
      return t("local.settingPlans.value", { label: change.key, before: String(before.value ?? none), after: change.value });
    case "notification_target": {
      const target = targets.find(({ destination_id }) => destination_id === change.destination_id);
      return t("screens.work.import.plan.notification", { target: target === undefined ? t("screens.work.import.plan.targetUnknown") : `${destinationName(i18n, target)} …${target.last4}`, receiving: receivingText(t, change) });
    }
    case "solo_team_create":
      return t("screens.work.import.plan.solo", { name: change.name });
    case "project_create":
      return t("screens.work.import.plan.project", { name: change.name, repositories: [change.primary_repository, ...(change.sub_repositories ?? [])].join(" ") });
    case "repository_add":
      return t("screens.work.import.plan.repository", { project, repository: change.github_repo });
    case "shared_document_place":
      return t("local.settingPlans.value", { label: t("screens.work.import.plan.documents", { project }), before: String(before.github_repo ?? none), after: change.github_repo ?? none });
    case "secret_transfer":
    case "secret_entry":
    case "secret_move":
    case "secret_share":
    case "machine_team":
    case "machine_concurrency":
    case "session_create":
      // 取り込みの案には無い種類
      return t("local.settingPlans.unknown");
    default:
      return titleOf(t, { change, names, before });
  }
}

/** 確定で送る変更 1 件と、案の中の番号 */
type Chosen = Pick<PlanChange, "change"> & { readonly index: number };

type PlanProps = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  plan: Plan;
  teams: FrameState["teams"];
  busy: boolean;
  onConfirm: (chosen: readonly Chosen[]) => void;
  onReselect: () => void;
};

/** 確定を待つ取り込みの案。どの通知先に当てるかと、作るプロジェクトのチームは、本人が選ぶまで送らない */
function ImportPlan({ client, io, plan, teams, busy, onConfirm, onReselect }: PlanProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const returnTo = useLocation().pathname;
  const targetsSpec = useMemo(
    (): ReadSpec<"R14", Target[]> => ({ reads: [{ op: "notification_targets.list", item: {}, pages: "all" }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Target>(parts["notification_targets.list"]) }),
    [returnTo],
  );
  const targets = valueOf(useScreenRead(targetsSpec, client, io)) ?? [];
  const online = io.online();
  const entries = plan.changes.map((entry, index) => ({ ...entry, index }));
  const [selected, setSelected] = useState<readonly number[]>(() => entries.filter(({ change }) => change.kind !== "notification_target").map(({ index }) => index));
  const [teamOf, setTeamOf] = useState<Readonly<Record<number, string>>>({});
  const owned = (teams ?? []).filter((team) => team.my_role === "owner");
  const chosen = entries.flatMap(({ index, change, state }): Chosen[] => {
    if (state !== "open" || !selected.includes(index)) return [];
    if (change.kind !== "project_create") return [{ index, change }];
    const team_id = teamOf[index];
    return team_id === undefined ? [] : [{ index, change: { ...change, team_id } }];
  });
  return (
    <div data-part="import-plan">
      <h4>{t("screens.work.import.plan.title")}</h4>
      <p className="nd-note">{t("screens.work.import.plan.lead")}</p>
      {entries.map((entry) => {
        const { index, change, state } = entry;
        const isSelected = selected.includes(index);
        return (
          <PlanChangeRow
            key={index}
            title={planTitle(i18n, entry, targets)}
            kind={change.kind}
            state={state}
            isSelected={isSelected}
            disabled={busy}
            onSelect={(on) => setSelected(on ? [...selected, index] : selected.filter((other) => other !== index))}
          >
            {change.kind === "account" ? <ChangedValues entry={{ ...entry, change }} /> : null}
            {state === "open" && isSelected && change.kind === "project_create" ? (
              <>
                <SelectField
                  label={t("screens.work.import.plan.team", { name: change.name })}
                  value={teamOf[index] ?? ""}
                  disabled={busy}
                  options={[{ value: "", label: t("screens.work.import.plan.chooseTeam"), disabled: true }, ...owned.map((team) => ({ value: team.team_id, label: team.name }))]}
                  onChange={(teamId) => setTeamOf({ ...teamOf, [index]: teamId })}
                />
                {teamOf[index] === undefined ? <p className="nd-note">{t("screens.work.import.plan.needsTeam")}</p> : null}
              </>
            ) : null}
          </PlanChangeRow>
        );
      })}
      <p>
        <Button variant="primary" needsConnection={!online} disabled={busy || chosen.length === 0} onClick={() => onConfirm(chosen)}>
          {t("local.settingPlans.confirm", { count: chosen.length })}
        </Button>
        <Button disabled={busy} onClick={onReselect}>
          {t("screens.work.import.plan.reselect")}
        </Button>
      </p>
    </div>
  );
}

export type NdfHomeImportProps = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  frame: FrameState;
  backup: Backup;
  // 差分の一覧を出すか。確定を待つ取り込みの案は、出さないときも出す
  isListed: boolean;
  // 選んだ変更をすべて確定した後に呼ぶ
  onApplied: () => void;
  onSettings?: ((settings: DisplaySettings) => void) | undefined;
  // 欄の先頭に出す、取り込みを終えた結果
  children: ReactNode;
};

const importRejected = (_status: number, reason: string): MessageKey => (reason === "state_mismatch" ? "screens.work.import.changed" : importReasonKey(reason));
const applyRejected = (_status: number, reason: string): MessageKey => (reason === "state_mismatch" ? "screens.work.import.plan.changed" : importReasonKey(reason));

export function NdfHomeImport({ client, io, frame, backup, isListed, onApplied, onSettings, children }: NdfHomeImportProps) {
  const i18n = useI18n();
  const { t } = i18n;
  const returnTo = useLocation().pathname;
  const online = io.online();
  const importing = useSettingsAction(client, io, { returnTo, failed: "screens.work.import.failed", rejectedKey: importRejected });
  const applying = useSettingsAction(client, io, { returnTo, failed: "screens.work.import.failed", rejectedKey: applyRejected });
  // 案に入れなかった項目。読み直すと位置が別の項目を指し得るので、選んだときの見出しで持つ
  const [left, setLeft] = useState<readonly Left[]>([]);
  // 選び直している案の ID。新しい案ができれば、そちらを出す
  const [reselecting, setReselecting] = useState<string | null>(null);
  const plansSpec = useMemo(
    (): ReadSpec<"R14", Plan[]> => ({ reads: [{ op: "setting_plans.list", item: {} }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Plan>(parts["setting_plans.list"]) }),
    [returnTo],
  );
  const plans = valueOf(useScreenRead(plansSpec, client, io));
  useAccountChanges(plans, onSettings);
  // 新しい順に返る。前の案の残りは差分にもう一度出るので、最後の案だけを確定できるようにする
  const latest = plans?.[0];
  const plan = latest !== undefined && latest.plan_id !== reselecting && latest.changes.some(({ state }) => state === "open") ? latest : null;
  const busy = importing.busy || applying.busy;

  const submit = ({ commit }: Backup, chosen: readonly Difference[]) => {
    if (commit === null) return;
    const titles = new Map(chosen.map((difference) => [refKey(difference), differenceTitle(i18n, difference)]));
    importing.run("setting_plans.import", { commit, items: chosen.map(({ file, index }) => ({ file, index })) }, { ids: {} }, "screens.work.import.planned", (item) => {
      const made = item as Partial<OneItem<"setting_plans.import">>;
      setLeft((made.refused ?? []).map((ref) => ({ title: titles.get(refKey(ref)) ?? refTitle(t, ref), reason: ref.reason, capacity: ref.capacity })));
      if (made.plan_id === null) importing.setNote({ key: "screens.work.import.nothingPlanned", alert: false });
    });
  };
  return (
    <div data-part="import">
      {plan !== null || isListed ? <h3>{t("screens.work.import.title")}</h3> : null}
      {children}
      <ActionNotes action={importing} online={online} part="import-note" />
      <ActionNotes action={applying} online={online} part="apply-note" />
      <LeftList title="screens.work.import.left" part="import-left" rows={left} />
      {plan !== null ? (
        <ImportPlan
          key={plan.plan_id}
          {...{ client, io, plan, busy }}
          teams={frame.teams}
          onConfirm={(chosen) => applyInOrder(applying, plan.plan_id, chosen, onApplied)}
          onReselect={() => setReselecting(plan.plan_id)}
        />
      ) : isListed ? (
        // 控えが進むと、同じ位置が別の項目を指し得るので、選び直す
        <Differences key={backup.commit} {...{ backup, online, busy }} onSubmit={(chosen) => submit(backup, chosen)} />
      ) : null}
      <AskDialog action={importing} />
      <AskDialog action={applying} />
    </div>
  );
}
