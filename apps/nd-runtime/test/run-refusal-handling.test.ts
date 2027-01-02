import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SETTINGS_BACKUP_PATHS, writeSettingsBackup } from "@nd-factory/contracts/settings-backup";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { type OnRejected, sendSigned } from "../src/client.ts";
import { deleteRegistration } from "../src/detach.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { type ApprovalsDeps, createApprovals } from "../src/run/approvals.ts";
import type { RunArea } from "../src/run/area.ts";
import { createArea as acceptanceTests } from "../src/run/areas/acceptance-tests.ts";
import { createArea as browserConnections } from "../src/run/areas/browser-connections.ts";
import { createArea as cloudTokens } from "../src/run/areas/cloud-tokens.ts";
import { createArea as connectorProofs } from "../src/run/areas/connector-proofs.ts";
import { createArea as consultationDiffs } from "../src/run/areas/consultation-diffs.ts";
import { createArea as featureUsage } from "../src/run/areas/feature-usage.ts";
import { createArea as missionTokens } from "../src/run/areas/mission-tokens.ts";
import { createArea as ndfSettings } from "../src/run/areas/ndf-settings.ts";
import { createArea as receivingKey } from "../src/run/areas/receiving-key.ts";
import { createArea as runTalk } from "../src/run/areas/run-talk.ts";
import { createArea as secretChecks } from "../src/run/areas/secret-checks.ts";
import { createArea as secretPlans } from "../src/run/areas/secret-plans.ts";
import { createArea as secretScans } from "../src/run/areas/secret-scans.ts";
import { createArea as secretTransfers } from "../src/run/areas/secret-transfers.ts";
import { createArea as sessionCarry } from "../src/run/areas/session-carry.ts";
import { createArea as sessionHandoffs } from "../src/run/areas/session-handoffs.ts";
import { createArea as sessionInstructions } from "../src/run/areas/session-instructions.ts";
import { createArea as sessionMessages } from "../src/run/areas/session-messages.ts";
import { createArea as sessionSecrets } from "../src/run/areas/session-secrets.ts";
import { createArea as settingPlans } from "../src/run/areas/setting-plans.ts";
import { createArea as settingsBackups } from "../src/run/areas/settings-backups.ts";
import type { RunBase } from "../src/run/base.ts";
import type { RunContext } from "../src/run/context.ts";
import { createLink, type Link } from "../src/run/link.ts";
import { type RuntimeState, writeState } from "../src/state.ts";
import { TOKEN } from "./support.ts";

// API が断った要求（4xx）の後の動き（止まる・待つ・送り直す）が、断られたときの処理を渡しても変わらないこと。
// 現状固定。期待値は、処理を渡す前の実装の出力から取った（#3700）。通しで動かして見る種類は run-exchange.test.ts にある

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const REJECTED = { kind: "rejected", status: 400, reason: "body_invalid" };

let dir: string;
let state: RuntimeState;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-refusal-handling-"));
  state = { api: "https://api.example.com", token: TOKEN, machine_state: "online", key_storage: "file", key_jwk: (await createDeviceKey("file", dir)) as Record<string, unknown> };
  await writeState(dir, state);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

/** どの要求にも `status` を返す API につながる、要求の列。`oks` に応答の本文を書いた経路だけは、受ける */
function setup(status = 400, oks: Readonly<Record<string, object>> = {}) {
  const sent: string[] = [];
  const logs: unknown[] = [];
  const fetchStub = async (url: string | URL | Request) => {
    const route = String(url).replace("https://api.example.com/v1/machine/", "");
    sent.push(route);
    if (oks[route] !== undefined) return new Response(JSON.stringify({ ...oks[route], request_interval_seconds: 2 }), { status: 200 });
    return new Response(JSON.stringify({ type: "about:blank", status, reason: "body_invalid" }), { status });
  };
  const ctx = { dir, version: "0.1.0", signer: loadSigner("file", dir), fetch: fetchStub as typeof fetch, sleep: async () => undefined };
  const base = { dir, ctx, initial: state, machineId: "mch_01890a5d-ac96-774b-bcce-0000000000c1", now: () => 1_000, log: (...line: unknown[]) => logs.push(line), io: { err: () => undefined }, persist: async () => undefined } as unknown as RunBase;
  const refused: unknown[] = [];
  const link = createLink(base, [], () => undefined, ({ failed }) => refused.push(failed));
  return { sent, logs, refused, ctx, base, link };
}

/** 1 回断られた種類だけが、4 秒待つ。常駐は止まらない */
const waited = (kind: string) => [[kind, { untilMs: 5_000, delayMs: 4_000 }]];

describe("要求の列に渡した、断られたときの処理", () => {
  type Given = (link: Link, onRejected: OnRejected) => ReturnType<Link["request"]>;
  const ENTRANCES: readonly [string, Given][] = [
    ["request", async (link, onRejected) => (link.mark("chunk", [SES]), await link.request("local_messages/create", {}, z.unknown(), undefined, onRejected))],
    ["exchange", async (link, onRejected) => await link.exchange("chunk", "local_messages/create", {}, z.unknown(), [SES], onRejected)],
  ];

  it.each(ENTRANCES)("%s は、断られると 1 回呼び、何もしない処理を渡したときと同じ結果・知らせ・待ち・ログにする", async (_name, send) => {
    const rejected: unknown[] = [];
    const run = async (onRejected: OnRejected) => {
      const { link, sent, logs, refused } = setup();
      const answer = await send(link, onRejected);
      const step = await link.finish(answer.failed);
      return { answer, step, sent, logs, refused, backoffs: [...link.backoffs] };
    };
    const given = await run((failed) => rejected.push(failed));
    expect(rejected).toEqual([expect.objectContaining(REJECTED)]);
    expect(given).toEqual(await run(() => undefined));
    expect(given).toMatchObject({ answer: { data: null, failed: REJECTED }, step: {}, refused: [REJECTED], backoffs: waited("chunk") });
  });

  it.each(ENTRANCES.flatMap(([name, send]) => [200, 503].map((status) => [name, status, send] as const)))("%s は、%i の応答では呼ばない", async (_name, status, send) => {
    const rejected: unknown[] = [];
    await send(setup(status).link, (failed) => rejected.push(failed));
    expect(rejected).toEqual([]);
  });

  it("渡さない呼び出しは、型の検査で落ちる", () => {
    const { ctx, link } = setup();
    // 型だけを見るので、呼ばない
    const bad = [
      // @ts-expect-error 断られたときの処理が無い
      async () => await sendSigned("local_messages/create", {}, ctx),
      // @ts-expect-error 断られたときの処理が無い
      async () => await link.request("local_messages/create", {}, z.unknown(), [SES]),
      // @ts-expect-error 断られたときの処理が無い
      async () => await link.exchange("chunk", "local_messages/create", {}, z.unknown(), [SES]),
    ];
    const good = [
      async () => await sendSigned("local_messages/create", {}, ctx, () => undefined),
      async () => await link.request("local_messages/create", {}, z.unknown(), [SES], () => undefined),
      async () => await link.exchange("chunk", "local_messages/create", {}, z.unknown(), [SES], () => undefined),
    ];
    expect(bad).toHaveLength(good.length);
  });
});

describe("link.request を直に使う領域が断られた後", () => {
  const request = { session_id: SES, generation: 1, public_key: "鍵" };
  /** 1 つ頼み、返った答えを覚える、受け取りの部品 */
  const keeperOf = (answers: unknown[], ...args: unknown[]) => ({ exchange: async (send: (...given: unknown[]) => Promise<unknown>) => void answers.push(await send(...(args.length === 0 ? [request] : args))) });
  const isOn = { isOn: () => true };
  type Case = readonly [string, (context: RunContext) => RunArea, string, (answers: unknown[]) => object, unknown];
  const CASES: readonly Case[] = [
    ["connector_proofs", connectorProofs, "connector_proofs/create", (answers) => ({ connectorProofKeeper: keeperOf(answers) }), null],
    ["cloud_tokens", cloudTokens, "cloud_tokens/list", (answers) => ({ cloudTokenKeeper: keeperOf(answers), cloudTokensChanged: () => false }), null],
    ["mission_tokens", missionTokens, "mission_tokens/create", (answers) => ({ missionTokenKeeper: keeperOf(answers) }), null],
    ["session_secrets", sessionSecrets, "session_secrets/list", (answers) => ({ secretReceiver: keeperOf(answers) }), null],
    // もう送らないと、頼んだ側へ伝える
    ["session_carry", sessionCarry, "session_carries/get", (answers) => ({ carryAsks: keeperOf(answers, SES, "session_carries/get", {}, {}) }), { data: null, settled: true }],
    ["session_handoff", sessionHandoffs, "session_handoffs/get", (answers) => ({ handoffReceiver: keeperOf(answers) }), { handoff: null }],
  ];

  it.each(CASES)("%s は、1 回だけ送り、頼んだ側へ答えを返し、その種類だけを待たせる", async (kind, createArea, route, sessionsOf, answer) => {
    const { sent, base, link } = setup();
    const answers: unknown[] = [];
    const area = createArea({ base, link, sessions: sessionsOf(answers), featureFlags: isOn } as unknown as RunContext);
    expect(await area.steps?.[kind as never as keyof NonNullable<RunArea["steps"]>]?.()).toEqual({});
    expect(sent).toEqual([route]);
    expect(answers).toEqual([answer]);
    expect([...link.backoffs]).toEqual(waited(kind));
  });

  it("受け取りキーの登録は、同じ鍵をもう送らない", async () => {
    const { sent, base, link } = setup();
    const area = receivingKey({ base, link, featureFlags: isOn } as unknown as RunContext);
    expect(area.due?.()).toEqual({ receivingKeyDue: true });
    expect(await area.steps?.receiving_key?.()).toEqual({});
    expect(sent).toEqual(["receiving_keys/create"]);
    expect(area.due?.()).toEqual({ receivingKeyDue: false });
    expect([...link.backoffs]).toEqual(waited("receiving_key"));
  });
});

// 期待値は、断られたときの処理を渡す前の実装の出力から取った（#3701）。auth と settings は run-exchange.test.ts が通しで見る
describe("link.exchange を使う領域が断られた後", () => {
  const REQUEST_ID = "01890a5d-ac96-774b-bcce-0000000000d1";
  const idOf = (prefix: string) => `${prefix}_01890a5d-ac96-774b-bcce-0000000000e1`;
  const TEXT = "サーバーが受けませんでした（400 body_invalid）。次にすること: 内容を直して、出し直してください";
  const FAILED = { result: "failed", status: 400, reason: "body_invalid" };
  const BACKUP = { digest: "0".repeat(64), repository: "acme/home", commit: null, files: [{ path: SETTINGS_BACKUP_PATHS.ndf_user, text: writeSettingsBackup("ndf_user", { server_id: REQUEST_ID, written_at: "2026-12-27T00:00:00.000Z" }, []).text }] };
  const LIST = { github: "acme/web", digest: "0".repeat(64), tests: Array.from({ length: 300 }, (_, i) => ({ test_id: `t${i}` })) };

  /** 領域の外側の作り物。コンテナへ書き戻した結果を覚える */
  function world(status: number, oks: Readonly<Record<string, object>>) {
    const made = setup(status, oks);
    const written: unknown[] = [];
    const sh = async () => ({ code: 1, stdout: "", stderr: "" });
    let reports: object[] = [{ session_id: SES, generation: 1, kind: "running" }];
    const sessions = {
      places: async () => [{ container_id: SES, run: () => sh }],
      generations: { of: () => 1 },
      guideMode: { accept: () => false },
      jobs: {
        write_relay_result: async ({ request_id, outcome }: { request_id: string; outcome: unknown }) => (written.push([request_id, outcome]), true),
        read_consultation_diff: async () => ({ diff: null }),
        build_acceptance_lists: async () => ({ lists: [LIST], dropped: 0 }),
      },
      manager: {
        state: async () => ({ sessions: [{ session_id: SES, state: "running" }] }),
        runnerOf: () => sh,
        settingsPullArgs: async () => (command: readonly string[]) => command,
        reports: () => reports,
        sent: () => void (reports = []),
      },
    };
    const docker = async (args: readonly string[]) => ({ code: 0, stdout: JSON.stringify(args[0] === "settings-backup" ? { state: "stopped", pull_number: 1 } : { op: "talk", body: "YQ==" }), stderr: "" });
    const context = {
      base: { ...made.base, deps: {}, io: { env: {}, home: dir, platform: "linux", err: () => undefined }, status: { paused: false }, waker: { wake: () => undefined } },
      link: made.link,
      sessions,
      stops: { interruptions: {} },
      storage: {},
      featureFlags: { isOn: () => false },
      queues: { issueFacts: new Map([[SES, { talkPaths: new Map([["t1", "/t1.jsonl"]]), acceptance: { at: 0, rows: [] }, origins: [] }]]) },
      collector: { name: "c", docker, cache: { placed: "/nd-runtime.mjs" }, part: { open: () => true, collect: async () => ({ op: "talk", body: "YQ==" }) } },
    } as unknown as RunContext;
    return { ...made, written, context };
  }

  type Given = (area: RunArea) => unknown;
  /** ハートビートの応答で知らせる */
  const heard = (response: object): Given => (area) => area.heard?.(response as never, [] as never);
  /** コンテナの中のコマンドの依頼を読む */
  const asked = (place: string, request: object): Given => (area) => area.readRequests?.({ container_id: SES, requests: new Map([[place, new Map([[REQUEST_ID, JSON.stringify({ request_id: REQUEST_ID, ...request })]])]]), mark: null } as never, undefined as never);
  /** 先に受け取りの要求を通して、送る結果を作る */
  const received = (kind: string, due: string, response: object): Given => async (area) => {
    await heard(response)(area);
    await stepOf(area, kind)?.();
    await vi.waitFor(() => expect(area.due?.()).toMatchObject({ [due]: true }));
  };
  const stepOf = (area: RunArea, kind: string) => (area.steps as Record<string, (() => Promise<unknown>) | undefined>)[kind];

  type Case = {
    readonly area: (context: RunContext) => RunArea;
    readonly given: Given;
    /** 送る種類と、断られる経路 */
    readonly kind: string;
    readonly route: string;
    readonly status?: number;
    /** 先に受ける経路と、その応答 */
    readonly oks?: Readonly<Record<string, object>>;
    /** 断られた後の、まだ送るものがある印 */
    readonly due: object;
    /** コマンドへ書き戻す結果と、領域が残すログ */
    readonly outcome?: object;
    readonly logs?: readonly unknown[];
    /** 失敗に数えず、次を待たせない */
    readonly isFree?: true;
  };
  const message = { to_short_id: 1, to_name: null, text: "文" };
  const connect = { purpose: "確かめる", origins: [] };
  const CASES: Readonly<Record<string, Case>> = {
    受け入れテストの一覧は残りを送らない: {
      area: acceptanceTests,
      given: async (area) => (await area.readSessions?.(), heard({ acceptance_tests_wanted: [{ session_id: SES, github: "acme/web" }] })(area)),
      kind: "acceptance_tests",
      route: "acceptance_tests/create",
      due: { acceptanceTestsDue: false },
    },
    実行の会話は次の間隔まで読まない: { area: runTalk, given: heard({ run_talk_viewed: { session_id: SES, talk: "t1", offset: 0 } }), kind: "run_talk", route: "run_talk_messages/create", due: { runTalkDue: false } },
    セッションの指示は知らされるまで受け取らない: { area: sessionInstructions, given: heard({ has_session_instructions: true }), kind: "session_instructions", route: "session_instructions/list", due: { sessionInstructionsDue: false } },
    セッションの知らせは片付ける: { area: sessionInstructions, given: () => undefined, kind: "session_reports", route: "session_reports/create", due: { sessionReportsDue: false } },
    接続の確認の依頼は知らされるまで受け取らない: { area: secretChecks, given: heard({ has_secret_checks: true }), kind: "secret_checks", route: "secret_checks/list", due: { secretChecksDue: false } },
    接続の確認の結果は片付ける: {
      area: secretChecks,
      given: received("secret_checks", "secretCheckResultsDue", { has_secret_checks: true }),
      oks: { "secret_checks/list": { checks: [{ check_id: idOf("sck"), session_id: SES, generation: 1, tool: "gh", name: "GH_TOKEN" }] } },
      kind: "secret_check_results",
      route: "secret_checks/update",
      due: { secretCheckResultsDue: false },
    },
    認証情報を探す依頼は知らされるまで受け取らない: { area: secretScans, given: heard({ has_secret_scans: true }), kind: "secret_scans", route: "secret_scans/list", due: { secretScansDue: false } },
    認証情報を探した結果は片付ける: {
      area: secretScans,
      given: received("secret_scans", "secretScanResultsDue", { has_secret_scans: true }),
      oks: { "secret_scans/list": { scans: [{ scan_id: idOf("scn") }] } },
      kind: "secret_scan_results",
      route: "secret_scans/update",
      due: { secretScanResultsDue: false },
    },
    転送の確定は知らされるまで受け取らない: { area: secretTransfers, given: heard({ has_secret_transfers: true }), kind: "secret_transfers", route: "secret_transfers/list", due: { secretTransfersDue: false } },
    転送の値は片付ける: {
      area: secretTransfers,
      given: received("secret_transfers", "secretDeliveriesDue", { has_secret_transfers: true }),
      oks: { "secret_transfers/list": { transfers: [{ transfer_id: idOf("stf"), entries: [{ index: 0, kind: "file", location: "~/.aws/config", source_name: "AWS_CONFIG_FILE" }] }] } },
      kind: "secret_deliveries",
      route: "secret_transfers/deliver",
      due: { secretDeliveriesDue: false },
      logs: [["secret_transferred", { entries: 1, unread: 1, result: null }]],
    },
    設定の控えは知らされるまで受け取らない: { area: settingsBackups, given: heard({ has_settings_backup: true }), kind: "settings_backup", route: "settings_backups/get", due: { settingsBackupDue: false } },
    設定の控えの結果は片付ける: {
      area: settingsBackups,
      given: received("settings_backup", "settingsBackupResultDue", { has_settings_backup: true }),
      oks: { "settings_backups/get": { backup: BACKUP } },
      kind: "settings_backup_result",
      route: "settings_backups/update",
      due: { settingsBackupResultDue: false },
    },
    設定の変更は知らされるまで受け取らない: { area: ndfSettings, given: heard({ has_ndf_setting_changes: true }), kind: "setting_changes", route: "ndf_settings/list", due: { settingChangesDue: false } },
    設定の変更の結果は片付ける: {
      area: ndfSettings,
      given: received("setting_changes", "settingResultsDue", { has_ndf_setting_changes: true }),
      // 使用しないチームの変更は、リポジトリに触れずに、書けなかった結果になる
      oks: { "ndf_settings/list": { user: null, changes: [], repositories: { enabled_team_ids: [], pulls: [{ change_id: idOf("nsc"), team_id: idOf("team"), repository: "acme/web", number: null, changes: [] }] } } },
      kind: "setting_results",
      route: "ndf_setting_results/create",
      due: { settingResultsDue: false },
    },
    設定の案は送れなかったと返す: {
      area: settingPlans,
      given: asked("setting-plans", { changes: [] }),
      kind: "setting_plans",
      route: "setting_plans/create",
      due: { settingPlansDue: false },
      outcome: { result: "failed", text: TEXT },
      logs: [["settings_planned", { kinds: [], result: "failed" }]],
    },
    転送の案は送れなかったと返す: {
      area: secretPlans,
      given: asked("secret-transfers", { action: "scan" }),
      kind: "secret_plans",
      route: "secret_transfer_plans/create",
      due: { secretPlansDue: false },
      outcome: { result: "failed", text: TEXT },
      logs: [["secret_planned", { action: "scan", candidates: 0, entries: 0, result: "failed" }]],
    },
    機能の使われ方は送れなかったと返す: {
      area: featureUsage,
      given: asked("feature-usage", {}),
      kind: "feature_usage",
      route: "feature_usage/get",
      due: { featureUsageDue: false },
      outcome: FAILED,
      logs: [["feature_usage_read", { session_id: SES, result: "failed" }]],
    },
    会話への文は送れなかったと返す: {
      area: sessionMessages,
      given: asked("session-messages", message),
      kind: "session_messages",
      route: "session_messages/create",
      due: { sessionMessagesDue: false },
      outcome: FAILED,
      logs: [["session_message_sent", { session_id: SES, result: "failed" }]],
    },
    文が渡ったかは読めなかったと返す: { area: sessionMessages, given: asked("session-messages", { sent_request_id: REQUEST_ID }), kind: "session_messages", route: "session_messages/get", due: { sessionMessagesDue: false }, outcome: FAILED },
    ブラウザーの接続は送れなかったと返す: {
      area: browserConnections,
      given: asked("browser-connections", connect),
      kind: "browser_connections",
      route: "browser_connections/create",
      due: { browserConnectionsDue: false },
      outcome: FAILED,
      logs: [["browser_connection_asked", { session_id: SES, result: "failed" }]],
    },
    ブラウザーの接続を出していなければ使えないと返して待たせない: {
      area: browserConnections,
      given: asked("browser-connections", connect),
      kind: "browser_connections",
      route: "browser_connections/create",
      status: 404,
      due: { browserConnectionsDue: false },
      outcome: { result: "unavailable" },
      logs: [["browser_connection_asked", { session_id: SES, result: "unavailable" }]],
      isFree: true,
    },
    ブラウザーの接続が切れた理由は読めなかったと返す: {
      area: browserConnections,
      given: asked("browser-connections", { op: "status" }),
      kind: "browser_connections",
      route: "browser_connections/get",
      due: { browserConnectionsDue: false },
      outcome: FAILED,
      logs: [["browser_connection_asked", { session_id: SES, result: "failed" }]],
    },
    相談の差分は変わるまで送らない: { area: consultationDiffs, given: (area) => area.readSessions?.(), kind: "consultation_diffs", route: "consultation_diffs/create", due: { consultationDiffsDue: false } },
  };

  it.each(Object.entries(CASES))("%s", async (_name, { area: createArea, given, kind, route, status = 400, oks = {}, due, outcome, logs: lines = [], isFree }) => {
    const { sent, logs, refused, link, context, written } = world(status, oks);
    const area = createArea(context);
    await given(area);
    logs.length = 0;
    expect(await stepOf(area, kind)?.()).toEqual({});
    expect(sent).toEqual([...Object.keys(oks), route]);
    expect(area.due?.()).toMatchObject(due);
    expect(written).toEqual(outcome === undefined ? [] : [[REQUEST_ID, outcome]]);
    expect(logs).toEqual([...lines, ...(isFree === true ? [] : [["send_failed", expect.objectContaining({ kind, reason: String(status), failures: 1 })]])]);
    // 会話への知らせは、要求の列がここから出す
    expect(refused).toEqual([expect.objectContaining({ ...REJECTED, status })]);
    expect([...link.backoffs]).toEqual(isFree === true ? [] : waited(kind));
  });
});

it("オーガナイザーの返しは、断られた結果をコマンドへ書き戻し、もう送らない", async () => {
  const { sent, base, link } = setup();
  let written: (outcome: unknown) => void;
  const outcome = new Promise((resolve) => (written = resolve));
  const sessions = {
    places: async () => [{ container_id: SES }],
    manager: {},
    jobs: { write_triage_outcome: async (args: unknown) => (written(args), true) },
  };
  const { area } = createApprovals(base, { link, sessions, askersOf: () => [], readSoon: () => undefined, onTouched: () => undefined, tellRefusal: async () => "told" } as unknown as ApprovalsDeps);
  const request_id = "01890a5d-ac96-774b-bcce-0000000000d1";
  const requests = new Map([["triages", new Map([[request_id, JSON.stringify({ request_id, digest: "0".repeat(64), action: "answer", word: "approved" })]])]]);
  await area.readRequests?.({ container_id: SES, requests, mark: null } as never, undefined as never);
  expect(area.due?.()).toMatchObject({ triagesDue: true });
  expect(await area.steps?.triages?.()).toEqual({});
  expect(sent).toEqual(["approval_triages/create"]);
  expect(area.due?.()).toMatchObject({ triagesDue: false });
  expect(await outcome).toMatchObject({ session_id: SES, request_id, outcome: { status: 400, reason: "body_invalid" } });
  expect([...link.backoffs]).toEqual(waited("triages"));
});

it("登録の解除は、決めた回数だけ送り直してから、解除できなかったと返す", async () => {
  const { sent, ctx } = setup();
  const waits: number[] = [];
  expect(await deleteRegistration(ctx, async (ms) => void waits.push(ms))).toBe(false);
  expect(sent).toEqual(["registrations/delete", "registrations/delete", "registrations/delete"]);
  expect(waits).toHaveLength(2);
});
