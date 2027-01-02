import { describe, expect, it, vi } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, newEnv, send, type Env } from "./machine-harness.ts";

const ACCOUNT = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410" as const, github_user_ids: ["1001"] };
const READ = { ...ACCOUNT, read_id: "01935b4e-7c2a-7d10-8f3e-000000000d03", repositories: ["acme/app"] };
const DEFAULT_BRANCH = { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", repository: "acme/app" };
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
        defaultBranchesWanted: async () => (on ? [DEFAULT_BRANCH] : []),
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
      "session_plugins",
      "feature_flags",
      "ndf_features",
      "guide_mode",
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
    expect(Object.keys(body)).toEqual(["request_interval_seconds", "token", "socket_url", "owner_name", "shared_document_places", "session_numbers", "session_projects", "session_plugins", "feature_flags", "ndf_features", "guide_mode", "concurrency"]);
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

  it("既定のブランチを読む頼みは、扱えると知らせた nd ランタイムにだけ載せ、一時停止の間は載せない（#4014）", async () => {
    const reply = async (features: string, over: object = {}) => {
      const e = await newEnv();
      return bodyOf(await send(withFlags(e, true), { version: "2026.1231.100", features, body: heartbeatBody({ ...over }, e.key) }));
    };
    expect(await reply("default_branch_read")).toMatchObject({ default_branches_wanted: [DEFAULT_BRANCH] });
    for (const without of [await reply("editor"), await reply("default_branch_read", { paused: true })]) expect(without).not.toHaveProperty("default_branches_wanted");
  });
});

it("開いている質問の残りの数を、コンテナと会話の両方が合う会話にだけ合わせて、会話の書き込みへ渡す（#3932）", async () => {
  const e = await newEnv();
  const routes = createLocalMachineRoutes(e.localDeps);
  const buildSessionWrites = vi.fn(routes.buildSessionWrites);
  const handler = createMachineHandler(e.deps, { ...routes, buildSessionWrites }, createApprovalMachineRoutes({ github: null }));
  const talk = (container_id: string, session_id: string) => ({ container_id, session_id, name: "main", role: "organizer", started_at: "2026-12-11T02:00:00.000Z" });
  const sessions = [talk("dev-1", "organizer-1"), talk("dev-1", "organizer-2"), talk("dev-2", "organizer-1")];
  const open_questions_remaining = [{ container_id: "dev-1", session_id: "organizer-1", remaining: 5 }];
  expect((await send({ ...e, handler }, { body: heartbeatBody({ sessions, open_questions_remaining }, e.key) })).statusCode).toBe(200);
  expect(buildSessionWrites.mock.calls[0]?.[2].sessions).toEqual([{ ...sessions[0], open_questions_remaining: 5 }, sessions[1], sessions[2]]);
});

// NOTE: 現状固定（#3061 のリファクタリングの前に、ハートビートが手元のマシンの経路の失敗をどこまで飲むかを固定する）。根拠は仕様でなく今の出力
describe("ハートビートの読み書きが失敗したときの応答（現状固定）", () => {
  type Routes = ReturnType<typeof createLocalMachineRoutes>;
  const SES = ACCOUNT.session_id;
  const FEATURES = "own_issues,editor,context_extension,local_environment,secret_check,machine_detach";
  // 記録の確定の前に呼ぶものと、応答の印をまとめて読むもの。どちらも、投げれば応答を返さない
  const UNSETTLED = ["retentionOf", "buildSessionWrites", "machineStatusWrites", "buildDevContainersWrite", "intervalFor", "hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed", "runTalkViewed", "hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"];
  const ACTIVE = { owner_wanted: true, stop: { kind: "rest", generation: 3, stopped_at: "2026-12-11T02:00:00.000Z", from: "front", sessions: [SES], phase: "starting", left: [] }, containers: { state: "ready", sessions: [] }, terminals: { open: 0, ended: 0, end_failed: 0, ids: [] }, dev_containers: [] };

  // 確定の後の読み書きをすべて失敗させる
  async function failingBeat() {
    const logs: string[] = [];
    const e = await newEnv({ logSink: (line) => void logs.push(line) });
    const fail = async (): Promise<never> => {
      throw new Error("作り物の失敗");
    };
    const routes = Object.fromEntries(
      Object.entries(createLocalMachineRoutes(e.localDeps)).map(([name, route]) => [
        name,
        UNSETTLED.includes(name) ? route : fail,
      ]),
    ) as unknown as Routes;
    const approvals = { ...createApprovalMachineRoutes({ github: null }), heartbeat: fail };
    const deps = { ...e.deps, featureFlags: { ...e.deps.featureFlags!, isOn: async () => true } };
    const response = await send({ ...e, handler: createMachineHandler(deps, routes, approvals) }, { version: "2026.1226.100", features: FEATURES, body: heartbeatBody(ACTIVE, e.key) });
    const errors = logs.map((line) => JSON.parse(line) as { level: string; msg: string }).filter((line) => line.level === "error").map((line) => line.msg);
    return { status: response.statusCode, keys: Object.keys(bodyOf(response)), errors };
  }

  it("確定の後の読み書きがすべて失敗しても、token を返し、失敗ごとにログを残す", async () => {
    const { status, keys, errors } = await failingBeat();
    expect(status).toBe(200);
    expect(keys).toEqual(["request_interval_seconds", "token", "socket_url", "owner", "feature_flags", "guide_mode", "concurrency"]);
    expect(errors).toEqual(["承認の依頼を書けない", "セッションのコンテナの状態を書けない", "手元の Chrome への接続を片付けられない", "セッションの再開を指示できない", "休ませた PC のセッションを再開できない", "セッションのキューを書けない", "会話へ知らせた断りを書けない", "セッションの最初の文を送れない", "渡す期限を過ぎた文を知らせられない", "順番待ちの並び順の結果を書けない", "既定のブランチの承認の範囲を書けない", "計画に無い自分の Issue の結果を書けない", "計画に入れる頼みの結果を書けない", "延長の待ちを書けない", "ローカル検証環境の状態を書けない", "休ませる前の動かす頼みを捨てられない", "会話の行を一覧の索引に載せられない", "延長の答えを読めない", "ローカル検証環境への頼みを読めない", "設定の控えの状態を読めない", "接続の確認の依頼を読めない", "順番待ちの並び順の指示を読めない", "計画に無い自分の Issue の頼みを読めない", "共有文書の置き場を読めない", "短いセッション ID の一覧を読めない", "プロジェクトの設定の写しを読めない", "セッションに渡すプラグインの一覧を読めない", "後から渡すシークレットを読めない", "NDF のフラグを読めない", "受け入れテストの見出しを読めない"]);
  });
});

// NOTE: 現状固定（#4277 のリファクタリングの前に、PC への頼みのうち、どれをどの順で読み、どれを載せるかを固定する）。根拠は仕様でなく今の出力
describe("PC への頼みを読む条件と順（現状固定）", () => {
  const ASKS = {
    contextExtensionAnswers: ["延長"],
    localEnvsWanted: ["検証環境"],
    settingsBackupWanted: true,
    hasSecretChecks: true,
    queueOrdersWanted: ["並び順"],
    ownIssuesAsks: { reads: [READ], adds: [ADD] },
    defaultBranchesWanted: [DEFAULT_BRANCH],
    machineStatusWanted: ["測定"],
    hasCloudSetups: true,
    hasInputs: true,
    hasAuthLogins: true,
    ndfSettingsViewed: "pc",
    queueRunViewed: { session_id: "organizer-1", repo: "acme/app", issue: 1 },
    runTalkViewed: { session_id: "organizer-1", talk: "main", offset: 0 },
    hasNdfSettingChanges: true,
    hasSecretScans: true,
    hasSecretTransfers: true,
    hasGithubRequests: true,
  };
  const FIELDS = ["context_extension_answers", "local_envs_wanted", "has_settings_backup", "has_secret_checks", "queue_orders_wanted", "own_issues_wanted", "queue_adds_wanted", "default_branches_wanted", "machine_status_wanted", "has_cloud_setups", "run_talk_viewed"];
  const FEATURES = "context_extension,local_environment,secret_check,own_issues,default_branch_read,machine_status_read,cloud_setup";
  const ALWAYS = ["hasInputs", "hasAuthLogins", "ndfSettingsViewed", "queueRunViewed"];
  const LAST = ["hasNdfSettingChanges", "hasSecretScans", "hasSecretTransfers", "hasGithubRequests"];

  async function beat({ features = FEATURES, isOn = true, over = {} }: { features?: string; isOn?: boolean; over?: Record<string, unknown> }) {
    const e = await newEnv();
    const read: string[] = [];
    const asks = Object.fromEntries(Object.entries(ASKS).map(([name, value]) => [name, async () => (read.push(name), value)]));
    const routes = { ...createLocalMachineRoutes(e.localDeps), ...asks } as ReturnType<typeof createLocalMachineRoutes>;
    const deps = { ...e.deps, featureFlags: { ...e.deps.featureFlags!, isOn: async () => isOn } };
    const handler = createMachineHandler(deps, routes, createApprovalMachineRoutes({ github: null }));
    const body = bodyOf(await send({ ...e, handler }, { version: "2026.1231.100", features, body: heartbeatBody(over, e.key) }));
    return { read, fields: FIELDS.filter((field) => field in body) };
  }

  it("扱える nd ランタイムには、どの頼みも決まった順に読んで載せる", async () => {
    expect(await beat({})).toEqual({ read: Object.keys(ASKS), fields: FIELDS });
  });

  it("一時停止の間は、クラウドの自動設定と、いつも読む印だけを読む", async () => {
    expect(await beat({ over: { paused: true } })).toEqual({ read: ["hasCloudSetups", ...ALWAYS, ...LAST], fields: ["has_cloud_setups"] });
  });

  it("機能を知らせない nd ランタイムには、機能の要る頼みを読まず、載せない", async () => {
    expect(await beat({ features: "editor" })).toEqual({ read: ["settingsBackupWanted", "queueOrdersWanted", ...ALWAYS, "runTalkViewed", ...LAST], fields: ["has_settings_backup", "queue_orders_wanted", "run_talk_viewed"] });
  });

  it("フィーチャートグルが Off なら、測定とクラウドの自動設定は読んでも載せず、延長と検証環境は読まない", async () => {
    expect(await beat({ isOn: false })).toEqual({
      read: Object.keys(ASKS).filter((name) => !["contextExtensionAnswers", "localEnvsWanted"].includes(name)),
      fields: FIELDS.filter((field) => !["context_extension_answers", "local_envs_wanted", "machine_status_wanted", "has_cloud_setups"].includes(field)),
    });
  });
});

describe("渡すものがあるかを読めないとき（docs/nd-factory/refusal-rules.md の決まり 2）", () => {
  const KINDS = [
    ["会話への入力", "INPUT#", "has_inputs"],
    ["ログイン", "AUTH#", "has_auth_logins"],
    ["NDF の設定の変更", "NDF_CHANGE", "has_ndf_setting_changes"],
    ["シークレットの読み取りの依頼", "SECRET_SCAN#", "has_secret_scans"],
    ["シークレットの移し", "SECRET_TRANSFER#", "has_secret_transfers"],
    ["GitHub への頼み", "GITHUB#", "has_github_requests"],
  ] as const;

  /** 並びの頭が `unreadable` の行だけを読めない表で、ハートビートを送る */
  async function beat(unreadable: string | null) {
    const e = await newEnv();
    const db: typeof e.deps.db = {
      ...e.deps.db,
      query: async (table, key, options) => {
        if (key.sort?.op === "begins_with" && key.sort.value === unreadable) throw new Error("作り物の失敗");
        return await e.deps.db.query(table, key, options);
      },
    };
    const handler = createMachineHandler({ ...e.deps, db }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
    const response = await send({ ...e, handler }, { body: heartbeatBody({}, e.key) });
    const body = bodyOf(response);
    return { status: response.statusCode, wanted: KINDS.map(([, , flag]) => flag).filter((flag) => body[flag] === true) };
  }

  it("どれも読めて、渡すものが無ければ、読みに行かせない", async () => {
    expect(await beat(null)).toEqual({ status: 200, wanted: [] });
  });

  it.each(KINDS)("%s を読めなければ、ハートビートは失敗せず、その種類だけを読みに行かせる", async (_name, prefix, flag) => {
    expect(await beat(prefix)).toEqual({ status: 200, wanted: [flag] });
  });
});
