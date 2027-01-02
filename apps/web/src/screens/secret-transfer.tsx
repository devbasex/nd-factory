import { FIRST_ACCOUNT_GROUP, type HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { SECRET_DESCRIPTION_MAX } from "@nd-factory/contracts/rows/secrets";
import { SECRET_SOURCES } from "@nd-factory/contracts/secret-sources";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatNumber } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { WorkingNote } from "../ui/working-note.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { ProjectChoices, RiskNote, toolNamed, viewersOf } from "./secret-parts.tsx";
import type { GroupScope } from "./shared/account-groups.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { usePollWhile } from "./shared/poll.ts";
import { OfflineNote } from "./shared/refusal-next-step.tsx";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { RemainingNote } from "./shared/truncated-note.tsx";

// 設定の「アカウント」と「チーム」の「シークレット」の「PC から転送」（docs/nd-factory/secret-transfer.md の「フロント」）。PC を選んで探すよう頼み、
// PC が返した候補の名前・種類・見つけた場所・大きさ・推す扱いを並べ、選んだ候補の登録先（名前・渡すプロジェクト・渡し方）を決めて確定する。
// 値は受け取らず、値の欄も持たない。値は確定の後に PC が読み、暗号化だけができる受け取りの関数へ送る。結果は候補ごとに出す。
// 「ndf-home」の会話で AI が作った案（secret-transfer.md の「相談しながら送る」）があれば、一覧の上に出し、選択と登録先の初期値にする。案だけでは何も送らない。
// アカウントグループを 2 つ以上持つ人には、候補ごとに登録先のグループを選ぶ欄を出す（docs/nd-factory/work-teams.md の「登録とつなぎ方」）

type Scan = ListRow<"secret_scans.list">;
type Candidate = Scan["candidates"][number];
type Advice = Candidate["advice"];
type Transfer = ListRow<"secret_transfers.list">;
type Entry = Transfer["entries"][number];
type Secret = ListRow<"secrets.list">;
type Delivery = Candidate["delivery"];
type PlanEntry = NonNullable<Scan["plan"]>["entries"][number];
type TransferRoute = "R9" | "R14";
/** 登録先の置き場。開いたページの置き場（アカウントかチーム） */
type TransferHolder = { holder: "user" } | { holder: "team"; team_id: string };

// 探し終えるまでと、PC が値を送るまで読み直す間隔（ミリ秒）
const POLL_MS = 2_000;
// 推す扱いの並びと見出し。「要らない」は畳む
const ADVICES: readonly { advice: Advice; title: MessageKey }[] = [
  { advice: "copy", title: "screens.secretTransfer.advices.copy" },
  { advice: "login", title: "screens.secretTransfer.advices.login" },
  { advice: "refused", title: "screens.secretTransfer.advices.refused" },
  { advice: "unneeded", title: "screens.secretTransfer.advices.unneeded" },
];
const KIND_KEYS: Record<Candidate["kind"], MessageKey> = { env: "screens.secrets.kinds.env", file: "screens.secrets.kinds.file" };
const DELIVERY_KEYS: Record<Delivery, MessageKey> = { always: "screens.secrets.deliveries.always", ask: "screens.secrets.deliveries.ask" };
const REASON_KEYS: Record<Candidate["reason"], MessageKey> = {
  known_tool: "screens.secretTransfer.reasons.known_tool",
  secret_suffix: "screens.secretTransfer.reasons.secret_suffix",
  config_file: "screens.secretTransfer.reasons.config_file",
  ssh_key: "screens.secretTransfer.reasons.ssh_key",
  session_login: "screens.secretTransfer.reasons.session_login",
  name_not_allowed: "screens.secretTransfer.reasons.name_not_allowed",
  cloud_key_not_allowed: "screens.secretTransfer.reasons.cloud_key_not_allowed",
  value_too_long: "screens.secretTransfer.reasons.value_too_long",
  ndf_auth: "screens.secretTransfer.reasons.ndf_auth",
  os_keychain: "screens.secretTransfer.reasons.os_keychain",
  local_setting: "screens.secretTransfer.reasons.local_setting",
  not_secret_like: "screens.secretTransfer.reasons.not_secret_like",
};
type Problem = NonNullable<NonNullable<Entry["result"]>["reason"]>;
// 登録しなかった理由と、代わりの方法
const PROBLEM_KEYS: Record<Problem, MessageKey> = {
  name_not_allowed: "screens.secretTransfer.problems.name_not_allowed",
  cloud_key_not_allowed: "screens.secretTransfer.problems.cloud_key_not_allowed",
  value_too_long: "screens.secretTransfer.problems.value_too_long",
  name_taken: "screens.secretTransfer.problems.name_taken",
  not_found: "screens.secretTransfer.problems.not_found",
  unreadable: "screens.secretTransfer.problems.unreadable",
  not_copyable: "screens.secretTransfer.problems.not_copyable",
  conflict: "screens.secretTransfer.problems.conflict",
};

type Props<R extends TransferRoute> = {
  client: RouteClient<R>;
  io: ScreenIo;
  frame: FrameState;
  holder: TransferHolder;
  returnTo: string;
  /** アカウントグループを 2 つ以上持つ人が、ページで選んでいるもの。チームの置き場では渡さない */
  group?: GroupScope | undefined;
};

export function SecretTransfer<R extends TransferRoute>({ client, io, frame, holder, returnTo, group }: Props<R>) {
  const { t } = useI18n();
  const { machines } = useContext(SessionFeedContext);
  const [picked, setPicked] = useState<string | null>(null);
  // PC が 1 台なら選ばずに進む
  const machineId = picked ?? (machines.length === 1 ? (machines[0]?.machine_id ?? null) : null);
  return (
    <section className="nd-secret-transfer" data-part="secret-transfer" aria-labelledby="secret-transfer-title">
      <h2 id="secret-transfer-title">{t("screens.secretTransfer.title")}</h2>
      <p className="nd-note">{t("screens.secretTransfer.lead")}</p>
      {machines.length === 0 ? <p className="nd-note">{t("screens.secretTransfer.noMachine")}</p> : null}
      {machines.length > 1 ? (
        <SelectField
          label={t("screens.secretTransfer.machine")}
          value={machineId ?? ""}
          onChange={(value) => setPicked(value === "" ? null : value)}
          options={[{ value: "", label: t("screens.secretTransfer.pickMachine") }, ...machines.map((m) => ({ value: m.machine_id, label: m.name }))]}
        />
      ) : null}
      {machineId === null ? null : <ScanPanel key={machineId} {...{ client, io, frame, holder, returnTo, group, machineId }} />}
    </section>
  );
}

type Read = { scans: Scan[]; transfers: Transfer[]; secrets: Secret[] };

function ScanPanel<R extends TransferRoute>({ client, io, frame, holder, returnTo, group, machineId }: Props<R> & { machineId: string }) {
  const { t } = useI18n();
  const holderKey = holder.holder === "team" ? holder.team_id : "user";
  const spec = useMemo(
    (): ReadSpec<R, Read> => ({
      // 2 つのルートはどちらもこの操作を持つが、型の引数のままでは絞れない
      reads: [
        { op: "secret_scans.list" as Parameters<RouteClient<R>["call"]>[0], item: { machine_id: machineId } },
        { op: "secret_transfers.list" as Parameters<RouteClient<R>["call"]>[0], item: { machine_id: machineId } },
        { op: "secrets.list" as Parameters<RouteClient<R>["call"]>[0], item: holder, pages: "all" },
      ],
      offline: "unreadable",
      returnTo,
      select: (parts) => ({ scans: rowsOf<Scan>(parts["secret_scans.list"]), transfers: rowsOf<Transfer>(parts["secret_transfers.list"]), secrets: rowsOf<Secret>(parts["secrets.list"]) }),
    }),
    // 置き場は値で比べる（呼ぶ側が毎回新しいオブジェクトを渡す）
    [machineId, returnTo, holderKey],
  );
  const read = useScreenRead(spec, client, io);
  const value = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  // 新しい順に返る。最新の 1 つだけを出す
  const latest = value?.scans[0] ?? null;
  const transfer = value?.transfers.find((row) => row.scan_id === latest?.scan_id) ?? null;
  usePollWhile(read.reload, latest?.state === "requested" || transfer?.state === "confirmed", POLL_MS, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.secretTransfer.failed", reload: read.reload });
  const online = io.online();
  const scan = () => action.run("secret_scans.create", {}, { ids: { machine_id: machineId } }, "screens.secretTransfer.requested");
  // AI の案を初期値にした一覧は、その案の確定として送る。案が無いか、前の版が書いた案（plan_id が null）なら、転送の確定として直に送る
  const planId = latest === null || planFor(latest, holder).size === 0 ? null : (latest.plan?.plan_id ?? null);
  const confirm = (fields: { scan_id: string; entries: unknown[] }) =>
    planId === null
      ? action.run("secret_transfers.create", fields, { ids: { machine_id: machineId } }, "screens.secretTransfer.confirmed")
      : action.run("setting_plans.apply", { index: 0, change: { kind: "secret_transfer", machine_id: machineId, ...fields } }, { ids: { plan_id: planId } }, "screens.secretTransfer.confirmed");
  return (
    <div data-part="secret-scan">
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      <Button onClick={scan} needsConnection={!online} disabled={action.busy || latest?.state === "requested"}>
        {t(latest === null ? "screens.secretTransfer.scan" : "screens.secretTransfer.rescan")}
      </Button>
      {value === null ? <p className="nd-note">{t(online ? "common.loading" : "state.offlineNotCached")}</p> : null}
      {latest?.state === "requested" ? <WorkingNote label={t("screens.secretTransfer.waiting")} /> : null}
      {latest?.state === "requested" || transfer?.state === "confirmed" ? <OfflineNote machineId={machineId} /> : null}
      {latest?.state === "scanned" && value !== null ? (
        transfer === null ? (
          <Candidates key={latest.scan_id} scan={latest} registered={value.secrets} {...{ frame, holder, group, online }} busy={action.busy} onConfirm={confirm} />
        ) : (
          <Results transfer={transfer} group={group} />
        )
      ) : null}
    </div>
  );
}

// 選んだ候補の登録先。名前は候補の名前が初期値で、同じ名前を 2 つ以上選んだときだけ欄を開く。
// purpose は「何のキーか」の欄の文で、名前がツールのものと置き換えでは使わない。
// projects は AI の案が行ごとに決めた渡すプロジェクトで、null なら共通の欄の選択を使う。group は行で選んだ登録先のアカウントグループで、null ならページで選んでいるものを使う。
// selected が null の間は、人が触れていない。登録先に同じ名前があるかで決まる（isChosen）
type Draft = { selected: boolean | null; name: string; delivery: Delivery; purpose: string; projects: readonly string[] | null; group: HeldAccountGroupRef | null };

/** 候補の登録先と、そこに登録済みの名前。同じ名前かは、アカウントグループが 1 つの人とチームの置き場では置き場の全体で、2 つ以上の人ではグループの中で見る */
function placing(group: GroupScope | undefined, registered: readonly Secret[]) {
  const keyOf = (name: string, place: HeldAccountGroupRef | null) => JSON.stringify([group === undefined ? null : place, name]);
  const taken = new Set(registered.map(({ name, account_group }) => keyOf(name, account_group ?? FIRST_ACCOUNT_GROUP)));
  /** 行の登録先。選んでいたグループが消えたら、ページで選んでいるものに戻る */
  const placeOf = (draft: Draft): HeldAccountGroupRef | null => (group === undefined ? null : (group.places.find(({ value }) => value === draft.group)?.value ?? group.selected));
  const keyOfDraft = (draft: Draft) => keyOf(draft.name.trim(), placeOf(draft));
  return { placeOf, keyOf: keyOfDraft, isTaken: (draft: Draft) => taken.has(keyOfDraft(draft)) };
}
type Placing = ReturnType<typeof placing>;

/** 「何のキーか」を書かせる候補か。ツールの名前には決まった用途を付け、登録済みの名前の置き換えは今の用途を残す */
const needsPurpose = (draft: Draft, { isTaken }: Placing): boolean => !isTaken(draft) && toolNamed(draft.name.trim()) === null;

/** 開いたページの置き場に当たる、AI の案の行（候補の番号ごと） */
function planFor(scan: Scan, holder: TransferHolder): ReadonlyMap<number, PlanEntry> {
  const entries = (scan.plan?.entries ?? []).filter((entry) => entry.holder === holder.holder && (holder.holder === "user" || entry.team_id === holder.team_id));
  return new Map(entries.map((entry) => [entry.candidate, entry]));
}

type CandidatesProps = { scan: Scan; registered: readonly Secret[]; frame: FrameState; holder: TransferHolder; group: GroupScope | undefined; online: boolean; busy: boolean; onConfirm: (fields: { scan_id: string; entries: unknown[] }) => void };

function Candidates({ scan, registered, frame, holder, group, online, busy, onConfirm }: CandidatesProps) {
  const { t, locale } = useI18n();
  const places = placing(group, registered);
  // 渡す先に選べるプロジェクト。チームの置き場は、そのチームのものだけ
  const projects = [...(frame.projectTeams ?? [])].flatMap(([id, teamId]) => (holder.holder === "team" && teamId !== holder.team_id ? [] : [id]));
  const plan = planFor(scan, holder);
  // 登録済みの名前は、置き換えを選ばなければ送らないので、はじめは選ばない（isChosen）。AI の案があれば、案の行だけを選び、案の名前・渡し方・渡すプロジェクトにし、理由を「何のキーか」に入れる
  const [drafts, setDrafts] = useState<ReadonlyMap<number, Draft>>(
    () =>
      new Map(
        scan.candidates.flatMap((c, index): (readonly [number, Draft])[] => {
          if (c.advice !== "copy" || c.name === null) return [];
          const planned = plan.get(index);
          if (plan.size === 0 || planned === undefined) return [[index, { selected: plan.size === 0 && c.selected ? null : false, name: c.name, delivery: c.delivery, purpose: "", projects: null, group: null }]];
          return [[index, { selected: true, name: planned.name, delivery: planned.delivery, purpose: planned.note, projects: planned.project_ids.filter((id) => projects.includes(id)), group: null }]];
        }),
      ),
  );
  const [chosen, setChosen] = useState<readonly string[]>([]);
  // 「何のキーか」が空のまま確定を押した回数。押すたびに、空の欄の最初へフォーカスを移す
  const [refused, setRefused] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (refused > 0) list.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [refused]);
  if (scan.candidates.length === 0) return <p className="nd-note">{t("screens.secretTransfer.none")}</p>;
  const change = (index: number, next: Partial<Draft>) => setDrafts((before) => new Map(before).set(index, { ...(before.get(index) as Draft), ...next }));
  const isChosen = (draft: Draft) => draft.selected ?? !places.isTaken(draft);
  const selected = [...drafts].filter(([, draft]) => isChosen(draft));
  const names = selected.map(([, draft]) => draft.name.trim());
  // 同じ名前でも、別のグループへなら両方を登録できる
  const keys = selected.map(([, draft]) => places.keyOf(draft));
  const duplicated = new Set(keys.filter((key, i) => keys.indexOf(key) !== i));
  const [first, ...others] = new Set(selected.map(([, draft]) => places.placeOf(draft)));
  // 登録先が 1 つなら、押す前に分かるよう、ボタンに名前を出す
  const target = first === undefined || others.length > 0 ? undefined : group?.places.find(({ value }) => value === first)?.label;
  const toggle = (id: string, on: boolean) => setChosen((before) => (on ? [...before, id] : before.filter((other) => other !== id)));
  const descriptionOf = (draft: Draft): { description?: string } => {
    const { name, purpose } = draft;
    if (places.isTaken(draft)) return {};
    return { description: toolNamed(name)?.description[locale] ?? purpose.trim() };
  };
  const confirm = () => {
    if (selected.some(([, draft]) => needsPurpose(draft, places) && draft.purpose.trim() === "")) {
      setRefused((count) => count + 1);
      return;
    }
    onConfirm({
      scan_id: scan.scan_id,
      entries: selected.map(([candidate, draft]) => ({
        ...(group === undefined ? {} : { account_group: places.placeOf(draft) }),
        candidate,
        holder: holder.holder,
        team_id: holder.holder === "team" ? holder.team_id : null,
        name: draft.name.trim(),
        project_ids: [...(draft.projects ?? chosen)],
        delivery: draft.delivery,
        replace: places.isTaken(draft),
        ...descriptionOf(draft),
      })),
    });
  };
  return (
    <div ref={list}>
      <RiskNote viewers={viewersOf(holder)} />
      {plan.size === 0 ? null : <PlanNote plan={[...plan.values()]} />}
      {ADVICES.map(({ advice, title }) => {
        const rows = scan.candidates.flatMap((c, index) => (c.advice === advice ? [{ c, index }] : []));
        if (rows.length === 0) return null;
        const list = (
          <ul className="nd-secret-candidates">
            {rows.map(({ c, index }) => {
              const draft = drafts.get(index);
              return (
                <CandidateRow key={index} candidate={c}>
                  {draft === undefined ? null : (
                    <Choice
                      draft={draft}
                      selected={isChosen(draft)}
                      place={places.placeOf(draft)}
                      groups={group?.places ?? []}
                      taken={places.isTaken(draft)}
                      asksPurpose={needsPurpose(draft, places)}
                      note={plan.get(index)?.note ?? ""}
                      refused={refused > 0}
                      duplicated={isChosen(draft) && duplicated.has(places.keyOf(draft))}
                      label={c.name ?? ""}
                      frame={frame}
                      projects={projects}
                      onChange={(next) => change(index, next)}
                    />
                  )}
                </CandidateRow>
              );
            })}
          </ul>
        );
        const heading = t(title, { count: rows.length });
        return (
          <div key={advice} data-advice={advice}>
            {advice === "unneeded" ? (
              <details>
                <summary>{heading}</summary>
                {list}
              </details>
            ) : (
              <>
                <h3>{heading}</h3>
                {list}
              </>
            )}
          </div>
        );
      })}
      <RemainingNote remaining={scan.candidates_rest} all={t("screens.secretTransfer.rest", { places: SECRET_SOURCES.map(({ path }) => path).join(t("screens.secretTransfer.placeSeparator")) })} />
      {drafts.size === 0 ? null : (
        <>
          <fieldset className="nd-choices" data-part="transfer-projects">
            <legend>{t("fields.secrets_create.project_ids.label")}</legend>
            {projects.length === 0 ? <p className="nd-note">{t("screens.secrets.noCandidates")}</p> : null}
            <ProjectChoices frame={frame} projects={projects} chosen={chosen} onToggle={toggle} />
          </fieldset>
          {duplicated.size > 0 ? (
            <p className="nd-error" role="alert">
              {t(group === undefined ? "screens.secretTransfer.duplicate" : "screens.secretTransfer.duplicateInGroup")}
            </p>
          ) : null}
          <Button onClick={confirm} needsConnection={!online} disabled={busy || selected.length === 0 || duplicated.size > 0 || names.some((name) => name === "")}>
            {target === undefined ? t("screens.secretTransfer.confirm", { count: selected.length }) : t("screens.secretTransfer.confirmIn", { count: selected.length, group: target })}
          </Button>
        </>
      )}
    </div>
  );
}

// AI の案の行と理由。案は初期値にしただけで、送るのは人が「登録する」を押したときだけ
function PlanNote({ plan }: { plan: readonly PlanEntry[] }) {
  const { t } = useI18n();
  return (
    <div className="nd-secret-plan" data-part="transfer-plan">
      <h3>{t("screens.secretTransfer.planTitle")}</h3>
      <p className="nd-note">{t("screens.secretTransfer.planLead")}</p>
      <ul>
        {plan.map((entry) => (
          <li key={entry.candidate} data-plan={entry.name}>
            {t("screens.secretTransfer.planEntry", { name: entry.name, note: entry.note })}
          </li>
        ))}
      </ul>
    </div>
  );
}

// 「写す」候補の選択と登録先。値の欄は持たない。asksPurpose は「何のキーか」を書かせるか、note は初めに入れた AI の案の文、refused は空のまま確定を押したか。
// 名前とグループを変えたら、変えた先に同じ名前があっても選んだままにする（置き換えになることは行に出る）。groups は登録先に選べるアカウントグループで、1 つだけの人とチームの置き場では空。place は今の登録先
type ChoiceProps = { draft: Draft; selected: boolean; place: HeldAccountGroupRef | null; groups: GroupScope["places"]; taken: boolean; asksPurpose: boolean; note: string; refused: boolean; duplicated: boolean; label: string; frame: FrameState; projects: readonly string[]; onChange: (next: Partial<Draft>) => void };

function Choice({ draft, selected, place, groups, taken, asksPurpose, note, refused, duplicated, label, frame, projects, onChange }: ChoiceProps) {
  const { t } = useI18n();
  const own = draft.projects;
  return (
    <div className="nd-secret-choice" data-part="choice">
      <label>
        <input type="checkbox" checked={selected} onChange={(event) => onChange({ selected: event.target.checked })} />
        <span>{t("screens.secretTransfer.select", { name: label })}</span>
      </label>
      {taken ? <span className="nd-note">{t("screens.secretTransfer.registered")}</span> : null}
      {selected && (duplicated || draft.name.trim() !== label) ? <TextField label={t("screens.secretTransfer.rename", { name: label })} value={draft.name} onChange={(name) => onChange({ name, selected: true })} /> : null}
      {selected && groups.length > 0 ? (
        <SelectField label={t("screens.secretTransfer.groupOf", { name: label })} value={place ?? ""} options={groups} onChange={(next) => onChange({ group: next as HeldAccountGroupRef, selected: true })} />
      ) : null}
      {selected && asksPurpose ? (
        <TextField
          label={t("screens.secretTransfer.purposeOf", { name: label })}
          value={draft.purpose}
          onChange={(purpose) => onChange({ purpose })}
          saved={note}
          maxLength={SECRET_DESCRIPTION_MAX}
          {...(refused && draft.purpose.trim() === "" ? { errorKey: "fields.secrets_create.description.required" } : {})}
        />
      ) : null}
      {selected ? (
        <SelectField
          label={t("screens.secretTransfer.deliveryOf", { name: label })}
          value={draft.delivery}
          options={(["always", "ask"] as const).map((d) => ({ value: d, label: t(DELIVERY_KEYS[d]) }))}
          onChange={(next) => onChange({ delivery: next as Delivery })}
        />
      ) : null}
      {selected && own !== null ? (
        <fieldset className="nd-choices" data-part="entry-projects">
          <legend>{t("screens.secretTransfer.projectsOf", { name: label })}</legend>
          <ProjectChoices frame={frame} projects={projects} chosen={own} onToggle={(id, on) => onChange({ projects: on ? [...own, id] : own.filter((other) => other !== id) })} />
        </fieldset>
      ) : null}
    </div>
  );
}

function CandidateRow({ candidate, children }: { candidate: Candidate; children?: React.ReactNode }) {
  const { t, locale } = useI18n();
  const label = candidate.name ?? (candidate.tool === null ? t("screens.secretTransfer.unnamed") : t("screens.secretTransfer.toolLogin", { tool: candidate.tool }));
  return (
    <li data-candidate={candidate.name ?? candidate.location}>
      <span className="nd-secret-candidate-name">{label}</span>
      <span>{t(KIND_KEYS[candidate.kind])}</span>
      <code>{candidate.location}</code>
      {candidate.bytes === null ? null : <span>{t("screens.secretTransfer.bytes", { bytes: formatNumber(candidate.bytes, locale) })}</span>}
      <span>{t(REASON_KEYS[candidate.reason])}</span>
      {children}
    </li>
  );
}

// 確定した転送の、候補ごとの結果。PC が値を送るまでは待ちを出し、期限を過ぎたらもう一度登録するよう出す
function Results({ transfer, group }: { transfer: Transfer; group: GroupScope | undefined }) {
  const { t } = useI18n();
  // 登録先の名前。1 つだけの人には出さない
  const placeOf = ({ account_group }: Entry): string | null => {
    if (group === undefined || account_group === undefined) return null;
    return group.places.find(({ value }) => value === account_group)?.label ?? t("screens.accountGroups.gone");
  };
  return (
    <div data-part="transfer-results" data-state={transfer.state}>
      <h3>{t("screens.secretTransfer.resultsTitle")}</h3>
      {transfer.state === "confirmed" ? <WorkingNote label={t("screens.secretTransfer.delivering")} /> : null}
      {transfer.state === "expired" ? <p className="nd-note">{t("screens.secretTransfer.expired")}</p> : null}
      <ul className="nd-secret-candidates">
        {transfer.entries.map((entry, i) => (
          <li key={i} data-result={entry.target.name}>
            <code>{entry.target.name}</code>
            {placeOf(entry) === null ? null : <span data-part="result-group"> {t("screens.secretTransfer.resultIn", { group: placeOf(entry) ?? "" })} </span>}
            <ResultBadge entry={entry} state={transfer.state} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ResultBadge({ entry, state }: { entry: Entry; state: Transfer["state"] }) {
  const { t } = useI18n();
  const { result } = entry;
  if (result === null) return state === "delivered" ? <StatusBadge tone="waiting" labelKey="screens.secretTransfer.unknown" /> : null;
  if (result.status !== "refused") return <StatusBadge tone="done" labelKey={result.status === "replaced" ? "screens.secretTransfer.replaced" : "screens.secretTransfer.registeredNow"} />;
  return (
    <>
      <StatusBadge tone="failed" labelKey="screens.secretTransfer.refused" />
      <span>{t(PROBLEM_KEYS[result.reason ?? "conflict"])}</span>
    </>
  );
}
