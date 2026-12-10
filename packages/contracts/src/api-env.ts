// api-fn の環境変数の名前の正本。アプリのスタック（infra/lib/app-stack.ts）が設定し、API の起点
// （apps/api/src/entries/api-fn.ts の defaultApiDeps）が読む。どちらも文字列を直に書かず、ここを参照する。
// 表の名前の環境変数は、infra のサービスの表の部品（TABLE_ENV_NAMES）が持つ
export const API_ENV_NAMES = Object.freeze({
  userPoolId: "COGNITO_USER_POOL_ID",
  appClientId: "COGNITO_APP_CLIENT_ID",
  authorizeUrl: "COGNITO_AUTHORIZE_URL",
  tokenUrl: "COGNITO_TOKEN_URL",
  webOrigin: "WEB_ORIGIN",
  idpNames: "IDP_NAMES",
  enabledIdps: "ENABLED_IDPS",
} as const);
