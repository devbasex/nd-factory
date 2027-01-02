import type { AccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import type { SecretEntryChange, SecretEntryPlace } from "@nd-factory/contracts/rows/local/setting-proposals";
import { toolIdOf } from "@nd-factory/contracts/secret-tools";
import { type ReactNode, useContext, useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { FailureSteps } from "../../ui/failure-steps.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { DELIVERY_KEYS, registeredTool, RiskNote, type Secret, type SecretHolder, SsoField, ssoErrors, type SsoValues, takesSso, tooLongValue, ValueField, viewersOf } from "../secret-parts.tsx";
import { ToolGuide } from "../secret-tools.tsx";
import type { AccountGroup } from "../shared/account-groups.ts";
import { projectNameOf } from "../shared/decision.tsx";
import type { FieldErrors } from "../shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog, errorsOf } from "../shared/settings-parts.tsx";
import type { KeptDrafts } from "./kept-draft.ts";
import { OutdatedNote, type CheckTarget, checkTargetOf, SecretCheckResult } from "./secret-check.tsx";
import { SessionFeedContext } from "./session-feed.ts";
import { useSessionName } from "./session-nav.tsx";

// シークレットの入力のカード（docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」）。AI が書いた、値の無い案（種類 secret_entry）を
// 会話の末尾に出し、本人が入れた値をフロントから直に登録する。案の確定には、登録したシークレットの ID だけを送る。
// 登録の後に、渡すプロジェクトの動いているセッションへ渡し、接続の確認を頼む（secret-check.tsx）
// 値は部品の状態にだけ持ち、送ったら結果を待たずに消す。書きかけの置き場（kept）には、名前などの直した所だけを置く

type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Entry = Omit<PlanChange, "change"> & { readonly index: number; readonly change: SecretEntryChange };

/** 本人が値を入れて登録する変更か。預けた値（held）を使うものは、値を入れないので入力のカードに出さない */
const isEntered = (change: PlanChange["change"]): change is SecretEntryChange => change.kind === "secret_entry" && change.held === undefined;
/** 案のうち、入力のカードに出す変更 */
const secretEntriesOf = (plan: Plan): Entry[] => plan.changes.flatMap((entry, index) => (isEntered(entry.change) ? [{ ...entry, change: entry.change, index }] : []));
/** 案の行にある名前。登録した後は、確定した名前 */
function plannedName(plan: Plan, index: number): string {
  const change = plan.changes[index]?.change;
  return change?.kind === "secret_entry" ? change.name : "";
}
/** 入力のカードを持つ案か */
export const hasSecretEntry = (plan: Plan): boolean => secretEntriesOf(plan).length > 0;
/** 入力のカードに、まだ登録していない値があるか */
export const hasOpenSecretEntry = (plan: Plan): boolean => secretEntriesOf(plan).some(({ state }) => state === "open");

type Value = { readonly text: string; readonly sso: SsoValues };
const NO_VALUE: Value = { text: "", sso: { start_url: "", region: "" } };

/** 人が直した所。値は入れない。holder は選び直した登録先の種類、group は 2 つ以上の人が選んだアカウントグループ */
type Edits = { readonly names: Readonly<Record<number, string>>; readonly holder: SecretEntryPlace["holder"] | null; readonly delivery: Secret["delivery"] | null; readonly closed: boolean; readonly group: AccountGroupRef | null };
const NO_EDITS: Edits = { names: {}, holder: null, delivery: null, closed: false, group: null };

/** 登録したシークレットを使うプロジェクト */
const projectIdsOf = (place: SecretEntryPlace): readonly string[] => (place.holder === "project" ? [place.project_id] : place.project_ids);

/** 選べる登録先。案の登録先と、自分と、使うプロジェクトが 1 つならそのプロジェクト */
function placesFor(planned: SecretEntryPlace): SecretEntryPlace[] {
  const projectIds = planned.holder === "project" ? [planned.project_id] : planned.project_ids;
  const [only] = projectIds;
  const others: SecretEntryPlace[] = [{ holder: "user", project_ids: projectIds }, ...(only !== undefined && projectIds.length === 1 ? [{ holder: "project" as const, project_id: only }] : [])];
  return [planned, ...others.filter(({ holder }) => holder !== planned.holder)];
}

/** シークレットの操作で、置き場を指す項目 */
function holderOf(place: SecretEntryPlace): SecretHolder {
  if (place.holder === "user") return { holder: "user" };
  return place.holder === "project" ? { holder: "project", project_id: place.project_id } : { holder: "team", team_id: place.team_id };
}

export function placeLabel({ t }: Pick<I18n, "t">, frame: FrameState, place: SecretEntryPlace): string {
  if (place.holder === "user") return t("local.secretEntry.places.user");
  if (place.holder === "project") return t("local.secretEntry.places.project", { name: projectNameOf(frame, place.project_id) });
  return t("local.secretEntry.places.team", { name: frame.teams?.find(({ team_id }) => team_id === place.team_id)?.name ?? place.team_id });
}

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "local.secretEntry.nameTaken" : reasonKey(reason));

/** 送る 1 件。existing は、同じ名前で登録済みの行。group は入れるアカウントグループで、1 つだけの人には無い。value が null なら、登録済みの値のまま使う。state が open でなければ案は確定済みで、値だけを入れ替える */
type Sending = { readonly index: number; readonly state: PlanChange["state"]; readonly change: SecretEntryChange; readonly existing: Secret | undefined; readonly group: AccountGroupRef | undefined; readonly value: string | SsoValues | null };

type Props = { client: RouteClient<"R17">; io: ScreenIo; frame: FrameState; plan: Plan; kept: KeptDrafts; returnTo: string };

/** 人の入力。直した所だけを置き場（kept）に残し、値と欄の理由は部品の状態にだけ持つ */
function useEntryInput(plan: Plan, kept: KeptDrafts) {
  const keptName = `secret-entry:${plan.plan_id}`;
  const [edits, setEdits] = useState<Edits>(() => ({ ...NO_EDITS, ...(kept.read(keptName) as Partial<Edits> | null) }));
  const [values, setValues] = useState<Readonly<Record<number, Value>>>({});
  const [errors, setErrors] = useState<Readonly<Record<number, FieldErrors>>>({});
  // 登録した後に、値を入れ直しているか
  const [reentering, setReentering] = useState(false);
  const edit = (next: Partial<Edits>) => {
    setEdits({ ...edits, ...next });
    kept.write(keptName, { ...edits, ...next });
  };
  const write = (index: number, next: Partial<Value>) => setValues((before) => ({ ...before, [index]: { ...(before[index] ?? NO_VALUE), ...next } }));
  // 端末の中で読み、名前もパスも送らない。上限を超えるファイルは読まない
  const readFile = async (index: number, file: File | undefined) => {
    if (file === undefined) return;
    const isTooLarge = file.size > SECRET_VALUE_MAX_BYTES;
    const wrong: FieldErrors = isTooLarge ? { value: "fields.secrets_create.value.tooLong" } : {};
    setErrors((before) => ({ ...before, [index]: wrong }));
    if (!isTooLarge) write(index, { text: await file.text() });
  };
  /** 入れた値を消し、入れ直しをやめる */
  const clear = () => {
    setValues({});
    setReentering(false);
  };
  return { edits, edit, values, write, readFile, clear, errors, setErrors, reentering, reenter: () => setReentering(true) };
}
type EntryInput = ReturnType<typeof useEntryInput>;

/** 登録先に入っているシークレットと、本人のアカウントグループ。グループは、読めていなければ null */
type CardRead = { readonly secrets: readonly Secret[]; readonly groups: readonly AccountGroup[] | null };
const NOT_READ: CardRead = { secrets: [], groups: null };

/** カードのすべての変更に同じく当てるもの */
type Common = { readonly place: SecretEntryPlace; readonly delivery: Secret["delivery"]; readonly purpose: string | undefined };

/** カードの題・ツール・選べる登録先と、すべての変更に当てるもの。1 つの案のカードは、ツール・登録先・渡すときが同じ（API が案を受けるときに確かめる） */
function outlineOf(planned: SecretEntryChange, edits: Edits, locale: I18n["locale"]) {
  const tool = registeredTool(planned.tool ?? null);
  const places = placesFor(planned.place);
  const common: Common = {
    place: places.find(({ holder }) => holder === edits.holder) ?? planned.place,
    delivery: edits.delivery ?? planned.delivery,
    // 用途が案に無ければ、登録のページと同じく、ツールの一覧の文を入れる
    purpose: planned.description ?? tool?.description[locale],
  };
  return { title: tool?.name[locale] ?? planned.name, tool, places, common };
}

/** このカードで登録済みの行。アカウントグループが 2 つ以上か、読めていなければ、選んだものの中だけを見る。選んだものが分からない登録済みの変更は、同じ名前が 1 つのときだけ決める */
export function existingOf(secrets: readonly Secret[], name: string, groups: CardRead["groups"], group: AccountGroupRef | null, isOpen: boolean): Secret | undefined {
  const named = secrets.filter((secret) => secret.name === name);
  if (groups !== null && groups.length < 2) return named[0];
  if (group === null) return !isOpen && named.length === 1 ? named[0] : undefined;
  return named.find(({ account_group }) => account_group === group);
}

/** カードに並べる 1 件。人が直した所を当てた変更と、同じ名前で登録済みの行と、入れた値 */
function rowOf(entry: Entry, { place, delivery, purpose }: Common, { edits, values }: Pick<EntryInput, "edits" | "values">, { secrets, groups }: CardRead) {
  const { index, change: planned } = entry;
  const description = planned.description ?? purpose;
  const change: SecretEntryChange = { ...planned, place, delivery, name: (edits.names[index] ?? planned.name).trim(), ...(description === undefined ? {} : { description }) };
  const existing = existingOf(secrets, change.name, groups, edits.group, entry.state === "open");
  const kind = existing?.kind ?? change.secret_kind;
  const { text, sso } = values[index] ?? NO_VALUE;
  const bySso = takesSso(change.name, kind);
  const written = bySso ? { start_url: sso.start_url.trim(), region: sso.region.trim() } : text;
  const isBlank = typeof written === "string" ? written === "" : written.start_url === "" && written.region === "";
  return { ...entry, change, existing, kind, bySso, text, sso, written, isBlank };
}
type Row = ReturnType<typeof rowOf>;

/** 相手のセッションに、まだ渡していないもの */
const missingIn = (session: CheckTarget["session"], secretIds: readonly string[]) => (session === null ? [] : secretIds.filter((id) => session.secret_ids?.includes(id) !== true));

/** 渡していないものを渡してから、確認を頼む。secretIds はカードのすべてのシークレットで、先頭のもので頼む */
function startCheck(action: SettingsAction, plan: Plan, { projectId, session }: CheckTarget, secretIds: readonly string[]): void {
  const notify = { machine_id: plan.machine_id, session_id: plan.session_id };
  const request = () => action.run("secret_checks.create", { project_id: projectId, secret_id: secretIds[0], notify }, { ids: {} }, "local.secretEntry.check.requested");
  const missing = missingIn(session, secretIds);
  if (session === null || missing.length === 0) return request();
  return action.run("session_secrets.give", { secret_ids: missing }, { ids: { machine_id: session.machine_id, session_id: session.session_id } }, "local.give.sent", request);
}

/** 1 件ずつ、登録が確定してから案を確定し、次を送る。断られたら止まり、残りはカードに残る。sent は、送り終えた変更の番号ごとのシークレットの ID */
function sendEntries(action: SettingsAction, plan: Plan, [first, ...rest]: readonly Sending[], onAll?: (sent: ReadonlyMap<number, string>) => void, sent: ReadonlyMap<number, string> = new Map()): void {
  if (first === undefined) return onAll?.(sent);
  const { index, state, change, existing, group, value } = first;
  const apply = (secretId: string) => {
    const next = () => sendEntries(action, plan, rest, onAll, new Map(sent).set(index, secretId));
    if (state !== "open") return next();
    return action.run("setting_plans.apply", { index, change: { ...change, secret_id: secretId } }, { ids: { plan_id: plan.plan_id } }, "local.secretEntry.registered", next);
  };
  const registered = (item: Record<string, unknown>) => apply(String(item["secret_id"]));
  if (value === null) return existing === undefined ? undefined : apply(existing.secret_id);
  const holder = holderOf(change.place);
  if (existing !== undefined) return action.run("secrets.update", { value }, { ids: { ...holder, secret_id: existing.secret_id }, check: { version: existing.version } }, "local.secretEntry.registered", registered);
  return action.run("secrets.create", { ...createValues(change, value), ...(group === undefined ? {} : { account_group: group }) }, { ids: holder }, "local.secretEntry.registered", registered);
}

/** カードが読むものと、そこから決まるアカウントグループの選び方。chosen は、人が選んだアカウントグループ */
export function useCardRead({ client, io, returnTo }: Pick<Props, "client" | "io" | "returnTo">, place: SecretEntryPlace, chosen: AccountGroupRef | null) {
  const holderKey = JSON.stringify(holderOf(place));
  // 登録先を本人に替えたときに分かっているよう、登録先によらず読む
  const readsGroups = useContext(FeatureFlagsContext).get("account_groups") === true;
  const spec = useMemo(
    (): ReadSpec<"R17", CardRead> => ({
      reads: [{ op: "secrets.list", item: JSON.parse(holderKey) as SecretHolder, pages: "all" }, ...(readsGroups ? [{ op: "account_groups.list" as const, item: {} }] : [])],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({ secrets: rowsOf<Secret>(parts["secrets.list"]), groups: readsGroups && parts["account_groups.list"] === undefined ? null : rowsOf<AccountGroup>(parts["account_groups.list"]) }),
    }),
    [holderKey, returnTo, readsGroups],
  );
  const read = useScreenRead(spec, client, io);
  const known = valueOf(read) ?? NOT_READ;
  const needsGroups = readsGroups && place.holder === "user";
  const ownGroups = needsGroups ? known.groups : [];
  // 選ぶアカウントグループ。1 つだけの人には無い
  const groups = ownGroups !== null && ownGroups.length > 1 ? ownGroups : [];
  // 読み直しに失敗して前の値が残っているときも、グループが増えたかが分からないので、読めたとは扱わない
  const isGroupsUnread = needsGroups && (known.groups === null || (read.kind === "rows" && read.failedAt !== null));
  // 選んだものが消えていれば、選び直してもらう
  const group = groups.find(({ account_group }) => account_group === chosen)?.account_group;
  return { read, registered: { ...known, groups: ownGroups }, groups, group, isGroupChosen: groups.length === 0 || group !== undefined, isGroupsUnread };
}

/** 入力の進み。open はまだ登録していないもの、entering は値の欄を出すもの、filled は値を入れたもの、completes はツールの値がすべてそろう登録か */
function progressOf(rows: readonly Row[], reentering: boolean) {
  const open = rows.filter(({ state }) => state === "open");
  const entering = reentering ? rows : open;
  const filled = entering.filter(({ isBlank }) => !isBlank);
  // 値が 2 つ以上のツールは、すべてそろう登録でだけ確認する。入れ始める前は、そろえて入れるものとして出す
  return { open, entering, filled, completes: reentering || filled.length === 0 || filled.length === open.length };
}

type Registering = { readonly rows: readonly Row[]; readonly filled: readonly Row[]; readonly group: AccountGroupRef | undefined; readonly checksAfter: CheckTarget | null };

/** 値を入れたものを登録し、続けて確認を頼む。外れた欄があれば、理由を出して何も送らない */
function registerFilled(action: SettingsAction, plan: Plan, input: EntryInput, { rows, filled, group, checksAfter }: Registering): void {
  const found = Object.fromEntries(filled.map((row) => [row.index, errorsIn(row)] as const).filter(([, wrong]) => Object.keys(wrong).length > 0));
  input.setErrors(found);
  if (Object.keys(found).length > 0) return;
  input.clear();
  const sending = filled.map(({ index, state, change, existing, written }) => ({ index, state, change, existing, group, value: written }));
  sendEntries(action, plan, sending, (sent) => {
    const secretIds = rows.flatMap(({ index, existing }) => sent.get(index) ?? existing?.secret_id ?? []);
    if (checksAfter !== null) startCheck(action, plan, checksAfter, secretIds);
  });
}

export function SecretEntryCard({ client, io, frame, plan, kept, returnTo }: Props) {
  const { t, locale } = useI18n();
  const online = io.online();
  const input = useEntryInput(plan, kept);
  const { edits, edit, reentering } = input;

  const entries = secretEntriesOf(plan);
  const { title, tool, places, common } = outlineOf(entries[0]!.change, edits, locale);
  const { place, delivery } = common;
  const { read, registered, groups, group, isGroupChosen, isGroupsUnread } = useCardRead({ client, io, returnTo }, place, edits.group);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.secrets.failed", reload: read.reload, rejectedKey });
  const { busy } = action;

  const rows = entries.map((entry) => rowOf(entry, common, input, registered));
  const { open, entering, filled, completes } = progressOf(rows, reentering);
  const target = targetOf(useContext(SessionFeedContext), rows[0]!.change);
  const checksAfter = completes ? checkableOf(target) : null;

  if (edits.closed && open.length > 0) return <ClosedEntry title={title} onReopen={() => edit({ closed: false })} />;
  // 入れ直しでは、登録済みの行のアカウントグループのまま入れ替える
  const isReady = read.kind !== "loading" && !isGroupsUnread && filled.length > 0 && (reentering || isGroupChosen);
  const registration = { frame, target, checksAfter, delivery, online, busy, isReady, onRegister: () => registerFilled(action, plan, input, { rows, filled, group, checksAfter }) };
  const decline = () => {
    input.clear();
    edit({ closed: true });
  };
  return (
    <section data-part="secret-entry" aria-label={t("local.secretEntry.title")}>
      <h2>{title}</h2>
      {rows.map((row) => (
        <div key={row.index} className="nd-secret-entry" data-entry={row.index} data-state={row.state}>
          {entering.includes(row) ? (
            <EntryFields row={row} savedName={plannedName(plan, row.index)} tool={tool} input={input} online={online} busy={busy} canUse={!isGroupsUnread} onUseRegistered={() => sendEntries(action, plan, [{ ...row, group, value: null }])} />
          ) : (
            <EntryDone name={plannedName(plan, row.index)} />
          )}
        </div>
      ))}
      {isGroupsUnread && online ? <GroupsUnread read={read} /> : null}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {open.length > 0 || reentering ? null : (
        <RegisteredCheck client={client} io={io} returnTo={returnTo} tool={tool} rows={rows} target={target} busy={busy} onCheck={(to, secretIds) => startCheck(action, plan, to, secretIds)} onReenter={input.reenter} />
      )}
      {reentering ? (
        <RegisterActions {...registration}>
          <Button disabled={busy} onClick={input.clear}>
            {t("local.secretEntry.check.keep")}
          </Button>
        </RegisterActions>
      ) : null}
      {open.length === 0 ? null : (
        <RegisterActions {...registration} settings={<EntrySettings {...{ frame, places, common, tool, groups, group, busy, edit }} />} footer={<TransferLink place={place} />}>
          <Button disabled={busy} onClick={decline}>
            {t("local.secretEntry.decline")}
          </Button>
        </RegisterActions>
      )}
    </section>
  );
}

/** 登録し終えた 1 件 */
function EntryDone({ name }: { name: string }) {
  return (
    <p>
      <code>{name}</code> <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />
    </p>
  );
}

/** アカウントグループの一覧を読めなかった知らせ。もう一度読めるまで、登録させない。読んでいる間は出さない */
export function GroupsUnread({ read }: { read: ReturnType<typeof useCardRead>["read"] }) {
  const { t, guideMode } = useI18n();
  if (read.kind === "loading" || read.kind === "held") return null;
  const happened = t("local.secretEntry.groupsUnread");
  const retry = <Button onClick={read.reload}>{t("common.retry")}</Button>;
  return (
    <div className="nd-error" role="alert" data-part="groups-unread">
      {guideMode === "beginner" ? (
        <FailureSteps happened={happened} next={t("failure.nextRetry")} action={retry} />
      ) : (
        <>
          <p>{happened}</p>
          {retry}
        </>
      )}
    </div>
  );
}

/** 「登録しない」でたたんだカード */
function ClosedEntry({ title, onReopen }: { title: string; onReopen: () => void }) {
  const { t } = useI18n();
  return (
    <section data-part="secret-entry" aria-label={t("local.secretEntry.title")}>
      <p>{t("local.secretEntry.closed", { name: title })}</p>
      <Button onClick={onReopen}>{t("local.secretEntry.reopen")}</Button>
    </section>
  );
}

type Tool = ReturnType<typeof registeredTool>;
type EntryFieldsProps = { row: Row; savedName: string; tool: Tool; input: EntryInput; online: boolean; busy: boolean; canUse: boolean; onUseRegistered: () => void };

/** 1 件の名前と値の欄。savedName は、案の行にある名前。canUse は、登録済みの値を使ってよいか */
function EntryFields({ row, savedName, tool, input, online, busy, canUse, onUseRegistered }: EntryFieldsProps) {
  const { t, locale } = useI18n();
  const { index, state, change, existing, kind, bySso, text, sso } = row;
  const { edits, edit, write, readFile } = input;
  const wrong = input.errors[index] ?? {};
  const label = tool?.labels[tool.names.indexOf(savedName)]?.[locale] ?? t("fields.secrets_create.value.label");
  return (
    <>
      {state !== "open" ? null : <TextField label={t("fields.secrets_create.name.label")} value={edits.names[index] ?? change.name} saved={savedName} onChange={(name) => edit({ names: { ...edits.names, [index]: name } })} {...(wrong["name"] === undefined ? {} : { errorKey: wrong["name"] })} />}
      {existing === undefined || state !== "open" ? null : (
        <div data-part="taken">
          <p className="nd-note">{t("local.secretEntry.taken", { name: change.name })}</p>
          {existing.has_value ? (
            <Button needsConnection={!online} disabled={busy || !canUse} onClick={onUseRegistered}>
              {t("local.secretEntry.useRegistered")}
            </Button>
          ) : null}
        </div>
      )}
      {bySso ? (
        (["start_url", "region"] as const).map((of) => <SsoField key={of} of={of} value={sso[of]} onChange={(next) => write(index, { sso: { ...sso, [of]: next } })} errors={wrong} busy={busy} />)
      ) : (
        <ValueField label={label} kind={kind} value={text} onChange={(next) => write(index, { text: next })} errorKey={wrong["value"]} busy={busy} />
      )}
      {kind === "file" && !bySso ? <FileButton disabled={busy} onPick={(file) => void readFile(index, file)} /> : null}
    </>
  );
}

type Target = ReturnType<typeof checkTargetOf>;
/** 確認の相手。ツールの分からないものは、確かめる方法が無い */
const targetOf = (feed: Parameters<typeof checkTargetOf>[0], change: SecretEntryChange): Target => (toolIdOf(change) === null ? null : checkTargetOf(feed, projectIdsOf(change.place)));
/** 確認を頼める相手。PC の更新が要るか、相手が無ければ null */
const checkableOf = (target: Target): CheckTarget | null => (target === "outdated" ? null : target);

type RegisteredCheckProps = Pick<Props, "client" | "io" | "returnTo"> & { tool: Tool; rows: readonly Row[]; target: Target; busy: boolean; onCheck: (to: CheckTarget, secretIds: readonly string[]) => void; onReenter: () => void };

/** すべて登録し終えたカードの、接続の確認の結果。確かめる方法か、渡すプロジェクトが無ければ出さない */
function RegisteredCheck({ rows, target, onCheck, ...shown }: RegisteredCheckProps) {
  const nameOfSession = useSessionName(useContext(SessionFeedContext));
  const { change, existing } = rows[0]!;
  if (existing === undefined || projectIdsOf(change.place).length === 0 || toolIdOf(change) === null) return null;
  const secretIds = rows.flatMap((row) => row.existing?.secret_id ?? []);
  const checkable = checkableOf(target);
  const receiver = checkable?.session ?? null;
  return (
    <SecretCheckResult
      {...shown}
      secret={existing}
      target={target}
      givesTo={receiver !== null && missingIn(receiver, secretIds).length > 0 ? nameOfSession(receiver) : null}
      onCheck={() => (checkable === null ? undefined : onCheck(checkable, secretIds))}
    />
  );
}

type CheckNoteProps = { frame: FrameState; target: Target; checksAfter: CheckTarget | null; delivery: Secret["delivery"] };

/** 登録に続く確認が、どのセッションで・いつ行われるか */
function CheckNote({ frame, target, checksAfter, delivery }: CheckNoteProps) {
  const { t } = useI18n();
  const nameOfSession = useSessionName(useContext(SessionFeedContext));
  const noteOf = () => {
    if (checksAfter === null) return null;
    const { session, projectId } = checksAfter;
    if (session !== null) return t("local.secretEntry.check.gives", { session: nameOfSession(session) });
    return t(delivery === "ask" ? "local.secretEntry.check.waitsAsk" : "local.secretEntry.check.waits", { project: projectNameOf(frame, projectId) });
  };
  if (target === "outdated") return <OutdatedNote />;
  const note = noteOf();
  if (note === null) return null;
  return (
    <p className="nd-note" data-part="check-note">
      {note}
    </p>
  );
}

type RegisterActionsProps = CheckNoteProps & { online: boolean; busy: boolean; isReady: boolean; onRegister: () => void; settings?: ReactNode; footer?: ReactNode; children: ReactNode };

/** 登録のボタンと、その前後の説明。children は、並べるもう 1 つのボタン */
function RegisterActions({ online, busy, isReady, onRegister, settings, footer, children, ...note }: RegisterActionsProps) {
  const { t } = useI18n();
  return (
    <>
      <p className="nd-note">{t("local.secretEntry.notKept")}</p>
      {settings}
      <CheckNote {...note} />
      <div className="nd-pane-actions">
        <Button variant="primary" needsConnection={!online} disabled={busy || !isReady} onClick={onRegister}>
          {t(note.checksAfter === null ? "screens.secrets.create" : "local.secretEntry.check.register")}
        </Button>
        {children}
      </div>
      {footer}
    </>
  );
}

type EntrySettingsProps = { frame: FrameState; places: readonly SecretEntryPlace[]; common: Common; tool: Tool; groups: readonly AccountGroup[]; group: AccountGroupRef | undefined; busy: boolean; edit: EntryInput["edit"] };

/** 登録先と渡すときの欄と、用途と値の取り方 */
function EntrySettings({ frame, places, common: { place, delivery, purpose }, tool, groups, group, busy, edit }: EntrySettingsProps) {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <>
      <SelectField label={t("local.secretEntry.place")} value={place.holder} disabled={busy} options={places.map((one) => ({ value: one.holder, label: placeLabel(i18n, frame, one) }))} onChange={(holder) => edit({ holder: holder as SecretEntryPlace["holder"] })} />
      {groups.length === 0 ? null : (
        <SelectField
          label={t("screens.accountGroups.select")}
          value={group ?? ""}
          disabled={busy}
          options={[{ value: "", label: t("screens.accountGroups.choose"), disabled: true }, ...groups.map(({ account_group, name }) => ({ value: account_group, label: name }))]}
          onChange={(next) => edit({ group: next as AccountGroupRef })}
        />
      )}
      <ProjectsNote frame={frame} place={place} />
      <SelectField label={t("fields.secrets_create.delivery.label")} value={delivery} disabled={busy} options={(["always", "ask"] as const).map((one) => ({ value: one, label: t(DELIVERY_KEYS[one]) }))} onChange={(next) => edit({ delivery: next as Secret["delivery"] })} />
      {purpose === undefined ? null : <p className="nd-note">{t("local.secretEntry.purpose", { text: purpose })}</p>}
      {tool === null ? null : (
        <details>
          <summary>{t("local.secretEntry.howToGet")}</summary>
          <ToolGuide tool={tool} />
        </details>
      )}
      <RiskNote viewers={viewersOf(holderOf(place))} />
    </>
  );
}

/** 登録したシークレットを渡すプロジェクト。プロジェクトの置き場では、登録先と同じなので出さない */
export function ProjectsNote({ frame, place }: { frame: FrameState; place: SecretEntryPlace }) {
  const { t } = useI18n();
  if (place.holder === "project") return null;
  const names = place.project_ids.map((id) => projectNameOf(frame, id)).join("・");
  return <p className="nd-note">{t("local.secretEntry.projects", { names: names === "" ? t("local.settingPlans.none") : names })}</p>;
}

/** PC にある値を移すページへのリンク */
function TransferLink({ place }: { place: SecretEntryPlace }) {
  const { t } = useI18n();
  return (
    <p className="nd-note">
      {t("local.secretEntry.onPc")} <Link to={`${place.holder === "team" ? generatePath(routePath("R9"), { teamId: place.team_id }) : routePath("R14")}?item=secrets`}>{t("local.settingPlans.transferOpen")}</Link>
    </p>
  );
}

/** secrets.create に送る値。置き場（holder）は、対象の ID として別に渡す */
const createValues = ({ place, name, secret_kind, delivery, tool, description }: SecretEntryChange, value: string | SsoValues) => ({
  name,
  kind: secret_kind,
  delivery,
  ...(tool === undefined ? {} : { tool }),
  ...(description === undefined ? {} : { description }),
  ...(place.holder === "project" ? {} : { project_ids: place.project_ids }),
  value,
});

/** 外れた欄の理由。登録のページと同じ検査を通す */
function errorsIn({ change, written }: { readonly change: SecretEntryChange; readonly written: string | SsoValues }): FieldErrors {
  return {
    ...errorsOf("secrets.create", { ...holderOf(change.place), ...createValues(change, written) }).errors,
    ...(typeof written === "string" ? tooLongValue(written) : ssoErrors(written)),
  };
}

/** 端末のファイルを選ぶボタン */
function FileButton({ disabled, onPick }: { disabled: boolean; onPick: (file: File | undefined) => void }) {
  const { t } = useI18n();
  const picker = useRef<HTMLInputElement>(null);
  return (
    <p>
      <input
        ref={picker}
        type="file"
        hidden
        onChange={(event) => {
          onPick(event.target.files?.[0]);
          // 選んだファイルの名前を欄に残さない。同じファイルを選び直しても届くようにする
          event.target.value = "";
        }}
      />
      <Button disabled={disabled} onClick={() => picker.current?.click()}>
        {t("local.secretEntry.chooseFile")}
      </Button>
    </p>
  );
}
