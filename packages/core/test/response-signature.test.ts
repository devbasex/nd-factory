import { describe, expect, it } from "vitest";
import { createClock } from "../src/clock.ts";
import { certifyKey, createResponseSigner, distributionKeyOf, RESPONSE_CHAIN_HEADER, type ResponseTrust, verifyResponse } from "../src/auth/response-signature.ts";
import { type Installation, makeInstallation, makeSigner } from "./fakes/response-keys.ts";

// 応答の署名と検証（不変条件 I27）。API の側の署名を、nd ランタイムの側の検証に通す

const NOW = Date.parse("2026-12-14T03:00:00.000Z");
const clock = createClock(() => NOW);
const bytes = (text: string) => new TextEncoder().encode(text);

type Parts = { url: string; requestNonce: string; status: number; body: Uint8Array; headers: Record<string, string> };
const PARTS: Parts = { url: "https://api.example.com/v1/machine/heartbeats/create", requestNonce: "nonce-1", status: 200, body: bytes("{}"), headers: { "dpop-nonce": "server-1" } };
const responseOf = (parts: Parts, signed: Readonly<Record<string, string>> = {}) => ({ ...parts, header: (name: string) => ({ ...parts.headers, ...signed })[name] ?? null });

/** API が署名した応答を、parts のとおりに受けたときの判定 */
async function receive(from: Installation, trust: ResponseTrust | null, over: Partial<Parts> = {}, nowMs = NOW) {
  return await verifyResponse(responseOf({ ...PARTS, ...over }, await from.sign(responseOf(PARTS))), trust, nowMs);
}

describe("応答の検証", () => {
  it("署名・宛先・要求の ID・状態・時刻が合えば受ける。まだ固定していなければ、その配布キーを固定する", async () => {
    const api = await makeInstallation(clock);
    expect(await receive(api, { key: api.key })).toEqual({ ok: true, trust: { key: api.key } });
    expect(await receive(api, null)).toEqual({ ok: true, trust: { key: api.key } });
    expect(await distributionKeyOf(api.chain)).toBe(api.key);
  });

  it("署名の無い応答を受けない", async () => {
    expect(await verifyResponse(responseOf(PARTS), { key: "k" }, NOW)).toEqual({ ok: false, reason: "unsigned" });
  });

  it.each<[string, Partial<Parts>]>([
    ["宛先", { url: "https://other.example.com/v1/machine/heartbeats/create" }],
    ["経路", { url: "https://api.example.com/v1/machine/approval_answers/list" }],
    ["要求の ID", { requestNonce: "nonce-2" }],
    ["状態", { status: 401 }],
    ["本文", { body: bytes('{"instructions":[]}') }],
    ["サーバーの nonce のヘッダ", { headers: { "dpop-nonce": "server-2" } }],
    ["足された Retry-After", { headers: { "dpop-nonce": "server-1", "retry-after": "86400" } }],
  ])("%s の違う応答を受けない", async (_name, over) => {
    const api = await makeInstallation(clock);
    expect(await receive(api, { key: api.key }, over)).toEqual({ ok: false, reason: "invalid" });
  });

  it.each([-301, 301])("時刻が %i 秒ずれた応答を受けない。300 秒までは受ける", async (seconds) => {
    const api = await makeInstallation(clock);
    const trust = { key: api.key };
    expect(await receive(api, trust, {}, NOW + seconds * 1000)).toEqual({ ok: false, reason: "clock" });
    expect(await receive(api, trust, {}, NOW + (seconds - Math.sign(seconds)) * 1000)).toMatchObject({ ok: true });
  });

  it("期限の切れた応答キーの証明と、期限の切れた短命キーの証明を受けない", async () => {
    const expired = await makeInstallation(clock, { expiresAt: NOW / 1000 });
    expect(await receive(expired, { key: expired.key })).toEqual({ ok: false, reason: "clock" });

    // 24 時間を過ぎた短命キーの証明を、新しい短命キーの応答に付けても通らない
    const time = { ms: NOW };
    const api = await makeInstallation(createClock(() => time.ms));
    const old = await api.sign(responseOf(PARTS));
    time.ms = NOW + 86_400_000;
    const fresh = await api.sign(responseOf(PARTS));
    expect(fresh[RESPONSE_CHAIN_HEADER]).not.toBe(old[RESPONSE_CHAIN_HEADER]);
    expect(await verifyResponse(responseOf(PARTS, fresh), { key: api.key }, time.ms)).toMatchObject({ ok: true });
    expect(await verifyResponse(responseOf(PARTS, { ...fresh, [RESPONSE_CHAIN_HEADER]: old[RESPONSE_CHAIN_HEADER]! }), { key: api.key }, time.ms)).toMatchObject({ ok: false });
  });

  it("固定していない配布キーの応答と、用途の違う証明を使った応答を受けない", async () => {
    const api = await makeInstallation(clock);
    const other = await makeInstallation(clock);
    expect(await receive(other, { key: api.key })).toEqual({ ok: false, reason: "invalid" });
    // 切り替えの宣言を、応答キーの証明として使う
    const responseKey = await makeSigner();
    const chain = await certifyKey(api.distribution, "declaration", responseKey.jwk, NOW / 1000 + 60);
    const misused = { ...api, sign: createResponseSigner({ chain, responseKey: async () => responseKey, clock }) };
    expect(await receive(misused, { key: api.key })).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("鍵の切り替え", () => {
  it("応答キーと短命キーが入れ替わる途中は、どちらの応答も受ける", async () => {
    const before = await makeInstallation(clock);
    const after = await makeInstallation(clock, { distribution: before.distribution });
    for (const api of [before, after, before]) expect(await receive(api, { key: before.key })).toEqual({ ok: true, trust: { key: before.key } });
  });

  it("配布キーは、新旧の両方が署名した宣言で切り替わる。前のキーの応答は受けず、5 分以内だけ入れ替えの途中とみる", async () => {
    const before = await makeInstallation(clock);
    const after = await makeInstallation(clock, { from: before.distribution });
    expect(await receive(before, { key: before.key })).toMatchObject({ ok: true });
    const trust = { key: after.key, previous: { key: before.key, switched_at: NOW } };
    expect(await receive(after, { key: before.key })).toEqual({ ok: true, trust });
    expect(await receive(after, trust)).toEqual({ ok: true, trust });
    expect(await receive(before, trust)).toEqual({ ok: false, reason: "previous_key" });
    expect(await receive(before, { ...trust, previous: { key: before.key, switched_at: NOW - 300_001 } })).toEqual({ ok: false, reason: "invalid" });
  });

  it("宣言を古い順に積むと、何回かの切り替えの間止まっていたマシンも、新しい配布キーへ追いつく", async () => {
    const first = await makeInstallation(clock);
    const second = await makeInstallation(clock, { from: first.distribution });
    const third = await makeInstallation(clock, { from: second.distribution, declarations: second.declarations });
    expect(await receive(third, { key: first.key })).toEqual({ ok: true, trust: { key: third.key, previous: { key: first.key, switched_at: NOW } } });
    // 古い宣言を外した後は、外した配布キーを固定したマシンは追いつけず、登録し直しになる
    const trimmed = await makeInstallation(clock, { from: second.distribution });
    expect(await receive(trimmed, { key: first.key })).toEqual({ ok: false, reason: "invalid" });
    expect(await receive(trimmed, { key: second.key })).toMatchObject({ ok: true });
  });

  it("宣言には期限を入れない（止まっていたマシンが何年後でも追いつける）", async () => {
    const before = await makeInstallation(clock);
    const after = await makeInstallation(clock, { from: before.distribution });
    expect(after.declarations.split(",").map((jws) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString())["exp"])).toEqual([undefined, undefined]);
  });

  it("片方の配布キーだけが署名した宣言では切り替わらない", async () => {
    const before = await makeInstallation(clock);
    const thief = await makeInstallation(clock);
    const responseKey = await makeSigner();
    const expiresAt = NOW / 1000 + 60;
    const byNew = await certifyKey(thief.distribution, "declaration", before.distribution.jwk, expiresAt);
    const chain = [await certifyKey(thief.distribution, "response_key", responseKey.jwk, expiresAt), byNew, byNew].join(",");
    const forged = { ...thief, sign: createResponseSigner({ chain, responseKey: async () => responseKey, clock }) };
    expect(await receive(forged, { key: before.key })).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("短命キー", () => {
  it("応答キーは短命キーを作るときだけ使い、失敗したら次の応答で作り直す", async () => {
    const { chain } = await makeInstallation(clock);
    const key = await makeSigner();
    let calls = 0;
    const sign = createResponseSigner({
      chain,
      clock,
      responseKey: async () => {
        calls += 1;
        if (calls === 1) throw new Error("KMS に届かない");
        return key;
      },
    });
    await expect(sign(responseOf(PARTS))).rejects.toThrow();
    await sign(responseOf(PARTS));
    await sign(responseOf(PARTS));
    expect(calls).toBe(2);
  });
});
