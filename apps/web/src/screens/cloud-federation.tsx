import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { CopyButton } from "../ui/copy-button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { CLOUD_COMMANDS } from "./cloud-guide.ts";
import type { Project, ProjectItemProps } from "./project-item.ts";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type Change, type InstantSave, SaveResult, useInstantSave } from "./shared/instant-save.tsx";

// プロジェクトの設定の項目「クラウドの連携」の中身（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。クラウドごとに決め、消せる。
// 保存と「元に戻す」は共通の部品（shared/instant-save.tsx）を使い、結果をそのクラウドの欄のすぐ下に出す。
// 決めるのは持ち主だけで、メンバーには値だけを出す。連携を使わない設置では、呼び手が行ごと出さない

type Federation = NonNullable<Project["cloud_federation"]>;
type Delivery = NonNullable<Federation["aws"]>["delivery"];
// 変えるもの。2 つのクラウドの設定は、プロジェクトの 1 つの版を条件に変える
type Clouds = Pick<Federation, CloudName>;
type State = Clouds & { version: number };
// 欄の名前と、保存済みの値。先頭の欄が、そのクラウドの連携を決める（空なら連携しない）
type Field = { readonly name: "role_arn" | "provider" | "service_account"; readonly saved: string; readonly optional?: true };

const OP = "cloud_federations.update";
const DELIVERIES: readonly { value: Delivery; key: MessageKey }[] = [
  { value: "always", key: "screens.secrets.deliveries.always" },
  { value: "ask", key: "screens.secrets.deliveries.ask" },
];

const FIELDS: Readonly<Record<CloudName, (clouds: Clouds) => readonly Field[]>> = {
  aws: ({ aws }) => [{ name: "role_arn", saved: aws?.role_arn ?? "" }],
  gcp: ({ gcp }) => [
    { name: "provider", saved: gcp?.provider ?? "" },
    { name: "service_account", saved: gcp?.service_account ?? "", optional: true },
  ],
};

// クラウドの設定を送る形。設定が無ければ、欄をすべて null にして消す
const valuesOf = (cloud: CloudName, clouds: Clouds) => ({
  cloud,
  ...Object.fromEntries(FIELDS[cloud](clouds).map(({ name, saved }) => [name, saved === "" ? null : saved])),
  delivery: clouds[cloud]?.delivery ?? "always",
});
const settingKey = (cloud: CloudName, clouds: Clouds): string => JSON.stringify(valuesOf(cloud, clouds));

// 書きかけの欄。from は、書き始めたときの設定（settingKey）
type Draft = { texts: Readonly<Record<string, string>>; delivery: Delivery; from: string };

type CloudProps = ProjectItemProps & { federation: Federation; cloud: CloudName; save: InstantSave<State> };

function CloudForm({ project, federation, cloud, save, action, io }: CloudProps) {
  const { t } = useI18n();
  const online = io.online();
  const target = project.project_id;
  const fields = FIELDS[cloud](federation);
  const setting = federation[cloud];
  const now = settingKey(cloud, federation);
  // 書いていなければ null で、保存した値を出す。もう一方のクラウドの保存や、断られた保存では消さない
  const [draft, setDraft] = useState<Draft | null>(null);
  const { texts, delivery } = draft ?? { texts: Object.fromEntries(fields.map(({ name, saved }) => [name, saved])), delivery: setting?.delivery ?? "always" };
  const write = (next: Partial<Draft>) => setDraft({ texts, delivery, from: draft?.from ?? now, ...next });
  const [errors, setErrors] = useState<FieldErrors>({});
  // まだ設定していないクラウドは、準備の手順を開いておく（fewer-actions.md の T6）。押したら、押したとおりにする
  const [asked, setGuiding] = useState<boolean | null>(null);
  const guiding = asked ?? project.cloud_federation?.[cloud] == null;
  const saveButton = useRef<HTMLButtonElement>(null);
  const saving = save.saving(target, cloud);

  const press = (next: Clouds[CloudName], rest: Pick<Change<State>, "done" | "field">) => {
    // 前の結果を消し、「元に戻す」を最後の 1 つだけにする
    action.setNote(null);
    setErrors({});
    save.press({
      target,
      part: cloud,
      next: (state) => ({ ...state, [cloud]: next }),
      call: (after, base) => ({ op: OP, values: valuesOf(cloud, after), ids: { project_id: target }, check: { version: base.version } }),
      landed: (read, after) => settingKey(cloud, read) === settingKey(cloud, after),
      undo: { done: "screens.cloudFederation.undone" },
      // 送った後に書き足した分は残す
      onSaved: () => setDraft((current) => (current === draft ? null : current)),
      ...(saveButton.current === null ? {} : { origin: saveButton.current }),
      ...rest,
    });
  };
  const submit = () => {
    if (saving) return;
    // 空の欄は、要るものなら値を渡さずに必須の文言を出し、任意のものなら null にする
    const entries = fields.map(({ name, optional }) => [name, texts[name]?.trim() || (optional ? null : undefined)] as const);
    const values = Object.fromEntries([...entries.filter(([, value]) => value !== undefined), ["delivery", delivery]]);
    const invalid = fieldErrorsOf(checkFields(OP, { cloud, ...values }));
    if (invalid === null) press(values as Clouds[CloudName], { done: "screens.cloudFederation.saved", field: true });
    else setErrors(invalid);
  };
  const remove = () => {
    // 押したボタンは消えるので、残るボタンへフォーカスを移す
    saveButton.current?.focus();
    press(null, { done: "screens.cloudFederation.removed" });
  };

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
          onChange={(value) => write({ texts: { ...texts, [name]: value } })}
          errorKey={errors[name]}
          saved={saved}
        />
      ))}
      <SelectField
        label={t("fields.cloud_federations_update.delivery.label")}
        value={delivery}
        options={DELIVERIES.map(({ value, key }) => ({ value, label: t(key) }))}
        onChange={(value) => write({ delivery: value as Delivery })}
      />
      <p>
        <Button ref={saveButton} needsConnection={!online} disabled={action.busy} onClick={submit}>
          {t("screens.cloudFederation.save")}
        </Button>
        {setting === null ? null : (
          <Button needsConnection={!online} disabled={action.busy || saving} onClick={remove}>
            {t("screens.cloudFederation.remove")}
          </Button>
        )}
      </p>
      <SaveResult save={save} target={target} part={cloud} online={online} />
      {/* 書いている間にほかで変わったら、入力を残したまま、今の設定を並べる */}
      {draft === null || saving || draft.from === now ? null : (
        <div data-part="cloud-current">
          <p className="nd-note">{t("screens.cloudFederation.current")}</p>
          <CloudValues {...{ federation, cloud }} />
        </div>
      )}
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

/** open は、この項目を開いているか */
export function CloudFederationSection({ open, ...props }: Omit<CloudProps, "cloud" | "save"> & { open: boolean }) {
  const { t } = useI18n();
  const { project, owner, action, client, io, returnTo, read } = props;
  const save = useInstantSave<State, "R28">(client, io, {
    returnTo,
    routeProjectId: project.project_id,
    read,
    stateOf: () => ({ aws: props.federation.aws, gcp: props.federation.gcp, version: project.version }),
    versionOf: ({ version }) => version,
    confirmed: ({ version }, after) => ({ ...after, version: version as number }),
  });
  // 結果は、項目を閉じるか、ページのほかの項目を変えるまで残す
  useEffect(() => save.clear(), [open]);
  useEffect(() => {
    if (action.busy) save.clear();
  }, [action.busy]);
  const { aws, gcp } = save.shown(project.project_id) ?? props.federation;
  const federation = { ...props.federation, aws, gcp };
  return (
    <section aria-label={t("screens.cloudFederation.title")} data-section="cloud-federation">
      <p className="nd-note">{t("screens.cloudFederation.lead")}</p>
      <p className="nd-note">{t("screens.cloudFederation.risk")}</p>
      {(["aws", "gcp"] as const).map((cloud) => (
        <div key={cloud} data-cloud={cloud} data-save-part={cloud}>
          <h3>{t(`screens.cloudFederation.clouds.${cloud}`)}</h3>
          {owner ? <CloudForm {...props} {...{ federation, cloud, save }} /> : <CloudValues {...{ federation, cloud }} />}
        </div>
      ))}
      {owner ? <p className="nd-note">{t("screens.cloudFederation.removeNote")}</p> : null}
    </section>
  );
}
