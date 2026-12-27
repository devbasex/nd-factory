import { sessionReport, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localEnvKey } from "@nd-factory/contracts/rows/local/local-envs";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { localEnvHandlers } from "../../src/modules/local/local-envs.ts";
import { delegation, GATE_KEY, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, world } from "./world.ts";

// ローカル検証環境の操作（docs/nd-factory/local-environment.md の「持ち主と寿命」「見せる相手の範囲」「NDF との分担」）

const ME = human(OWNER);
const TARGET = { machine_id: MCH, project_id: PRJ };
const NOT_FOUND = refusal(404, "not_found");
const WRITES = ["local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.remove"] as const;

const setup = ({ on = true }: { readonly on?: boolean } = {}) => {
  const w = world();
  if (on) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "local_environment", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  const row = () => w.table.row("local", localEnvKey(TARGET));
  const list = async (who: Principal = ME, item: object = {}) => (await w.read(who, "local_envs.list", item)).items;
  return { ...w, row, list };
};
const localMachines = (projectIds: readonly Id<"prj">[]): Principal => ({ ...(delegation(OWNER) as Extract<Principal, { kind: "delegation" }>), scope: { projectIds, operations: "manage", localMachines: true } });

describe("フィーチャートグル local_environment が Off の間", () => {
  it("既定で Off で、一覧も操作も 404 feature_disabled で断り、行を変えない", async () => {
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

  it("所有PC がオフラインか一時停止中なら、どの操作も断る", async () => {
    for (const over of [{ last_heartbeat_at: "2026-12-01T00:00:00.000Z" }, { paused: true }] as const) {
      const at = setup();
      at.machine(MCH, OWNER, over);
      at.localEnv();
      for (const operation of WRITES) expect(await at.read(ME, operation, TARGET)).toEqual(refusal(409, "machine_offline"));
    }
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
