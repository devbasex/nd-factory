import { API_ENV_NAMES } from "../../src/api-env.ts";
import { SERVED_TABLE_PURPOSES } from "../../src/tables.ts";

// マシンの API の関数が読む環境変数（#943）。infra のテストがスタックの渡す名前と、apps/api のテストが起点の読む名前と照らす。
// 環境変数を読むコードを足したら、ここのどれかへ分ける。分けないと apps/api のテストが落ち、required に足してスタックで渡し忘れると infra のテストが落ちる

/** 無いと機能が欠ける。スタックは、どの設置でも渡す */
const required: readonly string[] = [
  ...SERVED_TABLE_PURPOSES.map((purpose) => `${purpose.toUpperCase()}_TABLE`),
  "API_URL",
  "LOCAL_MAX_MACHINES_PER_USER",
  "LOCAL_MAX_REQUESTS_PER_MINUTE",
  "LOCAL_MAX_STORED_BYTES",
  "MACHINE_SOCKET_ENDPOINT",
  "MACHINE_SOCKET_URL",
  "ND_RUNTIME_DOWNLOAD_URL",
  "ND_RUNTIME_MIN_VERSION",
  "ND_RUNTIME_SHA256",
  // 登録のコマンドが取るスクリプト nd-setup.sh（#1718）
  "ND_SETUP_URL",
  "ND_SETUP_SHA256",
  API_ENV_NAMES.inputImagesBucket,
  API_ENV_NAMES.sessionCarriesBucket,
  API_ENV_NAMES.secretsKeyId,
  API_ENV_NAMES.webOrigin,
  // セッションのエディターの中継（#681）。nd ランタイムへチケットを渡し、切る
  API_ENV_NAMES.editorTable,
  API_ENV_NAMES.editorRelayUrl,
  API_ENV_NAMES.editorRelayEndpoint,
  // コネクタの証明に添える中継の宛先（#2414）
  API_ENV_NAMES.connectorRelayUrl,
  // 人の確定の段階。スタックは設定から決めてアプリの Node の関数の全部へ渡す
  API_ENV_NAMES.confirmationStage,
];

/** 設定か反映の経路によって渡す。無いことが正しい設置がある */
const optional: readonly string[] = [
  // 今の stable が読めるデータの形の番号の上限（#3663）。反映のパイプラインのある設置でだけ渡す
  API_ENV_NAMES.stableDataReadsTo,
  // dev のチャンネルの指し先（#3496）。同じく反映のパイプラインのある設置でだけ渡す
  API_ENV_NAMES.releaseChannelDev,
  "ND_RUNTIME_RELEASE", "RESPONSE_KEY_ARN", "RESPONSE_KEY_CHAIN", API_ENV_NAMES.responseChainBucket, "CLOUD_ACTIVE_SIGNING_KEY", "CLOUD_OIDC_ISSUER", "CLOUD_SIGNING_KEYS", API_ENV_NAMES.serviceVersion,
  // GitHub App（#3158）。設定した設置でだけ渡す
  API_ENV_NAMES.githubAppId,
  API_ENV_NAMES.githubAppClientId,
  API_ENV_NAMES.githubAppSlug,
  API_ENV_NAMES.githubAppClientSecretId,
  API_ENV_NAMES.githubAppPrivateKeyId,
];

/** スタックは渡すが、起点がまだ読まない。読むコードを足すときに required へ移す（移さないと apps/api のテストが落ちる） */
const unread: readonly string[] = [];

/** 同じ起点を使う api-fn の操作だけが使う。マシンの API の関数には渡さない。AWS_REGION は Lambda が入れる */
const userOnly: readonly string[] = [
  "AWS_REGION",
  "LOGIN_PROMPTS",
  API_ENV_NAMES.userPoolId,
  API_ENV_NAMES.appClientId,
  API_ENV_NAMES.authorizeUrl,
  API_ENV_NAMES.tokenUrl,
  API_ENV_NAMES.idpNames,
  API_ENV_NAMES.enabledIdps,
  API_ENV_NAMES.servedEndpoint,
  API_ENV_NAMES.notifySecretPrefix,
  API_ENV_NAMES.vapidPublicKey,
  API_ENV_NAMES.vapidPrivateKeyId,
  // SaaS 管理ページに出す環境の種類（#1752）
  API_ENV_NAMES.environmentKind,
  // コネクタの接続の操作。受け取った token の暗号化と、切断の依頼（#3319）
  API_ENV_NAMES.connectorsKeyId,
  API_ENV_NAMES.connectorFunctionName,
  // プラグインの検索の元の写しの置き場（#2963）
  API_ENV_NAMES.pluginCatalogBucket,
  API_ENV_NAMES.registryFetchFunctionName,
];

export const MACHINE_API_ENV = { required, optional, unread, userOnly };
