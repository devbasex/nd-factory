import { CONNECTOR_CONTEXT } from "@nd-factory/contracts/rows/connectors";
import { SECRET_CONTEXT } from "@nd-factory/contracts/rows/secrets";
import type { Settings } from "@nd-factory/contracts/settings";
import { parse } from "yaml";
import {
  appBootstrapArns,
  appBootstrapNames,
  appQualifier,
  appResourceNames,
  cdkRoleArn,
  deployRoleName,
  installationPrefixes,
  launchDeclaredParameterName,
  pipelineResourceNames,
  resourceName,
  settingsParameterName,
  stackName,
  TAG_KEYS,
} from "./naming.ts";

// アプリ専用の bootstrap のテンプレート。打つ版の CDK の標準のテンプレートに、設置ごとの制約と値を当てる。
// 反映のパイプラインは人を待たずに反映するため、起点のブランチの合成が何を作っても、パイプライン自身・
// ほかの設置・段階を決める設定を書き換えられないことを、AWS の側の権限で縛る

export type BootstrapInput = {
  partition: string;
  account: string;
  region: string;
  // domain があれば、証明書とフロントのドメイン名のレコードの権限を足す。無ければ方針は変わらない
  settings: Pick<Settings, "prefix" | "environment" | "domain">;
  // 反映のプロジェクトのロールのほかに、反映と公開のロールを引き受けてよい主体
  directRoleArns: string[];
};

type Statement = {
  Sid?: string;
  Effect: "Allow" | "Deny";
  Action: string | string[];
  Resource?: unknown;
  Condition?: Record<string, unknown>;
  Principal?: unknown;
};

export type PolicyDocument = { Version: "2012-10-17"; Statement: Statement[] };

// CloudFormation の TemplateBody の上限。初めての bootstrap にはテンプレートを置くバケットが無い
const MAX_TEMPLATE_BYTES = 51_200;

// 資源の ARN の形。サービスが許すかぎり、この設置の名前の資源に限る
function arnShapes(input: BootstrapInput) {
  const { partition, account, region, settings: s } = input;
  const qualifier = appQualifier(s);
  const { resource: prefix, secret: secretPrefix } = installationPrefixes(s);
  const arn = (service: string, resource: string, r = region, a = account) => `arn:${partition}:${service}:${r}:${a}:${resource}`;
  const iam = (resource: string) => arn("iam", resource, "");
  const bootstrap = appBootstrapArns({ partition, account, region }, s);
  const pipeline = pipelineResourceNames(s);
  const pipelineStackName = stackName(s, "pipeline");
  const distribution = arn("cloudfront", "distribution/*", "");
  return {
    function: [arn("lambda", `function:${prefix}-*`)],
    // ストリームが関数を呼ぶ結び（イベントソースマッピング）。ID は Lambda が付けて名前で限れないので、許可の条件で呼ぶ関数を限る
    eventSource: ["*"],
    // 結びのタグの操作は関数の条件を使えない。別の設置の結びは otherInstallationDenies の拒否が守る
    eventSourceTags: [arn("lambda", "event-source-mapping:*")],
    // Lambda のレイヤーの名前は CloudFormation が論理 ID から付け、接頭辞を持たない
    layer: [arn("lambda", "layer:*")],
    logGroup: [arn("logs", `log-group:/aws/lambda/${prefix}-*`), arn("logs", `log-group:${prefix}-*`)],
    table: [arn("dynamodb", `table/${prefix}-*`)],
    bucket: [`arn:${partition}:s3:::${resourceName(s, "app")}-*`],
    assetsBucket: [bootstrap.assetsBucket],
    assets: [`${bootstrap.assetsBucket}/*`],
    apiGateway: ["apis", "apis/*", "tags/*"].map((path) => `arn:${partition}:apigateway:${region}::/${path}`),
    // タグで限る資源。Cognito のユーザープール・CloudFront のディストリビューション・KMS の鍵は名前で限れない。
    // CloudFront の関数は名前でも限る。独立の文にすると管理ポリシーの上限に収まらないので、同じ文に置く
    tagged: [arn("cognito-idp", "userpool/*"), distribution, arn("cloudfront", `function/${prefix}-*`, ""), arn("kms", "key/*")],
    // アプリのロールが署名に使う KMS の鍵。権限の境界がタグで限る
    key: [arn("kms", "key/*")],
    // api-fn が管理の操作を送る利用者プール。権限の境界がタグで限る
    userPool: [arn("cognito-idp", "userpool/*")],
    // 表 local を暗号化する KMS の鍵。名前で限れないので、許可の条件でこの設置のタグと使い方を限る（署名の鍵と条件が違うので別の形にする）
    localKey: [arn("kms", "key/*")],
    // シークレットの値と、コネクタの相手の token を暗号化する KMS の鍵。権限の境界がタグと暗号化の文脈で限る
    secretsKey: [arn("kms", "key/*")],
    // 定期ジョブのスケジュール（スケジュールのグループによらず、この設置の名前のもの）
    schedule: [arn("scheduler", `schedule/*/${prefix}-*`)],
    // WebSocket API の接続の管理。API の ID は CloudFormation が付けるので名前で限れず、この設置の名前のステージと経路の形で限る
    socketConnections: [arn("execute-api", `*/${appResourceNames(s).machineSocketStage}/*/@connections/*`)],
    // タグを持てないので、この設置に限れない
    originAccessControl: [arn("cloudfront", "origin-access-control/*", "")],
    ec2: [arn("ec2", "*")],
    // 種類を * にしない。スナップショットはタグの拒否が当たらず、同じ接頭辞のバックアップを消せてしまう
    rds: ["cluster", "db", "cluster-pg", "subgrp"].map((kind) => arn("rds", `${kind}:${prefix}-*`)),
    secret: [arn("secretsmanager", `secret:${secretPrefix}/*`)],
    ecsCluster: [arn("ecs", `cluster/${prefix}-*`)],
    // パイプラインの失敗の知らせのトピックも同じ接頭辞を持つので、アプリのトピックは名前で指す
    topic: [arn("sns", appResourceNames(s).opsTopic)],
    budget: [arn("budgets", `budget/${prefix}-*`, "")],
    bootstrapVersion: [arn("ssm", `parameter/cdk-bootstrap/${qualifier}/version`)],
    serviceLinkedRole: ["rds", "ecs", "replication.dynamodb"].map((service) => iam(`role/aws-service-role/${service}.amazonaws.com/*`)),
    ecrRepository: [arn("ecr", `repository/${prefix}-*`)],
    dbCluster: [arn("rds", `cluster:${prefix}-*`)],
    distribution: [distribution],
    securityGroup: [arn("ec2", "security-group/*")],
    appRole: [iam(`role/${resourceName(s, "app")}-*`)],
    boundary: bootstrap.boundaryPolicy,
    executionPolicy: bootstrap.executionPolicy,
    localExecutionPolicy: bootstrap.localExecutionPolicy,
    // 権限の境界と実行の管理ポリシー（<prefix>-<environment>-app-boundary・-app-cfn-exec）
    appPolicies: iam(`policy/${resourceName(s, "app")}-*`),
    appStack: arn("cloudformation", `stack/${stackName(s, "app")}/*`),
    pipelineStack: arn("cloudformation", `stack/${pipelineStackName}/*`),
    pipelineRoles: [iam(`role/${deployRoleName(s, region)}`), iam(`role/${pipelineStackName}-*`)],
    pipeline: arn("codepipeline", pipeline.pipeline),
    deployProject: arn("codebuild", `project/${pipeline.deployProject}`),
    parameters: [settingsParameterName(s), launchDeclaredParameterName(s)].map((name) => arn("ssm", `parameter${name}`)),
    // 資源を指定できない操作だけに使う
    any: ["*"],
    // 作る要求に、この設置のタグを求める操作
    requestTagged: ["*"],
  };
}

// この設置のタグの条件
function ownTags(s: BootstrapInput["settings"], context: "aws:RequestTag" | "aws:ResourceTag"): Record<string, unknown> {
  const [prefixKey, envKey] = TAG_KEYS;
  return { StringEquals: { [`${context}/${prefixKey}`]: s.prefix, [`${context}/${envKey}`]: s.environment } };
}

// 別の設置のタグが付いた資源への操作を、サービスによらず拒む。タグの無い資源には当たらない
function otherInstallationDenies(s: BootstrapInput["settings"]): Statement[] {
  const [prefixKey, envKey] = TAG_KEYS;
  return [
    [prefixKey, s.prefix],
    [envKey, s.environment],
  ].map(([key, value]) => {
    const tag = `aws:ResourceTag/${key}`;
    return { Effect: "Deny", Action: "*", Resource: "*", Condition: { Null: { [tag]: "false" }, StringNotEquals: { [tag]: value } } };
  });
}

// タグの無い既存の KMS の鍵に、この設置のタグを付けるのを拒む。鍵のタグ付けの許可は要求のタグしか見ないので、
// これが無いと、実行のロールは既存の鍵にこの設置のタグを付けて、この設置の鍵として操作できる。
// タグを付けて鍵を作る CreateKey はこの拒否に当たらない（検証用のアカウントで 2026-12-03 に確かめた）
function untaggedKeyTagDeny(): Statement {
  const [prefixKey] = TAG_KEYS;
  return { Effect: "Deny", Action: "kms:TagResource", Resource: "*", Condition: { Null: { [`aws:ResourceTag/${prefixKey}`]: "true" } } };
}

// 設定の domain の証明書とフロントのドメイン名のレコードの権限（#708）。ホストゾーンはこの設定のものだけにし、
// レコードの種類と名前を条件で限る。CloudFront の証明書は us-east-1 にしか置けない
function domainShapes(input: BootstrapInput, domain: NonNullable<Settings["domain"]>) {
  const { partition, account } = input;
  return {
    hostedZone: `arn:${partition}:route53:::hostedzone/${domain.hosted_zone_id}`,
    change: `arn:${partition}:route53:::change/*`,
    certificate: `arn:${partition}:acm:us-east-1:${account}:certificate/*`,
  };
}

// 証明書を求めるカスタムリソースの関数のロールが使う操作。検証のレコードは CNAME で、名前は domain.name の下にある。
// UPSERT で書き、domain を外すと DELETE で消す。RequestCertificate は資源を指定できない
function domainBoundaryStatements(input: BootstrapInput): Statement[] {
  const domain = input.settings.domain;
  if (!domain) return [];
  const shapes = domainShapes(input, domain);
  return [
    { Effect: "Allow", Action: "acm:RequestCertificate", Resource: "*" },
    { Effect: "Allow", Action: ["acm:AddTagsToCertificate", "acm:DeleteCertificate", "acm:DescribeCertificate"], Resource: shapes.certificate },
    { Effect: "Allow", Action: "route53:GetChange", Resource: shapes.change },
    {
      Effect: "Allow",
      Action: "route53:ChangeResourceRecordSets",
      Resource: shapes.hostedZone,
      Condition: {
        "ForAllValues:StringEquals": {
          "route53:ChangeResourceRecordSetsRecordTypes": ["CNAME"],
          "route53:ChangeResourceRecordSetsActions": ["UPSERT", "DELETE"],
        },
        "ForAllValues:StringLike": { "route53:ChangeResourceRecordSetsNormalizedRecordNames": [`*.${domain.name}`] },
      },
    },
  ];
}

// 実行のロールがフロントのドメイン名の A と AAAA を作り・消し、CloudFront に証明書を付けるのに使う操作。
// 名前は domain.name だけにする。読み取りの 2 つは条件のキーを持たないので、書き込みと文を分ける
function domainExecutionStatements(input: BootstrapInput): Statement[] {
  const domain = input.settings.domain;
  if (!domain) return [];
  const shapes = domainShapes(input, domain);
  return [
    {
      Effect: "Allow",
      Action: "route53:ChangeResourceRecordSets",
      Resource: shapes.hostedZone,
      Condition: {
        "ForAllValues:StringEquals": {
          "route53:ChangeResourceRecordSetsRecordTypes": ["A", "AAAA"],
          "route53:ChangeResourceRecordSetsNormalizedRecordNames": [domain.name],
        },
      },
    },
    { Effect: "Allow", Action: ["route53:GetHostedZone", "route53:ListResourceRecordSets"], Resource: shapes.hostedZone },
    { Effect: "Allow", Action: "route53:GetChange", Resource: shapes.change },
    { Effect: "Allow", Action: "acm:DescribeCertificate", Resource: shapes.certificate },
  ];
}

type Shapes = ReturnType<typeof arnShapes>;
type ListShape = { [K in keyof Shapes]: Shapes[K] extends string[] ? K : never }[keyof Shapes];
type Grant = { on: ListShape; actions: string[] };

const grant = (on: ListShape, service: string, actions: string): Grant => ({
  on,
  actions: actions.split(" ").map((a) => `${service}:${a}`),
});

// この設置の名前で始まる資源は、そのサービスの操作をまとめて許す。操作を 1 つずつ並べると、
// 管理ポリシーの上限の 6,144 文字に収まらない。名前で限れない資源（EC2・Cognito・CloudFront）は操作の形で限り、
// タグでも限る（Cognito と CloudFront は許可の条件、EC2 は otherInstallationDenies の拒否）
const own = (on: ListShape, service: string): Grant => grant(on, service, "*");

const ASSET_READ = grant("assets", "s3", "GetObject*");
const API_GATEWAY = [own("apiGateway", "apigateway")];
const ec2 = (actions: string): Grant[] => [grant("any", "ec2", "Describe*"), grant("ec2", "ec2", `${actions} *Tags`)];
const RDS = [grant("any", "rds", "Describe*"), own("rds", "rds")];
const userPool = [grant("any", "cognito-idp", "CreateUserPool DescribeUserPoolDomain"), grant("tagged", "cognito-idp", "*UserPool* *Provider *Resource *Branding*")];
const CUSTOM_RESOURCE = [own("function", "lambda")];
const SECRET = [grant("any", "secretsmanager", "GetRandomPassword"), own("secret", "secretsmanager")];

// アプリのスタックの CloudFormation の資源の型ごとに、作成・更新・削除に要る操作と資源の形。
// IAM のロールと方針の操作は、条件つきの文（iamStatements）が持つ
export const EXECUTION_ALLOW: Readonly<Record<string, readonly Grant[]>> = {
  "AWS::ApiGatewayV2::Api": API_GATEWAY,
  "AWS::ApiGatewayV2::Authorizer": API_GATEWAY,
  "AWS::ApiGatewayV2::Integration": API_GATEWAY,
  "AWS::ApiGatewayV2::Route": API_GATEWAY,
  "AWS::ApiGatewayV2::Stage": API_GATEWAY,
  "AWS::Budgets::Budget": [own("budget", "budgets")],
  "AWS::CDK::Metadata": [],
  // CreateDistribution は資源の ARN を指定できない。作る時点のタグ付けは、資源にまだタグが無いので要求のタグで許す
  "AWS::CloudFront::Distribution": [
    grant("requestTagged", "cloudfront", "CreateDistribution TagResource"),
    grant("tagged", "cloudfront", "*Distribution* *Resource*"),
  ],
  // CreateFunction も資源の ARN を指定できない。タグの操作は、ディストリビューションの行の *Resource* が関数にも当たる
  "AWS::CloudFront::Function": [
    grant("requestTagged", "cloudfront", "CreateFunction TagResource"),
    grant("tagged", "cloudfront", "*Function"),
  ],
  // 証明書を求めるカスタムリソース（設定の domain）。関数を呼ぶだけで、ACM と Route 53 の操作は domainStatements が持つ
  "AWS::CloudFormation::CustomResource": CUSTOM_RESOURCE,
  "AWS::CloudFront::OriginAccessControl": [
    grant("any", "cloudfront", "CreateOriginAccessControl"),
    grant("originAccessControl", "cloudfront", "*OriginAccessControl*"),
  ],
  "AWS::Cognito::UserPool": userPool,
  "AWS::Cognito::ManagedLoginBranding": userPool,
  "AWS::Cognito::UserPoolClient": userPool,
  "AWS::Cognito::UserPoolDomain": userPool,
  "AWS::Cognito::UserPoolIdentityProvider": userPool,
  // ListTables は資源を指定できない。サービスリンクロールは、アカウントで初めて作るグローバルテーブルが要る
  "AWS::DynamoDB::GlobalTable": [
    own("table", "dynamodb"),
    grant("any", "dynamodb", "ListTables"),
    grant("serviceLinkedRole", "iam", "CreateServiceLinkedRole"),
  ],
  "AWS::EC2::InternetGateway": ec2("*InternetGateway"),
  "AWS::EC2::Route": ec2("*Route"),
  "AWS::EC2::RouteTable": ec2("*RouteTable"),
  "AWS::EC2::SecurityGroup": ec2("*SecurityGroup*"),
  "AWS::EC2::SecurityGroupEgress": ec2("*SecurityGroup*"),
  "AWS::EC2::SecurityGroupIngress": ec2("*SecurityGroup*"),
  "AWS::EC2::Subnet": ec2("*Subnet *SubnetAttribute"),
  "AWS::EC2::SubnetRouteTableAssociation": ec2("*RouteTable ReplaceRouteTableAssociation"),
  "AWS::EC2::VPC": ec2("*Vpc *VpcAttribute"),
  "AWS::EC2::VPCEndpoint": ec2("*VpcEndpoint*"),
  "AWS::EC2::VPCGatewayAttachment": ec2("*InternetGateway"),
  "AWS::ECS::Cluster": [grant("any", "ecs", "CreateCluster"), own("ecsCluster", "ecs")],
  "AWS::IAM::Policy": [],
  "AWS::IAM::Role": [],
  // 署名の鍵。操作は管理ポリシーの上限に収めるためワイルドカードで書き、署名（kms:Sign）はどちらにも当たらない
  "AWS::KMS::Key": [grant("requestTagged", "kms", "CreateKey TagResource"), grant("tagged", "kms", "*Key* *Resource*")],
  "AWS::Lambda::EventInvokeConfig": [own("function", "lambda")],
  "AWS::Lambda::Function": [own("function", "lambda"), grant("layer", "lambda", "GetLayerVersion"), ASSET_READ],
  "AWS::Lambda::LayerVersion": [grant("layer", "lambda", "*LayerVersion"), ASSET_READ],
  "AWS::Lambda::Permission": [own("function", "lambda")],
  // 関数の URL（コネクタの中継）。操作の資源は関数の ARN なので、関数の行の許可に収まる
  "AWS::Lambda::Url": [own("function", "lambda")],
  "AWS::Logs::LogGroup": [grant("any", "logs", "Describe*"), own("logGroup", "logs")],
  "AWS::RDS::DBCluster": [...RDS, grant("serviceLinkedRole", "iam", "CreateServiceLinkedRole")],
  "AWS::RDS::DBClusterParameterGroup": RDS,
  "AWS::RDS::DBInstance": RDS,
  "AWS::RDS::DBSubnetGroup": RDS,
  // フロントのドメイン名の A と AAAA（設定の domain）。ホストゾーンと名前の条件が要るので、操作は domainStatements が持つ
  "AWS::Route53::RecordSet": [],
  "AWS::S3::Bucket": [own("bucket", "s3")],
  "AWS::S3::BucketPolicy": [own("bucket", "s3")],
  "AWS::SNS::Subscription": [own("topic", "sns")],
  "AWS::SNS::Topic": [own("topic", "sns")],
  "AWS::SNS::TopicPolicy": [own("topic", "sns")],
  "AWS::SecretsManager::Secret": SECRET,
  "AWS::SecretsManager::SecretTargetAttachment": SECRET,
  "Custom::CDKBucketDeployment": CUSTOM_RESOURCE,
  "Custom::VpcRestrictDefaultSG": CUSTOM_RESOURCE,
};

// 手元のオーガナイザー（#399）の資源の型ごとの許可。実行の管理ポリシーの上限の 6,144 文字に収まらないので、
// 2 つ目の実行の管理ポリシー（appLocalExecutionPolicy）が持つ。実行のロールには両方が付くので、資源の型の許可は
// 2 つの表の行を合わせたものになる（表 local の鍵の利用の許可の作成は、DynamoDB の行に足す）
export const LOCAL_EXECUTION_ALLOW: Readonly<Record<string, readonly Grant[]>> = {
  // 表 local を、この設置の鍵で暗号化する。DynamoDB が表のために鍵の利用の許可（grant）を作るので、その作成だけを足す。
  // 鍵の読み取り（DescribeKey）は EXECUTION_ALLOW の鍵の行が持つ
  "AWS::DynamoDB::GlobalTable": [grant("localKey", "kms", "CreateGrant")],
  // 通知の表のストリームが、通知を送る関数を呼ぶ（#286）
  "AWS::Lambda::EventSourceMapping": [grant("eventSource", "lambda", "*EventSourceMapping"), grant("eventSourceTags", "lambda", "ListTags TagResource UntagResource")],
  "AWS::Scheduler::Schedule": [own("schedule", "scheduler")],
};

// アプリのスタックが渡すロールの渡し先
const PASSED_TO_SERVICES = ["lambda.amazonaws.com", "ecs-tasks.amazonaws.com"];
// 2 つ目の実行の管理ポリシーが持つ渡し先。スケジューラーは定期ジョブの関数を呼ぶロールを受ける
const LOCAL_PASSED_TO_SERVICES = ["scheduler.amazonaws.com"];

// 境界を指定した場合だけ許す、ロールの権限を変える操作
const BOUNDED_ROLE_ACTIONS = [
  "iam:CreateRole",
  "iam:PutRolePolicy",
  "iam:AttachRolePolicy",
  "iam:DetachRolePolicy",
  "iam:DeleteRolePolicy",
  "iam:PutRolePermissionsBoundary",
];

function iamStatements(shapes: Shapes): Statement[] {
  return [
    {
      Effect: "Allow",
      Action: BOUNDED_ROLE_ACTIONS,
      Resource: shapes.appRole,
      Condition: { ArnEquals: { "iam:PermissionsBoundary": shapes.boundary } },
    },
    {
      Effect: "Allow",
      // iam:Update*Role* は UpdateAssumeRolePolicy と UpdateRole* に当たる。資源はアプリのロールだけ
      Action: ["iam:Update*Role*", "iam:DeleteRole", "iam:*TagRole", "iam:Get*", "iam:List*"],
      Resource: shapes.appRole,
    },
    {
      Effect: "Allow",
      Action: "iam:PassRole",
      Resource: shapes.appRole,
      Condition: { StringEquals: { "iam:PassedToService": PASSED_TO_SERVICES } },
    },
  ];
}

// パイプライン自身・段階を決める設定・上限を決める方針を変える操作の拒否。
// 対象の資源はアプリの反映が触らないので、サービスの操作をまとめて拒む
function denyStatements(shapes: Shapes): Statement[] {
  return [
    // 拒否の文は管理ポリシーの上限に収めるために縮める。拒む向きにしか広がらない。操作はすべてを拒み（これらの資源に
    // 当たるのは CloudFormation・CodePipeline・CodeBuild・IAM の操作だけ）、2 つの管理ポリシー（権限の境界と実行の
    // 管理ポリシー）はアプリの名前の管理ポリシーでまとめて拒む（実行のロールに管理ポリシーを作る許可は無い）
    {
      Effect: "Deny",
      Action: "*",
      Resource: [shapes.pipelineStack, shapes.pipeline, shapes.deployProject, ...shapes.pipelineRoles, shapes.appPolicies],
    },
    { Effect: "Deny", Action: "iam:DeleteRolePermissionsBoundary", Resource: "*" },
    { Effect: "Deny", Action: ["ssm:PutParameter", "ssm:DeleteParameter*"], Resource: shapes.parameters },
  ];
}

// サービスの操作をまとめて許す条件なしの文を 1 つにする。操作はそのサービスの資源の ARN にしか当たらないので、
// 許可の範囲は変わらず、文ごとの繰り返しの分だけ短くなる
function mergeWholeService(statements: Statement[]): Statement[] {
  const whole = (s: Statement) => s.Condition === undefined && (s.Action as string[]).every((a) => a.endsWith(":*"));
  const merged: Statement[] = [];
  const kept: Statement[] = [];
  for (const s of statements) (whole(s) ? merged : kept).push(s);
  if (merged.length === 0) return statements;
  return [
    {
      Effect: "Allow",
      Action: merged.flatMap((s) => s.Action),
      Resource: merged.flatMap((s) => s.Resource as string[]),
    },
    ...kept,
  ];
}

// 同じ文の別のワイルドカードの操作に含まれる操作を落とす（例: lambda:*LayerVersion があれば lambda:GetLayerVersion）。
// 許可の範囲は変わらず、管理ポリシーの上限に収めるために短くする
function withoutCovered(actions: string[]): string[] {
  const glob = (a: string) => new RegExp(`^${a.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
  return actions.filter((a) => !actions.some((other) => other !== a && other.includes("*") && glob(other).test(a)));
}

// 同じ資源の形の操作を 1 つの文にまとめる。管理ポリシーの上限（6,144 文字）に収める
function allowStatements(
  grants: readonly Grant[],
  shapes: Shapes,
  conditions: Partial<Record<ListShape, Record<string, unknown>>> = {},
): Statement[] {
  const byShape = new Map<ListShape, Set<string>>();
  for (const g of grants) {
    const actions = byShape.get(g.on) ?? new Set<string>();
    for (const a of g.actions) actions.add(a);
    byShape.set(g.on, actions);
  }
  return mergeWholeService(
    [...byShape].map(([on, actions]) => ({
      Effect: "Allow",
      Action: withoutCovered([...actions]).sort(),
      Resource: shapes[on],
      ...(conditions[on] ? { Condition: conditions[on] } : {}),
    })),
  );
}

export function appExecutionPolicy(input: BootstrapInput): PolicyDocument {
  const shapes = arnShapes(input);
  // BootstrapVersion のパラメーターの解決は、資源の型によらず要る
  const base = grant("bootstrapVersion", "ssm", "GetParameter*");
  return {
    Version: "2012-10-17",
    Statement: [
      ...allowStatements([base, ...Object.values(EXECUTION_ALLOW).flat()], shapes, {
        tagged: ownTags(input.settings, "aws:ResourceTag"),
        requestTagged: ownTags(input.settings, "aws:RequestTag"),
      }),
      ...iamStatements(shapes),
      ...denyStatements(shapes),
      ...otherInstallationDenies(input.settings),
      untaggedKeyTagDeny(),
    ],
  };
}

// 2 つ目の実行の管理ポリシー。手元のオーガナイザーの資源と、設定の domain のレコードの許可だけを持ち（1 つ目は
// 上限の 6,144 文字に近く、domain の文が入らない）、拒否の文は実行の管理ポリシー（appExecutionPolicy）に
// 任せる（同じロールに付くので、拒否はどちらの許可にも当たる）。鍵の利用の許可の作成は、この設置のタグの鍵に、
// AWS のサービス（DynamoDB）が資源のために作る場合だけ許す。DynamoDB は表を作るとき、呼んだ主体が鍵で暗号化と復号を
// できるかも確かめるので、この設置のタグの鍵を DynamoDB を通して使うことも許す（直に呼ぶ使用は許さない）
export function appLocalExecutionPolicy(input: BootstrapInput): PolicyDocument {
  const shapes = arnShapes(input);
  const tagged = ownTags(input.settings, "aws:ResourceTag");
  return {
    Version: "2012-10-17",
    Statement: [
      ...allowStatements(Object.values(LOCAL_EXECUTION_ALLOW).flat(), shapes, {
        localKey: { ...tagged, Bool: { "kms:GrantIsForAWSResource": "true" } },
        eventSource: { ArnLike: { "lambda:FunctionArn": shapes.function } },
      }),
      {
        Effect: "Allow",
        Action: ["kms:Decrypt", "kms:Encrypt", "kms:ReEncrypt*"],
        Resource: shapes.localKey,
        Condition: { StringEquals: { ...tagged.StringEquals as object, "kms:ViaService": `dynamodb.${input.region}.amazonaws.com` } },
      },
      {
        Effect: "Allow",
        Action: "iam:PassRole",
        Resource: shapes.appRole,
        Condition: { StringEquals: { "iam:PassedToService": LOCAL_PASSED_TO_SERVICES } },
      },
      ...domainExecutionStatements(input),
    ],
  };
}

// アプリのロールが使う操作と、この設置の資源の形
const APP_BOUNDARY: readonly Grant[] = [
  grant("logGroup", "logs", "CreateLogGroup CreateLogStream PutLogEvents"),
  grant(
    "table",
    "dynamodb",
    "BatchGetItem BatchWriteItem ConditionCheckItem DeleteItem DescribeStream DescribeTable GetItem GetRecords GetShardIterator PutItem Query Scan UpdateItem",
  ),
  // 通知を送る関数: 通知の表のストリームの読み（#286）。一覧は資源を指定できない
  grant("any", "dynamodb", "ListStreams"),
  // フロントの配置の関数: アセットを読み、フロントのバケットへ書く
  grant("assetsBucket", "s3", "GetObject* GetBucket* List*"),
  grant("assets", "s3", "GetObject* GetBucket* List*"),
  grant(
    "bucket",
    "s3",
    "GetObject* GetBucket* List* DeleteObject* PutObject PutObjectLegalHold PutObjectRetention PutObjectTagging PutObjectVersionTagging Abort*",
  ),
  grant("distribution", "cloudfront", "GetInvalidation CreateInvalidation"),
  // 既定の SG の規則を外す関数
  grant("securityGroup", "ec2", "AuthorizeSecurityGroupIngress AuthorizeSecurityGroupEgress RevokeSecurityGroupIngress RevokeSecurityGroupEgress"),
  // ランナーのタスクの実行のロール
  grant("any", "ecr", "GetAuthorizationToken"),
  grant("ecrRepository", "ecr", "BatchCheckLayerAvailability GetDownloadUrlForLayer BatchGetImage"),
  // GitHub のサインインの仲介の関数: ID token の署名と公開鍵の読み
  grant("key", "kms", "Sign GetPublicKey"),
  // API の起点の関数（api-fn）: 利用者の照合・サインアウト・連携の解除で消す Cognito の利用者（#4）
  grant("userPool", "cognito-idp", "AdminGetUser AdminUserGlobalSignOut AdminDeleteUser"),
  // 手元のオーガナイザーの関数: 表 local の読み書き（DynamoDB が鍵を使う）
  grant("localKey", "kms", "Decrypt DescribeKey Encrypt GenerateDataKey* ReEncrypt*"),
  // シークレットの値とコネクタの token の暗号化と復号。関数が鍵を直に呼ぶ
  grant("secretsKey", "kms", "Decrypt Encrypt GenerateDataKey"),
  // 手元のオーガナイザーの関数: WebSocket の接続へ送る・切る
  grant("socketConnections", "execute-api", "ManageConnections"),
  // 定期ジョブを呼ぶスケジューラーのロールと、自分を起こし直す表の移しと版の数えの関数（#88。各ロールは自分の関数の ARN だけを許す）
  grant("function", "lambda", "InvokeFunction"),
  // DB の用意の関数と、通知先の値の器を作り・消す api-fn（#286）
  grant("dbCluster", "rds-data", "ExecuteStatement BeginTransaction CommitTransaction RollbackTransaction"),
  grant("secret", "secretsmanager", "CreateSecret DeleteSecret DescribeSecret GetSecretValue PutSecretValue UpdateSecretVersionStage"),
];

export function appPermissionsBoundary(input: BootstrapInput): PolicyDocument {
  const shapes = arnShapes(input);
  const tagged = ownTags(input.settings, "aws:ResourceTag");
  return {
    Version: "2012-10-17",
    Statement: [
      // ディストリビューション・鍵・利用者プールは名前で限れないので、この設置のタグが付いたものだけを許す。表 local の鍵は、
      // 関数が直に呼ばず DynamoDB を通して使うので、DynamoDB を通した使用に限る。直に呼べるのは、暗号化の文脈の用途がシークレットかコネクタのときだけにする
      ...allowStatements(APP_BOUNDARY, shapes, {
        distribution: tagged,
        key: tagged,
        userPool: tagged,
        localKey: { StringEquals: { ...tagged.StringEquals as object, "kms:ViaService": `dynamodb.${input.region}.amazonaws.com` } },
        secretsKey: {
          StringEquals: { ...tagged.StringEquals as object, "kms:EncryptionContext:purpose": [SECRET_CONTEXT.purpose, CONNECTOR_CONTEXT.purpose] },
        },
      }),
      ...domainBoundaryStatements(input),
      { Effect: "Deny", Action: ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:DeleteParameters"], Resource: shapes.parameters },
      // SG の規則は名前で限れないので、別の設置の分をタグで拒む
      ...otherInstallationDenies(input.settings),
    ],
  };
}

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string | string[] };
type Template = { Parameters: Record<string, { Default?: string }>; Resources: Record<string, Resource> };

function unexpected(what: string): never {
  throw new Error(`CDK の標準の bootstrap のテンプレートが知っている形でない: ${what}。版を上げたときは、制約の当て方を直す`);
}

function resource(template: Template, id: string): Resource {
  return template.Resources?.[id] ?? unexpected(`資源 ${id} が無い`);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// 反映のロールの方針の、知っている文。キーは Sid（無い文は iam:PassRole だけ）
const DEPLOY_ROLE_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  // 標準の文と順まで照合する
  DeployPermissions: [
    "cloudformation:CreateChangeSet",
    "cloudformation:DeleteChangeSet",
    "cloudformation:ExecuteChangeSet",
    "cloudformation:CreateStack",
    "cloudformation:UpdateStack",
    "cloudformation:RollbackStack",
    "cloudformation:ContinueUpdateRollback",
  ],
  PipelineCrossAccountArtifactsBucket: ["s3:GetObject*", "s3:GetBucket*", "s3:List*", "s3:Abort*", "s3:DeleteObject*", "s3:PutObject*"],
  PipelineCrossAccountArtifactsKey: ["kms:Decrypt", "kms:DescribeKey", "kms:Encrypt", "kms:ReEncrypt*", "kms:GenerateDataKey*"],
  PassRole: ["iam:PassRole"],
  CliPermissions: ["cloudformation:DeleteStack", "cloudformation:UpdateTerminationProtection", "sts:GetCallerIdentity"],
  CliStagingBucket: ["s3:GetObject*", "s3:GetBucket*", "s3:List*"],
  ReadVersion: ["ssm:GetParameter", "ssm:GetParameters"],
  Refactor: ["cloudformation:CreateStackRefactor", "cloudformation:ExecuteStackRefactor"],
};

// CloudFormation の書き込みを、この設置のアプリのスタックと実行のロールに限る
function restrictDeployStatements(statements: Statement[], appStack: string, executionRole: string): Statement[] {
  const conditioned = ["cloudformation:CreateChangeSet", "cloudformation:CreateStack", "cloudformation:UpdateStack"];
  const seen = new Set<string>();
  const result = statements.flatMap((s): Statement[] => {
    const key = s.Sid ?? "PassRole";
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    if (seen.has(key) || s.Effect !== "Allow" || !same(actions, DEPLOY_ROLE_ACTIONS[key])) unexpected(`反映のロールの文 ${key}`);
    seen.add(key);
    switch (key) {
      case "DeployPermissions":
        return [
          {
            Sid: key,
            Effect: "Allow",
            Action: conditioned,
            Resource: appStack,
            Condition: { StringEquals: { "cloudformation:RoleArn": executionRole } },
          },
          { Sid: "DeployExistingChanges", Effect: "Allow", Action: actions.filter((a) => !conditioned.includes(a)), Resource: appStack },
        ];
      // スタックの削除と削除保護の変更は通常の反映に要らず、利用者のデータを持つスタックを消せるので外す（#187）。
      // 要るときは、持ち主の承認を受けて人が打つ
      case "CliPermissions":
        return [{ Sid: "CliIdentity", Effect: "Allow", Action: "sts:GetCallerIdentity", Resource: "*" }];
      case "PassRole":
        if (!same(s.Resource, { "Fn::Sub": "${CloudFormationExecutionRole.Arn}" })) unexpected("iam:PassRole の対象");
        return [s];
      // スタックの再構成は、アプリのスタックの資源をほかのスタックへ移せる
      case "Refactor":
        return [];
      default:
        return [s];
    }
  });
  const missing = Object.keys(DEPLOY_ROLE_ACTIONS).filter((key) => !seen.has(key));
  if (missing.length > 0) unexpected(`反映のロールの文 ${missing.join(", ")} が無い`);
  return result;
}

type InlinePolicies = Array<{ PolicyDocument: { Statement: Statement[] } }>;

// ロールのインラインの方針がちょうど 1 つであることを確かめ、その方針の文書を返す。違えば what で止める
function onlyInlinePolicy(role: Resource, what: string): { Statement: Statement[] } {
  const policies = role.Properties.Policies as InlinePolicies | undefined;
  if (policies?.length !== 1) unexpected(what);
  return policies[0]!.PolicyDocument;
}

// 準備のビルドは起点のブランチのコードを実行し、lookup のロールを引き受ける。標準の ReadOnlyAccess は
// DynamoDB の項目などの利用者のデータも読めるので外し、cdk diff --method=template の読み取りだけを許す
function restrictLookupRole(role: Resource, shapes: Shapes): void {
  const standard = [{ "Fn::Sub": "arn:${AWS::Partition}:iam::aws:policy/ReadOnlyAccess" }];
  if (!same(role.Properties.ManagedPolicyArns, standard)) unexpected("lookup のロールの管理ポリシー");
  const statements = onlyInlinePolicy(role, "lookup のロールのインラインの方針").Statement;
  if (!statements || statements.some((s) => s.Effect !== "Deny")) unexpected("lookup のロールのインラインの方針");
  delete role.Properties.ManagedPolicyArns;
  statements.push(
    { Sid: "NdReadAppStack", Effect: "Allow", Action: ["cloudformation:DescribeStacks", "cloudformation:GetTemplate"], Resource: shapes.appStack },
    { Sid: "NdReadBootstrapVersion", Effect: "Allow", Action: "ssm:GetParameter", Resource: shapes.bootstrapVersion },
  );
}

const ACCOUNT_PRINCIPAL = { AWS: { Ref: "AWS::AccountId" } };

// アカウントの文の引き受けを、渡した ARN に限る。ほかのアカウントを信頼する文は残さない
function restrictTrust(role: Resource, id: string, principalArns: string[]): void {
  const document = role.Properties.AssumeRolePolicyDocument as { Statement: Array<Statement & { "Fn::If"?: unknown[] }> };
  const only = { ArnEquals: { "aws:PrincipalArn": principalArns } };
  const kept = document.Statement.filter((s) => {
    if (s["Fn::If"]?.[0] === "HasTrustedAccounts" || s["Fn::If"]?.[0] === "HasTrustedAccountsForLookup") return false;
    if (s.Effect !== "Allow" || !same(s.Principal, ACCOUNT_PRINCIPAL)) unexpected(`${id} の信頼ポリシー`);
    return true;
  });
  if (!same(kept.map((s) => s.Action), ["sts:AssumeRole", "sts:TagSession"])) unexpected(`${id} の信頼ポリシーの操作`);
  for (const statement of kept) {
    if (statement.Condition === undefined) {
      statement.Condition = only;
      continue;
    }
    // 標準の形: ExternalId を拒むかで条件を切り替える
    const branches = statement.Condition["Fn::If"] as [string, Record<string, unknown>, unknown] | undefined;
    if (branches?.[0] !== "ShouldDenyExternalId") unexpected(`${id} の引き受けの条件`);
    statement.Condition = { "Fn::If": [branches[0], { ...branches[1], ...only }, only] };
  }
  document.Statement = kept;
}

function managedPolicy(name: string, document: PolicyDocument): Resource {
  return { Type: "AWS::IAM::ManagedPolicy", Properties: { ManagedPolicyName: name, PolicyDocument: document } };
}

export function restrictBootstrapTemplate(templateYaml: string, input: BootstrapInput): string {
  const template = parse(templateYaml) as Template;
  const s = input.settings;
  const names = appBootstrapNames(s);
  const qualifier = appQualifier(s);
  const shapes = arnShapes(input);

  const variant = template.Parameters?.BootstrapVariant ?? unexpected("パラメーター BootstrapVariant が無い");
  // 違う名前にすると、CLI は標準のテンプレートでの上書きを拒む
  variant.Default = "nd-factory app";

  // pipelineRoles の先頭が反映のプロジェクトのロール
  const [deployProjectRole] = shapes.pipelineRoles;
  const principals = [deployProjectRole!, ...input.directRoleArns];
  for (const id of ["DeploymentActionRole", "FilePublishingRole", "ImagePublishingRole"]) {
    restrictTrust(resource(template, id), id, principals);
  }

  restrictLookupRole(resource(template, "LookupRole"), shapes);

  const deploy = onlyInlinePolicy(resource(template, "DeploymentActionRole"), "反映のロールのインラインの方針が 1 つでない");
  deploy.Statement = restrictDeployStatements(deploy.Statement, shapes.appStack, cdkRoleArn(input, qualifier, "cfn-exec"));

  const bucketPolicy = resource(template, "StagingBucketPolicy").Properties.PolicyDocument as { Statement: Statement[] };
  bucketPolicy.Statement.push({
    Sid: "NdDenyWritesExceptFilePublishing",
    Effect: "Deny",
    Principal: "*",
    Action: ["s3:PutObject*", "s3:DeleteObject*"],
    Resource: { "Fn::Sub": "${StagingBucket.Arn}/*" },
    Condition: { ArnNotEquals: { "aws:PrincipalArn": cdkRoleArn(input, qualifier, "file-publishing") } },
  });

  template.Resources.NdExecutionPolicy = managedPolicy(names.executionPolicy, appExecutionPolicy(input));
  template.Resources.NdLocalExecutionPolicy = managedPolicy(names.localExecutionPolicy, appLocalExecutionPolicy(input));
  template.Resources.NdAppBoundary = managedPolicy(names.boundaryPolicy, appPermissionsBoundary(input));
  resource(template, "CloudFormationExecutionRole").DependsOn = ["NdExecutionPolicy", "NdLocalExecutionPolicy"];

  const result = JSON.stringify(template);
  if (Buffer.byteLength(result) > MAX_TEMPLATE_BYTES) {
    throw new Error(`書き換えたテンプレートが ${MAX_TEMPLATE_BYTES} バイトを超える（${Buffer.byteLength(result)} バイト）`);
  }
  return result;
}
