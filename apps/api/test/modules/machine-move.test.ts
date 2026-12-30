import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { MACHINE_SPLIT } from "@nd-factory/contracts/rows/local/machine-parts";
import { createDpopProof, DPOP_JTI_WINDOW_MS } from "@nd-factory/core/dpop";
import { describe, expect, it } from "vitest";
import { readMachine, sha256Hex } from "../../src/modules/machines/rows.ts";
import { stateWrites } from "../../src/modules/machines/machine-form.ts";
import { socketConnect } from "../../src/modules/machines/socket.ts";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import { bodyOf, changeMachine, type Env, heartbeatBody, MCH, newEnv, nextJti, NOW, OWNER, send, serverNonceOf, SOCKET_URL, storedMachine, tokenOf } from "./machine-harness.ts";
import { busyMachine, type Meter, meterOf } from "./read-units-harness.ts";

// 前の形で動いている PC の次の要求が、マシンの行を分けた形へ移すこと（#3663）と、要求の確かめに読む量

const MIN = 60_000;
const NONCE = "nonce-0";

type Form = { readonly keepsWhole?: boolean };

/** 前の形のまま動いている PC。次の要求がまだ届いていない */
async function waiting(machine: Partial<MachineRow> = {}, form: Form = {}) {
  const e = await newEnv({ machine: { state: "online", server_nonce: NONCE, last_heartbeat_at: new Date(NOW - MIN).toISOString(), ...machine }, ...form });
  let [token, nonce] = [tokenOf(e.secret), NONCE];
  const request = async (path: string, body: object, jti = nextJti()) => {
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce, jti });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response)["token"];
    if (typeof replied === "string") token = replied;
    return response;
  };
  const connect = async (jti = nextJti()) => {
    const proof = await createDpopProof({ jwk: e.key.jwk, htm: "GET", htu: SOCKET_URL, iat: Math.floor(e.clock.ms / 1000), jti, accessToken: token, body: new Uint8Array(), requestNonce: jti, nonce }, e.key.sign);
    return socketConnect({ token, proof, requestNonce: jti, url: SOCKET_URL, connectionId: "conn-1", runtimeVersion: "0.3.0", requestId: "req-1" }, e.deps);
  };
  return { e, inputs: (jti?: string) => request("local_inputs/list", {}, jti), beat: (over: object = {}) => request("heartbeats/create", heartbeatBody(over as Record<string, unknown>)), connect };
}

const partsOf = (e: Env) => e.table.rows("local").filter((row) => /^(MACHINE_(AUTH|PULSE|BYTES)#|BEFORE$)/.test(String(row["sk"])));
const reasonOf = (response: Awaited<ReturnType<typeof send>>) => [response.statusCode, bodyOf(response)["reason"]];
const jtisOf = (count: number, fromMs: number) => Array.from({ length: count }, (_, n) => `${fromMs + n * 1_000}:old-${n}`);

describe("前の形の PC の次の要求", () => {
  it.each(["inputs", "beat", "connect"] as const)("%s は、使った署名の一覧と状態の行の一覧をマシンの行から外し、値を変えずに分けた形へ移す", async (kind) => {
    const pc = await waiting({ ...busyMachine(NOW), stored_bytes_by_day: { "2026-12-11": 30 }, os: "linux" } as Partial<MachineRow>);
    const before = await readMachine(pc.e.userDb, OWNER as never, MCH as never);
    expect(await pc[kind]()).toMatchObject(kind === "connect" ? { status: 200 } : { statusCode: 200 });
    const row = storedMachine(pc.e) ?? {};
    expect(row["schema_version"]).toBe(2);
    for (const column of ["recent_jtis", "status_keys", "token_sha256", "server_nonce", "stored_bytes_by_day"]) expect(row).not.toHaveProperty(column);
    expect(await readMachine(pc.e.userDb, OWNER as never, MCH as never)).toMatchObject({ name: before?.name, fingerprint: before?.fingerprint, state: "online", stored_bytes_by_day: { "2026-12-11": 30 }, created_at: before?.created_at });
  });

  it("安定版が分けた形を読めない間は、安定版の人の PC の行を前の形のまま書く", async () => {
    const { e, inputs, beat } = await waiting({}, { keepsWhole: true });
    expect((await inputs("kept")).statusCode).toBe(200);
    expect((await beat()).statusCode).toBe(200);
    expect(storedMachine(e)).toMatchObject({ schema_version: 1, recent_jtis: expect.arrayContaining([`${NOW}:kept`]) });
    expect(partsOf(e)).toEqual([]);
  });

  it("移す前に、最新版の人の利用者の行のデータの形の番号を上げる", async () => {
    const { e, inputs } = await waiting();
    expect((await inputs()).statusCode).toBe(200);
    expect(Number(e.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })?.["data_form"])).toBeGreaterThanOrEqual(MACHINE_SPLIT.form);
  });

  it("書く形を選べなくても要求を通し、前の形のまま書いて、次の要求で移す", async () => {
    const { e, inputs } = await waiting();
    e.table.failNext("unavailable");
    expect((await inputs()).statusCode).toBe(200);
    expect([storedMachine(e)?.["schema_version"], partsOf(e)]).toEqual([1, []]);
    expect((await inputs()).statusCode).toBe(200);
    expect(storedMachine(e)?.["schema_version"]).toBe(2);
  });

  it("移す書き込みが確定しなければ、前の形のまま残り、一部だけが移らない", async () => {
    const { e, beat } = await waiting();
    e.afterMachineRead = () => changeMachine(e);
    expect(reasonOf(await beat())).toEqual([409, "token_conflict"]);
    expect([storedMachine(e)?.["schema_version"], partsOf(e)]).toEqual([1, []]);
  });
});

describe("移している間の、使い回しを断る守り", () => {
  it("移す前に使った署名は、移す要求でも、移した後の 600 秒の間も断る", async () => {
    const { e, inputs } = await waiting({ recent_jtis: [`${NOW - 1_000}:used`] });
    expect(reasonOf(await inputs("used"))).toEqual([401, "dpop_replayed"]);
    expect((await inputs("moving")).statusCode).toBe(200);
    expect(storedMachine(e)?.["schema_version"]).toBe(2);
    // 続けて要求が届いても、移す前の控えを照らす期限は変わらない
    e.clock.ms = NOW + MIN;
    expect((await inputs()).statusCode).toBe(200);
    e.clock.ms = NOW - 1_000 + DPOP_JTI_WINDOW_MS - 1;
    for (const jti of ["used", "moving"]) expect(reasonOf(await inputs(jti))).toEqual([401, "dpop_replayed"]);
  });

  it("移す要求と同じ署名が並んで届いても、片方だけを通す", async () => {
    const { e, inputs } = await waiting();
    const statuses = (await Promise.all([inputs("twin"), inputs("twin")])).map(({ statusCode }) => statusCode);
    expect(statuses.sort()).toEqual([200, expect.toBeOneOf([401, 409])]);
    expect(e.table.rows("local").filter((row) => row["sk"] === sha256Hex("twin"))).toHaveLength(1);
  });

  it("移す前に受けた分も含めて 450 件に達すると、次の要求を断って PC を止める", async () => {
    const { e, inputs } = await waiting({ recent_jtis: jtisOf(448, NOW - 500_000) });
    expect((await inputs()).statusCode).toBe(200);
    expect(storedMachine(e)?.["schema_version"]).toBe(2);
    expect((await inputs()).statusCode).toBe(200);
    expect(reasonOf(await inputs())).toEqual([401, "machine_suspended"]);
    expect(storedMachine(e)).toMatchObject({ state: "suspended", suspend_reason: "token_reused" });
  });

  it("要求の外で止めた PC の次の要求を、照合の行の写しで通さない", async () => {
    const { e, inputs } = await waiting();
    expect((await inputs()).statusCode).toBe(200);
    const machine = (await readMachine(e.userDb, OWNER as never, MCH as never))!;
    expect((await writeAtomically(e.userDb, [...stateWrites(machine, { state: "suspended" }, "fail")])).ok).toBe(true);
    expect(reasonOf(await inputs())).toEqual([401, "machine_suspended"]);
  });

  it("最後のハートビートから 90 日を過ぎた token を、照合の行の写しでも断る", async () => {
    const { e, inputs } = await waiting();
    expect((await inputs()).statusCode).toBe(200);
    e.clock.ms = NOW - MIN + 90 * 86_400_000 + 1;
    expect((await inputs()).statusCode).toBe(401);
  });
});

describe("PC の要求の確かめに読む単位", () => {
  const PROOF = /^local [0-9a-f]{64}$/;
  /** 要求 1 件が、マシンの行と使った署名の行から読んだ単位 */
  const checkUnits = ({ kinds }: Meter) => Object.fromEntries(Object.entries(kinds).filter(([kind]) => /^local (MACHINE|BEFORE)/.test(kind) || PROOF.test(kind)).map(([kind, { units }]) => [PROOF.test(kind) ? "PROOF" : kind.replace("local ", ""), units]));
  const measured = async (e: Env, work: () => Promise<{ statusCode?: number; status?: number }>) => {
    const meter = meterOf(e.deps.db);
    const { statusCode, status } = await work();
    expect(statusCode ?? status).toBe(200);
    return meter;
  };

  it("前の形では 11 単位、移して 600 秒を過ぎた PC では 2 単位で、マシンの行を読まない", async () => {
    const whole = await waiting(busyMachine(NOW), { keepsWhole: true });
    expect(checkUnits(await measured(whole.e, () => whole.inputs()))).toEqual({ MACHINE_AUTH: 1, MACHINE: 9, PROOF: 1 });

    const split = await waiting(busyMachine(NOW));
    expect((await split.inputs()).statusCode).toBe(200);
    split.e.clock.ms = NOW + MIN;
    expect((await split.inputs()).statusCode).toBe(200);
    split.e.clock.ms = NOW + DPOP_JTI_WINDOW_MS;
    expect(checkUnits(await measured(split.e, () => split.inputs()))).toEqual({ MACHINE_AUTH: 1, PROOF: 1 });
  });

  it("WebSocket の接続でも 2 単位になる", async () => {
    const { e, inputs, connect } = await waiting(busyMachine(NOW));
    expect((await inputs()).statusCode).toBe(200);
    e.clock.ms = NOW + DPOP_JTI_WINDOW_MS;
    expect(checkUnits(await measured(e, connect))).toEqual({ MACHINE_AUTH: 1, PROOF: 1 });
  });

  it("会話の状態を含まないハートビートは、状態の行を 1 つも読まない", async () => {
    const { e, beat } = await waiting(busyMachine(NOW));
    expect((await beat()).statusCode).toBe(200);
    const { kinds } = await measured(e, () => beat());
    expect(Object.keys(kinds).filter((kind) => kind.startsWith("local STATUS"))).toEqual([]);
  });
});
