import { type LocalEnvAsk, type LocalEnvReport, sessionReport, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localEnvKey, type LocalEnvRow } from "@nd-factory/contracts/rows/local/local-envs";
import type { MachineStopMark } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { localEnvHandlers, localEnvsHeartbeat, localEnvStartsDropped, localEnvsWanted } from "../../src/modules/local/local-envs.ts";
import { bodyOf, heartbeatBody, newEnv, register, send } from "./machine-harness.ts";
import { delegation, GATE_KEY, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// ローカル検証環境の操作（docs/nd-factory/local-environment.md の「持ち主と寿命」「見せる相手の範囲」「NDF との分担」）

const ME = human(OWNER);
const TARGET = { machine_id: MCH, project_id: PRJ };
const NOT_FOUND = refusal(404, "not_found");
const WRITES = ["local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.serve", "local_envs.remove"] as const;
const SERVABLE = { runtime_features: ["local_environment", "local_environment_serve"] };
const SERVED_URL = "https://acme-pc.tail1234.ts.net:18081";

const STOP_MARK: MachineStopMark = { kind: "rest", generation: 3, stopped_at: "2026-12-21T03:30:00.000Z", from: "front", sessions: [], phase: "stopped", left: [] };
const REPORTED_STOP = { mark: STOP_MARK, progress: null, received_at: "2026-12-21T03:30:00.000Z" };

const setup = ({ on = true }: { readonly on?: boolean } = {}) => {
  const w = world();
  for (const machineId of [MCH, MCH2]) w.machine(machineId, OWNER, SERVABLE);
  const flag = (name: "local_environment" | "local_environment.serve", isOn: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on: isOn, updated_at: "2026-12-01T00:00:00.000Z" }));
  if (!on) flag("local_environment", false);
  const row = () => w.table.row("local", localEnvKey(TARGET));
  const list = async (who: Principal = ME, item: object = {}) => (await w.read(who, "local_envs.list", item)).items;
  return { ...w, flag, row, list };
};
const localMachines = (projectIds: readonly Id<"prj">[]): Principal => ({ ...(delegation(OWNER) as Extract<Principal, { kind: "delegation" }>), scope: { projectIds, operations: "manage", localMachines: true } });

describe("フィーチャートグル local_environment が Off の間", () => {
  it("一覧も操作も 404 feature_disabled で断り、行を変えない", async () => {
    const at = setup({ on: false });
    at.localEnv();
    const before = at.row();
    expect(await at.read(ME, "local_envs.list", {})).toEqual(refusal(404, "feature_disabled"));
    for (const operation of WRITES) expect(await at.read(ME, operation, TARGET)).toEqual(refusal(404, "feature_disabled"));
    expect(at.row()).toEqual(before);
  });

  it("連れて止めた検証環境の名前を、セッションの一覧に出さない", async () => {
    const at = setup({ on: false });
    at.session({ state: "stopped", stopped_local_env: "shop" });
    expect((await at.read(ME, "session_containers.list", {})).items[0]).not.toHaveProperty("stopped_local_env");
  });
});

describe("フィーチャートグル local_environment の既定", () => {
  it("値を決めていなければ On で、一覧を返す", async () => {
    const at = setup();
    at.localEnv();
    expect(await at.list()).toHaveLength(1);
  });
});

describe("一覧", () => {
  it("状態・止まった理由・メモリ・ストレージ・URL・コードの時刻を返し、合言葉は載せない", async () => {
    const at = setup();
    at.localEnv();
    at.localEnv({ machine_id: MCH2, state: "stopped", reason: "idle", gate_key: null, request: { kind: "start", requested_at: "2026-12-01T00:00:00.000Z" } });
    const items = await at.list();
    expect(items).toEqual([
      { ...TARGET, name: "shop", state: "running", reason: null, memory_mb: { total: 540, db: 60 }, storage_mb: { data: 1229, rebuildable: 4505 }, urls: { local: "http://shop.localhost:18081", tailnet: null }, code_at: "2026-12-01T00:00:00.000Z", requested: null, reported_at: "2026-12-01T00:00:00.000Z" },
      expect.objectContaining({ machine_id: MCH2, state: "stopped", reason: "idle", requested: "start" }),
    ]);
    expect(JSON.stringify(items)).not.toContain(GATE_KEY);
  });

  it("PC とプロジェクトで絞れる", async () => {
    const at = setup();
    at.localEnv();
    at.localEnv({ machine_id: MCH2 });
    at.localEnv({ project_id: OTHER_PRJ, name: "batch" });
    expect(await at.list(ME, { machine_id: MCH2 })).toMatchObject([{ machine_id: MCH2 }]);
    expect(await at.list(ME, { machine_id: MCH, project_id: OTHER_PRJ })).toMatchObject([{ name: "batch" }]);
  });

  it("同じチームの人・ほかの人には空で、委任には範囲に選んだプロジェクトの分だけを返す", async () => {
    const at = setup();
    at.localEnv();
    at.localEnv({ project_id: OTHER_PRJ, name: "batch" });
    for (const who of [human(MEMBER), human(OUTSIDER), delegation(OWNER)]) expect(await at.list(who)).toEqual([]);
    expect(await at.list(localMachines([PRJ]))).toMatchObject([{ name: "shop" }]);
    expect(await at.list(mission(OWNER))).toHaveLength(2);
  });
});

describe("開く", () => {
  it("本人には、開く先と合言葉を返す", async () => {
    const at = setup();
    at.localEnv();
    expect((await at.read(ME, "local_envs.open", TARGET)).item).toEqual({ ...TARGET, urls: { local: "http://shop.localhost:18081", tailnet: null }, gate_key: GATE_KEY });
  });

  it("本人のほかには、合言葉も、検証環境が在ることも返さない", async () => {
    const at = setup();
    at.localEnv();
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect(await at.read(who, "local_envs.open", TARGET)).toEqual(NOT_FOUND);
    // 自分の PC の ID を添えても、ほかの人の検証環境には届かない
    expect(await at.read(human(MEMBER), "local_envs.open", { ...TARGET, machine_id: MEMBER_MCH })).toEqual(NOT_FOUND);
    for (const who of [localMachines([PRJ]), mission(OWNER)]) expect(await at.read(who, "local_envs.open", TARGET)).toMatchObject({ status: 403, reason: "human_only" });
  });

  it("認可の印が外れても、委任とミッションの証明には合言葉を渡さない", async () => {
    const at = setup();
    at.localEnv();
    const open = localEnvHandlers({ flags: { isOn: async () => true } })["local_envs.open"]!;
    const as = async (principal: Principal) => JSON.stringify(await open(TARGET, { principal, db: at.db, clock: at.clock, requestScope: new Map() } as never));
    expect(await as(ME)).toContain(GATE_KEY);
    for (const who of [localMachines([PRJ]), mission(OWNER)]) expect(await as(who)).not.toContain(GATE_KEY);
  });

  it("プロジェクトのチームの席を外れた後は、開くことも動かすこともできず、止めることと消すことはできる", async () => {
    const at = setup();
    at.localEnv();
    await at.unseat(TEAM, OWNER);
    for (const operation of ["local_envs.open", "local_envs.start"]) expect(await at.read(ME, operation, TARGET)).toEqual(NOT_FOUND);
    for (const operation of ["local_envs.stop", "local_envs.remove"]) expect(await at.read(ME, operation, TARGET)).toMatchObject({ ok: true });
  });

  it.each(["preparing", "stopped", "failed"] as const)("%s なら 409 で断り、立ち上げない", async (state) => {
    const at = setup();
    at.localEnv({ state });
    expect(await at.read(ME, "local_envs.open", TARGET)).toEqual(refusal(409, "local_env_not_running"));
    expect(at.row()).toMatchObject({ state, request: null });
  });
});

describe("動かす・止める・消す", () => {
  it.each([
    ["start", "stopped"],
    ["start", "failed"],
    ["stop", "running"],
    ["stop", "preparing"],
    ["remove", "running"],
    ["remove", "stopped"],
  ] as const)("%s は、%s の検証環境の行に頼みを残し、状態は変えない", async (kind, state) => {
    const at = setup();
    at.localEnv({ state });
    expect((await at.read(ME, `local_envs.${kind}`, TARGET)).item).toEqual({ ...TARGET, requested: kind });
    expect(at.row()).toMatchObject({ state, version: 2, request: { kind, requested_at: new Date(at.now.ms).toISOString() } });
    expect(await at.list()).toMatchObject([{ state, requested: kind }]);
    // もう一度頼んでも、時刻を書き直さない
    at.now.ms += 1000;
    await at.read(ME, `local_envs.${kind}`, TARGET);
    expect(at.row()).toMatchObject({ version: 2 });
  });

  it.each([
    ["start", "running"],
    ["start", "preparing"],
    ["stop", "stopped"],
  ] as const)("%s は、もう %s なら頼みを残さずに成功を返す", async (kind, state) => {
    const at = setup();
    at.localEnv({ state });
    expect((await at.read(ME, `local_envs.${kind}`, TARGET)).item).toEqual({ ...TARGET, requested: null });
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it("後の頼みが前の頼みに代わり、消す頼みの後は、動かすことも止めることもできない", async () => {
    const at = setup();
    at.localEnv();
    await at.read(ME, "local_envs.stop", TARGET);
    await at.read(ME, "local_envs.start", TARGET);
    expect(at.row()).toMatchObject({ request: { kind: "start" } });
    await at.read(ME, "local_envs.remove", TARGET);
    for (const operation of ["local_envs.start", "local_envs.stop"]) expect(await at.read(ME, operation, TARGET)).toEqual(refusal(409, "local_env_removing"));
    expect(at.row()).toMatchObject({ request: { kind: "remove" } });
  });

  it("ほかの人は頼めず、無い検証環境と同じ理由で断る。委任には人だけの操作として断る", async () => {
    const at = setup();
    at.localEnv();
    for (const operation of WRITES) {
      expect(await at.read(human(MEMBER), operation, TARGET)).toEqual(NOT_FOUND);
      expect(await at.read(ME, operation, { ...TARGET, project_id: OTHER_PRJ })).toEqual(NOT_FOUND);
      expect(await at.read(localMachines([PRJ]), operation, TARGET)).toMatchObject({ status: 403, reason: "human_only" });
    }
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it("頼みを受け取れない版の PC では、動かす・止める・消すを runtime_outdated で断って頼みを残さず、写しだけで足りる「開く」は通す", async () => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: ["machine_stop"] });
    at.localEnv();
    for (const operation of ["local_envs.start", "local_envs.stop", "local_envs.remove"]) expect(await at.read(ME, operation, TARGET)).toEqual(refusal(409, "runtime_outdated"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
    expect((await at.read(ME, "local_envs.open", TARGET)).item).toMatchObject({ gate_key: GATE_KEY });
  });

  it("所有PC がオフラインか一時停止中なら、どの操作も断る", async () => {
    for (const over of [{ last_heartbeat_at: "2026-12-01T00:00:00.000Z" }, { paused: true }] as const) {
      const at = setup();
      at.machine(MCH, OWNER, over);
      at.localEnv();
      for (const operation of WRITES) expect(await at.read(ME, operation, TARGET)).toEqual(refusal(409, "machine_offline"));
    }
  });

  it.each([
    ["休ませた PC", { stop: REPORTED_STOP }],
    ["休ませる指示をまだ受けていない PC", { stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: "2026-12-21T03:30:00.000Z" } }],
  ] as const)("%sでは、動かす頼みを machine_stopped で断って残さず、止める・消す頼みは受ける（#3920）", async (_, over) => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: ["local_environment"], ...over });
    at.localEnv({ state: "stopped" });
    expect(await at.read(ME, "local_envs.start", TARGET)).toEqual(refusal(409, "machine_stopped"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
    at.localEnv({ state: "running" });
    for (const kind of ["stop", "remove"] as const) {
      expect((await at.read(ME, `local_envs.${kind}`, TARGET)).item).toEqual({ ...TARGET, requested: kind });
      expect(at.row()).toMatchObject({ request: { kind } });
    }
  });

  it("戻している途中の PC では、動かす頼みを受ける", async () => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: ["local_environment"], stop: { ...REPORTED_STOP, mark: { ...STOP_MARK, phase: "starting" } } });
    at.localEnv({ state: "stopped" });
    expect((await at.read(ME, "local_envs.start", TARGET)).item).toEqual({ ...TARGET, requested: "start" });
  });
});

describe("serve を始める", () => {
  it("本人が頼むまで頼みは無く、頼むと、動いている検証環境の行に頼みを残す", async () => {
    const at = setup();
    at.localEnv();
    expect(at.row()).toMatchObject({ request: null, urls: { tailnet: null } });
    expect((await at.read(ME, "local_envs.serve", TARGET)).item).toEqual({ ...TARGET, requested: "serve" });
    expect(at.row()).toMatchObject({ state: "running", version: 2, request: { kind: "serve", requested_at: new Date(at.now.ms).toISOString() } });
  });

  it("もう張ってあれば、頼みを残さずに成功を返す", async () => {
    const at = setup();
    at.localEnv({ urls: { local: "http://shop.localhost:18081", tailnet: SERVED_URL } });
    expect((await at.read(ME, "local_envs.serve", TARGET)).item).toEqual({ ...TARGET, requested: null });
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it.each(["preparing", "stopped", "failed"] as const)("%s なら断り、起こさない", async (state) => {
    const at = setup();
    at.localEnv({ state });
    expect(await at.read(ME, "local_envs.serve", TARGET)).toEqual(refusal(409, "local_env_not_running"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it.each([
    ["stop", "local_env_not_running"],
    ["start", "local_env_not_running"],
    ["remove", "local_env_removing"],
  ] as const)("%s の頼みが待っていれば断り、その頼みを消さない", async (kind, reason) => {
    const at = setup();
    at.localEnv({ request: { kind, requested_at: "2026-12-01T00:00:00.000Z" } });
    expect(await at.read(ME, "local_envs.serve", TARGET)).toEqual(refusal(409, reason));
    expect(at.row()).toMatchObject({ version: 1, request: { kind } });
  });

  it("serve を待つ間に動かす頼みが来ても serve の頼みは残り、止める頼みには代わる", async () => {
    const at = setup();
    at.localEnv();
    await at.read(ME, "local_envs.serve", TARGET);
    expect((await at.read(ME, "local_envs.start", TARGET)).item).toEqual({ ...TARGET, requested: null });
    expect(at.row()).toMatchObject({ request: { kind: "serve" } });
    await at.read(ME, "local_envs.stop", TARGET);
    expect(at.row()).toMatchObject({ request: { kind: "stop" } });
  });

  it("ミッションの証明と委任からは断る", async () => {
    const at = setup();
    at.localEnv();
    for (const who of [mission(OWNER), localMachines([PRJ])]) expect(await at.read(who, "local_envs.serve", TARGET)).toMatchObject({ status: 403, reason: "human_only" });
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it("serve を知らせない版の PC では runtime_outdated で断り、頼みを残さない", async () => {
    const at = setup();
    at.machine(MCH, OWNER, { runtime_features: ["local_environment"] });
    at.localEnv();
    expect(await at.read(ME, "local_envs.serve", TARGET)).toEqual(refusal(409, "runtime_outdated"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });

  it("プロジェクトのチームの席を外れた後は断る", async () => {
    const at = setup();
    at.localEnv();
    await at.unseat(TEAM, OWNER);
    expect(await at.read(ME, "local_envs.serve", TARGET)).toEqual(NOT_FOUND);
  });

  it("運用のトグルが Off の間は feature_disabled で断り、張ってある検証環境を止める頼みは受ける", async () => {
    const at = setup();
    at.flag("local_environment.serve", false);
    at.localEnv({ urls: { local: "http://shop.localhost:18081", tailnet: SERVED_URL } });
    expect(await at.read(ME, "local_envs.serve", TARGET)).toEqual(refusal(404, "feature_disabled"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
    expect((await at.read(ME, "local_envs.stop", TARGET)).item).toMatchObject({ requested: "stop" });
  });

  it("Tailscale のログイン情報を添えた頼みは、形に合わないものとして断る", async () => {
    const at = setup();
    at.localEnv();
    expect(await at.read(ME, "local_envs.serve", { ...TARGET, auth_key: "EXAMPLE" })).toMatchObject(refusal(400, "item_invalid"));
    expect(at.row()).toMatchObject({ version: 1, request: null });
  });
});

describe("セッションの停止の結果", () => {
  const stopped = (over: object = {}): SessionReport => sessionReport.parse({ session_id: SES, generation: 2, kind: "stopped", ...over });
  const stopping = () => {
    const at = setup();
    at.session({ state: "stopping", step: "stop", instruction: "stop", generation: 2 });
    return at;
  };

  it("連れて止めた検証環境の名前を残し、次に再開したときに消す", async () => {
    const at = stopping();
    expect(await sessionReportsCreate(at.db, MCH, [stopped({ local_env: "shop" })], at.now.ms)).toEqual(["recorded"]);
    expect((await at.read(ME, "session_containers.list", {})).items).toMatchObject([{ state: "stopped", stopped_local_env: "shop" }]);
    at.machine(MCH, OWNER, { containers: "ready" });
    expect(await at.read(ME, "session_containers.resume", { machine_id: MCH, session_id: SES })).toMatchObject({ ok: true });
    expect((await at.read(ME, "session_containers.list", {})).items[0]).not.toHaveProperty("stopped_local_env");
  });

  it("名前の無い知らせ（前の版の nd ランタイムも同じ）では、項目を付けない", async () => {
    const at = stopping();
    await sessionReportsCreate(at.db, MCH, [stopped()], at.now.ms);
    const [item] = (await at.read(ME, "session_containers.list", {})).items;
    expect(item).toMatchObject({ state: "stopped" });
    expect(item).not.toHaveProperty("stopped_local_env");
  });
});

// nd ランタイムが知らせる 1 件
const ENV = {
  name: "shop",
  state: "running",
  reason: null,
  memory_mb: { total: 540, db: 60 },
  storage_mb: null,
  urls: { local: "http://shop.localhost:18081", tailnet: null },
  code_at: "2026-12-10T03:00:00.000Z",
  gate_key: GATE_KEY,
} as const satisfies LocalEnvReport["env"];
const STOPPED_ENV = { ...ENV, state: "stopped", reason: "idle", gate_key: null } as const;

describe("nd ランタイムとの受け渡し", () => {
  const receiving = () => {
    const at = setup();
    const machine = { machine_id: MCH, user_id: OWNER };
    const report = (env: LocalEnvReport["env"], project_id = PRJ) => localEnvsHeartbeat(at.db, machine, [{ project_id, env }], [], at.now.ms);
    const settle = (ask: LocalEnvAsk) => localEnvsHeartbeat(at.db, machine, [], [ask], at.now.ms);
    return { ...at, report, settle, wanted: (canServe = true) => localEnvsWanted(at.db, machine, async () => canServe) };
  };

  it("本人の頼みを結果が届くまで渡し、済んだ結果で消す", async () => {
    const at = receiving();
    at.localEnv();
    expect(await at.wanted()).toEqual([]);
    await at.read(ME, "local_envs.stop", TARGET);
    const [ask] = await at.wanted();
    expect(ask).toEqual({ project_id: PRJ, kind: "stop", requested_at: new Date(at.now.ms).toISOString() });
    // 状態が届いただけでは、頼みは消えない
    await at.report(STOPPED_ENV);
    expect(await at.wanted()).toEqual([ask]);
    await at.settle(ask!);
    expect(await at.wanted()).toEqual([]);
    expect(await at.list()).toMatchObject([{ state: "stopped", reason: "idle", requested: null }]);
  });

  it("前の頼みの結果では、後から来た頼みは、同じ種類でも消えない", async () => {
    const at = receiving();
    at.localEnv();
    await at.read(ME, "local_envs.stop", TARGET);
    const [first] = await at.wanted();
    at.now.ms += 1000;
    await at.read(ME, "local_envs.start", TARGET);
    await at.settle(first!);
    expect(await at.wanted()).toMatchObject([{ kind: "start" }]);
    at.now.ms += 1000;
    await at.read(ME, "local_envs.stop", TARGET);
    await at.settle(first!);
    expect(await at.wanted()).toEqual([{ project_id: PRJ, kind: "stop", requested_at: new Date(at.now.ms).toISOString() }]);
  });

  it("初めて届いた検証環境は行を作り、次からは書き換え、受けた時刻を残す", async () => {
    const at = receiving();
    await at.report({ ...ENV, state: "preparing", gate_key: null });
    expect(await at.list()).toMatchObject([{ ...TARGET, name: "shop", state: "preparing", requested: null }]);
    at.now.ms += 1000;
    await at.report(ENV);
    expect(at.row()).toMatchObject({ ...ENV, version: 2, reported_at: new Date(at.now.ms).toISOString() });
    await at.report(STOPPED_ENV);
    expect(await at.list()).toMatchObject([{ state: "stopped", reason: "idle" }]);
  });

  it("最後に使った時刻と、始められなかったときの不足の量を一覧に出し、届かなくなったら消す", async () => {
    const at = receiving();
    await at.report({ ...STOPPED_ENV, state: "failed", reason: null, last_used_at: "2026-12-10T04:00:00.000Z", storage_shortage_mb: 3200 });
    expect(await at.list()).toMatchObject([{ state: "failed", last_used_at: "2026-12-10T04:00:00.000Z", storage_shortage_mb: 3200 }]);
    await at.report({ ...ENV, last_used_at: "2026-12-10T05:00:00.000Z" });
    const [item] = await at.list();
    expect(item).toMatchObject({ state: "running", last_used_at: "2026-12-10T05:00:00.000Z" });
    expect(item).not.toHaveProperty("storage_shortage_mb");
  });

  it("上限で始められなかった理由と、待っていることを一覧に出し、届かなくなったら消す", async () => {
    const at = receiving();
    const refused = { code: "memory_limit", capacity: { now: 4608, limit: 2048, unit: "MB", reduce: "shrink" } } as const;
    await at.report({ ...STOPPED_ENV, state: "failed", reason: null, refused });
    expect(await at.list()).toMatchObject([{ state: "failed", refused }]);
    const waiting = { code: "storage_reserving", resumes: false } as const;
    await at.report({ ...STOPPED_ENV, waiting });
    const [item] = await at.list();
    expect(item).toMatchObject({ waiting });
    expect(item).not.toHaveProperty("refused");
    await at.report(ENV);
    expect((await at.list())[0]).not.toHaveProperty("waiting");
  });

  it("serve の頼みは、渡してよい間だけ渡し、プロジェクトを使えなくなったら渡さない", async () => {
    const at = receiving();
    at.localEnv();
    await at.read(ME, "local_envs.serve", TARGET);
    expect(await at.wanted()).toMatchObject([{ project_id: PRJ, kind: "serve" }]);
    expect(await at.wanted(false)).toEqual([]);
    await at.unseat(TEAM, OWNER);
    expect(await at.wanted()).toEqual([]);
  });

  it("serve を張れなかった理由を一覧に出し、張れたら消して URL を出す", async () => {
    const at = receiving();
    for (const tailnet_unavailable of ["not_installed", "not_logged_in"] as const) {
      await at.report({ ...ENV, tailnet_unavailable });
      expect(await at.list()).toMatchObject([{ tailnet_unavailable, urls: { tailnet: null } }]);
    }
    await at.report({ ...ENV, urls: { ...ENV.urls, tailnet: SERVED_URL } });
    const [item] = await at.list();
    expect(item).toMatchObject({ urls: { tailnet: SERVED_URL } });
    expect(item).not.toHaveProperty("tailnet_unavailable");
  });

  it("届いた番号を本人の一覧に出し、委任・ミッションの証明・ほかの人には見せない", async () => {
    const at = receiving();
    await at.report({ ...ENV, opened_number: "2718281828459045" });
    const items = await at.list();
    expect(items).toMatchObject([{ state: "running", opened_number: "2718281828459045" }]);
    expect(JSON.stringify(items)).not.toContain(GATE_KEY);
    for (const who of [localMachines([PRJ]), mission(OWNER)]) {
      const [item] = await at.list(who);
      expect(item).toMatchObject({ name: "shop" });
      expect(item).not.toHaveProperty("opened_number");
    }
    for (const who of [human(MEMBER), human(OUTSIDER)]) expect(await at.list(who)).toEqual([]);
  });

  it("番号を知らせない版の nd ランタイムの知らせも受け、前の番号は残さない", async () => {
    const at = receiving();
    await at.report({ ...ENV, opened_number: "2718281828459045" });
    await at.report(ENV);
    const [item] = await at.list();
    expect(item).toMatchObject({ state: "running" });
    expect(item).not.toHaveProperty("opened_number");
  });

  it("動いていない検証環境の合言葉は残さない", async () => {
    const at = receiving();
    await at.report(ENV);
    await at.report({ ...STOPPED_ENV, gate_key: GATE_KEY });
    expect(at.row()).toMatchObject({ gate_key: null });
  });

  it("消し終えた知らせで、残っている頼みごと行を消す", async () => {
    const at = receiving();
    at.localEnv();
    await at.read(ME, "local_envs.remove", TARGET);
    await at.report(null);
    expect(at.row()).toBeUndefined();
    expect(await at.wanted()).toEqual([]);
  });

  it("ほかの所有PC の行は、書くことも消すことも頼みを読むこともできない", async () => {
    const at = receiving();
    const request = { kind: "stop", requested_at: "2026-12-01T00:00:00.000Z" } as const;
    const other = localEnvKey(at.localEnv({ machine_id: MCH2, request }));
    const before = at.table.row("local", other);
    await at.report(STOPPED_ENV);
    await at.settle({ project_id: PRJ, ...request });
    await at.report(null);
    expect(at.table.row("local", other)).toEqual(before);
    expect(await at.wanted()).toEqual([]);
  });

  it("持ち主が使えないプロジェクトの行は作らず、動いている状態も書かない", async () => {
    const at = receiving();
    await at.report(ENV, OTHER_PRJ);
    expect(await at.list()).toEqual([]);
    at.localEnv();
    await at.unseat(TEAM, OWNER);
    const before = at.row();
    await at.report({ ...ENV, name: "renamed" });
    expect(at.row()).toEqual(before);
  });

  it("プロジェクトを使えなくなった後も、動かす頼みは渡さずに、残った検証環境を止めて消せる", async () => {
    const at = receiving();
    at.localEnv({ state: "stopped", request: { kind: "start", requested_at: "2026-12-01T00:00:00.000Z" } });
    await at.unseat(TEAM, OWNER);
    expect(await at.wanted()).toEqual([]);
    await at.read(ME, "local_envs.stop", TARGET);
    expect(await at.wanted()).toMatchObject([{ kind: "stop" }]);
    await at.report(STOPPED_ENV);
    expect(at.row()).toMatchObject({ state: "stopped", reason: "idle" });
    await at.report(null);
    expect(at.row()).toBeUndefined();
  });
});

describe("ハートビートでの受け渡し", () => {
  const REQUEST = { kind: "stop", requested_at: "2026-12-11T03:00:00.000Z" } as const;
  const start = async ({ on = true, features = "local_environment", request = REQUEST, serveOn = true }: { readonly on?: boolean; readonly features?: string; readonly request?: LocalEnvRow["request"]; readonly serveOn?: boolean } = {}) => {
    const lines: string[] = [];
    const e = await newEnv({ logSink: (line) => lines.push(line) });
    const seeded = setup({ on });
    if (!serveOn) seeded.flag("local_environment.serve", false);
    seeded.localEnv({ request });
    for (const name of ["saas", "teams", "projects"] as const) for (const row of seeded.table.rows(name)) e.table.seed(name, row);
    e.table.seed("local", seeded.row() as never);
    let { token, nonce } = await register(e);
    const beat = async (over: Record<string, unknown> = {}) => {
      const response = await send(e, { body: heartbeatBody(over), token, nonce, features, version: "2026.1224.1200" });
      expect([response.statusCode, response.body]).toEqual([200, expect.any(String)]);
      token = String(bodyOf(response)["token"]);
      nonce = response.headers["DPoP-Nonce"] ?? nonce;
      return bodyOf(response);
    };
    return { e, lines, beat, row: () => e.table.row("local", localEnvKey(TARGET)) as LocalEnvRow | undefined };
  };
  const ASK = { project_id: PRJ, ...REQUEST };

  it("頼みを応答に載せ、同じ要求で届いた状態と結果を書いた後は載せない", async () => {
    const at = await start();
    expect((await at.beat())["local_envs_wanted"]).toEqual([ASK]);
    expect(await at.beat({ local_envs: [{ project_id: PRJ, env: STOPPED_ENV }], local_env_results: [ASK] })).not.toHaveProperty("local_envs_wanted");
    expect(at.row()).toMatchObject({ state: "stopped", reason: "idle", request: null });
  });

  it("一時停止の間は頼みを渡さず、状態と結果は受ける", async () => {
    const at = await start();
    expect(await at.beat({ paused: true })).not.toHaveProperty("local_envs_wanted");
    await at.beat({ paused: true, local_envs: [{ project_id: PRJ, env: STOPPED_ENV }], local_env_results: [ASK] });
    expect(at.row()).toMatchObject({ state: "stopped", request: null });
  });

  it.each([
    ["休ませた印が届いてから戻した", [{ stop: STOP_MARK }, {}]],
    ["終了して、戻している途中の印が初めて届いた", [{ stop: { ...STOP_MARK, kind: "quit", phase: "starting" } }, {}]],
    ["一時停止の間に休ませてから戻した", [{ paused: true, stop: STOP_MARK }, {}]],
  ] as const)("休ませる前に残っていた動かす頼みは、%s PC に渡さずに捨てる（#3920）", async (_, beats) => {
    const at = await start({ request: { ...REQUEST, kind: "start" } });
    for (const over of beats) expect(await at.beat(over)).not.toHaveProperty("local_envs_wanted");
    expect(at.row()).toMatchObject({ request: null });
  });

  it("PC の再起動からの再開では、残っていた動かす頼みを今と同じに渡す", async () => {
    const at = await start({ request: { ...REQUEST, kind: "start" } });
    expect((await at.beat({ stop: { ...STOP_MARK, from: "os", phase: "starting" } }))["local_envs_wanted"]).toEqual([{ ...ASK, kind: "start" }]);
  });

  it("戻した後の初めてのハートビートと並んで頼んだ分は、捨てない", async () => {
    const at = setup();
    at.localEnv({ request: { kind: "start", requested_at: new Date(at.now.ms).toISOString() } });
    await localEnvStartsDropped(at.db, MCH, at.now.ms);
    expect(at.row()).toMatchObject({ request: { kind: "start" } });
  });

  it.each(["stop", "remove"] as const)("休ませる前に残っていた %s の頼みは、休ませている間も戻した後も渡す（#3920）", async (kind) => {
    const at = await start({ request: { ...REQUEST, kind } });
    for (const over of [{ stop: STOP_MARK }, {}]) expect((await at.beat(over))["local_envs_wanted"]).toEqual([{ ...ASK, kind }]);
  });

  it.each([
    ["フィーチャートグルが Off の間", { on: false }],
    ["対応を知らせない nd ランタイム", { features: "context_extension" }],
  ] as const)("%sは、頼みを渡さず、状態も結果も書かない", async (_, options) => {
    const at = await start(options);
    const before = at.row();
    expect(await at.beat({ local_envs: [{ project_id: PRJ, env: STOPPED_ENV }], local_env_results: [ASK] })).not.toHaveProperty("local_envs_wanted");
    await at.beat({ local_envs: [{ project_id: PRJ, env: null }] });
    expect(at.row()).toEqual(before);
  });

  it.each([
    ["対応を知らせた nd ランタイムには渡す", "local_environment,local_environment_serve", true, 1],
    ["対応を知らせない nd ランタイムには渡さない", "local_environment", true, 0],
    ["運用のトグルが Off の間は渡さない", "local_environment,local_environment_serve", false, 0],
  ] as const)("行に残った serve の頼みは、%s", async (_, features, serveOn, count) => {
    const request = { kind: "serve", requested_at: REQUEST.requested_at } as const;
    const at = await start({ features, serveOn, request });
    expect((await at.beat())["local_envs_wanted"] ?? []).toEqual(count === 1 ? [{ project_id: PRJ, ...request }] : []);
    expect(at.row()).toMatchObject({ request });
  });

  it("届いた合言葉を、応答・ログ・操作の記録に残さない", async () => {
    const at = await start();
    const key = "EXAMPLE_".repeat(5);
    const response = await at.beat({ local_envs: [{ project_id: PRJ, env: { ...ENV, gate_key: key } }], placed_plugins: [{ session_id: SES, plugins: [] }] });
    expect(at.row()).toMatchObject({ gate_key: key });
    expect(at.lines).not.toEqual([]);
    expect(at.e.table.rows("audit")).not.toEqual([]);
    expect(JSON.stringify([response, at.lines, at.e.table.rows("audit")])).not.toContain(key);
  });
});
