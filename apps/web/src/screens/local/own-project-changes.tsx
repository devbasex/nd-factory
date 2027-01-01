import type { OwnProjectSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { ListRow } from "../../app/operations.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { DELIVERY_KEYS, KIND_KEYS, type Secret } from "../secret-parts.tsx";

// 設定の案のカードの、自分のプロジェクトの設定を変える種類（docs/nd-factory/mission-setting-plans.md の「自分のプロジェクトの設定を変える案」）。
// 確定の前に読む、変える前と後の値と、ほかへ及ぶこと

type PlanChange = ListRow<"setting_plans.list">["changes"][number];
type Values = PlanChange["before"];
type ChangeOf<Kind extends OwnProjectSettingChange["kind"]> = Extract<OwnProjectSettingChange, { kind: Kind }>;
export type ValueLine = { readonly label: string; readonly before: string; readonly after: string };

function secretLines(t: I18n["t"], { secret_kind, delivery, description }: ChangeOf<"secret_update">, before: Values): ValueLine[] {
  const none = t("local.settingPlans.none");
  const kindText = (kind: Secret["kind"] | undefined) => (kind === undefined ? none : t(KIND_KEYS[kind]));
  const deliveryText = (value: Secret["delivery"] | undefined) => (value === undefined ? none : t(DELIVERY_KEYS[value]));
  return [
    ...(secret_kind === undefined ? [] : [{ label: t("fields.secrets_update.kind.label"), before: kindText(before.secret_kind), after: kindText(secret_kind) }]),
    ...(delivery === undefined ? [] : [{ label: t("fields.secrets_update.delivery.label"), before: deliveryText(before.delivery), after: deliveryText(delivery) }]),
    ...(description === undefined ? [] : [{ label: t("fields.secrets_update.description.label"), before: before.description ?? none, after: description ?? none }]),
  ];
}

function cloudLines(t: I18n["t"], { aws, gcp }: ChangeOf<"cloud_federation">, before: Values): ValueLine[] {
  const none = t("local.settingPlans.none");
  const awsText = (value: typeof aws) => (value == null ? none : `${value.role_arn}（${t(DELIVERY_KEYS[value.delivery])}）`);
  const gcpText = (value: typeof gcp) => (value == null ? none : `${[value.provider, value.service_account].filter((part) => part !== null).join(" ")}（${t(DELIVERY_KEYS[value.delivery])}）`);
  return [...(aws === undefined ? [] : [{ label: "AWS", before: awsText(before.aws), after: awsText(aws) }]), ...(gcp === undefined ? [] : [{ label: "Google Cloud", before: gcpText(before.gcp), after: gcpText(gcp) }])];
}

/** 変える前の値と変えた後の値。消すものは、見出しの文で分かる */
export function ownValueLines(t: I18n["t"], change: OwnProjectSettingChange, before: Values): ValueLine[] {
  switch (change.kind) {
    case "secret_update":
      return secretLines(t, change, before);
    case "repository_documents":
      return [
        { label: t("local.settingPlans.own.branch"), before: before.doc_branch ?? t("local.settingPlans.own.defaultBranch"), after: change.doc_branch ?? t("local.settingPlans.own.defaultBranch") },
        { label: t("local.settingPlans.own.folders"), before: (before.doc_paths ?? []).join(" "), after: change.doc_paths.join(" ") },
      ];
    case "seat_update":
      return [{ label: t("local.settingPlans.own.role"), before: before.role === undefined ? t("local.settingPlans.unknown") : t(`settings.team.roles.${before.role}`), after: t(`settings.team.roles.${change.role}`) }];
    case "cloud_federation":
      return cloudLines(t, change, before);
    default:
      return [];
  }
}

/** 確定の前に読む、シークレットの置き場と、自分のプロジェクトのほかへ及ぶこと。無ければ何も出さない */
export function ReachNote({ entry: { change, names, state } }: { entry: Pick<PlanChange, "change" | "names" | "state"> }) {
  const { t } = useI18n();
  if (state !== "open") return null;
  switch (change.kind) {
    case "secret_update":
    case "secret_delete": {
      const { holder } = change.target;
      const name = (holder === "project" ? names.project : names.team) ?? t("local.settingPlans.unknown");
      return (
        <>
          <p className="nd-note">{t("local.settingPlans.own.place", { place: holder === "user" ? t("local.secretEntry.places.user") : t(`local.secretEntry.places.${holder}`, { name }) })}</p>
          <p className="nd-note">{t("local.settingPlans.own.otherProjects")}</p>
        </>
      );
    }
    case "repository_documents":
      return <p className="nd-note">{t("local.settingPlans.own.documents")}</p>;
    case "invitation_create":
    case "seat_update":
    case "seat_delete":
      return <p className="nd-note">{t("local.settingPlans.own.team", { team: names.team ?? t("local.settingPlans.unknown") })}</p>;
    default:
      return null;
  }
}
