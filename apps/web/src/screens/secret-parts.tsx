import { AWS_CONFIG_NAME, ssoRegion, ssoStartUrl } from "@nd-factory/contracts/aws-sso";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { secretValueBytes } from "@nd-factory/contracts/secret-rules";
import { type RegisteredTool, SECRET_TOOLS, toolOfName } from "@nd-factory/contracts/secret-tools";
import { useContext } from "react";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { FrameState, ListRow } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatNumber } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { SelectField } from "../ui/select-field.tsx";
import { TextField } from "../ui/text-field.tsx";
import { projectNameOf } from "./shared/decision.tsx";
import type { FieldErrors } from "./shared/form.ts";

// シークレットの一覧（secrets.tsx）・行と詳細（secret-detail.tsx）・登録（secret-new.tsx）・PC から転送（secret-transfer.tsx）が共有する、置き場の形と欄の部品

export type Secret = ListRow<"secrets.list">;
/** 置き場。操作のアイテムの、置き場を指す項目と同じ形 */
export type SecretHolder = { holder: "user" } | { holder: "project"; project_id: string } | { holder: "team"; team_id: string };

export const KIND_KEYS: Record<Secret["kind"], MessageKey> = { env: "screens.secrets.kinds.env", file: "screens.secrets.kinds.file" };
export const DELIVERY_KEYS: Record<Secret["delivery"], MessageKey> = { always: "screens.secrets.deliveries.always", ask: "screens.secrets.deliveries.ask" };

/** ID のツール。値を登録しないツールと、一覧に無い ID は null */
export const registeredTool = (id: string | null): RegisteredTool | null => SECRET_TOOLS.find((tool): tool is RegisteredTool => tool.id === id && "names" in tool) ?? null;
/** 名前が決まったツールの名前なら、そのツール */
export const toolNamed = (name: string): RegisteredTool | null => registeredTool(toolOfName(name.trim()));

/** 開いた欄と詳細の見出しの段。プロジェクトの設定では、節の見出し（h2）の中に開く */
export const headingOf = (holder: SecretHolder) => (holder.holder === "project" ? "h3" : "h2");

/** 渡す先に選べるプロジェクト。チームの置き場は、そのチームのものだけ */
export const candidatesOf = (frame: FrameState, holder: SecretHolder): string[] =>
  [...(frame.projectTeams ?? [])].flatMap(([id, teamId]) => (holder.holder === "team" && teamId !== holder.team_id ? [] : [id]));

/** シークレットを渡すプロジェクトの候補を、選ぶチェックボックスで並べる */
export function ProjectChoices({ frame, projects, chosen, onToggle }: { frame: FrameState; projects: readonly string[]; chosen: readonly string[]; onToggle: (id: string, on: boolean) => void }) {
  return (
    <>
      {projects.map((id) => (
        <label key={id}>
          <input type="checkbox" checked={chosen.includes(id)} onChange={(event) => onToggle(id, event.target.checked)} />
          <span>{projectNameOf(frame, id)}</span>
        </label>
      ))}
    </>
  );
}

/** 値を見られる人と、渡した値を読めるものの注意。登録の直前と一覧の上に出す。owner は一覧の上の、チームのオーナーへの文で、member は値を見られない人 */
export function RiskNote({ viewers }: { viewers: "user" | "team" | "owner" | "member" }) {
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("mfa") === true;
  if (!isOn) return <p className="nd-note">{t("screens.secrets.risk")}</p>;
  return (
    <>
      {/* 値を見られない人への文は、変更できない理由と合わせて一覧のすぐ上に出す */}
      {viewers === "member" ? null : (
        <p className="nd-note" data-part="viewers">
          {t(`screens.secretValue.viewers.${viewers}`)}
        </p>
      )}
      <p className="nd-note">{t("screens.secretValue.passRisk")}</p>
    </>
  );
}

/** 登録の直前の注意に出す、置き場ごとの値を見られる人 */
export const viewersOf = ({ holder }: SecretHolder) => (holder === "user" ? "user" : "team");

/** 値が上限を超えたときの、値の欄の理由 */
export const tooLongValue = (value: string): FieldErrors => (secretValueBytes(value) > SECRET_VALUE_MAX_BYTES ? { value: "fields.secrets_create.value.tooLong" } : {});

type ValueProps = { label: string; kind: Secret["kind"]; value: string; onChange: (value: string) => void; errorKey: MessageKey | undefined; busy: boolean; shown?: boolean };

/** 値の欄。shown なら、初めから見せて開く。ファイルは大きさを示し、上限を超えたら減らすよう案内する */
export function ValueField({ label, kind, value, onChange, errorKey, busy, shown = false }: ValueProps) {
  const { t, locale } = useI18n();
  const bytes = secretValueBytes(value);
  const max = formatNumber(SECRET_VALUE_MAX_BYTES, locale);
  return (
    <>
      <TextField label={label} value={value} onChange={onChange} errorKey={errorKey} secret={{ sending: busy, shown }} multiline={kind === "file"} />
      {kind === "file" && value !== "" ? <p className="nd-note">{t("screens.secrets.tools.size", { bytes: formatNumber(bytes, locale), max })}</p> : null}
      {bytes > SECRET_VALUE_MAX_BYTES ? (
        <p className="nd-error" role="alert" data-part="too-big">
          {t("screens.secrets.tools.tooBig", { max })}
        </p>
      ) : null}
    </>
  );
}

/** AWS の開始 URL とリージョン。欄に入力した形で持つ */
export type SsoValues = { start_url: string; region: string };
type SsoKey = keyof SsoValues;

/** 設定ファイルの中身の代わりに、開始 URL とリージョンの 2 つで登録できるか。API が 2 つの値を受ける名前と渡し方と同じ */
export const takesSso = (name: string, kind: Secret["kind"]) => name === AWS_CONFIG_NAME && kind === "file";

const SSO_FIELDS = {
  start_url: { shape: ssoStartUrl, label: "screens.secrets.sso.startUrl", required: "screens.secrets.sso.startUrlRequired", invalid: "screens.secrets.sso.startUrlInvalid" },
  region: { shape: ssoRegion, label: "screens.secrets.sso.region", required: "screens.secrets.sso.regionRequired", invalid: "screens.secrets.sso.regionInvalid" },
} as const;

/** 外れた欄の理由。操作の検査は 2 つをまとめて「値」の誤りにするので、欄ごとに照らす */
export function ssoErrors(values: Partial<SsoValues>): FieldErrors {
  const errors: Record<string, MessageKey> = {};
  for (const [key, text] of Object.entries(values) as [SsoKey, string][]) {
    const { shape, required, invalid } = SSO_FIELDS[key];
    if (text === "") errors[key] = required;
    else if (!shape.safeParse(text).success) errors[key] = invalid;
  }
  return errors;
}

type SsoFieldProps = { of: SsoKey; value: string; saved?: string; onChange: (value: string) => void; errors: FieldErrors; busy: boolean; shown?: boolean };

/** 開始 URL かリージョンの欄。開始 URL は、ほかのシークレットの値と同じく伏せる */
export function SsoField({ of, value, saved, onChange, errors, busy, shown = false }: SsoFieldProps) {
  const { t } = useI18n();
  return <TextField label={t(SSO_FIELDS[of].label)} value={value} saved={saved} onChange={onChange} errorKey={errors[of]} secret={of === "start_url" ? { sending: busy, shown } : undefined} />;
}

type PassingProps = { kind: Secret["kind"]; delivery: Secret["delivery"]; onKind: (kind: Secret["kind"]) => void; onDelivery: (delivery: Secret["delivery"]) => void };

/** 渡し方と渡すときの欄 */
export function PassingFields({ kind, delivery, onKind, onDelivery }: PassingProps) {
  const { t } = useI18n();
  return (
    <>
      <SelectField
        label={t("fields.secrets_create.kind.label")}
        value={kind}
        options={(["env", "file"] as const).map((k) => ({ value: k, label: t(KIND_KEYS[k]) }))}
        onChange={(next) => onKind(next as Secret["kind"])}
      />
      <SelectField
        label={t("fields.secrets_create.delivery.label")}
        value={delivery}
        options={(["always", "ask"] as const).map((d) => ({ value: d, label: t(DELIVERY_KEYS[d]) }))}
        onChange={(next) => onDelivery(next as Secret["delivery"])}
      />
      <p className="nd-note">{t("screens.secrets.deliveryNote")}</p>
    </>
  );
}
