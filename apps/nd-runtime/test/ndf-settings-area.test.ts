import type { HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUNS_POLL_MS } from "../src/ndf-runs.ts";
import type { RunArea } from "../src/run/area.ts";
import { createArea } from "../src/run/areas/ndf-settings.ts";
import type { RunContext } from "../src/run/context.ts";

// 現状固定: ndf設定の領域が、いつ場所を調べ直し、何を送るものと言い、何をログに残すか。送受信を通した動きは run.test.ts が見る

const T0 = Date.parse("2026-01-02T00:00:00.000Z");
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "nd-runtime-settings-area-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

function areaWorld() {
  const logs: unknown[][] = [];
  /** 場所を調べ始めた回数 */
  const polls = { count: 0 };
  const passed = deferred();
  const logged = deferred();
  /** 渡したものの印を残す場所 */
  const retained: string[][] = [];
  const synced: string[] = [];
  const status = { paused: false };
  const aborting = new AbortController();
  const guide = { changed: false };
  const sessions = {
    manager: {
      state: async () => ({ sessions: [{ session_id: SES, state: "running" }, { session_id: "ses_stopped", state: "stopped" }] }),
      settingsArgs: async (): Promise<null> => ((polls.count += 1), null),
      settingsPullArgs: async (): Promise<null> => null,
    },
    settingsDelivery: { retain: (places: string[]) => retained.push(places), sync: async (place: string) => void (synced.push(place) === 2 && passed.resolve()), stampOf: () => "", undeliveredOf: () => [] },
    guideMode: { settingsFor: (files: object) => files, accept: () => guide.changed },
    containerOf: (id: string) => `nd-${id}`,
    pausedIds: async () => ["ses_paused"],
  };
  const container = (container_id: string, docker_container_id?: string) => ({ container_id, ...(docker_container_id === undefined ? {} : { docker_container_id }) });
  const readings = {
    containerScan: { containers: [container("dev-running", "d1"), container("dev-stopped", "d2"), container("dev-unknown"), container(SES, "d3")] },
    placeSeen: new Map([["dev-running", { state: "running" }], ["dev-stopped", { state: "stopped" }], ["dev-unknown", { state: "running" }], [SES, { state: "running" }]]),
  };
  /** サーバーの応答。先頭から 1 つずつ返す */
  const answers: unknown[] = [];
  const exchange = async () => ({ data: answers.shift() ?? null, failed: null });
  const context = {
    base: { dir: home, io: { env: {}, home }, log: (...line: unknown[]) => (logs.push(line), logged.resolve()), now: () => T0, signal: aborting.signal, status, waker: { wake: () => {} } },
    link: { exchange, finish: async () => ({}), handleFailure: async () => ({}) },
    collector: { docker: async () => ({ code: 1, stdout: "", stderr: "" }) },
    readings,
    sessions,
  } as unknown as RunContext;
  return { area: createArea(context), answers, passed, logged, polls, logs, retained, synced, status, aborting, guide, sessions };
}

/** 済んだ約束の続きが流れ終えるまで */
const immediate = () => new Promise((resolve) => setImmediate(resolve));
const heard = (area: RunArea, response: Partial<HeartbeatResponse>): void => area.heard!(response as HeartbeatResponse, []);

describe("ndf設定の領域: 場所を調べ直すとき", () => {
  /** 1 回目を調べ終えた領域 */
  async function polled() {
    const w = areaWorld();
    w.area.poll!(T0);
    // 前の回が終わるまで、次の回は始めない
    w.area.poll!(T0 + RUNS_POLL_MS);
    await w.passed.promise;
    await immediate();
    expect(w.polls.count).toBe(1);
    return w;
  }
  const again = (w: ReturnType<typeof areaWorld>, at: number): number => {
    w.area.poll!(at);
    return w.polls.count;
  };

  it("動いているセッションと、動いている開発コンテナへ設定を渡し、一時停止中のセッションの印は残す", async () => {
    const w = await polled();
    expect(w.synced).toEqual([SES, "dev-running"]);
    expect(w.retained).toEqual([[SES, "dev-running", "ses_paused"]]);
  });

  it("間隔が来るまで調べず、来たら調べる。一時停止の間は、来ても調べない", async () => {
    const w = await polled();
    expect(again(w, T0 + RUNS_POLL_MS - 1)).toBe(1);
    w.status.paused = true;
    expect(again(w, T0 + RUNS_POLL_MS)).toBe(1);
    w.status.paused = false;
    expect(again(w, T0 + RUNS_POLL_MS)).toBe(2);
  });

  it.each<[string, (w: ReturnType<typeof areaWorld>) => void, number]>([
    ["フロントが場所を見ている", ({ area }) => heard(area, { ndf_settings_viewed: SES }), 2],
    ["進め方が変わった", ({ area, guide }) => ((guide.changed = true), heard(area, {})), 2],
    ["時計が戻された", ({ area }) => area.clockBack!(), 2],
    ["何も変わらない応答を受けた", ({ area }) => heard(area, {}), 1],
  ])("%s ときに、間隔の前に調べる回数", async (_label, happen, times) => {
    const w = await polled();
    happen(w);
    expect(again(w, T0 + 1)).toBe(times);
  });
});

describe("ndf設定の領域: 送るもの", () => {
  it("フロントが場所を開いた印は、ハートビートを送る直前に下ろす。ほかの合図では立てない", () => {
    const { area } = areaWorld();
    const asked = () => area.due!().settingsAsked;
    area.woken!("sessions" as never);
    expect(asked()).toBe(false);
    area.woken!("settings");
    expect(asked()).toBe(true);
    area.sending!();
    expect(asked()).toBe(false);
  });

  it("変更があると知らされたら受け取りに行き、受け取ったら下ろす。結果が無ければ何も送らない", async () => {
    const { area } = areaWorld();
    expect(area.due!()).toEqual({ settingsDue: false, settingsAsked: false, settingChangesDue: false, settingResultsDue: false });
    heard(area, { has_ndf_setting_changes: true });
    expect(area.due!().settingChangesDue).toBe(true);
    expect([await area.steps!.settings!(), await area.steps!.setting_results!()]).toEqual([{}, {}]);
  });
});

describe("ndf設定の領域: 失敗のログ", () => {
  const broken = async (): Promise<never> => {
    throw new Error("ops@corp.test");
  };

  it.each([
    [false, [["ndf_settings_not_read", { reason: "error" }]]],
    [true, []],
  ])("場所を調べられなければ理由の種類だけを残す（終わるところなら残さない: %s）", async (aborted, expected) => {
    const w = areaWorld();
    w.sessions.pausedIds = async () => (w.passed.resolve(), await broken());
    if (aborted) w.aborting.abort();
    w.area.poll!(T0);
    await w.passed.promise;
    await immediate();
    expect(w.logs).toEqual(expected);
  });

  it("管理で決めたフラグを書けなければ、理由の種類だけを残す", async () => {
    const w = areaWorld();
    w.sessions.manager.settingsArgs = broken;
    heard(w.area, { ndf_features: [{ name: "features.digest", on: true }] });
    await w.logged.promise;
    expect(w.logs).toEqual([["ndf_settings_not_written", { reason: "error" }]]);
  });

  it("リポジトリの変更の Pull Request の状態を読めなければ、PC への書き込みと違う理由を残す", async () => {
    const w = areaWorld();
    w.sessions.manager.settingsPullArgs = broken;
    const team_id = "team_01890a5d-ac96-774b-bcce-0000000000e1";
    const pull = { change_id: "nsc_01890a5d-ac96-774b-bcce-0000000000a3", team_id, repository: "acme/web", number: 42, changes: [] };
    w.answers.push({ user: null, changes: [], repositories: { enabled_team_ids: [team_id], pulls: [pull] }, request_interval_seconds: 2 });
    await w.area.steps!.setting_changes!();
    await w.logged.promise;
    expect(w.logs).toEqual([["ndf_settings_not_written", { reason: "pull" }]]);
  });
});
