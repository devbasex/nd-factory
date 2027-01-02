import { createHash } from "node:crypto";
import { runtimeContainerFileName, runtimeFileName } from "@nd-factory/contracts/runtime-channel";
import type { Settings } from "@nd-factory/contracts/settings";
import { App, CfnResource, Stack, Tags } from "aws-cdk-lib";
import { Construct, type IConstruct } from "constructs";

// 資源の名前・秘密の器の名前・タグの作り方。名前とタグを設定の接頭辞と環境から作り、
// ほかのサービスや旧い側の資源と費用を分けて読めるようにする

export type Naming = Pick<Settings, "prefix" | "environment">;

export type StackKey = "app" | "pipeline";

// スタックの並びの正本。確認の値もこの順に並べる
export const STACK_KEYS: readonly StackKey[] = ["app", "pipeline"];

// 費用を分けて読むタグのキー。値は接頭辞と環境の名前
export const TAG_KEYS = ["app-prefix", "app-env"] as const;

const USE_SHAPE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function checkUse(use: string): void {
  if (!USE_SHAPE.test(use)) throw new Error(`資源の用途は小文字の英数字とハイフンにする: ${JSON.stringify(use)}`);
}

// 設置の名前の頭。資源の名前の頭（prefix-environment）と秘密の器の名前の頭（prefix/environment）
export function installationPrefixes(s: Naming): { resource: string; secret: string } {
  return { resource: `${s.prefix}-${s.environment}`, secret: `${s.prefix}/${s.environment}` };
}

export function resourceName(s: Naming, use: string): string {
  checkUse(use);
  return `${s.prefix}-${s.environment}-${use}`;
}

export function secretName(s: Naming, use: string): string {
  checkUse(use);
  return `${s.prefix}/${s.environment}/${use}`;
}

// 運用する環境の設定のファイルの正本を置く SSM のパラメーター
export function settingsParameterName(s: Naming): string {
  return `/${secretName(s, "settings")}`;
}

// 商用利用の開始を宣言した記録を置く SSM のパラメーター。反映の直前の検査が有無を読む
export function launchDeclaredParameterName(s: Naming): string {
  return `/${secretName(s, "launch-declared")}`;
}

export function stackName(s: Naming, key: StackKey): string {
  return resourceName(s, key);
}

export function applyTags(scope: IConstruct, s: Naming): void {
  const [prefixKey, envKey] = TAG_KEYS;
  Tags.of(scope).add(prefixKey, s.prefix);
  Tags.of(scope).add(envKey, s.environment);
}

// アプリのスタックが名前を付ける資源。設置のコマンドもここから名前を出す
export type AppResourceNames = ReturnType<typeof appResourceNames>;

export function appResourceNames(s: Naming) {
  return {
    userPool: resourceName(s, "users"),
    loginDomain: resourceName(s, "login"),
    webClient: resourceName(s, "web"),
    webOriginAccess: resourceName(s, "web"),
    distributionComment: resourceName(s, "web"),
    webRewriteFunction: resourceName(s, "web-rewrite"),
    webMarkFunction: resourceName(s, "web-mark"),
    // API の起点の関数（apps/api/src/entries/api-fn.ts）
    apiFunction: resourceName(s, "api-fn"),
    api: resourceName(s, "api"),
    googleSecret: secretName(s, "google-oauth"),
    githubSecret: secretName(s, "github-oauth"),
    // リポジトリの GitHub App の client secret と秘密鍵の器
    githubAppClientSecret: secretName(s, "github-app-client-secret"),
    githubAppPrivateKey: secretName(s, "github-app-private-key"),
    githubIdpFunction: resourceName(s, "github-idp"),
    // クラウドの 1 時間の証明の発行者の公開の端点の関数（apps/api/src/entries/cloud-oidc-fn.ts）
    cloudOidcFunction: resourceName(s, "cloud-oidc"),
    // 通知を送る関数・Web Push の VAPID の秘密鍵の器・通知先の値を置く器の名前の頭（器は api-fn が通知先ごとに作る）
    notifyFunction: resourceName(s, "notify-fn"),
    // まとめて受け取る通知先へ、待たせた通知を送る関数とスケジュール
    notifyDigestFunction: resourceName(s, "notify-digest"),
    notifyDigestSchedule: resourceName(s, "notify-digest"),
    webPushPrivateKey: secretName(s, "web-push-private-key"),
    notifySecretPrefix: secretName(s, "notify"),
    // 手元のマシンと手元の会話（#399）。エンドポイント machine の関数・WebSocket の API と関数・定期ジョブの関数とスケジュール
    machineApiFunction: resourceName(s, "machine-api"),
    // PC から転送の値を受ける関数（#1505）。暗号化だけができ、経路は値の受け取りだけ
    secretIntakeFunction: resourceName(s, "secret-intake"),
    secretViewFunction: resourceName(s, "secret-view"),
    machineSocketApi: resourceName(s, "machine-socket"),
    machineSocketFunction: resourceName(s, "machine-socket"),
    // WebSocket API のステージ。URL の末尾になる。API の ID は CloudFormation が付けて名前で限れないので、アプリ専用の bootstrap の
    // 権限の境界は、このステージの名前で接続の管理の ARN を限る。設置ごとに名前を分け、別の設置の接続を境界の外に置く
    machineSocketStage: resourceName(s, "ws"),
    // セッションのエディター（#681）。中継の WebSocket の API と関数・チケットの表。
    // 中継のステージの名前は machineSocketStage と同じにし、権限の境界の接続の管理の許可に収める
    editorRelayApi: resourceName(s, "editor-relay"),
    editorRelayFunction: resourceName(s, "editor-relay"),
    editorTable: resourceName(s, "editor-tickets"),
    localPurgeFunction: resourceName(s, "local-purge"),
    localPurgeSchedule: resourceName(s, "local-purge"),
    // コネクタの中継の関数と、残せない接続を消すスケジュール（docs/nd-factory/connectors.md）
    connectorFunction: resourceName(s, "connector-fn"),
    connectorPurgeSchedule: resourceName(s, "connector-purge"),
    // ログインの型のコネクタの手順を行うブラウザーの関数（connector-browser.ts）。設定の connector_browser が true のときだけある
    connectorBrowserFunction: resourceName(s, "connector-browser"),
    // 行の版を上げるときの表の移しと版の数えの関数（docs/nd-factory/detail/database.md の「行の版を上げる」）
    migrateFunction: resourceName(s, "row-migrate"),
    // 導入の時の移行を自動で流すスケジュール（docs/nd-factory/detail/saas-admin.md の「導入の時の移行」）
    saasMigrateSchedule: resourceName(s, "saas-migrate"),
    censusFunction: resourceName(s, "row-census"),
    // 機能の使われ方を数える関数とスケジュール（docs/nd-factory/feature-usage.md）
    featureUsageFunction: resourceName(s, "feature-usage"),
    featureUsageSchedule: resourceName(s, "feature-usage"),
    // フロントの置き場の古い版のファイルを消す関数とスケジュール（docs/nd-factory/detail/app-stack.md の「フロントの古い版のファイルを消す」）
    webPurgeFunction: resourceName(s, "web-purge"),
    webPurgeSchedule: resourceName(s, "web-purge"),
    // MCP Registry を取得する関数（docs/nd-factory/plugin-catalog.md の「MCP Registry の写し」）
    registryFetchFunction: resourceName(s, "registry-fetch"),
    opsTopic: resourceName(s, "ops"),
    budget: resourceName(s, "budget"),
  };
}

// Lambda の関数でない（CloudFront の関数）名前のキー
const CLOUDFRONT_FUNCTION_KEYS: readonly string[] = ["webRewriteFunction", "webMarkFunction"] satisfies (keyof AppResourceNames)[];

// 構造化したログを出すアプリの Lambda の関数。ロググループの名前は関数と同じ（log-groups.ts）
export function appFunctionNames(s: Naming & Pick<Settings, "connector_browser">): string[] {
  const absent: readonly string[] = [...CLOUDFRONT_FUNCTION_KEYS, ...(s.connector_browser ? [] : ["connectorBrowserFunction" satisfies keyof AppResourceNames])];
  return Object.entries(appResourceNames(s)).flatMap(([key, name]) => (key.endsWith("Function") && !absent.includes(key) ? [name] : []));
}

// db-users の表の構成の ID。#86 が作った。変えると表が作り直され、利用者のログインの結び付けを失う
export const USERS_TABLE_CONSTRUCT_ID = "DbUsers";

// db-users の表の論理 ID と名前。反映の前の検査（deploy-guard.ts の recreatedUsersTables）が、反映済みのテンプレートの
// db-users を探すのに使う。論理 ID は、アプリのスタックの直下の DbUsers（サービスの表の部品）の中の Table/Resource の
// 位置から、CDK と同じ作り方で作る。部品と食い違えば naming.test.ts が落とす。
// 合成の最中（CDK_OUTDIR がある）に App を作ると、終わりに同じ出力先へこのスタックだけを合成し直し、
// 本物の合成の結果を上書きする。計算のためだけの App なので autoSynth を切る
export function usersTableIdentity(s: Naming): { logicalId: string; tableName: string } {
  const stack = new Stack(new App({ autoSynth: false }), "naming");
  const part = new Construct(new Construct(stack, USERS_TABLE_CONSTRUCT_ID), "Table");
  const table = new CfnResource(part, "Resource", { type: "AWS::DynamoDB::GlobalTable" });
  return { logicalId: stack.resolve(table.logicalId) as string, tableName: resourceName(s, "db-users") };
}

// 反映のパイプラインのスタックが名前を付ける資源
export function pipelineResourceNames(s: Naming) {
  return {
    connection: resourceName(s, "github"),
    pipeline: resourceName(s, "pipeline"),
    prepareProject: resourceName(s, "prepare"),
    deployProject: resourceName(s, "deploy"),
    // セッションのイメージの段のプロジェクト（組み立てが要るかを見る Check と、CPU ごとの組み立てと、まとめて置く Publish と、反映の後に古いイメージを消す Prune）
    imageProjects: { check: resourceName(s, "image-check"), arm64: resourceName(s, "image-arm64"), amd64: resourceName(s, "image-amd64"), publish: resourceName(s, "image-publish"), prune: resourceName(s, "image-prune") },
    // ブラウザーの関数のイメージを組み立てて置くプロジェクト
    browserImageProject: resourceName(s, "browser-image"),
    notifyTopic: resourceName(s, "notify"),
    failedRule: resourceName(s, "pipeline-failed"),
    // 失敗が続いたときに「反映が止まっている」を送る関数（deploy-stall.ts）
    stalledFunction: resourceName(s, "pipeline-stalled"),
    // まとめの入口を開け閉めする関数と、それを起こす 2 つの規則（deploy-gate.ts）
    gateFunction: resourceName(s, "pipeline-gate"),
    gateTickRule: resourceName(s, "pipeline-gate-tick"),
    gateStartedRule: resourceName(s, "pipeline-gate-started"),
    settingsParameter: settingsParameterName(s),
    checkRole: resourceName(s, "check"),
    // 診断の関数・そのロググループ・回数の表（diagnosis-function.ts）。アプリの反映のロールが触れる名前（<prefix>-<environment>- で始まる）から外す
    diagnosis: `${s.prefix}_${s.environment}_check-read`,
  };
}

// 反映のパイプラインがアプリのスタックを反映する bootstrap の qualifier。設置ごとに分け、
// 同じアカウントとリージョンの別の設置のスタックを書き換えられないようにする。CDK の上限の 10 文字に収める
export function appQualifier(s: Naming): string {
  return `nd${createHash("sha256").update(`${s.prefix}/${s.environment}`).digest("hex").slice(0, 8)}`;
}

// アプリ専用の bootstrap のスタックと、そのテンプレートが作る管理ポリシーの名前
export function appBootstrapNames(s: Naming) {
  return {
    stack: resourceName(s, "bootstrap"),
    executionPolicy: resourceName(s, "app-cfn-exec"),
    // 2 つ目の実行の管理ポリシー（手元のオーガナイザーの資源）。1 つでは管理ポリシーの上限に収まらない
    localExecutionPolicy: resourceName(s, "app-cfn-exec-local"),
    boundaryPolicy: resourceName(s, "app-boundary"),
  };
}

// アプリ専用の管理ポリシーと、アセットのバケットの ARN
export function appBootstrapArns(t: { partition: string; account: string; region: string }, s: Naming) {
  const names = appBootstrapNames(s);
  const policy = (name: string) => `arn:${t.partition}:iam::${t.account}:policy/${name}`;
  return {
    assetsBucket: `arn:${t.partition}:s3:::cdk-${appQualifier(s)}-assets-${t.account}-${t.region}`,
    executionPolicy: policy(names.executionPolicy),
    localExecutionPolicy: policy(names.localExecutionPolicy),
    boundaryPolicy: policy(names.boundaryPolicy),
  };
}

// アプリ専用の bootstrap が作る、コンテナのイメージの置き場（ECR）の名前。CDK の標準のテンプレートが付ける
export function imageRepositoryName(t: { account: string; region: string }, s: Naming): string {
  return `cdk-${appQualifier(s)}-container-assets-${t.account}-${t.region}`;
}

// 反映のプロジェクトのロールの固定の名前。bootstrap の信頼ポリシーが、パイプラインより先に名前を書けるようにする
export function deployRoleName(s: Naming, region: string): string {
  return `${resourceName(s, "deploy")}-${region}`;
}

// CDK の bootstrap のロールの ARN
export function cdkRoleArn(
  t: { partition: string; account: string; region: string },
  qualifier: string,
  kind: string,
): string {
  return `arn:${t.partition}:iam::${t.account}:role/cdk-${qualifier}-${kind}-role-${t.account}-${t.region}`;
}

// 配布物の置き場の名前（フロントの配信のバケットの下）。名前に SHA-256 の先頭 12 字を入れ、版ごとに URL を分ける。
// 事前条件: sha256Hex は 12 字以上の 16 進
function downloadName(stem: string, extension: string, sha256Hex: string): string {
  if (!/^[0-9a-f]{12,}$/.test(sha256Hex)) throw new Error("SHA-256 は 16 進の文字列にする");
  return `downloads/${stem}-${sha256Hex.slice(0, 12)}.${extension}`;
}

// nd ランタイムの配布物
export const ndRuntimeDownloadName = (sha256Hex: string): string => `downloads/${runtimeFileName(sha256Hex)}`;

// nd ランタイムのコンテナの部分の配布物（#1765）。nd ランタイムの本体が、署名したマニフェストの SHA-256 から同じ名前を作る
export const ndRuntimeContainerDownloadName = (sha256Hex: string): string => `downloads/${runtimeContainerFileName(sha256Hex)}`;

// 登録のコマンドが取るスクリプト nd-setup.sh（#1718）
export const ndSetupDownloadName = (sha256Hex: string): string => downloadName("nd-setup", "sh", sha256Hex);

// 利用者プールのドメインの URL。フロントの設定の値の authority と、Google に登録する戻り先の元になる
export function loginDomainUrl(s: Naming, region: string): string {
  return `https://${appResourceNames(s).loginDomain}.auth.${region}.amazoncognito.com`;
}

// 利用者プールが IdP から戻りを受ける URL。IdP の側（Google のクライアントと GitHub の OAuth App）に戻り先として登録する
export function idpResponseUrl(s: Naming, region: string): string {
  return `${loginDomainUrl(s, region)}/oauth2/idpresponse`;
}

// Google のクライアントに登録する戻り先の URL
export function googleRedirectUri(s: Naming, region: string): string {
  return idpResponseUrl(s, region);
}
