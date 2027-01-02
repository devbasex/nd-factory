import { type Connector, CONNECTOR_RETURN_PATH } from "@nd-factory/contracts/connectors";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { StatusBadge } from "../ui/status-badge.tsx";
import { TextField } from "../ui/text-field.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { ConnectorResult, ConnectorsUnread, needsTeamApp } from "./me-connectors.tsx";
import { useCancel } from "./settings/settings-pane.tsx";
import { DifferenceGuide } from "./shared/difference-guide.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { type SettingsAction, usePressed, useSettingsAction } from "./shared/settings-action.ts";
import { AskDialog, errorsOf } from "./shared/settings-parts.tsx";
import { type Company, CompanyDomainsField, CompanySection, type CompanyValues, useCompanyDomains } from "./team-company.tsx";

// 設定の「チーム」のコネクタの項目（docs/nd-factory/connector-connections.md の「チームのページ」）。オーナーが、会社のドメインと使ってよい先を決め、種類ごとにチームの上限を選び、会社のアプリを登録・入れ替え・削除する。
// アプリの秘密は書くだけで、読む操作が無い。書いた値は欄の状態にだけ持ち、確定するか欄を閉じたら捨てる

type App = ListRow<"connector_apps.list">;
type LimitRow = ListRow<"connector_limits.list">;
type Limit = LimitRow["limit"];
/** hostedDomain は、オーナーの Google アカウントの会社のドメイン（hd） */
type TeamRows = { apps: App[]; limits: LimitRow[]; company: Company; hostedDomain: string | undefined };
/** 送る値。秘密を含む */
type Values = Record<string, unknown>;

const REFUSED: Readonly<Partial<Record<string, MessageKey>>> = {
  connector_app_unneeded: "screens.connectors.team.unneeded",
  domain_missing: "fields.connector_apps_create.company_domains.tooFew",
  feature_disabled: "screens.connectors.refused.disabled",
};
const rejectedKey = (_status: number, reason: string): MessageKey => REFUSED[reason] ?? reasonKey(reason);

// 選べる範囲と、選んだ後に出す文。上限が無ければ null
type LimitOption = { limit: Limit; label: MessageKey; done: MessageKey };
const LIMITS: readonly LimitOption[] = [
  { limit: null, label: "screens.connectors.team.limit.none", done: "screens.connectors.team.limit.toNone" },
  { limit: "read_only", label: "screens.connectors.team.limit.read_only", done: "screens.connectors.team.limit.toReadOnly" },
  { limit: "stopped", label: "screens.connectors.team.limit.stopped", done: "screens.connectors.team.limit.toStopped" },
];
// 書く道具の無い種類には、読み書きを選ばせない。読むだけの上限は、上限が無いのと同じになる
const READ_LIMITS: readonly LimitOption[] = [{ ...LIMITS[1]!, limit: null }, LIMITS[2]!];

// 会社の欄を開いている印と、会社の結果を出す所の印。種類の ID とは重ならない
const COMPANY = "#company";
/** つないだアカウントの会社を見分ける種類か。会社のドメインが要る */
const needsDomain = (type: Connector): boolean => type.type === "oauth" && type.company_claim !== undefined;

// 本人の行は、ドメインの初めの値に使うオーナーだけが読む
const rowsSpec = (teamId: string, returnTo: string, owner: boolean): ReadSpec<"R9", TeamRows> => ({
  reads: [
    { op: "connector_apps.list", item: { team_id: teamId }, pages: "all" },
    { op: "connector_limits.list", item: { team_id: teamId }, pages: "all" },
    { op: "connector_companies.get", item: { team_id: teamId } },
    ...(owner ? [{ op: "users.get" as const, item: {} }] : []),
  ],
  offline: "unreadable",
  returnTo,
  select: (parts) => ({
    apps: rowsOf<App>(parts["connector_apps.list"]),
    limits: rowsOf<LimitRow>(parts["connector_limits.list"]),
    company: parts["connector_companies.get"] as Company,
    hostedDomain: (parts["users.get"] as OneItem<"users.get"> | undefined)?.logins.find(({ idp }) => idp === "google")?.hosted_domain,
  }),
});

type Props = { client: RouteClient<"R9">; io: ScreenIo; teamId: string; returnTo: string; owner: boolean; types: readonly Connector[] };

/** types は使える種類（connectorsOn）。1 つも無ければ、読まずにそのことだけを出す */
export function TeamConnectors(props: Props) {
  const { t } = useI18n();
  return props.types.length === 0 ? <p className="nd-note">{t("screens.connectors.team.none")}</p> : <TeamConnectorList {...props} />;
}

function TeamConnectorList({ client, io, teamId, returnTo, owner, types }: Props) {
  const { t, locale } = useI18n();
  const read = useScreenRead(useMemo(() => rowsSpec(teamId, returnTo, owner), [teamId, returnTo, owner]), client, io);
  const sent = useSettingsAction(client, io, { returnTo, failed: "screens.connectors.failed", rejectedKey });
  const { run, recheck } = usePressed(sent);
  const action: SettingsAction = { ...sent, recheck };
  const online = io.online();
  const { reload } = read;
  // つながらないまま開いたら、つながったときに読む
  const isUnreadOffline = online && read.kind === "offline";
  useEffect(() => {
    if (isUnreadOffline) reload();
  }, [isUnreadOffline, reload]);
  // 結果を出す行と、欄を開いている種類と、削除を確かめている種類
  const [at, setAt] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const rows = valueOf(read);
  const appOf = (connector: string) => rows?.apps.find((app) => app.connector === connector);
  const nameOf = (connector: string | null) => types.find(({ id }) => id === connector)?.name[locale] ?? "";
  const press = (op: "create" | "update" | "delete", connector: string, values: Values | undefined, done: MessageKey) => {
    const version = appOf(connector)?.version;
    setAt(connector);
    run(`connector_apps.${op}`, values, { ids: { team_id: teamId, connector }, ...(op === "create" || version === undefined ? {} : { check: { version } }) }, { key: done, params: { name: nameOf(connector) } }, () => setOpenId(null));
  };
  const chooseLimit = ({ connector, version }: LimitRow, { limit, done }: LimitOption) => {
    setAt(connector);
    run("connector_limits.update", { limit }, { ids: { team_id: teamId, connector }, check: { version } }, { key: done, params: { name: nameOf(connector) } });
  };
  const saveCompany = ({ version }: Company, values: CompanyValues) => {
    setAt(COMPANY);
    run("connector_companies.update", values, { ids: { team_id: teamId }, check: { version } }, "screens.connectors.team.company.saved", () => setOpenId(null));
  };
  const toggle = (connector: string) => {
    sent.setNote(null);
    setOpenId(openId === connector ? null : connector);
  };
  const remove = () => {
    if (deleting === null) return;
    setDeleting(null);
    press("delete", deleting, undefined, "screens.connectors.team.deleted");
  };

  return (
    <>
      <DifferenceGuide at="connectors" />
      <p className="nd-note">{t("screens.connectors.team.lead")}</p>
      <ConnectorsUnread connectors={{ read }} online={online} />
      {rows === null ? null : (
        <section data-part="team-company" aria-label={t("screens.connectors.team.company.title")}>
          <strong>{t("screens.connectors.team.company.title")}</strong>
          <p className="nd-note">{t("screens.connectors.team.company.lead")}</p>
          <CompanySection
            {...{ owner, online }}
            company={rows.company}
            hostedDomain={rows.hostedDomain}
            isDomainNeeded={rows.company.company_domains.length === 0 && types.some((type) => needsDomain(type) && appOf(type.id) !== undefined)}
            busy={action.busy}
            open={openId === COMPANY}
            onToggle={() => toggle(COMPANY)}
            onSave={(values) => saveCompany(rows.company, values)}
          />
          {at === COMPANY ? <ConnectorResult action={action} online={online} /> : null}
        </section>
      )}
      <ul className="nd-plugin-rows" data-part="team-connectors">
        {types.map((type) => {
          const { id } = type;
          const app = appOf(id);
          const limit = rows?.limits.find(({ connector }) => connector === id);
          return (
            <li key={id} data-connector={id}>
              <TypeRow {...{ type, app, owner, online }} isRead={rows !== null} busy={action.busy} open={openId === id} onToggle={() => toggle(id)} onDelete={() => setDeleting(id)} />
              {limit === undefined ? null : <LimitChoice type={type} name={nameOf(id)} limit={limit.limit} owner={owner} disabled={!online || action.busy} onChoose={(choice) => chooseLimit(limit, choice)} />}
              {owner && openId === id && rows !== null ? (
                <AppForm
                  type={type}
                  name={nameOf(id)}
                  company={rows.company}
                  hostedDomain={rows.hostedDomain}
                  isReplacing={app !== undefined}
                  busy={action.busy}
                  online={online}
                  onCancel={() => toggle(id)}
                  onSend={(values) => (app === undefined ? press("create", id, values, "screens.connectors.team.created") : press("update", id, values, "screens.connectors.team.replaced"))}
                />
              ) : null}
              {at === id ? <ConnectorResult action={action} online={online} /> : null}
            </li>
          );
        })}
      </ul>
      <AskDialog action={action} />
      <ConfirmDialog
        reason="lost"
        open={deleting !== null}
        title={t("screens.connectors.team.deleteTitle", { name: nameOf(deleting) })}
        body={t("screens.connectors.team.deleteBody", { name: nameOf(deleting) })}
        confirmLabel={t("screens.connectors.team.delete")}
        danger
        onConfirm={remove}
        onClose={() => setDeleting(null)}
      />
    </>
  );
}

type TypeRowProps = { type: Connector; app: App | undefined; owner: boolean; online: boolean; isRead: boolean; busy: boolean; open: boolean; onToggle: () => void; onDelete: () => void };

/** 種類の 1 行。登録の有無は、読めてから出す。変える操作はオーナーにだけ出す */
function TypeRow({ type, app, owner, online, isRead, busy, open, onToggle, onDelete }: TypeRowProps) {
  const { t, locale } = useI18n();
  const name = type.name[locale];
  const needsApp = needsTeamApp(type);
  const openKey = app === undefined ? "screens.connectors.team.register" : "screens.connectors.team.replace";
  return (
    <div className="nd-plugin-offer">
      <div>
        <strong>{name}</strong> {!needsApp || !isRead ? null : app === undefined ? <StatusBadge tone="neutral" labelKey="screens.connectors.team.states.missing" /> : <StatusBadge tone="done" labelKey="screens.connectors.team.states.registered" />}
        <p className="nd-note">
          {!needsApp ? (
            t("screens.connectors.team.unneeded")
          ) : !isRead ? (
            type.use[locale]
          ) : app === undefined ? (
            t("screens.connectors.team.missing")
          ) : (
            <>
              {t("screens.connectors.team.updatedAt")} <TimeText iso={app.updated_at} mode="absolute" />
            </>
          )}
        </p>
      </div>
      {!owner || !needsApp || !isRead ? null : (
        <div className="nd-plugin-kinds">
          <Button {...(app === undefined ? { variant: "primary" as const } : {})} data-opens={type.id} aria-label={t(`${openKey}Of`, { name })} aria-expanded={open} needsConnection={!online} busy={busy} onClick={onToggle}>
            {t(openKey)}
          </Button>
          {app === undefined ? null : (
            <Button aria-label={t("screens.connectors.team.deleteOf", { name })} needsConnection={!online} busy={busy} onClick={onDelete}>
              {t("screens.connectors.team.delete")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

type LimitChoiceProps = { type: Connector; name: string; limit: Limit; owner: boolean; disabled: boolean; onChoose: (choice: LimitOption) => void };

/** チームの上限。オーナーには選ぶ欄を、メンバーには今の範囲だけを出す */
function LimitChoice({ type, name, limit, owner, disabled, onChoose }: LimitChoiceProps) {
  const { t } = useI18n();
  const group = useId();
  const title = t("screens.connectors.team.limit.title", { name });
  const canWrite = type.tools.some(({ access }) => access === "write");
  const choices = canWrite ? LIMITS : READ_LIMITS;
  const chosen = !canWrite && limit === "read_only" ? null : limit;
  if (!owner) {
    const now = choices.find((choice) => choice.limit === chosen);
    return now === undefined ? null : (
      <p className="nd-note" data-part="limit">
        {title}: {t(now.label)}
      </p>
    );
  }
  return (
    <fieldset className="nd-field nd-plugin-projects" data-part="limit">
      <legend>{title}</legend>
      {choices.map((choice) => (
        <label key={choice.label}>
          <input type="radio" name={group} checked={choice.limit === chosen} disabled={disabled} onChange={() => onChoose(choice)} />
          {t(choice.label)}
        </label>
      ))}
    </fieldset>
  );
}

function ReturnUrl({ url }: { url: string }) {
  return (
    <p>
      <code>{url}</code> <CopyButton text={url} labelKey="screens.connectors.team.copyReturn" />
    </p>
  );
}

const GOOGLE_CONSOLE = "https://console.cloud.google.com";
// 有効にするサービス。API の名前は MCP サーバーの宛先から決まらないので、表で持つ。宣言の MCP サーバーがすべてあることは、テストが見る
const GOOGLE_SERVICES: readonly { name: string; host: string }[] = [
  { name: "Google Drive API", host: "drive.googleapis.com" },
  { name: "Google Docs API", host: "docs.googleapis.com" },
  { name: "Google Sheets API", host: "sheets.googleapis.com" },
  { name: "Google Slides API", host: "slides.googleapis.com" },
  { name: "Drive MCP API", host: "drivemcp.googleapis.com" },
  { name: "Docs MCP API", host: "docsmcp.googleapis.com" },
  { name: "Sheets MCP API", host: "sheetsmcp.googleapis.com" },
  { name: "Slides MCP API", host: "slidesmcp.googleapis.com" },
];

/** Google のアプリを作って登録する手順（docs/nd-factory/google-connection.md の「OAuth クライアントと、今のものから替える手順」） */
function GoogleAppSteps({ scopes, returnUrl }: { scopes: readonly string[]; returnUrl: string }) {
  const { t } = useI18n();
  const link = (path: string, label: string) => (
    <a href={`${GOOGLE_CONSOLE}${path}`} target="_blank" rel="noopener noreferrer">
      {label} ↗
    </a>
  );
  const scopeLines = scopes.join("\n");
  return (
    <>
      <p>{t("screens.connectors.team.google.lead")}</p>
      <ol data-part="google-app-steps">
        <li>
          {t("screens.connectors.team.google.services")} {link("/projectcreate", t("screens.connectors.team.google.openProject"))}
          <ul>
            {GOOGLE_SERVICES.map(({ name, host }) => (
              <li key={host}>{link(`/apis/library/${host}`, name)}</li>
            ))}
          </ul>
        </li>
        <li>
          {t("screens.connectors.team.google.audience")} {link("/auth/audience", t("screens.connectors.team.google.openAudience"))}
        </li>
        <li>
          {t("screens.connectors.team.google.scopes")} {link("/auth/scopes", t("screens.connectors.team.google.openScopes"))}
          <pre className="nd-tool-input">{scopeLines}</pre>
          <CopyButton text={scopeLines} labelKey="screens.connectors.team.google.copyScopes" />
        </li>
        <li>
          {t("screens.connectors.team.google.client")} {link("/auth/clients", t("screens.connectors.team.google.openClients"))}
          <ReturnUrl url={returnUrl} />
          <p>
            <strong>{t("screens.connectors.team.google.agent")}</strong>
          </p>
        </li>
        <li>{t("screens.connectors.team.google.register")}</li>
      </ol>
      <p className="nd-note">{t("screens.connectors.team.google.admin")}</p>
    </>
  );
}

type AppFormProps = { type: Connector; name: string; company: Company; hostedDomain: string | undefined; isReplacing: boolean; busy: boolean; online: boolean; onCancel: () => void; onSend: (values: Values) => void };

/** 登録と入れ替えの欄。閉じると、入力した秘密も消える */
function AppForm({ type, name, company, hostedDomain, isReplacing, busy, online, onCancel, onSend }: AppFormProps) {
  const { t } = useI18n();
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const domains = useCompanyDomains(company, hostedDomain);
  const hasDomains = !isReplacing && needsDomain(type);
  const opener = useRef<Element | null>(null);
  const cancel = () => {
    onCancel();
    if (opener.current instanceof HTMLElement) opener.current.focus();
  };
  const { box, request } = useCancel({ busy, onCancel: cancel });
  useEffect(() => {
    opener.current = document.activeElement;
    // 手順のリンクがあれば、欄より先に手順へ移す。欄へ移すと、幅の狭い端末で手順が上へ流れる
    box.current?.querySelector<HTMLElement>("a, input")?.focus();
  }, [box]);
  const submit = () => {
    // 決めてあるドメインを変えていなければ送らない。ほかのオーナーが後から変えた値を、上書きしないため
    const sentDomains = hasDomains && !domains.isKept ? { company_domains: domains.domains } : {};
    const checked = errorsOf(isReplacing ? "connector_apps.update" : "connector_apps.create", { client_id: clientId, client_secret: secret, ...sentDomains });
    setErrors(checked.errors ?? {});
    if (checked.errors === null) onSend(checked.values);
  };
  const returnUrl = `${window.location.origin}${CONNECTOR_RETURN_PATH}`;
  return (
    <div ref={box} className="nd-plugin-more" data-part="app-form">
      {type.id === "google_workspace" && type.type === "oauth" ? (
        <GoogleAppSteps scopes={[...new Set([...type.scopes.read, ...type.scopes.write])]} returnUrl={returnUrl} />
      ) : (
        <>
          <p>{t("screens.connectors.team.guide", { name })}</p>
          <ReturnUrl url={returnUrl} />
        </>
      )}
      {isReplacing ? <p className="nd-note">{t("screens.connectors.team.replaceNote")}</p> : null}
      <TextField label={t(isReplacing ? "screens.connectors.team.otherClientId" : "fields.connector_apps_create.client_id.label")} value={clientId} onChange={setClientId} errorKey={errors["client_id"]} />
      <TextField label={t("fields.connector_apps_create.client_secret.label")} value={secret} onChange={setSecret} errorKey={errors["client_secret"]} secret={{ sending: busy }} />
      {hasDomains ? <CompanyDomainsField field={domains} errorKey={errors["company_domains"]} /> : null}
      <div className="nd-plugin-kinds">
        <Button variant="primary" needsConnection={!online} busy={busy} onClick={submit}>
          {t(isReplacing ? "screens.connectors.team.replaceSend" : "screens.connectors.team.registerSend")}
        </Button>
        <Button onClick={request}>{t("common.cancel")}</Button>
      </div>
    </div>
  );
}
