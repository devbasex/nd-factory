// api-fn の環境変数の名前の正本。アプリのスタック（infra/lib/app-stack.ts）が設定し、API の起点
// （apps/api/src/entries/api-fn.ts の defaultApiDeps）が読む。どちらも文字列を直に書かず、ここを参照する。
// 表の名前の環境変数は、infra のサービスの表の部品（TABLE_ENV_NAMES）が持つ
export const API_ENV_NAMES = Object.freeze({
  userPoolId: "COGNITO_USER_POOL_ID",
  appClientId: "COGNITO_APP_CLIENT_ID",
  authorizeUrl: "COGNITO_AUTHORIZE_URL",
  tokenUrl: "COGNITO_TOKEN_URL",
  // フロントの URL。マシンの API の関数（共有文書の置き場）と、通知を送る関数も読む
  webOrigin: "WEB_ORIGIN",
  idpNames: "IDP_NAMES",
  enabledIdps: "ENABLED_IDPS",
  // GitHub App（設定の github_app.app を書いた設置だけが持つ）。秘密の値は渡さず、器の ARN だけを渡す
  githubAppId: "GITHUB_APP_ID",
  githubAppClientId: "GITHUB_APP_CLIENT_ID",
  githubAppSlug: "GITHUB_APP_SLUG",
  githubAppClientSecretId: "GITHUB_APP_CLIENT_SECRET_ID",
  githubAppPrivateKeyId: "GITHUB_APP_PRIVATE_KEY_ID",
  // 通知先の宛先の値を置く秘密の器の名前の頭。通知を送る関数も読む
  notifySecretPrefix: "NOTIFY_SECRET_PREFIX",
  // VAPID の公開鍵と、秘密鍵の器の ARN（設定の web_push.public_key を書いた設置だけが持つ）。通知を送る関数も読む
  vapidPublicKey: "VAPID_PUBLIC_KEY",
  vapidPrivateKeyId: "VAPID_PRIVATE_KEY_ID",
  // シークレットの値を暗号化する KMS の鍵の ID
  secretsKeyId: "SECRETS_KEY_ID",
  // コネクタの相手の token を暗号化する KMS の鍵の ID。コネクタの中継の関数と api-fn が読む（api-fn は暗号化だけができる）
  connectorsKeyId: "CONNECTORS_KEY_ID",
  // コネクタの中継の関数の名前。api-fn だけが読み、切断のときに呼ぶ
  connectorFunctionName: "CONNECTOR_FUNCTION_NAME",
  // ログインの型のコネクタが使う、ブラウザーの関数の名前。コネクタの中継の関数だけが読む。無ければ、ログインの型は使えない
  connectorBrowserFunctionName: "CONNECTOR_BROWSER_FUNCTION_NAME",
  // コネクタの中継の関数の URL。マシンの API の関数だけが読み、コネクタの証明に添えて nd ランタイムへ渡す
  connectorRelayUrl: "CONNECTOR_RELAY_URL",
  // 会話の文に添える画像の一時置き場のバケットの名前。マシンの API の関数も読む
  inputImagesBucket: "INPUT_IMAGES_BUCKET",
  // 再開用のコピーの置き場のバケットの名前（docs/nd-factory/session-move.md の「置き場と消える時」）。api-fn・マシンの API の関数・定期ジョブの関数が読む
  sessionCarriesBucket: "SESSION_CARRIES_BUCKET",
  // プラグインの検索の元の写しの置き場のバケットの名前（docs/nd-factory/plugin-catalog.md）。api-fn と、MCP Registry を取得する関数が読む
  pluginCatalogBucket: "PLUGIN_CATALOG_BUCKET",
  // MCP Registry を取得する関数の名前。api-fn だけが読み、写しが古いときに起こす
  registryFetchFunctionName: "REGISTRY_FETCH_FUNCTION_NAME",
  // 配布キーの切り替えの宣言を置くバケットの名前（反映のパイプラインがある設置だけが持つ）。マシンの API の関数だけが読む。
  // 置く所は RESPONSE_CHAIN_OBJECT_KEY（docs/nd-factory/detail/machine-security.md の「配布キーを替える」）
  responseChainBucket: "RESPONSE_CHAIN_BUCKET",
  // フロントの置き場のバケットの名前。古い版のファイルを消す関数だけが読む
  webBucket: "WEB_BUCKET",
  // サービスのバージョンとコミットの番号。応答のヘッダで返す
  serviceVersion: "SERVICE_VERSION",
  // この関数が外から受けるエンドポイント（user）。同じ起点を使う関数のうち api-fn だけが持ち、ほかのエンドポイントの操作と、操作の表に無いパスを断る。
  // ほかの関数は、受ける操作だけを API Gateway の経路でつなぐので持たない
  servedEndpoint: "SERVED_ENDPOINT",
  // セッションのエディターの接続チケットの表の名前。中継の関数・api-fn・マシンの API の関数・定期ジョブの関数が読む
  editorTable: "EDITOR_TABLE",
  // 中継の WebSocket の URL（wss://）と、接続の管理の端点（https://）。中継の関数は要求から組むので持たない
  editorRelayUrl: "EDITOR_RELAY_URL",
  editorRelayEndpoint: "EDITOR_RELAY_ENDPOINT",
  // 人の確定の段階（ai か human）。アプリのスタックが設定から決めて入れ、反映の直前の検査（infra/lib/assembly-check.ts）が同じ名前で照らす。
  // 無いか値が違えば human とみなす（docs/nd-factory/detail/api.md の「人の確定の段階」）
  confirmationStage: "ND_CONFIRMATION_STAGE",
  // 環境の種類（設定のファイルの environment_kind を書いた設置だけが持つ）。SaaS 管理ページに出す
  environmentKind: "ND_ENVIRONMENT_KIND",
  // 今の stable が読めるデータの形の番号の上限（Release Manifest の data.reads.to）。反映のパイプラインがある設置だけが持ち、stable が無い間は空。
  // packages/core/src/stable-reads.ts が読む
  stableDataReadsTo: "STABLE_DATA_READS_TO",
  // dev のチャンネルの指し先（<通し番号>,<その nd ランタイムの版>）。反映のパイプラインがある設置だけが持ち、指し先が無い間は「,」だけ
  releaseChannelDev: "RELEASE_CHANNEL_DEV",
} as const);

// 動いている API のバージョンだけを返す、認証の無い GET の経路。中身は持たず、応答のヘッダー nd-service-version で返す。
// NDF の設定 verify.arrival（.ndf/settings.json）が、変更が検証環境に届いたかを見るために読む
export const SERVICE_VERSION_PATH = "/version";

// 応答キーの証明と配布キーの切り替えの宣言（パラメーター ResponseKeyChain の値そのもの）を、アプリのスタックが置くオブジェクトのキー。
// マシンの API の関数は、ここから宣言を読む。宣言は公開してよい（公開鍵のフィンガープリントと署名だけ）ので、配信の /downloads/ の下に置く
export const RESPONSE_CHAIN_OBJECT_KEY = "downloads/nd-response-chain.txt";

// Google の hd（アカウントの会社のドメイン）を写す、利用者プールの独自の属性の名前。Cognito では custom: を付けて読み書きする
export const HOSTED_DOMAIN_ATTRIBUTE = "hd";
