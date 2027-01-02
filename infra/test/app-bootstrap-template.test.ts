import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildApp } from "../bin/app.ts";
import {
  type BootstrapInput,
  EXECUTION_ALLOW,
  LOCAL_EXECUTION_ALLOW,
  appExecutionPolicy,
  appLocalExecutionPolicy,
  appPermissionsBoundary,
  restrictBootstrapTemplate,
} from "../lib/app-bootstrap-template.ts";
import { ACCOUNT_ARN, BOUNDARY_ARN, QUALIFIER, cdkRole } from "./guard-support.ts";
import { matches, newApp, standardBootstrapTemplate, tempNdRuntimeBundle, tempWebDist } from "./support.ts";

// 漏れの検査が ARN の直書きを当てるので、作り物のアカウントは定数から組み立てる
const FAKE_ACCOUNT = "123456789012";

// 値はすべて作り物。打つ版の CDK の標準のテンプレートに制約を当てた結果を照らす

const FIXTURE = new URL("./fixtures/settings.json", import.meta.url).pathname;
const STANDARD = standardBootstrapTemplate();

const DEPLOY_PROJECT_ROLE = `${ACCOUNT_ARN}:role/acme-test-deploy-us-west-2`;
const DIRECT_ROLE = `${ACCOUNT_ARN}:role/acme-operator`;
const APP_STACK = `arn:aws:cloudformation:us-west-2:${FAKE_ACCOUNT}:stack/acme-test-app/*`;
const PIPELINE_STACK = `arn:aws:cloudformation:us-west-2:${FAKE_ACCOUNT}:stack/acme-test-pipeline/*`;
const SETTINGS_PARAM = `arn:aws:ssm:us-west-2:${FAKE_ACCOUNT}:parameter/acme/test/settings`;
const RECORD_PARAM = `arn:aws:ssm:us-west-2:${FAKE_ACCOUNT}:parameter/acme/test/launch-declared`;

const INPUT: BootstrapInput = {
  partition: "aws",
  account: FAKE_ACCOUNT,
  region: "us-west-2",
  settings: { prefix: "acme", environment: "test" },
  directRoleArns: [],
};
const LONGEST: BootstrapInput = {
  ...INPUT,
  region: "ap-southeast-2",
  settings: { prefix: "a".repeat(20), environment: "b".repeat(10) },
};
// ARN はパーティションとリージョンの名前が長いほど長くなる
const LONGEST_INPUTS = [
  LONGEST,
  { ...LONGEST, partition: "aws-cn", region: "cn-northwest-1" },
  { ...LONGEST, partition: "aws-us-gov", region: "us-gov-west-1" },
];

type Statement = {
  Sid?: string;
  Effect: "Allow" | "Deny";
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, Record<string, unknown>>;
  Principal?: unknown;
};
type Doc = { Version?: string; Statement: Statement[] };
type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string | string[] };
type BootstrapTemplate = { Parameters: Record<string, { Default?: string }>; Resources: Record<string, Resource> };

const list = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : v === undefined ? [] : [v as string]);

// 資源と操作の両方に当たる文。条件は呼び手が見る
function statements(doc: Doc, effect: "Allow" | "Deny", action: string, resource?: string): Statement[] {
  return doc.Statement.filter(
    (s) =>
      s.Effect === effect &&
      list(s.Action).some((a) => matches(a, action)) &&
      (resource === undefined || list(s.Resource).some((r) => matches(r, resource))),
  );
}

// 作り物のドメインとホストゾーン（#708）
const DOMAIN = { name: "nd.example.com", hosted_zone_id: "Z0000000EXAMPLE" };

type FixtureSettings = Record<string, unknown> & { login: Record<string, unknown> };

// テスト用の設定を書き換えた設定のファイル
function settingsFile(...changes: ReadonlyArray<(settings: FixtureSettings) => void>): string {
  const settings = JSON.parse(readFileSync(FIXTURE, "utf8")) as FixtureSettings;
  for (const change of changes) change(settings);
  const path = join(mkdtempSync(join(tmpdir(), "nd-settings-")), "settings.json");
  writeFileSync(path, JSON.stringify(settings));
  return path;
}

// 署名の KMS の鍵と仲介の関数も合成する
const addGithub = (settings: FixtureSettings) => {
  settings.login.github = { client_id: "acme-github-client", signing_keys: ["a", "b"], active_signing_key: "a" };
};
// 証明書のカスタムリソースと A と AAAA のレコードも合成する
const addDomain = (settings: FixtureSettings) => {
  settings.domain = DOMAIN;
};
// 費用と異常の知らせのトピックの購読も合成する
const addOpsEmails = (settings: FixtureSettings) => {
  settings.ops = { notify_emails: ["ops@example.com"] };
};

const APP_SETTINGS_FILES = [
  ["GitHub の設定なし", () => FIXTURE],
  ["GitHub の client_id あり", () => settingsFile(addGithub)],
  ["GitHub の client_id・domain・知らせのメールあり", () => settingsFile(addGithub, addDomain, addOpsEmails)],
] as const;

type AppResources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;
const synthesizedApps = new Map<string, AppResources>();

// 同じ中身の設定は 1 回だけ合成する
function appTemplate(file: string): AppResources {
  const key = readFileSync(file, "utf8");
  const known = synthesizedApps.get(key);
  if (known) return known;
  const app = newApp();
  // cdk の CLI は既定でこの値を渡し、合成の結果に AWS::CDK::Metadata が入る
  app.node.setContext("aws:cdk:version-reporting", true);
  buildApp(app, {
    ND_SETTINGS: file,
    ND_STACKS: "app",
    CDK_DEFAULT_ACCOUNT: "123456789012",
    CDK_DEFAULT_REGION: "us-west-2",
    ND_WEB_DIST: tempWebDist(),
    ND_RUNTIME_BUNDLE: tempNdRuntimeBundle(),
  });
  const found = app.synth().getStackByName("acme-test-app").template.Resources as AppResources;
  synthesizedApps.set(key, found);
  return found;
}

describe("アセットのバケットと管理ポリシーの ARN", () => {
  // aws でないパーティションの作り物の入力で、直書きの "aws" が混ざらないことも照らす
  const input: BootstrapInput = { ...INPUT, partition: "aws-cn", region: "cn-north-1" };
  // 置き場の名前を直書きすると漏れの検査が当てるので、名前を先に組み立てる
  const bucketName = `cdk-${QUALIFIER}-assets-${FAKE_ACCOUNT}-cn-north-1`;
  const bucket = `arn:aws-cn:s3:::${bucketName}`;
  const policy = (name: string) => `arn:aws-cn:iam::${FAKE_ACCOUNT}:policy/${name}`;
  const docs = [
    ["実行の管理ポリシー", appExecutionPolicy(input) as Doc],
    ["権限の境界", appPermissionsBoundary(input) as Doc],
  ] as const;
  const named = (doc: Doc, part: string) =>
    [...new Set(doc.Statement.flatMap((s) => list(s.Resource)).filter((r) => r.includes(part)))].sort();

  it("アセットのバケットの ARN は、実行の管理ポリシーが中身、権限の境界がバケットと中身", () => {
    expect(named(docs[0][1], "-assets-")).toEqual([`${bucket}/*`]);
    expect(named(docs[1][1], "-assets-")).toEqual([bucket, `${bucket}/*`]);
  });

  // 上限に収めるため、権限の境界と実行の管理ポリシーはアプリの名前の管理ポリシーでまとめて指す
  it("実行の管理ポリシーが指す管理ポリシーの ARN は、権限の境界と実行の管理ポリシーの両方に当たる", () => {
    const [arn] = named(docs[0][1], ":policy/");
    expect(named(docs[0][1], ":policy/")).toEqual([policy("acme-test-app-*")]);
    const matches = (name: string) => new RegExp(`^${arn!.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(policy(name));
    expect(matches("acme-test-app-boundary")).toBe(true);
    expect(matches("acme-test-app-cfn-exec")).toBe(true);
    expect(matches("acme-test-app-cfn-exec-local")).toBe(true);
    expect(matches("other-test-app-boundary")).toBe(false);
  });
});

// 資源とリクエストのタグを渡し、タグの条件まで当てて、許可されるかを返す
function allows(doc: Doc, action: string, resource: string, tags: Record<string, string>): boolean {
  const holds = (condition: Statement["Condition"] = {}) =>
    Object.entries(condition).every(([operator, entries]) =>
      Object.entries(entries).every(([key, expected]) => {
        if (operator === "Null") return String(tags[key] === undefined) === expected;
        if (operator === "StringEquals" || operator === "Bool") return tags[key] !== undefined && list(expected as string | string[]).includes(tags[key]);
        if (operator === "StringNotEquals") return tags[key] !== expected;
        return false;
      }),
    );
  const applies = (effect: "Allow" | "Deny") => statements(doc, effect, action, resource).some((s) => holds(s.Condition));
  return applies("Allow") && !applies("Deny");
}

const tagsOf = (context: "ResourceTag" | "RequestTag", prefix: string, environment: string) => ({
  [`aws:${context}/app-prefix`]: prefix,
  [`aws:${context}/app-env`]: environment,
});
const DISTRIBUTION = `arn:aws:cloudfront::${FAKE_ACCOUNT}:distribution/EXAMPLE`;
const cfFunction = (name: string) => `arn:aws:cloudfront::${FAKE_ACCOUNT}:function/${name}`;
const OWN_FUNCTION = cfFunction("acme-test-web-rewrite");
const OTHER_FUNCTION = cfFunction("other-test-web-rewrite");
const KEY = `arn:aws:kms:us-west-2:${FAKE_ACCOUNT}:key/EXAMPLE`;

// 実行のロールには 2 つの実行の管理ポリシーが付く。許可と拒否は両方の文を合わせて評価する
describe("appExecutionPolicy と appLocalExecutionPolicy", () => {
  const main = appExecutionPolicy(INPUT) as Doc;
  const local = appLocalExecutionPolicy(INPUT) as Doc;
  const doc: Doc = { Statement: [...main.Statement, ...local.Statement] };

  it("関数の URL を作る・変える・消す操作を、この設置の名前の関数だけに許す", () => {
    const fn = (name: string) => `arn:aws:lambda:us-west-2:${FAKE_ACCOUNT}:function:${name}`;
    for (const action of ["Create", "Get", "Update", "Delete"].map((verb) => `lambda:${verb}FunctionUrlConfig`)) {
      expect(allows(doc, action, fn("acme-test-connector-fn"), {}), action).toBe(true);
      expect(allows(doc, action, fn("other-test-connector-fn"), {}), action).toBe(false);
    }
  });

  it.each(APP_SETTINGS_FILES)("合成したアプリのスタック（%s）の資源の型が、すべて EXECUTION_ALLOW か LOCAL_EXECUTION_ALLOW にある", (_name, file) => {
    const types = [...new Set(Object.values(appTemplate(file())).map((r) => r.Type))];
    expect(types.filter((t) => !(t in EXECUTION_ALLOW) && !(t in LOCAL_EXECUTION_ALLOW))).toEqual([]);
  });

  it("許可の表に、設定を変えたどのアプリのスタックの合成にも出ない型の行が無い", () => {
    const synthesized = new Set(APP_SETTINGS_FILES.flatMap(([, file]) => Object.values(appTemplate(file())).map((r) => r.Type)));
    const rows = [...Object.keys(EXECUTION_ALLOW), ...Object.keys(LOCAL_EXECUTION_ALLOW)];
    expect(rows.filter((type) => !synthesized.has(type))).toEqual([]);
  });

  it("消した DB とネットワークのサービス（RDS・EC2・ECS）の操作を許さない", () => {
    const allowed = doc.Statement.filter((s) => s.Effect === "Allow").flatMap((s) => list(s.Action));
    expect(allowed.filter((a) => /^(rds|rds-data|ec2|ecs):/.test(a))).toEqual([]);
  });

  it("拒否の文は 1 つ目の実行の管理ポリシーだけが持ち、2 つ目は許可だけを持つ", () => {
    expect(main.Statement.some((s) => s.Effect === "Deny")).toBe(true);
    expect(local.Statement.filter((s) => s.Effect !== "Allow")).toEqual([]);
  });

  it("*:* の許可が無く、Resource が * の許可は資源を指定できない操作だけ", () => {
    const allowed = doc.Statement.filter((s) => s.Effect === "Allow");
    for (const s of allowed) {
      for (const a of list(s.Action)) expect(a).toMatch(/^[a-z0-9-]+:/);
    }
    // サービスの操作をまとめて許すのは、名前でこの設置に限れる資源だけ
    const whole = allowed.flatMap((s) => list(s.Action)).filter((a) => a.endsWith(":*"));
    expect(whole.filter((a) => /^(iam|cloudformation|ssm|codepipeline|codebuild|sts|ec2|cognito-idp|cloudfront):/.test(a))).toEqual([]);
    // ストリームと関数の結びは名前で限れないので、呼ぶ関数の名前を条件で限る
    const eventSource = allowed.filter((s) => list(s.Action).includes("lambda:*EventSourceMapping"));
    expect(eventSource.map((s) => s.Condition)).toEqual([{ ArnLike: { "lambda:FunctionArn": [`arn:aws:lambda:us-west-2:${FAKE_ACCOUNT}:function:acme-test-*`] } }]);
    const anywhere = allowed.filter((s) => list(s.Resource).includes("*") && !eventSource.includes(s)).flatMap((s) => list(s.Action));
    expect(anywhere.filter((a) => /^(iam|cloudformation|ssm|codepipeline|codebuild|sts|s3|lambda):/.test(a))).toEqual([]);
    expect(anywhere.filter((a) => a.endsWith(":*"))).toEqual([]);
  });

  it.each([
    ["パイプラインのスタックの更新", "cloudformation:UpdateStack", PIPELINE_STACK],
    ["パイプラインのスタックの変更セット", "cloudformation:CreateChangeSet", PIPELINE_STACK],
    ["反映のプロジェクトのロールの信頼", "iam:UpdateAssumeRolePolicy", DEPLOY_PROJECT_ROLE],
    ["反映のプロジェクトのロールの方針", "iam:PutRolePolicy", DEPLOY_PROJECT_ROLE],
    ["パイプラインのスタックのロール", "iam:AttachRolePolicy", `${ACCOUNT_ARN}:role/acme-test-pipeline-PipelineRole-EXAMPLE`],
    ["パイプラインの定義", "codepipeline:UpdatePipeline", `arn:aws:codepipeline:us-west-2:${FAKE_ACCOUNT}:acme-test-pipeline`],
    ["パイプラインの削除", "codepipeline:DeletePipeline", `arn:aws:codepipeline:us-west-2:${FAKE_ACCOUNT}:acme-test-pipeline`],
    ["反映のプロジェクト", "codebuild:UpdateProject", `arn:aws:codebuild:us-west-2:${FAKE_ACCOUNT}:project/acme-test-deploy`],
    ["設定のパラメーター", "ssm:PutParameter", SETTINGS_PARAM],
    ["宣言の記録の書き込み", "ssm:PutParameter", RECORD_PARAM],
    ["宣言の記録の削除", "ssm:DeleteParameter", RECORD_PARAM],
    ["境界の版", "iam:CreatePolicyVersion", BOUNDARY_ARN],
    ["実行の方針の版", "iam:CreatePolicyVersion", `${ACCOUNT_ARN}:policy/acme-test-app-cfn-exec`],
    ["2 つ目の実行の方針の版", "iam:CreatePolicyVersion", `${ACCOUNT_ARN}:policy/acme-test-app-cfn-exec-local`],
    ["境界の削除", "iam:DeletePolicy", BOUNDARY_ARN],
    ["境界を外す", "iam:DeleteRolePermissionsBoundary", `${ACCOUNT_ARN}:role/acme-test-app-UsersFunctionRole-EXAMPLE`],
  ])("%sを拒否する", (_name, action, resource) => {
    expect(statements(doc, "Deny", action, resource).filter((s) => s.Condition === undefined)).not.toEqual([]);
  });

  it.each([
    "iam:CreateRole",
    "iam:PutRolePolicy",
    "iam:AttachRolePolicy",
    "iam:DetachRolePolicy",
    "iam:DeleteRolePolicy",
    "iam:PutRolePermissionsBoundary",
  ])("%s は、境界を指定したアプリのスタックのロールだけに許す", (action) => {
    const allowed = statements(doc, "Allow", action);
    expect(allowed).toHaveLength(1);
    expect(allowed[0]!.Resource).toEqual([`${ACCOUNT_ARN}:role/acme-test-app-*`]);
    expect(allowed[0]!.Condition).toEqual({ ArnEquals: { "iam:PermissionsBoundary": BOUNDARY_ARN } });
  });

  it.each(["iam:UpdateAssumeRolePolicy", "iam:UpdateRole", "iam:DeleteRole"])("%s はアプリのスタックのロールだけ", (action) => {
    const allowed = statements(doc, "Allow", action);
    expect(allowed.flatMap((s) => list(s.Resource))).toEqual([`${ACCOUNT_ARN}:role/acme-test-app-*`]);
  });

  it("iam:PassRole はアプリのスタックのロールを、使うサービスへ渡すときだけ", () => {
    // スケジューラーへの渡しは、上限に収めるため 2 つ目の実行の管理ポリシーが持つ
    const allowed = statements(doc, "Allow", "iam:PassRole");
    expect(allowed).toHaveLength(2);
    for (const s of allowed) expect(s.Resource).toEqual([`${ACCOUNT_ARN}:role/acme-test-app-*`]);
    expect(allowed.map((s) => s.Condition)).toEqual([
      { StringEquals: { "iam:PassedToService": ["lambda.amazonaws.com"] } },
      { StringEquals: { "iam:PassedToService": ["scheduler.amazonaws.com"] } },
    ]);
  });

  it("スケジュールの操作は、この設置の名前のスケジュールだけに許す", () => {
    const schedule = (name: string) => `arn:aws:scheduler:us-west-2:${FAKE_ACCOUNT}:schedule/default/${name}`;
    for (const action of ["scheduler:CreateSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule", "scheduler:GetSchedule"]) {
      expect(statements(doc, "Allow", action, schedule("acme-test-local-purge"))).not.toEqual([]);
      expect(statements(doc, "Allow", action, schedule("other-test-local-purge"))).toEqual([]);
      expect(statements(doc, "Allow", action, "*")).toEqual([]);
    }
  });

  it("利用者の表を作る権限: ListTables は全体に、サービスリンクロールの作成は DynamoDB のものだけに許す", () => {
    expect(statements(doc, "Allow", "dynamodb:ListTables", "*")).not.toEqual([]);
    const slr = `${ACCOUNT_ARN}:role/aws-service-role/replication.dynamodb.amazonaws.com/AWSServiceRoleForDynamoDBReplication`;
    expect(statements(doc, "Allow", "iam:CreateServiceLinkedRole", slr)).not.toEqual([]);
    expect(statements(doc, "Allow", "iam:CreateServiceLinkedRole").flatMap((s) => list(s.Resource))).toEqual([
      `${ACCOUNT_ARN}:role/aws-service-role/replication.dynamodb.amazonaws.com/*`,
    ]);
    expect(statements(doc, "Allow", "dynamodb:CreateTable", `arn:aws:dynamodb:us-west-2:${FAKE_ACCOUNT}:table/other`)).toEqual([]);
  });

  it("パイプラインの失敗の知らせのトピックを変えられない", () => {
    expect(statements(doc, "Allow", "sns:DeleteTopic", `arn:aws:sns:us-west-2:${FAKE_ACCOUNT}:acme-test-notify`)).toEqual([]);
    expect(statements(doc, "Allow", "sns:DeleteTopic", `arn:aws:sns:us-west-2:${FAKE_ACCOUNT}:acme-test-ops`)).not.toEqual([]);
  });

  const allowedWithTags = (action: string, resource: string, tags: Record<string, string>) => allows(doc, action, resource, tags);
  const USER_POOL = `arn:aws:cognito-idp:us-west-2:${FAKE_ACCOUNT}:userpool/us-west-2_EXAMPLE`;
  const API = "arn:aws:apigateway:us-west-2::/apis/example";

  it.each([
    ["cognito-idp:DeleteUserPool", USER_POOL],
    ["cognito-idp:UpdateUserPoolClient", USER_POOL],
    // 動いているプールに属性（Google の hd の写し先）を足す
    ["cognito-idp:AddCustomAttributes", USER_POOL],
    ["cognito-idp:CreateIdentityProvider", USER_POOL],
    ["cognito-idp:UpdateIdentityProvider", USER_POOL],
    ["cognito-idp:DeleteIdentityProvider", USER_POOL],
    ["cognito-idp:UpdateUserPoolDomain", USER_POOL],
    // フロントのアプリのクライアントの managed login のスタイル（AWS::Cognito::ManagedLoginBranding）の作成・更新・削除・読み取り
    ["cognito-idp:CreateManagedLoginBranding", USER_POOL],
    ["cognito-idp:UpdateManagedLoginBranding", USER_POOL],
    ["cognito-idp:DeleteManagedLoginBranding", USER_POOL],
    ["cognito-idp:DescribeManagedLoginBranding", USER_POOL],
    ["cognito-idp:DescribeManagedLoginBrandingByClient", USER_POOL],
    ["cloudfront:UpdateDistribution", DISTRIBUTION],
    ["cloudfront:DeleteDistribution", DISTRIBUTION],
    ["apigateway:DELETE", API],
  ])("%s は、この設置のタグの資源に許し、別の設置のタグの資源を拒む", (action, resource) => {
    expect(allowedWithTags(action, resource, tagsOf("ResourceTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags(action, resource, tagsOf("ResourceTag", "other", "test"))).toBe(false);
    expect(allowedWithTags(action, resource, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
  });

  it.each([
    ["cognito-idp:DeleteUserPool", USER_POOL],
    ["cloudfront:DeleteDistribution", DISTRIBUTION],
  ])("%s は、タグの無い資源に許さない", (action, resource) => {
    expect(allowedWithTags(action, resource, {})).toBe(false);
  });

  it("ディストリビューションの作成は、この設置のタグを付ける要求だけに許す", () => {
    expect(statements(doc, "Allow", "cloudfront:CreateDistribution", "*")).not.toEqual([]);
    // 資源の ARN を指定できないので、資源は * で渡る
    expect(allowedWithTags("cloudfront:CreateDistribution", "*", tagsOf("RequestTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags("cloudfront:CreateDistribution", "*", tagsOf("RequestTag", "other", "test"))).toBe(false);
    expect(allowedWithTags("cloudfront:CreateDistribution", "*", {})).toBe(false);
  });

  const ownResourceTags = tagsOf("ResourceTag", "acme", "test");

  // CreateFunction は資源の ARN を指定できないので、資源は * で渡る
  it("関数の作成は、この設置のタグを付ける要求だけに許す", () => {
    expect(allowedWithTags("cloudfront:CreateFunction", "*", tagsOf("RequestTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags("cloudfront:CreateFunction", "*", tagsOf("RequestTag", "other", "test"))).toBe(false);
    expect(allowedWithTags("cloudfront:CreateFunction", "*", tagsOf("RequestTag", "acme", "prod"))).toBe(false);
    expect(allowedWithTags("cloudfront:CreateFunction", "*", {})).toBe(false);
  });

  // 作った直後の関数にはまだタグが無いので、要求のタグで許す
  it("タグの無い作りたての関数に、この設置のタグを付けられる", () => {
    expect(allowedWithTags("cloudfront:TagResource", OWN_FUNCTION, tagsOf("RequestTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags("cloudfront:TagResource", OWN_FUNCTION, tagsOf("RequestTag", "other", "test"))).toBe(false);
  });

  // ディストリビューションの行も TagResource を持つので、全体の評価では関数の行の抜けに気づけない
  it("許可の表の関数の行は、作成とタグ付けを要求のタグで許す文に置く", () => {
    const requestTagged = (EXECUTION_ALLOW["AWS::CloudFront::Function"] ?? [])
      .filter((g) => g.on === "requestTagged")
      .flatMap((g) => g.actions);
    expect(requestTagged).toEqual(["cloudfront:CreateFunction", "cloudfront:TagResource"]);
  });

  it.each(["UpdateFunction", "PublishFunction", "DeleteFunction", "DescribeFunction", "GetFunction", "UntagResource"])(
    "cloudfront:%s は、この設置の名前とタグの関数にだけ許す",
    (name) => {
      const action = `cloudfront:${name}`;
      expect(allowedWithTags(action, OWN_FUNCTION, ownResourceTags)).toBe(true);
      expect(allowedWithTags(action, OTHER_FUNCTION, tagsOf("ResourceTag", "other", "test"))).toBe(false);
      // 名前とタグの片方だけが合う関数も拒む
      expect(allowedWithTags(action, OTHER_FUNCTION, ownResourceTags)).toBe(false);
      expect(allowedWithTags(action, OWN_FUNCTION, tagsOf("ResourceTag", "other", "test"))).toBe(false);
      expect(allowedWithTags(action, OWN_FUNCTION, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
      expect(allowedWithTags(action, OWN_FUNCTION, {})).toBe(false);
    },
  );

  // 署名の KMS の鍵は名前で限れないので、タグで限る
  it.each([
    "kms:DescribeKey",
    "kms:GetKeyPolicy",
    "kms:PutKeyPolicy",
    "kms:GetKeyRotationStatus",
    "kms:ListResourceTags",
    "kms:TagResource",
    "kms:UntagResource",
    "kms:ScheduleKeyDeletion",
  ])("%s は、この設置のタグの鍵に許し、別の設置のタグの鍵とタグの無い鍵に許さない", (action) => {
    expect(allowedWithTags(action, KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags(action, KEY, tagsOf("ResourceTag", "other", "test"))).toBe(false);
    expect(allowedWithTags(action, KEY, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
    expect(allowedWithTags(action, KEY, {})).toBe(false);
  });

  it("鍵を作る kms:CreateKey は、この設置のタグを付ける要求だけに許す", () => {
    // 作る前の鍵は ARN が無いので、資源は * で渡る
    expect(allowedWithTags("kms:CreateKey", "*", tagsOf("RequestTag", "acme", "test"))).toBe(true);
    expect(allowedWithTags("kms:CreateKey", "*", tagsOf("RequestTag", "other", "test"))).toBe(false);
    expect(allowedWithTags("kms:CreateKey", "*", {})).toBe(false);
  });

  it("鍵を作るときのタグ付け（kms:TagResource）は、この設置のタグを付ける要求だけを許す文にある", () => {
    // 作る途中のタグ付けは、タグの無い鍵への拒否に当たらないことを検証用のアカウントで確かめた（2026-12-03）。
    // この判定は手元の allows で真似られないので、許可の文と条件だけを見る
    const allowed = statements(doc, "Allow", "kms:TagResource", "*");
    expect(allowed.map((s) => s.Condition)).toEqual([{ StringEquals: tagsOf("RequestTag", "acme", "test") }]);
  });

  it("タグの無い既存の鍵には、この設置のタグを付けられない", () => {
    const tags = { ...tagsOf("RequestTag", "acme", "test") };
    expect(allowedWithTags("kms:TagResource", KEY, tags)).toBe(false);
    expect(statements(doc, "Deny", "kms:TagResource", KEY).map((s) => s.Condition)).toContainEqual({
      Null: { "aws:ResourceTag/app-prefix": "true" },
    });
    // この設置のタグを持つ鍵のタグ付けは拒まない
    expect(allowedWithTags("kms:TagResource", KEY, { ...tags, ...tagsOf("ResourceTag", "acme", "test") })).toBe(true);
  });

  // 実行のロールは鍵で署名しない
  it("kms:Sign を許さない", () => {
    expect(statements(doc, "Allow", "kms:Sign")).toEqual([]);
  });

  // DynamoDB は表 local を作るとき、呼んだ主体（実行のロール）が鍵で暗号化と復号をできるかを確かめる。
  // 直に呼ぶ使用と、設置の外の鍵は許さない
  it.each(["kms:Decrypt", "kms:Encrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo"])(
    "%s は、この設置のタグの鍵を DynamoDB を通して使うときだけ許す",
    (action) => {
      const viaDynamoDb = { "kms:ViaService": "dynamodb.us-west-2.amazonaws.com" };
      expect(allowedWithTags(action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), ...viaDynamoDb })).toBe(true);
      expect(allowedWithTags(action, KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(false);
      expect(allowedWithTags(action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:ViaService": "s3.us-west-2.amazonaws.com" })).toBe(false);
      expect(allowedWithTags(action, KEY, { ...tagsOf("ResourceTag", "other", "test"), ...viaDynamoDb })).toBe(false);
      expect(allowedWithTags(action, KEY, viaDynamoDb)).toBe(false);
    },
  );

  // 表 local の鍵の利用の許可は DynamoDB が作る。設置の外の鍵と、人やサービスでない主体のための許可は作れない
  it("kms:CreateGrant は、この設置のタグの鍵に、AWS のサービスが資源のために作るときだけ許す", () => {
    const forResource = { "kms:GrantIsForAWSResource": "true" };
    expect(allowedWithTags("kms:CreateGrant", KEY, { ...tagsOf("ResourceTag", "acme", "test"), ...forResource })).toBe(true);
    expect(allowedWithTags("kms:CreateGrant", KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(false);
    expect(allowedWithTags("kms:CreateGrant", KEY, { ...tagsOf("ResourceTag", "other", "test"), ...forResource })).toBe(false);
    expect(allowedWithTags("kms:CreateGrant", KEY, { ...tagsOf("ResourceTag", "acme", "prod"), ...forResource })).toBe(false);
    expect(allowedWithTags("kms:CreateGrant", KEY, forResource)).toBe(false);
    expect(statements(doc, "Allow", "kms:CreateGrant").flatMap((s) => list(s.Resource))).toEqual([
      `arn:aws:kms:us-west-2:${FAKE_ACCOUNT}:key/*`,
    ]);
  });

  it.each(["sns:Unsubscribe", "sns:GetSubscriptionAttributes", "sns:SetSubscriptionAttributes"])(
    "%s は、この設置の運用トピックだけ",
    (action) => {
      // 同じ文にほかのサービスの ARN が並ぶ。SNS の操作が当たるのは SNS の ARN だけ
      const resources = statements(doc, "Allow", action).flatMap((s) => list(s.Resource));
      expect(resources.filter((r) => r === "*" || r.split(":")[2] === "sns")).toEqual([
        `arn:aws:sns:us-west-2:${FAKE_ACCOUNT}:acme-test-ops`,
      ]);
    },
  );

  it.each(["iam:CreateUser", "iam:CreateAccessKey", "iam:CreateGroup", "iam:CreatePolicy", "sts:AssumeRole"])("%s を許さない", (action) => {
    expect(statements(doc, "Allow", action)).toEqual([]);
  });

  // パーティション（aws・aws-cn・aws-us-gov）ごとに、ARN が最も長くなるリージョンで照らす
  it.each(LONGEST_INPUTS)("$region で prefix と environment が最長でも、2 つとも管理ポリシーの上限の 6144 文字に収まる", (input) => {
    expect(JSON.stringify(appExecutionPolicy(input)).length).toBeLessThanOrEqual(6144);
    expect(JSON.stringify(appLocalExecutionPolicy(input)).length).toBeLessThanOrEqual(6144);
  });
});

describe("appPermissionsBoundary", () => {
  const doc = appPermissionsBoundary(INPUT) as Doc;

  it.each(APP_SETTINGS_FILES)("合成したアプリのロール（%s）の操作が、すべて境界の許可に含まれる", (_name, file) => {
    const path = file();
    // 境界は同じ設定から作る（domain があれば証明書の権限が足される）
    const { domain } = JSON.parse(readFileSync(path, "utf8")) as Pick<NonNullable<BootstrapInput["settings"]>, "domain">;
    const boundary = appPermissionsBoundary({ ...INPUT, settings: { ...INPUT.settings, domain } }) as Doc;
    const resources = Object.values(appTemplate(path));
    const documents = resources.flatMap((r) => {
      if (r.Type === "AWS::IAM::Policy") return [r.Properties?.PolicyDocument as Doc];
      if (r.Type !== "AWS::IAM::Role") return [];
      return ((r.Properties?.Policies ?? []) as Array<{ PolicyDocument: Doc }>).map((p) => p.PolicyDocument);
    });
    // AWSLambdaBasicExecutionRole の操作は合成の結果に現れない
    const actions = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"].concat(
      documents.flatMap((d) => d.Statement.flatMap((s) => list(s.Action))),
    );
    expect(actions.length).toBeGreaterThan(20);
    // IAM の操作の名前は大文字と小文字を区別しない（CDK の証明書の関数は route53:changeResourceRecordSets と書く）
    const named = (a: string) => a.replace(/:(.)/, (_m, c: string) => `:${c.toUpperCase()}`);
    expect(actions.filter((a) => statements(boundary, "Allow", named(a)).length === 0)).toEqual([]);
  });

  it.each([
    "iam:CreateRole",
    "iam:PutRolePolicy",
    "iam:PassRole",
    "sts:AssumeRole",
    "cloudformation:UpdateStack",
    "codepipeline:UpdatePipeline",
    "codebuild:StartBuild",
  ])("%s を許さない", (action) => {
    expect(statements(doc, "Allow", action)).toEqual([]);
  });

  it("消した DB とネットワークのサービス（RDS・EC2・ECS・ECR）の操作を許さない", () => {
    const allowed = doc.Statement.filter((s) => s.Effect === "Allow").flatMap((s) => list(s.Action));
    expect(allowed.filter((a) => /^(rds|rds-data|ec2|ecs|ecr):/.test(a))).toEqual([]);
  });

  it.each(["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters"])("2 つのパラメーターへの %s を明示して拒否する", (action) => {
    for (const parameter of [SETTINGS_PARAM, RECORD_PARAM]) {
      expect(statements(doc, "Deny", action, parameter)).not.toEqual([]);
    }
    expect(statements(doc, "Allow", action)).toEqual([]);
  });

  it.each(["kms:Sign", "kms:GetPublicKey"])("%s は、この設置のタグの鍵だけに許す", (action) => {
    expect(allows(doc, action, KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(true);
    expect(allows(doc, action, KEY, tagsOf("ResourceTag", "other", "test"))).toBe(false);
    expect(allows(doc, action, KEY, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
    expect(allows(doc, action, KEY, {})).toBe(false);
    expect(statements(doc, "Allow", action).flatMap((s) => list(s.Resource))).toEqual([`arn:aws:kms:us-west-2:${FAKE_ACCOUNT}:key/*`]);
  });

  // api-fn の Cognito の管理の操作（#4）。利用者プールは名前で限れないので、この設置のタグのものだけに許す
  it.each(["cognito-idp:AdminGetUser", "cognito-idp:AdminUserGlobalSignOut", "cognito-idp:AdminDeleteUser"])(
    "%s は、この設置のタグの利用者プールだけに許す",
    (action) => {
      const pool = `arn:aws:cognito-idp:us-west-2:${FAKE_ACCOUNT}:userpool/us-west-2_EXAMPLE`;
      expect(allows(doc, action, pool, tagsOf("ResourceTag", "acme", "test"))).toBe(true);
      expect(allows(doc, action, pool, tagsOf("ResourceTag", "other", "test"))).toBe(false);
      expect(allows(doc, action, pool, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
      expect(allows(doc, action, pool, {})).toBe(false);
    },
  );

  it.each(["cognito-idp:AdminCreateUser", "cognito-idp:AdminSetUserPassword", "cognito-idp:DeleteUserPool"])("利用者プールの %s を許さない", (action) => {
    expect(statements(doc, "Allow", action)).toEqual([]);
  });

  it.each(["kms:CreateKey", "kms:PutKeyPolicy", "kms:ScheduleKeyDeletion", "kms:CreateGrant"])("鍵の %s を許さない", (action) => {
    expect(statements(doc, "Allow", action)).toEqual([]);
  });

  // 表 local の鍵は、関数が DynamoDB を通して使う。設置の外の鍵と、DynamoDB を通さない直の使用は許さない
  it.each(["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:ReEncryptFrom", "kms:DescribeKey"])(
    "%s は、この設置のタグの鍵を DynamoDB を通して使うときだけ許す",
    (action) => {
      const viaDynamoDb = { "kms:ViaService": "dynamodb.us-west-2.amazonaws.com" };
      expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), ...viaDynamoDb })).toBe(true);
      expect(allows(doc, action, KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(false);
      expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:ViaService": "s3.us-west-2.amazonaws.com" })).toBe(false);
      expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "other", "test"), ...viaDynamoDb })).toBe(false);
      expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "prod"), ...viaDynamoDb })).toBe(false);
      expect(allows(doc, action, KEY, viaDynamoDb)).toBe(false);
    },
  );

  // シークレットの値の鍵は、関数が直に呼ぶ（#754）。4 KB を超える値はデータキーに包む（#1505）。設置の外の鍵と、用途の文脈の無い呼び出しは許さない
  it.each(["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"])("直の %s は、この設置のタグの鍵を、用途がシークレット・コネクタ・多要素認証の文脈で使うときだけ許す", (action) => {
    const secret = { "kms:EncryptionContext:purpose": "secret" };
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), ...secret })).toBe(true);
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:EncryptionContext:purpose": "connector" })).toBe(true);
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:EncryptionContext:purpose": "mfa" })).toBe(true);
    expect(allows(doc, action, KEY, tagsOf("ResourceTag", "acme", "test"))).toBe(false);
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:EncryptionContext:purpose": "other" })).toBe(false);
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "other", "test"), ...secret })).toBe(false);
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "prod"), ...secret })).toBe(false);
    expect(allows(doc, action, KEY, secret)).toBe(false);
  });

  it.each(["kms:GenerateDataKeyWithoutPlaintext", "kms:ReEncryptFrom", "kms:DescribeKey"])("%s は、用途がシークレットの文脈があっても直には許さない", (action) => {
    expect(allows(doc, action, KEY, { ...tagsOf("ResourceTag", "acme", "test"), "kms:EncryptionContext:purpose": "secret" })).toBe(false);
  });

  // API の ID は CloudFormation が付けるので名前で限れない。この設置のアカウントとリージョンの、この設置の名前のステージの接続の経路に限る。
  // ステージの名前を設置で分けるので、同じアカウントの別の設置の接続は境界の外になる
  it("execute-api:ManageConnections は、この設置の名前のステージの接続の経路だけに許す", () => {
    const connection = (stage: string) => `arn:aws:execute-api:us-west-2:${FAKE_ACCOUNT}:a1b2c3d4e5/${stage}/POST/@connections/EXAMPLE=`;
    expect(statements(doc, "Allow", "execute-api:ManageConnections", connection("acme-test-ws"))).not.toEqual([]);
    for (const other of ["ws", "acme-prod-ws", "other-test-ws", "prod"]) {
      expect(statements(doc, "Allow", "execute-api:ManageConnections", connection(other)), other).toEqual([]);
    }
    expect(statements(doc, "Allow", "execute-api:Invoke")).toEqual([]);
    expect(statements(doc, "Allow", "execute-api:ManageConnections").flatMap((s) => list(s.Resource))).toEqual([
      `arn:aws:execute-api:us-west-2:${FAKE_ACCOUNT}:*/acme-test-ws/*/@connections/*`,
    ]);
  });

  it.each(["CreateSecret", "PutSecretValue", "GetSecretValue", "DeleteSecret"])("通知先の値の器の secretsmanager:%s は、この設置の名前の器だけに許す（#286）", (action) => {
    const secret = (name: string) => `arn:aws:secretsmanager:us-west-2:${FAKE_ACCOUNT}:secret:${name}`;
    expect(statements(doc, "Allow", `secretsmanager:${action}`, secret("acme/test/notify/usr_1/key"))).not.toEqual([]);
    expect(statements(doc, "Allow", `secretsmanager:${action}`, secret("other/test/notify/usr_1/key"))).toEqual([]);
  });

  it("lambda:InvokeFunction は、この設置の名前の関数だけに許す", () => {
    const fn = (name: string) => `arn:aws:lambda:us-west-2:${FAKE_ACCOUNT}:function:${name}`;
    expect(statements(doc, "Allow", "lambda:InvokeFunction", fn("acme-test-local-purge"))).not.toEqual([]);
    expect(statements(doc, "Allow", "lambda:InvokeFunction", fn("other-test-local-purge"))).toEqual([]);
  });

  it.each(["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"])(
    "%s は、この設置のタグのディストリビューションだけに許す",
    (action) => {
      expect(allows(doc, action, DISTRIBUTION, tagsOf("ResourceTag", "acme", "test"))).toBe(true);
      expect(allows(doc, action, DISTRIBUTION, tagsOf("ResourceTag", "other", "test"))).toBe(false);
      expect(allows(doc, action, DISTRIBUTION, tagsOf("ResourceTag", "acme", "prod"))).toBe(false);
      expect(allows(doc, action, DISTRIBUTION, {})).toBe(false);
    },
  );

  it.each(LONGEST_INPUTS)("$region で prefix と environment が最長でも 6144 文字に収まる", (input) => {
    expect(JSON.stringify(appPermissionsBoundary(input)).length).toBeLessThanOrEqual(6144);
  });
});

describe("restrictBootstrapTemplate", () => {
  const restrict = (input: BootstrapInput = INPUT, yaml = STANDARD) =>
    JSON.parse(restrictBootstrapTemplate(yaml, input)) as BootstrapTemplate;
  const template = restrict({ ...INPUT, directRoleArns: [DIRECT_ROLE] });
  const r = (id: string) => template.Resources[id]!;
  const trust = (t: BootstrapTemplate, id: string) => (t.Resources[id]!.Properties.AssumeRolePolicyDocument as Doc).Statement;
  // 反映のロールのインラインの方針
  const deployPolicy = (t: BootstrapTemplate) =>
    (t.Resources.DeploymentActionRole!.Properties.Policies as Array<{ PolicyDocument: Doc }>)[0]!.PolicyDocument;
  const deploy = deployPolicy(template);

  const principalArns = (s: Statement): unknown => {
    const condition = s.Condition as Record<string, unknown>;
    const branch = (condition["Fn::If"] as unknown[] | undefined)?.slice(1) ?? [condition];
    return branch.map((c) => (c as { ArnEquals?: Record<string, unknown> }).ArnEquals?.["aws:PrincipalArn"]);
  };

  it("CLI が標準のテンプレートで上書きしないよう、BootstrapVariant を変える", () => {
    expect(template.Parameters.BootstrapVariant!.Default).toBe("nd-factory app");
  });

  it.each(["DeploymentActionRole", "FilePublishingRole", "ImagePublishingRole"])(
    "%s は、反映のプロジェクトのロールと渡したロールの引き受けとセッションタグだけを許す",
    (id) => {
      const statements_ = trust(template, id);
      expect(statements_.map((s) => s.Action)).toEqual(["sts:AssumeRole", "sts:TagSession"]);
      for (const s of statements_) {
        for (const arns of principalArns(s) as unknown[]) expect(arns).toEqual([DEPLOY_PROJECT_ROLE, DIRECT_ROLE]);
      }
      expect(JSON.stringify(statements_)).toContain("sts:ExternalId");
    },
  );

  it("渡すロールが無ければ、反映のプロジェクトのロールだけ", () => {
    for (const s of trust(restrict(), "DeploymentActionRole")) {
      for (const arns of principalArns(s) as unknown[]) expect(arns).toEqual([DEPLOY_PROJECT_ROLE]);
    }
  });

  it("反映のロールの CloudFormation の書き込みは 7 つで、対象はアプリのスタックだけ。スタックの削除と削除保護の変更は持たない", () => {
    const writes = deploy.Statement.filter((s) => list(s.Action).some((a) => a.startsWith("cloudformation:")));
    expect(writes.flatMap((s) => list(s.Action)).sort()).toEqual(
      [
        "CreateChangeSet",
        "DeleteChangeSet",
        "ExecuteChangeSet",
        "CreateStack",
        "UpdateStack",
        "RollbackStack",
        "ContinueUpdateRollback",
      ]
        .map((a) => `cloudformation:${a}`)
        .sort(),
    );
    for (const s of writes) expect(list(s.Resource)).toEqual([APP_STACK]);
    expect(JSON.stringify(deploy)).not.toMatch(/SetStackPolicy|StackRefactor|DeleteStack|UpdateTerminationProtection/);
  });

  it("作成・更新・変更セットの作成にだけ、アプリ専用の実行のロールの条件を付ける", () => {
    const conditioned = deploy.Statement.filter((s) => s.Condition?.StringEquals?.["cloudformation:RoleArn"] !== undefined);
    expect(conditioned.flatMap((s) => list(s.Action)).sort()).toEqual([
      "cloudformation:CreateChangeSet",
      "cloudformation:CreateStack",
      "cloudformation:UpdateStack",
    ]);
    for (const s of conditioned) expect(s.Condition!.StringEquals!["cloudformation:RoleArn"]).toBe(cdkRole("cfn-exec"));
  });

  it("iam:PassRole で渡せるのはアプリ専用の実行のロールだけ", () => {
    const pass = deploy.Statement.filter((s) => list(s.Action).includes("iam:PassRole"));
    expect(pass).toHaveLength(1);
    expect(pass[0]!.Resource).toEqual({ "Fn::Sub": "${CloudFormationExecutionRole.Arn}" });
  });

  it("2 つの実行の方針と境界を足し、実行のロールは 2 つの方針の後に作る", () => {
    expect(r("NdExecutionPolicy")).toMatchObject({
      Type: "AWS::IAM::ManagedPolicy",
      Properties: { ManagedPolicyName: "acme-test-app-cfn-exec", PolicyDocument: appExecutionPolicy(INPUT) },
    });
    expect(r("NdLocalExecutionPolicy")).toMatchObject({
      Type: "AWS::IAM::ManagedPolicy",
      Properties: { ManagedPolicyName: "acme-test-app-cfn-exec-local", PolicyDocument: appLocalExecutionPolicy(INPUT) },
    });
    expect(r("NdAppBoundary")).toMatchObject({
      Type: "AWS::IAM::ManagedPolicy",
      Properties: { ManagedPolicyName: "acme-test-app-boundary", PolicyDocument: appPermissionsBoundary(INPUT) },
    });
    expect(r("CloudFormationExecutionRole").DependsOn).toEqual(["NdExecutionPolicy", "NdLocalExecutionPolicy"]);
  });

  it("lookup のロールは ReadOnlyAccess を持たず、アプリのスタックと bootstrap の版だけを読む", () => {
    const properties = r("LookupRole").Properties;
    expect(properties.ManagedPolicyArns).toBeUndefined();
    const document = (properties.Policies as Array<{ PolicyDocument: Doc }>)[0]!.PolicyDocument;
    const allowed = document.Statement.filter((s) => s.Effect === "Allow");
    expect(allowed.flatMap((s) => list(s.Action)).sort()).toEqual([
      "cloudformation:DescribeStacks",
      "cloudformation:GetTemplate",
      "ssm:GetParameter",
    ]);
    expect(allowed.flatMap((s) => list(s.Resource))).toEqual([
      APP_STACK,
      `arn:aws:ssm:us-west-2:${FAKE_ACCOUNT}:parameter/cdk-bootstrap/${QUALIFIER}/version`,
    ]);
  });

  it("アセットのバケットは、ファイルの公開のロール以外の書き込みと削除を拒否する", () => {
    const statements_ = (r("StagingBucketPolicy").Properties.PolicyDocument as Doc).Statement;
    expect(statements_.map((s) => s.Sid)).toContain("AllowSSLRequestsOnly");
    const deny = statements_.find((s) => s.Sid === "NdDenyWritesExceptFilePublishing")!;
    expect(deny).toMatchObject({
      Effect: "Deny",
      Principal: "*",
      Action: ["s3:PutObject*", "s3:DeleteObject*"],
      Condition: { ArnNotEquals: { "aws:PrincipalArn": cdkRole("file-publishing") } },
    });
  });

  it.each(LONGEST_INPUTS)("$region で CloudFormation の TemplateBody の上限の 51,200 バイトに収まる", (input) => {
    const size = Buffer.byteLength(restrictBootstrapTemplate(STANDARD, { ...input, directRoleArns: [DIRECT_ROLE] }));
    expect(size).toBeLessThanOrEqual(51_200);
  });

  it.each([
    ["反映のロールに知らない文がある", (t: BootstrapTemplate) => {
      deployPolicy(t).Statement.push({
        Sid: "NewPermissions",
        Effect: "Allow",
        Action: "cloudformation:SetStackPolicy",
        Resource: "*",
      });
    }],
    ["知っている文に操作が足された", (t: BootstrapTemplate) => {
      (deployPolicy(t).Statement[0]!.Action as string[]).push("cloudformation:SetStackPolicy");
    }],
    ["反映のロールに方針がもう 1 つある", (t: BootstrapTemplate) => {
      (t.Resources.DeploymentActionRole!.Properties.Policies as unknown[]).push({ PolicyName: "more" });
    }],
    ["信頼ポリシーに知らない主体がある", (t: BootstrapTemplate) => {
      trust(t, "FilePublishingRole").push({ Effect: "Allow", Action: "sts:AssumeRole", Principal: "*" });
    }],
    ["資源が無い", (t: BootstrapTemplate) => {
      delete t.Resources.StagingBucketPolicy;
    }],
  ])("%sテンプレートは例外にする", (_name, mutate) => {
    const standard = parse(STANDARD) as BootstrapTemplate;
    mutate(standard);
    expect(() => restrictBootstrapTemplate(JSON.stringify(standard), INPUT)).toThrow(/テンプレート/);
  });

  it("結果が 51,200 バイトを超えれば例外にする", () => {
    const standard = parse(STANDARD) as BootstrapTemplate & { Description: string };
    standard.Description = "x".repeat(51_200);
    expect(() => restrictBootstrapTemplate(JSON.stringify(standard), INPUT)).toThrow(/51200/);
  });
});

// lookup のロールと反映のロールのインラインの方針の取り出し。方針がちょうど 1 つかの確かめと、文の書き換えの結果を固定する
describe("restrictBootstrapTemplate のインラインの方針", () => {
  type InlinePolicy = { PolicyName?: string; PolicyDocument: Doc };
  const standard = () => parse(STANDARD) as BootstrapTemplate;
  const policiesOf = (t: BootstrapTemplate, id: string) => t.Resources[id]!.Properties.Policies as InlinePolicy[] | undefined;
  const restrictWith = (mutate: (t: BootstrapTemplate) => void) => {
    const t = standard();
    mutate(t);
    return () => restrictBootstrapTemplate(JSON.stringify(t), INPUT);
  };
  const VERSION_PARAM = `arn:aws:ssm:us-west-2:${FAKE_ACCOUNT}:parameter/cdk-bootstrap/${QUALIFIER}/version`;

  it("lookup のロールは、標準の拒否の文を先に残し、読み取りの 2 つの文を後ろに足す", () => {
    const original = policiesOf(standard(), "LookupRole")!;
    const restricted = JSON.parse(restrictBootstrapTemplate(STANDARD, INPUT)) as BootstrapTemplate;
    const policies = policiesOf(restricted, "LookupRole")!;
    expect(policies).toHaveLength(1);
    expect(policies[0]!.PolicyName).toBe(original[0]!.PolicyName);
    expect(policies[0]!.PolicyDocument.Version).toBe(original[0]!.PolicyDocument.Version);
    expect(policies[0]!.PolicyDocument.Statement).toEqual([
      ...original[0]!.PolicyDocument.Statement,
      { Sid: "NdReadAppStack", Effect: "Allow", Action: ["cloudformation:DescribeStacks", "cloudformation:GetTemplate"], Resource: APP_STACK },
      { Sid: "NdReadBootstrapVersion", Effect: "Allow", Action: "ssm:GetParameter", Resource: [VERSION_PARAM] },
    ]);
    expect(restricted.Resources.LookupRole!.Properties).not.toHaveProperty("ManagedPolicyArns");
  });

  it("lookup のロールの拒否の文が無くても、読み取りの 2 つの文だけを持つ方針にする", () => {
    const t = standard();
    policiesOf(t, "LookupRole")![0]!.PolicyDocument.Statement = [];
    const restricted = JSON.parse(restrictBootstrapTemplate(JSON.stringify(t), INPUT)) as BootstrapTemplate;
    expect(policiesOf(restricted, "LookupRole")![0]!.PolicyDocument.Statement.map((s) => s.Sid)).toEqual([
      "NdReadAppStack",
      "NdReadBootstrapVersion",
    ]);
  });

  it("lookup のロールの拒否の文が複数でも、すべて残す", () => {
    const t = standard();
    const extra: Statement = { Sid: "MoreDeny", Effect: "Deny", Action: "s3:GetObject", Resource: "*" };
    policiesOf(t, "LookupRole")![0]!.PolicyDocument.Statement.push(extra);
    const restricted = JSON.parse(restrictBootstrapTemplate(JSON.stringify(t), INPUT)) as BootstrapTemplate;
    expect(policiesOf(restricted, "LookupRole")![0]!.PolicyDocument.Statement.map((s) => s.Sid)).toEqual([
      "DontReadSecrets",
      "MoreDeny",
      "NdReadAppStack",
      "NdReadBootstrapVersion",
    ]);
  });

  it("反映のロールの方針は 1 つのまま、名前と版を保つ", () => {
    const original = policiesOf(standard(), "DeploymentActionRole")!;
    const restricted = JSON.parse(restrictBootstrapTemplate(STANDARD, INPUT)) as BootstrapTemplate;
    const policies = policiesOf(restricted, "DeploymentActionRole")!;
    expect(policies).toHaveLength(1);
    expect(policies[0]!.PolicyName).toBe(original[0]!.PolicyName);
    expect(policies[0]!.PolicyDocument.Version).toBe(original[0]!.PolicyDocument.Version);
  });

  it.each([
    ["方針が無い", (t: BootstrapTemplate) => {
      delete t.Resources.LookupRole!.Properties.Policies;
    }],
    ["方針が空", (t: BootstrapTemplate) => {
      t.Resources.LookupRole!.Properties.Policies = [];
    }],
    ["方針が 2 つ", (t: BootstrapTemplate) => {
      const policies = policiesOf(t, "LookupRole")!;
      policies.push(structuredClone(policies[0]!));
    }],
    ["方針に文の並びが無い", (t: BootstrapTemplate) => {
      delete (policiesOf(t, "LookupRole")![0]!.PolicyDocument as Partial<Doc>).Statement;
    }],
    ["許可の文がある", (t: BootstrapTemplate) => {
      policiesOf(t, "LookupRole")![0]!.PolicyDocument.Statement.push({ Effect: "Allow", Action: "s3:GetObject", Resource: "*" });
    }],
  ])("lookup のロールの%sテンプレートは、インラインの方針の例外にする", (_name, mutate) => {
    expect(restrictWith(mutate)).toThrow(/lookup のロールのインラインの方針/);
  });

  it.each([
    ["が無い", (t: BootstrapTemplate) => {
      delete t.Resources.LookupRole!.Properties.ManagedPolicyArns;
    }],
    ["に別の方針が足された", (t: BootstrapTemplate) => {
      (t.Resources.LookupRole!.Properties.ManagedPolicyArns as unknown[]).push("arn:aws:iam::aws:policy/AdministratorAccess");
    }],
  ])("lookup のロールの管理ポリシー%sテンプレートは例外にする", (_name, mutate) => {
    expect(restrictWith(mutate)).toThrow(/lookup のロールの管理ポリシー/);
  });

  it.each([
    ["方針が無い", (t: BootstrapTemplate) => {
      delete t.Resources.DeploymentActionRole!.Properties.Policies;
    }],
    ["方針が空", (t: BootstrapTemplate) => {
      t.Resources.DeploymentActionRole!.Properties.Policies = [];
    }],
    ["方針が 2 つ", (t: BootstrapTemplate) => {
      const policies = policiesOf(t, "DeploymentActionRole")!;
      policies.push(structuredClone(policies[0]!));
    }],
  ])("反映のロールの%sテンプレートは、方針が 1 つでない例外にする", (_name, mutate) => {
    expect(restrictWith(mutate)).toThrow(/反映のロールのインラインの方針が 1 つでない/);
  });

  it("反映のロールの方針の確かめより先に、lookup のロールの方針を確かめる", () => {
    const run = restrictWith((t) => {
      delete t.Resources.LookupRole!.Properties.Policies;
      delete t.Resources.DeploymentActionRole!.Properties.Policies;
    });
    expect(run).toThrow(/lookup のロールのインラインの方針/);
  });
});

// 設定の domain の権限（#708）。ホストゾーン・レコードの種類・名前・変更の種類の条件まで当てて評価する
describe("設定の domain の権限", () => {
  const input: BootstrapInput = { ...INPUT, settings: { ...INPUT.settings, domain: DOMAIN } };
  const boundary = appPermissionsBoundary(input) as Doc;
  const execution: Doc = { Statement: [...appExecutionPolicy(input).Statement, ...appLocalExecutionPolicy(input).Statement] as Statement[] };
  const ZONE = `arn:aws:route53:::hostedzone/${DOMAIN.hosted_zone_id}`;
  const OTHER_ZONE = "arn:aws:route53:::hostedzone/Z9999999EXAMPLE";
  const CHANGE = "arn:aws:route53:::change/C0000000EXAMPLE";
  const certificate = (region: string) => `arn:aws:acm:${region}:${FAKE_ACCOUNT}:certificate/EXAMPLE`;

  type Change = { actions: string[]; types: string[]; names: string[] };
  const CONTEXT_KEYS: Record<string, keyof Change> = {
    "route53:ChangeResourceRecordSetsActions": "actions",
    "route53:ChangeResourceRecordSetsRecordTypes": "types",
    "route53:ChangeResourceRecordSetsNormalizedRecordNames": "names",
  };

  // 変更の要求の値（複数）が、ForAllValues の条件をすべて満たすか。ほかの演算子は満たさないとみなす
  function holds(condition: Statement["Condition"] = {}, change?: Change): boolean {
    return Object.entries(condition).every(([operator, entries]) =>
      Object.entries(entries).every(([key, expected]) => {
        const values = change?.[CONTEXT_KEYS[key]!] ?? [];
        const patterns = list(expected);
        if (operator === "ForAllValues:StringEquals") return values.every((v) => patterns.includes(v));
        if (operator === "ForAllValues:StringLike") return values.every((v) => patterns.some((p) => matches(p, v)));
        return false;
      }),
    );
  }
  const allowed = (doc: Doc, action: string, resource: string, change?: Change) =>
    statements(doc, "Allow", action, resource).some((s) => holds(s.Condition, change)) &&
    !statements(doc, "Deny", action, resource).some((s) => s.Condition === undefined);
  const record = (types: string[], names: string[], actions = ["UPSERT"]): Change => ({ actions, types, names });

  it("domain の無い設定では、ACM と Route 53 の操作が境界にも実行のロールにも無く、bootstrap の合成の結果も変わらない", () => {
    const docs = [appPermissionsBoundary(INPUT), appExecutionPolicy(INPUT), appLocalExecutionPolicy(INPUT)] as Doc[];
    expect(docs.flatMap((d) => d.Statement.flatMap((s) => list(s.Action))).filter((a) => /^(acm|route53):/.test(a))).toEqual([]);
    const withoutKey = { ...INPUT, settings: { prefix: "acme", environment: "test" } };
    expect(restrictBootstrapTemplate(STANDARD, { ...INPUT, settings: { ...INPUT.settings, domain: undefined } })).toBe(
      restrictBootstrapTemplate(STANDARD, withoutKey),
    );
    expect(restrictBootstrapTemplate(STANDARD, input)).not.toBe(restrictBootstrapTemplate(STANDARD, withoutKey));
  });

  describe("権限の境界（証明書を求める関数のロール）", () => {
    it("証明書の求めは資源を指定できないので全体に、ほかの証明書の操作は us-east-1 の証明書だけに許す", () => {
      expect(allowed(boundary, "acm:RequestCertificate", "*")).toBe(true);
      for (const action of ["acm:DescribeCertificate", "acm:DeleteCertificate", "acm:AddTagsToCertificate"]) {
        expect(allowed(boundary, action, certificate("us-east-1"))).toBe(true);
        expect(allowed(boundary, action, certificate("us-west-2"))).toBe(false);
      }
      expect(allowed(boundary, "acm:ImportCertificate", certificate("us-east-1"))).toBe(false);
      expect(allowed(boundary, "route53:GetChange", CHANGE)).toBe(true);
    });

    it("設定のホストゾーンに、domain.name の下の検証の CNAME を UPSERT と DELETE で書ける", () => {
      expect(allowed(boundary, "route53:ChangeResourceRecordSets", ZONE, record(["CNAME"], ["_abc.nd.example.com"]))).toBe(true);
      expect(allowed(boundary, "route53:ChangeResourceRecordSets", ZONE, record(["CNAME"], ["_abc.nd.example.com"], ["DELETE"]))).toBe(true);
    });

    it.each([
      ["ほかのホストゾーン", OTHER_ZONE, record(["CNAME"], ["_abc.nd.example.com"])],
      ["A のレコード", ZONE, record(["A"], ["_abc.nd.example.com"])],
      ["CNAME と A を混ぜた変更", ZONE, record(["CNAME", "A"], ["_abc.nd.example.com"])],
      ["CREATE の変更", ZONE, record(["CNAME"], ["_abc.nd.example.com"], ["CREATE"])],
      ["domain.name そのもの（既存のレコード）", ZONE, record(["CNAME"], ["nd.example.com"])],
      ["domain.name の外の名前", ZONE, record(["CNAME"], ["_abc.example.com"])],
      ["範囲の中と外の名前を混ぜた変更", ZONE, record(["CNAME"], ["_abc.nd.example.com", "www.example.com"])],
    ])("%sは書けない", (_name, zone, change) => {
      expect(allowed(boundary, "route53:ChangeResourceRecordSets", zone, change)).toBe(false);
    });

    it("ホストゾーンの作成と削除を許さない", () => {
      expect(allowed(boundary, "route53:CreateHostedZone", "*")).toBe(false);
      expect(allowed(boundary, "route53:DeleteHostedZone", ZONE)).toBe(false);
    });
  });

  describe("実行のロール", () => {
    it.each(["CREATE", "UPSERT", "DELETE"])("設定のホストゾーンの domain.name の A と AAAA を %s で変えられる", (action) => {
      expect(allowed(execution, "route53:ChangeResourceRecordSets", ZONE, record(["A", "AAAA"], ["nd.example.com"], [action]))).toBe(true);
    });

    it.each([
      ["ほかのホストゾーン", OTHER_ZONE, record(["A"], ["nd.example.com"])],
      ["CNAME のレコード", ZONE, record(["CNAME"], ["nd.example.com"])],
      ["TXT のレコード", ZONE, record(["TXT"], ["nd.example.com"])],
      ["domain.name の下の名前", ZONE, record(["A"], ["www.nd.example.com"])],
      ["domain.name の上の名前", ZONE, record(["A"], ["example.com"])],
      ["範囲の中と外の名前を混ぜた変更", ZONE, record(["A"], ["nd.example.com", "example.com"])],
    ])("%sは変えられない", (_name, zone, change) => {
      expect(allowed(execution, "route53:ChangeResourceRecordSets", zone, change)).toBe(false);
    });

    it("読み取りは設定のホストゾーンだけ", () => {
      for (const action of ["route53:GetHostedZone", "route53:ListResourceRecordSets"]) {
        expect(allowed(execution, action, ZONE)).toBe(true);
        expect(allowed(execution, action, OTHER_ZONE)).toBe(false);
      }
      expect(allowed(execution, "route53:GetChange", CHANGE)).toBe(true);
    });

    it("証明書は us-east-1 のものを読むだけで、求め・消し・タグ付けはできない", () => {
      expect(allowed(execution, "acm:DescribeCertificate", certificate("us-east-1"))).toBe(true);
      expect(allowed(execution, "acm:DescribeCertificate", certificate("us-west-2"))).toBe(false);
      for (const action of ["acm:RequestCertificate", "acm:DeleteCertificate", "acm:AddTagsToCertificate"]) {
        expect(allowed(execution, action, certificate("us-east-1"))).toBe(false);
      }
    });

    it("ACM と Route 53 の許可は 2 つ目の実行の管理ポリシーだけが持つ", () => {
      const domainActions = (d: Doc) => d.Statement.flatMap((s) => list(s.Action)).filter((a) => /^(acm|route53):/.test(a));
      expect(domainActions(appExecutionPolicy(input) as Doc)).toEqual([]);
      expect(domainActions(appLocalExecutionPolicy(input) as Doc)).not.toEqual([]);
    });
  });

  // ドメイン名は 64 文字まで、ホストゾーンの ID は 32 文字まで
  it.each(LONGEST_INPUTS)("$region で prefix・environment・domain が最長でも、3 つの管理ポリシーが 6144 文字に収まる", (longest) => {
    const domain = { name: `${"a".repeat(52)}.example.com`, hosted_zone_id: `Z${"A".repeat(31)}` };
    const withDomain = { ...longest, settings: { ...longest.settings, domain } };
    expect(domain.name).toHaveLength(64);
    for (const doc of [appExecutionPolicy(withDomain), appLocalExecutionPolicy(withDomain), appPermissionsBoundary(withDomain)]) {
      expect(JSON.stringify(doc).length).toBeLessThanOrEqual(6144);
    }
  });
});
