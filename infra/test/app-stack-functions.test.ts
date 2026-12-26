import type { Settings } from "@nd-factory/contracts/settings";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.ts";
import { BASE_SETTINGS, TEST_ENV, newApp, resources, tempNdRuntimeBundle, tempWebDist, withClientId } from "./support.ts";

// スタックの名前を持つ Lambda の形を固定する（#644 の現状固定テスト）。関数を作る処理をまとめても、
// 論理 ID・名前・起点の関数・実行環境・メモリ・タイムアウト・環境変数の名前が変わらないことを確かめる

// すべての関数を作る設定（GitHub のサインインの仲介・リポジトリの GitHub App・Web Push の公開鍵・クラウドの 1 時間の証明を持つ）
const FULL_SETTINGS: Settings = {
  ...BASE_SETTINGS,
  login: { ...withClientId(BASE_SETTINGS).login, github: { client_id: "acme-github-client", signing_keys: ["a"], active_signing_key: "a" } },
  github_app: { app: { id: 1234, client_id: "example-app-client", slug: "acme-app" } },
  web_push: { public_key: `B${"a".repeat(86)}` },
  cloud_federation: { signing_keys: ["k1"], active_signing_key: "k1" },
};

type FunctionShape = { name: unknown; handler: unknown; runtime: unknown; architectures: unknown; memory: unknown; timeout: unknown; env: string[] };

function functionShapes(template: Template): Record<string, FunctionShape> {
  return Object.fromEntries(
    Object.entries(resources(template))
      .filter(([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties?.["FunctionName"] !== undefined)
      .map(([id, r]) => {
        const p = r.Properties ?? {};
        const vars = (p["Environment"] as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {};
        const shape: FunctionShape = {
          name: p["FunctionName"],
          handler: p["Handler"],
          runtime: p["Runtime"],
          architectures: p["Architectures"],
          memory: p["MemorySize"],
          timeout: p["Timeout"],
          env: Object.keys(vars).sort(),
        };
        return [id, shape];
      }),
  );
}

// 手元のマシンの関数が名前だけを受ける表と、量の上限と最小の版
const TABLES = ["AUDIT_TABLE", "DECISIONS_TABLE", "EVENTS_TABLE", "IDEMPOTENCY_TABLE", "LOCAL_TABLE", "NOTICES_TABLE", "PROJECTS_TABLE", "SPRINTS_TABLE", "TEAMS_TABLE", "USERS_TABLE"];
const LIMITS = ["LOCAL_MAX_MACHINES_PER_USER", "LOCAL_MAX_REQUESTS_PER_MINUTE", "LOCAL_MAX_STORED_BYTES", "ND_RUNTIME_MIN_VERSION"];
const DOWNLOAD = ["ND_RUNTIME_DOWNLOAD_URL", "ND_RUNTIME_SHA256", "ND_SETUP_URL", "ND_SETUP_SHA256"];

// どの関数も人の確定の段階を受ける（app-stack.ts の setConfirmationStage）
const STAGE = "ND_CONFIRMATION_STAGE";

const expected = (name: string, timeout: number, env: string[], memory = 256): FunctionShape => ({
  name,
  handler: "index.handler",
  runtime: "nodejs24.x",
  architectures: ["arm64"],
  memory,
  timeout,
  env: [...new Set([...env, STAGE])].sort(),
});

const GITHUB_APP = ["GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET_ID", "GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY_ID", "GITHUB_APP_SLUG"];

const EXPECTED: Record<string, FunctionShape> = {
  ApiFunctionCE271BD4: expected("acme-test-api-fn", 10, [
    ...TABLES,
    ...LIMITS,
    ...DOWNLOAD,
    "API_URL",
    "CLOUD_OIDC_ISSUER",
    "COGNITO_APP_CLIENT_ID",
    "COGNITO_AUTHORIZE_URL",
    "COGNITO_TOKEN_URL",
    "COGNITO_USER_POOL_ID",
    "EDITOR_RELAY_ENDPOINT",
    "EDITOR_RELAY_URL",
    "EDITOR_TABLE",
    "ENABLED_IDPS",
    ...GITHUB_APP,
    "IDP_NAMES",
    "INPUT_IMAGES_BUCKET",
    "MACHINE_SOCKET_ENDPOINT",
    "NOTIFY_SECRET_PREFIX",
    "SAAS_TABLE",
    "SECRETS_KEY_ID",
    "SECRETS_TABLE",
    "SESSION_CARRIES_BUCKET",
    "VAPID_PRIVATE_KEY_ID",
    "VAPID_PUBLIC_KEY",
    "WEB_ORIGIN",
  ], 512),
  NotifyFunction0D8C391B: expected("acme-test-notify-fn", 60, ["DECISIONS_TABLE", ...GITHUB_APP, "LOCAL_TABLE", "NOTICES_TABLE", "PROJECTS_TABLE", "SAAS_TABLE", "TEAMS_TABLE", "USERS_TABLE", "VAPID_PRIVATE_KEY_ID", "VAPID_PUBLIC_KEY", "WEB_ORIGIN"]),
  NotifyDigestFunction34A5ACB7: expected("acme-test-notify-digest", 240, ["DECISIONS_TABLE", ...GITHUB_APP, "LOCAL_TABLE", "NOTICES_TABLE", "PROJECTS_TABLE", "SAAS_TABLE", "TEAMS_TABLE", "USERS_TABLE", "VAPID_PRIVATE_KEY_ID", "VAPID_PUBLIC_KEY", "WEB_ORIGIN"]),
  GithubIdpFunctionD4C889E3: expected("acme-test-github-idp", 35, ["GITHUB_ACTIVE_SIGNING_KEY", "GITHUB_CLIENT_ID", "GITHUB_IDP_ISSUER", "GITHUB_IDP_REDIRECT_URI", "GITHUB_SIGNING_KEYS", "USERS_TABLE"]),
  CloudOidcFunction14EE2B46: expected("acme-test-cloud-oidc", 10, ["CLOUD_OIDC_ISSUER", "CLOUD_SIGNING_KEYS"]),
  MachineApiFunctionB4726929: expected("acme-test-machine-api", 10, [...TABLES, ...LIMITS, ...DOWNLOAD, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE", "API_URL", "CLOUD_ACTIVE_SIGNING_KEY", "CLOUD_OIDC_ISSUER", "CLOUD_SIGNING_KEYS", "EDITOR_RELAY_ENDPOINT", "EDITOR_RELAY_URL", "EDITOR_TABLE", "INPUT_IMAGES_BUCKET", "MACHINE_SOCKET_ENDPOINT", "MACHINE_SOCKET_URL", "SECRETS_KEY_ID", "SESSION_CARRIES_BUCKET", "WEB_ORIGIN"]),
  // PC から転送の値を受ける関数（#1505）。マシンの要求の照合と登録に要るものだけを受ける
  SecretIntakeFunctionBA56D1DA: expected("acme-test-secret-intake", 10, [...TABLES, ...LIMITS, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE", "API_URL", "SECRETS_KEY_ID", "WEB_ORIGIN"]),
  MachineSocketFunction115FE0ED: expected("acme-test-machine-socket", 10, [...TABLES, ...LIMITS, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE"]),
  // セッションのエディターの中継（#681）。チケットの表とフロントのオリジンだけを受ける
  EditorRelayFunction4FA7E35B: expected("acme-test-editor-relay", 10, ["EDITOR_TABLE", "WEB_ORIGIN"]),
  LocalPurgeFunction959F0E6D: expected("acme-test-local-purge", 300, [...TABLES, ...LIMITS, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE", "MACHINE_SOCKET_ENDPOINT", "EDITOR_RELAY_ENDPOINT", "EDITOR_RELAY_URL", "EDITOR_TABLE", "SESSION_CARRIES_BUCKET"]),
  // コネクタの中継（#2572）。証明の確かめと中継に要る表の名前・コネクタの鍵・フロントの URL だけを受ける
  ConnectorFunction81859938: expected("acme-test-connector-fn", 300, ["AUDIT_TABLE", "CONNECTORS_KEY_ID", "CONNECTORS_TABLE", "LOCAL_TABLE", "PROJECTS_TABLE", "SAAS_TABLE", "TEAMS_TABLE", "USERS_TABLE", "WEB_ORIGIN"], 512),
  // 行の版を上げるときの表の移しと版の数え（#88）。表の名前だけを受ける
  MigrateFunction86058513: expected("acme-test-row-migrate", 900, [...TABLES, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE"]),
  CensusFunction43817360: expected("acme-test-row-census", 900, [...TABLES, "CONNECTORS_TABLE", "SAAS_TABLE", "SECRETS_TABLE", "USAGE_TABLE"]),
  FeatureUsageFunction0342B6D6: expected("acme-test-feature-usage", 900, ["AUDIT_TABLE", "PROJECTS_TABLE", "SAAS_TABLE", "USERS_TABLE"], 1024),
  // フロントの置き場の古い版のファイルを消す（#2710）
  WebPurgeFunction63670240: expected("acme-test-web-purge", 300, ["WEB_BUCKET"]),
  DbPrepFunctionB84944D3: expected("acme-test-db-prep", 300, ["DB_PREP_ADMIN_SECRET_ARN", "DB_PREP_CLUSTER_ARN", "DB_PREP_SECRET_PREFIX"]),
};

describe("AppStack の名前を持つ Lambda の形（#644 の現状固定）", () => {
  let shapes: Record<string, FunctionShape>;
  beforeAll(() => {
    const stack = new AppStack(newApp(), "acme-test-app", { env: TEST_ENV, settings: FULL_SETTINGS, webDistPath: tempWebDist(), ndRuntimeBundlePath: tempNdRuntimeBundle() });
    shapes = functionShapes(Template.fromStack(stack));
  });

  it("関数の論理 ID と、名前・起点の関数・実行環境・メモリ・タイムアウト・環境変数の名前が前と同じ", () => {
    expect(shapes).toEqual(EXPECTED);
  });
});
