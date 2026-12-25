import { receivingKeysCreateResponse, receivingKeysListResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow, receivingKeyCodec } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { signReceivingKey } from "@nd-factory/core/receiving-key";
import { describe, expect, it } from "vitest";
import { bodyOf, type Env, INCARNATION, type KeyPair, machineRowNow, machineRowOf, makeKey, MCH, newEnv, NOW, register, send } from "./machine-harness.ts";

// 受け取りキーの公開鍵の登録と読み出し（docs/nd-factory/detail/machine-security.md の「受け取りキー」）

const AT = new Date(NOW).toISOString();
const machineId = (n: number) => `mch_01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}` as `mch_${string}`;
const MEMBER = "usr_01890a5d-ac96-774b-bcce-000000000099" as const;
const PUBLIC = `age1pq1${"q".repeat(1952)}`;
const sign = (key: KeyPair, machine: string, publicKey = PUBLIC) => signReceivingKey({ machineId: machine, publicKey }, key.jwk, key.sign);

async function setup({ on = true }: { on?: boolean } = {}) {
  const e = await newEnv();
  if (on) e.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, name: "session_move", on: true, updated_at: AT }));
  const { token, nonce: first } = await register(e);
  let nonce = first;
  const post = async (name: "create" | "list", body: object) => {
    const response = await send(e, { path: `/v1/machine/receiving_keys/${name}`, body, token, nonce });
    nonce = response.headers["DPoP-Nonce"] ?? nonce;
    return response;
  };
  return { e, post };
}

/** 公開鍵を登録したほかの PC を置く */
async function seedPeer(e: Env, n: number, over: Partial<MachineRow> = {}) {
  const key = await makeKey();
  const machine_id = machineId(n);
  const signed_key = await sign(key, machine_id);
  e.table.seed("local", writeRow(machineCodec, machineRowOf(key, `secret-${n}`, { machine_id, state: "online", ...over })));
  e.table.seed("local", writeRow(receivingKeyCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id, signed_key, updated_at: AT }));
  return { machine_id, fingerprint: key.jkt, signed_key };
}
const rowOf = (e: Env) => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "RECEIVING_KEY" });

describe("マシンの経路 receiving_keys", () => {
  it("端末キーで署名した公開鍵を登録し、登録し直すと置き換える", async () => {
    const { e, post } = await setup();
    const first = await sign(e.key, MCH);
    expect(receivingKeysCreateResponse.parse(bodyOf(await post("create", { signed_key: first }))).result).toBe("recorded");
    expect(rowOf(e)).toMatchObject({ signed_key: first, version: 1 });
    const second = await sign(e.key, MCH, `age1pq1${"p".repeat(1952)}`);
    expect((await post("create", { signed_key: second })).statusCode).toBe(200);
    expect(rowOf(e)).toMatchObject({ signed_key: second, version: 2 });
  });

  it("ほかのキーの署名と、ほかの PC の分の署名は 400 で、何も書かない", async () => {
    const { e, post } = await setup();
    for (const signed_key of [await sign(await makeKey(), MCH), await sign(e.key, machineId(2))]) {
      expect((await post("create", { signed_key })).statusCode).toBe(400);
    }
    expect(rowOf(e)).toBeUndefined();
  });

  it("同じ持ち主のほかの所有PC の公開鍵と署名だけを返す。自分・ほかの人・止めた・登録を解除した・登録していない PC は返さない", async () => {
    const { e, post } = await setup();
    await post("create", { signed_key: await sign(e.key, MCH) });
    const peer = await seedPeer(e, 2);
    await seedPeer(e, 3, { user_id: MEMBER });
    await seedPeer(e, 4, { state: "suspended" });
    await seedPeer(e, 5, { state: "deleted" });
    e.table.seed("local", writeRow(machineCodec, machineRowOf(await makeKey(), "secret-6", { machine_id: machineId(6), state: "online" })));
    expect(receivingKeysListResponse.parse(bodyOf(await post("list", {}))).keys).toEqual([peer]);
  });

  it("コピーを作らないと決めた PC には宛先を返さず、その PC の公開鍵はほかの PC に返す", async () => {
    const { e, post } = await setup();
    const peer = await seedPeer(e, 2, { session_carry: false });
    expect(receivingKeysListResponse.parse(bodyOf(await post("list", {}))).keys).toEqual([peer]);
    e.table.seed("local", writeRow(machineCodec, { ...(machineRowNow(e) as MachineRow), session_carry: false }));
    expect(receivingKeysListResponse.parse(bodyOf(await post("list", {}))).keys).toEqual([]);
  });

  it("フィーチャートグル session_move が Off の間は、登録も読み出しも 404 で、何も書かない", async () => {
    const { e, post } = await setup({ on: false });
    await seedPeer(e, 2);
    for (const response of [await post("create", { signed_key: await sign(e.key, MCH) }), await post("list", {})]) {
      expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([404, "feature_disabled"]);
    }
    expect(rowOf(e)).toBeUndefined();
  });
});
