import { calculateJwkThumbprint, type JWK } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  bodyDigest,
  createDpopProof,
  DPOP_JTI_LIMIT,
  verifyBoundProof,
  verifyDpopRequest,
  type DpopPort,
  type DpopRequest,
  type DpopSubject,
  type ProofInput,
} from "../src/auth/dpop.ts";
import { createClock } from "../src/clock.ts";
import type { Logger } from "../src/log.ts";

// DPoP の部品の単体テスト。端末キーの代わりに WebCrypto の P-256 のキーを作り、その署名器で proof を作る。
// 行の読み込み・止める書き込み・通知は差し替えたポートで受ける。token と鍵はすべてテストの中で作った作り物である

const NOW_MS = Date.parse("2026-12-11T03:04:05.000Z");
const NOW_S = Math.floor(NOW_MS / 1000);
const URL_HEARTBEAT = "https://api.example.com/v1/machine/heartbeats/create";
const URL_CONNECT = "wss://ws.example.com/v1";

const encoder = new TextEncoder();

type KeyPair = {
  readonly sign: (data: Uint8Array) => Promise<Uint8Array>;
  readonly jwk: JWK;
  readonly jkt: string;
};

async function makeKey(): Promise<KeyPair> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const full = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK;
  const jwk: JWK = { kty: full.kty, crv: full.crv, x: full.x, y: full.y };
  const sign = async (data: Uint8Array): Promise<Uint8Array> =>
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        pair.privateKey,
        data,
      ),
    );
  return { sign, jwk, jkt: await calculateJwkThumbprint(jwk, "sha256") };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(text)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 作り物の登録の token。照合の関数は最後の . の後を秘密の部分として読む
function tokenOf(secret: string): string {
  return `ndfm_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b.${secret}`;
}
const SECRET_CURRENT = "c".repeat(43);
const SECRET_UNUSED = "u".repeat(43);
const SECRET_RETIRED = "r".repeat(43);
const SECRET_UNKNOWN = "x".repeat(43);
const SERVER_NONCE = "server-nonce-0001";
const REQUEST_NONCE = "request-nonce-0001";

let key: KeyPair;
let other: KeyPair;
let digests: { current: string; unused: string; retired: string };

beforeAll(async () => {
  key = await makeKey();
  other = await makeKey();
  digests = {
    current: await sha256Hex(SECRET_CURRENT),
    unused: await sha256Hex(SECRET_UNUSED),
    retired: await sha256Hex(SECRET_RETIRED),
  };
});

function subjectOf(overrides: Partial<DpopSubject> = {}): DpopSubject {
  return {
    state: "online",
    tokenExpiresAtMs: NOW_MS + 86_400_000,
    jkt: key.jkt,
    tokens: {
      current: digests.current,
      unused: digests.unused,
      retired: [digests.retired],
    },
    serverNonce: SERVER_NONCE,
    jtis: [],
    ...overrides,
  };
}

type Harness = {
  readonly port: DpopPort;
  readonly load: ReturnType<typeof vi.fn>;
  readonly suspend: ReturnType<typeof vi.fn>;
  readonly notify: ReturnType<typeof vi.fn>;
};

function harness(
  subject: DpopSubject | null | (DpopSubject | null)[],
  suspendResults: ("done" | "conflict")[] = [],
): Harness {
  const subjects = Array.isArray(subject) ? [...subject] : [subject];
  const load = vi.fn(async () =>
    subjects.length > 1 ? (subjects.shift() ?? null) : (subjects[0] ?? null),
  );
  const suspend = vi.fn(async () => suspendResults.shift() ?? "done");
  const notify = vi.fn(async () => undefined);
  return { port: { load, suspend, notify }, load, suspend, notify };
}

const options = (extra: { log?: Logger } = {}) => ({
  clock: createClock(() => NOW_MS),
  ...extra,
});

type Build = Partial<ProofInput> & {
  readonly signer?: KeyPair;
  readonly token?: string;
};

async function proofFor(build: Build = {}): Promise<string> {
  const signer = build.signer ?? key;
  const input: ProofInput = {
    jwk: signer.jwk,
    htm: "POST",
    htu: URL_HEARTBEAT,
    iat: NOW_S,
    jti: crypto.randomUUID(),
    accessToken: build.token ?? tokenOf(SECRET_CURRENT),
    body: encoder.encode('{"a":1}'),
    requestNonce: REQUEST_NONCE,
    nonce: SERVER_NONCE,
    ...build,
  };
  return createDpopProof(input, signer.sign);
}

function requestOf(
  proof: string | null,
  overrides: Partial<DpopRequest> = {},
): DpopRequest {
  return {
    token: tokenOf(SECRET_CURRENT),
    proof,
    method: "POST",
    url: URL_HEARTBEAT,
    body: encoder.encode('{"a":1}'),
    requestNonce: REQUEST_NONCE,
    ...overrides,
  };
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

describe("bodyDigest", () => {
  it("既知の本文の SHA-256 を base64url で返す", async () => {
    expect(await bodyDigest(encoder.encode("abc"))).toBe(
      "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
    );
  });

  it("空の本文でも値を返す", async () => {
    expect(await bodyDigest(new Uint8Array())).toBe(
      "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
    );
  });
});

describe("createDpopProof", () => {
  it("ヘッダとペイロードを組み、64 バイトの署名を付ける", async () => {
    const proof = await proofFor({ jti: "jti-1" });
    const [h = "", p = "", s = ""] = proof.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: key.jwk,
    });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({
      htm: "POST",
      htu: URL_HEARTBEAT,
      iat: NOW_S,
      jti: "jti-1",
      ath: await bodyDigest(encoder.encode(tokenOf(SECRET_CURRENT))),
      bdh: await bodyDigest(encoder.encode('{"a":1}')),
      rqn: REQUEST_NONCE,
      nonce: SERVER_NONCE,
    });
    expect(Buffer.from(s, "base64url")).toHaveLength(64);
  });

  it("WebCrypto のキーの署名器で作った proof を verifyDpopRequest が通す", async () => {
    const h = harness(subjectOf());
    const verdict = await verifyDpopRequest(
      requestOf(await proofFor({ jti: "jti-ok" })),
      h.port,
      options(),
    );
    expect(verdict).toMatchObject({
      ok: true,
      accept: { jti: "jti-ok", iat: NOW_S, tokenUse: "current" },
    });
    expect(h.suspend).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("サーバーの nonce を持たない最初のハートビートの proof は nonce を入れず、登録待ちのマシンで通る", async () => {
    const proof = await proofFor({ nonce: undefined });
    const [, p = ""] = proof.split(".");
    expect(
      JSON.parse(Buffer.from(p, "base64url").toString()),
    ).not.toHaveProperty("nonce");
    const h = harness(
      subjectOf({
        state: "pending",
        serverNonce: null,
        tokens: { current: null, unused: digests.unused, retired: [] },
      }),
    );
    const verdict = await verifyDpopRequest(
      requestOf(proof, {
        token: tokenOf(SECRET_UNUSED),
        registrationJwk: key.jwk,
      }),
      h.port,
      options(),
    );
    expect(verdict).toMatchObject({ ok: false, row: 6 });
    const good = await proofFor({
      nonce: undefined,
      token: tokenOf(SECRET_UNUSED),
    });
    const passed = await verifyDpopRequest(
      requestOf(good, {
        token: tokenOf(SECRET_UNUSED),
        registrationJwk: key.jwk,
      }),
      h.port,
      options(),
    );
    expect(passed).toMatchObject({ ok: true, accept: { tokenUse: "unused" } });
  });

  it("空の本文（$connect）の proof が通る", async () => {
    const proof = await proofFor({
      htm: "GET",
      htu: URL_CONNECT,
      body: new Uint8Array(),
    });
    const h = harness(subjectOf());
    const verdict = await verifyDpopRequest(
      requestOf(proof, {
        method: "GET",
        url: URL_CONNECT,
        body: new Uint8Array(),
      }),
      h.port,
      options(),
    );
    expect(verdict.ok).toBe(true);
  });

  it("署名器が 64 バイトでない値を返すと投げる", async () => {
    const input: ProofInput = {
      jwk: key.jwk,
      htm: "POST",
      htu: URL_HEARTBEAT,
      iat: NOW_S,
      jti: "j",
      accessToken: tokenOf(SECRET_CURRENT),
      body: new Uint8Array(),
      requestNonce: REQUEST_NONCE,
    };
    await expect(
      createDpopProof(input, async () => new Uint8Array(71)),
    ).rejects.toThrow();
    await expect(
      createDpopProof(input, async () => new Uint8Array(63)),
    ).rejects.toThrow();
  });

  it("署名器が投げたら投げる", async () => {
    const input: ProofInput = {
      jwk: key.jwk,
      htm: "POST",
      htu: URL_HEARTBEAT,
      iat: NOW_S,
      jti: "j",
      accessToken: tokenOf(SECRET_CURRENT),
      body: new Uint8Array(),
      requestNonce: REQUEST_NONCE,
    };
    await expect(
      createDpopProof(input, async () => {
        throw new Error("vault");
      }),
    ).rejects.toThrow();
  });
});

describe("verifyDpopRequest の通る行（13）", () => {
  it("使用中の値と送った未使用の値でそれぞれ通り、tokenUse が合う。新しいサーバーの nonce を返し、行は書かない", async () => {
    const h = harness(subjectOf());
    const current = await verifyDpopRequest(
      requestOf(await proofFor()),
      h.port,
      options(),
    );
    const unused = await verifyDpopRequest(
      requestOf(await proofFor({ token: tokenOf(SECRET_UNUSED) }), {
        token: tokenOf(SECRET_UNUSED),
      }),
      h.port,
      options(),
    );
    expect(current).toMatchObject({
      ok: true,
      accept: { tokenUse: "current" },
    });
    expect(unused).toMatchObject({ ok: true, accept: { tokenUse: "unused" } });
    if (!current.ok || !unused.ok) throw new Error("通るはず");
    expect(current.accept.nextServerNonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(current.accept.nextServerNonce).not.toBe(SERVER_NONCE);
    expect(current.accept.nextServerNonce).not.toBe(
      unused.accept.nextServerNonce,
    );
    expect(h.suspend).not.toHaveBeenCalled();
  });

  it("iat が前後 300 秒ちょうどなら通る", async () => {
    const h = harness(subjectOf());
    expect(
      (
        await verifyDpopRequest(
          requestOf(await proofFor({ iat: NOW_S - 300 })),
          h.port,
          options(),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await verifyDpopRequest(
          requestOf(await proofFor({ iat: NOW_S + 300 })),
          h.port,
          options(),
        )
      ).ok,
    ).toBe(true);
  });

  it("600 秒以内の jti が 449 個なら通る", async () => {
    const jtis = Array.from({ length: DPOP_JTI_LIMIT - 1 }, (_, i) => ({
      jti: `old-${i}`,
      atMs: NOW_MS - 1000,
    }));
    const h = harness(subjectOf({ jtis }));
    expect(
      (await verifyDpopRequest(requestOf(await proofFor()), h.port, options()))
        .ok,
    ).toBe(true);
    expect(h.suspend).not.toHaveBeenCalled();
  });

  it("600 秒より前の jti は数えず、同じ値でも再送にしない", async () => {
    const jtis = [
      ...Array.from({ length: DPOP_JTI_LIMIT }, (_, i) => ({
        jti: `old-${i}`,
        atMs: NOW_MS - 600_001,
      })),
      { jti: "again", atMs: NOW_MS - 600_001 },
    ];
    const h = harness(subjectOf({ jtis }));
    expect(
      (
        await verifyDpopRequest(
          requestOf(await proofFor({ jti: "again" })),
          h.port,
          options(),
        )
      ).ok,
    ).toBe(true);
  });
});

type Expect = {
  readonly row: number;
  readonly reason: string;
  readonly notify: string | null;
  readonly suspend: boolean;
  readonly detail?: string;
};

async function expectRow(
  subject: DpopSubject | null,
  request: DpopRequest,
  want: Expect,
): Promise<Harness> {
  const h = harness(subject);
  const verdict = await verifyDpopRequest(request, h.port, options());
  expect(verdict).toMatchObject({
    ok: false,
    status: 401,
    row: want.row,
    reason: want.reason,
  });
  if (verdict.ok) throw new Error("拒むはず");
  expect(verdict.detail).toBe(want.detail);
  expect(verdict.suspend === true).toBe(want.suspend);
  expect(h.suspend).toHaveBeenCalledTimes(want.suspend ? 1 : 0);
  if (want.suspend)
    expect(h.suspend).toHaveBeenCalledWith(expect.anything(), "token_reused");
  if (want.notify === null) expect(h.notify).not.toHaveBeenCalled();
  else
    expect(h.notify).toHaveBeenCalledWith(expect.anything(), {
      row: want.row,
      reason: want.reason,
      throttle: want.notify,
    });
  return h;
}

describe("verifyDpopRequest の拒む行", () => {
  it("1: マシンの行が無い", async () => {
    await expectRow(null, requestOf(await proofFor()), {
      row: 1,
      reason: "unauthorized",
      notify: null,
      suspend: false,
    });
  });

  it("1: token の形に区切りが無い", async () => {
    const h = await expectRow(
      subjectOf(),
      requestOf(await proofFor(), { token: "ndfm_broken" }),
      { row: 1, reason: "unauthorized", notify: null, suspend: false },
    );
    expect(h.load).not.toHaveBeenCalled();
  });

  it("1: 組に無い値で proof が無い", async () => {
    await expectRow(
      subjectOf(),
      requestOf(null, { token: tokenOf(SECRET_UNKNOWN) }),
      { row: 1, reason: "unauthorized", notify: null, suspend: false },
    );
  });

  it("1: 組に無い値で proof のキーが違う", async () => {
    const proof = await proofFor({
      signer: other,
      token: tokenOf(SECRET_UNKNOWN),
    });
    await expectRow(
      subjectOf(),
      requestOf(proof, { token: tokenOf(SECRET_UNKNOWN) }),
      { row: 1, reason: "unauthorized", notify: null, suspend: false },
    );
  });

  it("2: 登録を解除した・期限の後のマシンは machine_deleted、止めたマシンは machine_suspended。状態は変えない", async () => {
    const proof = await proofFor();
    await expectRow(subjectOf({ state: "deleted" }), requestOf(proof), {
      row: 2,
      reason: "machine_deleted",
      notify: null,
      suspend: false,
    });
    await expectRow(subjectOf({ tokenExpiresAtMs: NOW_MS }), requestOf(proof), {
      row: 2,
      reason: "machine_deleted",
      notify: null,
      suspend: false,
    });
    await expectRow(subjectOf({ state: "suspended" }), requestOf(proof), {
      row: 2,
      reason: "machine_suspended",
      notify: null,
      suspend: false,
    });
  });

  it("2: 登録待ちのマシンは 2 の行に当たらない", async () => {
    const h = harness(
      subjectOf({
        state: "pending",
        serverNonce: null,
        tokenExpiresAtMs: null,
      }),
    );
    const proof = await proofFor({ nonce: undefined });
    expect(
      await verifyDpopRequest(
        requestOf(proof, { registrationJwk: key.jwk }),
        h.port,
        options(),
      ),
    ).toMatchObject({ ok: true });
  });

  it("3: 受ける値か退いた値で proof が無い", async () => {
    await expectRow(subjectOf(), requestOf(null), {
      row: 3,
      reason: "dpop_invalid",
      notify: "once_per_hour",
      suspend: false,
    });
    await expectRow(
      subjectOf(),
      requestOf(null, { token: tokenOf(SECRET_RETIRED) }),
      {
        row: 3,
        reason: "dpop_invalid",
        notify: "once_per_hour",
        suspend: false,
      },
    );
  });

  it("4: proof のキーが登録したキーと違う（署名は正しい）", async () => {
    await expectRow(subjectOf(), requestOf(await proofFor({ signer: other })), {
      row: 4,
      reason: "dpop_invalid",
      notify: "once_per_hour",
      suspend: false,
    });
  });

  it("4: 退いた値で proof のキーが違っても止めない", async () => {
    const proof = await proofFor({
      signer: other,
      token: tokenOf(SECRET_RETIRED),
    });
    await expectRow(
      subjectOf(),
      requestOf(proof, { token: tokenOf(SECRET_RETIRED) }),
      {
        row: 4,
        reason: "dpop_invalid",
        notify: "once_per_hour",
        suspend: false,
      },
    );
  });

  it("4: 登録待ちの最初のハートビートで、本文の公開鍵が proof のヘッダの JWK と違う", async () => {
    const pending = subjectOf({ state: "pending", serverNonce: null });
    const proof = await proofFor({ nonce: undefined });
    await expectRow(pending, requestOf(proof, { registrationJwk: other.jwk }), {
      row: 4,
      reason: "dpop_invalid",
      notify: "once_per_hour",
      suspend: false,
    });
    await expectRow(pending, requestOf(proof), {
      row: 4,
      reason: "dpop_invalid",
      notify: "once_per_hour",
      suspend: false,
    });
  });

  it("5: 登録したキーで、署名を検証できない", async () => {
    const proof = await proofFor();
    const [h = "", p = "", s = ""] = proof.split(".");
    const sig = Buffer.from(s, "base64url");
    sig[0] = (sig[0] ?? 0) ^ 0xff;
    await expectRow(
      subjectOf(),
      requestOf(`${h}.${p}.${sig.toString("base64url")}`),
      {
        row: 5,
        reason: "dpop_invalid",
        notify: "over_10_per_hour",
        suspend: false,
      },
    );
  });

  it("5: 登録したキーで、形が壊れている（typ が違う・ペイロードが JSON でない）", async () => {
    const header = b64url({ typ: "JWT", alg: "ES256", jwk: key.jwk });
    const payload = b64url({
      htm: "POST",
      htu: URL_HEARTBEAT,
      iat: NOW_S,
      jti: "j",
      ath: "a",
      bdh: "b",
      rqn: REQUEST_NONCE,
      nonce: SERVER_NONCE,
    });
    const sig = await key.sign(encoder.encode(`${header}.${payload}`));
    await expectRow(
      subjectOf(),
      requestOf(
        `${header}.${payload}.${Buffer.from(sig).toString("base64url")}`,
      ),
      {
        row: 5,
        reason: "dpop_invalid",
        notify: "over_10_per_hour",
        suspend: false,
      },
    );
    const header2 = b64url({ typ: "dpop+jwt", alg: "ES256", jwk: key.jwk });
    const payload2 = Buffer.from("not json").toString("base64url");
    const sig2 = await key.sign(encoder.encode(`${header2}.${payload2}`));
    await expectRow(
      subjectOf(),
      requestOf(
        `${header2}.${payload2}.${Buffer.from(sig2).toString("base64url")}`,
      ),
      {
        row: 5,
        reason: "dpop_invalid",
        notify: "over_10_per_hour",
        suspend: false,
      },
    );
  });

  it("6: ath が送った token と合わない", async () => {
    const proof = await proofFor({ token: tokenOf(SECRET_UNUSED) });
    await expectRow(subjectOf(), requestOf(proof), {
      row: 6,
      reason: "dpop_invalid",
      notify: "over_10_per_hour",
      suspend: false,
    });
  });

  it("7: htm・htu・bdh・rqn のどれかが合わない（rqn が無い場合を含む）", async () => {
    const want: Expect = {
      row: 7,
      reason: "dpop_invalid",
      notify: "over_10_per_hour",
      suspend: false,
    };
    await expectRow(
      subjectOf(),
      requestOf(await proofFor({ htm: "GET" })),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(
        await proofFor({
          htu: "https://api.example.com/v1/machine/local_messages/create",
        }),
      ),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(await proofFor(), { body: encoder.encode('{"a":2}') }),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(await proofFor(), { requestNonce: "request-nonce-0002" }),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(await proofFor(), { requestNonce: null }),
      want,
    );
  });

  it("8: iat が前後 300 秒の外（理由 clock_skew・通知しない）", async () => {
    const want: Expect = {
      row: 8,
      reason: "dpop_invalid",
      notify: null,
      suspend: false,
      detail: "clock_skew",
    };
    await expectRow(
      subjectOf(),
      requestOf(await proofFor({ iat: NOW_S - 301 })),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(await proofFor({ iat: NOW_S + 301 })),
      want,
    );
  });

  it("9: jti が 600 秒以内に受けたものと同じ", async () => {
    const subject = subjectOf({
      jtis: [{ jti: "seen", atMs: NOW_MS - 599_000 }],
    });
    await expectRow(subject, requestOf(await proofFor({ jti: "seen" })), {
      row: 9,
      reason: "dpop_replayed",
      notify: "always",
      suspend: false,
    });
  });

  it("10: nonce が今のサーバーの nonce と合わないか無い。今の nonce を返す", async () => {
    const want: Expect = {
      row: 10,
      reason: "use_dpop_nonce",
      notify: "over_10_per_hour",
      suspend: false,
    };
    const h = harness(subjectOf());
    const verdict = await verifyDpopRequest(
      requestOf(await proofFor({ nonce: "old" })),
      h.port,
      options(),
    );
    expect(verdict).toMatchObject({ ok: false, row: 10, nonce: SERVER_NONCE });
    await expectRow(
      subjectOf(),
      requestOf(await proofFor({ nonce: "old" })),
      want,
    );
    await expectRow(
      subjectOf(),
      requestOf(await proofFor({ nonce: undefined })),
      want,
    );
  });

  it("11: 600 秒以内の jti が 450 個に達した後の正しい proof でマシンを止める", async () => {
    const jtis = Array.from({ length: DPOP_JTI_LIMIT }, (_, i) => ({
      jti: `old-${i}`,
      atMs: NOW_MS - 1000,
    }));
    await expectRow(subjectOf({ jtis }), requestOf(await proofFor()), {
      row: 11,
      reason: "machine_suspended",
      notify: "always",
      suspend: true,
    });
  });

  it("12: 退いた値か組に無い値を、登録したキーの正しい proof で出すとマシンを止める", async () => {
    const retired = await proofFor({ token: tokenOf(SECRET_RETIRED) });
    await expectRow(
      subjectOf(),
      requestOf(retired, { token: tokenOf(SECRET_RETIRED) }),
      { row: 12, reason: "machine_suspended", notify: "always", suspend: true },
    );
    const unknown = await proofFor({ token: tokenOf(SECRET_UNKNOWN) });
    await expectRow(
      subjectOf(),
      requestOf(unknown, { token: tokenOf(SECRET_UNKNOWN) }),
      { row: 12, reason: "machine_suspended", notify: "always", suspend: true },
    );
  });

  it("10 の行は 12 の行より先に当たる（取り置いた proof ではマシンを止めない）", async () => {
    const proof = await proofFor({
      token: tokenOf(SECRET_RETIRED),
      nonce: "old",
    });
    await expectRow(
      subjectOf(),
      requestOf(proof, { token: tokenOf(SECRET_RETIRED) }),
      {
        row: 10,
        reason: "use_dpop_nonce",
        notify: "over_10_per_hour",
        suspend: false,
      },
    );
  });
});

describe("verifyDpopRequest のポートの失敗", () => {
  it("notify が投げても 401 を返し、ログに警告を出す（token を出さない）", async () => {
    const h = harness(subjectOf());
    h.notify.mockRejectedValueOnce(new Error("down"));
    const warn = vi.fn();
    const log: Logger = {
      info: vi.fn(),
      warn,
      error: vi.fn(),
      child: () => log,
    };
    const verdict = await verifyDpopRequest(
      requestOf(null),
      h.port,
      options({ log }),
    );
    expect(verdict).toMatchObject({ ok: false, status: 401, row: 3 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_CURRENT);
  });

  it("load が投げたら呼び出し元へ投げる", async () => {
    const h = harness(subjectOf());
    h.load.mockRejectedValueOnce(new Error("ddb"));
    await expect(
      verifyDpopRequest(requestOf(await proofFor()), h.port, options()),
    ).rejects.toThrow("ddb");
  });

  it("suspend が条件に外れたら行を読み直して 2 の行から判定し直す", async () => {
    const proof = await proofFor({ token: tokenOf(SECRET_RETIRED) });
    const h = harness(
      [subjectOf(), subjectOf({ state: "deleted" })],
      ["conflict"],
    );
    const verdict = await verifyDpopRequest(
      requestOf(proof, { token: tokenOf(SECRET_RETIRED) }),
      h.port,
      options(),
    );
    expect(verdict).toMatchObject({
      ok: false,
      row: 2,
      reason: "machine_deleted",
    });
    expect(h.load).toHaveBeenCalledTimes(2);
    expect(h.suspend).toHaveBeenCalledTimes(1);
  });

  it("suspend が条件に外れ続けたら投げる", async () => {
    const proof = await proofFor({ token: tokenOf(SECRET_RETIRED) });
    const h = harness(subjectOf(), ["conflict", "conflict", "conflict"]);
    await expect(
      verifyDpopRequest(
        requestOf(proof, { token: tokenOf(SECRET_RETIRED) }),
        h.port,
        options(),
      ),
    ).rejects.toThrow();
  });
});

describe("verifyBoundProof", () => {
  const CODE = "ndfr_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b." + "k".repeat(43);
  const bound = (proof: string | null, over: Partial<Parameters<typeof verifyBoundProof>[0]> = {}) =>
    verifyBoundProof({ bearer: CODE, proof, method: "POST", url: URL_HEARTBEAT, body: encoder.encode('{"a":1}'), requestNonce: REQUEST_NONCE, nowMs: NOW_MS, ...over });

  it("登録コードに結んだ proof なら、署名したキーのフィンガープリントを返す", async () => {
    const verdict = await bound(await proofFor({ token: CODE, accessToken: CODE }));
    expect(verdict).toEqual({ ok: true, jkt: key.jkt, jwk: key.jwk });
  });

  it("ath が別の値・本文の違い・proof が無いものを断る", async () => {
    expect((await bound(await proofFor({ accessToken: tokenOf(SECRET_CURRENT) }))).ok).toBe(false);
    expect((await bound(await proofFor({ accessToken: CODE }), { body: encoder.encode('{"a":2}') })).ok).toBe(false);
    expect((await bound(null)).ok).toBe(false);
  });

  it("時計のずれは clock_skew を添えて断る", async () => {
    expect(await bound(await proofFor({ accessToken: CODE, iat: NOW_S - 301 }))).toEqual({ ok: false, detail: "clock_skew" });
  });
});
