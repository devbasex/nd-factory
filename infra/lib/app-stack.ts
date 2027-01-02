import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { API_ENV_NAMES, HOSTED_DOMAIN_ATTRIBUTE, RESPONSE_CHAIN_OBJECT_KEY, SERVICE_VERSION_PATH } from "@nd-factory/contracts/api-env";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { infraValues, localValues, type Settings } from "@nd-factory/contracts/settings";
import { TTL_ATTRIBUTE } from "@nd-factory/contracts/rows/common";
import { SERVED_TABLE_PURPOSES, TABLES } from "@nd-factory/contracts/tables";
import { ACCESS_TOKEN_LIFETIME_MS, REFRESH_TOKEN_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { IDP_PROVIDER_NAMES, type WebConfig } from "@nd-factory/contracts/web-config";
import { STEPPING_STONE_KEY } from "@nd-factory/contracts/release-files";
import { isDatedVersion } from "@nd-factory/contracts/version";
import { type SteppingStone, SUPERSEDED_WEB_FILES_KEY, WEB_FILES_KEY, type WebFiles } from "@nd-factory/contracts/web-files";
import { ArnFormat, CfnOutput, Duration, RemovalPolicy, SecretValue, Stack, type StackProps } from "aws-cdk-lib";
import { type CfnStage, CorsHttpMethod, HttpApi, HttpMethod, type HttpRoute, WebSocketApi, WebSocketStage } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration, WebSocketLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import {
  Function as CloudFrontFunction,
  Distribution,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  PriceClass,
  S3OriginAccessControl,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { DnsValidatedCertificate } from "aws-cdk-lib/aws-certificatemanager";
import {
  CfnManagedLoginBranding,
  ClientAttributes,
  ManagedLoginVersion,
  OAuthScope,
  OidcAttributeRequestMethod,
  ProviderAttribute,
  StringAttribute,
  UserPool,
  type UserPoolClient,
  UserPoolClientIdentityProvider,
  UserPoolIdentityProviderGoogle,
  UserPoolIdentityProviderOidc,
} from "aws-cdk-lib/aws-cognito";
import { AttributeType, Billing, TableV2 } from "aws-cdk-lib/aws-dynamodb";
import { ArnPrincipal, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { type IKey, Key, KeySpec, KeyUsage } from "aws-cdk-lib/aws-kms";
import { FilterCriteria, FilterRule, type IFunction, StartingPosition } from "aws-cdk-lib/aws-lambda";
import { AaaaRecord, ARecord, HostedZone, type IHostedZone, RecordTarget } from "aws-cdk-lib/aws-route53";
import { CloudFrontTarget } from "aws-cdk-lib/aws-route53-targets";
import { DynamoEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { BlockPublicAccess, Bucket, BucketEncryption, HttpMethods, type IBucket } from "aws-cdk-lib/aws-s3";
import { BucketDeployment, CacheControl, Source } from "aws-cdk-lib/aws-s3-deployment";
import { Schedule, ScheduleExpression, ScheduleTargetInput } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { ApiRoutes, USER_ROUTE_PATH } from "./api-routes.ts";
import { CostWatch } from "./cost-watch.ts";
import { type Stage, confirmationStage } from "./confirmation-stage.ts";
import { addConnectorBrowser } from "./connector-browser.ts";
import { addConnectorFunction, addConnectorStore, grantConnections, grantConnectorProofs } from "./connector-store.ts";
import { limitDeploymentWait } from "./deployment-timeout.ts";
import { addLogGroups } from "./log-groups.ts";
import {
  type AppResourceNames,
  USERS_TABLE_CONSTRUCT_ID,
  appResourceNames,
  applyTags,
  idpResponseUrl,
  loginDomainUrl,
  ndRuntimeContainerDownloadName, ndRuntimeDownloadName,
  ndSetupDownloadName,
  resourceName as resourceNameOf,
} from "./naming.ts";
import { nodeFunction } from "./node-function.ts";
import { addResponseKeys, passReleasesTo } from "./response-keys.ts";
import { contentDigest, releaseDraft, type RuntimeParts } from "./release-draft.ts";
import { RELEASE_DRAFT_METADATA } from "./release-manifest.ts";
import { RELEASE_METADATA } from "./runtime-release.ts";
import { passStableReadsTo } from "./stable-reads.ts";
import { addSecretStore, grantMfaKeys, grantSecretDelivery, grantSecretEncrypt, grantSecretPurge, grantSecretView, type SecretStore } from "./secret-store.ts";
import { ServiceTable, TABLE_ENV_NAMES } from "./service-table.ts";
import { webConfigOf } from "./web-config.ts";
import { WEB_MARK_CODE, WEB_REWRITE_CODE, webMoveCode } from "./web-rewrite.ts";

// アプリのスタック: 利用者プール・フロントの配信・API・サービスの表・フロントの設定の値と、GitHub のサインインの仲介と、費用の見張り。
// 戻り先の URL が配信の名前を要り、フロントの設定の値がすべてを要るため、1 つのスタックに置く。
// 1 つの差分と確認の値で反映する中身を縛れるよう、インフラの資源も同じスタックに置く

const API_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/api-fn.ts", import.meta.url));
// エンドポイント machine のうち、PC から転送の値を受ける関数（secret-intake-fn）だけへつなぐ操作
const SECRET_INTAKE_OPERATIONS = ["machine.secret_transfers.deliver"];
// 受け口 user のうち、登録済みのシークレットの値を返す関数（secret-view-fn）だけへつなぐ操作。api-fn へまとめた経路より細かいので先に選ばれ、api-fn の側も断る（UNROUTED_OPERATIONS）
const SECRET_VIEW_OPERATIONS = ["secret_values.get"];
const GITHUB_IDP_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/github-idp-fn.ts", import.meta.url));
const CLOUD_OIDC_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/cloud-oidc-fn.ts", import.meta.url));
// 手元のマシンと手元の会話（#399）の Lambda の起点と、束ねた nd ランタイム（npm run build:web の前段で作る）
const EDITOR_RELAY_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/editor-relay-fn.ts", import.meta.url));
// フロントの配布（BucketDeployment）は、CloudFront のキャッシュの消去を頼むが、完了を待たない（#1333）。
// 待つと、消去の確かめが CloudFront の側で遅れたとき（aws-cdk#15891）に配布が失敗し、戻しでも同じ配布が失敗して、
// スタックが UPDATE_ROLLBACK_FAILED で止まる。待たなくてよい理由: フロントの /assets/ のファイルは名前に中身の要約値を持ち、
// 消去が要らない。名前の変わらない index.html と config.json は、消去が失敗しても既定のキャッシュの方針（CachingOptimized）の
// 既定の 24 時間で入れ替わる。消去の失敗には、反映の後の確かめ
// （フロントのバージョンが反映したコミットか）で気づく
const WAIT_FOR_INVALIDATION = false;
const MACHINE_SOCKET_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/machine-socket-fn.ts", import.meta.url));
const SECRET_VIEW_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/secret-view-fn.ts", import.meta.url));
const LOCAL_PURGE_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/local-purge-fn.ts", import.meta.url));
const NOTIFY_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/notify-fn.ts", import.meta.url));
// 行の版を上げるときの表の移しと版の数えの関数の起点
const MIGRATE_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/migrate-fn.ts", import.meta.url));
const CENSUS_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/census-fn.ts", import.meta.url));
const WEB_PURGE_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/web-purge-fn.ts", import.meta.url));
const REGISTRY_FETCH_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/registry-fetch-fn.ts", import.meta.url));
const FEATURE_USAGE_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/feature-usage-fn.ts", import.meta.url));
const NOTIFY_DIGEST_ENTRY = fileURLToPath(new URL("../../apps/api/src/entries/notify-digest-fn.ts", import.meta.url));
const DEFAULT_ND_RUNTIME_BUNDLE = fileURLToPath(new URL("../../apps/nd-runtime/dist/nd-runtime.mjs", import.meta.url));
// 束ねた nd ランタイムの 1 行目のバージョン（apps/nd-runtime/scripts/bundle.ts が入れる）。署名する値が中身と食い違わないよう、ファイルそのものから読む
const ND_RUNTIME_VERSION_LINE = /^\/\/ nd-runtime (\d+\.\d+\.\d+(?:-dev\.\d+)?)\n/;
// 束ねた nd ランタイムの隣に、束ねるとき（apps/nd-runtime/scripts/bundle.ts）が書く登録のスクリプト
const ND_SETUP_FILE = "nd-setup.sh";
// 同じ隣に書く、nd ランタイムのコンテナの部分（#1765）と、その 1 行目のバージョンと取り決めの版
const ND_RUNTIME_CONTAINER_FILE = "nd-runtime-container.mjs";
const ND_RUNTIME_CONTAINER_VERSION_LINE = /^\/\/ nd-runtime-container (\d+\.\d+\.\d+(?:-dev\.\d+)?) protocol (\d+)\n/;
// 定期ジョブを呼ぶ間隔
const LOCAL_PURGE_INTERVAL = Duration.minutes(10);
// まとめて受け取る通知先の、待たせた通知を確かめる間隔。急ぎへ変わった通知は、遅くともこの間隔で届く
const NOTIFY_DIGEST_INTERVAL = Duration.minutes(5);
// 導入の時の移行を流す間隔。スケジュールができるとすぐ 1 回流れ、失敗しても次の回でやり直す
const SAAS_MIGRATE_INTERVAL = Duration.hours(1);

// 利用者プールに登録する GitHub の IdP の名前。ログインの行の idp の値（github）に当たる
const GITHUB_IDP_NAME = IDP_PROVIDER_NAMES.github;
// アプリのクライアントが書ける属性。IdP から写す属性を書けないと、Cognito がサインインを失敗させる。
// 既定は標準の属性だけなので、既定と同じ標準の属性に hd を足して並べる（email_verified と phone_number_verified は、既定にも入らず指定もできない）
const WEB_CLIENT_WRITE_ATTRIBUTES = new ClientAttributes()
  .withStandardAttributes({
    address: true,
    birthdate: true,
    email: true,
    familyName: true,
    fullname: true,
    gender: true,
    givenName: true,
    lastUpdateTime: true,
    locale: true,
    middleName: true,
    nickname: true,
    phoneNumber: true,
    preferredUsername: true,
    profilePage: true,
    profilePicture: true,
    timezone: true,
    website: true,
  })
  .withCustomAttributes(HOSTED_DOMAIN_ATTRIBUTE);
// 仲介の経路。パスは仲介の関数（apps/api/src/modules/github-idp）が照らすものと同じ
const GITHUB_IDP_PATH = "/idp/github";
const GITHUB_IDP_ROUTES: readonly (readonly [HttpMethod, string])[] = [
  [HttpMethod.GET, "/.well-known/openid-configuration"],
  [HttpMethod.GET, "/authorize"],
  [HttpMethod.POST, "/token"],
  [HttpMethod.GET, "/userinfo"],
  [HttpMethod.GET, "/jwks"],
];
// 認可の無い経路なので、経路ごとに毎秒の数とバーストを絞る。クラウドの 1 時間の証明の公開の端点と、バージョンを読む経路も同じ値で絞る
const PUBLIC_ROUTE_THROTTLE = { rate: 5, burst: 10 } as const;

// クラウドの 1 時間の証明の発行者の公開の端点（docs/nd-factory/detail/secrets.md の「発行者」）。
// パスは公開の端点の関数（apps/api/src/modules/cloud-oidc）が照らすものと同じ
const CLOUD_OIDC_PATH = "/oidc/cloud";
const CLOUD_OIDC_ROUTES: readonly (readonly [HttpMethod, string])[] = [
  [HttpMethod.GET, "/.well-known/openid-configuration"],
  [HttpMethod.GET, "/jwks"],
];

// api-fn が Cognito の利用者プールへ送る管理の操作（core の CognitoAdmin の 3 つ）
const COGNITO_ADMIN_ACTIONS = ["cognito-idp:AdminGetUser", "cognito-idp:AdminUserGlobalSignOut", "cognito-idp:AdminDeleteUser"];

// 今の版がフロントの置き場に置くファイルの一覧。古い版のファイルを消す関数は、ここに無いものを古い版とみなすので、
// 置き場へ反映（BucketDeployment）を足したら、そのファイルもここへ足す（infra/test/app-stack/web-purge.test.ts が落とす）
function webFilesOf(webDistPath: string, downloads: readonly string[]): WebFiles {
  const built = readdirSync(webDistPath, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(webDistPath, join(entry.parentPath, entry.name)));
  return { files: [...built, "config.json", WEB_FILES_KEY, ...downloads, RESPONSE_CHAIN_OBJECT_KEY].sort() };
}

// 表を読み書きする関数が使う操作。core の createDb が要求の処理で送る読みと、トランザクションと更新の書きに当たる。
// CDK の grantReadWriteData は、使わない操作とストリームの読みを表ごとに足し、api-fn の方針をあふれさせるので使わない（#590）
// チケットの表（セッションのエディター）の読み書き。索引を持たず、行を鍵で読み書きするだけ
const EDITOR_TABLE_ACTIONS = ["GetItem", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"].map((a) => `dynamodb:${a}`);
const TABLE_ACTIONS = ["GetItem", "BatchGetItem", "Query", "PutItem", "UpdateItem", "DeleteItem", "ConditionCheckItem"].map((a) => `dynamodb:${a}`);
// 表 local を読み書きする関数に要る鍵の操作（DynamoDB が関数の権限で鍵を使う）
const LOCAL_KEY_ACTIONS = ["Decrypt", "DescribeKey", "Encrypt", "ReEncrypt*", "GenerateDataKey*"].map((a) => `kms:${a}`);

// 表と索引の読み書きの許可を、表の数によらず 1 文で与える
function grantTables(fn: NodejsFunction, tables: readonly ServiceTable[]): void {
  const resources = tables.flatMap(({ spec, table }) => [table.tableArn, ...(spec.indexes.length === 0 ? [] : [`${table.tableArn}/index/*`])]);
  fn.addToRolePolicy(new PolicyStatement({ actions: TABLE_ACTIONS, resources }));
}

// フィーチャートグルの値を読む許可（apps/api/src/modules/saas の readFlagTable。区切り FLAGS を 1 回の強整合の読みで引くだけ）。マシンの API の関数・通知を送る 2 つの関数・手元のマシンの定期ジョブの関数が使う
function grantFlagReads(fn: NodejsFunction, saas: ServiceTable): void {
  fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [saas.table.tableArn] }));
}

// 人の token を照らす関数（api-fn と値の表示の関数）に渡す、サインインの設定
type SignInSettings = { readonly userPool: UserPool; readonly client: UserPoolClient; readonly loginDomain: string; readonly webOrigin: string; readonly idps: WebConfig["idps"] };

const signInEnvironment = ({ userPool, client, loginDomain, webOrigin, idps }: SignInSettings): Record<string, string> => ({
  [API_ENV_NAMES.userPoolId]: userPool.userPoolId,
  [API_ENV_NAMES.appClientId]: client.userPoolClientId,
  [API_ENV_NAMES.authorizeUrl]: `${loginDomain}/oauth2/authorize`,
  [API_ENV_NAMES.tokenUrl]: `${loginDomain}/oauth2/token`,
  [API_ENV_NAMES.webOrigin]: webOrigin,
  // フロントが渡す identity_provider と同じ値の出所
  [API_ENV_NAMES.idpNames]: JSON.stringify(IDP_PROVIDER_NAMES),
  [API_ENV_NAMES.enabledIdps]: idps.join(","),
});

// 人が値を入れた秘密の器の読み取りの許可を、1 文で与える
function grantSecrets(fn: NodejsFunction, secrets: readonly Secret[]): void {
  fn.addToRolePolicy(new PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources: secrets.map((s) => s.secretArn) }));
}

export type AppStackProps = StackProps & {
  settings: Settings;
  // フロントのビルドの出力（apps/web/dist）。テストは一時のディレクトリを渡す
  webDistPath: string;
  // 束ねた nd ランタイム（apps/nd-runtime/dist/nd-runtime.mjs）。省くと既定の場所を読み、無ければ合成で投げる。テストは一時のファイルを渡す
  ndRuntimeBundlePath?: string;
  // サービスのバージョンとコミットの番号。API が応答のヘッダで返し、フロントは config.json から読む。省くとどちらも出さない
  serviceVersion?: string;
  // 反映のパイプラインが置いたセッションのイメージ（`<置き場>:<タグ>@sha256:<64 桁>`）。Release Manifest にダイジェストだけを載せる
  sessionImage?: string;
};

export class AppStack extends Stack {
  // 配信の置き場の config.json に書く値。反映のときに値が決まる部分はトークンのまま持つ
  readonly webConfig: WebConfig;
  readonly costWatch: CostWatch;

  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const s = props.settings;
    const names = appResourceNames(s);
    const github = s.login.github;

    const { users, teams, projects, decisions, notices, audit, idempotency, saas } = this.addServiceTables(s);
    const secrets = addSecretStore(this, s);
    const connectors = addConnectorStore(this, s);

    const { webBucket, distribution } = this.addWeb(names, s.domain);
    // フロントの出所。domain を書いた設置は独自のドメイン、無ければ CloudFront の既定の名前
    const webOrigin = `https://${s.domain?.name ?? distribution.distributionDomainName}`;
    const webRoot = `${webOrigin}/`;

    const { userPool, client, githubSecret } = this.addLogin(names, s.login, webOrigin);

    // サインインに出す IdP。GitHub は login.github.client_id がある設置でだけ含める。フロントの設定の値と api-fn の環境変数を同じ値から作る
    const idps: WebConfig["idps"] = github?.client_id ? ["google", "github"] : ["google"];

    const signIn: SignInSettings = { userPool, client, loginDomain: loginDomainUrl(s, this.region), webOrigin, idps };
    const fn = this.addApiFunction({
      names,
      // saas は、フラグの値と SaaS オーナーを読み書きする（apps/api/src/modules/saas。#1751）
      tables: [users, teams, projects, decisions, notices, audit, idempotency, secrets.table, saas],
      ...signIn,
    });

    fn.addEnvironment(API_ENV_NAMES.secretsKeyId, secrets.key.keyId);
    grantSecretEncrypt(fn, secrets.key);
    grantMfaKeys(fn, secrets.key);
    // SaaS 管理ページに出す環境の種類。書いていない設置では持たない（#1752）
    if (s.environment_kind !== undefined) fn.addEnvironment(API_ENV_NAMES.environmentKind, s.environment_kind);
    const senders = this.addNotifyFunction({ names, webOrigin, tables: { notices, projects, teams, users, decisions } });
    // 受け取る人に通知のトグルが On かを読む（#1753）
    for (const sender of senders) {
      sender.addEnvironment(saas.envName, saas.table.tableName);
      grantFlagReads(sender, saas);
    }
    this.addNotificationTargets(names, fn, senders);
    this.addWebPush(names, s.web_push, [fn, ...senders]);

    const api = this.addHttpApi(names, webOrigin);
    this.addApiRoutes(api, fn);
    const secretView = this.addSecretView({ names, api, signIn, serviceVersion: props.serviceVersion, secrets, tables: { users, teams, projects, saas, audit } });
    // client_id は、人が秘密の器へ client secret を入れた後に書く。無い間は仲介を作らない
    if (github?.client_id && githubSecret) {
      this.addGithubIdp({
        names,
        github: { clientId: github.client_id, signingKeys: github.signing_keys, activeSigningKey: github.active_signing_key },
        secret: githubSecret,
        userPool,
        client,
        api,
        table: users.table,
        redirectUri: idpResponseUrl(s, this.region),
      });
    }
    const ndRuntimeBundlePath = props.ndRuntimeBundlePath ?? DEFAULT_ND_RUNTIME_BUNDLE;
    const { machineApi, purgeFunction, local, localKey, downloads, runtimeParts } = this.addLocalMachines({ names, settings: s, api, webBucket, webOrigin, ndRuntimeBundlePath, audit, shared: { decisions, notices, teams, projects }, users, secrets, userFunction: fn, secretView, queueReaders: senders, serviceVersion: props.serviceVersion });
    // ハートビートの応答に、マシンの持ち主に効くフラグを載せる
    grantFlagReads(machineApi, saas);
    // 連絡の途絶えた PC を持ち主に知らせるかを、運用のトグルで決める（apps/api/src/modules/machines の noticeSilentFronts）
    purgeFunction.addEnvironment(saas.envName, saas.table.tableName);
    grantFlagReads(purgeFunction, saas);
    grantConnectorProofs(machineApi, connectors.table);
    const connectorFunction = addConnectorFunction(this, { names, webOrigin, connectors, localKey, machineApi, tables: { users, teams, projects, local, saas, audit, notices } });
    if (s.connector_browser) addConnectorBrowser(this, names, connectorFunction);
    grantConnections(fn, connectors, connectorFunction);
    this.addGithubApp(names, s.github_app, fn, [...senders, machineApi, connectorFunction]);

    this.addRowVersionFunctions({ names, settings: s, tables: [users, teams, projects, decisions, notices, audit, idempotency, local, secrets.table, saas, connectors.table], localKey });
    this.addFeatureUsage(names, { users, projects, audit, saas });

    // 書かない設置には、署名の鍵・公開の端点の関数・経路・環境変数・権限を作らない
    if (s.cloud_federation) this.addCloudOidc({ names, settings: s.cloud_federation, api, machineApi, userApi: fn });

    this.webConfig = webConfigOf(s, { apiUrl: api.apiEndpoint, authority: loginDomainUrl(s, this.region), clientId: client.userPoolClientId, idps, serviceVersion: props.serviceVersion });

    // 反映のステージがこの値に番号を足し、Release Manifest に署名する（release-manifest.ts）
    if (s.pipeline) {
      this.addMetadata(RELEASE_DRAFT_METADATA, releaseDraft(runtimeParts, { webDistPath: props.webDistPath, ndRuntimeBundlePath }, props.sessionImage));
      passStableReadsTo(this);
    }

    this.addWebDeployment({ webDistPath: props.webDistPath, webBucket, distribution, downloads });
    this.addWebPurge(names, webBucket);

    this.costWatch = this.addCostWatch(names, s);

    new CfnOutput(this, "WebUrl", { value: webRoot });
    new CfnOutput(this, "ApiUrl", { value: api.apiEndpoint });

    this.setConfirmationStage(confirmationStage(s));
    addLogGroups(this);
    limitDeploymentWait(this);
    applyTags(this, s);
  }

  // サービスの表。使わなくなった表は作るだけで、返さない
  private addServiceTables(s: Settings) {
    // サービスの利用者の表。GitHub の仲介が使った認可コードの印を書き、#4 の利用者の行もこの表に置く。
    // 構成の ID を変えると表が作り直されるので、GitHub の設定の有無によらず同じ ID で作る（#86 が作った定義のまま）
    const users = new ServiceTable(this, USERS_TABLE_CONSTRUCT_ID, { purpose: "users", names: s });
    // チーム・席・招待、操作の記録、冪等の記録の表（#4）
    const teams = new ServiceTable(this, "DbTeams", { purpose: "teams", names: s });
    // プロジェクト・リポジトリ・割り当て・GitHub App の導入の表（#5）
    const projects = new ServiceTable(this, "DbProjects", { purpose: "projects", names: s });
    // 廃止したスプリントの表（#632）。どの関数にも渡さない。消す設定を反映してから、次の反映で定義を外す（docs/operations/retire-unused-tables.md）
    new ServiceTable(this, "DbSprints", { purpose: "sprints", names: s });
    new ServiceTable(this, "DbEvents", { purpose: "events", names: s });
    // 承認の依頼・資料・答えの表（#8）
    const decisions = new ServiceTable(this, "DbDecisions", { purpose: "decisions", names: s });
    // 通知と通知先の表（#286）。通知の行ができたことをストリームで送る関数へ伝える
    const notices = new ServiceTable(this, "DbNotices", { purpose: "notices", names: s, stream: true });
    const audit = new ServiceTable(this, "DbAudit", { purpose: "audit", names: s });
    const idempotency = new ServiceTable(this, "DbIdempotency", { purpose: "idempotency", names: s });
    // フィーチャートグルの環境の値の表（#1750）。関数はまだ読むだけで、書き手は SaaS 管理ページが足す
    const saas = new ServiceTable(this, "DbSaas", { purpose: "saas", names: s });
    return { users, teams, projects, decisions, notices, audit, idempotency, saas };
  }

  // API。認証は api-fn の中の 1 か所で行い、HTTP API の JWT の認可を持たない（API の決定 48）
  private addHttpApi(names: AppResourceNames, webOrigin: string): HttpApi {
    return new HttpApi(this, "Api", {
      apiName: names.api,
      corsPreflight: {
        allowOrigins: [webOrigin],
        allowMethods: [CorsHttpMethod.POST],
        allowHeaders: ["authorization", "content-type"],
        // フロントが API の時刻と、呼びすぎのときに待つ長さを読めるように公開する（docs/nd-factory/detail/app-stack.md の「資源ごとの形」）
        exposeHeaders: ["date", "retry-after"],
        maxAge: Duration.hours(1),
      },
    });
  }

  // フロントのファイルと、フロントの設定の値の配布
  private addWebDeployment({ webDistPath, webBucket, distribution, downloads }: { webDistPath: string; webBucket: Bucket; distribution: Distribution; downloads: readonly string[] }): void {
    new BucketDeployment(this, "WebDeployment", {
      sources: [Source.asset(webDistPath), Source.jsonData("config.json", this.webConfig), Source.jsonData(WEB_FILES_KEY, webFilesOf(webDistPath, downloads))],
      destinationBucket: webBucket,
      distribution,
      distributionPaths: ["/*"],
      // 消去は頼むが、完了を待たない（WAIT_FOR_INVALIDATION の理由。#1333）
      waitForDistributionInvalidation: WAIT_FOR_INVALIDATION,
      // 開いたままのページは前の版のチャンクを後から取るので、反映で旧いファイルを消さない（#12 の決定 2）。
      // 置き換わってから残す期間を過ぎたものは、古い版のファイルを消す関数が消す（#2710）
      prune: false,
    });
  }

  // 費用の見張り
  private addCostWatch(names: AppResourceNames, s: Settings): CostWatch {
    const { budgetUsd, budgetScope, opsEmails } = infraValues(s);
    return new CostWatch(this, "CostWatch", { budgetUsd, budgetScope, emails: opsEmails, tags: { prefix: s.prefix, env: s.environment }, names });
  }

  // 人の確定の段階（docs/nd-factory/detail/api.md の「人の確定の段階」）を、設定から決めて関数の環境変数へ入れる。
  // 反映の直前の検査（assembly-check.ts の checkTemplateStage）は、API Gateway が呼ぶ関数の全部が段階を持ち、
  // テンプレートのどの値も設定から決め直した段階と同じことを求める。呼ばれる関数を漏らさないよう、アプリの Node の関数の全部へ入れる
  private setConfirmationStage(stage: Stage): void {
    for (const c of this.node.findAll()) {
      if (c instanceof NodejsFunction) c.addEnvironment(API_ENV_NAMES.confirmationStage, stage);
    }
  }

  // API の起点の関数（api-fn）と、その実行のロールの権限を作る
  private addApiFunction(props: {
    names: AppResourceNames;
    tables: readonly ServiceTable[];
  } & SignInSettings): NodejsFunction {
    const { names, tables, userPool } = props;
    const fn = nodeFunction(this, "ApiFunction", {
      functionName: names.apiFunction,
      entry: API_ENTRY,
      // 形の正本の定数で指定する。core のリースの長さ（IDEMPOTENCY_LEASE_MS・LOGIN_DELETE_LEASE_MS）が同じ値から導かれる（#106 の決定 5）
      timeout: Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      // 256 MB では使用量が上限に近く、割り当ての CPU も足りずに表の応答を期限までに受けきれない（#1901）
      memorySize: 512,
      environment: {
        ...Object.fromEntries(tables.map((t) => [t.envName, t.table.tableName])),
        ...signInEnvironment(props),
        [API_ENV_NAMES.servedEndpoint]: "user",
      },
    });
    const audit = tables.filter((t) => t.spec.purpose === "audit");
    grantTables(fn, tables.filter((t) => !audit.includes(t)));
    // 操作の記録は追記と一覧だけ（core の createDb も、書き換えと消しを断る）
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query", "dynamodb:PutItem"], resources: audit.map((t) => t.table.tableArn) }));
    fn.addToRolePolicy(new PolicyStatement({ actions: COGNITO_ADMIN_ACTIONS, resources: [userPool.userPoolArn] }));
    return fn;
  }

  // リポジトリの GitHub App の秘密の器を 2 つ作る。app（App の ID など）は、人が器へ本物の値を入れた後に書く。
  // 書いた設置でだけ、api-fn と keyReaders に App の値と器の名前を渡し、api-fn に 2 つの器の読み取りを許す。
  // keyReaders は、導入の token だけを使うので、秘密鍵の器だけを読める。通知を送る関数（送る直前に依頼の PR の今の先頭と CI を読む）と、
  // マシンの API の関数（承認のチェックを付け、設定の控えを渡す前に公開の範囲を確かめる。#3158）と、
  // コネクタの中継の関数（公開のリポジトリを含むプロジェクトかを確かめる。#3413）である
  private addGithubApp(names: AppResourceNames, settings: Settings["github_app"], fn: NodejsFunction, keyReaders: readonly NodejsFunction[]): void {
    if (!settings) return;
    const secret = (id: string, name: string, description: string) =>
      new Secret(this, id, { secretName: name, description, generateSecretString: { passwordLength: 32, excludePunctuation: true } });
    const clientSecret = secret("GithubAppClientSecret", names.githubAppClientSecret, "GitHub App の client secret。人が本物の値を入れる");
    const privateKey = secret("GithubAppPrivateKey", names.githubAppPrivateKey, "GitHub App の秘密鍵（PEM）。人が本物の値を入れる");
    const { app } = settings;
    if (!app) return;
    const environment = {
      [API_ENV_NAMES.githubAppId]: String(app.id),
      [API_ENV_NAMES.githubAppClientId]: app.client_id,
      [API_ENV_NAMES.githubAppSlug]: app.slug,
      [API_ENV_NAMES.githubAppClientSecretId]: clientSecret.secretArn,
      [API_ENV_NAMES.githubAppPrivateKeyId]: privateKey.secretArn,
    };
    for (const target of [fn, ...keyReaders]) for (const [name, value] of Object.entries(environment)) target.addEnvironment(name, value);
    grantSecrets(fn, [clientSecret, privateKey]);
    for (const reader of keyReaders) grantSecrets(reader, [privateKey]);
  }

  // 通知を送る関数（#286）。通知の行ができるたびに、通知の表のストリームが呼ぶ。読み手は通知・プロジェクト・席・利用者・承認の依頼の表と、送る直前の判定に要る GitHub App（addGithubApp が許す）と、急ぎかを決めるセッションのキュー（表 local。addLocalMachines が許す）だけ。
  // まとめて受け取る通知先へ待たせた通知を送る関数も同じ表を読み、スケジュールが呼ぶ。返すのは [ストリームの関数, スケジュールの関数]
  private addNotifyFunction(props: { names: AppResourceNames; webOrigin: string; tables: Readonly<Record<"notices" | "projects" | "teams" | "users" | "decisions", ServiceTable>> }): NodejsFunction[] {
    const { names, tables } = props;
    const environment = {
      ...Object.fromEntries(Object.values(tables).map((t) => [t.envName, t.table.tableName])),
      [API_ENV_NAMES.webOrigin]: props.webOrigin,
    };
    const fn = nodeFunction(this, "NotifyFunction", {
      functionName: names.notifyFunction,
      entry: NOTIFY_ENTRY,
      // 通知先へは並べて送る。1 件の期限（方針 http-notify の 15 秒）と表の読み書きを収める
      timeout: Duration.seconds(60),
      environment,
    });
    const digest = nodeFunction(this, "NotifyDigestFunction", {
      functionName: names.notifyDigestFunction,
      entry: NOTIFY_DIGEST_ENTRY,
      // 利用者ごとに並べて送る。間隔より短くし、回が重ならないようにする
      timeout: Duration.minutes(4),
      environment,
    });
    for (const sender of [fn, digest]) {
      sender.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem"], resources: [tables.notices.table.tableArn] }));
      sender.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem"], resources: [tables.projects, tables.teams, tables.users, tables.decisions].map((t) => t.table.tableArn) }));
      // 送る直前に一覧と同じ判定をする: 同じプロジェクトの待っている依頼（索引 waiting）・承認資料・登録したリポジトリを読む
      sender.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [tables.decisions.table.tableArn, `${tables.decisions.table.tableArn}/index/waiting`, tables.projects.table.tableArn] }));
    }
    // 待たせた通知を索引 digest-pending で引く
    digest.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${tables.notices.table.tableArn}/index/digest-pending`] }));
    new Schedule(this, "NotifyDigestSchedule", {
      scheduleName: names.notifyDigestSchedule,
      schedule: ScheduleExpression.rate(NOTIFY_DIGEST_INTERVAL),
      target: new LambdaInvoke(digest),
    });
    fn.addEventSource(
      new DynamoEventSource(tables.notices.table, {
        startingPosition: StartingPosition.TRIM_HORIZON,
        batchSize: 10,
        retryAttempts: 3,
        // できてから 60 分を過ぎた通知は送らない（apps/api/src/modules/notices/send.ts の NOTICE_TTL_MS）
        maxRecordAge: Duration.minutes(60),
        filters: [FilterCriteria.filter({ eventName: FilterRule.isEqual("INSERT"), dynamodb: { Keys: { sk: { S: FilterRule.beginsWith("NOTICE#") } } } })],
      }),
    );
    return [fn, digest];
  }

  // 通知先の値の秘密の器。器は利用者が通知先を足すたびに api-fn が作り、外すと消す。送る関数は読むだけ
  private addNotificationTargets(names: AppResourceNames, fn: NodejsFunction, senders: readonly NodejsFunction[]): void {
    const resources = [this.formatArn({ service: "secretsmanager", resource: "secret", resourceName: `${names.notifySecretPrefix}/*`, arnFormat: ArnFormat.COLON_RESOURCE_NAME })];
    fn.addEnvironment(API_ENV_NAMES.notifySecretPrefix, names.notifySecretPrefix);
    fn.addToRolePolicy(new PolicyStatement({ actions: ["CreateSecret", "PutSecretValue", "GetSecretValue", "DeleteSecret"].map((a) => `secretsmanager:${a}`), resources }));
    for (const sender of senders) sender.addToRolePolicy(new PolicyStatement({ actions: ["secretsmanager:GetSecretValue"], resources }));
  }

  // Web Push の VAPID の秘密鍵の器を作る。public_key は、人が対になる秘密鍵を器へ入れた後に書く。
  // 書いた設置でだけ、送る関数に公開鍵と器の名前を渡し、器の読み取りを許す
  private addWebPush(names: AppResourceNames, settings: Settings["web_push"], senders: readonly NodejsFunction[]): void {
    if (!settings) return;
    const privateKey = new Secret(this, "WebPushPrivateKey", {
      secretName: names.webPushPrivateKey,
      description: "Web Push の VAPID の秘密鍵。人が本物の値を入れる",
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });
    if (!settings.public_key) return;
    for (const fn of senders) {
      fn.addEnvironment(API_ENV_NAMES.vapidPublicKey, settings.public_key);
      fn.addEnvironment(API_ENV_NAMES.vapidPrivateKeyId, privateKey.secretArn);
      grantSecrets(fn, [privateKey]);
    }
  }

  // 人が呼ぶ操作の POST を、1 件の経路で api-fn へつなぐ。どの操作を受けるかは、api-fn が操作の表で決める。
  // 呼び出しの許可は経路ごとに作らず、この API からの 1 件を共有する
  private addApiRoutes(api: HttpApi, fn: NodejsFunction): void {
    const integration = new HttpLambdaIntegration("ApiIntegration", fn, { scopePermissionToRoute: false });
    api.addRoutes({ path: USER_ROUTE_PATH, methods: [HttpMethod.POST], integration });
    // 動いているバージョンを GET で読む経路。操作ではないので、操作の表に載せない
    const versionRoutes = api.addRoutes({ path: SERVICE_VERSION_PATH, methods: [HttpMethod.GET], integration });
    this.throttleRoutes(api, [`${HttpMethod.GET} ${SERVICE_VERSION_PATH}`], PUBLIC_ROUTE_THROTTLE);
    api.defaultStage?.node.addDependency(...versionRoutes);
  }

  // 手元のマシンと手元の会話（#399）の資源: 表 local（専用の KMS のキー）・エンドポイント machine の経路（JWT の認可なし）・
  // WebSocket API・定期ジョブ・nd ランタイムの配布物。マシンの API の関数を返す。量の上限と最小の版は、設置の設定から既定を入れた値を関数の環境変数へ入れる
  private addLocalMachines(props: {
    names: AppResourceNames;
    settings: Settings;
    api: HttpApi;
    webBucket: IBucket;
    webOrigin: string;
    ndRuntimeBundlePath: string;
    audit: ServiceTable;
    // マシンの要求と定期の処理が読み書きする、承認の依頼・通知・割り当ての表（#8・#285）
    shared: Readonly<Record<"decisions" | "notices" | "teams" | "projects", ServiceTable>>;
    // 始める指示に載せる持ち主の対話の言語を読み、入れたプラグインの選択を引く利用者の表（#1265・#2961）。退会の後に定期ジョブが利用者の区切りを消す表でもある（#131）
    users: ServiceTable;
    // セッションへ渡すシークレット（#754）
    secrets: SecretStore;
    // 人の操作を受ける関数（api-fn）
    userFunction: NodejsFunction;
    // つないだ Chrome の要求を断るために、手元の Chrome の接続の行を読むだけの関数（値の表示の関数）
    secretView: NodejsFunction;
    // 通知が急ぎかを決めるために、セッションのキューの行を読むだけの関数（通知を送る関数）
    queueReaders: readonly NodejsFunction[];
    serviceVersion: string | undefined;
  }): { machineApi: NodejsFunction; purgeFunction: NodejsFunction; local: ServiceTable; localKey: IKey; downloads: readonly string[]; runtimeParts: RuntimeParts } {
    // 操作の記録の表（audit）。エンドポイント machine と $connect は、照合の書き込みと記録の行を 1 回のトランザクションで書く
    // （apps/api/src/modules/machines の machineAuditItem）
    const { names, settings: s, api, audit, userFunction } = props;
    const key = this.addLocalKey();
    const local = new ServiceTable(this, "DbLocal", { purpose: "local", names: s, encryptionKey: key });
    const download = this.addNdRuntimeDownload({ bucket: props.webBucket, webOrigin: props.webOrigin, bundlePath: props.ndRuntimeBundlePath });
    const inputImages = this.addInputImages(props.webOrigin);
    const sessionCarries = this.addSessionCarries();
    const values = localValues(s);
    // 関数の起点は、使う表のすべての名前の環境変数を読む（apps/api/src/entries/api-fn.ts の tableNamesOf）。ほかの表は名前だけを渡し、
    // 権限は表 local・記録を書く関数への表 audit の行の追加・承認と割り当てを書く関数への grantShared の分にしか与えない
    const limits = {
      LOCAL_MAX_STORED_BYTES: String(values.maxStoredBytes),
      LOCAL_MAX_REQUESTS_PER_MINUTE: String(values.maxRequestsPerMinute),
      LOCAL_MAX_MACHINES_PER_USER: String(values.maxMachinesPerUser),
      ND_RUNTIME_MIN_VERSION: values.minRuntimeVersion,
    };
    const environment = {
      ...Object.fromEntries(SERVED_TABLE_PURPOSES.map((purpose) => [TABLE_ENV_NAMES[purpose], resourceNameOf(s, TABLES[purpose].suffix)])),
      ...limits,
    };
    const endpoint = { API_URL: api.apiEndpoint, ND_RUNTIME_DOWNLOAD_URL: download.url, ND_RUNTIME_SHA256: download.sha256, ND_SETUP_URL: download.setup.url, ND_SETUP_SHA256: download.setup.sha256 };
    const apiFunction = this.addLocalFunction("MachineApiFunction", {
      functionName: names.machineApiFunction,
      entry: API_ENTRY,
      // フロントの URL は、共有文書の置き場の応答に載せる
      environment: { ...environment, ...endpoint, [API_ENV_NAMES.webOrigin]: props.webOrigin },
      table: local,
      key,
      audit,
    });
    // エンドポイント machine は認可を持たない。トークンと証明は関数が照合する。PC から転送の値の受け取りだけは、暗号化だけができる関数へつなぐ
    new ApiRoutes(this, "MachineRoutes", { api, fn: apiFunction, endpoints: ["machine"], except: SECRET_INTAKE_OPERATIONS });
    const intake = this.addSecretIntake({ names, api, environment: { ...environment, API_URL: api.apiEndpoint, [API_ENV_NAMES.webOrigin]: props.webOrigin }, local, key, audit, secrets: props.secrets, shared: { ...props.shared, users: props.users } });
    const socket = this.addMachineSocket({ names, table: local, users: props.users, apiFunction, environment, key, audit });
    apiFunction.addEnvironment("MACHINE_SOCKET_URL", socket.url);
    apiFunction.addEnvironment("MACHINE_SOCKET_ENDPOINT", socket.managementEndpoint);
    // api-fn へは、登録のコマンドに配布キーを入れるために証明だけを渡し、鍵を使う権限を与えない。切り替えの宣言は配信の置き場に置く
    addResponseKeys(this, s, { machine: [apiFunction, intake], user: userFunction }, props.webBucket);
    // 人が呼ぶ手元のマシンと手元の会話の操作は、人の token を照らす api-fn が受ける。表 local と接続の管理の権限を足す
    const userEnvironment = { [local.envName]: local.table.tableName, ...limits, ...endpoint, MACHINE_SOCKET_ENDPOINT: socket.managementEndpoint };
    for (const [name, value] of Object.entries(userEnvironment)) userFunction.addEnvironment(name, value);
    grantTables(userFunction, [local]);
    key.grant(userFunction, ...LOCAL_KEY_ACTIONS);
    for (const reader of props.queueReaders) {
      reader.addEnvironment(local.envName, local.table.tableName);
      reader.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem"], resources: [local.table.tableArn] }));
      key.grant(reader, "kms:Decrypt");
    }
    props.secretView.addEnvironment(local.envName, local.table.tableName);
    props.secretView.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query"], resources: [local.table.tableArn] }));
    key.grant(props.secretView, "kms:Decrypt");
    for (const fn of [apiFunction, userFunction]) fn.addEnvironment(API_ENV_NAMES.inputImagesBucket, inputImages.bucketName);
    // 画像の一時置き場: api-fn は送り先の署名と待たせる文の画像の写し（PutObject）・大きさと種類を見る（GetObject）・取り下げで消す（DeleteObject）。
    // マシンの API の関数は取り出し先の署名（GetObject）と、渡した結果を記すときに消す（DeleteObject）。どちらもバケットの一覧は読めない
    userFunction.addToRolePolicy(new PolicyStatement({ actions: ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"], resources: [inputImages.arnForObjects("*")] }));
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject", "s3:DeleteObject"], resources: [inputImages.arnForObjects("*")] }));
    socket.stage.grantManagementApiAccess(userFunction);
    const purgeFunction = this.addLocalPurgeSchedule({ table: local, names, socketEndpoint: socket.managementEndpoint, environment, key, stage: socket.stage });
    // 再開用のコピーの置き場: マシンの API の関数は送り先の署名（PutObject）・受け取り先の署名（GetObject）・受け取り終えたか置き直したときに消す（DeleteObject）。
    // api-fn（元の PC での再開・セッションの削除）と定期ジョブ（PC の登録の解除・72 時間の後）は消すだけ。どれもバケットの一覧は読めない
    for (const fn of [apiFunction, userFunction, purgeFunction]) {
      fn.addEnvironment(API_ENV_NAMES.sessionCarriesBucket, sessionCarries.bucketName);
      const actions = fn === apiFunction ? ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"] : ["s3:DeleteObject"];
      fn.addToRolePolicy(new PolicyStatement({ actions, resources: [sessionCarries.arnForObjects("*")] }));
    }
    this.addPluginCatalog(names, userFunction);
    for (const fn of [apiFunction, purgeFunction]) this.grantShared(fn, props.shared);
    // チケットを出す api-fn とマシンの API の関数、切る定期ジョブの関数に、チケットの表の読み書きと中継の接続の管理を許す
    this.addEditorRelay({ names, webOrigin: props.webOrigin, reader: props.secretView }, [userFunction, apiFunction, purgeFunction]);
    apiFunction.addEnvironment(API_ENV_NAMES.secretsKeyId, props.secrets.key.keyId);
    if (props.serviceVersion !== undefined) for (const fn of [apiFunction, userFunction, intake]) fn.addEnvironment(API_ENV_NAMES.serviceVersion, props.serviceVersion);
    grantSecretDelivery(apiFunction, props.secrets);
    // 表示している開発コンテナへ、持ち主が見られるプロジェクトの共有文書の置き場を渡す（apps/api/src/modules/local の devContainerDocumentPlaces）。席とプロジェクトを索引で引き、登録したリポジトリを読む
    const [teamsArn, projectsArn] = [props.shared.teams.table.tableArn, props.shared.projects.table.tableArn];
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${teamsArn}/index/*`, projectsArn, `${projectsArn}/index/*`] }));
    // 開発のセッションのオーガナイザーが確認なしで変えられる設定（プロジェクトの名前と文書の場所）を、本人の権限で書く（apps/api/src/modules/local の setting-changes.ts。#3977）。
    // 行の置き換えなので PutItem。本人がチームの持ち主のままであることを、席の行で照らす
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [projectsArn] }));
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:ConditionCheckItem"], resources: [teamsArn] }));
    // 設定の控えに、持ち主の通知の受け取り方を書く。通知先の行を引くだけ（apps/api/src/modules/local の settingsBackupGet。#2119）
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [props.shared.notices.table.tableArn] }));
    // 始める指示に、持ち主の対話の言語を載せる。利用者の行を 1 つ読むだけ（apps/api/src/modules/local の sessionInstructions。#1265）。
    // ハートビートの応答に、持ち主が入れたプラグインの選択を載せる。利用者の区切りの選択の行を引くだけ（同じ所の sessionPlugins。#2961）
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query"], resources: [props.users.table.tableArn] }));
    // PC の行を分けた形へ移す前に、利用者の行を読み、データの形の番号を上げる（packages/core の ownRowCodec。#3663）。行の置き換えなので PutItem。
    // 最初の 1 件の案内の行に任せた Issue を残すときも、同じ置き換えで書く（apps/api/src/modules/first-guides の recordFirstTask。#4002）
    apiFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [props.users.table.tableArn] }));
    // 割り当てを移す途中のプロジェクトを索引で引き、取り下げた移しの印を消す（apps/api/src/modules/projects の settleTransfers）
    const projects = props.shared.projects.table;
    purgeFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${projects.tableArn}/index/transfers`] }));
    purgeFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [projects.tableArn] }));
    // 永久にアーカイブしてから 1 年たったプロジェクトの区切りを、表 decisions と projects から読んで消す（docs/nd-factory/detail/data-retention.md の「永久にアーカイブしたプロジェクトの片付け」。#3346）。
    // 表 decisions の分は grantShared が既に許しているので、表 projects の分だけを足す
    purgeFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query", "dynamodb:DeleteItem"], resources: [projects.tableArn] }));
    // 移したかアーカイブしたプロジェクトのシークレットの行を消す（apps/api/src/modules/secrets の purgeMovedProjectSecrets）
    grantSecretPurge(purgeFunction, props.secrets);
    // 退会とチームの削除の残りの行を消す（scheduled-fn の purgeUser・purgeTeam。#131）。表 users と notices の利用者の区切り、表 teams のチームの区切り、
    // 表 secrets の利用者とチームの置き場の区切りを読んで消すだけ（値は復号しない）
    const purged = [props.users, props.shared.notices, props.shared.teams, props.secrets.table].map((t) => t.table.tableArn);
    purgeFunction.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query", "dynamodb:DeleteItem"], resources: purged }));
    new CfnOutput(this, "MachineSocketUrl", { value: socket.url });
    return { machineApi: apiFunction, purgeFunction, local, localKey: key, downloads: download.files, runtimeParts: download.parts };
  }

  // 行の版を上げるときの表の移しと版の数えの関数（docs/nd-factory/detail/database.md の「行の版を上げる」）。運用者が表の用途を指して起こす。
  // どちらも時間切れの前に続きの位置を持って自分を起こし直すので、lambda:InvokeFunction は自分の関数の ARN にだけ許す。
  // ARN は名前から組む（関数の ARN の参照をロールの方針に入れると、関数とロールの方針が互いを待って合成が循環する）。
  // 続きの起動は繰り返さない（同じ位置の起動が 2 つ走らないようにし、落ちたら運用者が新しい ID で起こし直す）。
  // 導入の時の移行は、移しの関数をスケジュールが起こして流す。反映の経路（パイプラインか設置のコマンド）によらず流れ、流し忘れない
  private addRowVersionFunctions(props: { names: AppResourceNames; settings: Settings; tables: readonly ServiceTable[]; localKey: IKey }): void {
    const { names, tables } = props;
    // 起点は、使う表のすべての名前の環境変数を読む（apps/api/src/entries/api-fn.ts の tableNamesOf）
    const environment = Object.fromEntries(SERVED_TABLE_PURPOSES.map((purpose) => [TABLE_ENV_NAMES[purpose], resourceNameOf(props.settings, TABLES[purpose].suffix)]));
    const arnsOf = (list: readonly ServiceTable[]) => list.map((t) => t.table.tableArn);
    // 記録の表は追記だけなので、移しも書き直さない（migrate.ts が append_only で拒む）
    const rewritable = tables.filter((t) => t.spec.purpose !== "audit");
    // 記録の表へは、導入の時の移行（最初の SaaS オーナー）の記録を、無いことを条件に足すだけ（migrateSaas）
    const audit = tables.filter((t) => t.spec.purpose === "audit");
    const functions = [
      // 移しは、強整合で読み、読んだ時のままであることを条件に行全体を書き直す
      {
        id: "MigrateFunction",
        functionName: names.migrateFunction,
        entry: MIGRATE_ENTRY,
        tableGrants: [
          { actions: ["Scan", "GetItem"], resources: arnsOf(tables) },
          { actions: ["PutItem"], resources: arnsOf(rewritable) },
          { actions: ["PutItem"], resources: arnsOf(audit) },
        ],
        keyActions: LOCAL_KEY_ACTIONS,
        schedule: { id: "SaasMigrateSchedule", name: names.saasMigrateSchedule, interval: SAAS_MIGRATE_INTERVAL, input: { scheduled: "saas" } },
      },
      // 数えは読むだけ
      { id: "CensusFunction", functionName: names.censusFunction, entry: CENSUS_ENTRY, tableGrants: [{ actions: ["Scan"], resources: arnsOf(tables) }], keyActions: ["kms:Decrypt", "kms:DescribeKey"] },
    ];
    for (const f of functions) {
      const fn = nodeFunction(this, f.id, { functionName: f.functionName, entry: f.entry, timeout: Duration.minutes(15), environment, retryAttempts: 0 });
      for (const g of f.tableGrants) fn.addToRolePolicy(new PolicyStatement({ actions: g.actions.map((a) => `dynamodb:${a}`), resources: g.resources }));
      props.localKey.grant(fn, ...f.keyActions);
      const self = this.formatArn({ service: "lambda", resource: "function", resourceName: f.functionName, arnFormat: ArnFormat.COLON_RESOURCE_NAME });
      fn.addToRolePolicy(new PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [self] }));
      if (f.schedule === undefined) continue;
      new Schedule(this, f.schedule.id, {
        scheduleName: f.schedule.name,
        schedule: ScheduleExpression.rate(f.schedule.interval),
        target: new LambdaInvoke(fn, { input: ScheduleTargetInput.fromObject(f.schedule.input) }),
      });
    }
  }

  // 機能の使われ方を 1 日 1 回数える関数（docs/nd-factory/feature-usage.md）。UTC の日が終わった後の 1 時に、前の日を数える。
  // 利用者とプロジェクトの ID を走査で集め、操作の記録は日で絞って引くだけで、記録を走査する権限も書く権限も持たない
  private addFeatureUsage(names: AppResourceNames, tables: Readonly<Record<"users" | "projects" | "audit" | "saas", ServiceTable>>): void {
    const fn = nodeFunction(this, "FeatureUsageFunction", {
      functionName: names.featureUsageFunction,
      entry: FEATURE_USAGE_ENTRY,
      timeout: Duration.minutes(15),
      // 1 日分の記録を順に読む間の CPU を足す。早く終わる分、費用はほとんど変わらない
      memorySize: 1024,
      environment: Object.fromEntries(Object.values(tables).map((t) => [t.envName, t.table.tableName])),
      // 数え残した日は次の日の回が数えるので、同じ日の読みを重ねない
      retryAttempts: 0,
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Scan"], resources: [tables.users.table.tableArn, tables.projects.table.tableArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [tables.audit.table.tableArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query", "dynamodb:PutItem"], resources: [tables.saas.table.tableArn] }));
    new Schedule(this, "FeatureUsageSchedule", {
      scheduleName: names.featureUsageSchedule,
      schedule: ScheduleExpression.cron({ minute: "0", hour: "1" }),
      target: new LambdaInvoke(fn),
    });
  }

  // フロントの置き場から、次の版に置き換わって残す期間を過ぎたファイルを 1 日 1 回消す関数（docs/nd-factory/detail/app-stack.md の
  // 「フロントの古い版のファイルを消す」）。書けるのは、置き換わった時刻の一覧だけ
  private addWebPurge(names: AppResourceNames, bucket: IBucket): void {
    const fn = nodeFunction(this, "WebPurgeFunction", {
      functionName: names.webPurgeFunction,
      entry: WEB_PURGE_ENTRY,
      timeout: Duration.minutes(5),
      environment: { [API_ENV_NAMES.webBucket]: bucket.bucketName },
      // 消し残しは次の日の回が消す
      retryAttempts: 0,
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:ListBucket"], resources: [bucket.bucketArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:GetObject"], resources: [WEB_FILES_KEY, SUPERSEDED_WEB_FILES_KEY, STEPPING_STONE_KEY].map((key) => bucket.arnForObjects(key)) }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:PutObject"], resources: [bucket.arnForObjects(SUPERSEDED_WEB_FILES_KEY)] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:DeleteObject"], resources: [bucket.arnForObjects("*")] }));
    new Schedule(this, "WebPurgeSchedule", {
      scheduleName: names.webPurgeSchedule,
      schedule: ScheduleExpression.cron({ minute: "0", hour: "2" }),
      target: new LambdaInvoke(fn),
    });
    passReleasesTo(this, fn, bucket);
  }

  // 承認の依頼の受け渡し（apps/api/src/modules/decisions の session.ts）と、割り当てを移すプロジェクトのセッションを止める処理の権限。
  // 通知は行を足すだけ、チームは席を読むだけ、プロジェクトは割り当ての照らしだけ
  private grantShared(fn: NodejsFunction, tables: Readonly<Record<"decisions" | "notices" | "teams" | "projects", ServiceTable>>): void {
    grantTables(fn, [tables.decisions]);
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [tables.notices.table.tableArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query"], resources: [tables.teams.table.tableArn] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"], resources: [tables.projects.table.tableArn] }));
  }

  // PC から転送の値を受ける関数（secret-intake-fn。#1505。docs/nd-factory/secret-transfer.md の「値の届け方」）。マシンの API の関数と同じ束で、
  // 経路は machine.secret_transfers.deliver だけ。マシンの要求の照合（表 local と記録の追加）と、確定した本人として登録するための
  // 席とプロジェクトの読み出しと照らし、表 secrets の書き込み、シークレットの鍵の暗号化だけを許す。復号は許さない（暗号化と復号を 1 つの関数に持たせない）
  private addSecretIntake(props: {
    names: AppResourceNames;
    api: HttpApi;
    environment: Record<string, string>;
    local: ServiceTable;
    key: IKey;
    audit: ServiceTable;
    secrets: SecretStore;
    shared: Readonly<Record<"teams" | "projects" | "users", ServiceTable>>;
  }): NodejsFunction {
    const fn = nodeFunction(this, "SecretIntakeFunction", {
      functionName: props.names.secretIntakeFunction,
      entry: API_ENTRY,
      timeout: Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      environment: { ...props.environment, [API_ENV_NAMES.secretsKeyId]: props.secrets.key.keyId },
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: TABLE_ACTIONS, resources: [props.local.table.tableArn] }));
    // 預けた値の登録の結果を知らせる会話を引く（#3976）
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${props.local.table.tableArn}/index/*`] }));
    props.key.grant(fn, ...LOCAL_KEY_ACTIONS);
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [props.audit.table.tableArn] }));
    const [teams, projects] = [props.shared.teams.table.tableArn, props.shared.projects.table.tableArn];
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:ConditionCheckItem"], resources: [teams, projects] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:Query"], resources: [`${teams}/index/*`, `${projects}/index/*`] }));
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:ConditionCheckItem"], resources: [props.secrets.table.table.tableArn] }));
    // 登録の前に、本人がアカウントグループを分けているかを見る。分けていれば、並んで消したグループにシークレットを残さないよう、その行の版を同じトランザクションで進める
    // （docs/nd-factory/work-teams.md の「保存する形と操作」）
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [props.shared.users.table.tableArn] }));
    grantSecretEncrypt(fn, props.secrets.key);
    new ApiRoutes(this, "SecretIntakeRoutes", { api: props.api, fn, endpoints: ["machine"], only: SECRET_INTAKE_OPERATIONS });
    return fn;
  }

  // 登録済みのシークレットの値を返す関数（secret-view-fn。#4175。docs/nd-factory/secret-view.md の「値の表示の関数」）。経路は secret_values.get だけ。
  // サインイン・席と割り当て・追加認証・トグルの読み出しと、確認の期限の延長、見た回数の行の書き込み、操作の記録の追加、シークレットの復号だけを許す。
  // 暗号化は許さない（暗号化と復号を 1 つの関数に持たせない）。手元の Chrome の接続の行とチケットの表の読み取りは、表を作る addLocalMachines が足す
  private addSecretView(props: {
    names: AppResourceNames;
    api: HttpApi;
    signIn: SignInSettings;
    serviceVersion: string | undefined;
    secrets: SecretStore;
    tables: Readonly<Record<"users" | "teams" | "projects" | "saas" | "audit", ServiceTable>>;
  }): NodejsFunction {
    const { users, teams, projects, saas, audit } = props.tables;
    const fn = nodeFunction(this, "SecretViewFunction", {
      functionName: props.names.secretViewFunction,
      entry: SECRET_VIEW_ENTRY,
      timeout: Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      // api-fn と同じ束を読むので、メモリも同じにする（#1901）
      memorySize: 512,
      environment: {
        ...Object.fromEntries([users, teams, projects, saas, audit, props.secrets.table].map((t) => [t.envName, t.table.tableName])),
        ...signInEnvironment(props.signIn),
        [API_ENV_NAMES.secretsKeyId]: props.secrets.key.keyId,
        ...(props.serviceVersion === undefined ? {} : { [API_ENV_NAMES.serviceVersion]: props.serviceVersion }),
      },
    });
    const allow = (actions: readonly string[], resources: readonly string[]) => fn.addToRolePolicy(new PolicyStatement({ actions: actions.map((a) => `dynamodb:${a}`), resources: [...resources] }));
    const [teamsArn, projectsArn] = [teams.table.tableArn, projects.table.tableArn];
    allow(["GetItem", "Query", "PutItem", "UpdateItem", "ConditionCheckItem"], [users.table.tableArn]);
    allow(["GetItem", "ConditionCheckItem"], [teamsArn, projectsArn]);
    allow(["Query"], [`${teamsArn}/index/*`, `${projectsArn}/index/*`]);
    allow(["PutItem"], [audit.table.tableArn]);
    grantFlagReads(fn, saas);
    // つないだ Chrome の要求かを見るときに、開発者モードの行を 1 つ読む（apps/api/src/modules/saas の developerModeChecks）
    allow(["GetItem"], [saas.table.tableArn]);
    grantSecretView(fn, props.secrets);
    new ApiRoutes(this, "SecretViewRoutes", { api: props.api, fn, endpoints: ["user"], only: SECRET_VIEW_OPERATIONS });
    return fn;
  }

  // 手元のマシンの Lambda を 1 つ作り、表 local への読み書きとキーの使用を与える。audit を渡すと、操作の記録の行の追加も与える
  private addLocalFunction(
    id: string,
    props: { functionName: string; entry: string; environment: Record<string, string>; table: ServiceTable; key: IKey; audit?: ServiceTable; timeout?: Duration },
  ): NodejsFunction {
    const fn = nodeFunction(this, id, {
      functionName: props.functionName,
      entry: props.entry,
      timeout: props.timeout ?? Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      environment: props.environment,
    });
    grantTables(fn, [props.table]);
    props.key.grant(fn, ...LOCAL_KEY_ACTIONS);
    // 記録は追記だけ（putIfAbsent）なので、行の追加だけを許す
    if (props.audit) fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:PutItem"], resources: [props.audit.table.tableArn] }));
    return fn;
  }

  // 表 local を暗号化する KMS のキー。自動の入れ替えを有効にし、スタックを消してもキーを残す（残さないと表を読めなくなる）。
  // 鍵の方針は既定のまま（アカウントの IAM に委ねる）で、使う権限は表を読み書きする関数のロールにだけ与える
  private addLocalKey(): IKey {
    return new Key(this, "LocalKey", {
      description: "手元のマシンと手元の会話の表（local）の暗号化",
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  // WebSocket API とステージを作り、$connect と $default を machine-socket-fn の関数へつなぐ。API の関数に接続を管理する権限を与える。
  // 関数の環境変数に WebSocket の URL を入れると、関数と API が互いを参照して合成が循環するので、この関数は URL を持たない
  // （関数は、要求のドメインとステージから同じ URL を組む）
  private addMachineSocket(props: {
    names: AppResourceNames;
    table: ServiceTable;
    users: ServiceTable;
    apiFunction: IFunction;
    environment: Record<string, string>;
    key: IKey;
    audit: ServiceTable;
  }): { url: string; managementEndpoint: string; stage: WebSocketStage } {
    const fn = this.addLocalFunction("MachineSocketFunction", {
      functionName: props.names.machineSocketFunction,
      entry: MACHINE_SOCKET_ENTRY,
      environment: props.environment,
      table: props.table,
      key: props.key,
      audit: props.audit,
    });
    // マシンの API の関数と同じく、PC の行を分けた形へ移す前に、利用者の行のデータの形の番号を上げる（#3663）
    fn.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem", "dynamodb:PutItem"], resources: [props.users.table.tableArn] }));
    const integration = new WebSocketLambdaIntegration("MachineSocketIntegration", fn);
    const socket = new WebSocketApi(this, "MachineSocketApi", {
      apiName: props.names.machineSocketApi,
      // 認可は関数が行う（トークンと証明の照合）。API Gateway の認可は付けない
      connectRouteOptions: { integration },
      defaultRouteOptions: { integration },
    });
    const stage = new WebSocketStage(this, "MachineSocketStage", { webSocketApi: socket, stageName: props.names.machineSocketStage, autoDeploy: true });
    stage.grantManagementApiAccess(props.apiFunction);
    return { url: stage.url, managementEndpoint: stage.callbackUrl, stage };
  }

  // セッションのエディターの中継（docs/nd-factory/detail/session-editor.md の「要る権限と月額」）。チケットの表（オンデマンド・TTL）・
  // 中継の WebSocket API と Lambda を作る。中継の Lambda のロールは、この API の接続の管理とチケットの表の読み書きだけを持つ。
  // users は、チケットを出す・切る既存の関数（api-fn・マシンの API の関数・定期ジョブの関数）。チケットの表の読み書きと、中継の API の接続の管理だけを足す
  // reader は、つないだ Chrome の接続が今も続いているかを、チケットの表の 1 行で見るだけの関数（値の表示の関数）。接続は切れない
  private addEditorRelay(props: { names: AppResourceNames; webOrigin: string; reader: NodejsFunction }, users: readonly NodejsFunction[]): void {
    const { names } = props;
    // 中身は 60 秒のチケットと 15 分の接続だけだが、表の決まり（スタックを消しても残す・PITR）はほかの表と同じにする
    const table = new TableV2(this, "EditorTickets", {
      tableName: names.editorTable,
      partitionKey: { name: "pk", type: AttributeType.STRING },
      billing: Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: TTL_ATTRIBUTE,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const fn = nodeFunction(this, "EditorRelayFunction", {
      functionName: names.editorRelayFunction,
      entry: EDITOR_RELAY_ENTRY,
      timeout: Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds),
      // 中継は、ブラウザーの Origin がフロントのオリジンかを確かめる（エディターのパネルはフロントのオリジンから中継へつなぐ）
      environment: { [API_ENV_NAMES.editorTable]: table.tableName, [API_ENV_NAMES.webOrigin]: props.webOrigin },
    });
    fn.addToRolePolicy(new PolicyStatement({ actions: EDITOR_TABLE_ACTIONS, resources: [table.tableArn] }));
    const integration = new WebSocketLambdaIntegration("EditorRelayIntegration", fn);
    const api = new WebSocketApi(this, "EditorRelayApi", {
      apiName: names.editorRelayApi,
      // 認可は関数が行う（チケットの照合と Origin）。API Gateway の認可は付けない
      connectRouteOptions: { integration },
      disconnectRouteOptions: { integration },
      defaultRouteOptions: { integration },
    });
    const stage = new WebSocketStage(this, "EditorRelayStage", { webSocketApi: api, stageName: names.machineSocketStage, autoDeploy: true });
    stage.grantManagementApiAccess(fn);

    for (const user of users) {
      user.addToRolePolicy(new PolicyStatement({ actions: EDITOR_TABLE_ACTIONS, resources: [table.tableArn] }));
      stage.grantManagementApiAccess(user);
    }
    props.reader.addToRolePolicy(new PolicyStatement({ actions: ["dynamodb:GetItem"], resources: [table.tableArn] }));
    // 起点は 3 つがそろったときだけチケットの表を読む（apps/api/src/entries/api-fn.ts の editorAccessOf）
    for (const user of [...users, props.reader]) {
      user.addEnvironment(API_ENV_NAMES.editorTable, table.tableName);
      user.addEnvironment(API_ENV_NAMES.editorRelayUrl, stage.url);
      user.addEnvironment(API_ENV_NAMES.editorRelayEndpoint, stage.callbackUrl);
    }
  }

  // 定期ジョブの関数と、10 分ごとのスケジュール。利用者を消したときに接続を切るため、関数に接続を管理する権限と MACHINE_SOCKET_ENDPOINT を与える
  private addLocalPurgeSchedule(props: {
    table: ServiceTable;
    names: AppResourceNames;
    socketEndpoint: string;
    environment: Record<string, string>;
    key: IKey;
    stage: WebSocketStage;
  }): NodejsFunction {
    const fn = this.addLocalFunction("LocalPurgeFunction", {
      functionName: props.names.localPurgeFunction,
      entry: LOCAL_PURGE_ENTRY,
      environment: { ...props.environment, MACHINE_SOCKET_ENDPOINT: props.socketEndpoint },
      table: props.table,
      key: props.key,
      // 1 回の呼び出しは残り時間を見て止まる（scheduled-fn の RESERVE_MS）。間隔より短くし、回が重ならないようにする
      timeout: Duration.minutes(5),
    });
    props.stage.grantManagementApiAccess(fn);
    new Schedule(this, "LocalPurgeSchedule", {
      scheduleName: props.names.localPurgeSchedule,
      schedule: ScheduleExpression.rate(LOCAL_PURGE_INTERVAL),
      target: new LambdaInvoke(fn),
    });
    return fn;
  }

  // 束ねた nd ランタイムを、合成のときに読んで SHA-256 を求め、名前に先頭 12 字を入れて /downloads/ へ置く。
  // 名前が内容で決まるので、反映では古い版のファイルを消さず（prune しない）、配信のキャッシュを無効にしない。
  // 隣の nd-setup.sh（登録のコマンドが取るスクリプト。#1718）と、コンテナの部分（#1765）も同じ決まりで置く
  private addNdRuntimeDownload(props: { bucket: IBucket; webOrigin: string; bundlePath: string }): { url: string; sha256: string; setup: { url: string; sha256: string }; files: readonly string[]; parts: RuntimeParts } {
    let content: Buffer;
    try {
      content = readFileSync(props.bundlePath);
    } catch {
      throw new Error(`束ねた nd ランタイムが無い: ${props.bundlePath}（npm run build:web を打ってからやり直す）`);
    }
    let setupContent: Buffer;
    try {
      setupContent = readFileSync(join(dirname(props.bundlePath), ND_SETUP_FILE));
    } catch {
      throw new Error(`登録のスクリプトが無い: ${join(dirname(props.bundlePath), ND_SETUP_FILE)}（npm run build:web を打ってからやり直す）`);
    }
    let containerContent: Buffer;
    try {
      containerContent = readFileSync(join(dirname(props.bundlePath), ND_RUNTIME_CONTAINER_FILE));
    } catch {
      throw new Error(`nd ランタイムのコンテナの部分が無い: ${join(dirname(props.bundlePath), ND_RUNTIME_CONTAINER_FILE)}（npm run build:web を打ってからやり直す）`);
    }
    const sha256 = createHash("sha256").update(content).digest("hex");
    const name = ndRuntimeDownloadName(sha256);
    const containerSha256 = createHash("sha256").update(containerContent).digest("hex");
    const setupSha256 = createHash("sha256").update(setupContent).digest("hex");
    const setupName = ndSetupDownloadName(setupSha256);
    const containerName = ndRuntimeContainerDownloadName(containerSha256);
    const version = ND_RUNTIME_VERSION_LINE.exec(content.toString("utf8"))?.[1];
    if (version === undefined) throw new Error(`束ねた nd ランタイムにバージョンが無い: ${props.bundlePath}（npm run build:web を打ってからやり直す）`);
    // dev の番号の版では書かず、置き場の一覧は最後の年月日の版（踏み台の版）を指し続ける。読むのは古い版のファイルを消す関数だけ
    const steppingStone: SteppingStone | null = isDatedVersion(version) ? { files: [name, containerName] } : null;
    new BucketDeployment(this, "NdRuntimeDeployment", {
      sources: [...(steppingStone === null ? [] : [Source.jsonData(STEPPING_STONE_KEY, steppingStone)]), Source.data(name, content.toString("utf8")), Source.data(containerName, containerContent.toString("utf8")), Source.data(setupName, setupContent.toString("utf8"))],
      destinationBucket: props.bucket,
      prune: false,
      contentType: "text/javascript; charset=utf-8",
      cacheControl: [CacheControl.fromString("public, max-age=31536000, immutable")],
    });
    const [, containerVersion, protocol] = ND_RUNTIME_CONTAINER_VERSION_LINE.exec(containerContent.toString("utf8")) ?? [];
    if (containerVersion === undefined) throw new Error(`nd ランタイムのコンテナの部分にバージョンが無い: ${ND_RUNTIME_CONTAINER_FILE}（npm run build:web を打ってからやり直す）`);
    // 反映のステージがこの値に署名し、マシンへ配る（runtime-release.ts）
    this.addMetadata(RELEASE_METADATA, { version, sha256, container: { version: containerVersion, sha256: containerSha256, protocol: Number(protocol) } });
    const parts: RuntimeParts = {
      runtime: { version, content: contentDigest(content.toString("utf8"), version), sha256 },
      runtime_container: { version: containerVersion, content: contentDigest(containerContent.toString("utf8"), containerVersion), sha256: containerSha256, protocol: Number(protocol) },
    };
    return { url: `${props.webOrigin}/${name}`, sha256, setup: { url: `${props.webOrigin}/${setupName}`, sha256: setupSha256 }, files: [name, containerName, setupName, ...(steppingStone === null ? [] : [STEPPING_STONE_KEY])], parts };
  }

  // 会話の文に添える画像の一時置き場（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。フロントは期限付きの送り先へ直に送り、
  // nd ランタイムは期限付きの取り出し先から取る。届けたときに API が消し、消しそこねたものと入力を作らずに残ったものは 1 日の後にライフサイクルが消す。
  // 一時停止の間に待たせる文の画像だけは、API が held/ の下へ写し、文の期限（30 日）まで残す。短い方の規則が勝つので、1 日の規則はマシンの ID（mch_）の下に絞る
  // 消したものが残らないようバージョニングは使わない。CORS はフロントのオリジンからの POST（期限付きの送り先への送信）だけを許す。
  // 名前は CloudFormation に任せる（実際の値をリポジトリに書かない）。ほかの置き場と同じく、スタックを消しても残す
  private addInputImages(webOrigin: string): Bucket {
    return new Bucket(this, "InputImagesBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      lifecycleRules: [
        { id: "expire-input-images", prefix: "mch_", expiration: Duration.days(1), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: "expire-held-input-images", prefix: "held/", expiration: Duration.days(30), abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      cors: [{ allowedOrigins: [webOrigin], allowedMethods: [HttpMethods.POST], maxAge: Duration.hours(1).toSeconds() }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  // 停止したセッションを別の PC で続けるための、再開用のコピーの置き場（docs/nd-factory/session-move.md の「置き場と消える時」）。
  // 置くのも受け取るのも nd ランタイムで、ブラウザーは触れないので CORS は付けない。ほかの消す処理が動かなくても、3 日の後にライフサイクルが消す。
  // 守りは画像の一時置き場と同じ。消すまでの長さと触れる関数が違うので、バケットを分ける
  private addSessionCarries(): Bucket {
    return new Bucket(this, "SessionCarriesBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      lifecycleRules: [{ id: "expire-session-carries", expiration: Duration.days(3), abortIncompleteMultipartUploadAfter: Duration.days(3) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }

  // プラグインの検索の元の写しの置き場と、MCP Registry を取得する関数（docs/nd-factory/plugin-catalog.md）。決まった数のファイルを置き換え続けるので、
  // 消す規則を持たない。公開の一覧の写しで、失っても次の検索で取り直せる
  private addPluginCatalog(names: AppResourceNames, userFunction: NodejsFunction): void {
    const bucket = new Bucket(this, "PluginCatalogBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // MCP Registry は全部を読むのに数分かかり、api-fn の期限に収まらない。api-fn が起こし、時間切れの前に読めた分を置いて終わる。
    // 続きは、1 時間を過ぎた後の検索が起こした次の回が読むので、Lambda に繰り返させない
    const registryFetch = nodeFunction(this, "RegistryFetchFunction", {
      functionName: names.registryFetchFunction,
      entry: REGISTRY_FETCH_ENTRY,
      timeout: Duration.minutes(15),
      // 全部の写し（約 18 MB）を読んで重ね、書き直す
      memorySize: 1024,
      retryAttempts: 0,
    });
    for (const fn of [userFunction, registryFetch]) {
      fn.addEnvironment(API_ENV_NAMES.pluginCatalogBucket, bucket.bucketName);
      // 読む・置き換える。一覧の権限は、まだ無い写しを 403 でなく 404 で見分けるために持つ
      fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:PutObject", "s3:GetObject"], resources: [bucket.arnForObjects("*")] }));
      fn.addToRolePolicy(new PolicyStatement({ actions: ["s3:ListBucket"], resources: [bucket.bucketArn] }));
    }
    userFunction.addEnvironment(API_ENV_NAMES.registryFetchFunctionName, registryFetch.functionName);
    // 呼ぶ許可は、呼ばれる側に置く。api-fn のロールの方針は、管理ポリシーに分かれない大きさに収める（#590）
    registryFetch.addPermission("StartFromApi", { principal: new ArnPrincipal(userFunction.role!.roleArn), action: "lambda:InvokeFunction" });
  }

  // フロントの配信の資源（置き場・OAC・書き換えの関数・ディストリビューション）を作る。domain があれば、
  // 証明書・別名・ホストゾーンの A と AAAA も作り、関数は古い名前の要求を独自のドメインへ移す
  private addWeb(names: AppResourceNames, domain: Settings["domain"]) {
    // フロントの配信。置き場は公開せず、CloudFront だけが OAC で読む
    const webBucket = new Bucket(this, "WebBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const oac = new S3OriginAccessControl(this, "WebOriginAccess", { originAccessControlName: names.webOriginAccess });
    const webBucketOrigin = S3BucketOrigin.withOriginAccessControl(webBucket, { originAccessControl: oac });
    // フロントのルート（path の最後の区切りに . が無い）を /index.html に書き換える関数（決定 141・#177）
    const webRewrite = new CloudFrontFunction(this, "WebRewrite", {
      functionName: names.webRewriteFunction,
      code: FunctionCode.fromInline(domain ? webMoveCode(domain.name) : WEB_REWRITE_CODE),
      runtime: FunctionRuntime.JS_2_0,
      autoPublish: true,
    });
    // 応答に nd-factory の印を付ける関数。応答ヘッダーのポリシーを使うと、反映のロールに新しい権限が要る（docs/nd-factory/detail/app-stack.md の「フロントの配信の書き換え」）
    const webMark = new CloudFrontFunction(this, "WebMark", {
      functionName: names.webMarkFunction,
      code: FunctionCode.fromInline(WEB_MARK_CODE),
      runtime: FunctionRuntime.JS_2_0,
      autoPublish: true,
    });
    // 403・404 を index.html に差し替えるエラーレスポンスは置かない。無い設定のファイルや成果物まで HTML の 200 で返すと、
    // 配信の失敗が隠れるため（決定 141）
    const zone = domain ? this.webHostedZone(domain) : undefined;
    const distribution = new Distribution(this, "WebDistribution", {
      comment: names.distributionComment,
      ...(domain && zone ? { domainNames: [domain.name], certificate: this.addWebCertificate(domain, zone) } : {}),
      defaultRootObject: "index.html",
      priceClass: PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: webBucketOrigin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        functionAssociations: [
          { function: webRewrite, eventType: FunctionEventType.VIEWER_REQUEST },
          { function: webMark, eventType: FunctionEventType.VIEWER_RESPONSE },
        ],
      },
      // フロントのビルドの成果物は関数を動かさない。無いファイルは 403 のまま返す
      additionalBehaviors: {
        "/assets/*": { origin: webBucketOrigin, viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS },
      },
    });
    if (domain && zone) this.addWebRecords(domain, zone, distribution);
    return { webBucket, distribution };
  }

  // 独自のドメインのホストゾーン。ゾーンの名前は資源に書かない（記録は末尾に . を付けた完全な名前で渡す）。
  // CDK の証明書は、ゾーンの名前が証明書の名前を含むかを合成で照らすので、ゾーンの名前にはフロントのドメイン名を置く
  private webHostedZone(domain: NonNullable<Settings["domain"]>): IHostedZone {
    return HostedZone.fromHostedZoneAttributes(this, "WebHostedZone", { hostedZoneId: domain.hosted_zone_id, zoneName: domain.name });
  }

  // CloudFront の証明書は us-east-1 の ACM にしか置けない。アプリのスタックは別のリージョンに置くので、スタックの中の
  // 関数（カスタムリソース）が us-east-1 へ証明書を求め、ホストゾーンに DNS の検証のレコードを書いて、発行を待つ。
  // ディストリビューションは証明書の ARN を参照するので、証明書の発行の後に別名を付ける。domain を外すと、
  // 別名を外した後に証明書と検証のレコードを消す
  private addWebCertificate(domain: NonNullable<Settings["domain"]>, zone: IHostedZone) {
    return new DnsValidatedCertificate(this, "WebCertificate", {
      domainName: domain.name,
      hostedZone: zone,
      region: "us-east-1",
      cleanupRoute53Records: true,
    });
  }

  // フロントのドメイン名の A と AAAA のエイリアス。既にあるレコードは変えず、この名前のレコードだけを作る
  private addWebRecords(domain: NonNullable<Settings["domain"]>, zone: IHostedZone, distribution: Distribution): void {
    const target = RecordTarget.fromAlias(new CloudFrontTarget(distribution));
    const recordName = `${domain.name}.`;
    new ARecord(this, "WebAliasA", { zone, recordName, target });
    new AaaaRecord(this, "WebAliasAaaa", { zone, recordName, target });
  }

  // Google と GitHub の secret の器・利用者プール・Google の IdP・フロントのクライアントを作る。GitHub の IdP は
  // 仲介の URL が API を要るため、addGithubIdp が API の後に作る
  private addLogin(names: AppResourceNames, login: Settings["login"], webOrigin: string) {
    const webRoot = `${webOrigin}/`;
    const clientId = login.google.client_id;
    // Google の secret の器。値は自動で作り、人が本物の値で上書きする。生成の設定と名前は設定の値で変えない
    // （変えると器に新しい版ができ、人が入れた値を上書きしたかを版で見分けられなくなる）
    const googleSecret = new Secret(this, "GoogleOAuthSecret", {
      secretName: names.googleSecret,
      description: "Google の OAuth クライアントの secret。人が本物の値を入れる",
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
    });

    // GitHub の secret の器。GitHub を使う設置だけが持つ。値の扱いは Google の器と同じ
    const githubSecret = login.github
      ? new Secret(this, "GithubOAuthSecret", {
          secretName: names.githubSecret,
          description: "GitHub の OAuth App の client secret。人が本物の値を入れる",
          generateSecretString: { passwordLength: 32, excludePunctuation: true },
        })
      : undefined;

    // 利用者プール。自分の登録を止め、利用者は外の IdP（Google と GitHub）からだけ入る
    const userPool = new UserPool(this, "UserPool", {
      userPoolName: names.userPool,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      // Google の hd の写し先。サインインのたびに IdP の値で書き換わるので、変えられる属性にする。足した属性は Cognito では消せない
      customAttributes: { [HOSTED_DOMAIN_ATTRIBUTE]: new StringAttribute({ mutable: true }) },
    });
    // サインアウトの確認の prompt=none と連携の prompt は managed login（版 2）でだけ効く。版 1 は古い hosted UI
    userPool.addDomain("LoginDomain", {
      cognitoDomain: { domainPrefix: names.loginDomain },
      managedLoginVersion: ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    let google: UserPoolIdentityProviderGoogle | undefined;
    if (clientId) {
      google = new UserPoolIdentityProviderGoogle(this, "GoogleIdp", {
        userPool,
        clientId,
        // 合成の出力に値を持たない動的な参照で渡す
        clientSecretValue: SecretValue.secretsManager(googleSecret.secretArn),
        scopes: ["openid", "email", "profile"],
        attributeMapping: { email: ProviderAttribute.GOOGLE_EMAIL, custom: { [`custom:${HOSTED_DOMAIN_ATTRIBUTE}`]: ProviderAttribute.other("hd") } },
      });
    }

    const providers = [
      ...(google ? [UserPoolClientIdentityProvider.GOOGLE] : []),
      ...(login.github?.client_id ? [UserPoolClientIdentityProvider.custom(GITHUB_IDP_NAME)] : []),
    ];
    const client = userPool.addClient("WebClient", {
      userPoolClientName: names.webClient,
      generateSecret: false,
      preventUserExistenceErrors: true,
      // セッションの取り消しの行を残す長さをこの 2 つの寿命から作るため、CDK の既定（access token は 60 分）に任せない
      accessTokenValidity: Duration.millis(ACCESS_TOKEN_LIFETIME_MS),
      refreshTokenValidity: Duration.millis(REFRESH_TOKEN_LIFETIME_MS),
      writeAttributes: WEB_CLIENT_WRITE_ATTRIBUTES,
      supportedIdentityProviders: providers.length > 0 ? providers : [UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [OAuthScope.OPENID, OAuthScope.EMAIL, OAuthScope.PROFILE],
        // 通常のサインインの戻り（フロントの根）と、サインインの手段をつなぐ戻り（login_links.create の redirect_uri。
        // apps/api の users/link.ts の RETURN_PATH と同じ path）と、サインアウトの戻り（apps/web の signout.ts が
        // /logout の logout_uri と、続く /oauth2/authorize の redirect_uri に渡す /signed-out）
        callbackUrls: [webRoot, `${webOrigin}/me/logins/return`, `${webOrigin}/signed-out`],
        logoutUrls: [`${webOrigin}/signed-out`],
      },
    });
    if (google) client.node.addDependency(google);
    // managed login は、ドメインの版と、アプリのクライアントに結んだスタイルの 2 つがそろって効く。見た目は Cognito の既定の値
    new CfnManagedLoginBranding(this, "WebLoginBranding", {
      userPoolId: userPool.userPoolId,
      clientId: client.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    return { userPool, client, githubSecret };
  }

  // GitHub のサインインの仲介（署名の KMS の鍵・仲介の関数・5 つの経路・利用者プールの OIDC の IdP）を作る。
  // 利用者プールは GitHub を OIDC の IdP として直に受けられないため、仲介を間に置く
  private addGithubIdp(props: {
    names: AppResourceNames;
    github: { clientId: string; signingKeys: readonly string[]; activeSigningKey: string };
    secret: Secret;
    userPool: UserPool;
    client: UserPoolClient;
    api: HttpApi;
    table: TableV2;
    redirectUri: string;
  }): void {
    const { github, api } = props;
    const issuer = `${api.apiEndpoint}${GITHUB_IDP_PATH}`;
    const keys = this.addSigningKeys("GithubSigningKey", github.signingKeys);
    const fn = this.addGithubIdpFunction({
      names: props.names,
      github,
      keys,
      issuer,
      redirectUri: props.redirectUri,
      table: props.table,
    });
    const routes = this.addGithubIdpRoutes(api, fn);
    const idp = this.addGithubOidcIdp({ userPool: props.userPool, clientId: github.clientId, secret: props.secret, issuer });
    idp.node.addDependency(fn, ...routes);
    // IdP ができる前にクライアントを作ると、GitHub を受けられない
    props.client.node.addDependency(idp);
  }

  // 署名の鍵は枠ごとに 1 本。枠の名前が同じ間は、構成の ID が同じで同じ鍵が残る。秘密鍵は KMS の外へ出ない。
  // 公開鍵は検証する側（利用者プールか利用者のクラウド）がその都度読むので、枠を消した鍵は残さない
  private addSigningKeys(idPrefix: string, slots: readonly string[]): { slot: string; key: Key }[] {
    return slots.map((slot) => ({
      slot,
      key: new Key(this, `${idPrefix}-${slot}`, {
        keySpec: KeySpec.RSA_2048,
        keyUsage: KeyUsage.SIGN_VERIFY,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    }));
  }

  // 仲介の関数と、その実行のロールの権限を作る
  private addGithubIdpFunction(props: {
    names: AppResourceNames;
    github: { clientId: string; activeSigningKey: string };
    keys: readonly { slot: string; key: Key }[];
    issuer: string;
    redirectUri: string;
    table: TableV2;
  }): NodejsFunction {
    const { names, github, keys, issuer, table } = props;
    const fn = nodeFunction(this, "GithubIdpFunction", {
      functionName: names.githubIdpFunction,
      entry: GITHUB_IDP_ENTRY,
      // GitHub の呼び出しの全体の期限（方針 http-github の 30 秒）の途中で切られないようにする
      timeout: Duration.seconds(35),
      environment: {
        GITHUB_IDP_ISSUER: issuer,
        GITHUB_CLIENT_ID: github.clientId,
        GITHUB_IDP_REDIRECT_URI: props.redirectUri,
        GITHUB_SIGNING_KEYS: this.toJsonString(keys.map(({ slot, key }) => ({ slot, key_arn: key.keyArn }))),
        GITHUB_ACTIVE_SIGNING_KEY: github.activeSigningKey,
        USERS_TABLE: table.tableName,
      },
    });
    // 仲介が持つ権限は署名・公開鍵の読み・印の行の書き込みだけ。client secret は利用者プールが token の要求に
    // 載せて送るので、秘密の器を読む権限を持たない
    const allow = (action: string, resources: string[]) => fn.addToRolePolicy(new PolicyStatement({ actions: [action], resources }));
    allow("kms:Sign", keys.filter(({ slot }) => slot === github.activeSigningKey).map(({ key }) => key.keyArn));
    allow("kms:GetPublicKey", keys.map(({ key }) => key.keyArn));
    allow("dynamodb:PutItem", [table.tableArn]);
    return fn;
  }

  // 仲介の 5 つの経路を API に足し、経路ごとのスロットルを書く。足した経路を返す
  private addGithubIdpRoutes(api: HttpApi, fn: NodejsFunction): HttpRoute[] {
    const integration = new HttpLambdaIntegration("GithubIdpIntegration", fn);
    const routes = GITHUB_IDP_ROUTES.flatMap(([method, path]) =>
      api.addRoutes({ path: `${GITHUB_IDP_PATH}${path}`, methods: [method], integration }),
    );
    const routeKeys = GITHUB_IDP_ROUTES.map(([method, path]) => `${method} ${GITHUB_IDP_PATH}${path}`);
    this.throttleRoutes(api, routeKeys, PUBLIC_ROUTE_THROTTLE);
    // ステージの経路ごとの設定は、経路ができた後でないと API Gateway が拒む
    api.defaultStage?.node.addDependency(...routes);
    return routes;
  }

  // 利用者プールに、仲介を指す OIDC の IdP を登録する
  private addGithubOidcIdp(props: {
    userPool: UserPool;
    clientId: string;
    secret: Secret;
    issuer: string;
  }): UserPoolIdentityProviderOidc {
    const { issuer } = props;
    return new UserPoolIdentityProviderOidc(this, "GithubIdp", {
      userPool: props.userPool,
      name: GITHUB_IDP_NAME,
      clientId: props.clientId,
      // 合成の出力に値を持たない動的な参照の文字列で渡す
      clientSecret: SecretValue.secretsManager(props.secret.secretArn).unsafeUnwrap(),
      issuerUrl: issuer,
      endpoints: {
        authorization: `${issuer}/authorize`,
        token: `${issuer}/token`,
        userInfo: `${issuer}/userinfo`,
        jwksUri: `${issuer}/jwks`,
      },
      attributeRequestMethod: OidcAttributeRequestMethod.GET,
      scopes: ["openid"],
      attributeMapping: { email: ProviderAttribute.other("email"), emailVerified: ProviderAttribute.other("email_verified") },
    });
  }

  // クラウドの 1 時間の証明の発行者（署名の KMS の鍵・公開の端点の関数・2 つの経路）を作り、証明に署名する権限をマシンの API の関数に足す。
  // 公開の端点の関数は公開鍵を読むだけにし、api-fn には、利用者の手順に出す発行者の URL だけを渡す
  private addCloudOidc(props: { names: AppResourceNames; settings: NonNullable<Settings["cloud_federation"]>; api: HttpApi; machineApi: NodejsFunction; userApi: NodejsFunction }): void {
    const { names, settings, api, machineApi, userApi } = props;
    const keys = this.addSigningKeys("CloudSigningKey", settings.signing_keys);
    const issuer = `${api.apiEndpoint}${CLOUD_OIDC_PATH}`;
    const environment = { CLOUD_OIDC_ISSUER: issuer, CLOUD_SIGNING_KEYS: this.toJsonString(keys.map(({ slot, key }) => ({ slot, key_arn: key.keyArn }))) };
    const fn = nodeFunction(this, "CloudOidcFunction", {
      functionName: names.cloudOidcFunction,
      entry: CLOUD_OIDC_ENTRY,
      // KMS の公開鍵の読みだけを待つ。控えが無い初めの読みでも数百ミリ秒で終わる見込み
      timeout: Duration.seconds(10),
      environment,
    });
    // 認証の無い公開の端点なので、署名と復号の権限を持たせない
    fn.addToRolePolicy(new PolicyStatement({ actions: ["kms:GetPublicKey"], resources: keys.map(({ key }) => key.keyArn) }));
    const integration = new HttpLambdaIntegration("CloudOidcIntegration", fn);
    const routes = CLOUD_OIDC_ROUTES.flatMap(([method, path]) =>
      api.addRoutes({ path: `${CLOUD_OIDC_PATH}${path}`, methods: [method], integration }),
    );
    this.throttleRoutes(api, CLOUD_OIDC_ROUTES.map(([method, path]) => `${method} ${CLOUD_OIDC_PATH}${path}`), PUBLIC_ROUTE_THROTTLE);
    api.defaultStage?.node.addDependency(...routes);

    userApi.addEnvironment("CLOUD_OIDC_ISSUER", issuer);
    for (const [name, value] of Object.entries({ ...environment, CLOUD_ACTIVE_SIGNING_KEY: settings.active_signing_key })) machineApi.addEnvironment(name, value);
    // 証明のヘッダーの kid を公開鍵から作るので、署名に使う枠の公開鍵も読む
    const active = keys.filter(({ slot }) => slot === settings.active_signing_key).map(({ key }) => key.keyArn);
    machineApi.addToRolePolicy(new PolicyStatement({ actions: ["kms:Sign", "kms:GetPublicKey"], resources: active }));
  }

  // HTTP API の既定のステージの経路ごとの設定に、経路のスロットルを書く。前に書いた経路の設定は残す。
  // 経路のキーは . を含むので、addPropertyOverride の点で区切るパスを使わず、値をまとめて代入する
  private throttleRoutes(api: HttpApi, routeKeys: readonly string[], limit: { rate: number; burst: number }): void {
    const stage = api.defaultStage?.node.defaultChild as CfnStage | undefined;
    if (!stage) throw new Error("API に既定のステージが無い");
    stage.routeSettings = {
      ...(stage.routeSettings as Record<string, unknown> | undefined),
      ...Object.fromEntries(routeKeys.map((key) => [key, { ThrottlingRateLimit: limit.rate, ThrottlingBurstLimit: limit.burst }])),
    };
  }
}
