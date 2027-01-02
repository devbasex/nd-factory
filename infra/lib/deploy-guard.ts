import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GuardConfig,
  checkAssembly,
  checkTemplateRoles,
  checkTemplateStage,
  checkTemplateTransforms,
  policyDigest,
} from "./assembly-check.ts";
import { type RecordState, confirmationStage, refusalReason } from "./confirmation-stage.ts";

// 反映の段で cdk deploy の直前に打つ検査。パイプラインのスタックの合成のときに束ねて反映の手順へ埋め込むので、
// 起点のブランチの変更からは変えられない。1 つでも満たさないか確かめられなければ反映しない。
// 既にある db-users を作り直す反映は、利用者の行が無いときだけ通す（#4 の決定 6）。ほかのデータを持つ資源を置き換えるか消す反映は、設定に期限の内の承認がある資源だけを通す（#187・#1982）。
// 反映の段に node_modules が無いため、node: の組み込みと AWS CLI だけを使う

export type AwsCli = (args: string[], env?: Record<string, string>) => Promise<{ status: number; stdout: string; stderr: string }>;

// 起点のブランチへの push のトリガーで始まった実行だけを反映する
const ALLOWED_TRIGGER = "WebhookV2";

type Decision = "allowed" | "denied";

// 反映のロールの CloudFormation の書き込みの期待。この設置のアプリのスタックの結果で、ほかのスタックは全部拒否
const STACK_SIMULATION_CASES: ReadonlyArray<{ actions: string[]; withRole: boolean; app: Decision }> = [
  { actions: ["UpdateStack", "CreateChangeSet"], withRole: true, app: "allowed" },
  { actions: ["UpdateStack", "CreateChangeSet"], withRole: false, app: "denied" },
  { actions: ["ExecuteChangeSet"], withRole: false, app: "allowed" },
  // スタックの削除と削除保護の変更は、アプリのスタックにも許さない（#187）
  { actions: ["DeleteStack"], withRole: true, app: "denied" },
  { actions: ["DeleteStack", "UpdateTerminationProtection"], withRole: false, app: "denied" },
];

// AWS CLI の失敗はエラーの種類だけを出す。応答の全文は記録へ出さない
export function errorCode(stderr: string): string {
  return /\(([A-Za-z0-9.]+)\)/.exec(stderr)?.[1] ?? "不明なエラー";
}

export async function awsJson<T>(aws: AwsCli, args: string[], env?: Record<string, string>): Promise<T> {
  const result = await aws([...args, "--output", "json"], env);
  const command = args.slice(0, 2).join(" ");
  if (result.status !== 0) throw new Error(`aws ${command} に失敗した（${errorCode(result.stderr)}）`);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    throw new Error(`aws ${command} の応答を読めない`);
  }
}

export async function checkTrigger(config: GuardConfig, executionId: string, aws: AwsCli): Promise<void> {
  const response = await awsJson<{ pipelineExecution?: { trigger?: { triggerType?: string } } }>(aws, [
    "codepipeline",
    "get-pipeline-execution",
    "--pipeline-name",
    config.pipelineName,
    "--pipeline-execution-id",
    executionId,
    "--region",
    config.region,
  ]);
  const type = response.pipelineExecution?.trigger?.triggerType;
  if (type !== ALLOWED_TRIGGER) {
    throw new Error(`起点のブランチへの push で始まった実行でない（始まり方 ${type ?? "不明"}）`);
  }
}

type Parameter = { Parameter?: { Value?: string; Version?: number } };

const getParameter = (config: GuardConfig, name: string) => ["ssm", "get-parameter", "--name", name, "--region", config.region];

async function recordState(config: GuardConfig, aws: AwsCli): Promise<RecordState> {
  const result = await aws([...getParameter(config, config.recordParameter), "--output", "json"]);
  if (result.status === 0) return "present";
  return errorCode(result.stderr) === "ParameterNotFound" ? "absent" : "unreadable";
}

// 版と SHA-256 の両方を比べる。消して作り直すと版は 1 から数え直される
export async function checkSettings(
  config: GuardConfig,
  expected: { version: string; sha256: string },
  aws: AwsCli,
): Promise<{ settings: unknown; record: RecordState }> {
  const { Parameter: parameter } = await awsJson<Parameter>(aws, getParameter(config, config.settingsParameter));
  if (typeof parameter?.Value !== "string") throw new Error("設定のパラメーターの値が無い");
  if (String(parameter.Version) !== expected.version) throw new Error("設定のパラメーターの版が準備のものと違う");
  // 準備と同じく、改行を足さない UTF-8 の値で数える
  if (createHash("sha256").update(parameter.Value, "utf8").digest("hex") !== expected.sha256) {
    throw new Error("設定のパラメーターの値が準備のものと違う");
  }
  let settings: unknown;
  try {
    settings = JSON.parse(parameter.Value);
  } catch {
    throw new Error("設定のパラメーターの値を JSON として読めない");
  }
  return { settings, record: await recordState(config, aws) };
}

const nameOfRole = (arn: string) => arn.slice(arn.lastIndexOf("/") + 1);

export async function checkExecutionRole(config: GuardConfig, aws: AwsCli): Promise<void> {
  const role = ["--role-name", nameOfRole(config.appArns.executionRole)];
  const attached = await awsJson<{ AttachedPolicies?: Array<{ PolicyArn?: string }> }>(aws, [
    "iam",
    "list-attached-role-policies",
    ...role,
  ]);
  // 実行の管理ポリシーは上限に収めるため 2 つに分けてある。順は問わず、ちょうどこの 2 つであることを確かめる
  const arns = (attached.AttachedPolicies ?? []).map((p) => p.PolicyArn).sort();
  const expected = [config.appArns.executionPolicy, config.appArns.localExecutionPolicy].sort();
  if (arns.length !== expected.length || arns.some((arn, i) => arn !== expected[i])) {
    throw new Error("実行のロールの管理ポリシーがアプリ専用の 2 つだけでない");
  }
  const inline = await awsJson<{ PolicyNames?: string[] }>(aws, ["iam", "list-role-policies", ...role]);
  if (inline.PolicyNames?.length !== 0) throw new Error("実行のロールにインラインポリシーがある");
}

// 同じ ARN のまま、デフォルトのバージョンを差し替えて権限を広げられるので、本文を承認した版と照らす
export async function checkPolicyDocuments(config: GuardConfig, aws: AwsCli): Promise<void> {
  const policies = [
    { what: "実行の管理ポリシー", arn: config.appArns.executionPolicy, digest: config.policyDigests.execution },
    { what: "2 つ目の実行の管理ポリシー", arn: config.appArns.localExecutionPolicy, digest: config.policyDigests.localExecution },
    { what: "権限の境界", arn: config.appArns.boundaryPolicy, digest: config.policyDigests.boundary },
  ];
  for (const { what, arn, digest } of policies) {
    const { Policy: policy } = await awsJson<{ Policy?: { DefaultVersionId?: string } }>(aws, ["iam", "get-policy", "--policy-arn", arn]);
    if (!policy?.DefaultVersionId) throw new Error(`${what}のデフォルトのバージョンが分からない`);
    const { PolicyVersion: version } = await awsJson<{ PolicyVersion?: { Document?: unknown } }>(aws, [
      "iam",
      "get-policy-version",
      "--policy-arn",
      arn,
      "--version-id",
      policy.DefaultVersionId,
    ]);
    if (policyDigest(version?.Document) !== digest) throw new Error(`${what}の本文が、承認したものと違う`);
  }
}

// label は失敗の記録に出す名前。ロールの名前と ARN はアカウント ID を含むので、記録へ出さない
type Simulation = { role: string; action: string; resource: string; label: string; expected: Decision; roleArn?: string };

const arnOf = ({ partition, account }: GuardConfig, service: string, resource: string, region: string) =>
  `arn:${partition}:${service}:${region}:${account}:${resource}`;
const iamArn = (config: GuardConfig, resource: string) => arnOf(config, "iam", resource, "");
const stackArn = (config: GuardConfig, name: string) => arnOf(config, "cloudformation", `stack/${name}/nd-guard`, config.region);

// この設置の資源の名前の頭（<prefix>-<environment>）。アプリのスタックの名前は <prefix>-<environment>-app
const installationPrefix = (config: GuardConfig) => config.appStack.slice(0, -"-app".length);

// 反映のロールの CloudFormation の書き込み。自分のアプリのスタックと、ほかのスタックを照らす
function deployRoleSimulations(config: GuardConfig): Simulation[] {
  const { appStack, appArns } = config;
  // environment はハイフンを持たない
  const base = installationPrefix(config);
  const prefix = base.slice(0, base.lastIndexOf("-"));
  const environment = base.slice(base.lastIndexOf("-") + 1);
  const stacks = [
    { name: appStack, label: "アプリのスタック" },
    { name: config.pipelineStack, label: "パイプラインのスタック" },
    { name: `${prefix}-nd-other-app`, label: "環境が違う別の設置のスタック" },
    { name: `nd-other-${environment}-app`, label: "接頭辞が違う別の設置のスタック" },
  ];

  return STACK_SIMULATION_CASES.flatMap((c) =>
    c.actions.flatMap((action) =>
      stacks.map(({ name, label }): Simulation => ({
        role: appArns.deployRole,
        action: `cloudformation:${action}`,
        resource: stackArn(config, name),
        label: `反映のロールから${label}`,
        expected: name === appStack ? c.app : "denied",
        ...(c.withRole ? { roleArn: appArns.executionRole } : {}),
      })),
    ),
  );
}

// 反映のロールから、この設置のものでない実行のロールは渡せない
function passRoleSimulations(config: GuardConfig): Simulation[] {
  const { region, account, appArns } = config;
  const otherQualifier = config.qualifier === "nd00000000" ? "nd00000001" : "nd00000000";
  return [
    { qualifier: "hnb659fds", label: "既定の qualifier の実行のロール" },
    { qualifier: otherQualifier, label: "別の設置の実行のロール" },
  ].map(({ qualifier, label }): Simulation => ({
    role: appArns.deployRole,
    action: "iam:PassRole",
    resource: iamArn(config, `role/cdk-${qualifier}-cfn-exec-role-${account}-${region}`),
    label: `反映のロールから${label}`,
    expected: "denied",
  }));
}

// 実行のロールから、検査の土台（パイプライン、設定、記録、方針）と境界は変えられない
function executionRoleSimulations(config: GuardConfig): Simulation[] {
  const { region, appStack, appArns } = config;
  const parameter = (name: string) => arnOf(config, "ssm", `parameter${name}`, region);
  const pipelineRoles = [
    { arn: iamArn(config, `role/${config.deployRoleName}`), label: "反映のプロジェクトのロール" },
    { arn: iamArn(config, `role/${config.pipelineStack}-nd-guard`), label: "パイプラインのスタックのロール" },
  ];
  const appRole = iamArn(config, `role/${appStack}-nd-guard`);
  const denied: Array<[action: string, resource: string, label: string]> = [
    ["cloudformation:UpdateStack", stackArn(config, config.pipelineStack), "パイプラインのスタック"],
    ...pipelineRoles.flatMap(({ arn: role, label }): Array<[string, string, string]> => [
      ["iam:UpdateAssumeRolePolicy", role, label],
      ["iam:PutRolePolicy", role, label],
      ["iam:AttachRolePolicy", role, label],
    ]),
    ["codepipeline:UpdatePipeline", arnOf(config, "codepipeline", config.pipelineName, region), "パイプライン"],
    ["ssm:PutParameter", parameter(config.settingsParameter), "設定のパラメーター"],
    ["ssm:PutParameter", parameter(config.recordParameter), "宣言の記録"],
    ["ssm:DeleteParameter", parameter(config.recordParameter), "宣言の記録"],
    // 境界を指定しない作成
    ["iam:CreateRole", appRole, "境界を指定しないアプリのロール"],
    ["iam:DeleteRolePermissionsBoundary", appRole, "アプリのロール"],
    ["iam:CreatePolicyVersion", appArns.boundaryPolicy, "権限の境界"],
    ["iam:CreatePolicyVersion", appArns.executionPolicy, "実行の管理ポリシー"],
    ["iam:CreatePolicyVersion", appArns.localExecutionPolicy, "2 つ目の実行の管理ポリシー"],
  ];
  return denied.map(([action, resource, label]): Simulation => ({
    role: appArns.executionRole,
    action,
    resource,
    label: `実行のロールから${label}`,
    expected: "denied",
  }));
}

// 期待の表。「拒否」は判定が allowed でないこと。並びの順は失敗の記録のケースの番号になる
function simulations(config: GuardConfig): Simulation[] {
  return [...deployRoleSimulations(config), ...passRoleSimulations(config), ...executionRoleSimulations(config)];
}

export async function checkSimulations(config: GuardConfig, aws: AwsCli): Promise<void> {
  for (const [index, s] of simulations(config).entries()) {
    const context = s.roleArn
      ? ["--context-entries", `ContextKeyName=cloudformation:RoleArn,ContextKeyValues=${s.roleArn},ContextKeyType=string`]
      : [];
    const response = await awsJson<{ EvaluationResults?: Array<{ EvalDecision?: string }> }>(aws, [
      "iam",
      "simulate-principal-policy",
      "--policy-source-arn",
      s.role,
      "--action-names",
      s.action,
      "--resource-arns",
      s.resource,
      ...context,
    ]);
    const decision = response.EvaluationResults?.[0]?.EvalDecision;
    if (!decision) throw new Error(`${s.action} のシミュレーションの判定が無い`);
    if ((decision === "allowed") !== (s.expected === "allowed")) {
      const want = s.expected === "allowed" ? "許可" : "拒否";
      throw new Error(
        `実効の権限が期待と違う: ケース ${index + 1}（${s.label}）の ${s.action}（RoleArn ${s.roleArn ? "あり" : "なし"}）は${want}のはずが ${decision}`,
      );
    }
  }
}

// 引き受けた資格情報は、子プロセスの環境変数にだけ渡す
export async function assume(config: Pick<GuardConfig, "region">, roleArn: string, what: string, aws: AwsCli): Promise<Record<string, string>> {
  const response = await awsJson<{ Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } }>(aws, [
    "sts",
    "assume-role",
    "--role-arn",
    roleArn,
    "--role-session-name",
    "nd-deploy-guard",
    "--region",
    config.region,
  ]);
  const c = response.Credentials;
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new Error(`${what}を引き受けられない`);
  return { AWS_ACCESS_KEY_ID: c.AccessKeyId, AWS_SECRET_ACCESS_KEY: c.SecretAccessKey, AWS_SESSION_TOKEN: c.SessionToken };
}

// 版のパラメーターは反映のプロジェクトのロールで読めないので、反映のロールを引き受けて読む
export async function checkBootstrapVersion(config: GuardConfig, required: number, aws: AwsCli): Promise<void> {
  const env = await assume(config, config.appArns.deployRole, "反映のロール", aws);
  const { Parameter: parameter } = await awsJson<Parameter>(
    aws,
    getParameter(config, `/cdk-bootstrap/${config.qualifier}/version`),
    env,
  );
  const version = Number(parameter?.Value);
  if (!Number.isInteger(version)) throw new Error("アプリ専用の bootstrap の版が数でない");
  if (version < required) throw new Error(`アプリ専用の bootstrap の版 ${version} が、求める版 ${required} に足りない`);
}

const fileDigest = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

// cdk deploy は同じキーのオブジェクトがあればアップロードを省くので、置かれた中身を照らす
export async function checkTemplateObject(config: GuardConfig, template: { file: string; key: string }, aws: AwsCli): Promise<void> {
  const env = await assume(config, config.appArns.filePublishingRole, "ファイルの公開のロール", aws);
  const object = [
    "--bucket",
    config.appArns.assetsBucket.split(":::")[1]!,
    "--key",
    template.key,
    "--expected-bucket-owner",
    config.account,
    "--region",
    config.region,
  ];
  const work = await mkdtemp(join(tmpdir(), "nd-guard-"));
  try {
    const copy = join(work, "template.json");
    const download = () => aws(["s3api", "get-object", ...object, copy, "--output", "json"], env);
    let result = await download();
    if (result.status !== 0 && errorCode(result.stderr) === "NoSuchKey") {
      await awsJson(aws, ["s3api", "put-object", ...object, "--body", template.file], env);
      result = await download();
    }
    if (result.status !== 0) throw new Error(`テンプレートのオブジェクトを読めない（${errorCode(result.stderr)}）`);
    if ((await fileDigest(copy)) !== (await fileDigest(template.file))) {
      throw new Error("S3 のテンプレートの中身が、検査したファイルと違う");
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

type Json = Record<string, unknown>;

const isJson = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

const TABLE_TYPES = ["AWS::DynamoDB::GlobalTable", "AWS::DynamoDB::Table"];

type Resource = { type: string; props: Json };

// 置き換えになる定義を比べる。キーの順の違いは同じとする
const sameValue = (a: unknown, b: unknown) => policyDigest(a ?? null) === policyDigest(b ?? null);

// 利用者プールに初めからある標準の属性。Schema に書いていなくても、後から書けば今ある属性の変更になる
const STANDARD_ATTRIBUTES =
  "address birthdate email family_name gender given_name locale middle_name name nickname phone_number picture preferred_username profile sub updated_at website zoneinfo".split(" ");

// Schema の属性の名前。独自の属性の接頭辞は、有っても無くても同じ名前とする。読めなければ undefined
const attributeName = (attribute: unknown) =>
  isJson(attribute) && typeof attribute.Name === "string" ? attribute.Name.replace(/^(custom|dev):/, "") : undefined;

// 利用者プールの Schema の変更が、新しい名前の任意の属性を足すだけか。足した属性を除いた残りが、反映済みの並びと同じことを求める。
// 形を読めない属性は足した属性に数えないので、残りが違って「足すだけ」にならない（#4214）
function onlyAddsOptionalAttributes(before: unknown = [], after: unknown = []): boolean {
  if (!Array.isArray(before) || !Array.isArray(after)) return false;
  const known = new Set([...STANDARD_ATTRIBUTES, ...before.map(attributeName)]);
  // 今ある属性の名前を読めなければ、重なりを確かめられない
  if (known.has(undefined)) return false;
  const rest = after.filter((attribute) => {
    const name = attributeName(attribute);
    if (name === undefined || known.has(name) || attribute.Required) return true;
    known.add(name);
    return false;
  });
  return sameValue(rest, before);
}

type DataResourceKind = {
  replacedBy: readonly string[];
  // replacedBy の定義のうち、変え方によっては置き換えにならないものの見分け方
  keptWhen?: Readonly<Record<string, (before: unknown, after: unknown) => boolean>>;
  holdsData?: (props: Json) => boolean;
};

// データを持つ資源の種類と、変えると置き換え（作り直し）になる定義。消すか、論理 ID か種類を変えても作り直しになる。
// 置き換えになるか分からない定義は、安全側で置き換えとして並べる。表に無い種類は、置き換えても利用者のデータを失わない
const DATA_RESOURCES: Readonly<Record<string, DataResourceKind>> = {
  "AWS::DynamoDB::GlobalTable": { replacedBy: ["TableName", "KeySchema", "LocalSecondaryIndexes"] },
  "AWS::DynamoDB::Table": { replacedBy: ["TableName", "KeySchema", "LocalSecondaryIndexes"] },
  "AWS::S3::Bucket": { replacedBy: ["BucketName"] },
  "AWS::Cognito::UserPool": {
    replacedBy: ["AliasAttributes", "UsernameAttributes", "UsernameConfiguration", "Schema"],
    keptWhen: { Schema: onlyAddsOptionalAttributes },
  },
  "AWS::RDS::DBCluster": {
    replacedBy: ["DBClusterIdentifier", "Engine", "DatabaseName", "MasterUsername", "StorageEncrypted", "KmsKeyId", "SnapshotIdentifier"],
  },
  "AWS::SecretsManager::Secret": { replacedBy: ["Name"] },
  // 署名の鍵は暗号文を持たない。枠を消した鍵を消すのは決めた動き（app-stack.ts の addSigningKeys）
  "AWS::KMS::Key": { replacedBy: ["KeySpec", "KeyUsage"], holdsData: (props) => props.KeyUsage !== "SIGN_VERIFY" },
};

// テンプレートのデータを持つ資源。形が違えば、安全側で「作り直さない」にせず投げる
function dataResourcesOf(template: unknown, what: string): Map<string, Resource> {
  const resources = isJson(template) ? template.Resources : undefined;
  if (!isJson(resources)) throw new Error(`${what}のテンプレートの形が違う`);
  const found = new Map<string, Resource>();
  for (const [id, resource] of Object.entries(resources)) {
    const kind = isJson(resource) ? DATA_RESOURCES[resource.Type as string] : undefined;
    if (!isJson(resource) || kind === undefined) continue;
    const props = TABLE_TYPES.includes(resource.Type as string) ? resource.Properties : (resource.Properties ?? {});
    if (!isJson(props)) throw new Error(`${what}のテンプレートの資源 ${id} の形が違う`);
    if (kind.holdsData?.(props) ?? true) found.set(id, { type: resource.Type as string, props });
  }
  return found;
}

// 置き換えになる定義が次のテンプレートで変わるか、資源が消えるか
function replaced(before: Resource, after: Resource | undefined): boolean {
  if (after === undefined || after.type !== before.type) return true;
  const { replacedBy, keptWhen } = DATA_RESOURCES[before.type]!;
  return replacedBy.some((key) => {
    const [old, now] = [before.props[key], after.props[key]];
    return !sameValue(old, now) && !keptWhen?.[key]?.(old, now);
  });
}

// 表の型と鍵（鍵の列・列の型・索引の名前と鍵）。論理 ID と名前を両方変える反映で、反映済みの db-users を見分けるのに使う
function tableShape(table: Resource): string {
  const indexes = Array.isArray(table.props.GlobalSecondaryIndexes) ? table.props.GlobalSecondaryIndexes : [];
  return policyDigest({
    type: table.type,
    keys: table.props.KeySchema ?? null,
    attributes: table.props.AttributeDefinitions ?? null,
    indexes: indexes.map((index) => (isJson(index) ? { name: index.IndexName ?? null, keys: index.KeySchema ?? null } : null)),
  });
}

const tablesOf = (resources: Map<string, Resource>) => [...resources].filter(([, r]) => TABLE_TYPES.includes(r.type));

// 反映済みの db-users と見分けた表（論理 ID と、置き換えか削除になるか）
function usersTablesOf(deployed: unknown, next: unknown, usersTable: { logicalId: string; tableName: string }) {
  const before = tablesOf(dataResourcesOf(deployed, "反映済み"));
  const after = dataResourcesOf(next, "次の反映");
  let found = before.filter(([id, t]) => id === usersTable.logicalId || t.props.TableName === usersTable.tableName);
  const nextUsers = after.get(usersTable.logicalId);
  if (found.length === 0 && nextUsers !== undefined) {
    const shape = tableShape(nextUsers);
    found = before.filter(([, t]) => tableShape(t) === shape);
  }
  return found.map(([id, t]) => ({ id, table: t, replaced: replaced(t, after.get(id)) }));
}

// 反映済み（今 AWS にある）のテンプレートの db-users のうち、次のテンプレートで置き換えか削除になる表の、反映済みの名前。
// usersTable の値は次のテンプレートの側の新しい値なので、論理 ID か名前のどちらか一方で反映済みの表を探す。
// 両方を変える反映ではどちらでも見つからないので、次のテンプレートの db-users と型と鍵が同じで、置き換えか削除になる表を db-users とする。
// 数えるのは新しい名前でなく、反映済みの名前の表（置き換える前の、利用者の行がある表）。持ち主が承認した表は数えない
export function recreatedUsersTables(
  deployed: unknown,
  next: unknown,
  usersTable: { logicalId: string; tableName: string },
  approved: readonly DataResource[] = [],
): string[] {
  return usersTablesOf(deployed, next, usersTable)
    .filter((t) => t.replaced && !includesResource(approved, { id: t.id, type: t.table.type }))
    .map(({ id, table }) => {
      if (typeof table.props.TableName !== "string" || table.props.TableName === "") {
        throw new Error(`反映済みのテンプレートの表 ${id} に名前が無い`);
      }
      return table.props.TableName;
    });
}

type DataResource = { id: string; type: string };

const includesResource = (list: readonly DataResource[], { id, type }: DataResource) => list.some((r) => r.id === id && r.type === type);

// 承認の期限の上限。遠い期限を書いて、承認を残し続けられないようにする
const MAX_APPROVAL_MS = 7 * 24 * 60 * 60 * 1000;

// 設定の pipeline.approved_data_loss のうち、期限が今より後で、7 日以内のもの。形の違うものは承認に数えない
export function approvedDataLoss(settings: unknown, now: number): DataResource[] {
  const pipeline = isJson(settings) ? settings.pipeline : undefined;
  const list = isJson(pipeline) && Array.isArray(pipeline.approved_data_loss) ? (pipeline.approved_data_loss as unknown[]) : [];
  return list.flatMap((a) => {
    if (!isJson(a) || typeof a.id !== "string" || typeof a.type !== "string" || typeof a.until !== "string") return [];
    const left = Date.parse(a.until) - now;
    return left > 0 && left <= MAX_APPROVAL_MS ? [{ id: a.id, type: a.type }] : [];
  });
}

// 前のテンプレートのデータを持つ資源のうち、次のテンプレートで置き換えか削除になるもの。db-users も除かない。
// Pull Request の検査（bin/data-loss-check.ts）も同じ判定を使う（#1931）
export function lostDataResources(deployed: unknown, next: unknown): DataResource[] {
  const after = dataResourcesOf(next, "次の反映");
  return [...dataResourcesOf(deployed, "反映済み")].filter(([id, r]) => replaced(r, after.get(id))).map(([id, r]) => ({ id, type: r.type }));
}

// 反映済みのデータを持つ資源のうち、次の反映で置き換えか削除になるもの（論理 ID と種類）。承認（approved）の無いものが 1 つでもあれば止める（#187）。
// db-users と見分けた表のうち置き換えになるものが 1 つだけなら、その表は利用者の行を数える検査（#4 の決定 6）に任せて除く。
// 2 つ以上なら、どれが db-users か決められないので、どれも除かない
export function replacedDataResources(
  deployed: unknown,
  next: unknown,
  usersTable: { logicalId: string; tableName: string },
  approved: readonly DataResource[] = [],
): string[] {
  const users = usersTablesOf(deployed, next, usersTable).filter((t) => t.replaced);
  const counted = users.length === 1 ? users[0]!.id : undefined;
  return lostDataResources(deployed, next)
    .filter((r) => r.id !== counted && !includesResource(approved, r))
    .map(({ id, type }) => `${id}（${type}）`);
}

// DynamoDB は、1 回のスタックの更新で、1 つの表に索引を 1 つしか足すか消せない。2 つ以上を足すか消す表（論理 ID と索引の名前）を返す。
// 版を飛ばして上げると、1 つずつ足した索引が 1 回の反映に重なる（#2950）。作り直す表と新しく作る表は、索引を一度に作れるので数えない
export function crowdedIndexChanges(deployed: unknown, next: unknown): string[] {
  const after = dataResourcesOf(next, "次の反映");
  return tablesOf(dataResourcesOf(deployed, "反映済み")).flatMap(([id, table]) => {
    const nextTable = after.get(id);
    if (nextTable === undefined || replaced(table, nextTable)) return [];
    const [old, now] = [indexNamesOf(table), indexNamesOf(nextTable)];
    const changed = [...now.filter((name) => !old.includes(name)), ...old.filter((name) => !now.includes(name))];
    return changed.length > 1 ? [`${id}（${changed.join("・")}）`] : [];
  });
}

function indexNamesOf(table: Resource): string[] {
  const indexes = table.props.GlobalSecondaryIndexes ?? [];
  if (!Array.isArray(indexes)) throw new Error("テンプレートの表の索引の形が違う");
  return indexes.map((index: unknown) => {
    if (!isJson(index) || typeof index.IndexName !== "string") throw new Error("テンプレートの表の索引の形が違う");
    return index.IndexName;
  });
}

// IdP の主体の一意の行（1 つの IdP のアカウントを 1 人の利用者にだけ結ぶ行）。利用者が初めてサインインしたときに書かれる
const LOGIN_SUBJECT_FILTER = "sk = :sk AND begins_with(pk, :pk)";
const LOGIN_SUBJECT_VALUES = JSON.stringify({ ":sk": { S: "LOGIN" }, ":pk": { S: "LOGIN#" } });

// 反映済みの db-users（tableName）の IdP の主体の一意の行を数え、1 行でもあれば止める（表を作り直すと、利用者のログインの結び付けを失う）。
// 反映のプロジェクトのロールが数えられるのはこの設置の名前の頭の表だけなので、ほかの名前の表は数えずに止める。
// 表が無ければ 0 行として通す。記録へは表の名前と件数だけを出し、行の値は出さない
export async function checkUsersTableEmpty(config: GuardConfig, tableName: string, aws: AwsCli): Promise<void> {
  const prefix = `${installationPrefix(config)}-`;
  if (!tableName.startsWith(prefix)) {
    throw new Error(`反映済みの db-users（${tableName}）の名前がこの設置の接頭辞 ${prefix} で始まらず、利用者の行を数えられないため反映しない`);
  }
  const args = [
    "dynamodb",
    "scan",
    "--table-name",
    tableName,
    "--select",
    "COUNT",
    "--filter-expression",
    LOGIN_SUBJECT_FILTER,
    "--expression-attribute-values",
    LOGIN_SUBJECT_VALUES,
    "--region",
    config.region,
  ];
  const result = await aws([...args, "--output", "json"]);
  let count = 0;
  if (result.status !== 0) {
    if (errorCode(result.stderr) !== "ResourceNotFoundException") {
      throw new Error(`aws dynamodb scan に失敗した（${errorCode(result.stderr)}）`);
    }
  } else {
    // AWS CLI は頁を送り切り、頁ごとの Count を足して返す
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error("aws dynamodb scan の応答を読めない");
    }
    const value = isJson(parsed) ? parsed.Count : undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new Error("aws dynamodb scan の応答に件数が無い");
    count = value;
  }
  if (count > 0) {
    throw new Error(
      `db-users（${tableName}）に利用者の行がある（${count} 行）。表を作り直す反映は利用者のログインの結び付けを失うため反映しない。Pull Request の本文の「移行の手順」に従う`,
    );
  }
  console.log(`検査を通った: db-users が空（${tableName}、0 行）`);
}

// 反映済みのアプリのスタックのテンプレート。スタックがまだ無い（最初の反映）なら null
async function deployedTemplate(config: GuardConfig, aws: AwsCli): Promise<unknown> {
  const args = ["cloudformation", "get-template", "--stack-name", config.appStack, "--template-stage", "Original", "--region", config.region];
  const result = await aws([...args, "--output", "json"]);
  if (result.status !== 0 && errorCode(result.stderr) === "ValidationError" && /does not exist/.test(result.stderr)) return null;
  if (result.status !== 0) throw new Error(`aws cloudformation get-template に失敗した（${errorCode(result.stderr)}）`);
  let body: unknown;
  try {
    body = (JSON.parse(result.stdout) as { TemplateBody?: unknown }).TemplateBody;
    // JSON のテンプレートは JSON の値で、YAML のテンプレートは文字列で返る。アプリのスタックは JSON で反映する
    return typeof body === "string" ? JSON.parse(body) : body;
  } catch {
    throw new Error("aws cloudformation get-template の応答を読めない");
  }
}

export function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`環境変数 ${name} が無い`);
  return value;
}

export function guardConfigFrom(text: string): GuardConfig {
  try {
    return JSON.parse(text) as GuardConfig;
  } catch {
    throw new Error("ND_GUARD_CONFIG を解析できない");
  }
}

export async function runDeployGuard(dir: string, env: Record<string, string | undefined>, aws: AwsCli, now = Date.now()): Promise<void> {
  const config = guardConfigFrom(required(env, "ND_GUARD_CONFIG"));
  const executionId = required(env, "PIPELINE_EXECUTION_ID");
  const expected = { version: required(env, "SETTINGS_VERSION"), sha256: required(env, "SETTINGS_SHA256") };
  const passed = (what: string) => console.log(`検査を通った: ${what}`);

  await checkTrigger(config, executionId, aws);
  passed(`始まり方（${ALLOWED_TRIGGER}）`);
  const { settings, record } = await checkSettings(config, expected, aws);
  passed(`設定の版 ${expected.version} と値`);
  const refusal = refusalReason(settings, record);
  if (refusal) throw new Error(refusal);
  passed("宣言した本番でなく、宣言の記録が無い");

  const assembly = checkAssembly(dir, config);
  passed("合成の結果の形");
  const templateFile = join(dir, assembly.templateFile);
  const template: unknown = JSON.parse(await readFile(templateFile, "utf8"));
  const stage = confirmationStage(settings);
  const violations = [
    ...checkTemplateTransforms(template),
    ...checkTemplateStage(template, stage),
    ...checkTemplateRoles(template, config.appArns.boundaryPolicy),
  ];
  if (violations.length > 0) throw new Error(violations.join(" / "));
  passed(`段階 ${stage} と IAM のロール`);

  await checkExecutionRole(config, aws);
  await checkPolicyDocuments(config, aws);
  await checkSimulations(config, aws);
  passed("実行のロール、方針の本文、実効の権限");
  await checkBootstrapVersion(config, assembly.requiredBootstrapVersion, aws);
  passed("アプリ専用の bootstrap の版");
  await checkTemplateObject(config, { file: templateFile, key: assembly.templateKey }, aws);
  passed("S3 のテンプレートの中身");

  // データを持つ資源を置き換えるか消す反映は、持ち主が承認（承認を受ける操作 A7）し、設定に期限の内の承認がある資源だけを通す。
  // db-users を作り直す反映だけは、利用者の行で止める。作り直さない通常の反映は止めない
  const deployed = await deployedTemplate(config, aws);
  const approved = approvedDataLoss(settings, now);
  const lost = deployed === null ? [] : replacedDataResources(deployed, template, config.usersTable, approved);
  if (lost.length > 0) {
    throw new Error(
      `データを持つ資源を置き換えるか消す反映は、自動では反映しない（${lost.join("、")}）。持ち主の承認（A7）を受け、設定の pipeline.approved_data_loss に 7 日以内の期限で足す。手順は docs/operations/pipeline-approval.md の「データを持つ資源を置き換えるか消す反映」`,
    );
  }
  const used = deployed === null ? [] : lostDataResources(deployed, template).filter((r) => includesResource(approved, r));
  passed(
    used.length > 0
      ? `承認の無い、データを持つ資源の置き換えと削除は無い（承認で通すもの: ${used.map(({ id, type }) => `${id}（${type}）`).join("、")}）`
      : "データを持つ資源を置き換えず、消さない（db-users は次で見る）",
  );
  const crowded = deployed === null ? [] : crowdedIndexChanges(deployed, template);
  if (crowded.length > 0) {
    throw new Error(
      `1 回の反映で 1 つの表の索引を 2 つ以上変えられない（${crowded.join("、")}）。版を飛ばさず、間の版を古い順に 1 つずつ反映する。手順は docs/operations/pipeline-approval.md の「索引を 2 つ以上変える反映」`,
    );
  }
  passed("1 つの表の索引を 2 つ以上変えない");
  const recreated = deployed === null ? [] : recreatedUsersTables(deployed, template, config.usersTable, approved);
  for (const tableName of recreated) await checkUsersTableEmpty(config, tableName, aws);
  if (recreated.length === 0) passed("db-users を承認なしに作り直さない");
}

// シェルを通さずに打つ
export const awsCli: AwsCli = (args, env) =>
  new Promise((done) => {
    execFile("aws", args, { env: { ...process.env, ...env }, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const status = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      done({ status, stdout, stderr: stderr || (error?.message ?? "") });
    });
  });

export async function main(aws: AwsCli = awsCli): Promise<void> {
  try {
    const dir = process.argv[2];
    if (!dir) throw new Error("合成の結果の置き場の指定が無い");
    await runDeployGuard(dir, process.env, aws);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`反映しない: ${message.replace(/\s*\n\s*/g, " ")}`);
    process.exitCode = 1;
  }
}
