import { allowedDomainOf } from "@nd-factory/contracts/allowed-domain";
import { useState } from "react";
import type { OneItem } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { TextField } from "../ui/text-field.tsx";
import { useCancel } from "./settings/settings-pane.tsx";
import type { FieldErrors } from "./shared/form.ts";
import { errorsOf } from "./shared/settings-parts.tsx";

// チームの会社のドメインと、使ってよい先の欄（docs/nd-factory/connector-connections.md の「チームのページ」）。
// 1 つの欄に、区切って 2 つ以上を入れる。値の形は操作の定義だけで検査する

export type Company = OneItem<"connector_companies.get">;
export type CompanyValues = Pick<Company, "company_domains" | "google_cloud_projects" | "aws_accounts">;

const textOf = (values: readonly string[]): string => values.join(", ");
const listOf = (text: string): string[] => [...new Set(text.split(/[\s,、]+/).filter((one) => one !== ""))];
const domainsIn = (text: string): string[] => [...new Set(listOf(text).map((one) => allowedDomainOf(one) ?? one))];

/** 会社のドメインの欄の値。まだ決めていなければ、オーナーの Google アカウントの会社（hd）から始める */
export function useCompanyDomains({ company_domains }: Company, hostedDomain: string | undefined) {
  const isUnset = company_domains.length === 0;
  const initial = isUnset ? (hostedDomain ?? "") : textOf(company_domains);
  const [text, setText] = useState(initial);
  // isKept は、決めてある値のまま変えていないこと
  return { text, setText, initial, isFromAccount: isUnset && initial !== "", isKept: !isUnset && text === initial, domains: domainsIn(text) };
}

export function CompanyDomainsField({ field, errorKey }: { field: ReturnType<typeof useCompanyDomains>; errorKey: MessageKey | undefined }) {
  const { t } = useI18n();
  return (
    <>
      <TextField label={t("fields.connector_companies_update.company_domains.label")} value={field.text} saved={field.initial} onChange={field.setText} errorKey={errorKey} />
      <p className="nd-note">{t(field.isFromAccount ? "screens.connectors.team.company.fromAccount" : "screens.connectors.team.company.domainsNote")}</p>
    </>
  );
}

type FormProps = { company: Company; hostedDomain: string | undefined; online: boolean; busy: boolean; onSave: (values: CompanyValues) => void };
/** isDomainNeeded は、会社を見分ける種類のアプリがあるのに、ドメインが空であること */
type SectionProps = FormProps & { owner: boolean; isDomainNeeded: boolean; open: boolean; onToggle: () => void };

/** 会社の値。だれにも見せ、変える操作はオーナーにだけ出す */
export function CompanySection({ owner, isDomainNeeded, open, onToggle, ...form }: SectionProps) {
  const { t } = useI18n();
  const { company, online, busy } = form;
  if (owner && isDomainNeeded) {
    return (
      <div className="nd-plugin-repository" data-part="company-domain-needed">
        <strong>{t("screens.connectors.team.company.neededTitle")}</strong>
        <p>{t("screens.connectors.team.company.neededBody")}</p>
        <CompanyForm {...form} />
      </div>
    );
  }
  const rows = [
    ["screens.connectors.team.company.domains", company.company_domains],
    ["fields.connector_companies_update.google_cloud_projects.label", company.google_cloud_projects],
    ["fields.connector_companies_update.aws_accounts.label", company.aws_accounts],
  ] as const;
  return (
    <>
      <dl>
        {rows.map(([label, values]) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>{values.length === 0 ? t("screens.connectors.team.states.missing") : textOf(values)}</dd>
          </div>
        ))}
      </dl>
      <p className="nd-note">{t("screens.connectors.team.company.destinationsNote")}</p>
      {!owner ? (
        <p className="nd-note">{t("screens.connectors.team.company.ownerOnly")}</p>
      ) : open ? (
        <CompanyForm {...form} onCancel={onToggle} />
      ) : (
        <Button aria-label={t("screens.connectors.team.company.editOf")} needsConnection={!online} busy={busy} onClick={onToggle}>
          {t("screens.connectors.team.company.edit")}
        </Button>
      )}
    </>
  );
}

/** 3 つの一覧をまとめて送る。onCancel が無ければ、ドメインだけを求める欄で、使ってよい先は今の値のまま送る */
function CompanyForm({ company, hostedDomain, online, busy, onSave, onCancel }: FormProps & { onCancel?: () => void }) {
  const { t } = useI18n();
  const domains = useCompanyDomains(company, hostedDomain);
  const [savedProjects, savedAccounts] = [textOf(company.google_cloud_projects), textOf(company.aws_accounts)];
  const [projects, setProjects] = useState(savedProjects);
  const [accounts, setAccounts] = useState(savedAccounts);
  const [errors, setErrors] = useState<FieldErrors>({});
  const { box, request } = useCancel({ busy, onCancel: () => onCancel?.() });
  const submit = () => {
    const values: CompanyValues = { company_domains: domains.domains, google_cloud_projects: listOf(projects), aws_accounts: listOf(accounts) };
    const checked = errorsOf("connector_companies.update", values);
    setErrors(checked.errors ?? {});
    if (checked.errors === null) onSave(values);
  };
  return (
    <div ref={box} className="nd-plugin-more" data-part="company-form">
      <CompanyDomainsField field={domains} errorKey={errors["company_domains"]} />
      {onCancel === undefined ? null : (
        <>
          <TextField label={t("fields.connector_companies_update.google_cloud_projects.label")} value={projects} saved={savedProjects} onChange={setProjects} errorKey={errors["google_cloud_projects"]} />
          <TextField label={t("fields.connector_companies_update.aws_accounts.label")} value={accounts} saved={savedAccounts} onChange={setAccounts} errorKey={errors["aws_accounts"]} />
          <p className="nd-note">{t("screens.connectors.team.company.separator")}</p>
        </>
      )}
      <div className="nd-plugin-kinds">
        <Button variant="primary" needsConnection={!online} busy={busy} onClick={submit}>
          {t("screens.connectors.team.company.save")}
        </Button>
        {onCancel === undefined ? null : <Button onClick={request}>{t("common.cancel")}</Button>}
      </div>
    </div>
  );
}
