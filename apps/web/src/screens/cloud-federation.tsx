import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { type ReactNode, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { CLOUD_COMMANDS } from "./cloud-guide.ts";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import type { SettingsAction } from "./shared/settings-action.ts";

// プロジェクトの設定の、クラウドの連携の節（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。クラウドごとに決め、消せる。
// 決めるのは持ち主だけで、メンバーには値だけを出す。連携を使わない設置では、呼び手が節ごと出さない

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "projects.get" }>;
type Project = Extract<ResultOf<GetOp>, { ok: true }>["item"];
type Federation = NonNullable<Project["cloud_federation"]>;
type Delivery = NonNullable<Federation["aws"]>["delivery"];
// 欄の名前と、保存済みの値。先頭の欄が、そのクラウドの連携を決める（空なら連携しない）
type Field = { readonly name: "role_arn" | "provider" | "service_account"; readonly saved: string; readonly optional?: true };

const OP = "cloud_federations.update";
const DELIVERIES: readonly { value: Delivery; key: MessageKey }[] = [
  { value: "always", key: "screens.secrets.deliveries.always" },
  { value: "ask", key: "screens.secrets.deliveries.ask" },
];

const FIELDS: Readonly<Record<CloudName, (federation: Federation) => readonly Field[]>> = {
  aws: ({ aws }) => [{ name: "role_arn", saved: aws?.role_arn ?? "" }],
  gcp: ({ gcp }) => [
    { name: "provider", saved: gcp?.provider ?? "" },
    { name: "service_account", saved: gcp?.service_account ?? "", optional: true },
  ],
};

type CloudProps = { project: Project; federation: Federation; cloud: CloudName; action: SettingsAction; online: boolean };

function CloudForm({ project, federation, cloud, action, online }: CloudProps) {
  const { t } = useI18n();
  const fields = FIELDS[cloud](federation);
  const setting = federation[cloud];
  const [texts, setTexts] = useState<Readonly<Record<string, string>>>(() => Object.fromEntries(fields.map(({ name, saved }) => [name, saved])));
  const [delivery, setDelivery] = useState<Delivery>(setting?.delivery ?? "always");
  const [errors, setErrors] = useState<FieldErrors>({});
  // まだ設定していないクラウドは、準備の手順を開いておく（fewer-actions.md の T6）
  const [guiding, setGuiding] = useState(setting === null);
  const run = (values: object, done: MessageKey) => action.run(OP, values, { ids: { project_id: project.project_id }, check: { version: project.version } }, done);

  const save = () => {
    // 空の欄は、要るものなら値を渡さずに必須の文言を出し、任意のものなら null にする
    const entries = fields.map(({ name, optional }) => [name, texts[name]?.trim() || (optional ? null : undefined)] as const);
    const values = { cloud, delivery, ...Object.fromEntries(entries.filter(([, value]) => value !== undefined)) };
    const invalid = fieldErrorsOf(checkFields(OP, values));
    setErrors(invalid ?? {});
    if (invalid === null) run(values, "screens.cloudFederation.saved");
  };
  const remove = () => run({ cloud, delivery, ...Object.fromEntries(fields.map(({ name }) => [name, null])) }, "screens.cloudFederation.removed");

  return (
    <>
      <p>
        <Button aria-expanded={guiding} onClick={() => setGuiding(!guiding)}>
          {t("screens.cloudFederation.guide")}
        </Button>
      </p>
      {guiding ? <Guide federation={federation} cloud={cloud} /> : null}
      {fields.map(({ name, saved }) => (
        <TextField
          key={name}
          label={t(`fields.cloud_federations_update.${name}.label`)}
          value={texts[name] ?? ""}
          onChange={(value) => setTexts({ ...texts, [name]: value })}
          errorKey={errors[name]}
          saved={saved}
        />
      ))}
      <SelectField
        label={t("fields.cloud_federations_update.delivery.label")}
        value={delivery}
        options={DELIVERIES.map(({ value, key }) => ({ value, label: t(key) }))}
        onChange={(value) => setDelivery(value as Delivery)}
      />
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={save}>
          {t("screens.cloudFederation.save")}
        </Button>
        {setting === null ? null : (
          <Button needsConnection={!online} disabled={action.busy} onClick={remove}>
            {t("screens.cloudFederation.remove")}
          </Button>
        )}
      </p>
    </>
  );
}

// 自分のクラウドに 1 回作る信頼の設定。発行者の URL とこのプロジェクトの値を埋めたコマンドを出す
function Guide({ federation, cloud }: { federation: Federation; cloud: CloudName }) {
  const { t } = useI18n();
  return (
    <div data-part="cloud-guide">
      <p className="nd-note">{t(`screens.cloudFederation.guides.${cloud}`)}</p>
      <ol>
        {CLOUD_COMMANDS[cloud](federation).map((command) => (
          <li key={command}>
            <div className="nd-scroll nd-code" tabIndex={0}>
              <pre>{command}</pre>
            </div>
            <CopyButton text={command} labelKey="copy.command" />
          </li>
        ))}
      </ol>
    </div>
  );
}

function CloudValues({ federation, cloud }: { federation: Federation; cloud: CloudName }): ReactNode {
  const { t } = useI18n();
  const setting = federation[cloud];
  if (setting === null) return <p>{t("screens.cloudFederation.none")}</p>;
  const delivery = DELIVERIES.find(({ value }) => value === setting.delivery)!;
  return (
    <DetailList
      items={[
        ...FIELDS[cloud](federation)
          .filter(({ saved }) => saved !== "")
          .map(({ name, saved }) => ({ name: t(`fields.cloud_federations_update.${name}.label`), value: saved })),
        { name: t("fields.cloud_federations_update.delivery.label"), value: t(delivery.key) },
      ]}
    />
  );
}

export function CloudFederationSection({ project, federation, owner, action, online }: Omit<CloudProps, "cloud"> & { owner: boolean }) {
  const { t } = useI18n();
  return (
    <section aria-label={t("screens.cloudFederation.title")} data-section="cloud-federation">
      <h2>{t("screens.cloudFederation.title")}</h2>
      <p className="nd-note">{t("screens.cloudFederation.lead")}</p>
      <p className="nd-note">{t("screens.cloudFederation.risk")}</p>
      {(["aws", "gcp"] as const).map((cloud) => (
        <div key={cloud} data-cloud={cloud}>
          <h3>{t(`screens.cloudFederation.clouds.${cloud}`)}</h3>
          {owner ? (
            // 保存した値が変わったときだけ欄を作り直し、もう一方のクラウドの書きかけを残す
            <CloudForm key={JSON.stringify(federation[cloud])} {...{ project, federation, cloud, action, online }} />
          ) : (
            <CloudValues {...{ federation, cloud }} />
          )}
        </div>
      ))}
      {owner ? <p className="nd-note">{t("screens.cloudFederation.removeNote")}</p> : null}
    </section>
  );
}
