import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heartbeatRequest, type HeartbeatContainers, type HeartbeatResponse, type LocalEnvAsk } from "@nd-factory/contracts/machine-endpoint";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createFeatureFlagHolder } from "../src/feature-flags.ts";
import type { NdAppAsk, NdAppOutcome } from "../src/local-env/nd-app.ts";
import { STOP_FILE, stopMachine } from "../src/pc-stops.ts";
import type { RunBase } from "../src/run/base.ts";
import { localEnvNameFor } from "../src/run/local-env-work.ts";
import { createLocalEnvKeeper } from "../src/run/local-envs.ts";
import { fakeEnvDocker } from "./fixtures/env-docker.ts";
import { ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { fakeTailscale, LOGIN_SECRETS, TAILNET_HOST } from "./fixtures/fake-tailscale.ts";
import { inFlight } from "./fixtures/run-harness.ts";
import { MACHINE_ID } from "./support.ts";

// ローカル検証環境を、nd-app・API の頼み・セッションと PC の停止につなぐ所（#2948）。場面は docs/nd-factory/local-environment.md の
// 「止まるか動き続けるか」の表に対応する。Docker・時計・API の応答は偽物を使う

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SHOP = "prj_0190a0b0-0000-7000-8000-000000000001" as const;
const BLOG = "prj_0190a0b0-0000-7000-8000-000000000002" as const;
const DEFINITION = {
  version: 1,
  open: "web",
  services: { web: { image: "node:24", port: 3000, code: "/app", needs: ["db"] }, db: { image: "postgres:17", port: 5432, volumes: { data: "/var/lib/postgresql/data" } } },
};

const sentFields = z.object({ local_envs: heartbeatRequest.shape.local_envs, local_env_results: heartbeatRequest.shape.local_env_results });
type State = "running" | "paused" | "stopped";
let dir: string;
let clock: number;
let stage: StorageStage;
let freeBytes: number;
let fake: ReturnType<typeof fakeEnvDocker>;
/** セッションのコンテナ。消したものは無い */
let containers: Map<string, State>;
/** 始める・止める指示の途中のセッション */
let underway: Set<string>;
/** API が、始めるか動いているとみるセッションと、そのプロジェクト */
let places: Map<string, typeof SHOP | typeof BLOG>;
let outcomes: Map<string, NdAppOutcome>;
let isOn: boolean;
let isServeOn: boolean;
let tailscale: ReturnType<typeof fakeTailscale>;
/** ログに出したもの */
let logged: unknown[];
let isAllowed: boolean;
let nextId: number;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-run-local-envs-"));
  clock = Date.parse("2026-12-29T01:00:00Z");
  fake = fakeEnvDocker(() => clock);
  containers = new Map([[SES, "running"]]);
  underway = new Set();
  places = new Map([[SES, SHOP]]);
  outcomes = new Map();
  isOn = true;
  isServeOn = true;
  tailscale = fakeTailscale();
  logged = [];
  isAllowed = true;
  stage = "normal";
  freeBytes = 500e9;
  nextId = 0;
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

const listed = (): NonNullable<HeartbeatContainers["sessions"]> => [...containers].map(([session_id, state]) => ({ session_id: session_id as typeof SES, state }));
/** 裏の処理が落ち着くまで待つ。ファイルの読み書きが残る間は、その終わりを待つ */
const settle = async (): Promise<void> => {
  for (let quiet = 0; quiet < 10; quiet = inFlight() ? 0 : quiet + 1) await new Promise((resolve) => setImmediate(resolve));
};

/** nd ランタイムを起こす。もう一度呼ぶと、同じ状態ディレクトリで起き直す */
async function boot() {
  const featureFlags = createFeatureFlagHolder();
  const base = {
    dir,
    io: { env: {}, home: dir },
    machineId: MACHINE_ID,
    now: () => clock,
    // 待たせる上限は来ない
    sleep: async () => await new Promise<void>(() => undefined),
    signal: undefined,
    waker: { wake: () => undefined },
    log: (...entry: unknown[]) => void logged.push(entry),
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  } as unknown as RunBase;
  const keeper = await createLocalEnvKeeper(base, {
    docker: fake.docker,
    tailscale: tailscale.run,
    containersAllowed: () => isAllowed,
    featureFlags,
    space: { stage: () => stage, measure: async () => ({ freeBytes, totalBytes: 1000e9 }) },
    freeHosts: async () => ["127.0.0.1"],
    sessions: {
      manager: { state: async () => ({ state: "ready", sessions: listed(), free_memory_bytes: 0 }), reports: () => [], underway: () => [...underway] },
      jobs: { write_relay_result: async ({ request_id, outcome }) => (outcomes.set(request_id, outcome as NdAppOutcome), true) },
      containerOf: (sessionId) => `nd-${sessionId}`,
    },
  });
  const { area } = keeper;
  /** ハートビートを 1 回送り、応答を受ける。送った検証環境の欄を返す */
  const beat = async (wanted: readonly LocalEnvAsk[] = []) => {
    const sent = sentFields.parse(area.heartbeat?.());
    const response = {
      request_interval_seconds: 60,
      feature_flags: [
        { name: "local_environment", on: isOn },
        { name: "local_environment.serve", on: isServeOn },
      ],
      shared_document_places: [...places].map(([session_id, project_id]) => ({ session_id, place: { project_id } })),
      session_projects: [...places].map(([session_id, project_id]) => ({ session_id, project: { repositories: [{ github_repo: project_id === SHOP ? "acme/Shop" : "acme/blog", primary: true }] } })),
      local_envs_wanted: wanted,
    } as unknown as HeartbeatResponse;
    const body = area.heartbeat?.() ?? {};
    featureFlags.accept(response.feature_flags);
    area.heard?.(response, listed());
    area.reported?.(body as Parameters<NonNullable<typeof area.reported>>[0]);
    await settle();
    return sent;
  };
  const pass = async (ms: number): Promise<void> => {
    for (const end = clock + ms; clock < end; ) {
      clock = Math.min(end, clock + 4 * MINUTE);
      area.poll?.(clock);
      await settle();
    }
  };
  const pending = new Map<string, ReadonlyMap<string, string>>();
  /** セッションの中で nd-app を打つ */
  const app = async (op: NdAppAsk["op"], sessionId: string = SES): Promise<NdAppOutcome | undefined> => {
    nextId += 1;
    const request_id = `01890a5d-ac96-474b-8cce-${String(nextId).padStart(12, "0")}`;
    const ask = { request_id, op, ...(op === "up" ? { definition: DEFINITION, path: "/work/Shop" } : {}) };
    // まだ結果の無い頼みは、共有の場所に残っている
    const left = [...(pending.get(sessionId) ?? [])].filter(([id]) => !outcomes.has(id));
    const requests = new Map([...left, [request_id, JSON.stringify(ask)] as const]);
    pending.set(sessionId, requests);
    const reading = { container_id: sessionId as typeof SES, requests: new Map([["local-envs", requests]]), mark: null };
    await area.readRequests?.(reading, { container_id: sessionId as typeof SES, run: () => fake.docker });
    await settle();
    // 結果を書き戻した後に、古い読み取りが届いても、もう一度行わない
    await area.readRequests?.(reading, { container_id: sessionId as typeof SES, run: () => fake.docker });
    return outcomes.get(request_id);
  };
  /** セッションを指示で止める。連れて止めた検証環境の名前を返す */
  const stopSession = async (sessionId: string, isRestarting = false): Promise<string | null> => {
    clock += 1_000;
    containers.set(sessionId, "stopped");
    places.delete(sessionId);
    return await keeper.sessionStopped(sessionId, isRestarting);
  };
  await beat();
  return { area, app, beat, pass, stopSession, status: async () => ((await app("status")) as Extract<NdAppOutcome, { result: "status" }>).env };
}
const addSecond = (project: typeof SHOP | typeof BLOG = SHOP): void => {
  containers.set(SES2, "running");
  places.set(SES2, project);
};
const DATA = "nd-env_shop_db_data_data";
const ask = (kind: LocalEnvAsk["kind"], project_id: LocalEnvAsk["project_id"] = SHOP): LocalEnvAsk => ({ project_id, kind, requested_at: new Date(clock).toISOString() });

describe("ストレージの段階が「停止」に入ったとき", () => {
  it("次の間隔を待たずに storage の理由で止めて知らせ、データは残る", async () => {
    const at = await boot();
    await at.app("up");
    await at.pass(1);
    await at.beat();
    stage = "stop";
    // 前の判定から 60 秒たっていない
    await at.pass(1);
    expect(fake.alive()).toEqual([]);
    expect(fake.labeled.volume.has(DATA)).toBe(true);
    expect((await at.beat()).local_envs).toMatchObject([{ project_id: SHOP, env: { state: "stopped", reason: "storage", gate_key: null } }]);
  });

  it("空きが足りなければ待たせずに、今の値・上限・減らし方を返し、検証環境の写しにも出す", async () => {
    stage = "stop";
    freeBytes = 10e9;
    const at = await boot();
    const capacity = { now: 1006, limit: 975, unit: "GB", reduce: "remove" };
    expect(await at.app("up")).toMatchObject({ result: "refused", code: "storage_short", capacity });
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "failed", refused: { code: "storage_short", capacity } } }]);
  });
});

describe("待てば空く上限に達したとき", () => {
  /** ほかの 2 つのプロジェクトの検証環境を動かして、同時に動かせる数を使い切る */
  const fill = (): void => {
    for (const name of ["one", "two"]) fake.containers.set(`nd-env_${name}`, { env: name, status: "running", exit: 0, restarts: 0, startedAt: "" });
  };
  const LIMITS: [string, () => void, () => void][] = [
    ["storage_reserving", () => (isAllowed = false), () => (isAllowed = true)],
    ["storage_recovering", () => (stage = "stop"), () => (stage = "normal")],
    ["too_many", fill, () => fake.containers.delete("nd-env_two")],
  ];

  it.each(LIMITS)("nd-app up は断らずに待ち、空いたら頼み直さなくても立ち上がる（%s）", async (code, reach, free) => {
    reach();
    const at = await boot();
    expect(await at.app("up")).toBeUndefined();
    expect(fake.alive()).not.toContain("nd-env_shop");
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "preparing", waiting: { code, resumes: true } } }]);
    // 待っている間は、nd ランタイムの更新を止めない
    expect(at.area.busy?.()).toBe(false);
    await at.pass(MINUTE);
    expect([...outcomes.values()].filter(({ result }) => result === "refused")).toEqual([]);

    free();
    await at.pass(MINUTE);
    expect(fake.alive()).toContain("nd-env_shop");
    expect([...outcomes.values()]).toMatchObject([{ result: "status", env: { state: "running" } }]);
    expect((await at.beat()).local_envs?.[0]?.env).not.toHaveProperty("waiting");
  });

  it.each(LIMITS)("人が押した「動かす」は、待てばよいことを残して終え、空いても自動では動かず、もう一度押すと通る（%s）", async (code, reach, free) => {
    const at = await boot();
    await at.app("up");
    await at.app("stop");
    await at.beat();
    reach();
    const pressed = ask("start");
    await at.beat([pressed]);
    expect(await at.beat()).toMatchObject({ local_envs: [{ env: { state: "stopped", waiting: { code, resumes: false } } }], local_env_results: [pressed] });

    free();
    await at.pass(10 * MINUTE);
    expect(fake.alive()).not.toContain("nd-env_shop");
    await at.beat([ask("start")]);
    expect(fake.alive()).toContain("nd-env_shop");
    expect((await at.beat()).local_envs?.[0]?.env).not.toHaveProperty("waiting");
  });

  it("止める操作で頼みを取り下げ、空いても立ち上げない", async () => {
    isAllowed = false;
    const at = await boot();
    await at.app("up");
    await at.beat();
    await at.beat([ask("stop")]);
    expect([...outcomes.values()]).toMatchObject([{ result: "refused", code: "wait_ended" }]);
    // 一度も動いていない検証環境は残さない
    expect((await at.beat()).local_envs).toEqual([{ project_id: SHOP, env: null }]);
    isAllowed = true;
    await at.pass(MINUTE);
    expect(fake.alive()).toEqual([]);
  });

  it("頼んだセッションを止めると取り下げ、再起動なら待ち続ける", async () => {
    isAllowed = false;
    const at = await boot();
    await at.app("up");
    await at.stopSession(SES, true);
    await settle();
    expect(outcomes.size).toBe(0);
    await at.stopSession(SES);
    await settle();
    expect([...outcomes.values()]).toMatchObject([{ code: "wait_ended" }]);
  });

  it("待っている間に nd ランタイムが起き直しても、共有の場所に残る頼みを読んで待ち直し、空いたら立ち上げる", async () => {
    isAllowed = false;
    await (await boot()).app("up");
    nextId = 0;
    const at = await boot();
    expect(await at.app("up")).toBeUndefined();
    isAllowed = true;
    await at.pass(MINUTE);
    expect(fake.alive()).toContain("nd-env_shop");
  });

  it("nd-app が頼みを取り下げて共有の場所から消えたら、待つのをやめる", async () => {
    isAllowed = false;
    const at = await boot();
    await at.app("up");
    await at.area.readRequests?.({ container_id: SES, requests: new Map(), mark: null }, { container_id: SES, run: () => fake.docker });
    await settle();
    isAllowed = true;
    await at.pass(MINUTE);
    expect(fake.alive()).toEqual([]);
  });

  it("同時に動かせる数が空くのを待つ間の状態には、動いているものの名前を添える", async () => {
    const at = await boot();
    await at.app("up");
    places.set(SES2, BLOG);
    containers.set(SES2, "running");
    await at.beat();
    fake.containers.set("nd-env_other", { env: "other", status: "running", exit: 0, restarts: 0, startedAt: "" });
    expect(await at.app("up", SES2)).toBeUndefined();
    expect(await at.app("status", SES2)).toMatchObject({ env: { waiting: { code: "too_many", resumes: true } }, running: ["shop"] });
  });
});

describe("立ち上げる", () => {
  it("セッションを始めただけでは立ち上がらず、nd-app up で立ち上がって、状態と合言葉をハートビートで知らせる", async () => {
    const at = await boot();
    await at.pass(10 * MINUTE);
    expect(fake.alive()).toEqual([]);

    expect(await at.app("up")).toMatchObject({ result: "status", env: { name: "shop", state: "running", urls: { local: "http://shop.localhost:18081" } } });
    expect(fake.alive()).toEqual(["nd-env_shop_db", "nd-env_shop_web", "nd-env_shop"]);
    expect(JSON.stringify([...outcomes.values()])).not.toContain("key");
    expect((await at.beat()).local_envs).toMatchObject([{ project_id: SHOP, env: { state: "running", gate_key: expect.stringMatching(/^[\w-]{32,}$/) as string } }]);
    // 変わらなければ、もう載せない
    expect(await at.beat()).toEqual({});
  });

  it("API の頼みで動かし・止め・消し、済んだ頼みを返す。応答に載り続けても 2 回は行わない", async () => {
    const at = await boot();
    await at.app("up");
    await at.beat();
    const stop = ask("stop");
    await at.beat([stop]);
    expect(fake.alive()).toEqual([]);
    const stopped = await at.beat([stop]);
    expect(stopped).toMatchObject({ local_envs: [{ env: { state: "stopped", reason: "user", gate_key: null } }], local_env_results: [stop] });
    expect((await at.beat()).local_env_results).toBeUndefined();

    clock += MINUTE;
    await at.beat([ask("start")]);
    expect(fake.alive()).toHaveLength(3);
    await at.beat([ask("remove")]);
    expect(fake.labeled.volume.size).toBe(0);
    expect((await at.beat()).local_envs).toEqual([{ project_id: SHOP, env: null }]);
  });

  it("まだ扱えない serve の頼みが届いても、動いている検証環境を止めない", async () => {
    const at = await boot();
    await at.app("up");
    await at.beat();
    const running = fake.alive();
    await at.beat([ask("serve")]);
    expect(running).not.toEqual([]);
    expect(fake.alive()).toEqual(running);
  });

  it("この PC に無い検証環境への頼みは、無いと知らせて終える", async () => {
    const at = await boot();
    await at.beat([ask("start")]);
    expect(await at.beat()).toMatchObject({ local_envs: [{ project_id: SHOP, env: null }], local_env_results: [{ kind: "start" }] });
  });

  it("初めての環境定義のメモリの合計が上限を超えたら、今の値・上限・減らし方を返し、起動できない検証環境として出す", async () => {
    const at = await boot();
    fake.state.memoryGb = 0;
    const heavy = { ...DEFINITION, services: { ...DEFINITION.services, web: { ...DEFINITION.services.web, memory_mb: 4096 } } };
    const reading = { container_id: SES, requests: new Map([["local-envs", new Map([["01890a5d-ac96-474b-8cce-0000000000ff", JSON.stringify({ request_id: "01890a5d-ac96-474b-8cce-0000000000ff", op: "up", path: "/work/Shop", definition: heavy })]])]]), mark: null };
    await at.area.readRequests?.(reading, { container_id: SES, run: () => fake.docker });
    await settle();
    expect(outcomes.get("01890a5d-ac96-474b-8cce-0000000000ff")).toMatchObject({ result: "refused", code: "memory_limit", capacity: { limit: 2048, unit: "MB", reduce: "shrink" } });
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "failed", refused: { code: "memory_limit", capacity: { limit: 2048 } } } }]);
  });

  it("初めての環境定義が検査に外れたら、理由を返し、準備中の写しを残さない", async () => {
    const at = await boot();
    const id = "01890a5d-ac96-474b-8cce-0000000000fe";
    const reading = { container_id: SES, requests: new Map([["local-envs", new Map([[id, JSON.stringify({ request_id: id, op: "up", path: "/work/Shop", definition: { ...DEFINITION, open: "none" } })]])]]), mark: null };
    await at.area.readRequests?.(reading, { container_id: SES, run: () => fake.docker });
    await settle();
    expect(outcomes.get(id)).toMatchObject({ result: "refused", code: "definition" });
    expect((await at.beat()).local_envs?.filter(({ env }) => env !== null) ?? []).toEqual([]);
  });

  it("フィーチャートグルが Off の間は、nd-app も API の頼みも立てず、入口も置かない", async () => {
    isOn = false;
    const calls: string[] = [];
    const { docker } = fake;
    fake.docker = async (args, opts) => (calls.push(args.join(" ")), await docker(args, opts));
    const at = await boot();
    expect(await at.app("up")).toEqual({ result: "refused", code: "feature_off", details: [] });
    await at.beat([ask("start")]);
    expect(calls).toEqual([]);

    // On にすると入口を置き、Off に戻すと消す。前に動かしたものも、頼みでは起こさない
    isOn = true;
    await at.beat();
    expect(calls.filter((call) => call.includes("runtime nd-app"))).toHaveLength(1);
    await at.app("up");
    await at.app("stop");
    isOn = false;
    await at.beat([ask("start")]);
    expect(calls.at(-1)).toContain("rm -f /usr/local/bin/nd-app");
    expect(await at.app("up")).toMatchObject({ code: "feature_off" });
    expect(await at.beat([ask("start")])).toEqual({});
    expect(fake.alive()).toEqual([]);
  });

  it.each<[string, string, () => void]>([
    ["no_project", SES2, () => undefined],
    [
      "docker_failed",
      SES,
      () => {
        const { docker } = fake;
        fake.docker = async (args, opts) => (args[3] === "{{.Image}}" ? { code: 1, stdout: "", stderr: "" } : await docker(args, opts));
      },
    ],
  ])("立ち上げられなければ（%s）、理由を返し、何も起こさない", async (code, sessionId, given) => {
    given();
    const at = await boot();
    expect(await at.app("up", sessionId)).toEqual({ result: "refused", code, details: [] });
    expect(fake.alive()).toEqual([]);
  });

  it("起こしている間は準備中と知らせて nd ランタイムの更新を待たせ、nd-app remove で消すと、無くなったと知らせる", async () => {
    const at = await boot();
    let release = (): void => undefined;
    fake.state.hold = new Promise((resolve) => (release = resolve));
    expect(await at.app("up")).toBeUndefined();
    expect([at.area.busy?.(), at.area.unreported?.()]).toEqual([true, true]);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "preparing", gate_key: null } }]);
    release();
    fake.state.hold = null;
    await settle();
    expect([...outcomes.values()]).toMatchObject([{ result: "status", env: { state: "running" } }]);
    expect(at.area.busy?.()).toBe(false);

    expect(await at.app("remove")).toEqual({ result: "removed" });
    expect((await at.beat()).local_envs).toEqual([{ project_id: SHOP, env: null }]);
  });

  it("入口を置けなければ、次のハートビートで試し直し、置けたら繰り返さない", async () => {
    const { docker } = fake;
    const codes: number[] = [];
    fake.docker = async (args, opts) => {
      if (args[0] !== "exec") return await docker(args, opts);
      codes.push(codes.length === 0 ? 1 : 0);
      return { code: codes.at(-1)!, stdout: "", stderr: "" };
    };
    const at = await boot();
    await at.beat();
    await at.beat();
    expect(codes).toEqual([1, 0]);
  });

  it("名前は主リポジトリから作り、ほかのプロジェクトと重ねない", () => {
    expect(localEnvNameFor("acme/My_Shop.app", new Set())).toBe("my-shop-app");
    expect(localEnvNameFor("other/shop", new Set(["shop", "shop-2"]))).toBe("shop-3");
    expect(localEnvNameFor("acme/___", new Set())).toBe("app");
    expect(localEnvNameFor(undefined, new Set())).toBe("app");
  });
});

describe("受付に届いた番号", () => {
  const NUMBER = "2718281828459045";
  const shown = (sent: { local_envs?: readonly { env: { opened_number?: string | undefined } | null }[] | undefined }) => sent.local_envs?.map(({ env }) => env?.opened_number);

  it("届いたら、次の間隔を待たずにハートビートで知らせ、同じ番号は 2 回送らない", async () => {
    const at = await boot();
    await at.app("up");
    await at.beat();
    expect(at.area.unreported?.()).toBe(false);
    fake.opened(NUMBER);
    expect(at.area.unreported?.()).toBe(true);
    expect(shown(await at.beat())).toEqual([NUMBER]);
    expect(at.area.unreported?.()).toBe(false);
    expect((await at.beat()).local_envs).toBeUndefined();
    fake.opened("3141592653589793");
    expect(shown(await at.beat())).toEqual(["3141592653589793"]);
  });

  it("止めて起こし直した受付でも、nd ランタイムを起こし直した後でも読み、終えるときは読むのをやめる", async () => {
    const first = await boot();
    await first.app("up");
    await first.app("stop");
    expect(fake.followed()).toEqual([]);
    await first.app("up");
    expect(fake.followed()).toHaveLength(1);
    first.area.close?.();
    await settle();
    expect(fake.followed()).toEqual([]);
    // 起こし直す間に届いた番号も拾う
    fake.opened(NUMBER);
    const second = await boot();
    await second.pass(MINUTE);
    expect(shown(await second.beat())).toEqual([NUMBER]);
  });

  it("フィーチャートグルが Off になると、知らせない", async () => {
    const at = await boot();
    await at.app("up");
    isOn = false;
    await at.beat();
    fake.opened(NUMBER);
    expect(at.area.unreported?.()).toBe(false);
    expect((await at.beat()).local_envs).toBeUndefined();
  });
});

describe("止まるか動き続けるか", () => {
  it("最後のセッションを止めると止まって名前を返し、同じプロジェクトのほかのセッションが動いていれば止まらない", async () => {
    addSecond();
    const at = await boot();
    await at.app("up");
    expect(await at.stopSession(SES)).toBeNull();
    expect(fake.alive()).toHaveLength(3);
    expect(await at.stopSession(SES2)).toBe("shop");
    expect(fake.alive()).toEqual([]);
    expect(fake.labeled.volume.has("nd-env_shop_db_data_data")).toBe(true);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "stopped", reason: "last_session" } }]);
    // もう止まっていれば、次に止めたセッションの結果には添えない
    containers.set(SES, "running");
    expect(await at.stopSession(SES)).toBeNull();
  });

  it("ほかのプロジェクトのセッションは数えず、プロジェクトのまだ分からない動いているセッションは数える", async () => {
    addSecond(BLOG);
    const at = await boot();
    await at.app("up");
    containers.set("ses_01890a5d-ac96-774b-bcce-0000000000a3", "running");
    expect(await at.stopSession(SES)).toBeNull();
    expect(fake.alive()).toHaveLength(3);
    // 次の応答で、このプロジェクトのものでないと分かる
    await at.beat();
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toEqual([]);
  });

  it.each([
    ["落ちる", () => containers.set(SES, "stopped")],
    ["消える", () => containers.delete(SES)],
  ])("最後のセッションが%sと、次の見回りで止まる", async (_name, end) => {
    const at = await boot();
    await at.app("up");
    clock += MINUTE;
    fake.state.finishedAt = new Date(clock).toISOString();
    end();
    places.clear();
    await at.beat();
    await at.pass(2 * MINUTE);
    expect(fake.alive()).toEqual([]);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "stopped", reason: "last_session" } }]);
  });

  it("再起動の間・始める途中・一時停止と待機モードでは止まらない", async () => {
    const at = await boot();
    await at.app("up");
    // 止めている途中に見回りが来ても、再起動の途中でも止めない
    underway.add(SES);
    containers.set(SES, "stopped");
    await at.pass(4 * MINUTE);
    underway.delete(SES);
    expect(await at.stopSession(SES, true)).toBeNull();
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    // API が再開を指示した
    places.set(SES, SHOP);
    await at.beat();
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    containers.set(SES, "paused");
    await at.beat();
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    // 再開が取りやめになれば、動いているセッションが無い
    containers.set(SES, "stopped");
    places.clear();
    await at.beat();
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toEqual([]);
  });

  it("PC を休ませると、セッションの後に止まり、戻しても起きない。休ませている間は立ち上げない", async () => {
    const at = await boot();
    await at.app("up");
    const order: string[] = [];
    const docker: typeof fake.docker = async (args, opts) => {
      if (args[0] === "ps" && args.includes("status=running")) return ok(containers.get(SES) === "running" ? `${SES} acme/shop running\n` : "");
      if (args[0] === "stop") order.push(args[1]!);
      if (args[0] === "stop" && args[1] === `nd-${SES}`) {
        containers.set(SES, "stopped");
        // セッションが止まってから検証環境が止まるまでに見回りが来ても、最後のセッションが止まったとはみない
        clock += 1_000;
        await at.pass(2 * MINUTE);
        expect(fake.alive()).toHaveLength(3);
      }
      return args[0] === "ps" && !args.includes("--all") ? ok() : args[0] === "container" && args[3] === "{{.State.Running}}" ? ok("false") : await fake.docker(args, opts);
    };
    const deps = { dir, machineId: MACHINE_ID, collectorName: "nd-relay-collector", docker, reserveReady: async () => true, out: () => undefined, now: () => clock, wait: async () => undefined };
    expect(await stopMachine(deps, { force: true })).toBe(0);
    expect(order.indexOf(`nd-${SES}`)).toBeLessThan(order.findIndex((name) => name.startsWith("nd-env_shop")));
    expect(order.some((name) => name.startsWith("nd-env_shop"))).toBe(true);
    expect(fake.alive()).toEqual([]);
    expect(await at.app("up")).toMatchObject({ result: "refused", code: "machine_stopped" });
    await at.pass(2 * MINUTE);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "stopped", reason: "machine" } }]);

    await rm(join(dir, STOP_FILE));
    containers.set(SES, "running");
    await at.pass(10 * MINUTE);
    expect(fake.alive()).toEqual([]);
  });

  it("PC か Docker が再起動すると machine で止まり、自動では起きない", async () => {
    const at = await boot();
    await at.app("up");
    fake.state.reboot();
    containers.set(SES, "stopped");
    places.clear();
    clock += MINUTE;
    const again = await boot();
    await again.pass(2 * MINUTE);
    expect(fake.alive()).toEqual([]);
    expect((await again.beat()).local_envs).toMatchObject([{ env: { reason: "machine" } }]);
  });

  it("nd ランタイムだけが止まっても動き続け、その間に最後のセッションが止まっていれば、起きたときに止める", async () => {
    const at = await boot();
    await at.app("up");
    await at.pass(MINUTE);
    const again = await boot();
    await again.pass(2 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    // 起き直しても、受付の設定から同じ合言葉を知らせる
    expect((await again.beat()).local_envs?.[0]?.env?.gate_key).toMatch(/^[\w-]{32,}$/);

    clock += MINUTE;
    fake.state.finishedAt = new Date(clock).toISOString();
    containers.set(SES, "stopped");
    places.clear();
    clock += MINUTE;
    const last = await boot();
    await last.pass(MINUTE);
    expect(fake.alive()).toEqual([]);
    expect((await last.beat()).local_envs).toMatchObject([{ env: { reason: "last_session" } }]);
  });

  it("セッションが無いときに動かすと動き続け、後から始めたセッションが最後の 1 つとして止まれば止まる", async () => {
    const at = await boot();
    await at.app("up");
    await at.stopSession(SES);
    clock += MINUTE;
    await at.beat([ask("start")]);
    await at.pass(20 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    addSecond();
    await at.beat();
    await at.pass(4 * MINUTE);
    expect(await at.stopSession(SES2)).toBe("shop");
  });

  it("1 時間使わなければ止まり、データは残る。受付に届いた要求と nd-app の操作で数え直す", async () => {
    const at = await boot();
    await at.app("up");
    await at.pass(50 * MINUTE);
    fake.state.requested(clock);
    await at.pass(50 * MINUTE);
    expect((await at.status()).state).toBe("running");
    await at.pass(56 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    await at.pass(8 * MINUTE);
    expect(fake.alive()).toEqual([]);
    expect(await at.status()).toMatchObject({ state: "stopped", reason: "idle" });
    expect(fake.labeled.volume.has("nd-env_shop_db_data_data")).toBe(true);
  });

  it("スリープから戻った直後には止まらず、戻ったときから数え直す", async () => {
    const at = await boot();
    await at.app("up");
    await at.pass(4 * MINUTE);
    clock += 8 * HOUR;
    await at.pass(4 * MINUTE);
    expect(fake.alive()).toHaveLength(3);
    await at.pass(HOUR);
    expect(fake.alive()).toEqual([]);
  });

  it("残す覚え書きは、検証環境のあるプロジェクトのセッションだけで、合言葉を含まない", async () => {
    addSecond(BLOG);
    const at = await boot();
    await at.app("up");
    await at.pass(MINUTE);
    expect(JSON.parse(await readFile(join(dir, "local-env-sessions.json"), "utf8"))).toEqual([{ session_id: SES, project_id: SHOP, ended_at: null }]);
    expect(await readFile(join(dir, "local-envs.json"), "utf8")).not.toContain("key");
    // 読めない覚え書きは、無いものとして起きる
    await writeFile(join(dir, "local-env-sessions.json"), "{");
    await (await boot()).pass(MINUTE);
    expect(fake.alive()).toHaveLength(3);
  });
});

describe("API の頼みで張る Tailscale の serve", () => {
  const URL = `https://${TAILNET_HOST}:18081`;
  const servedPorts = (): string[] => Object.keys(tailscale.state.config.TCP ?? {});
  const booted = async () => {
    const at = await boot();
    await at.app("up");
    await at.beat();
    return at;
  };

  it("頼むまで張らず、頼むと受付のポートに張って、URL と済んだ頼みを知らせる", async () => {
    const at = await booted();
    await at.pass(5 * MINUTE);
    expect(tailscale.state.calls).toEqual([]);
    const serve = ask("serve");
    await at.beat([serve]);
    expect(servedPorts()).toEqual(["18081"]);
    expect(await at.beat([serve])).toMatchObject({ local_envs: [{ project_id: SHOP, env: { state: "running", urls: { tailnet: URL }, gate_key: expect.any(String) as string } }], local_env_results: [serve] });
  });

  it("止める頼みで外れ、URL が null に戻ったと知らせる", async () => {
    const at = await booted();
    await at.beat([ask("serve")]);
    await at.beat();
    await at.beat([ask("stop")]);
    expect(servedPorts()).toEqual([]);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "stopped", urls: { tailnet: null } } }]);
  });

  it.each<[string, () => void]>([
    ["not_installed", () => void (tailscale.state.isInstalled = false)],
    ["not_logged_in", () => void (tailscale.state.backend = "NeedsLogin")],
  ])("張れない理由（%s）を、動作中のまま知らせる", async (reason, given) => {
    const at = await booted();
    given();
    const serve = ask("serve");
    await at.beat([serve]);
    expect(await at.beat()).toMatchObject({ local_envs: [{ env: { state: "running", urls: { tailnet: null }, tailnet_unavailable: reason } }], local_env_results: [serve] });
    expect(servedPorts()).toEqual([]);
  });

  it("local_environment が Off の間は張らない", async () => {
    const at = await booted();
    isOn = false;
    await at.beat([ask("serve")]);
    expect(tailscale.state.calls).toEqual([]);
  });

  it("運用のトグルが Off の間は張らず、もう張ってあるものは止めるときに外れる", async () => {
    const at = await booted();
    isServeOn = false;
    await at.beat([ask("serve")]);
    expect(tailscale.state.calls).toEqual([]);
    isServeOn = true;
    clock += 1_000;
    await at.beat([ask("serve")]);
    expect(servedPorts()).toEqual(["18081"]);
    isServeOn = false;
    await at.beat([ask("stop")]);
    expect(servedPorts()).toEqual([]);
  });

  it("知らせる状態・覚え書き・ログに、Tailscale のログイン情報を入れない", async () => {
    const at = await booted();
    tailscale.state.isServable = false;
    await at.beat([ask("serve")]);
    clock += 1_000;
    tailscale.state.isServable = true;
    await at.beat([ask("serve")]);
    const told = JSON.stringify([await at.beat(), await readFile(join(dir, "local-envs.json"), "utf8"), logged]);
    expect(told).toContain(TAILNET_HOST);
    expect(told).toContain("local_env_serve_refused");
    for (const secret of LOGIN_SECRETS) expect(told).not.toContain(secret);
  });

  it("PC で終了すると、常駐が起きなくても外れ、外せなければ知らせる", async () => {
    const at = await booted();
    await at.beat([ask("serve")]);
    const lines: string[] = [];
    const docker: typeof fake.docker = async (args, opts) => (args[0] === "ps" && !args.includes("--all") ? ok() : args[0] === "container" && args[3] === "{{.State.Running}}" ? ok("false") : await fake.docker(args, opts));
    const deps = { dir, machineId: MACHINE_ID, collectorName: "nd-relay-collector", docker, tailscale: tailscale.run, reserveReady: async () => true, out: (line: string) => void lines.push(line), now: () => clock, wait: async () => undefined };
    tailscale.state.isAnswering = false;
    await stopMachine(deps, { force: true });
    expect(lines.some((line) => line.includes("serve"))).toBe(true);
    tailscale.state.isAnswering = true;
    await stopMachine(deps, { force: true });
    expect(servedPorts()).toEqual([]);
    await at.pass(2 * MINUTE);
    expect((await at.beat()).local_envs).toMatchObject([{ env: { state: "stopped", reason: "machine", urls: { tailnet: null } } }]);
  });
});
