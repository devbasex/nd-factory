import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { documentOf } from "@nd-factory/contracts/docs-fragments";
import { defineOperation, isPending, okItem, type OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS, UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
import { DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import mcpToolsData from "../../../packages/contracts/generated/mcp-tools.json" with { type: "json" };
import routesData from "@nd-factory/contracts/generated/routes.json" with { type: "json" };
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import type { ScopeReader } from "@nd-factory/core/authorize";
import { createClock } from "@nd-factory/core/clock";
import { putIfAbsent } from "@nd-factory/core/conditional-write";
import { TABLE_PURPOSES } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps, type Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { apiSettingsOf, cognitoTokenExchange, createApiHandler, createApiScope, defaultApiDeps, tableNamesOf, type ApiDeps } from "../src/entries/api-fn.ts";
import { MACHINE_API_ENV } from "../../../packages/contracts/test/fixtures/machine-env.ts";
import { FakeStore } from "./fake-store.ts";

// DynamoDB と IdP には触れない。表は偽の文書のクライアントの上の createDb、人は偽の Cognito の照らしと偽の対応の行の読み手で決める

const NOW = Date.parse("2026-11-21T03:04:05.000Z");
const USER = "usr_01890a5d-ac96-774b-bcce-000000000001";
const BOUND_AT = "2026-11-21T03:00:00.000Z";
const HUMAN_TOKEN = "eyJhbGciOiJSUzI1NiJ9.e30.c2ln";

// 経路の表にある読む操作（/v1/teams/get）を、要素と結果の形を持つ作り物の定義で振り分ける
const teamsList = defineOperation({
  name: "teams.get",
  features: ["F2"],
  access: "read",
  delegationKind: "read",
  item: z.strictObject({ label: z.string() }),
  result: okItem(z.strictObject({ label: z.string() })),
  owner: "#2",
});

const echo: Handler = async (item) => ({ result: { ok: true, item: { label: (item as { label: string }).label } }, writes: [] });

const openScope: ScopeReader = {
  seatsOf: async () => [],
  projectsOfTeams: async () => [],
  projectOfTarget: async () => ({ kind: "none" }),
  laneOf: async () => [],
  transferTargetOf: async () => null,
  isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true,
};

function setup(handler: Handler = echo) {
  const store = new FakeStore();
  const lines: string[] = [];
  const clock = createClock(() => NOW);
  // Db は振り分けが自分の db を渡す
  const auth: AuthSetup = {
    cognito: async () => ({ ok: true, value: { sub: "acme-sub-1", username: "acme-user", authTime: Date.parse(BOUND_AT) / 1000, originJti: "acme-jti-1" } }),
    webhookSecret: null,
    clock,
    readers: {
      userOfSubject: async () => ({ userId: USER, boundAuthTime: BOUND_AT }),
      sessionRevocation: async () => null,
      cognitoIdentity: async () => null,
      delegation: async () => null,
      machine: async () => null, mission: async () => null, connectedSession: async () => null,
    },
  };
  const deps: ApiDeps = {
    operations: [teamsList],
    handlers: { "teams.get": handler },
    scope: openScope,
    auth,
    db: store.asDb("acme-test-service"),
    clock,
    log: (context) => createLogger(context, (line) => lines.push(line)),
  };
  return { store, lines, deps, handle: createApiHandler(deps) };
}

function event(path: string, body: string | undefined, opts: { base64?: boolean; method?: string; token?: string | null } = {}): APIGatewayProxyEventV2 {
  const token = opts.token === undefined ? HUMAN_TOKEN : opts.token;
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: token === null ? {} : { authorization: `Bearer ${token}` },
    isBase64Encoded: opts.base64 ?? false,
    body: opts.base64 && body !== undefined ? Buffer.from(body).toString("base64") : body,
    requestContext: { requestId: "req-1", http: { method: opts.method ?? "POST" } },
  } as unknown as APIGatewayProxyEventV2;
}

const context = (remainingMs = 10_000): Context => ({ getRemainingTimeInMillis: () => remainingMs }) as unknown as Context;

const structured = (res: unknown) => res as APIGatewayProxyStructuredResultV2;
const bodyOf = (res: unknown) => JSON.parse(structured(res).body ?? "") as unknown;

describe("createApiHandler", () => {
  it("偽の操作とハンドラーで 200 と要素の結果の配列を返し、no-store を付ける", async () => {
    const { handle } = setup();
    const res = structured(await handle(event("/v1/teams/get", '[{"label":"one"},{"label":"two"}]'), context()));
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["cache-control"]).toBe("no-store");
    expect(res.headers?.["content-type"]).toBe("application/json");
    expect(bodyOf(res)).toEqual([
      { ok: true, item: { label: "one" } },
      { ok: true, item: { label: "two" } },
    ]);
  });

  it("base64 の本文を解いて読む", async () => {
    const { handle } = setup();
    const res = structured(await handle(event("/v1/teams/get", '[{"label":"one"}]', { base64: true }), context()));
    expect(res.statusCode).toBe(200);
    expect(bodyOf(res)).toEqual([{ ok: true, item: { label: "one" } }]);
  });

  it("I12: 配列でない本文は 400 body_not_array で、no-store を付ける（受け入れ条件 5）", async () => {
    const { handle } = setup();
    const res = structured(await handle(event("/v1/teams/get", '{"a": 1}'), context()));
    expect(res.statusCode).toBe(400);
    expect(res.headers?.["cache-control"]).toBe("no-store");
    expect(res.headers?.["content-type"]).toBe("application/problem+json");
    expect(bodyOf(res)).toEqual({ type: "about:blank", status: 400, reason: "body_not_array" });
  });

  it("ハンドラーの例外は 503 で、500 を返さない", async () => {
    const { handle } = setup(async () => {
      throw new Error("boom");
    });
    const res = structured(await handle(event("/v1/teams/get", '[{"label":"one"}]'), context()));
    expect(res.statusCode).toBe(503);
    expect(res.headers?.["cache-control"]).toBe("no-store");
  });

  it("関数の残り時間を振り分けへ渡す（予備の時間を下回れば要素を処理せずに 503）", async () => {
    let called = 0;
    const { handle } = setup(async (item, ctx) => {
      called += 1;
      return echo(item, ctx);
    });
    const res = structured(await handle(event("/v1/teams/get", '[{"label":"one"}]'), context(100)));
    expect(res.statusCode).toBe(503);
    expect(called).toBe(0);
  });

  it("表に無い経路は 404 で、要約の記録の行を書く", async () => {
    const { handle, store } = setup();
    const res = structured(await handle(event("/v1/nothing/here", "[]"), context()));
    expect(res.statusCode).toBe(404);
    expect(res.headers?.["cache-control"]).toBe("no-store");
    expect(store.calls).toHaveLength(1);
  });

  it("読めない形の要求でも 500 を返さず 503 にする", async () => {
    const { handle } = setup();
    const broken = { rawPath: "/v1/teams/get", isBase64Encoded: false } as unknown as APIGatewayProxyEventV2;
    const res = structured(await handle(broken, context()));
    expect(res.statusCode).toBe(503);
    expect(res.headers?.["cache-control"]).toBe("no-store");
  });

  it("ログは要求の ID と関数と受け口を文脈に持ち、token と本文の値を出さない", async () => {
    const { handle, lines } = setup();
    await handle(event("/v1/teams/get", '[{"label":"secret-label"}]'), context());
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ request_id: "req-1", fn: "api-fn", endpoint: "user" });
      expect(line).not.toContain(HUMAN_TOKEN);
      expect(line).not.toContain("secret-label");
    }
  });
});

// アプリのスタックが今 api-fn へ渡す表（infra/lib/app-stack.ts の ServiceTable）。ほかの表は、行を最初に書く課題がスタックへ足す
const STACK_TABLES: readonly string[] = ["users", "teams", "audit", "idempotency"];

describe("tableNamesOf", () => {
  const env = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));

  it("用途ごとの環境変数から表の名前を組む", () => {
    expect(tableNamesOf(env)).toEqual(Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, `acme-test-${purpose}`])));
  });

  // 表は課題ごとにスタックへ足す。アプリのスタックがまだ渡さない表は空の名前にし、触れた操作だけを createDb が断る
  it("アプリのスタックが渡す表（users・teams・audit・idempotency）だけでも組み、ほかの表は空の名前にする", () => {
    const stackEnv = Object.fromEntries(STACK_TABLES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));
    expect(tableNamesOf(stackEnv)).toEqual(Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, STACK_TABLES.includes(purpose) ? `acme-test-${purpose}` : ""])));
  });

  it("空の値は無いのと同じに空の名前にする", () => {
    expect(tableNamesOf({ ...env, AUDIT_TABLE: "" }).audit).toBe("");
  });
});

const ROUTES = routesData as readonly { path: string; operation: string }[];

// #4 が処理を持つ 21 の操作（利用者とログインの 8 つと、チーム・席・招待の 13）
const SIGNIN_TEAM_OPERATIONS = OPERATIONS.filter((op) => op.owner === "#4").map((op) => op.name);

// #399・#400・#402・#617・#619・#620・#625・#626・#700・#792・#793・#752・#818・#819・#821・#865・#1597・#1598・#1763・#1923・#1983・#2251・#2275 が処理を持つ、人が呼ぶ操作（手元のマシンと登録の 8 つと、nd ランタイムの更新の 2 つと、停止したときの再開用のコピーの切り替えと、ストレージの通知の確認と、PC を休ませる・戻す指示の 2 つと、GitHub の仲立ちの依頼の 2 つと、別のセッションへ送った指示の読み出しと、使用するチームと、手元の会話の読み出しの 2 つと、手元の入力の 4 つと、文に添える画像の送り先と、セッションのコンテナの 5 つと、セッションのキューと、止まった実行の 2 つと、NDF の認証の 6 つと、開発コンテナの一覧と表示の 2 つと、相談の 2 つと、既存のプロジェクトへ伝える操作と、相談の差分の読み出しと、ndf設定の 5 つと、設定の案の 3 つ）
const LOCAL_USER_OPERATIONS = ["acceptance_tests.list", "acceptance_tests.start", "local_envs.list", "local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.remove", "browser_connections.list", "browser_connections.get_session", "browser_connections.open", "browser_connections.choose", "browser_connections.extend", "browser_connections.close", "setting_plans.list", "setting_plans.apply", "setting_plans.import", "dev_containers.list", "dev_containers.update", "github_requests.answer", "github_requests.dismiss", "github_requests.list", "session_messages.dismiss", "session_messages.list", "local_input_images.create", "local_inputs.create", "local_inputs.interrupt", "local_inputs.list", "local_inputs.withdraw", "local_messages.list", "local_sessions.list", "machine_auto_update.update", "machine_concurrency.update", "machine_detaches.create", "machine_downloads.list", "machine_registrations.confirm_code", "machine_registrations.create", "machine_registrations.get", "machine_runtime.update", "machine_session_carry.update", "machine_stops.create", "machine_starts.create", "machine_storage_alerts.acknowledge", "machine_teams.update", "machines.create", "machines.delete", "machines.list", "ndf_auth_logins.cancel", "ndf_auth_logins.code", "ndf_auth_logins.create", "ndf_auths.delete", "ndf_auths.get", "ndf_auths.update", "ndf_setting_changes.create", "ndf_setting_changes.get", "ndf_setting_changes.withdraw", "ndf_setting_pulls.create", "sub_patrols.get", "sub_patrols.update", "ndf_settings.list", "secret_scans.create", "secret_scans.list", "secret_transfers.create", "secret_checks.list", "secret_checks.create", "secret_transfers.list", "consultations.create", "consultations.push", "consultations.hand", "consultation_diffs.list", "session_containers.create", "session_containers.delete", "session_containers.list", "session_context_extensions.answer", "session_containers.rename", "session_containers.restart", "session_containers.pause", "session_containers.unpause", "session_containers.resume", "session_containers.stop", "session_queues.list", "session_handoffs.list", "session_runs.continue", "session_runs.dismiss", "session_queue_items.dismiss", "session_queue_order.update", "session_own_issues.get", "session_queue_issues.add", "run_talk_messages.list", "session_editors.open", "session_editors.close", "session_editors.extend", "session_terminals.open", "session_terminals.close"];
// #5 が処理を持つ 11 の操作（プロジェクト・GitHub App の導入・リポジトリ）と、#285 が処理を持つ 5 の操作（割り当てを移す・プロジェクトを永久にアーカイブする）、Issue の候補、#721 が処理を持つ 4 の操作（読むブランチの設定と、文書ビューアの読み出しと検索）
const PROJECT_OPERATIONS = OPERATIONS.filter((op) => op.features.some((f) => f === "F4" || f === "F5" || f === "F6" || f === "F8" || f === "F38" || f === "F43") && op.owner !== "#1598" && op.owner !== "#818" && op.owner !== "#819" && op.owner !== "#821" && op.owner !== "#1597" && op.owner !== "#1983" && op.owner !== "#2120" && op.owner !== "#2165" && op.owner !== "#2140").map((op) => op.name);
// #8 が処理を持つ 4 の操作（人を待つものの数と、承認の依頼）
const DECISION_OPERATIONS = ["approvals.answer", "approvals.get", "approvals.list", "waiting_counts.get"];
// #286 と #606 が処理を持つ 7 の操作（通知と通知先）
const NOTICE_OPERATIONS = ["notices.list", "notices.mark_read", "notification_targets.list", "notification_targets.create", "notification_targets.update", "notification_targets.test", "notification_targets.delete"];
// #2120 と #2140 が処理を持つ、設定の控えとの差分の読み出しと、止めた控えの選び方
const SETTINGS_BACKUP_OPERATIONS = ["settings_backups.get", "settings_backups.complete_import", "settings_backups.overwrite"];
// #770 が処理を持つ 3 の操作（許可されたドメイン）
const ALLOWED_DOMAIN_OPERATIONS = ["allowed_domains.list", "allowed_domains.create", "allowed_domains.delete"];
// #2206 が処理を持つ 4 の操作（手元の Chrome の登録）
const LOCAL_BROWSER_OPERATIONS = ["local_browsers.list", "local_browsers.create", "local_browsers.update", "local_browsers.report", "local_browsers.delete"];
/** 入れたプラグインの選択の 4 つの操作（#2968） */
const PLUGIN_OPERATIONS = ["plugins.list", "plugins.create", "plugins.update", "plugins.delete"];
// audit_records.list は #287 が処理を持つ、操作の記録の読み出し
// シークレットの操作（#754）
const SECRET_OPERATIONS = ["secrets.list", "secrets.create", "secrets.update", "secrets.delete", "session_secrets.list", "session_secrets.give", "session_clouds.list", "given_secrets.list", "cloud_federations.update"];
// #1750 が処理を持つ、フィーチャートグルの読み出しと、#1751 が処理を持つ SaaS 管理の操作
const FEATURE_FLAG_OPERATIONS = ["feature_flags.get", "saas_users.get", "saas_flags.list", "saas_flags.update", "saas_owners.list", "saas_owners.add", "saas_owners.remove", "saas_developer_modes.list", "saas_developer_modes.update", "saas_audit_records.list", "saas_feature_usage.get"];
const HANDLED_OPERATIONS = [...SIGNIN_TEAM_OPERATIONS, ...PROJECT_OPERATIONS, ...LOCAL_USER_OPERATIONS, ...DECISION_OPERATIONS, ...NOTICE_OPERATIONS, ...ALLOWED_DOMAIN_OPERATIONS, ...LOCAL_BROWSER_OPERATIONS, ...PLUGIN_OPERATIONS, ...SECRET_OPERATIONS, ...SETTINGS_BACKUP_OPERATIONS, ...FEATURE_FLAG_OPERATIONS, "audit_records.list"];

describe("defaultApiDeps", () => {
  const tables = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));
  // アプリのスタックが api-fn に渡す環境変数（値は作り物）
  const env = {
    ...tables,
    COGNITO_USER_POOL_ID: "us-west-2_EXAMPLE",
    COGNITO_APP_CLIENT_ID: "acme-client",
    COGNITO_AUTHORIZE_URL: "https://login.example.com/oauth2/authorize",
    COGNITO_TOKEN_URL: "https://login.example.com/oauth2/token",
    WEB_ORIGIN: "https://app.example.com",
    IDP_NAMES: JSON.stringify({ google: "Google", github: "github" }),
    ENABLED_IDPS: "google,github",
    AWS_REGION: "us-west-2",
  };

  it("操作の表で #4 が持つ操作は 21 ある", () => {
    expect(SIGNIN_TEAM_OPERATIONS).toHaveLength(21);
  });

  it("操作の表の F4〜F6・F8・F38・F43 の操作は 30 ある", () => {
    expect(PROJECT_OPERATIONS).toHaveLength(30);
  });

  // 経路だけが抜けると、どちらの単体テストも通ったまま、フロントからの呼び出しが 404 になる（session_clouds.list・session_containers.rename・session_queue_items.dismiss で起きた）。
  // apps は infra を import しないので、経路の一覧は文字として読む。#4 の操作は、一覧が操作の表から引く
  it("処理を持つ操作は、まだつながない audit_records.list のほか、どれもスタックの経路の一覧にある", () => {
    const routed = new Set([...readFileSync(new URL("../../../infra/lib/api-operations.ts", import.meta.url), "utf8").matchAll(/"([a-z_]+\.[a-z_]+)"/g)].map((m) => m[1]));
    const missing = Object.keys(defaultApiDeps(env, new FakeStore().asClient()).handlers).filter((name) => !routed.has(name) && !SIGNIN_TEAM_OPERATIONS.some((op) => op === name));
    expect(missing).toEqual(["audit_records.list"]);
  });

  it("ハンドラーの表の鍵が、操作の表の #4 の 19 と #5・#285・#721・#813 の 25 の操作と、手元のマシンと手元の会話の 10 と、#8 の 4 の操作と、#286・#606 の 7 の操作と、#770 の 3 の操作と、操作の記録の読み出しに一致する（条件 37・#287・#399・#400・#402・#721）", () => {
    const deps = defaultApiDeps(env, new FakeStore().asClient());
    expect(Object.keys(deps.handlers).sort()).toEqual([...HANDLED_OPERATIONS].sort());
    expect(deps.operations).toBe(OPERATIONS);
  });

  it("#4 と #5 と #8 の操作は、形が決まり、経路・MCP のツール（人だけの操作は対になる読み出しのツール）・フロントの表にそろう（条件 37・I14）", () => {
    const tools = new Set((mcpToolsData as readonly { name: string }[]).map((t) => t.name));
    const screens = documentOf(fileURLToPath(new URL("../../../docs/nd-factory", import.meta.url)), "detail/web-routes");
    const screenOps = new Set([...screens.matchAll(/^\| R\d+ `[^`]+` \|.*$/gm)].flatMap((m) => [...m[0].matchAll(/`([a-z_]+\.[a-z_]+)`/g)].map((o) => o[1])));
    const gaps = OPERATIONS.filter((op) => [...SIGNIN_TEAM_OPERATIONS, ...PROJECT_OPERATIONS, ...DECISION_OPERATIONS].includes(op.name)).flatMap((op) => {
      const out: string[] = [];
      if (isPending(op.item) || isPending(op.result)) out.push(`${op.name}: 形が未定`);
      if (!ROUTES.some((r) => r.operation === op.name)) out.push(`${op.name}: 経路が無い`);
      const tool = op.humanOnly === "always" ? op.mcpRead : op.name;
      if (tool === null || !tools.has(tool)) out.push(`${op.name}: MCP のツールが無い`);
      if (!screenOps.has(op.name)) out.push(`${op.name}: フロントの表に無い`);
      return out;
    });
    expect(gaps).toEqual([]);
  });

  it("利用者が呼ぶ操作のうち API の処理が無いものは、UNSERVED_OPERATIONS とちょうど同じ（#829・#958）", () => {
    const deps = defaultApiDeps(env, new FakeStore().asClient());
    const missing = OPERATIONS.filter((op) => op.endpoint === "user" && !(op.name in deps.handlers)).map((op) => op.name);
    // フロントは、この一覧の操作を呼ぶ項目を隠す。処理を作ったら一覧から外す
    expect(missing).toEqual([...UNSERVED_OPERATIONS]);
  });

  it("環境変数が足りなくても、ハンドラーの表の鍵は変わらない", () => {
    const deps = defaultApiDeps(tables, new FakeStore().asClient());
    expect(Object.keys(deps.handlers).sort()).toEqual([...HANDLED_OPERATIONS].sort());
  });

  it.each(HANDLED_OPERATIONS.map((name) => [name]))("%s の経路は、token の無い要求を 401 で断つ", async (name) => {
    const route = ROUTES.find((r) => r.operation === name);
    expect(route).toBeDefined();
    const store = new FakeStore();
    const handle = createApiHandler(defaultApiDeps(env, store.asClient()));
    const res = structured(await handle(event(route?.path ?? "", "[{}]", { token: null }), context()));
    expect(res.statusCode).toBe(401);
    expect(res.headers?.["cache-control"]).toBe("no-store");
  });

  it("手元のマシンの操作と手元の会話の読み出しは対象を持たない（持ち主の照合はハンドラーが行う）。ほかの操作の対象は引かない", async () => {
    const deps = defaultApiDeps(env, new FakeStore().asClient());
    const op = (name: string) => OPERATIONS.find((o) => o.name === name);
    for (const name of LOCAL_USER_OPERATIONS) {
      expect(await deps.scope.projectOfTarget(op(name) as OperationDef, {})).toEqual({ kind: "none" });
    }
    expect(await deps.scope.projectOfTarget(op("projects.get") as OperationDef, { project_id: "prj_01890a5d-ac96-774b-bcce-000000000004" })).toBeNull();
  });

  it("起点が読む環境変数は、infra のテストがスタックと照らす表にすべてある（#943）", () => {
    const read = new Set<string>();
    const recorded = new Proxy<Record<string, string | undefined>>(env, {
      get(target, name) {
        read.add(String(name));
        return target[String(name)];
      },
    });
    defaultApiDeps(recorded, new FakeStore().asClient());
    expect([...read].sort()).toEqual([...MACHINE_API_ENV.required, ...MACHINE_API_ENV.optional, ...MACHINE_API_ENV.userOnly].sort());
  });

  // 人の確定の段階は環境変数 ND_CONFIRMATION_STAGE だけから決め、無いか値が違えば human
  it.each([
    [{ ND_CONFIRMATION_STAGE: "ai" }, "ai"],
    [{ ND_CONFIRMATION_STAGE: "human" }, "human"],
    [{}, "human"],
    [{ ND_CONFIRMATION_STAGE: "development" }, "human"],
  ] as const)("環境変数 %j から段階 %s を認可へ渡す", (over, stage) => {
    expect(defaultApiDeps({ ...env, ND_CONFIRMATION_STAGE: undefined, ...over }, new FakeStore().asClient()).confirmationStage).toBe(stage);
  });

  it("環境変数の量の上限が読めなければ起動で投げる", () => {
    expect(() => defaultApiDeps({ ...env, LOCAL_MAX_MACHINES_PER_USER: "abc" }, new FakeStore().asClient())).toThrow();
  });

  it.each([
    ["委任の token（委任の読み手は閉じている）", `ndfd_${USER}.dlg_01890a5d-ac96-774b-bcce-000000000030.c2VjcmV0`],
    ["token 無し", null],
  ])("%s を 401 で断つ", async (_label, token) => {
    const store = new FakeStore();
    const handle = createApiHandler(defaultApiDeps(env, store.asClient()));
    const res = structured(await handle(event("/v1/teams/get", '[{"team_id":"team_01890a5d-ac96-774b-bcce-000000000002"}]', { token }), context()));
    expect(res.statusCode).toBe(401);
    expect(res.headers?.["cache-control"]).toBe("no-store");
  });

  it.each([
    ["COGNITO_USER_POOL_ID が無い", { COGNITO_USER_POOL_ID: undefined }],
    ["COGNITO_APP_CLIENT_ID が空", { COGNITO_APP_CLIENT_ID: "" }],
    ["IDP_NAMES が JSON でない", { IDP_NAMES: "google" }],
    ["ENABLED_IDPS に知らない IdP がある", { ENABLED_IDPS: "google,acme" }],
    ["COGNITO_TOKEN_URL が https でない", { COGNITO_TOKEN_URL: "http://login.example.com/oauth2/token" }],
    ["LOGIN_PROMPTS の形が違う", { LOGIN_PROMPTS: '{"google":1}' }],
    ["AWS_REGION が無い", { AWS_REGION: undefined }],
  ])("%s と、Cognito の照らしも利用者の読み手も持たずに組み、人の token を 401 で断つ", async (_label, over) => {
    const store = new FakeStore();
    const deps = defaultApiDeps({ ...env, ...over }, store.asClient());
    expect(deps.auth.cognito).toBeNull();
    expect(await deps.auth.readers.userOfSubject("acme-sub-1")).toBeNull();
    expect(store.calls).toHaveLength(0);
    const res = structured(await createApiHandler(deps)(event("/v1/users/get", "[{}]"), context()));
    expect(res.statusCode).toBe(401);
  });

  // 検証環境の API が全操作で 503 audit_unavailable を返した不具合（#4 のリリース後テスト）の再現。テストが 10 の表をそろえて渡していたため見えなかった
  it("アプリのスタックが渡す表だけの環境でも、記録の表へ書け、利用者の読み手は利用者の表を読む", async () => {
    const stackTables = Object.fromEntries(STACK_TABLES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));
    const store = new FakeStore();
    const deps = defaultApiDeps({ ...env, ...Object.fromEntries(TABLE_PURPOSES.map((p) => [`${p.toUpperCase()}_TABLE`, undefined])), ...stackTables }, store.asClient());
    expect(await deps.auth.readers.userOfSubject("acme-sub-1")).toBeNull();
    expect(store.calls[0]?.input).toMatchObject({ TableName: "acme-test-users" });
    await deps.db.transactWrite([putIfAbsent({ table: "audit", item: { pk: "AUDIT#x", sk: "2026-11-21T03:04:05.000Z", schema_version: 1 }, onConflict: "return_existing" })]);
    expect(store.calls).toHaveLength(2);
  });

  it("環境変数がそろえば、ミッションの証明の読み手は、手元のマシンの表の証明の行を強い整合で読む", async () => {
    const store = new FakeStore();
    const [user, session] = ["usr_01890a5d-ac96-774b-bcce-000000000001", "ses_01890a5d-ac96-774b-bcce-000000000002"] as const;
    expect(await defaultApiDeps(env, store.asClient()).auth.readers.mission(user, session)).toBeNull();
    expect(store.calls.map((call) => call.input)).toMatchObject([{ TableName: "acme-test-local", Key: { pk: `USER#${user}`, sk: `MISSION#${session}` }, ConsistentRead: true }]);
  });

  it("環境変数がそろえば、Cognito の照らしと利用者の読み手（利用者の表を強い整合で読む）を持つ", async () => {
    const store = new FakeStore();
    const deps = defaultApiDeps(env, store.asClient());
    expect(deps.auth.cognito).not.toBeNull();
    expect(await deps.auth.readers.userOfSubject("acme-sub-1")).toBeNull();
    expect(store.calls).toHaveLength(1);
    expect(store.calls[0]?.input).toMatchObject({
      TableName: "acme-test-users",
      Key: { pk: "COGNITO#acme-sub-1", sk: "COGNITO" },
      ConsistentRead: true,
    });
  });

  it("LOGIN_PROMPTS が無ければ、Google は select_account、GitHub は login を付ける", () => {
    expect(apiSettingsOf(env)?.config.loginPrompts).toEqual({
      google: "select_account",
      github: "login",
    });
    expect(
      apiSettingsOf({
        ...env,
        LOGIN_PROMPTS: '{"google":null,"github":"login"}',
      })?.config.loginPrompts,
    ).toEqual({ google: null, github: "login" });
  });

  it("表の名前が足りないと、表へ送らずに 503 にする", async () => {
    const store = new FakeStore();
    const handle = createApiHandler(defaultApiDeps({ ...env, AUDIT_TABLE: undefined }, store.asClient()));
    const res = structured(await handle(event("/v1/teams/get", '[{"label":"one"}]'), context()));
    expect(res.statusCode).toBe(503);
    expect(store.calls).toHaveLength(0);
  });
});

describe("委任の token と 21 の操作（条件 36）", () => {
  // 委任の token で人だけの 12 の操作を呼ぶと、要求全体の 403 human_only で断ち、ハンドラーを呼ばない
  const HUMAN_ONLY = [
    "teams.create",
    "seats.update",
    "seats.delete",
    "seats.leave",
    "teams.delete",
    "invitations.create",
    "invitations.accept",
    "invitations.delete",
    "sessions.create",
    "sessions.delete",
    "login_links.create",
    "logins.create",
    "logins.delete",
    "users.delete",
  ];
  const delegation: Principal = {
    kind: "delegation",
    userId: USER as Id<"usr">,
    delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000030" as Id<"dlg">,
    // 範囲が空の委任は、人だけの操作かを見る前に scope_insufficient で断つ（#399 の決定 6）ので、範囲を 1 件持たせる
    scope: { projectIds: ["prj_01890a5d-ac96-774b-bcce-000000000004" as Id<"prj">], operations: "manage" },
    clientName: "acme-agent",
  };

  // stage は環境変数 ND_CONFIRMATION_STAGE の値。undefined は渡さない
  function wired(stage?: string) {
    const store = new FakeStore();
    const tables = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));
    const env = stage === undefined ? tables : { ...tables, ND_CONFIRMATION_STAGE: stage };
    const base = defaultApiDeps(env, store.asClient());
    const called: string[] = [];
    const handlers = Object.fromEntries(
      Object.entries(base.handlers).map(([name, inner]) => [
        name,
        (async (item, ctx) => {
          called.push(name);
          return inner(item, ctx);
        }) satisfies Handler,
      ]),
    );
    const deps: DispatchDeps = {
      ...base,
      handlers,
      log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => undefined),
    };
    const call = (operation: string) =>
      dispatch(
        {
          endpoint: "mcp",
          channel: "mcp",
          operation,
          token: null,
          principal: delegation,
          items: [{}],
          requestId: "req-1",
          remainingMs: () => 10_000,
        },
        deps,
      );
    return { called, call };
  }

  it("人だけの操作は 14 で、操作の表の delegationKind が無い操作と一致する", () => {
    const humanOnly = OPERATIONS.filter((op) => op.owner === "#4" && op.delegationKind === null).map((op) => op.name);
    expect([...humanOnly].sort()).toEqual([...HUMAN_ONLY].sort());
  });

  // 委任の確定は、どの段階でも開かない（要求定義書の R3 の決定。docs/nd-factory/detail/api.md の「委任に確定を開かない扱い」）
  it.each(HUMAN_ONLY.flatMap((name) => [undefined, "human", "ai"].map((stage): [string, string | undefined] => [name, stage])))("%s は段階 %s でも委任の token で 403 human_only になり、ハンドラーを呼ばない", async (name, stage) => {
    const { called, call } = wired(stage);
    expect(await call(name)).toEqual({
      kind: "problem",
      status: 403,
      reason: "human_only",
    });
    expect(called).toEqual([]);
  });
});

describe("cognitoTokenExchange", () => {
  const TOKEN_URL = "https://login.example.com/oauth2/token";
  function exchangeWith(status: number, body: unknown) {
    const sent: { url: string; body: string }[] = [];
    const fetch = async (input: Request): Promise<Response> => {
      sent.push({ url: input.url, body: await input.text() });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    };
    const lines: string[] = [];
    const exchange = cognitoTokenExchange(TOKEN_URL, "acme-client", {
      log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, (line) => lines.push(line)),
      clock: createClock(() => NOW),
      fetch,
    });
    return {
      sent,
      lines,
      run: () =>
        exchange({
          code: "acme-code",
          codeVerifier: "acme-verifier",
          redirectUri: "https://app.example.com/me/logins/return",
        }),
    };
  }

  it("認可コードと code_verifier をフォームで 1 回送り、access token を返す。ログに token とコードを出さない", async () => {
    const { sent, lines, run } = exchangeWith(200, {
      access_token: "acme-access-token",
      token_type: "Bearer",
    });
    expect(await run()).toEqual({ ok: true, accessToken: "acme-access-token" });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(TOKEN_URL);
    expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
      grant_type: "authorization_code",
      client_id: "acme-client",
      code: "acme-code",
      code_verifier: "acme-verifier",
      redirect_uri: "https://app.example.com/me/logins/return",
    });
    for (const line of lines) {
      expect(line).not.toContain("acme-access-token");
      expect(line).not.toContain("acme-code");
      expect(line).not.toContain("acme-verifier");
    }
  });

  it("端点が 4xx で拒めば ok: false", async () => {
    expect(await exchangeWith(400, { error: "invalid_grant" }).run()).toEqual({
      ok: false,
    });
  });

  it.each([
    ["5xx", 500, { error: "server_error" }],
    ["access_token の無い 200", 200, { token_type: "Bearer" }],
  ])("%s は投げる（要求全体の 503）", async (_label, status, body) => {
    await expect(exchangeWith(status, body).run()).rejects.toThrow();
  });
});

describe("createApiScope の要素の対象", () => {
  const TEAM = "team_01890a5d-ac96-774b-bcce-000000000002";
  const INVITATION = "inv_01890a5d-ac96-774b-bcce-000000000003";
  const scope = createApiScope(new FakeStore().asDb("acme-test-service"));
  const opOf = (name: string) => {
    const op = OPERATIONS.find((o) => o.name === name);
    if (op === undefined) throw new Error(`${name} が操作の表に無い`);
    return op;
  };

  it.each([
    ["teams.get", { team_id: TEAM }],
    ["seats.update", { team_id: TEAM, user_id: USER, role: "member", version: 1 }],
    ["invitations.delete", { team_id: TEAM, invitation_id: INVITATION, version: 1 }],
  ])("%s はチームを対象にし、席と役割を認可が照らす", async (name, item) => {
    expect(await scope.projectOfTarget(opOf(name), item)).toEqual({
      kind: "team",
      teamId: TEAM,
    });
  });

  it("invitations.accept は、受ける人がまだ席を持たないため既にある対象を指さない", async () => {
    expect(
      await scope.projectOfTarget(opOf("invitations.accept"), {
        invitation_id: INVITATION,
        team_id: TEAM,
        idempotency_key: "0193a1b2-0000-7000-8000-000000000001",
      }),
    ).toEqual({ kind: "none" });
  });

  it.each([["teams.create"], ["teams.list"], ["users.get"], ["logins.delete"]])("%s は既にある対象を指さない", async (name) => {
    expect(await scope.projectOfTarget(opOf(name), {})).toEqual({
      kind: "none",
    });
  });

  it("形の違うチームの ID と、行の無いプロジェクトを指す要素は「無い」", async () => {
    expect(await scope.projectOfTarget(opOf("teams.get"), { team_id: "team_x" })).toBeNull();
    expect(
      await scope.projectOfTarget(opOf("teams.get"), {
        project_id: "prj_01890a5d-ac96-774b-bcce-000000000004",
      }),
    ).toBeNull();
  });
});

describe("エンドポイント machine の経路", () => {
  const env = Object.fromEntries(TABLE_PURPOSES.map((purpose) => [`${purpose.toUpperCase()}_TABLE`, `acme-test-${purpose}`]));

  it("エンドポイント machine の経路の要求は、dispatch を通さずに machine の処理へ渡り、その応答がそのまま返る", async () => {
    const seen: string[] = [];
    const deps: ApiDeps = {
      ...defaultApiDeps(env, new FakeStore().asClient()),
      machine: async (e) => {
        seen.push(e.rawPath);
        return { statusCode: 200, headers: { "dpop-nonce": "n-1" }, body: "{}" };
      },
    };
    const res = structured(await createApiHandler(deps)(event("/v1/machine/heartbeats/create", "{}", { token: null }), context()));
    expect(seen).toEqual(["/v1/machine/heartbeats/create"]);
    expect(res.statusCode).toBe(200);
    expect(res.headers?.["dpop-nonce"]).toBe("n-1");
  });

  it("人の API とマシンの API の応答のヘッダに、失敗のときも、サービスのバージョンとコミットの番号を載せる", async () => {
    const serviceVersion = "2026.12.16-2230+0123456789ab";
    const deps: ApiDeps = { ...defaultApiDeps({ ...env, SERVICE_VERSION: serviceVersion }, new FakeStore().asClient()), machine: async () => ({ statusCode: 200, headers: { "dpop-nonce": "n-1" }, body: "{}" }) };
    const handle = createApiHandler(deps);
    expect(structured(await handle(event("/v1/machine/heartbeats/create", "{}", { token: null }), context())).headers).toEqual({ "dpop-nonce": "n-1", "nd-factory-app": "1", "nd-service-version": serviceVersion });
    const refused = structured(await handle(event("/v1/users/get", "[{}]", { token: null }), context()));
    expect(refused.statusCode).toBe(401);
    expect(refused.headers?.["nd-service-version"]).toBe(serviceVersion);
  });

  it("GET /version は、認証が無くても 204 で、サービスのバージョンとコミットの番号のヘッダーを返す", async () => {
    const serviceVersion = "2026.12.16-2230+0123456789ab";
    const handle = createApiHandler(defaultApiDeps({ ...env, SERVICE_VERSION: serviceVersion }, new FakeStore().asClient()));
    const res = structured(await handle(event("/version", undefined, { method: "GET", token: null }), context()));
    expect(res).toEqual({ statusCode: 204, headers: { "cache-control": "no-store", "nd-factory-app": "1", "nd-service-version": serviceVersion }, body: "" });
  });

  it("成功・断り・失敗のどの応答にも、サービスのバージョンが無くても、nd-factory の印のヘッダーを載せる", async () => {
    const base = defaultApiDeps(env, new FakeStore().asClient());
    const markOf = async (path: string, machine: ApiDeps["machine"]) => {
      const { statusCode, headers } = structured(await createApiHandler({ ...base, ...(machine && { machine }) })(event(path, "[{}]", { token: null }), context()));
      return [statusCode, headers?.["nd-factory-app"]];
    };
    expect(await markOf("/v1/machine/heartbeats/create", async () => ({ statusCode: 200, headers: {}, body: "{}" }))).toEqual([200, "1"]);
    expect(await markOf("/v1/users/get", undefined)).toEqual([401, "1"]);
    expect(await markOf("/v1/none", undefined)).toEqual([404, "1"]);
    expect(await markOf("/v1/machine/heartbeats/create", () => Promise.reject(new Error("boom")))).toEqual([503, "1"]);
  });

  it("利用者向けの経路は machine の処理へ渡らない", async () => {
    const seen: string[] = [];
    const deps: ApiDeps = { ...defaultApiDeps(env, new FakeStore().asClient()), machine: async (e) => (seen.push(e.rawPath), { statusCode: 200, headers: {}, body: "{}" }) };
    await createApiHandler(deps)(event("/v1/teams/get", "[]"), context());
    expect(seen).toEqual([]);
  });

  it("machine の処理が投げても 503 にする", async () => {
    const deps: ApiDeps = {
      ...defaultApiDeps(env, new FakeStore().asClient()),
      machine: async () => {
        throw new Error("boom");
      },
    };
    expect(structured(await createApiHandler(deps)(event("/v1/machine/heartbeats/create", "{}", { token: null }), context())).statusCode).toBe(503);
  });

  it.each([
    { path: "/v1/teams/get", body: '[{"label":"one"}]', operation: "teams.get" },
    { path: "/v1/machine/session_reports/create", body: "{}", operation: "machine.session_reports.create" },
  ])("残り時間が 0.5 秒を切ると、時間切れになりそうな操作の名前を 1 回だけ残す（$operation）", async ({ path, body, operation }) => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { lines, deps } = setup(() => new Promise(() => {}));
    void createApiHandler({ ...deps, machine: () => new Promise(() => {}) })(event(path, body), context(10_000));
    const near = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["error"] === "DeadlineNearError");
    await vi.advanceTimersByTimeAsync(9_499);
    expect(near()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(near()).toMatchObject([{ [F.level]: "warn", [F.error]: "DeadlineNearError", request_id: "req-1", fn: "api-fn", [F.operation]: operation }]);
  });

  it("間に合った要求では、時間切れの手前の行を残さない", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const { lines, handle } = setup();
    await handle(event("/v1/teams/get", '[{"label":"one"}]'), context(10_000));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lines.join("\n")).not.toContain("DeadlineNearError");
  });

  it("既定の依存は machine の処理を持つ", () => {
    expect(defaultApiDeps(env, new FakeStore().asClient()).machine).toBeTypeOf("function");
  });
});
