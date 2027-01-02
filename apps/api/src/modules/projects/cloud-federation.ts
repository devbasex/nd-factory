import { projectCodec, type ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { cloudSubject } from "../cloud-oidc/tokens.ts";
import { failed } from "../teams/rules.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { ownedProject } from "./rows.ts";

// cloud_federations.update と、projects.get に載せるクラウドの連携（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）

type Settings = NonNullable<ProjectRow["cloud_federation"]>;
type Delivery = NonNullable<Settings["aws"]>["delivery"];
type CloudSetting = { readonly delivery: Delivery } & (
  | { readonly cloud: "aws"; readonly role_arn: string | null }
  | { readonly cloud: "gcp"; readonly provider: string | null; readonly service_account: string | null }
);
type Item = CloudSetting & { readonly project_id: string; readonly version: number };

const refuse = (reason: string): HandlerOutput => ({ result: failed(409, reason), writes: [] });

/** フロントが読む連携の設定。連携を使わない設置では null で、フロントは項目を出さない */
export function cloudFederationView({ cloudIssuer }: Pick<ProjectModuleDeps, "cloudIssuer">, row: ProjectRow, teamId: string) {
  if (cloudIssuer === undefined) return null;
  const { aws, gcp } = row.cloud_federation ?? {};
  return {
    issuer: cloudIssuer,
    subject: cloudSubject(teamId, row.project_id),
    aws: aws === undefined ? null : { role_arn: aws.role_arn, delivery: aws.delivery },
    gcp: gcp === undefined ? null : { provider: gcp.provider, service_account: gcp.service_account ?? null, delivery: gcp.delivery },
  };
}

// 送った内容のクラウドの設定。消すなら undefined
function settingOf(item: CloudSetting): Settings[CloudName] {
  const { delivery } = item;
  if (item.cloud === "aws") return item.role_arn === null ? undefined : { role_arn: item.role_arn, delivery };
  if (item.provider === null) return undefined;
  return { provider: item.provider, ...(item.service_account === null ? {} : { service_account: item.service_account }), delivery };
}

/** クラウドの連携の設定を外した行 */
export function withoutCloudFederation(row: ProjectRow): ProjectRow {
  const { cloud_federation: _settings, ...rest } = row;
  return rest;
}

/** クラウド 1 つの設定を入れ替えた行。もう一方のクラウドは変えない */
export function withCloudSetting(row: ProjectRow, item: CloudSetting): ProjectRow {
  const { [item.cloud]: _before, ...others } = row.cloud_federation ?? {};
  const setting = settingOf(item);
  const settings = setting === undefined ? others : { ...others, [item.cloud]: setting };
  return Object.keys(settings).length === 0 ? withoutCloudFederation(row) : { ...row, cloud_federation: settings };
}

export const cloudFederationsUpdateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Item;
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    if (deps.cloudIssuer === undefined) return refuse("cloud_federation_unconfigured");
    const { project } = owned;
    if (project.row.version !== item.version) return refuse("version_mismatch");
    const write = replaceRead({ table: "projects", codec: projectCodec, read: project, next: withCloudSetting(project.row, item), onConflict: "version_mismatch" });
    return { result: { ok: true, item: { project_id: item.project_id, version: project.row.version + 1 } }, writes: [write, owned.seatCheck] };
  };
