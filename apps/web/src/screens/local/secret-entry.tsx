import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import type { SecretEntryChange, SecretEntryPlace } from "@nd-factory/contracts/rows/local/setting-proposals";
import { useMemo, useRef, useState } from "react";
import { generatePath, Link } from "react-router";
import type { FrameState, ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { routePath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { DELIVERY_KEYS, registeredTool, type Secret, type SecretHolder, SsoField, ssoErrors, type SsoValues, takesSso, tooLongValue, ValueField } from "../secret-parts.tsx";
import { ToolGuide } from "../secret-tools.tsx";
import { projectNameOf } from "../shared/decision.tsx";
import type { FieldErrors } from "../shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "../shared/read.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog, errorsOf } from "../shared/settings-parts.tsx";
import type { KeptDrafts } from "./kept-draft.ts";

// シークレットの入力のカード（docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」）。AI が書いた、値の無い案（種類 secret_entry）を
// 会話の末尾に出し、本人が入れた値をフロントから直に登録する。案の確定には、登録したシークレットの ID だけを送る。
// 値は部品の状態にだけ持ち、送ったら結果を待たずに消す。書きかけの置き場（kept）には、名前などの直した所だけを置く

type Plan = ListRow<"setting_plans.list">;
type PlanChange = Plan["changes"][number];
type Entry = Omit<PlanChange, "change"> & { readonly index: number; readonly change: SecretEntryChange };

/** 案のうち、入力のカードに出す変更 */
const secretEntriesOf = (plan: Plan): Entry[] => plan.changes.flatMap((entry, index) => (entry.change.kind === "secret_entry" ? [{ ...entry, change: entry.change, index }] : []));
/** 案の行にある名前。登録した後は、確定した名前 */
function plannedName(plan: Plan, index: number): string {
  const change = plan.changes[index]?.change;
  return change?.kind === "secret_entry" ? change.name : "";
}
/** 入力のカードを持つ案か */
export const hasSecretEntry = (plan: Plan): boolean => secretEntriesOf(plan).length > 0;

type Value = { readonly text: string; readonly sso: SsoValues };
const NO_VALUE: Value = { text: "", sso: { start_url: "", region: "" } };

/** 人が直した所。値は入れない。holder は選び直した登録先の種類 */
type Edits = { readonly names: Readonly<Record<number, string>>; readonly holder: SecretEntryPlace["holder"] | null; readonly delivery: Secret["delivery"] | null; readonly closed: boolean };
const NO_EDITS: Edits = { names: {}, holder: null, delivery: null, closed: false };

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

function placeLabel({ t }: Pick<I18n, "t">, frame: FrameState, place: SecretEntryPlace): string {
  if (place.holder === "user") return t("local.secretEntry.places.user");
  if (place.holder === "project") return t("local.secretEntry.places.project", { name: projectNameOf(frame, place.project_id) });
  return t("local.secretEntry.places.team", { name: frame.teams?.find(({ team_id }) => team_id === place.team_id)?.name ?? place.team_id });
}

const rejectedKey = (_status: number, reason: string): MessageKey => (reason === "name_taken" ? "local.secretEntry.nameTaken" : reasonKey(reason));

/** 送る 1 件。existing は、同じ名前で登録済みの行。value が null なら、登録済みの値のまま使う */
type Sending = { readonly index: number; readonly change: SecretEntryChange; readonly existing: Secret | undefined; readonly value: string | SsoValues | null };

type Props = { client: RouteClient<"R17">; io: ScreenIo; frame: FrameState; plan: Plan; kept: KeptDrafts; returnTo: string };

export function SecretEntryCard({ client, io, frame, plan, kept, returnTo }: Props) {
  const i18n = useI18n();
  const { t, locale } = i18n;
  const online = io.online();
  const keptName = `secret-entry:${plan.plan_id}`;
  const [edits, setEdits] = useState<Edits>(() => ({ ...NO_EDITS, ...(kept.read(keptName) as Partial<Edits> | null) }));
  const edit = (next: Partial<Edits>) => {
    setEdits({ ...edits, ...next });
    kept.write(keptName, { ...edits, ...next });
  };
  const [values, setValues] = useState<Readonly<Record<number, Value>>>({});
  const [errors, setErrors] = useState<Readonly<Record<number, FieldErrors>>>({});

  const entries = secretEntriesOf(plan);
  // 1 つの案のカードは、ツール・登録先・渡すときが同じ（API が案を受けるときに確かめる）
  const planned = entries[0]!.change;
  const tool = registeredTool(planned.tool ?? null);
  const places = placesFor(planned.place);
  const place = places.find(({ holder }) => holder === edits.holder) ?? planned.place;
  const delivery = edits.delivery ?? planned.delivery;
  const holderKey = JSON.stringify(holderOf(place));
  const spec = useMemo(
    (): ReadSpec<"R17", Secret[]> => ({ reads: [{ op: "secrets.list", item: JSON.parse(holderKey) as SecretHolder, pages: "all" }], offline: "unreadable", returnTo, select: (parts) => rowsOf<Secret>(parts["secrets.list"]) }),
    [holderKey, returnTo],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo, failed: "screens.secrets.failed", reload: read.reload, rejectedKey });
  const { busy } = action;

  // 用途が案に無ければ、登録のページと同じく、ツールの一覧の文を入れる
  const purpose = planned.description ?? tool?.description[locale];
  const changeOf = ({ index, change }: Entry): SecretEntryChange => {
    const description = change.description ?? purpose;
    return { ...change, place, delivery, name: (edits.names[index] ?? change.name).trim(), ...(description === undefined ? {} : { description }) };
  };
  const rows = entries.map((entry) => {
    const change = changeOf(entry);
    const existing = entry.state === "open" ? valueOf(read)?.find(({ name }) => name === change.name) : undefined;
    const kind = existing?.kind ?? change.secret_kind;
    const { text, sso } = values[entry.index] ?? NO_VALUE;
    const bySso = takesSso(change.name, kind);
    const written = bySso ? { start_url: sso.start_url.trim(), region: sso.region.trim() } : text;
    const isBlank = typeof written === "string" ? written === "" : written.start_url === "" && written.region === "";
    return { ...entry, change, existing, kind, bySso, text, sso, written, isBlank };
  });
  type Row = (typeof rows)[number];
  const open = rows.filter(({ state }) => state === "open");
  const filled = open.filter(({ isBlank }) => !isBlank);

  // 1 件ずつ、登録が確定してから案を確定し、次を送る。断られたら止まり、残りはカードに残る
  const send = ([first, ...rest]: readonly Sending[]): void => {
    if (first === undefined) return;
    const { index, change, existing, value } = first;
    const apply = (secretId: string) => action.run("setting_plans.apply", { index, change: { ...change, secret_id: secretId } }, { ids: { plan_id: plan.plan_id } }, "local.secretEntry.registered", () => send(rest));
    const registered = (item: Record<string, unknown>) => apply(String(item["secret_id"]));
    if (value === null) return existing === undefined ? undefined : apply(existing.secret_id);
    const holder = holderOf(place);
    if (existing !== undefined) return action.run("secrets.update", { value }, { ids: { ...holder, secret_id: existing.secret_id }, check: { version: existing.version } }, "local.secretEntry.registered", registered);
    return action.run("secrets.create", createValues(change, value), { ids: holder }, "local.secretEntry.registered", registered);
  };
  const register = () => {
    const found = Object.fromEntries(filled.flatMap((row) => {
      const wrong = errorsIn(row);
      return Object.keys(wrong).length === 0 ? [] : [[row.index, wrong]];
    }));
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setValues({});
    send(filled.map(({ index, change, existing, written }) => ({ index, change, existing, value: written })));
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

  const fieldsOf = (row: Row) => {
    const { index, change, existing, kind, bySso, text, sso } = row;
    const wrong = errors[index] ?? {};
    const position = tool?.names.indexOf(plannedName(plan, index)) ?? -1;
    const label = tool?.labels[position]?.[locale] ?? t("fields.secrets_create.value.label");
    return (
      <>
        <TextField label={t("fields.secrets_create.name.label")} value={edits.names[index] ?? change.name} saved={plannedName(plan, index)} onChange={(name) => edit({ names: { ...edits.names, [index]: name } })} {...(wrong["name"] === undefined ? {} : { errorKey: wrong["name"] })} />
        {existing === undefined ? null : (
          <div data-part="taken">
            <p className="nd-note">{t("local.secretEntry.taken", { name: change.name })}</p>
            {existing.has_value ? (
              <Button needsConnection={!online} disabled={busy} onClick={() => send([{ index, change, existing, value: null }])}>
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
  };

  const title = tool?.name[locale] ?? planned.name;
  if (edits.closed && open.length > 0) {
    return (
      <section data-part="secret-entry" aria-label={t("local.secretEntry.title")}>
        <p>{t("local.secretEntry.closed", { name: title })}</p>
        <Button onClick={() => edit({ closed: false })}>{t("local.secretEntry.reopen")}</Button>
      </section>
    );
  }
  const projectIds = place.holder === "project" ? null : place.project_ids;
  return (
    <section data-part="secret-entry" aria-label={t("local.secretEntry.title")}>
      <h2>{title}</h2>
      {rows.map((row) => (
        <div key={row.index} className="nd-secret-entry" data-entry={row.index} data-state={row.state}>
          {row.state === "open" ? (
            fieldsOf(row)
          ) : (
            <p>
              <code>{plannedName(plan, row.index)}</code> <StatusBadge tone="done" labelKey="screens.secrets.tools.entryDone" />
            </p>
          )}
        </div>
      ))}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
      {open.length === 0 ? null : (
        <>
          <p className="nd-note">{t("local.secretEntry.notKept")}</p>
          <SelectField label={t("local.secretEntry.place")} value={place.holder} disabled={busy} options={places.map((one) => ({ value: one.holder, label: placeLabel(i18n, frame, one) }))} onChange={(holder) => edit({ holder: holder as SecretEntryPlace["holder"] })} />
          {projectIds === null ? null : (
            <p className="nd-note">{t("local.secretEntry.projects", { names: projectIds.length === 0 ? t("local.settingPlans.none") : projectIds.map((id) => projectNameOf(frame, id)).join("・") })}</p>
          )}
          <SelectField label={t("fields.secrets_create.delivery.label")} value={delivery} disabled={busy} options={(["always", "ask"] as const).map((one) => ({ value: one, label: t(DELIVERY_KEYS[one]) }))} onChange={(next) => edit({ delivery: next as Secret["delivery"] })} />
          {purpose === undefined ? null : <p className="nd-note">{t("local.secretEntry.purpose", { text: purpose })}</p>}
          {tool === null ? null : (
            <details>
              <summary>{t("local.secretEntry.howToGet")}</summary>
              <ToolGuide tool={tool} />
            </details>
          )}
          <p className="nd-note">{t("screens.secrets.risk")}</p>
          <div className="nd-pane-actions">
            <Button variant="primary" needsConnection={!online} disabled={busy || read.kind === "loading" || filled.length === 0} onClick={register}>
              {t("screens.secrets.create")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => {
                setValues({});
                edit({ closed: true });
              }}
            >
              {t("local.secretEntry.decline")}
            </Button>
          </div>
          <p className="nd-note">
            {t("local.secretEntry.onPc")} <Link to={`${place.holder === "team" ? generatePath(routePath("R9"), { teamId: place.team_id }) : routePath("R14")}?item=secrets`}>{t("local.settingPlans.transferOpen")}</Link>
          </p>
        </>
      )}
    </section>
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
