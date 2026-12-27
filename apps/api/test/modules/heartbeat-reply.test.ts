import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, newEnv, send, type Env } from "./machine-harness.ts";

const ACCOUNT = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410" as const, github_user_ids: ["1001"] };
const READ = { ...ACCOUNT, read_id: "01935b4e-7c2a-7d10-8f3e-000000000d03", repositories: ["acme/app"] };
const ADD = { ...ACCOUNT, add_id: "01935b4e-7c2a-7d10-8f3e-000000000d02", github: "acme/app", tracker: "github" as const, number: 7, how: { kind: "run_once" as const } };

// NOTE: 現状固定（#1486 のリファクタリングの前に、ハートビートの応答が任意の欄をどの条件で・どの順で載せるかを固定する）。根拠は仕様でなく今の出力
describe("ハートビートの応答の任意の欄（現状固定）", () => {
  const withFlags = (e: Env, on: boolean): Env => ({
    ...e,
    handler: createMachineHandler(
      e.deps,
      {
        ...createLocalMachineRoutes(e.localDeps),
        hasInputs: async () => on,
        hasAuthLogins: async () => on,
        ndfSettingsViewed: async () => (on ? "pc" : null),
        queueRunViewed: async () => (on ? { session_id: "organizer-1", repo: "acme/app", issue: 1 } : null),
        hasNdfSettingChanges: async () => on,
        hasSecretScans: async () => on,
        hasGithubRequests: async () => on,
        hasSecretTransfers: async () => on,
        containersHeartbeat: async () => on,
        queueOrdersWanted: async () => (on ? [{ session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", order_id: "01935b4e-7c2a-7d10-8f3e-000000000d01", repo: "app", github: "acme/app", names: ["#2", "#1"] }] : []),
        ownIssuesAsks: async () => (on ? { reads: [READ], adds: [ADD] } : { reads: [], adds: [] }),
      },
      createApprovalMachineRoutes({ github: null }),
    ),
  });

  it("どの印も立つときは、決まった順に載せる", async () => {
    const e = await newEnv({ machine: { owner_name: "acme-owner" } });
    const body = bodyOf(await send(withFlags(e, true), { body: heartbeatBody({}, e.key) }));
    expect(Object.keys(body)).toEqual([
      "request_interval_seconds",
      "token",
      "socket_url",
      "owner_name",
      "has_inputs",
      "has_session_instructions",
      "has_auth_logins",
      "ndf_settings_viewed",
      "queue_run_viewed",
      "queue_orders_wanted",
      "has_ndf_setting_changes",
      "has_secret_scans",
      "has_github_requests",
      "has_secret_transfers",
      "shared_document_places",
      "session_numbers",
      "session_projects",
      "feature_flags",
      "ndf_features",
      "concurrency",
    ]);
    expect(body).toMatchObject({
      owner_name: "acme-owner",
      has_inputs: true,
      has_session_instructions: true,
      has_auth_logins: true,
      ndf_settings_viewed: "pc",
      queue_run_viewed: { session_id: "organizer-1", repo: "acme/app", issue: 1 },
      queue_orders_wanted: [{ repo: "app", github: "acme/app", names: ["#2", "#1"] }],
      has_ndf_setting_changes: true,
      has_secret_scans: true,
      has_github_requests: true,
      has_secret_transfers: true,
    });
  });

  it("どの印も立たないときは、印の欄を載せない", async () => {
    const e = await newEnv({ machine: { owner_name: "acme-owner" } });
    const body = bodyOf(await send(withFlags(e, false), { body: heartbeatBody({}, e.key) }));
    expect(Object.keys(body)).toEqual(["request_interval_seconds", "token", "socket_url", "owner_name", "shared_document_places", "session_numbers", "session_projects", "feature_flags", "ndf_features", "concurrency"]);
  });

  it("計画に無い自分の Issue の頼みは、扱えると知らせた nd ランタイムにだけ載せる（#2275）", async () => {
    const reply = async (features: string, over: object = {}) => {
      const e = await newEnv();
      return bodyOf(await send(withFlags(e, true), { version: "2026.1226.100", features, body: heartbeatBody({ ...over }, e.key) }));
    };
    expect(await reply("own_issues")).toMatchObject({ own_issues_wanted: [READ], queue_adds_wanted: [ADD] });
    for (const without of [await reply("editor"), await reply("own_issues", { paused: true })]) {
      expect(without).not.toHaveProperty("own_issues_wanted");
      expect(without).not.toHaveProperty("queue_adds_wanted");
    }
  });
});

// NOTE: 現状固定（#3061 のリファクタリングの前に、ハートビートが手元のマシンの経路をどの順で呼び、失敗をどこまで飲むかを固定する）。根拠は仕様でなく今の出力
describe("ハートビートの読み書きの順と、失敗したときの応答（現状固定）", () => {
  type Routes = ReturnType<typeof createLocalMachineRoutes>;
  const SES = ACCOUNT.session_id;
  const FEATURES = "own_issues,editor,context_extension,local_environment,secret_check,machine_detach";
  // 記録の確定の前に呼ぶものと、応答の印をまとめて読むもの。どちらも、投げれば応答を返さない
  const UNSETTLED = ["retentionOf", "buildSessionWrites", "buildStatusWrites", "buildDevContainersWrite", "intervalFor", "hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed", "runTalkViewed", "hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"];
  const ANSWERS = {
    sessionsResume: async () => ({ settled: [SES], started: true }),
    restedResumes: async () => true,
    contextExtensionAnswers: async () => ["extension-answer"],
    localEnvsWanted: async () => ["local-env"],
    acceptanceTestsWanted: async () => ["acceptance-test"],
    sessionPlugins: async () => ["plugin"],
    sessionSecretsWanted: async () => ["secret"],
    devContainerDocumentPlaces: async () => ["dev-place"],
    queueOrdersWanted: async () => ["order"],
    ownIssuesAsks: async () => ({ reads: ["read"], adds: ["add"] }),
    settingsBackupWanted: async () => true,
    hasSecretChecks: async () => true,
  } as unknown as Partial<Routes>;
  const ACTIVE = { owner_wanted: true, stop: { kind: "rest", generation: 3, stopped_at: "2026-12-11T02:00:00.000Z", from: "front", sessions: [SES], phase: "starting", left: [] }, containers: { state: "ready", sessions: [] }, terminals: { open: 0, ended: 0, end_failed: 0, ids: [] }, dev_containers: [] };

  // 呼んだ順に名前を残す。failing なら、確定の後の読み書きをすべて失敗させる
  async function beat(over: Record<string, unknown>, options: { features?: string; failing?: boolean } = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const e = await newEnv({ logSink: (line) => void logs.push(line) });
    const fail = async (): Promise<never> => {
      throw new Error("作り物の失敗");
    };
    const routes = Object.fromEntries(
      Object.entries({ ...createLocalMachineRoutes(e.localDeps), ...ANSWERS }).map(([name, route]) => [
        name,
        (...args: unknown[]) => {
          calls.push(name);
          return options.failing === true && !UNSETTLED.includes(name) ? fail() : (route as (...args: unknown[]) => unknown)(...args);
        },
      ]),
    ) as unknown as Routes;
    const approvals = createApprovalMachineRoutes({ github: null });
    const heartbeat: typeof approvals.heartbeat = async (...args) => {
      calls.push("approvals.heartbeat");
      return options.failing === true ? fail() : approvals.heartbeat(...args);
    };
    const deps = { ...e.deps, featureFlags: { ...e.deps.featureFlags!, isOn: async () => true } };
    const response = await send({ ...e, handler: createMachineHandler(deps, routes, { ...approvals, heartbeat }) }, { version: "2026.1226.100", features: options.features ?? FEATURES, body: heartbeatBody(over, e.key) });
    const errors = logs.map((line) => JSON.parse(line) as { level: string; msg: string }).filter((line) => line.level === "error").map((line) => line.msg);
    return { status: response.statusCode, keys: Object.keys(bodyOf(response)), body: bodyOf(response), calls, errors };
  }

  it("動いている回は、書き込み・答えの受け取り・読み出しの順に呼び、値のある欄を載せる", async () => {
    const { status, calls, keys, body, errors } = await beat(ACTIVE);
    expect(status).toBe(200);
    expect(errors).toEqual([]);
    expect(calls).toEqual(["retentionOf", "buildSessionWrites", "buildDevContainersWrite", "approvals.heartbeat", "containersHeartbeat", "settleTerminals", "settleBrowserConnections", "sessionsResume", "restedResumes", "queuesHeartbeat", "firstMessagesHeartbeat", "queueOrderResults", "ownIssuesResults", "queueAddResults", "contextExtensionsHeartbeat", "contextExtensionAnswers", "localEnvsHeartbeat", "localEnvsWanted", "sessionDocumentPlaces", "devContainerDocumentPlaces", "sessionNumberLists", "sessionProjects", "sessionPlugins", "sessionSecretsWanted", "settingsBackupWanted", "hasSecretChecks", "ndfFlagsForMachine", "queueOrdersWanted", "ownIssuesAsks", "acceptanceTestsWanted", "intervalFor", "hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed", "runTalkViewed", "hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"]);
    expect(keys).toEqual(["request_interval_seconds", "token", "socket_url", "has_session_instructions", "stop_seen", "queue_orders_wanted", "own_issues_wanted", "queue_adds_wanted", "acceptance_tests_wanted", "context_extension_answers", "local_envs_wanted", "resumes_settled", "has_secret_checks", "has_settings_backup", "shared_document_places", "dev_container_document_places", "session_numbers", "session_projects", "session_plugins", "session_secrets_wanted", "owner", "feature_flags", "ndf_features", "concurrency"]);
    expect(body).toMatchObject({ stop_seen: 3 });
  });

  it("一時停止の間は、結果の書き込みと印の読み出しだけを呼ぶ", async () => {
    const { status, calls, keys } = await beat({ paused: true });
    expect(status).toBe(200);
    expect(calls).toEqual(["approvals.heartbeat", "containersHeartbeat", "settleBrowserConnections", "sessionsResume", "queuesHeartbeat", "queueOrderResults", "ownIssuesResults", "queueAddResults", "contextExtensionsHeartbeat", "localEnvsHeartbeat", "acceptanceTestsWanted", "intervalFor", "hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed", "hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"]);
    expect(keys).toEqual(["request_interval_seconds", "token", "socket_url", "has_session_instructions", "acceptance_tests_wanted", "resumes_settled", "feature_flags", "concurrency"]);
  });

  it("機能を知らせない nd ランタイムには、機能ごとの読み書きを呼ばない", async () => {
    const { status, calls } = await beat({}, { features: "" });
    expect(status).toBe(200);
    expect(calls).toEqual(["retentionOf", "buildSessionWrites", "approvals.heartbeat", "containersHeartbeat", "settleBrowserConnections", "sessionsResume", "queuesHeartbeat", "firstMessagesHeartbeat", "queueOrderResults", "ownIssuesResults", "queueAddResults", "sessionDocumentPlaces", "devContainerDocumentPlaces", "sessionNumberLists", "sessionProjects", "sessionPlugins", "sessionSecretsWanted", "settingsBackupWanted", "ndfFlagsForMachine", "queueOrdersWanted", "acceptanceTestsWanted", "intervalFor", "hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed", "runTalkViewed", "hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"]);
  });

  it("確定の後の読み書きがすべて失敗しても、token を返し、失敗ごとにログを残す", async () => {
    const { status, keys, errors } = await beat(ACTIVE, { failing: true });
    expect(status).toBe(200);
    expect(keys).toEqual(["request_interval_seconds", "token", "socket_url", "owner", "feature_flags", "concurrency"]);
    expect(errors).toEqual(["承認の依頼を書けない", "セッションのコンテナの状態を書けない", "手元の Chrome への接続を片付けられない", "セッションの再開を指示できない", "休ませた PC のセッションを再開できない", "セッションのキューを書けない", "セッションの最初の文を送れない", "順番待ちの並び順の結果を書けない", "計画に無い自分の Issue の結果を書けない", "計画に入れる頼みの結果を書けない", "延長の待ちを書けない", "延長の答えを読めない", "ローカル検証環境の状態を書けない", "ローカル検証環境への頼みを読めない", "共有文書の置き場を読めない", "短いセッション ID の一覧を読めない", "プロジェクトの設定の写しを読めない", "セッションに渡すプラグインの一覧を読めない", "後から渡すシークレットを読めない", "設定の控えの状態を読めない", "接続の確認の依頼を読めない", "NDF のフラグを読めない", "順番待ちの並び順の指示を読めない", "計画に無い自分の Issue の頼みを読めない", "受け入れテストの見出しを読めない"]);
  });
});
