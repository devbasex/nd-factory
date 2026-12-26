import { FEATURE_FLAGS, type FlagDefinition } from "@nd-factory/contracts/feature-flags";
import { idOf } from "@nd-factory/contracts/ids";
import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useContext, useId, useMemo, useState } from "react";
import { useSearchParams } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow, RouteClient, RouteScreenProps, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { formatDate, formatDateTime } from "../../i18n/format.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { SelectField } from "../../ui/select-field.tsx";
import { TextField } from "../../ui/text-field.tsx";
import { reasonText, scopeName } from "../ndf-settings-scope.ts";
import { valueText } from "../ndf-settings-view.ts";
import { itemOn } from "../settings/served-items.ts";
import { SettingsFrame } from "../settings/settings-frame.tsx";
import { classifyRead, handleAuthReply, type ReadSpec, type ScreenReadView, useScreenRead } from "../shared/read.ts";
import { type SettingsAction, useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog, rowsOf } from "../shared/settings-parts.tsx";
import { environmentKey, SaasAdminContext } from "./saas-admin.ts";

// 設定の「SaaS 管理」（R26。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」、モックは docs/nd-factory/mock/feature-toggles/）。
// 一覧の上に環境の種類を出し、項目（フィーチャートグル・SaaS オーナー・開発者モード・操作の記録）を ?item= で 1 つずつ開く。
// 切り替えと外す操作に確認のダイアログを出さない（押し直せば戻せる）

type Flag = ListRow<"saas_flags.list">;
type Owner = ListRow<"saas_owners.list">;
type DeveloperMode = ListRow<"saas_developer_modes.list">;
type Record_ = ListRow<"saas_audit_records.list">;
type Client = RouteClient<"R26">;
type Item = "flags" | "owners" | "developer" | "history";

const ITEMS: readonly { id: Item; key: MessageKey }[] = [
  { id: "flags", key: "settings.saas.items.flags" },
  { id: "owners", key: "settings.saas.items.owners" },
  { id: "developer", key: "settings.saas.items.developer" },
  { id: "history", key: "settings.saas.items.history" },
];
const KIND_KEYS: Readonly<Record<Flag["kind"], MessageKey>> = { ops: "settings.saas.flags.kind.ops", release: "settings.saas.flags.kind.release", ndf: "settings.saas.flags.kind.ndf" };
const RETURN_TO = "/admin";
const onOff = (on: boolean) => (on ? "On" : "Off");
// 呼び名が空の利用者は、ID で見分ける
const nameOf = (row: { user_id: string; display_name: string }) => row.display_name || row.user_id;

export function AdminScreen({ client, io, self }: RouteScreenProps<"R26">) {
  const { t } = useI18n();
  const admin = useContext(SaasAdminContext);
  const [search, setSearch] = useSearchParams();
  const flags = useContext(FeatureFlagsContext);
  // フィーチャートグルで隠れた項目は、ボタンを出さず、URL で指しても開かない
  const items = ITEMS.filter(({ id }) => itemOn(id, flags));
  const item = items.find((i) => i.id === search.get("item"))?.id ?? "flags";
  const open = (id: Item) =>
    setSearch(
      (before) => {
        const next = new URLSearchParams(before);
        next.set("item", id);
        return next;
      },
      { replace: true },
    );
  return (
    <SettingsFrame tab="saas" items={[]}>
      <section className="nd-saas" data-part="saas">
        <p data-part="environment">
          <strong>{t(environmentKey(admin?.environmentKind ?? null))}</strong>
        </p>
        <div className="nd-saas-items" role="group" aria-label={t("settings.saas.items.label")}>
          {items.map(({ id, key }) => (
            <Button key={id} variant={id === item ? "primary" : "normal"} aria-current={id === item ? "true" : undefined} data-item={id} onClick={() => open(id)}>
              {t(key)}
            </Button>
          ))}
        </div>
        {item === "flags" ? <FlagsItem client={client} io={io} /> : null}
        {item === "owners" ? <OwnersItem client={client} io={io} self={self} /> : null}
        {item === "developer" ? <DeveloperItem client={client} io={io} /> : null}
        {item === "history" ? <HistoryItem client={client} io={io} /> : null}
      </section>
    </SettingsFrame>
  );
}

// 読み出しの状態（読み込み中・読めない・見つからない・空・つながらない）と、読めた行
function ReadBody<T>({ read, children }: { read: ScreenReadView<T[]>; children: (rows: T[]) => ReactNode }) {
  if (read.kind === "loading") return <Loading />;
  if (read.kind === "error") return <ErrorNotice code="unavailable" onRetry={read.reload} />;
  if (read.kind === "notFound" || read.kind === "held") return <EmptyState kind="notFound" nextTo="/" />;
  if (read.kind === "empty") return <EmptyState kind="empty" nextTo="/" />;
  if (read.kind !== "rows") return <EmptyState kind="offlineNotCached" nextTo="/" />;
  return <div data-state="rows">{children(read.value)}</div>;
}

function useList<Op extends "saas_flags.list" | "saas_owners.list" | "saas_developer_modes.list", T>(op: Op, client: Client, io: ScreenIo) {
  const spec = useMemo(
    (): ReadSpec<"R26", T[]> => ({ reads: [{ op, item: {}, pages: "all" }], offline: "unreadable", returnTo: RETURN_TO, select: (parts) => (parts[op] ?? []) as T[] }),
    [op],
  );
  return useScreenRead(spec, client, io);
}

/**
 * 利用者の ID か確認済みのメールアドレスの完全一致で 1 人を引く（saas_users.get）。当たらなければ「見つかりません」を、
 * 読めなければ失敗の文を出して null を返す
 */
async function findUser(client: Client, io: ScreenIo, action: SettingsAction, text: string): Promise<{ user_id: string; display_name: string } | null> {
  const value = text.trim();
  const query = idOf("usr").safeParse(value).success ? { user_id: value } : value.includes("@") && value.length <= 254 ? { email: value } : null;
  const notFound = () => {
    action.setNote({ key: "settings.saas.notFound", alert: true });
    return null;
  };
  if (query === null) return notFound();
  const reply = await client.call("saas_users.get", [query]).catch(() => null);
  if (reply === null) {
    action.setNote({ key: "settings.saas.failed", alert: true });
    return null;
  }
  await handleAuthReply(reply, io.auth, RETURN_TO);
  const verdict = classifyRead(reply, "get");
  if (verdict.kind === "notFound") return notFound();
  if (verdict.kind !== "rows") {
    action.setNote({ key: "settings.saas.failed", alert: true });
    return null;
  }
  return (verdict.results[0] as { item: { user_id: string; display_name: string } }).item;
}

// ---- フィーチャートグル ----

function FlagsItem({ client, io }: { client: Client; io: ScreenIo }) {
  const read = useList<"saas_flags.list", Flag>("saas_flags.list", client, io);
  const action = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "settings.saas.failed" });
  const online = io.online();
  return (
    <section data-part="flags">
      <ActionNotes action={action} online={online} />
      <ReadBody read={read}>
        {(flags) => (
          <ul className="nd-saas-flags">
            {flags.map((flag) => (
              <FlagRow key={flag.name} flag={flag} client={client} io={io} action={action} online={online} />
            ))}
          </ul>
        )}
      </ReadBody>
      <AskDialog action={action} />
    </section>
  );
}

type FlagUpdate = (values: { level: "global" | "user"; value: "on" | "off" | "unset"; user_id?: string }, version: number | null, done: Parameters<SettingsAction["run"]>[3], onDone?: () => void) => void;

/** nd-factory のフラグの定義。無い名前（新しい版が足したフラグ）は undefined */
const definitionOf = (name: string): FlagDefinition | undefined => (FEATURE_FLAGS as Readonly<Record<string, FlagDefinition>>)[name];

/** フラグの説明。NDF のフラグは、マシンの NDF の定義のまま。定義に無い名前（新しい版が足したフラグ）は、名前だけを出す */
function flagText({ name, ndf }: Flag, { t, locale }: ReturnType<typeof useI18n>): string {
  if (ndf !== undefined) return ((locale === "en" ? ndf.description_en : null) ?? ndf.description) || name;
  const definition = definitionOf(name);
  return definition === undefined ? name : t(definition.descriptionKey as MessageKey);
}

function FlagRow({ flag, client, io, action, online }: { flag: Flag; client: Client; io: ScreenIo; action: SettingsAction; online: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const { ndf } = flag;
  const text = flagText(flag, i18n);
  // どのマシンの NDF の定義にも無いフラグは、値を外すことだけができる
  const locked = ndf?.editable === false;
  // 全体の値を決めていなければ、実際に効く定義の既定値を見せる
  const on = flag.global?.on ?? definitionOf(flag.name)?.defaultValue ?? false;
  const update: FlagUpdate = (values, version, done, onDone) =>
    action.run("saas_flags.update", { level: values.level, value: values.value }, { ids: { name: flag.name, ...(values.user_id === undefined ? {} : { user_id: values.user_id }) }, check: { version } }, done, onDone);
  const setGlobal = (next: "on" | "off" | "unset") =>
    update({ level: "global", value: next }, flag.global?.version ?? null, next === "unset" ? { key: "settings.saas.flags.ndf.unsetDone", params: { name: text } } : { key: "settings.saas.flags.switched", params: { name: text, value: onOff(next === "on") } });
  return (
    <li className="nd-saas-flag" data-flag={flag.name}>
      <div className="nd-saas-flag-head">
        <div>
          <strong>{text}</strong> <code>{flag.name}</code>
          <p className="nd-note">
            <span data-part="kind">{t(KIND_KEYS[flag.kind])}</span>
            {" ・"}
            {t("settings.saas.flags.usersCount", { count: flag.users.length })}
            {flag.remove_by === null ? null : ` ・${t("settings.saas.flags.removeBy", { date: formatDate(flag.remove_by, i18n) })}`}
          </p>
        </div>
        {ndf !== undefined ? null : (
          <input
            type="checkbox"
            role="switch"
            checked={on}
            disabled={!online || action.busy}
            aria-label={t("settings.saas.flags.globalOf", { name: text })}
            onChange={(event) => setGlobal(event.target.checked ? "on" : "off")}
          />
        )}
      </div>
      {ndf === undefined ? null : (
        <>
          <NdfScope flag={flag} locked={locked} disabled={!online || action.busy} onChange={setGlobal} />
          <NdfReadings readings={ndf.readings} />
        </>
      )}
      {/* 運用のトグル（外へ出るもの）は、切り替えに確認を出さない代わりに、取り消せないことをいつも書く */}
      {flag.kind === "ops" ? (
        <p className="nd-note" data-part="ops-warning">
          {t("settings.saas.flags.opsWarning")}
        </p>
      ) : null}
      <FlagUsers flag={flag} client={client} io={io} action={action} online={online} locked={locked} update={update} />
    </li>
  );
}

/** NDF のフラグの、全体の値の欄。locked は、値を外すことだけができるか */
function NdfScope({ flag, locked, disabled, onChange }: { flag: Flag; locked: boolean; disabled: boolean; onChange: (value: "on" | "off" | "unset") => void }) {
  const { t } = useI18n();
  return (
    <>
      {/* 「決めない」と Off は違う（Off はほかのスコープの On も止める）ので、2 択のスイッチにしない */}
      <SelectField
        label={t("settings.saas.flags.globalOf", { name: flag.name })}
        value={flag.global === null ? "unset" : flag.global.on ? "on" : "off"}
        options={[
          { value: "unset", label: t("settings.saas.flags.ndf.unset") },
          { value: "on", label: "On", disabled: locked },
          { value: "off", label: "Off", disabled: locked },
        ]}
        disabled={disabled || (locked && flag.global === null)}
        onChange={(v) => onChange(v === "on" ? "on" : v === "off" ? "off" : "unset")}
      />
      {locked ? (
        <p className="nd-note" data-part="ndf-locked">
          {t("settings.saas.flags.ndf.locked")}
        </p>
      ) : null}
    </>
  );
}

/** 利用者ごとの値。開いて、足すか外す */
function FlagUsers({ flag, client, io, action, online, locked, update }: { flag: Flag; client: Client; io: ScreenIo; action: SettingsAction; online: boolean; locked: boolean; update: FlagUpdate }) {
  const { t } = useI18n();
  const usersId = useId();
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState("");
  const [value, setValue] = useState<"on" | "off">("on");
  const add = async () => {
    const user = await findUser(client, io, action, who);
    if (user === null) return;
    const before = flag.users.find((u) => u.user_id === user.user_id);
    update({ level: "user", value, user_id: user.user_id }, before?.version ?? null, { key: "settings.saas.flags.added", params: { name: nameOf(user), value: onOff(value === "on") } }, () => setWho(""));
  };
  return (
    <>
      <Button aria-expanded={open} aria-controls={usersId} onClick={() => setOpen((v) => !v)}>
        {t(open ? "settings.saas.flags.usersClose" : "settings.saas.flags.users")}
      </Button>
      <div id={usersId} hidden={!open} data-part="users">
        {flag.users.length === 0 ? (
          <p className="nd-note">{t("settings.saas.flags.usersEmpty")}</p>
        ) : (
          <ul className="nd-queue">
            {flag.users.map((user) => (
              <li key={user.user_id} data-user={user.user_id}>
                <span>{t("settings.saas.flags.userValue", { name: nameOf(user), value: onOff(user.on) })}</span>
                <Button
                  needsConnection={!online}
                  disabled={action.busy}
                  aria-label={t("settings.saas.flags.unsetOf", { name: nameOf(user) })}
                  onClick={() => update({ level: "user", value: "unset", user_id: user.user_id }, user.version, "settings.saas.flags.removed")}
                >
                  {t("settings.saas.flags.unset")}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <TextField label={t("settings.saas.who")} value={who} onChange={setWho} />
        <SelectField label={t("settings.saas.flags.value")} value={value} options={[{ value: "on", label: "On" }, { value: "off", label: "Off" }]} onChange={(v) => setValue(v === "off" ? "off" : "on")} />
        <p>
          <Button needsConnection={!online} disabled={action.busy || locked || who.trim() === ""} onClick={() => void add()}>
            {t("settings.saas.flags.add")}
          </Button>
        </p>
      </div>
    </>
  );
}

/** 自分のマシンごとの、NDF が答えた今の値・決めたスコープ・使わなかった値。ここでは計算しない */
function NdfReadings({ readings }: { readings: NonNullable<Flag["ndf"]>["readings"] }) {
  const { t } = useI18n();
  if (readings.length === 0) return null;
  return (
    <ul className="nd-note" data-part="ndf-readings">
      {readings.map(({ machine_id, machine_name, setting }) => (
        <li key={machine_id}>
          {t("settings.saas.flags.ndf.reading", { machine: machine_name, value: valueText(t, setting, null), scope: scopeName(t, setting.scope) })}
          {setting.unused.map((unused, index) => (
            <span key={index} data-part="unused">
              {" ・"}
              {t("settings.saas.flags.ndf.unused", { scope: scopeName(t, unused.scope), value: valueText(t, unused, null), reason: reasonText(t, unused.reason) })}
            </span>
          ))}
        </li>
      ))}
    </ul>
  );
}

// ---- SaaS オーナー ----

function OwnersItem({ client, io, self }: { client: Client; io: ScreenIo; self: string | null }) {
  const { t } = useI18n();
  const admin = useContext(SaasAdminContext);
  const read = useList<"saas_owners.list", Owner>("saas_owners.list", client, io);
  const action = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "settings.saas.failed" });
  const online = io.online();
  const [who, setWho] = useState("");
  const owners = rowsOf(read);
  const add = async () => {
    const user = await findUser(client, io, action, who);
    if (user === null) return;
    if (owners !== "loading" && owners !== "unread" && owners.some((o) => o.user_id === user.user_id)) {
      action.setNote({ key: "settings.saas.owners.already", alert: false, params: { name: nameOf(user) } });
      return;
    }
    action.run("saas_owners.add", {}, { ids: { user_id: user.user_id } }, { key: "settings.saas.owners.added", params: { name: nameOf(user) } }, () => setWho(""));
  };
  // 自分を外したら、区分を消して設定の「アカウント」へ移す
  const remove = (owner: Owner) =>
    action.run("saas_owners.remove", undefined, { ids: { user_id: owner.user_id } }, { key: "settings.saas.owners.removed", params: { name: nameOf(owner) } }, () => {
      if (owner.user_id === self) admin?.leave();
    });
  return (
    <section data-part="owners">
      <ActionNotes action={action} online={online} />
      <ReadBody read={read}>
        {(rows) => (
          <ul className="nd-queue">
            {rows.map((owner) => (
              <li key={owner.user_id} data-owner={owner.user_id}>
                <span>
                  {nameOf(owner)}
                  {owner.user_id === self ? <span className="nd-note">{` ・${t("settings.saas.owners.you")}`}</span> : null}
                </span>
                <Button needsConnection={!online} disabled={action.busy} aria-label={t("settings.saas.owners.removeOf", { name: nameOf(owner) })} onClick={() => remove(owner)}>
                  {t("settings.saas.owners.remove")}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </ReadBody>
      <TextField label={t("settings.saas.who")} value={who} onChange={setWho} />
      <p>
        <Button variant="primary" needsConnection={!online} disabled={action.busy || who.trim() === ""} onClick={() => void add()}>
          {t("settings.saas.owners.add")}
        </Button>
      </p>
      <AskDialog action={action} />
    </section>
  );
}

// ---- 開発者モード ----

/** 本人が見られるプロジェクトごとの開発者モード（docs/nd-factory/local-browser.md の「開発者モード」）。並べるプロジェクトは API が絞る */
function DeveloperItem({ client, io }: { client: Client; io: ScreenIo }) {
  const { t } = useI18n();
  const read = useList<"saas_developer_modes.list", DeveloperMode>("saas_developer_modes.list", client, io);
  const action = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "settings.saas.failed" });
  const online = io.online();
  const update = ({ project_id, name }: DeveloperMode, on: boolean) =>
    action.run("saas_developer_modes.update", { on }, { ids: { project_id } }, { key: "settings.saas.developer.switched", params: { name, value: onOff(on) } });
  return (
    <section data-part="developer">
      <p className="nd-note" data-part="developer-note">
        {t("settings.saas.developer.note")}
      </p>
      <ActionNotes action={action} online={online} />
      <ReadBody read={read}>
        {(modes) => (
          <ul className="nd-saas-flags">
            {modes.map((mode) => (
              <li key={mode.project_id} className="nd-saas-flag" data-project={mode.project_id}>
                <div className="nd-saas-flag-head">
                  <strong>{mode.name}</strong>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={mode.on}
                    disabled={!online || action.busy}
                    aria-label={t("settings.saas.developer.of", { name: mode.name })}
                    onChange={(event) => update(mode, event.target.checked)}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </ReadBody>
      <AskDialog action={action} />
    </section>
  );
}

// ---- 操作の記録 ----

function HistoryItem({ client, io }: { client: Client; io: ScreenIo }) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R26", Record_[]> => ({
      reads: [{ op: "saas_audit_records.list", item: {}, pages: "first" }],
      offline: "unreadable",
      returnTo: RETURN_TO,
      select: (parts) => (parts["saas_audit_records.list"] ?? []) as Record_[],
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  return (
    <section data-part="history">
      <ReadBody read={read}>
        {(records) => (
          <>
            <ul className="nd-queue">
              {records.map((record) => (
                <RecordRow key={record.record_id} record={record} />
              ))}
            </ul>
            {read.loadMore === null ? null : (
              <p>
                <Button onClick={read.loadMore}>{t("settings.saas.history.more")}</Button>
              </p>
            )}
          </>
        )}
      </ReadBody>
    </section>
  );
}

function actorText(t: ReturnType<typeof useI18n>["t"], actor: Record_["actor"]): string {
  switch (actor.kind) {
    case "migration":
      return t("settings.saas.history.migration");
    case "system":
      return t("settings.saas.history.system");
    case "delegation":
      return t("settings.saas.history.delegation", { name: nameOf(actor) });
    case "mission":
      return actor.session_short_id === null ? t("settings.saas.history.missionUnnumbered", { name: nameOf(actor) }) : t("settings.saas.history.mission", { name: nameOf(actor), session: shortSessionId(actor.session_short_id) });
    case "human":
      return nameOf(actor);
  }
}

function changeText(t: ReturnType<typeof useI18n>["t"], change: Record_["changes"][number]): string {
  const value = (v: boolean | null) => (v === null ? t("settings.saas.history.unset") : onOff(v));
  switch (change.kind) {
    case "owner":
      return t(change.action === "add" ? "settings.saas.history.ownerAdd" : "settings.saas.history.ownerRemove", { name: nameOf(change) });
    case "developer_mode":
      return t("settings.saas.history.developerMode", { name: nameOf(change), project: change.project?.name ?? t("settings.saas.history.hiddenProject"), before: value(change.before), after: value(change.after) });
    case "flag": {
      const values = { flag: change.name, before: value(change.before), after: value(change.after) };
      if (change.level === "global") return t("settings.saas.history.global", values);
      return t("settings.saas.history.user", { ...values, name: change.user_id === undefined ? "" : nameOf({ user_id: change.user_id, display_name: change.display_name ?? "" }) });
    }
  }
}

function RecordRow({ record }: { record: Record_ }) {
  const i18n = useI18n();
  const { t } = i18n;
  const who = actorText(t, record.actor);
  return (
    <li data-record={record.record_id}>
      <span>
        {record.changes.map((change, index) => (
          <span key={index} className="nd-saas-change">
            {changeText(t, change)}
          </span>
        ))}
      </span>
      <span className="nd-note">{t("settings.saas.history.when", { who, at: formatDateTime(record.occurred_at, i18n) })}</span>
    </li>
  );
}
