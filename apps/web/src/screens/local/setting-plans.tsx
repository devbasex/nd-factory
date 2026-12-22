import type { ColorTheme, ConversationLanguage } from "@nd-factory/contracts/values";
import { useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { Locale } from "../../i18n/locales.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { showTheme } from "../../ui/color-theme.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import type { DisplaySettings } from "../me.tsx";
import { usePollWhile } from "../shared/poll.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// ミッションのセッションで AI が書いた設定の案（docs/nd-factory/detail/api.md の「設定の案」）。会話の末尾に出し、人が直して選んだ変更だけを確定する。
// 案を読んだだけでは何も変わらない。確定なしで変えたもの（アカウントの表示の好みだけ）には「元に戻す」を出す。
// PC から転送の案は件数だけを出し、中身を確かめて確定するのは「シークレット」のページ（secret-transfer.tsx）で行う

type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Change = PlanChange["change"];
type EditableChange = Exclude<Change, { kind: "secret_transfer" }>;
/** 案の変更 1 件と、案の中の番号 */
type Entry = PlanChange & { readonly index: number; readonly change: EditableChange };
type Values = PlanChange["before"];

/** 案を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

const entriesOf = (plan: Plan): Entry[] => plan.changes.flatMap((entry, index) => (entry.change.kind === "secret_transfer" ? [] : [{ ...entry, change: entry.change, index }]));
const isOpen = (plan: Plan): boolean => !plan.direct && plan.changes.some(({ state }) => state === "open");
/** 確定なしで変えて、まだ戻していないもの */
const isRevertible = (plan: Plan): boolean => plan.direct && plan.changes.some(({ state }) => state === "applied");

/** アカウントの設定の変更が、今どの値にしたか。確定を待つ間は null */
function accountValuesOf({ change, before, state }: PlanChange): Values | null {
  if (change.kind !== "account" || state === "open") return null;
  const { kind: _, ...values } = change;
  return state === "applied" ? values : before;
}

type Props = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  machineId: string;
  sessionId: string;
  // 出している案が変わったら呼ぶ。会話を末尾まで見ている人に、カードの全体を見せるため
  onShown: (key: string) => void;
  // アカウントの設定の言語などが変わったら、開いているフロントへ反映する
  onSettings?: ((settings: DisplaySettings) => void) | undefined;
};

/** 会話の末尾の、設定の案のカード */
export function SettingPlans({ client, io, machineId, sessionId, onShown, onSettings }: Props) {
  const i18n = useI18n();
  const { t } = i18n;
  const { pathname } = useLocation();
  const spec = useMemo(
    (): ReadSpec<"R17", Plan[]> => ({
      reads: [{ op: "setting_plans.list", item: { machine_id: machineId, session_id: sessionId } }],
      offline: "unreadable",
      returnTo: pathname,
      select: (parts) => rowsOf<Plan>(parts["setting_plans.list"]),
    }),
    [machineId, sessionId, pathname],
  );
  const read = useScreenRead(spec, client, io);
  usePollWhile(read.reload, true, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo: pathname, failed: "local.settingPlans.failed", reload: read.reload });
  const plans = valueOf(read);
  useAccountChanges(plans, onSettings);
  const online = io.online();
  // 確定を待つ案と、最後に確定なしで変えたもの（新しい順に返る）
  const open = (plans ?? []).filter(isOpen);
  const direct = (plans ?? []).find((plan) => plan.direct);
  const shown = [...open, ...(direct !== undefined && isRevertible(direct) ? [direct] : [])];
  const shownKey = shown.map((plan) => plan.plan_id).join(" ");
  useEffect(() => onShown(shownKey), [shownKey, onShown]);
  if (shown.length === 0 && action.note === null) return null;

  // 選んだ変更を 1 件ずつ、前の確定の後に送る。断られたらそこで止まり、残りは案のまま残る
  const confirm = (plan: Plan, chosen: readonly Pick<Entry, "index" | "change">[]) => {
    const [first, ...rest] = chosen;
    if (first === undefined) return;
    action.run("setting_plans.apply", { index: first.index, change: first.change }, { ids: { plan_id: plan.plan_id } }, "local.settingPlans.confirmed", () => confirm(plan, rest));
  };
  return (
    <section className="nd-setting-plans" data-part="setting-plans" aria-labelledby="setting-plans-title">
      <h2 id="setting-plans-title">{t("local.settingPlans.title")}</h2>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {shown.map((plan) =>
        plan.direct ? (
          <div key={plan.plan_id} data-plan="direct">
            <p>{t("local.settingPlans.direct")}</p>
            {entriesOf(plan).map((entry) => (
              <ChangedValues key={entry.index} entry={entry} />
            ))}
            <Button needsConnection={!online} disabled={action.busy} onClick={() => action.run("setting_plans.revert", {}, { ids: { plan_id: plan.plan_id } }, "local.settingPlans.reverted")}>
              {t("local.settingPlans.revert")}
            </Button>
          </div>
        ) : (
          <OpenPlan key={plan.plan_id} plan={plan} online={online} busy={action.busy} onConfirm={(chosen) => confirm(plan, chosen)} />
        ),
      )}
    </section>
  );
}

/** 開いてからアカウントの設定が変わったら（確定・元に戻す・確定なしの変更）、フロントの言語・時刻帯・配色にすぐ当てる */
function useAccountChanges(plans: readonly Plan[] | null, onSettings: Props["onSettings"]): void {
  const { locale, timeZone } = useI18n();
  // 初めて読んだときの案の値は、もうフロントに当たっている
  const seen = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (plans === null) return;
    const changed = plans.flatMap((plan) =>
      plan.changes.flatMap((entry, index) => {
        const values = accountValuesOf(entry);
        return values === null ? [] : [{ key: `${plan.plan_id}/${index}/${entry.state}`, values }];
      }),
    );
    const before = seen.current;
    seen.current = new Set(changed.map(({ key }) => key));
    const latest = before === null ? undefined : changed.find(({ key }) => !before.has(key));
    if (latest === undefined) return;
    const { values } = latest;
    const language = values["conversation_language"];
    onSettings?.({
      locale: (values["locale"] ?? locale) as Locale,
      timeZone: String(values["time_zone"] ?? timeZone),
      ...(language == null ? {} : { conversationLanguage: language as ConversationLanguage }),
    });
    if (values["color_theme"] != null) showTheme(values["color_theme"] as ColorTheme);
  }, [plans, onSettings, locale, timeZone]);
}

type OpenPlanProps = { plan: Plan; online: boolean; busy: boolean; onConfirm: (chosen: readonly Pick<Entry, "index" | "change">[]) => void };

/** 確定を待つ案 1 つ。はじめはすべて選んであり、外した変更は確定しない */
function OpenPlan({ plan, online, busy, onConfirm }: OpenPlanProps) {
  const { t } = useI18n();
  const entries = entriesOf(plan);
  const [skipped, setSkipped] = useState<ReadonlySet<number>>(new Set());
  const [drafts, setDrafts] = useState<ReadonlyMap<number, EditableChange>>(new Map());
  if (entries.length === 0) return <TransferPlan plan={plan} />;
  const chosen = entries.filter(({ index, state }) => state === "open" && !skipped.has(index)).map(({ index, change }) => ({ index, change: trimmed(drafts.get(index) ?? change) }));
  const toggle = (index: number, on: boolean) => setSkipped((before) => new Set(on ? [...before].filter((other) => other !== index) : [...before, index]));
  return (
    <div data-plan="open">
      <p className="nd-note">{t("local.settingPlans.lead")}</p>
      {entries.map((entry) => {
        const change = drafts.get(entry.index) ?? entry.change;
        const selected = entry.state === "open" && !skipped.has(entry.index);
        const title = titleOf(t, change, entry.names);
        return (
          <div key={entry.index} role="group" aria-label={title} className="nd-setting-change" data-change={change.kind} data-state={entry.state}>
            {entry.state === "open" ? (
              <label>
                <input type="checkbox" checked={selected} disabled={busy} onChange={(event) => toggle(entry.index, event.target.checked)} />
                <span>{title}</span>
              </label>
            ) : (
              <p>
                {title} <StatusBadge tone="done" labelKey="local.settingPlans.applied" />
              </p>
            )}
            <ChangedValues entry={{ ...entry, change }} />
            {selected ? <NameField change={change} saved={entry.change} onChange={(next) => setDrafts((before) => new Map(before).set(entry.index, next))} /> : null}
          </div>
        );
      })}
      <p className="nd-note">{t("local.settingPlans.assignNote")}</p>
      <Button variant="primary" needsConnection={!online} disabled={busy || chosen.length === 0 || chosen.some(({ change }) => "name" in change && change.name === "")} onClick={() => onConfirm(chosen)}>
        {t("local.settingPlans.confirm", { count: chosen.length })}
      </Button>
    </div>
  );
}

const trimmed = (change: EditableChange): EditableChange => ("name" in change ? { ...change, name: change.name.trim() } : change);

/** 人が直せる名前の欄。名前を持たない変更は、値を会話で頼み直すか、選ばない */
function NameField({ change, saved, onChange }: { change: EditableChange; saved: EditableChange; onChange: (next: EditableChange) => void }) {
  const { t } = useI18n();
  if (!("name" in change)) return null;
  const label = change.kind === "team_create" || change.kind === "team_rename" ? "local.settingPlans.teamName" : "local.settingPlans.projectName";
  return <TextField label={t(label)} value={change.name} maxLength={100} {...("name" in saved ? { saved: saved.name } : {})} onChange={(name) => onChange({ ...change, name })} />;
}

function titleOf(t: I18n["t"], change: EditableChange, names: PlanChange["names"]): string {
  const unknown = t("local.settingPlans.unknown");
  const [team, project, machine] = [names.team ?? unknown, names.project ?? unknown, names.machine ?? unknown];
  switch (change.kind) {
    case "team_create":
      return t("local.settingPlans.changes.team_create", { name: change.name });
    case "team_rename":
      return t("local.settingPlans.changes.team_rename", { team, name: change.name });
    case "project_create": {
      const params = { team, name: change.name, repository: change.primary_repository };
      const others = change.sub_repositories ?? [];
      return others.length === 0 ? t("local.settingPlans.changes.project_create", params) : t("local.settingPlans.changes.project_create_with", { ...params, others: others.join(" ") });
    }
    case "project_rename":
      return t("local.settingPlans.changes.project_rename", { project, name: change.name });
    case "account":
      return t("local.settingPlans.changes.account");
    case "machine_team":
      return t(change.use === "on" ? "local.settingPlans.changes.machine_team_on" : "local.settingPlans.changes.machine_team_off", { machine, team });
    case "machine_concurrency":
      return t("local.settingPlans.changes.machine_concurrency", { machine });
  }
}

type ValueLine = { readonly label: string; readonly before: string; readonly after: string };

/** 変える前の値と変えた後の値。名前の変更と作るものは、見出しの文で分かる */
function valueLinesOf({ t, locale }: I18n, { change, before }: Entry): ValueLine[] {
  if (change.kind === "account") {
    const languages = new Intl.DisplayNames([locale], { type: "language", fallback: "code" });
    const language = (value: unknown): string => languages.of(String(value)) ?? String(value);
    const theme = (value: unknown): string => t(`screens.me.theme.names.${value as ColorTheme}`);
    const line = <K extends keyof typeof change & keyof typeof before>(key: K, label: string, show: (value: unknown) => string): ValueLine[] =>
      change[key] === undefined ? [] : [{ label, before: show(before[key]), after: show(change[key]) }];
    return [
      ...line("display_name", t("fields.users_update.display_name.label"), String),
      ...line("locale", t("fields.users_update.locale.label"), language),
      ...line("conversation_language", t("fields.users_update.conversation_language.label"), language),
      ...line("time_zone", t("fields.users_update.time_zone.label"), String),
      ...line("color_theme", t("fields.users_update.color_theme.label"), theme),
    ];
  }
  if (change.kind === "machine_concurrency") {
    const show = (value: unknown): string => (value == null ? t("local.settingPlans.auto") : String(value));
    return (["container", "machine"] as const)
      .map((key) => ({ label: t(`fields.machine_concurrency_update.${key}.label`), before: show(before[key]), after: show(change[key]) }))
      .filter((line) => line.before !== line.after);
  }
  return [];
}

function ChangedValues({ entry }: { entry: Entry }) {
  const i18n = useI18n();
  const lines = valueLinesOf(i18n, entry);
  return lines.length === 0 ? null : (
    <ul>
      {lines.map((line) => (
        <li key={line.label}>{i18n.t("local.settingPlans.value", line)}</li>
      ))}
    </ul>
  );
}

/** PC から転送の案。登録先の置き場ごとに、確かめて登録するページを開く */
function TransferPlan({ plan }: { plan: Plan }) {
  const { t } = useI18n();
  const targets = plan.changes.flatMap(({ change }) => (change.kind === "secret_transfer" ? change.entries : []));
  const teams = [...new Set(targets.flatMap((target) => (target.team_id === null ? [] : [target.team_id])))];
  return (
    <div data-plan="transfer">
      <p>{t("local.settingPlans.transfer", { count: targets.length })}</p>
      {targets.some((target) => target.holder === "user") ? (
        <Link className="nd-link-block" to={`${routePath("R14")}?item=secrets`}>
          {t("local.settingPlans.transferOpen")}
        </Link>
      ) : null}
      {teams.map((teamId) => (
        <Link key={teamId} className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId })}?item=secrets`}>
          {t("local.settingPlans.transferOpenTeam")}
        </Link>
      ))}
    </div>
  );
}
