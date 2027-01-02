import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { beforeEach, describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { pointedReleaseOf, releaseOf } from "../../src/modules/machines/runtime-updates.ts";
import { bodyOf, type Env, heartbeatBody, machineRowNow, MCH, newEnv, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";

// nd ランタイムの更新（#700）。フロントの 2 つの操作と、nd ランタイムとの受け渡しを、同じ表の上で通して確かめる。表と接続は偽

const PATH = "/v1/machine/runtime_updates/create";
const DOWNLOADS = { url: "https://nd.example.com/downloads/nd-runtime-0123456789ab.mjs", sha256: "a".repeat(64) };
const RELEASE = { version: "0.5.0", manifest: "example.manifest.jws", url: DOWNLOADS.url };
const MINUTE = 60_000;
const SUB = "acme-sub-1";
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const human: Principal = { kind: "human", userId: OWNER, cognitoSub: SUB, sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 };

async function setup(version = "0.4.0") {
  const e: Env = await newEnv();
  Object.assign(e.deps, { release: RELEASE, downloads: DOWNLOADS });
  e.table.seed("users", { pk: `COGNITO#${SUB}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: SUB, user_id: OWNER, bound_auth_time: BOUND_AT });
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createMachineHandlers(e.deps),
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    auth: { cognito: null, webhookSecret: null, clock: e.deps.clock, readers: { userOfSubject: async () => null, loginState: async () => ({ binding: null, revocation: null }), cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, mission: async () => null, connectedSession: async () => null } },
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  const call = async (operation: string, item: object, principal: Principal = human) => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return result.kind === "items" ? (result.items[0] as Record<string, unknown>) : (result as unknown as Record<string, unknown>);
  };
  let { token, nonce } = await register(e);
  const post = async (path: string, body: unknown, options: { version?: string; features?: string } = {}) => {
    const response = await send(e, { path, body, token, nonce, version: options.version ?? version, ...(options.features === undefined ? {} : { features: options.features }) });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return { status: response.statusCode, body: replied };
  };
  const at = {
    e,
    call,
    ask: (report?: object, options: { version?: string; features?: string } = {}) => post(PATH, report === undefined ? {} : { report }, options),
    heartbeat: (options: { version?: string; features?: string } = {}) => post("/v1/machine/heartbeats/create", heartbeatBody(), options),
    press: (principal: Principal = human) => call("machine_runtime.update", { machine_id: MCH }, principal),
    auto: (enabled: boolean) => call("machine_auto_update.update", { machine_id: MCH, enabled }),
    view: async () => ((await call("machines.list", {}))["items"] as Record<string, unknown>[])[0]?.["runtime_update"] as Record<string, unknown>,
  };
  await at.heartbeat();
  return at;
}

let at: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  at = await setup();
});

describe("日付のバージョン", () => {
  const DATED = { version: "2026.1216.2230", manifest: "example.manifest.jws", url: DOWNLOADS.url };
  const FEATURES = "runtime_update,consultation,continue_run";

  it("0.13 の PC を、フロントのボタンでも自動でも日付のバージョンへ上げる", async () => {
    at = await setup("0.13.3");
    Object.assign(at.e.deps, { release: DATED });
    expect((await at.ask()).body).toMatchObject({ wanted: "auto", release: { version: DATED.version } });
    expect(await at.press()).toEqual({ ok: true, item: { machine_id: MCH, version: DATED.version } });
    expect((await at.ask()).body).toMatchObject({ wanted: "requested", release: { version: DATED.version } });
    await at.heartbeat({ version: DATED.version, features: FEATURES });
    expect(await at.view()).toMatchObject({ available_version: null, supported: true, state: { phase: "succeeded", version: DATED.version } });
  });

  it("日付のバージョンの PC には、0.x も同じバージョンも勧めず、年をまたいだ次は勧める", async () => {
    const dated = { version: "2026.1231.2359", features: FEATURES };
    for (const version of ["0.13.3", "2026.1231.2359", "2026.1231.903"]) {
      Object.assign(at.e.deps, { release: { ...DATED, version } });
      expect((await at.ask(undefined, dated)).body).toMatchObject({ wanted: null });
      expect((await at.heartbeat(dated)).body).not.toHaveProperty("has_runtime_update");
      expect(await at.view()).toMatchObject({ available_version: null });
    }
    Object.assign(at.e.deps, { release: { ...DATED, version: "2027.101.3" } });
    expect((await at.ask(undefined, dated)).body).toMatchObject({ wanted: "auto", release: { version: "2027.101.3" } });
  });

  it("知らせた機能をマシンの行に書き、0.x へ戻ったら、番号から決めた機能に置き換える", async () => {
    await at.heartbeat({ version: DATED.version, features: "runtime_update,later_feature" });
    expect(machineRowNow(at.e)).toMatchObject({ runtime_version: DATED.version, runtime_features: ["runtime_update", "later_feature"] });
    await at.heartbeat({ version: "0.8.0" });
    expect(machineRowNow(at.e)).toMatchObject({ runtime_version: "0.8.0", runtime_features: ["runtime_update", "consultation"] });
  });
});

describe("コンテナの部分の更新（#1765）", () => {
  it("機能 runtime_container を知らせた版にだけ、自動の更新がオンかを返す", async () => {
    Object.assign(at.e.deps, { release: { version: "2026.1216.2230", manifest: "example.manifest.jws", url: DOWNLOADS.url } });
    const dated = { version: "2026.1216.2230", features: "runtime_update,runtime_container" };
    expect((await at.ask(undefined, dated)).body).toMatchObject({ wanted: null, auto_update: true });
    expect((await at.ask(undefined, { ...dated, features: "runtime_update" })).body).not.toHaveProperty("auto_update");
    await at.auto(false);
    expect((await at.ask(undefined, dated)).body).toMatchObject({ wanted: null, auto_update: false });
  });
});

describe("フロントの「更新する」", () => {
  it("求めると PC に入れる版を返し、知らせた段階と、新しい版で届いたことを一覧に出す", async () => {
    await at.auto(false);
    expect(await at.view()).toEqual({ available_version: "0.5.0", supported: true, auto: false, state: null });
    expect((await at.ask()).body).toMatchObject({ wanted: null });
    expect((await at.heartbeat()).body).not.toHaveProperty("has_runtime_update");

    expect(await at.press()).toEqual({ ok: true, item: { machine_id: MCH, version: "0.5.0" } });
    expect(await at.view()).toMatchObject({ state: { phase: "requested", version: "0.5.0", problem: null } });
    expect((await at.heartbeat()).body).toMatchObject({ has_runtime_update: true });
    expect((await at.ask()).body).toMatchObject({ wanted: "requested", release: { version: "0.5.0", url: DOWNLOADS.url, manifest: RELEASE.manifest } });

    const startedAt = new Date(at.e.clock.ms).toISOString();
    at.e.clock.ms += 5_000;
    for (const phase of ["fetching", "verifying", "replacing", "restarting"]) {
      expect((await at.ask({ phase, version: "0.5.0" })).status).toBe(200);
      expect(await at.view()).toMatchObject({ state: { phase, started_at: startedAt } });
    }
    await at.heartbeat({ version: "0.5.0" });
    expect(await at.view()).toMatchObject({ available_version: null, state: { phase: "succeeded", version: "0.5.0", problem: null } });
  });

  it("求めたばかりの間は、一覧を読むたびに PC を起こす", async () => {
    at.e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: "8e2b5f7d-a042-4b6e-8d9f-3c5a7b9d1e4f", user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: BOUND_AT, expire_at: Math.floor(at.e.clock.ms / 1000) + 3600 }));
    await at.view();
    expect(at.e.connections.posted).toEqual([]);
    await at.press();
    await at.view();
    expect(at.e.connections.posted).toEqual([{ connectionId: "conn-1", data: JSON.stringify({ type: "update" }) }]);
  });

  it("新しい版が無い・フロントからの更新を受けられない版・ほかの人のマシン・委任を断る", async () => {
    await at.heartbeat({ version: "0.5.0" });
    expect(await at.press()).toMatchObject({ ok: false, status: 409, reason: "runtime_update_unavailable" });
    await at.heartbeat({ version: "0.3.0" });
    expect(await at.view()).toMatchObject({ available_version: "0.5.0", supported: false });
    expect(await at.press()).toMatchObject({ ok: false, status: 409, reason: "runtime_outdated" });
    expect((await at.heartbeat({ version: "0.3.0" })).body).not.toHaveProperty("has_runtime_update");
    await at.heartbeat();
    const other: Principal = { ...human, userId: "usr_01890a5d-ac96-774b-bcce-0000000000ff", cognitoSub: "acme-sub-2" };
    at.e.table.seed("users", { pk: "COGNITO#acme-sub-2", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub-2", user_id: other.userId, bound_auth_time: BOUND_AT });
    expect(await at.press(other)).toMatchObject({ ok: false, status: 404 });
    const delegation: Principal = { kind: "delegation", userId: OWNER, delegationId: "dlg_01890a5d-ac96-774b-bcce-00000000001e", scope: { operations: "read", projectIds: [], localMachines: true }, clientName: "acme-agent" };
    expect(await at.press(delegation)).toMatchObject({ status: 403 });
    expect(machineRowNow(at.e)?.["runtime_update"]).toBeUndefined();
  });

  it("求めたまま 10 分進まなければ、応答が無いと出す。PC がつながれば入れる", async () => {
    await at.press();
    at.e.clock.ms += 10 * MINUTE + 1;
    expect(await at.view()).toMatchObject({ state: { phase: "failed", problem: "no_response" } });
    expect((await at.ask()).body).toMatchObject({ wanted: "requested" });
  });
});

describe("自動の更新", () => {
  it("何も決めていない PC には、求めなくても入れる版を返す", async () => {
    expect((await at.heartbeat()).body).toMatchObject({ has_runtime_update: true });
    expect((await at.ask()).body).toMatchObject({ wanted: "auto" });
  });

  it("失敗した版は自動でくり返さない。取得できなかったときだけ 10 分の後にやり直す。フロントで求めれば、もう一度入れる", async () => {
    const fail = (problem: string) => at.ask({ phase: "failed", version: "0.5.0", problem });
    expect((await fail("fetch_failed")).body).toMatchObject({ wanted: null });
    at.e.clock.ms += 10 * MINUTE + 1;
    expect((await at.ask()).body).toMatchObject({ wanted: "auto" });
    await fail("rolled_back");
    at.e.clock.ms += 10 * MINUTE + 1;
    expect((await at.ask()).body).toMatchObject({ wanted: null });
    expect(await at.view()).toMatchObject({ state: { phase: "failed", problem: "rolled_back" } });
    await at.press();
    expect((await at.ask()).body).toMatchObject({ wanted: "requested" });
  });

  it("署名したマニフェストがまだ無い設置では、更新を勧めない", async () => {
    Object.assign(at.e.deps, { release: null });
    expect((await at.heartbeat()).body).not.toHaveProperty("has_runtime_update");
    expect((await at.ask()).body).toMatchObject({ release: null, wanted: null });
  });
});

describe("最小の版より古い PC", () => {
  it("ハートビートは 426 で断るが、更新の受け渡しは受け、フロントには古い版のまま届いていると出す", async () => {
    Object.assign(at.e.deps, { limits: { ...at.e.deps.limits, minRuntimeVersion: "0.5.0" } });
    expect((await at.heartbeat()).status).toBe(426);
    at.e.clock.ms += 20 * MINUTE;
    expect((await at.ask()).body).toMatchObject({ wanted: "auto", release: { version: "0.5.0" } });
    expect(machineRowNow(at.e)).toMatchObject({ runtime_version: "0.4.0", last_heartbeat_at: new Date(at.e.clock.ms).toISOString() });
  });
});

describe("Release Manifest を渡す（#3496）", () => {
  const DATED = { version: "2026.1228.524", manifest: "example.manifest.jws", url: DOWNLOADS.url };
  const LEGACY = { version: "2026.1228.500", features: "runtime_update" };
  const KNOWING = { ...LEGACY, features: "runtime_update,release_manifest" };
  const POINTED = "12.21.1-dev.3";
  const point = (value: string) => Object.assign(at.e.deps, { release: DATED, pointedRelease: pointedReleaseOf(value, DOWNLOADS.url) });
  /** 更新があるかの 3 つの判定。知らせた版と機能で、ハートビート・一覧・更新を求める操作を順に通す */
  const judged = async (runtime: { version: string; features: string }) => ({
    heartbeat: (await at.heartbeat(runtime)).body["has_runtime_update"] ?? false,
    list: (await at.view())["available_version"],
    press: await at.press(),
  });

  it("指し先の版が SemVer なら、知らせる PC には Release Manifest を、知らせない PC には年月日の版を渡す", async () => {
    point(`1042,${POINTED}`);
    const knowing = (await at.ask(undefined, KNOWING)).body;
    expect(knowing).toMatchObject({ release: null, release_manifest: { version: POINTED, url: "https://nd.example.com/releases/1042.jws", switched: false }, wanted: "auto" });
    const legacy = (await at.ask(undefined, LEGACY)).body;
    expect(legacy).toMatchObject({ release: DATED, wanted: "auto" });
    expect(legacy).not.toHaveProperty("release_manifest");
  });

  it.each([["年月日の番号", "1042,2026.1229.100"], ["まだ無い", ","], ["通し番号だけ", "1042,"]])("指し先の版が%sの間は、どの PC にも年月日の版を渡し、番号の大小で比べる", async (_, value) => {
    point(value);
    for (const runtime of [KNOWING, LEGACY]) {
      const { body } = await at.ask(undefined, runtime);
      expect(body).toMatchObject({ release: DATED, wanted: "auto" });
      expect(body).not.toHaveProperty("release_manifest");
      const newer = { ...runtime, version: "2026.1229.1" };
      expect(await judged(newer)).toEqual({ heartbeat: false, list: null, press: { ok: false, status: 409, reason: "runtime_update_unavailable" } });
    }
  });

  it("今の版が年月日の番号で数が大きくても、3 つの判定とも更新があり、指し先と同じなら 3 つとも無い", async () => {
    point(`1042,${POINTED}`);
    expect(await judged(KNOWING)).toEqual({ heartbeat: true, list: POINTED, press: { ok: true, item: { machine_id: MCH, version: POINTED } } });
    expect(await judged({ ...KNOWING, version: POINTED })).toEqual({ heartbeat: false, list: null, press: { ok: false, status: 409, reason: "runtime_update_unavailable" } });
  });

  it("求めた更新は、年月日の番号のままのハートビートでは済まず、指し先の版で届いたら済む", async () => {
    point(`1042,${POINTED}`);
    await at.auto(false);
    await at.heartbeat(KNOWING);
    await at.press();
    expect((await at.heartbeat(KNOWING)).body).toMatchObject({ has_runtime_update: true });
    expect(await at.view()).toMatchObject({ state: { phase: "requested", version: POINTED } });
    expect((await at.ask(undefined, KNOWING)).body).toMatchObject({ wanted: "requested" });
    await at.heartbeat({ ...KNOWING, version: POINTED });
    expect(await at.view()).toMatchObject({ available_version: null, state: { phase: "succeeded", version: POINTED } });
  });

  it("最小の版を下回る PC も、通し番号を知らせなくても、更新の受け渡しは拒まず年月日の版を渡す", async () => {
    point(`1042,${POINTED}`);
    Object.assign(at.e.deps, { limits: { ...at.e.deps.limits, minRuntimeVersion: "2026.1228.524" } });
    expect((await at.heartbeat(LEGACY)).status).toBe(426);
    // 数は小さくても、dev の番号は年月日の番号より新しい
    expect((await at.heartbeat({ ...KNOWING, version: POINTED })).status).toBe(200);
    expect(await at.ask(undefined, LEGACY)).toMatchObject({ status: 200, body: { release: { version: DATED.version }, wanted: "auto" } });
  });
});

describe("反映が失敗して、指し先が古い版へ戻ったとき（#4225）", () => {
  const FEATURES = "runtime_update,release_manifest";
  const [OLD, NOW, NEXT] = ["13.0.7-dev.4", "13.0.7-dev.6", "13.0.7-dev.10"];
  const PC = { version: NOW, features: FEATURES };
  const UNAVAILABLE = { ok: false, status: 409, reason: "runtime_update_unavailable" };
  const point = (version: string, over: object = {}) => Object.assign(at.e.deps, { pointedRelease: { ...pointedReleaseOf(`1042,${version}`, DOWNLOADS.url), ...over } });
  const expectQuiet = async () => {
    expect((await at.heartbeat(PC)).body).not.toHaveProperty("has_runtime_update");
    expect((await at.ask(undefined, PC)).body).toMatchObject({ wanted: null });
    expect(await at.view()).toMatchObject({ available_version: null, state: null });
  };

  it("新しい版の PC には、自動でも「更新する」でも古い版を入れず、知らせもエラーも出さない。より新しい版が配られると入れる", async () => {
    point(OLD);
    await expectQuiet();
    expect(await at.press()).toEqual(UNAVAILABLE);
    point(NEXT);
    expect((await at.heartbeat(PC)).body).toMatchObject({ has_runtime_update: true });
    expect((await at.ask(undefined, PC)).body).toMatchObject({ wanted: "auto", release_manifest: { version: NEXT } });
    expect(await at.view()).toMatchObject({ available_version: NEXT });
  });

  it.each(["signature_invalid", "version_refused"])("古い版を断った失敗（%s）を、ハートビートでも更新の受け渡しでも成功に書き換えず、フロントにも出さない", async (problem) => {
    point(OLD);
    await at.heartbeat(PC);
    await at.ask({ phase: "failed", version: OLD, problem }, PC);
    await expectQuiet();
    await expectQuiet();
    expect(machineRowNow(at.e)?.["runtime_update"]).toMatchObject({ phase: "failed", version: OLD, problem });
    point(NEXT);
    expect((await at.ask(undefined, PC)).body).toMatchObject({ wanted: "auto" });
  });

  it.each(["heartbeat", "ask"] as const)("失敗した版を手順で入れ直すと、最初に届いたのが %s でも成功にする", async (first) => {
    point(NEXT);
    await at.heartbeat(PC);
    await at.ask({ phase: "failed", version: NEXT, problem: "signature_invalid" }, PC);
    await at.heartbeat(PC);
    expect(await at.view()).toMatchObject({ available_version: NEXT, state: { phase: "failed", problem: "signature_invalid" } });
    const reinstalled = { ...PC, version: NEXT };
    await (first === "heartbeat" ? at.heartbeat(reinstalled) : at.ask(undefined, reinstalled));
    await at.heartbeat(reinstalled);
    expect(await at.view()).toMatchObject({ available_version: null, state: { phase: "succeeded", version: NEXT } });
  });

  it("求めた更新が始まる前に指し先が戻ったら、応答が無いとは出さない", async () => {
    point(NEXT);
    await at.heartbeat(PC);
    await at.press();
    point(OLD);
    at.e.clock.ms += 10 * MINUTE + 1;
    await expectQuiet();
  });

  it("PC が版の条件で断った版は、もう勧めず、理由だけを出す", async () => {
    point(NEXT);
    await at.heartbeat(PC);
    await at.ask({ phase: "failed", version: NEXT, problem: "version_refused" }, PC);
    expect(await at.view()).toMatchObject({ available_version: null, state: { phase: "failed", problem: "version_refused" } });
    expect(await at.press()).toEqual(UNAVAILABLE);
  });

  it("本人がチャンネルを替えたときは、番号が小さい版でも入れ替える", async () => {
    point("13.0.6", { switched: true });
    expect((await at.heartbeat(PC)).body).toMatchObject({ has_runtime_update: true });
    expect((await at.ask(undefined, PC)).body).toMatchObject({ wanted: "auto", release_manifest: { version: "13.0.6", switched: true } });
    expect(await at.press()).toMatchObject({ ok: true, item: { version: "13.0.6" } });
  });
});

describe("要求と環境変数の形", () => {
  it("理由の無い失敗と、知らない段階を 400 にする", async () => {
    expect((await at.ask({ phase: "failed", version: "0.5.0" })).status).toBe(400);
    expect((await at.ask({ phase: "requested", version: "0.5.0" })).status).toBe(400);
  });

  it("環境変数の版とマニフェストを読む。版だけでもよく、空か版でなければ null", () => {
    const manifest = `h.${Buffer.from(JSON.stringify({ version: "0.5.0", sha256: "b".repeat(64) })).toString("base64url")}.s`;
    // 踏み台の版は今の配布物と違うファイルなので、取得の元はマニフェストから決める
    expect(releaseOf(`0.5.0,${manifest}`, DOWNLOADS.url)).toEqual({ version: "0.5.0", manifest, url: "https://nd.example.com/downloads/nd-runtime-bbbbbbbbbbbb.mjs" });
    expect(releaseOf("0.5.0", DOWNLOADS.url)).toEqual({ version: "0.5.0", manifest: null, url: null });
    expect(releaseOf(null, DOWNLOADS.url)).toBeNull();
    expect(releaseOf(`latest,${manifest}`, DOWNLOADS.url)).toBeNull();
  });
});
