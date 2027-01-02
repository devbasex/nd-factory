import { readFileSync } from "node:fs";
import { join } from "node:path";
import { locks } from "node:worker_threads";
import { FEATURE_FLAGS, type FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import { createClock } from "@nd-factory/core/clock";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listOf, machineRow, sessionRow } from "../e2e/support/local-server.ts";
import { createReaders, deviceBrowser } from "../src/app/device.ts";
import { createDeviceView } from "../src/app/device-view.ts";
import { DUMMY_SESSION, prepareDummyKeys } from "../src/dummy/device.ts";
import type { ApiSender } from "../src/offline/api-transport.ts";
import { seal, tagOf } from "../src/offline/crypto.ts";
import { widen } from "./support/panels-dom.ts";
import { closeApp, openApp } from "./support/whole-app.tsx";

// 何も変わらない 1 時間に、開いたままのページが送る操作を数える（#3579）。フロントの全体を描き、偽の時計を 1 時間進める。
// 送ってよい操作と回数は packages/contracts/test/fixtures/idle-hours.json に置き、送る操作が増えるか減るとここで落ちる。
// apps/api/test/modules/idle-hours.test.ts が同じ一覧を API の処理に流し、読み取りの単位が上限に収まるかを確かめる

type Row = Record<string, unknown>;

// apps/api/test/modules/world.ts と read-units-harness.ts の ID。API のテストが、同じ PC・セッション・プロジェクトを読む
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const TEAMS = [1, 0x100, 0x101].map((n) => `team_${uuid(n)}`);
const PROJECTS = [1, 0x100, 0x101, 0x102, 0x103, 0x104, 0x105].map((n) => `prj_${uuid(n)}`);
const [MCH, MCH2] = [`mch_${uuid(1)}`, `mch_${uuid(2)}`] as const;
const SESSIONS = Array.from({ length: 10 }, (_, n) => `ses_${uuid(0x1000 + n)}`);
const START = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-09T03:04:05.000Z";
// 一度に進める長さ。最も短い読み直しの間隔（2 秒）と同じにし、どの読み直しも 1 回に 2 度まとめない
const STEP_SECONDS = 2;
const HOUR_SECONDS = 3_600;

const NUMBERS = { machines: 1, containers: 1, status: 1, queues: 1, approvals: 1 };
const container = (session_id: string): Row => ({
  machine_id: MCH, session_id, project_id: PROJECTS[0], team_id: TEAMS[0], repository: "acme/web", branch: null, state: "running", step: null, instruction: null, problem: null, unsaved: null, name: "開発", short_id: null,
  repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, approvals_mark: "a", created_at: AT, updated_at: AT,
});
const talk = (container_id: string): Row => sessionRow({ machine_id: MCH, container_id, place: { name: container_id }, session_id: "talk-0", started_at: AT, last_chunk_at: AT, state: { kind: "waiting", at: AT } });
const mark = ({ machine_id, container_ids = [] }: Row): Row => ({
  machine_id, state: "marked", last_heartbeat_at: new Date().toISOString(), numbers: NUMBERS, next_triage_due_at: null,
  conversations: machine_id === MCH ? SESSIONS.map((container_id) => ({ container_id, number: 1 })) : [],
  sessions: (container_ids as string[]).map((container_id) => ({ container_id, numbers: { talk: 1, usage: 1, inputs: 1, cards: 1 } })),
});

const matching = (rows: readonly Row[], item: Row) => listOf(rows.filter((row) => ["machine_id", "container_id", "session_id"].every((key) => item[key] === undefined || row[key] === item[key])));
const queue = { status_version: "1", state: "idle", concurrency: 1, running: 0, items: [], runs: [] };

/** 中身の変わらない API。だれもトグルを切り替えていないので、トグルは定義の既定値を返す */
const ANSWERS: Readonly<Record<string, (item: Row) => unknown>> = {
  "feature_flags.get": () => ({ ok: true, item: { flags: Object.keys(FEATURE_FLAGS).map((name) => ({ name, on: FEATURE_FLAGS[name as FeatureFlagName].defaultValue })) } }),
  // 前からセッションのある人には、案内の行が無い
  "first_guides.get": () => ({ ok: true, item: { guide: null, reads_default_branch: true } }),
  "change_marks.get": (item) => ({ ok: true, item: mark(item) }),
  "teams.list": () => listOf(TEAMS.map((team_id) => ({ team_id, name: "acme", my_role: "owner" }))),
  "projects.list": () => listOf(PROJECTS.map((project_id, n) => ({ project_id, team_id: TEAMS[n === 0 ? 0 : (n - 1) % TEAMS.length], name: `acme-${n}` }))),
  "machines.list": () => listOf([MCH, MCH2].map((machine_id) => machineRow({ machine_id, last_heartbeat_at: new Date().toISOString() }))),
  "session_containers.list": (item) => matching(SESSIONS.map(container), item),
  "local_sessions.list": (item) => (item["state"] === "ended" ? listOf([]) : matching(SESSIONS.map(talk), item)),
  "session_queues.list": ({ machine_id, session_id }) => listOf([{ machine_id, session_id, queue, received_at: AT }]),
};

type Sent = { readonly operation: string; readonly items: readonly Row[]; count: number };
const HOURS = JSON.parse(readFileSync(join(import.meta.dirname, "../../../packages/contracts/test/fixtures/idle-hours.json"), "utf8")) as Readonly<Record<string, readonly Sent[]>>;

/** 送った操作を、同じ操作と中身ごとに数える */
function recorder() {
  const counts = new Map<string, Sent>();
  const sender: ApiSender = async ({ name, items }) => {
    const key = JSON.stringify([name, items]);
    const found = counts.get(key) ?? { operation: name, items: structuredClone(items) as Row[], count: 0 };
    counts.set(key, found);
    found.count += 1;
    const results = items.map((item) => ANSWERS[name]?.(item as Row) ?? listOf([]));
    return { kind: "response", status: 200, retryAfter: null, date: new Date().toUTCString(), owner: DUMMY_SESSION, result: { ok: true, results: results as never } };
  };
  return { sender, reset: () => counts.clear(), sent: () => [...counts.values()] };
}

const turns = async (count: number): Promise<void> => {
  for (let n = 0; n < count; n += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * 端末のデータベースの取引と暗号の計算、track に渡した処理のうち、まだ終わっていないものを数える。どれも本物の時間で動き、偽の時計では終わらない。
 * 端末のデータを開く処理は、鍵の生成とデータベースの接続を待つので、track に渡す。数えないと、開き終わる前に偽の時計だけが進み、
 * 開いた直後の読み直しが、数える 1 時間へずれ込む
 */
function trackDevice() {
  let running = 0;
  const end = () => void (running -= 1);
  const track = <T,>(work: Promise<T>): Promise<T> => {
    running += 1;
    return work.finally(end);
  };
  const open = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
    const transaction = open.apply(this, args);
    running += 1;
    for (const name of ["complete", "abort"]) transaction.addEventListener(name, end, { once: true });
    return transaction;
  });
  for (const name of ["encrypt", "decrypt", "sign", "digest"] as const) {
    const compute = crypto.subtle[name].bind(crypto.subtle) as (...args: unknown[]) => Promise<ArrayBuffer>;
    vi.spyOn(crypto.subtle, name).mockImplementation((...args: unknown[]) => track(compute(...args)));
  }
  return { running: () => running, track };
}

/** 少しずつ進める。進めるたびに、端末のデータベース・暗号・錠がすべて空くまで待つ。待たずに進めると、読み直しが混み具合だけ遅れ、数える 1 時間の端をまたぐ */
async function advance(seconds: number, running: () => number): Promise<void> {
  const isBusy = async () => {
    const { held, pending } = await locks.query();
    return running() + held.length + pending.length > 0;
  };
  const settled = async () => {
    do await turns(5);
    while (await isBusy());
  };
  for (let n = 0; n < seconds; n += STEP_SECONDS) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STEP_SECONDS * 1_000);
      await settled();
    });
    // act を抜けるときの描き直しも読み出しを始めるので、抜けた後にもう一度見る
    while (await isBusy()) await act(settled);
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
});
afterEach(async () => {
  vi.useRealTimers();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ["会話を開いたページ", "conversation", `/m/${MCH}/c/${SESSIONS[0]}/sessions/talk-0`],
  ["会話を開いていないページ", "other", "/"],
])("変化が無い 1 時間に%sが送る操作は、上限を確かめた一覧のとおりである", async (_name, page, url) => {
  const { sender, reset, sent } = recorder();
  const { running, track } = trackDevice();
  await openApp(url, (deps) => ({
    clock: createClock(),
    sender: () => sender,
    // ダミーの端末のデータは、見られる範囲の読み直しを送り手へ渡さない。本物と同じ読み手につなぐ
    offlineData: {
      open: () => track((async () => {
        const { db, keys } = await prepareDummyKeys();
        await db.put("login", { id: "login", userTag: keys.ownerTag, fingerprintTag: await tagOf(keys.tagKey, DUMMY_SESSION.fingerprint), ...(await seal(keys.key, {})) });
        return createDeviceView({ db, clock: createClock(), ...deviceBrowser(), owner: { ...DUMMY_SESSION, flagged: () => false }, send: sender, readers: createReaders(sender), connectivity: deps.connectivity, onAuth: () => {}, onStale: () => {} });
      })()),
    },
  }));
  // 開いた直後の読み出しを落ち着かせてから、1 時間を数える
  await advance(90, running);
  reset();
  await advance(HOUR_SECONDS, running);
  const [allowed, found] = [HOURS[page]!, sent()];
  const requestsOf = (rows: readonly Sent[]) => rows.map(({ operation, items, count }) => JSON.stringify([operation, count, items])).sort();
  expect(requestsOf(found)).toEqual(requestsOf(allowed));
}, 120_000);
