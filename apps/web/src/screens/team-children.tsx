import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { childNickname } from "@nd-factory/contracts/rows/teams";
import { CHILD_CONSENT_VERSION, GUARDIAN_PROMISE_VERSION, type KidsStage, kidsStage } from "@nd-factory/contracts/values";
import { schoolGradeOf, stageFitsGrade, stageOfGrade } from "@nd-factory/core/kanji/school-grade";
import { type ReactNode, useId, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { type ReadSpec, useScreenRead } from "./shared/read.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog, ListState, rowsOf } from "./shared/settings-parts.tsx";

// 設定の「チーム」（R9）の「チャイルドモード」と「子ども」（docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」「子どもを足す」）。
// フィーチャートグル guide.kids_mode が On のときに、チームの持ち主にだけ出す

type Team = Extract<ResultOf<Extract<(typeof OPERATIONS)[number], { name: "teams.get" }>>, { ok: true }>["item"];
type Child = ListRow<"children.list">;
type Place = { client: RouteClient<"R9">; io: ScreenIo; returnTo: string };
type SectionProps = Place & { team: Team };

const childrenSpec = (teamId: string, returnTo: string, removed: boolean): ReadSpec<"R9", Child[]> => ({
  reads: [{ op: "children.list", item: { team_id: teamId, ...(removed ? { removed: true } : {}) }, pages: "all" }],
  offline: "unreadable",
  returnTo,
  select: (parts) => (parts["children.list"] ?? []) as Child[],
});

function useChildren({ client, io, returnTo, team }: SectionProps, removed: boolean) {
  const teamId = team.team_id;
  return rowsOf(useScreenRead(useMemo(() => childrenSpec(teamId, returnTo, removed), [teamId, returnTo, removed]), client, io));
}

const useTeamAction = ({ client, io, returnTo }: Place) => useSettingsAction(client, io, { returnTo, failed: "screens.team.states.failed" });

// ---- チャイルドモードを許す ----

// 見守る人の約束。文を変えたら GUARDIAN_PROMISE_VERSION を上げる
const PROMISES: readonly MessageKey[] = ["settings.team.childMode.promise.register", "settings.team.childMode.promise.watch", "settings.team.childMode.promise.send", "settings.team.childMode.promise.personal"];

type SwitchProps = SectionProps & { action: SettingsAction };

// 許すと決める前に、約束を 1 つのカードで読ませる。同意を押すまでは On にしない
function AllowChildMode({ io, team, action }: SwitchProps) {
  const { t } = useI18n();
  const title = useId();
  const [reading, setReading] = useState(false);
  const online = io.online();
  const agree = () => action.run("team_child_modes.update", { child_mode: true, promise_version: GUARDIAN_PROMISE_VERSION }, { ids: { team_id: team.team_id }, check: { version: team.version } }, "settings.team.childMode.allowed");
  return (
    <>
      <label>
        <input type="checkbox" checked={false} disabled={!online || action.busy} onChange={() => setReading(!reading)} />
        {t("settings.team.childMode.allow")}
      </label>
      {reading ? (
        <section className="nd-child-promise" aria-labelledby={title} data-part="promise">
          <h3 id={title}>{t("settings.team.childMode.promise.title")}</h3>
          <ol>
            {PROMISES.map((key) => (
              <li key={key}>{t(key)}</li>
            ))}
          </ol>
          <Button variant="primary" needsConnection={!online} disabled={action.busy} onClick={agree}>
            {t("settings.team.childMode.promise.agree")}
          </Button>
        </section>
      ) : null}
    </>
  );
}

// やめる。子どもがいる間は押せなくし、先にすることを書く。一覧を読めていないときに押しても、API が同じ理由で断る。
// もう一度許せば戻せるので、確認を出さない
function StopChildMode(props: SwitchProps) {
  const { io, team, action } = props;
  const { t } = useI18n();
  const children = useChildren(props, false);
  const blocked = Array.isArray(children) && children.length > 0;
  const stop = () => action.run("team_child_modes.update", { child_mode: false }, { ids: { team_id: team.team_id }, check: { version: team.version } }, "settings.team.childMode.stopped");
  return (
    <>
      <label>
        <input type="checkbox" checked disabled={!io.online() || action.busy || blocked} onChange={stop} />
        {t("settings.team.childMode.allow")}
      </label>
      {blocked ? (
        <p className="nd-note" role="note" data-part="has-children">
          {t("settings.team.childMode.hasChildren")}
        </p>
      ) : null}
    </>
  );
}

export function ChildModeSection(props: SectionProps) {
  const { t } = useI18n();
  const action = useTeamAction(props);
  const Switch = props.team.child_mode === true ? StopChildMode : AllowChildMode;
  return (
    <section aria-label={t("settings.team.childMode.title")} data-section="child-mode">
      <p className="nd-note">{t("settings.team.childMode.lead")}</p>
      <Switch {...props} action={action} />
      <ActionNotes action={action} online={props.io.online()} part="child-mode-note" />
      <AskDialog action={action} />
    </section>
  );
}

// ---- 子ども ----

const STAGE_KEYS: Record<KidsStage, MessageKey> = {
  g2: "settings.team.children.stages.g2",
  g3: "settings.team.children.stages.g3",
  g4: "settings.team.children.stages.g4",
  g5: "settings.team.children.stages.g5",
  g6: "settings.team.children.stages.g6",
  junior_first: "settings.team.children.stages.junior_first",
  junior_familiar: "settings.team.children.stages.junior_familiar",
};

const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);

// 選べる生まれた年。対象の学年になる月が 1 つでもある年を、新しい順に並べる。直すときは、今の値も残す
function birthYears(now: Date, current: number | undefined): number[] {
  const thisYear = now.getUTCFullYear();
  const target = Array.from({ length: 20 }, (_, i) => thisYear - i).filter((year) => MONTHS.some((month) => schoolGradeOf({ year, month }, now) !== null));
  return current === undefined || target.includes(current) ? target : [...target, current].toSorted((a, b) => b - a);
}

// 子どもの欄の値。段は、生まれた年と月を選ぶと学年から決まる値になり、1 つ上か下へ変えられる
function useProfile(io: ScreenIo, child: Child | null) {
  const [now] = useState(() => new Date(io.clock.epochMs()));
  const [nickname, setNickname] = useState(child?.nickname ?? "");
  const [birth, setBirth] = useState({ year: String(child?.birth_year ?? ""), month: String(child?.birth_month ?? "") });
  const [chosen, setChosen] = useState<KidsStage | null>(child?.stage ?? null);
  const [fixed, setFixed] = useState(child?.stage_fixed ?? false);
  const born = birth.year !== "" && birth.month !== "";
  const grade = born ? schoolGradeOf({ year: Number(birth.year), month: Number(birth.month) }, now) : null;
  const stage = chosen ?? (grade === null ? null : stageOfGrade(grade));
  const name = nickname.trim();
  return {
    now,
    nickname,
    setNickname,
    birth,
    // 学年が変わるので、段を選び直す
    setBirth: (next: Partial<typeof birth>) => {
      setBirth({ ...birth, ...next });
      setChosen(null);
    },
    stage,
    stages: kidsStage.options.filter((s) => s === chosen || (grade !== null && stageFitsGrade(s, grade))),
    setStage: (value: string) => setChosen(kidsStage.parse(value)),
    fixed,
    setFixed,
    born,
    outOfRange: born && grade === null && stage === null,
    nameOk: childNickname.safeParse(name).success,
    // 対象の外の学年では段が決まらない。足すときは段を省き、直すときは今の段のまま送って、API に理由を返させる
    values: { nickname: name, birth_year: Number(birth.year), birth_month: Number(birth.month), stage: stage ?? child?.stage, stage_fixed: fixed },
  };
}

type ProfileFormProps = { profile: ReturnType<typeof useProfile>; child: Child | null; action: SettingsAction; online: boolean; ready: boolean; submitKey: MessageKey; onSubmit: () => void; children?: ReactNode; cancel?: ReactNode };

function ProfileForm({ profile, child, action, online, ready, submitKey, onSubmit, children, cancel }: ProfileFormProps) {
  const { t } = useI18n();
  const [checked, setChecked] = useState(false);
  const choose = { value: "", label: t("settings.team.children.choose"), disabled: true };
  const submit = () => {
    setChecked(!profile.nameOk);
    if (profile.nameOk) onSubmit();
  };
  return (
    <>
      <TextField label={t("settings.team.children.nickname")} value={profile.nickname} onChange={profile.setNickname} saved={child?.nickname ?? ""} {...(checked && !profile.nameOk ? { errorKey: "settings.team.children.nicknameInvalid" as const } : {})} />
      <p className="nd-note" data-part="nickname-note">
        {t("settings.team.children.nicknameNote")}
      </p>
      <div className="nd-field-row">
        <SelectField
          label={t("settings.team.children.birthYear")}
          value={profile.birth.year}
          options={[choose, ...birthYears(profile.now, child?.birth_year).map((year) => ({ value: String(year), label: t("settings.team.children.year", { year }) }))]}
          onChange={(year) => profile.setBirth({ year })}
        />
        <SelectField
          label={t("settings.team.children.birthMonth")}
          value={profile.birth.month}
          options={[choose, ...MONTHS.map((month) => ({ value: String(month), label: t("settings.team.children.month", { month }) }))]}
          onChange={(month) => profile.setBirth({ month })}
        />
      </div>
      <p className="nd-note">{t("settings.team.children.birthNote")}</p>
      {profile.outOfRange ? (
        <p className="nd-note" role="status" data-part="out-of-range">
          {t(reasonKey("child_grade_out_of_range"))}
        </p>
      ) : null}
      {profile.stage === null ? null : (
        <SelectField label={t("settings.team.children.stage")} value={profile.stage} options={profile.stages.map((stage) => ({ value: stage, label: t(STAGE_KEYS[stage]) }))} onChange={profile.setStage} />
      )}
      <label>
        <input type="checkbox" checked={profile.fixed} onChange={(event) => profile.setFixed(event.target.checked)} />
        {t("settings.team.children.stageFixed")}
      </label>
      {children}
      <p className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={action.busy || !profile.born || !ready} onClick={submit}>
          {t(submitKey)}
        </Button>
        {cancel}
      </p>
    </>
  );
}

// 同意は初めから選んでおかず、見守る人に選ばせる。保護者でないときは、保護者の同意を得たことを選ぶ。文を変えたら CHILD_CONSENT_VERSION を上げる
const CONSENTS = {
  guardian: { label: "settings.team.children.consentGuardian", item: { is_guardian: true } },
  obtained: { label: "settings.team.children.consentObtained", item: { is_guardian: false, guardian_consent: true } },
} as const;
const CONSENT_KINDS = ["guardian", "obtained"] as const;

function AddFields({ io, team, action, onAdded }: { io: ScreenIo; team: Team; action: SettingsAction; onAdded: () => void }) {
  const { t } = useI18n();
  const group = useId();
  const profile = useProfile(io, null);
  const [consent, setConsent] = useState<(typeof CONSENT_KINDS)[number] | null>(null);
  const add = () => {
    if (consent === null) return;
    action.run("children.create", { ...profile.values, ...CONSENTS[consent].item, consent_version: CHILD_CONSENT_VERSION }, { ids: { team_id: team.team_id } }, "settings.team.children.added", onAdded);
  };
  return (
    <ProfileForm profile={profile} child={null} action={action} online={io.online()} ready={consent !== null} submitKey="settings.team.children.add" onSubmit={add}>
      <fieldset className="nd-field" data-part="consent">
        <legend>{t("settings.team.children.consent")}</legend>
        {CONSENT_KINDS.map((kind) => (
          <label key={kind}>
            <input type="radio" name={group} checked={consent === kind} onChange={() => setConsent(kind)} />
            {t(CONSENTS[kind].label)}
          </label>
        ))}
      </fieldset>
      {profile.born && consent !== null ? null : (
        <p className="nd-note" data-part="add-needed">
          {t("settings.team.children.needed")}
        </p>
      )}
    </ProfileForm>
  );
}

function AddChild(props: SectionProps) {
  const { io, team } = props;
  const { t } = useI18n();
  const action = useTeamAction(props);
  // 追加できたら、次の子どものために欄を新しくする
  const [added, setAdded] = useState(0);
  return (
    <div data-part="add-child">
      <h3>{t("settings.team.children.addTitle")}</h3>
      <AddFields key={added} io={io} team={team} action={action} onAdded={() => setAdded((n) => n + 1)} />
      <ActionNotes action={action} online={io.online()} part="add-note" />
      <AskDialog action={action} />
    </div>
  );
}

type RowActionProps = { io: ScreenIo; team: Team; child: Child; action: SettingsAction };
const childTarget = (team: Team, child: Child) => ({ ids: { team_id: team.team_id, user_id: child.user_id }, check: { version: child.version } });

function EditChild({ io, team, child, action, onClose }: RowActionProps & { onClose: () => void }) {
  const { t } = useI18n();
  const online = io.online();
  const profile = useProfile(io, child);
  const save = () => action.run("children.update", profile.values, childTarget(team, child), "settings.team.children.saved", onClose);
  return (
    <div data-part="edit-child">
      <h3>{t("settings.team.children.editTitle", { name: child.nickname })}</h3>
      <ProfileForm profile={profile} child={child} action={action} online={online} ready submitKey="settings.team.children.save" onSubmit={save} cancel={<Button onClick={onClose}>{t("settings.team.children.cancel")}</Button>} />
      <ActionNotes action={action} online={online} part="children-note" />
    </div>
  );
}

function ChildSummary({ child }: { child: Child }) {
  const { t } = useI18n();
  return (
    <>
      <strong>{child.nickname}</strong>
      <span className="nd-note">{t(STAGE_KEYS[child.stage])}</span>
      {child.stage_fixed ? <span className="nd-note">{t("settings.team.children.fixed")}</span> : null}
      <span className="nd-note">{t("settings.team.children.born", { year: child.birth_year, month: child.birth_month })}</span>
    </>
  );
}

// 削除は 30 日の間は戻せるので、確認を出さずにすぐ行う
export function ChildrenSection(props: SectionProps) {
  const { io, team } = props;
  const { t } = useI18n();
  const online = io.online();
  const action = useTeamAction(props);
  const children = useChildren(props, false);
  const removed = useChildren(props, true);
  const [editing, setEditing] = useState<string | null>(null);
  const isEditing = Array.isArray(children) && children.some((child) => child.user_id === editing);
  const remove = (child: Child) => action.run("children.delete", {}, childTarget(team, child), "settings.team.children.removed");
  const restore = (child: Child) => action.run("children.restore", {}, childTarget(team, child), "settings.team.children.restored");
  return (
    <section aria-label={t("settings.team.children.title")} data-section="children">
      <ListState rows={children} emptyKey="settings.team.children.none" unreadKey="screens.team.items.unread">
        {Array.isArray(children) &&
          children.map((child) =>
            child.user_id === editing ? (
              <li key={child.user_id} data-child={child.user_id}>
                <EditChild io={io} team={team} child={child} action={action} onClose={() => setEditing(null)} />
              </li>
            ) : (
              <li key={child.user_id} className="nd-queue-row" data-child={child.user_id}>
                <ChildSummary child={child} />
                <Button disabled={action.busy} onClick={() => setEditing(child.user_id)}>
                  {t("settings.team.children.edit")}
                </Button>
                <Button needsConnection={!online} disabled={action.busy} onClick={() => remove(child)}>
                  {t("settings.team.children.remove")}
                </Button>
              </li>
            ),
          )}
      </ListState>
      {isEditing ? null : <ActionNotes action={action} online={online} part="children-note" />}
      <AskDialog action={action} />
      {Array.isArray(removed) && removed.length > 0 ? (
        <div data-part="removed-children">
          <h3>{t("settings.team.children.removedTitle")}</h3>
          <ul className="nd-queue">
            {removed.map((child) => (
              <li key={child.user_id} className="nd-queue-row" data-removed-child={child.user_id}>
                <ChildSummary child={child} />
                {child.restore_until === undefined ? null : (
                  <span className="nd-note">
                    {t("settings.team.children.restoreUntil")} <TimeText iso={child.restore_until} mode="absolute" />
                  </span>
                )}
                <Button needsConnection={!online} disabled={action.busy} onClick={() => restore(child)}>
                  {t("settings.team.children.restore")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <AddChild {...props} />
    </section>
  );
}
