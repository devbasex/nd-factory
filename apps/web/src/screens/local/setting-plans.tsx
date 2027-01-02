import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { type OwnProjectSettingChange, ownProjectSettingChange, type SecretEntryChange, type SessionSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { ColorTheme, ConversationLanguage } from "@nd-factory/contracts/values";
import { type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import type { Locale } from "../../i18n/locales.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { showTheme } from "../../ui/color-theme.ts";
import { SelectField } from "../../ui/select-field.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import type { DisplaySettings } from "../me.tsx";
import { usePlace } from "../shared/place.tsx";
import { useMarkedReload } from "../shared/change-marks.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { SecretNames } from "../shared/secret-names.tsx";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import type { KeptDrafts } from "./kept-draft.ts";
import { HeldEntries, hasHeldEntry, hasOpenHeldEntry, heldDuesOf } from "./held-entry.tsx";
import { ownValueLines, ReachNote, type ValueLine } from "./own-project-changes.tsx";
import { type LinkedRepositories, PlanGithub, type TeamNeed } from "./plan-github.tsx";
import { hasOpenSecretEntry, hasSecretEntry, SecretEntryCard } from "./secret-entry.tsx";
import { type MoveField, SecretMoveField } from "./secret-move-field.tsx";
import { SecretShareNote, type ShareTarget } from "./secret-share-note.tsx";
import { UnsavedCounts } from "./unsaved-counts.tsx";

// ミッションのセッションか開発のセッションで AI が書いた設定の案（docs/nd-factory/detail/setting-plans.md の「設定の案」）。会話の末尾に出し、人が直して選んだ変更だけを確定する。
// 案にするのは、割り当てと見られる範囲を変える変更と、消すと戻せない変更と、シークレットの届く先を広げる変更と、開発のセッションからのセッションの開始と、自分のプロジェクトの設定の変更だけ（docs/nd-factory/mission-setting-plans.md）。案を読んだだけでは何も変わらない。
// PC から転送の案は件数だけを出し、中身を読んで確定するのは「シークレット」のページ（secret-transfer.tsx）で行う

type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Change = Extract<PlanChange["change"], { kind: Exclude<SessionSettingChange, SecretEntryChange>["kind"] | OwnProjectSettingChange["kind"] | "session_create" }>;
/** 案の変更 1 件と、案の中の番号。moveTo は、シークレットを移す先に本人が選んだアカウントグループ */
type Entry = PlanChange & { readonly index: number; readonly change: Change; readonly moveTo?: HeldAccountGroupRef | undefined };
/** シークレットを渡す変更の、確かめるものの欄。すべて読めたかを onRead で受ける */
type ShareField = { readonly target: ShareTarget; readonly onRead: (isRead: boolean) => void };
type Values = PlanChange["before"];
/** 見出しと値の文を持つ変更。会話のカードの種類と、設定の控えの取り込みの案（ndf-home-import.tsx）が使う種類 */
type Described = Pick<PlanChange, "names" | "before"> & { readonly change: Extract<PlanChange["change"], { kind: Change["kind"] | "team_create" | "team_rename" | "project_rename" | "account" | "secret_entry" }> };

/** 案を読み直す間隔（ミリ秒） */
const POLL_MS = 5_000;

/** カードで確定しない種類。PC から転送は件数だけを、シークレットの登録は別のカード（secret-entry.tsx・held-entry.tsx）を出す。ほかは、設定の控えの取り込みの案か、前に書いた案だけにある種類で、このカードには出さない */
const NOT_CONFIRMED_HERE: Readonly<Record<Exclude<PlanChange["change"]["kind"], Change["kind"]>, "count" | "entry" | "hidden">> = {
  secret_transfer: "count",
  secret_entry: "entry",
  team_create: "hidden",
  team_rename: "hidden",
  project_rename: "hidden",
  account: "hidden",
  machine_team: "hidden",
  machine_concurrency: "hidden",
  ndf_user_setting: "hidden",
  notification_target: "hidden",
  solo_team_create: "hidden",
};
// 前に書いた案の、同じ案で作るチームかプロジェクトを指すものは、確定できないので出さない
const isConfirmedHere = (change: PlanChange["change"]): change is Change => !(change.kind in NOT_CONFIRMED_HERE) && !("team_change" in change) && !("project_change" in change);

const entriesOf = (plan: Plan): Entry[] => plan.changes.flatMap((entry, index) => (isConfirmedHere(entry.change) ? [{ ...entry, change: entry.change, index }] : []));
const isOpen = (plan: Plan): boolean => !plan.direct && plan.changes.some(({ change, state }) => state === "open" && (isConfirmedHere(change) || NOT_CONFIRMED_HERE[change.kind] === "count"));

/** アカウントの設定の変更が、今どの値にしたか。確定を待つ間は null */
function accountValuesOf({ change, before, state }: PlanChange): Values | null {
  if (change.kind !== "account" || state === "open") return null;
  const { kind: _, ...values } = change;
  return state === "applied" ? values : before;
}

type Props = {
  client: RouteClient<"R17">;
  io: ScreenIo;
  frame: FrameState;
  machineId: string;
  sessionId: string;
  // 端末のデータを開き終えたか。GitHub からの戻りは、その後に送る
  ready: boolean;
  // 直した名前と外した変更の置き場。GitHub へ移って戻っても、続きから確定できるようにする
  kept: KeptDrafts;
  // 出している案が変わったら呼ぶ。会話を末尾まで見ている人に、カードの全体を見せるため
  onShown: (key: string) => void;
  // 退会を確定したら呼ぶ（サインアウトの手順）
  onDeleted?: (() => void) | undefined;
};

/** シークレットを渡せなかった理由のうち、渡すときの次にすることを書く文。ほかは理由のコードの文を出す */
const SHARE_REFUSALS: Readonly<Record<string, MessageKey>> = {
  name_taken: "local.settingPlans.share.refused.name_taken",
  value_required: "local.settingPlans.share.refused.value_required",
  role_insufficient: "local.settingPlans.share.refused.role_insufficient",
  state_mismatch: "local.settingPlans.share.refused.state_mismatch",
};

/** 選んだ変更を 1 件ずつ、前の確定の後に送る。断られたらそこで止まり、残りは案のまま残る。すべて確定したら onAll を呼ぶ */
export function applyInOrder(action: SettingsAction, planId: string, chosen: readonly Pick<PlanChange & { index: number }, "index" | "change">[], onAll?: () => void): void {
  const [first, ...rest] = chosen;
  if (first === undefined) return;
  const onConfirmed = () => (rest.length === 0 ? onAll?.() : applyInOrder(action, planId, rest, onAll));
  const onRejected = (reason: string): boolean => {
    const key = first.change.kind === "secret_share" ? SHARE_REFUSALS[reason] : undefined;
    if (key !== undefined) action.setNote({ key, alert: true });
    return key !== undefined;
  };
  action.run("setting_plans.apply", { index: first.index, change: first.change }, { ids: { plan_id: planId } }, "local.settingPlans.confirmed", onConfirmed, onRejected);
}

/** 退会を最後に回す。先に確定すると、残りの変更を送れなくなる */
function leavingLast(chosen: readonly Pick<Entry, "index" | "change">[]) {
  const isLeaving = ({ change }: Pick<Entry, "change">): boolean => change.kind === "account_delete";
  return { ordered: [...chosen.filter((one) => !isLeaving(one)), ...chosen.filter(isLeaving)], leaves: chosen.some(isLeaving) };
}

/** 会話の末尾の、設定の案のカード */
export function SettingPlans({ client, io, frame, machineId, sessionId, ready, kept, onShown, onDeleted }: Props) {
  const i18n = useI18n();
  const { t } = i18n;
  const { pathname } = usePlace();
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
  // 確定を待つ案か、預けた値の登録の期限が過ぎたら、番号が進まなくても読み直す
  const dues = (valueOf(read) ?? []).flatMap((plan) => [...(isOpen(plan) || hasOpenHeldEntry(plan) ? [Date.parse(plan.expires_at)] : []), ...heldDuesOf(plan)]);
  useMarkedReload(read, { machineId, containerId: sessionId, number: "cards", dueAt: dues.length === 0 ? null : Math.min(...dues) }, POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo: pathname, failed: "local.settingPlans.failed", reload: read.reload });
  const plans = valueOf(read);
  const online = io.online();
  // 確定を待つ案（新しい順に返る）
  const shown = (plans ?? []).filter(isOpen);
  // シークレットの入力のカード。入れ終えた後も、次の案が出るまでは「登録済み」を出す
  const entriesOn = useContext(FeatureFlagsContext).get("mission_scenarios") === true;
  const secretPlans = entriesOn ? (plans ?? []).filter((plan, at) => hasSecretEntry(plan) && (at === 0 || hasOpenSecretEntry(plan))) : [];
  // 預けた値の登録のカード。登録した後も、次の案が出るまでは「登録済み」を出す
  const heldPlans = (plans ?? []).filter((plan, at) => hasHeldEntry(plan) && (at === 0 || hasOpenHeldEntry(plan)));
  // チームごとの、導入で許したリポジトリ。読めるまでは無い
  const [linked, setLinked] = useState<LinkedRepositories>(new Map());
  const onLinked = useCallback((teamId: string, repositories: ReadonlySet<string> | null) => {
    setLinked((before) => {
      const next = new Map(before);
      if (repositories === null) next.delete(teamId);
      else next.set(teamId, repositories);
      return next;
    });
  }, []);
  // 導入を読み終えて接続の欄が増えたときも、末尾へ送る
  const shownKey = [...shown.map((plan) => plan.plan_id), ...secretPlans.map((plan) => `secret:${plan.plan_id}`), ...heldPlans.map((plan) => `held:${plan.plan_id}`), ...linked.keys()].join(" ");
  useEffect(() => onShown(shownKey), [shownKey, onShown]);
  // 会話の AI がこのページを開いた後に作ったチームと、その後にできたプロジェクトは、枠の一覧に無い。使う案が出たら読み直す
  const creating = shown.filter((plan) => entriesOf(plan).some(({ change }) => change.kind === "project_create" || change.kind === "repository_add")).map((plan) => plan.plan_id).join(" ");
  const reloadFrame = frame.reload;
  useEffect(() => {
    if (creating !== "") reloadFrame?.();
  }, [creating, reloadFrame]);
  if (shown.length + secretPlans.length + heldPlans.length === 0 && action.note === null) return null;

  // 入力のカードは、ほかの案の有無によらず同じ所に置く。置く所が変わると、書きかけの値が消える
  return (
    <>
      {secretPlans.length === 0 ? null : (
        <div className="nd-setting-plans" data-part="secret-entries">
          {secretPlans.map((plan) => (
            <SecretEntryCard key={plan.plan_id} client={client} io={io} frame={frame} plan={plan} kept={kept} returnTo={pathname} />
          ))}
        </div>
      )}
      {heldPlans.length === 0 ? null : (
        <div className="nd-setting-plans" data-part="held-entries">
          {heldPlans.map((plan) => (
            <HeldEntries key={plan.plan_id} client={client} io={io} frame={frame} plan={plan} returnTo={pathname} />
          ))}
        </div>
      )}
      {shown.length === 0 && action.note === null ? null : (
        <section className="nd-setting-plans" data-part="setting-plans" aria-labelledby="setting-plans-title">
          <h2 id="setting-plans-title">{t("local.settingPlans.title")}</h2>
          <ActionNotes action={action} online={online} />
          <AskDialog action={action} />
          {shown.map((plan) => (
            <OpenPlan
              key={plan.plan_id}
              plan={plan}
              online={online}
              busy={action.busy}
              linked={linked}
              kept={kept}
              teams={frame.teams}
              projectTeams={frame.projectTeams}
              connection={(need) => <PlanGithub key={need.teamId} client={client} io={io} need={need} returnTo={pathname} ready={ready} onLinked={onLinked} />}
              shareField={(field) => <SecretShareNote client={client} io={io} returnTo={pathname} {...field} />}
              lostSecrets={(projectId) => (
                <SecretNames client={client} io={io} target={{ op: "secrets.list", item: { holder: "project", project_id: projectId }, frame }} returnTo={pathname} lead="screens.projectSettings.lostSecrets" />
              )}
              moveField={(field) => <SecretMoveField client={client} io={io} returnTo={pathname} {...field} />}
              onConfirm={(chosen) => {
                const { ordered, leaves } = leavingLast(chosen);
                applyInOrder(action, plan.plan_id, ordered, leaves ? onDeleted : undefined);
              }}
            />
          ))}
        </section>
      )}
    </>
  );
}

/** 開いてから取り込みの案の確定でアカウントの設定が変わったら、フロントの言語・時刻帯・配色にすぐ当てる */
export function useAccountChanges(plans: readonly Plan[] | null, onSettings: ((settings: DisplaySettings) => void) | undefined): void {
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

type ProjectCreate = Extract<Change, { kind: "project_create" }>;
const repositoriesOf = (change: Pick<ProjectCreate, "primary_repository" | "sub_repositories">): string[] => [change.primary_repository, ...(change.sub_repositories ?? [])];

type Need = { readonly teamId: string | undefined; readonly repositories: readonly string[]; readonly primaries: readonly string[] };
/** 変更が GitHub App で要るリポジトリと、それを許すチーム（まだ決まらないか読めなければ無い）。要らない変更は null */
function needOf(change: Change, projectTeams: FrameState["projectTeams"]): Need | null {
  if (change.kind === "project_create") return { teamId: change.team_id, repositories: repositoriesOf(change), primaries: [change.primary_repository] };
  if (change.kind === "repository_add") return { teamId: projectTeams?.get(change.project_id), repositories: [change.github_repo], primaries: [] };
  return null;
}

/** 今すぐ確定できるか。リポジトリの要る変更は、すべて許してあるときだけ、シークレットを移すのは、移す先を選んだときだけ、別のプロジェクトへ渡すのは、使える人まで読めたときだけ */
function isReady({ change, moveTo, index }: Entry, linked: LinkedRepositories, projectTeams: FrameState["projectTeams"], readShares: ReadonlySet<number>): boolean {
  if (change.kind === "secret_move") return moveTo !== undefined;
  if (change.kind === "secret_share") return readShares.has(index);
  const need = needOf(change, projectTeams);
  if (need === null) return true;
  const allowed = need.teamId === undefined ? undefined : linked.get(need.teamId);
  return allowed !== undefined && need.repositories.every((repository) => allowed.has(repository.toLowerCase()));
}

/** チームごとの、要るリポジトリ */
function needsOf(entries: readonly Entry[], teams: FrameState["teams"], projectTeams: FrameState["projectTeams"]): TeamNeed[] {
  const needs = new Map<string, TeamNeed>();
  for (const { change } of entries) {
    const need = needOf(change, projectTeams);
    if (need?.teamId === undefined) continue;
    const { teamId } = need;
    const before = needs.get(teamId);
    needs.set(teamId, {
      teamId,
      team: teams?.find(({ team_id }) => team_id === teamId)?.name ?? null,
      repositories: [...new Set([...(before?.repositories ?? []), ...need.repositories])],
      primaries: [...(before?.primaries ?? []), ...need.primaries],
    });
  }
  return [...needs.values()];
}

/** 案に人が加えた変え方。外した変更の番号と、直した名前と、選んだチームの ID と、シークレットを移す先 */
type Edits = { readonly skipped: readonly number[]; readonly names: Readonly<Record<number, string>>; readonly teams: Readonly<Record<number, string>>; readonly moves: Readonly<Record<number, HeldAccountGroupRef>> };
const NO_EDITS: Edits = { skipped: [], names: {}, teams: {}, moves: {} };

/** 人の変え方を、このタブに残して持つ */
function useEdits(kept: KeptDrafts, planId: string): readonly [Edits, (next: Edits) => void] {
  const name = `setting-plan:${planId}`;
  const [edits, setEdits] = useState<Edits>(() => ({ ...NO_EDITS, ...(kept.read(name) as Partial<Edits> | null) }));
  const change = (next: Edits) => {
    setEdits(next);
    kept.write(name, next);
  };
  return [edits, change];
}

type Team = NonNullable<FrameState["teams"]>[number];
const ownedOf = (teams: FrameState["teams"]): Team[] => (teams ?? []).filter((team) => team.my_role === "owner");

/** 選ぶ前に推すチーム。持ち主のチームが、1 人だけのチーム（ndf-home のチーム）を除いて 1 つのとき */
function suggestedTeam(owned: readonly Team[]): Team | undefined {
  const shared = owned.filter((team) => team.solo !== true);
  return shared.length === 1 ? shared[0] : undefined;
}

/** 案の変更に、人が直した名前と、選んだチームと移す先を当てる。案に書いてあるチームは使わない（P2） */
const editedEntries = (plan: Plan, { names, teams, moves }: Edits, owned: readonly Team[]): Entry[] =>
  entriesOf(plan).map((entry) => {
    const { change, index, state } = entry;
    if (state === "open" && change.kind === "secret_move") return { ...entry, moveTo: moves[index] };
    if (state !== "open" || change.kind !== "project_create") return entry;
    const { team_id: _, ...rest } = change;
    const team = owned.find(({ team_id }) => team_id === teams[index]) ?? suggestedTeam(owned);
    const picked = team === undefined ? {} : { team_id: team.team_id };
    return { ...entry, change: { ...rest, ...picked, name: names[index] ?? change.name }, names: { ...entry.names, team: team?.name ?? null } };
  });

/** 確かめるものをすべて読めた、シークレットを渡す変更の番号 */
function useReadShares(): readonly [ReadonlySet<number>, (index: number, isRead: boolean) => void] {
  const [read, setRead] = useState<ReadonlySet<number>>(new Set());
  const onRead = useCallback((index: number, isRead: boolean) => {
    setRead((before) => {
      if (before.has(index) === isRead) return before;
      const others = [...before].filter((other) => other !== index);
      return new Set(isRead ? [...others, index] : others);
    });
  }, []);
  return [read, onRead];
}

type OpenPlanProps = {
  plan: Plan;
  online: boolean;
  busy: boolean;
  linked: LinkedRepositories;
  kept: KeptDrafts;
  teams: FrameState["teams"];
  projectTeams: FrameState["projectTeams"];
  // プロジェクトを作るか、リポジトリを足すチームの、GitHub App の接続の欄
  connection: (need: TeamNeed) => ReactNode;
  // シークレットを移す先を選ぶ欄
  moveField: (field: MoveField) => ReactNode;
  // シークレットを別のプロジェクトへ渡す前に読むもの
  shareField: (field: ShareField) => ReactNode;
  // 移すかアーカイブするプロジェクトの、使えなくなるシークレットと渡し先
  lostSecrets: (projectId: string) => ReactNode;
  onConfirm: (chosen: readonly Pick<Entry, "index" | "change">[]) => void;
};

/** 確定を待つ案 1 つ。はじめはすべて選んであり、外した変更は確定しない。接続を待つプロジェクトの作成とリポジトリの追加は、そろうまで送らない */
function OpenPlan({ plan, online, busy, linked, kept, teams, projectTeams, connection, moveField, shareField, lostSecrets, onConfirm }: OpenPlanProps) {
  const { t } = useI18n();
  const [edits, setEdits] = useEdits(kept, plan.plan_id);
  const [readShares, onShareRead] = useReadShares();
  const owned = ownedOf(teams);
  const entries = editedEntries(plan, edits, owned);
  if (entries.length === 0) return <TransferPlan plan={plan} />;
  const selected = entries.filter(({ index, state }) => state === "open" && !edits.skipped.includes(index));
  const chosen = selected.filter((entry) => isReady(entry, linked, projectTeams, readShares)).map((entry) => ({ index: entry.index, change: sentChange(entry) }));
  const toggle = (index: number, on: boolean) => setEdits({ ...edits, skipped: on ? edits.skipped.filter((other) => other !== index) : [...edits.skipped, index] });
  return (
    <div data-plan="open">
      <p className="nd-note">{t("local.settingPlans.lead")}</p>
      {entries.map((entry) => {
        const { change, index } = entry;
        const isSelected = selected.includes(entry);
        return (
          <PlanChangeRow key={index} title={titleOf(t, entry)} kind={change.kind} state={entry.state} isSelected={isSelected} disabled={busy} onSelect={(on) => toggle(index, on)}>
            <ChangedValues entry={entry} />
            <LostNote entry={entry} />
            {entry.state === "open" && (change.kind === "project_transfer" || change.kind === "project_archive") ? lostSecrets(change.project_id) : null}
            <ReadersNote entry={entry} />
            <ReachNote entry={entry} />
            <SessionNote entry={entry} />
            <ShareNote entry={entry} field={shareField} onRead={onShareRead} />
            {isSelected ? <NameField change={change} saved={plan.changes[index]!.change} onChange={(name) => setEdits({ ...edits, names: { ...edits.names, [index]: name } })} /> : null}
            {isSelected && change.kind === "project_create" ? (
              <TeamField teamId={change.team_id} owned={teams === null ? null : owned} disabled={busy} onChange={(team) => setEdits({ ...edits, teams: { ...edits.teams, [index]: team } })} />
            ) : null}
            {isSelected && change.kind === "secret_move" ? moveField({ from: entry.before.account_group, to: entry.moveTo, disabled: busy, onChange: (to) => setEdits({ ...edits, moves: { ...edits.moves, [index]: to } }) }) : null}
          </PlanChangeRow>
        );
      })}
      {needsOf(selected, teams, projectTeams).map(connection)}
      <Button variant="primary" needsConnection={!online} disabled={busy || chosen.length === 0 || chosen.some(({ change }) => hasBlank(change))} onClick={() => onConfirm(chosen)}>
        {t("local.settingPlans.confirm", { count: chosen.length })}
      </Button>
    </div>
  );
}

/** 確定で送る変更。移す先は、案の行には無く、確定で送る変更だけが持つ */
function sentChange({ change, moveTo }: Entry): Change {
  if (change.kind === "project_create") return { ...change, name: change.name.trim() };
  if (change.kind !== "secret_move") return change;
  const moved = { ...change, account_group: moveTo };
  return moved;
}

/** 空にできない欄が空か */
const hasBlank = (change: Change): boolean => change.kind === "project_create" && change.name === "";

/** 人が直せるプロジェクトの名前の欄。ほかの値は、会話で頼み直すか、選ばない */
function NameField({ change, saved, onChange }: { change: Change; saved: PlanChange["change"]; onChange: (name: string) => void }) {
  const { t } = useI18n();
  if (change.kind !== "project_create") return null;
  return <TextField label={t("local.settingPlans.projectName")} value={change.name} maxLength={100} {...(saved.kind === "project_create" ? { saved: saved.name } : {})} onChange={onChange} />;
}

/** 本人が選ぶ、プロジェクトを作るチーム。選ぶまで確定に含めない。owned は持ち主のチームで、読めるまでは null */
function TeamField({ teamId, owned, disabled, onChange }: { teamId: string | undefined; owned: readonly Team[] | null; disabled: boolean; onChange: (teamId: string) => void }) {
  const { t } = useI18n();
  if (owned?.length === 0) return <p className="nd-note">{t("local.settingPlans.noTeam")}</p>;
  return (
    <SelectField
      label={t("local.settingPlans.team")}
      value={teamId ?? ""}
      disabled={disabled}
      options={[{ value: "", label: t("local.settingPlans.chooseTeam"), disabled: true }, ...(owned ?? []).map((team) => ({ value: team.team_id, label: team.name }))]}
      onChange={onChange}
    />
  );
}

type DescribedChange = Described["change"];
/** 見出しに入れる値。team・project・toProject・machine・session は対象の呼び名、before は変える前の値で、読めなければ unknown の文 */
type TitleWords = Record<"team" | "project" | "toProject" | "machine" | "session" | "unknown", string> & { readonly before: Values };

/** 変更の種類ごとの見出し。種類が増えたら、型の検査で足りないと分かる */
const TITLES: { readonly [K in DescribedChange["kind"]]: (t: I18n["t"], change: Extract<DescribedChange, { kind: K }>, words: TitleWords) => string } = {
  team_create: (t, { name }) => t("local.settingPlans.changes.team_create", { name }),
  team_rename: (t, { name }, { team }) => t("local.settingPlans.changes.team_rename", { team, name }),
  project_create(t, change, { team }) {
    const { name, primary_repository: repository, sub_repositories: others = [] } = change;
    if (change.team_id === undefined) return t("local.settingPlans.changes.project_create_unassigned", { name, repositories: repositoriesOf(change).join(" ") });
    return others.length === 0 ? t("local.settingPlans.changes.project_create", { team, name, repository }) : t("local.settingPlans.changes.project_create_with", { team, name, repository, others: others.join(" ") });
  },
  project_rename: (t, { name }, { project }) => t("local.settingPlans.changes.project_rename", { project, name }),
  account: (t) => t("local.settingPlans.changes.account"),
  project_transfer: (t, _, { project, team }) => t("local.settingPlans.changes.project_transfer", { project, team }),
  project_transfer_accept: (t, _, { project, team }) => t("local.settingPlans.changes.project_transfer_accept", { project, team }),
  project_archive: (t, _, { project }) => t("local.settingPlans.changes.project_archive", { project }),
  invitation_create: (t, { email, role }, { team }) => t("local.settingPlans.changes.invitation_create", { team, email, role: t(`settings.team.roles.${role}`) }),
  repository_add: (t, { github_repo: repository }, { project }) => t("local.settingPlans.changes.repository_add", { project, repository }),
  shared_document_place: (t, { github_repo: repository }, { project }) =>
    repository === null ? t("local.settingPlans.changes.shared_document_place_none", { project }) : t("local.settingPlans.changes.shared_document_place", { project, repository }),
  work_repository_create: (t, { github_repo: repository }, { team }) => t("local.settingPlans.changes.work_repository_create", { team, repository }),
  work_repository_update: (t, { github_repo: repository }, { project }) => t("local.settingPlans.changes.work_repository_update", { project, repository }),
  work_repository_delete: (t, _, { project }) => t("local.settingPlans.changes.work_repository_delete", { project }),
  account_delete: (t, _, { before, unknown }) => t("local.settingPlans.changes.account_delete", { name: String(before.display_name ?? unknown) }),
  team_delete: (t, _, { team }) => t("local.settingPlans.changes.team_delete", { team }),
  machine_delete: (t, { removal_kind }, { machine }) => t("local.settingPlans.changes.machine_delete", { machine, reason: t(`screens.me.machines.removalKinds.${removal_kind}`) }),
  secret_move: (t, _, { before, unknown }) => t("local.settingPlans.changes.secret_move", { name: String(before.name ?? unknown) }),
  secret_share: (t, { name }, { project, toProject }) => t("local.settingPlans.changes.secret_share", { name, project, to: toProject }),
  session_create: (t, { name, repository, branch }, { project, machine }) =>
    branch === undefined ? t("local.settingPlans.changes.session_create", { project, name, machine, repository }) : t("local.settingPlans.changes.session_create_branch", { project, name, machine, repository, branch }),
  session_delete: (t, _, { session, machine }) => t("local.settingPlans.changes.session_delete", { session, machine }),
  secret_entry: (t, { name }) => t("local.settingPlans.changes.secret_entry_held", { name }),
  secret_update: (t, { name }) => t("local.settingPlans.changes.secret_update", { name }),
  secret_delete: (t, { name }) => t("local.settingPlans.changes.secret_delete", { name }),
  repository_remove: (t, { github_repo: repository }, { project }) => t("local.settingPlans.changes.repository_remove", { project, repository }),
  repository_documents: (t, { github_repo: repository }, { project }) => t("local.settingPlans.changes.repository_documents", { project, repository }),
  seat_update: (t, { role }, { team, before, unknown }) => t("local.settingPlans.changes.seat_update", { team, name: String(before.display_name ?? unknown), role: t(`settings.team.roles.${role}`) }),
  seat_delete: (t, _, { team, before, unknown }) => t("local.settingPlans.changes.seat_delete", { team, name: String(before.display_name ?? unknown) }),
  cloud_federation: (t, _, { project }) => t("local.settingPlans.changes.cloud_federation", { project }),
};

export function titleOf(t: I18n["t"], { change, names, before }: Described): string {
  const unknown = t("local.settingPlans.unknown");
  const words: TitleWords = { team: names.team ?? unknown, project: names.project ?? unknown, toProject: names.to_project ?? unknown, machine: names.machine ?? unknown, session: names.session ?? unknown, unknown, before };
  // 引いた関数の受ける種類は、引いた鍵と同じである。型の検査はその対応を追えない
  const title = TITLES[change.kind] as (t: I18n["t"], change: DescribedChange, words: TitleWords) => string;
  return title(t, change, words);
}

/** 確定すると戻せない変更と、失うもの */
const LOST_KEYS = {
  project_archive: "local.settingPlans.lost.project_archive",
  work_repository_update: "local.settingPlans.lost.work_repository_update",
  work_repository_delete: "local.settingPlans.lost.work_repository_delete",
  account_delete: "local.settingPlans.lost.account_delete",
  team_delete: "local.settingPlans.lost.team_delete",
  machine_delete: "local.settingPlans.lost.machine_delete",
  session_delete: "local.settingPlans.lost.session_delete",
  secret_delete: "local.settingPlans.lost.secret_delete",
} as const satisfies Partial<Record<Change["kind"], MessageKey>>;

/** 確定の前に読む、失うものと、元に戻せないこと。戻せる変更には出さない */
function LostNote({ entry: { change, before, state } }: { entry: Entry }) {
  const { t } = useI18n();
  if (state !== "open" || !(change.kind in LOST_KEYS)) return null;
  return (
    <div className="nd-danger" data-part="lost">
      <p>{t(LOST_KEYS[change.kind as keyof typeof LOST_KEYS])}</p>
      {change.kind !== "session_delete" ? null : before.unsaved == null ? (
        <p>{t("local.settingPlans.lost.unsavedKept")}</p>
      ) : (
        <p>
          {t("local.settingPlans.lost.unsaved")} <UnsavedCounts unsaved={before.unsaved} />
        </p>
      )}
    </div>
  );
}

/** 確定の前に読む、足すリポジトリを読めるようになる人 */
function ReadersNote({ entry: { change, names, state } }: { entry: Entry }) {
  const { t } = useI18n();
  if (state !== "open" || change.kind !== "repository_add") return null;
  return <p className="nd-note">{t("local.settingPlans.readers", { project: names.project ?? t("local.settingPlans.unknown"), repository: change.github_repo })}</p>;
}

/** 確定の前に読む、始めたセッションへ送る文の全文と、渡るもの */
function SessionNote({ entry: { change, state } }: { entry: Entry }) {
  const { t } = useI18n();
  if (state !== "open" || change.kind !== "session_create") return null;
  return (
    <div data-part="first-message">
      <p className="nd-note">{t("local.settingPlans.firstMessage")}</p>
      <p className="nd-setting-message">{change.first_message}</p>
      <p className="nd-note">{t("local.settingPlans.sessionNote")}</p>
    </div>
  );
}

/** 確定の前に読む、渡すシークレットと、渡し先で使える人と、渡るとどうなるか */
function ShareNote({ entry: { change, before, names, state, index }, field, onRead }: { entry: Entry; field: OpenPlanProps["shareField"]; onRead: (index: number, isRead: boolean) => void }) {
  const { t } = useI18n();
  const onShown = useCallback((isRead: boolean) => onRead(index, isRead), [index, onRead]);
  const { secret_id: secretId, to_team_id: toTeamId } = before;
  if (state !== "open" || change.kind !== "secret_share") return null;
  // 渡し先を 1 つに決められなかったか、本人に見えない案。AI には伝わっていないので、ここで知らせる。読めたことにせず、確定させない
  if (secretId === undefined || toTeamId === undefined)
    return (
      <p role="alert" data-part="share-unresolved">
        {t("local.settingPlans.share.unresolved")}
      </p>
    );
  const unknown = t("local.settingPlans.unknown");
  return field({ target: { secretId, projectId: change.project_id, toTeamId, from: names.project ?? unknown, to: names.to_project ?? unknown, team: names.team ?? unknown }, onRead: onShown });
}

/** アカウントの設定 1 つの値を、フロントに出す文にする */
export function accountValueText({ t, locale }: Pick<I18n, "t" | "locale">, key: "display_name" | "locale" | "conversation_language" | "time_zone" | "color_theme", value: unknown): string {
  if (key === "color_theme") return t(`screens.me.theme.names.${value as ColorTheme}`);
  if (key === "locale" || key === "conversation_language") return new Intl.DisplayNames([locale], { type: "language", fallback: "code" }).of(String(value)) ?? String(value);
  return String(value);
}

/** 変える前の値と変えた後の値。名前の変更と作るものは、見出しの文で分かる */
function valueLinesOf(i18n: I18n, { change, before }: Described): ValueLine[] {
  const { t } = i18n;
  if (change.kind === "account") {
    return (["display_name", "locale", "conversation_language", "time_zone", "color_theme"] as const).flatMap((key) =>
      change[key] === undefined ? [] : [{ label: t(`fields.users_update.${key}.label`), before: accountValueText(i18n, key, before[key]), after: accountValueText(i18n, key, change[key]) }],
    );
  }
  if (change.kind === "shared_document_place" || change.kind === "work_repository_update" || change.kind === "work_repository_delete") {
    const show = (value: unknown): string => (value == null ? t("local.settingPlans.none") : String(value));
    return [{ label: t("local.settingPlans.repository"), before: show(before.github_repo), after: show("github_repo" in change ? change.github_repo : null) }];
  }
  const own = ownProjectSettingChange.safeParse(change);
  return own.success ? ownValueLines(t, own.data, before) : [];
}

type PlanChangeRowProps = { title: string; kind: PlanChange["change"]["kind"]; state: PlanChange["state"]; isSelected: boolean; disabled: boolean; onSelect: (on: boolean) => void; children: ReactNode };

/** 案の変更 1 つの行。まだ変えていないものは選べ、変えたものには印を付ける */
export function PlanChangeRow({ title, kind, state, isSelected, disabled, onSelect, children }: PlanChangeRowProps) {
  return (
    <div role="group" aria-label={title} className="nd-setting-change" data-change={kind} data-state={state}>
      {state === "open" ? (
        <label>
          <input type="checkbox" checked={isSelected} disabled={disabled} onChange={(event) => onSelect(event.target.checked)} />
          <span>{title}</span>
        </label>
      ) : (
        <p>
          {title} <StatusBadge tone="done" labelKey="local.settingPlans.applied" />
        </p>
      )}
      {children}
    </div>
  );
}

export function ChangedValues({ entry }: { entry: Described }) {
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

/** PC から転送の案。登録先の置き場ごとに、読んで確定するページを開く */
function TransferPlan({ plan }: { plan: Plan }) {
  const { t } = useI18n();
  const targets = plan.changes.flatMap(({ change }) => (change.kind === "secret_transfer" ? change.entries : []));
  const teamIds = [...new Set(targets.flatMap(({ team_id }) => (team_id === null ? [] : [team_id])))];
  return (
    <div data-plan="transfer">
      <p>{t("local.settingPlans.transfer", { count: targets.length })}</p>
      {targets.some(({ holder }) => holder === "user") ? (
        <Link className="nd-link-block" to={`${routePath("R14")}?item=secrets`}>
          {t("local.settingPlans.transferOpen")}
        </Link>
      ) : null}
      {teamIds.map((teamId) => (
        <Link key={teamId} className="nd-link-block" to={`${generatePath(routePath("R9"), { teamId })}?item=secrets`}>
          {t("local.settingPlans.transferOpenTeam")}
        </Link>
      ))}
    </div>
  );
}
