import type { ReactNode } from "react";
import { useI18n, type I18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import type { StatusBadgeProps } from "../ui/status-badge.tsx";
import { PullBadge } from "./ndf-settings-edit.tsx";
import type { Pull } from "./ndf-settings-view.ts";
import { type Project, repositoriesLine, type Repository } from "./project-item.ts";
import type { UseCounts } from "./project-plugins.tsx";
import type { Secret } from "./secret-parts.tsx";
import type { SettingsItem } from "./settings/settings-frame.tsx";

// プロジェクトの設定の項目の、行に出す印と今の値と、項目の上の「足りないもの」の欄（docs/nd-factory/project-settings.md の「項目の行」）。
// このページで読んだ値だけから決め、読めていない項目には印も値も出さない

/** 項目と名前。並びは行の並びで、済んだかどうかで動かさない。値は ?item= と data-section に使う */
export const PROJECT_ITEMS = {
  repositories: "screens.projectSettings.sections.repositories",
  plugins: "settings.me.plugins",
  secrets: "settings.secrets.title",
  "cloud-federation": "screens.cloudFederation.title",
  "shared-documents": "screens.sharedDocuments.title",
  "session-image": "screens.projectSettings.sessionImage.title",
  "local-env": "local.env.title",
  name: "screens.projectSettings.sections.name",
  assignment: "screens.projectSettings.sections.assignment",
  danger: "screens.projectSettings.sections.danger",
} as const satisfies Record<string, MessageKey>;
export type ProjectItemId = keyof typeof PROJECT_ITEMS;

type Transfer = NonNullable<Project["transfer"]>;
export const TRANSFER_STATES: Record<Transfer["state"], { tone: StatusBadgeProps["tone"]; key: MessageKey }> = {
  stopping: { tone: "running", key: "screens.projectSettings.transferStates.stopping" },
  waiting: { tone: "waiting", key: "screens.projectSettings.transferStates.waiting" },
  withdrawn: { tone: "neutral", key: "screens.projectSettings.transferStates.withdrawn" },
};

export type RowFacts = {
  project: Project;
  repositories: readonly Repository[];
  teamName: string;
  // 本人が追加したものと、このプロジェクトで使うものの数。読めていなければ null
  plugins: UseCounts | null;
  // シークレットと、セッションのイメージの最後の Pull Request（無ければ "none"）。どちらも、読めていなければ null
  secrets: readonly Secret[] | null;
  imagePull: Pull | "none" | null;
  // 移管かその取り消しかアーカイブが、確定待ちにあるか
  pending: boolean;
  // 検証環境の状態。項目を出さない間は null
  localEnvs: ReactNode;
};

export type RowSummary = Pick<SettingsItem, "state" | "value">;

// 印を持たない項目
const UNMARKED: ReadonlySet<ProjectItemId> = new Set(["plugins", "local-env", "danger"]);

const UNKNOWN: RowSummary = { state: null, value: null };
const withoutValue = (secrets: readonly Secret[] | null): readonly Secret[] => (secrets ?? []).filter((secret) => !secret.has_value);
const missingText = (t: I18n["t"], names: readonly string[]): string => t("screens.projectSettings.need.secret", { name: names.join(" ・ ") });

function secretsRow(t: I18n["t"], secrets: readonly Secret[] | null): RowSummary {
  if (secrets === null) return UNKNOWN;
  if (secrets.length === 0) return { state: "unset", value: t("screens.secrets.empty") };
  const missing = withoutValue(secrets);
  if (missing.length > 0) return { state: "action", value: missingText(t, missing.map(({ name }) => name)) };
  return { state: "done", value: secrets.map(({ name }) => name).join(" ・ ") };
}

function imageRow(t: I18n["t"], pull: RowFacts["imagePull"]): RowSummary {
  if (pull === null) return UNKNOWN;
  if (pull === "none") return { state: "unset", value: t("screens.projectSettings.sessionImage.noPull") };
  return { state: pull.state === "conflict" ? "action" : "done", value: <PullBadge pull={pull} /> };
}

/** 項目ごとの印と今の値 */
export function rowSummaries(t: I18n["t"], { project, repositories, teamName, plugins, secrets, imagePull, pending, localEnvs }: RowFacts): Readonly<Record<ProjectItemId, RowSummary>> {
  const primary = repositories.find((r) => r.primary);
  const place = project.shared_document_repository;
  const clouds = (["aws", "gcp"] as const).filter((cloud) => project.cloud_federation?.[cloud] != null);
  const { transfer } = project;
  const moving = transfer === null ? [] : [t("screens.projectSettings.items.moving", { team: transfer.to_team_name, state: t(TRANSFER_STATES[transfer.state].key) })];
  return {
    repositories: primary === undefined ? UNKNOWN : { state: "done", value: repositoriesLine(t, primary.github_repo, repositories.length - 1) },
    // 本人だけの選択で、プロジェクトに足りないものではないので、印を付けない
    plugins: plugins === null ? UNKNOWN : { state: null, value: plugins.all === 0 ? t("screens.projectSettings.plugins.none") : t("screens.projectSettings.plugins.count", { used: plugins.used, count: plugins.all }) },
    secrets: secretsRow(t, secrets),
    "shared-documents": place === null ? { state: "unset", value: t("screens.sharedDocuments.none") } : { state: "done", value: place },
    "session-image": imageRow(t, imagePull),
    "cloud-federation": clouds.length === 0 ? { state: "unset", value: t("screens.cloudFederation.none") } : { state: "done", value: clouds.map((cloud) => t(`screens.cloudFederation.clouds.${cloud}`)).join(" ・ ") },
    "local-env": { state: null, value: localEnvs },
    name: { state: "done", value: project.name },
    assignment: { state: "done", value: [teamName, ...moving, ...(pending ? [t("pending.waiting")] : [])].join(" ・ ") },
    danger: { state: null, value: t("screens.projectSettings.items.danger") },
  };
}

type NeedProps = {
  // 出している項目
  shown: readonly ProjectItemId[];
  summaries: Readonly<Record<ProjectItemId, RowSummary>>;
  secrets: readonly Secret[] | null;
  onOpen: (item: ProjectItemId) => void;
  onPutValue: (secretId: string) => void;
};

/** 足りないもの。要対応は 1 件ずつ「対応する」を添え、無くても動く未設定は名前だけを並べる。オーナーにだけ出す */
export function NeedPanel({ shown, summaries, secrets, onOpen, onPutValue }: NeedProps) {
  const { t } = useI18n();
  const unset = shown.filter((item) => summaries[item].state === "unset");
  const actions = [
    ...withoutValue(secrets).map(({ secret_id, name }) => ({ key: secret_id, text: missingText(t, [name]), act: () => onPutValue(secret_id) })),
    ...(shown.includes("session-image") && summaries["session-image"].state === "action" ? [{ key: "session-image", text: t("screens.projectSettings.need.image"), act: () => onOpen("session-image") }] : []),
  ];
  const unread = shown.some((item) => !UNMARKED.has(item) && summaries[item].state === null);
  return (
    <section className="nd-need" aria-label={t("screens.projectSettings.need.title")} data-part="need">
      {actions.map(({ key, text, act }) => (
        <p key={key} data-need={key}>
          <strong>{text}</strong>
          <Button variant="primary" aria-label={`${t("settings.next.act")}: ${text}`} onClick={act}>
            {t("settings.next.act")}
          </Button>
        </p>
      ))}
      {unset.length === 0 ? null : (
        <p data-need="unset">
          <span className="nd-note">{t("screens.projectSettings.need.unset")}</span>
          {unset.map((item) => (
            <button key={item} type="button" className="nd-need-link" onClick={() => onOpen(item)}>
              {t(PROJECT_ITEMS[item])}
            </button>
          ))}
        </p>
      )}
      {actions.length + unset.length > 0 ? null : <p className="nd-note">{t(unread ? "screens.projectSettings.need.noneRead" : "screens.projectSettings.need.none")}</p>}
    </section>
  );
}
