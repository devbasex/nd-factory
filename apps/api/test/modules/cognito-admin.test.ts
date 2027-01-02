import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "@nd-factory/core/log";
import { createCognitoAdmin, createCognitoClient } from "../../src/modules/users/cognito-admin.ts";

// 利用者プールの管理の呼び出しの口（条件 25・26 の前半。要求仕様書の番号 59・60）。
// 網には出ない。SDK の送りの層（requestHandler）へ擬似の網を差し込み、SDK の再試行と署名の時刻の層を通す

const NOW = Date.parse("2026-12-10T03:04:05.000Z");
const POOL_ID = "us-west-2_EXAMPLE";
const USERNAME = "google_1234";

type Seen = { target: string; amzDate: string; attempt: number };

type NetworkReply = { statusCode: number; errorType?: string; body?: unknown; date?: string };

// 受けた要求を数え、返答を順に返す擬似の網。返答の列を使い切った後は最後の返答を返す
function fakeNetwork(replies: readonly (NetworkReply | Error)[]) {
  const seen: Seen[] = [];
  return {
    seen,
    handler: {
      metadata: { handlerProtocol: "http/1.1" },
      handle: async (request: { headers: Record<string, string> }) => {
        const reply = replies[Math.min(seen.length, replies.length - 1)] as NetworkReply | Error;
        seen.push({
          target: request.headers["x-amz-target"] ?? "",
          amzDate: request.headers["x-amz-date"] ?? "",
          attempt: seen.length + 1,
        });
        if (reply instanceof Error) throw reply;
        return {
          response: {
            statusCode: reply.statusCode,
            headers: {
              "content-type": "application/x-amz-json-1.1",
              ...(reply.errorType === undefined ? {} : { "x-amzn-errortype": reply.errorType }),
              ...(reply.date === undefined ? {} : { date: reply.date }),
            },
            body: new TextEncoder().encode(JSON.stringify(reply.body ?? {})),
          },
        };
      },
      destroy: () => undefined,
      updateHttpClientConfig: () => undefined,
      httpHandlerConfigs: () => ({}),
    },
  };
}

const OK: NetworkReply = { statusCode: 200 };
const UNAVAILABLE: NetworkReply = { statusCode: 503, errorType: "ServiceUnavailableException", body: { message: "secret-body-text" } };
const INTERNAL: NetworkReply = { statusCode: 500, errorType: "InternalErrorException", body: { message: "secret-body-text" } };
const THROTTLED: NetworkReply = { statusCode: 400, errorType: "TooManyRequestsException", body: { message: "secret-body-text" } };
const NOT_FOUND: NetworkReply = { statusCode: 400, errorType: "UserNotFoundException", body: { message: "User does not exist." } };

// X-Amz-Date の形（YYYYMMDDTHHMMSSZ）
const amzDateOf = (ms: number): string => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");

type Call = "globalSignOut" | "deleteUser";
const TARGETS: Record<Call, string> = {
  globalSignOut: "AWSCognitoIdentityProviderService.AdminUserGlobalSignOut",
  deleteUser: "AWSCognitoIdentityProviderService.AdminDeleteUser",
};

beforeEach(() => {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const adminOver = (replies: readonly (NetworkReply | Error)[], log?: Logger) => {
  const net = fakeNetwork(replies);
  const client = createCognitoClient({ region: "us-west-2", requestHandler: net.handler });
  return { net, admin: createCognitoAdmin(client, POOL_ID, log) };
};

describe("createCognitoAdmin（条件 25・59: サインアウトと削除は 1 回ずつだけ送る）", () => {
  // 一時の失敗: 503・500・絞り（400 の TooManyRequests）・網の切れ。SDK の既定ならどれも打ち直す
  const transient: readonly [string, NetworkReply | Error][] = [
    ["503", UNAVAILABLE],
    ["500", INTERNAL],
    ["絞り", THROTTLED],
    ["網の切れ", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })],
  ];

  it("確かめの前提: 補正と再試行を切らない既定のクライアントは、一時の失敗を打ち直す", async () => {
    const net = fakeNetwork([UNAVAILABLE]);
    const plain = new CognitoIdentityProviderClient({ region: "us-west-2", requestHandler: net.handler });
    await expect(createCognitoAdmin(plain, POOL_ID).globalSignOut(USERNAME)).rejects.toThrow();
    expect(net.seen.length).toBeGreaterThan(1);
  });

  for (const call of ["globalSignOut", "deleteUser"] as const) {
    for (const [label, reply] of transient) {
      it(`${call} は一時の失敗（${label}）でも擬似の網に 1 回だけ届き、投げる`, async () => {
        const { net, admin } = adminOver([reply, OK]);
        await expect(admin[call](USERNAME)).rejects.toThrow();
        expect(net.seen).toHaveLength(1);
        expect(net.seen[0]?.target).toBe(TARGETS[call]);
      });
    }

    it(`${call} は成功すれば 1 回だけ送り、何も返さない`, async () => {
      const { net, admin } = adminOver([OK]);
      await expect(admin[call](USERNAME)).resolves.toBeUndefined();
      expect(net.seen).toHaveLength(1);
    });

    it(`${call} は UserNotFoundException をそのまま投げる（済んだとして扱う判断は呼び手の手順が持つ）`, async () => {
      const { net, admin } = adminOver([NOT_FOUND]);
      await expect(admin[call](USERNAME)).rejects.toMatchObject({ name: "UserNotFoundException" });
      expect(net.seen).toHaveLength(1);
    });
  }

  it("要求は利用者プールと username を運ぶ", async () => {
    const bodies: unknown[] = [];
    const net = fakeNetwork([OK]);
    const handle = net.handler.handle;
    net.handler.handle = async (request) => {
      bodies.push(JSON.parse(new TextDecoder().decode((request as unknown as { body: Uint8Array }).body)));
      return handle(request);
    };
    const admin = createCognitoAdmin(createCognitoClient({ region: "us-west-2", requestHandler: net.handler }), POOL_ID);
    await admin.globalSignOut(USERNAME);
    await admin.deleteUser(USERNAME);
    expect(bodies).toEqual([
      { UserPoolId: POOL_ID, Username: USERNAME },
      { UserPoolId: POOL_ID, Username: USERNAME },
    ]);
  });
});

describe("createCognitoAdmin.getUser", () => {
  it("sub・identities・email・email_verified を返す", async () => {
    const { net, admin } = adminOver([
      {
        statusCode: 200,
        body: {
          Username: USERNAME,
          UserAttributes: [
            { Name: "sub", Value: "acme-sub-1" },
            { Name: "email", Value: "Ops@Example.com" },
            { Name: "email_verified", Value: "true" },
            { Name: "identities", Value: JSON.stringify([{ providerName: "Google", userId: "1234", providerType: "Google", primary: "true" }]) },
          ],
        },
      },
    ]);
    await expect(admin.getUser(USERNAME)).resolves.toEqual({
      sub: "acme-sub-1",
      identities: [{ providerName: "Google", userId: "1234" }],
      email: "Ops@Example.com",
      emailVerified: true,
    });
    expect(net.seen[0]?.target).toBe("AWSCognitoIdentityProviderService.AdminGetUser");
  });

  it("email と email_verified が無ければ null と false、identities が無ければ空", async () => {
    const { admin } = adminOver([{ statusCode: 200, body: { Username: USERNAME, UserAttributes: [{ Name: "sub", Value: "acme-sub-1" }] } }]);
    await expect(admin.getUser(USERNAME)).resolves.toEqual({ sub: "acme-sub-1", identities: [], email: null, emailVerified: false });
  });

  it("email_verified が true 以外の文字列なら false", async () => {
    const { admin } = adminOver([
      { statusCode: 200, body: { Username: USERNAME, UserAttributes: [{ Name: "sub", Value: "s" }, { Name: "email_verified", Value: "false" }] } },
    ]);
    expect((await admin.getUser(USERNAME))?.emailVerified).toBe(false);
  });

  it.each([
    ["会社のドメイン", "Example.com", "example.com"],
    ["空の文字列", "", undefined],
    ["長すぎる値", "a".repeat(254), undefined],
  ])("custom:hd が%sなら、小文字へそろえるか、無いものとして返す", async (_name, value, expected) => {
    const { admin } = adminOver([{ statusCode: 200, body: { Username: USERNAME, UserAttributes: [{ Name: "sub", Value: "s" }, { Name: "custom:hd", Value: value }] } }]);
    expect((await admin.getUser(USERNAME))?.hostedDomain).toBe(expected);
  });

  it("利用者が無ければ null（UserNotFoundException は投げない）", async () => {
    const { admin } = adminOver([NOT_FOUND]);
    await expect(admin.getUser(USERNAME)).resolves.toBeNull();
  });

  it("ほかの失敗は投げ、1 回だけ送る", async () => {
    const { net, admin } = adminOver([UNAVAILABLE, OK]);
    await expect(admin.getUser(USERNAME)).rejects.toThrow();
    expect(net.seen).toHaveLength(1);
  });

  it("sub が無い応答は投げる（sub の無い利用者を人として通さない）", async () => {
    const { admin } = adminOver([{ statusCode: 200, body: { Username: USERNAME, UserAttributes: [{ Name: "email", Value: "a@example.com" }] } }]);
    await expect(admin.getUser(USERNAME)).rejects.toThrow();
  });

  it("identities の形が違えば投げる", async () => {
    const { admin } = adminOver([
      { statusCode: 200, body: { Username: USERNAME, UserAttributes: [{ Name: "sub", Value: "s" }, { Name: "identities", Value: "{not json" }] } },
    ]);
    await expect(admin.getUser(USERNAME)).rejects.toThrow();
  });
});

describe("createCognitoClient（条件 26・60: 時計の補正を切る）", () => {
  // 6 分進んだ時刻の Date ヘッダー。SDK の既定は、応答の Date が 5 分以上ずれると補正を決め直す
  const SKEWED_DATE = new Date(NOW + 360_000).toUTCString();

  it("確かめの前提: 補正を切らない既定のクライアントは、+360 秒の応答の後に署名の時刻をずらす", async () => {
    const net = fakeNetwork([{ statusCode: 200, date: SKEWED_DATE }, OK]);
    const plain = new CognitoIdentityProviderClient({ region: "us-west-2", requestHandler: net.handler });
    const admin = createCognitoAdmin(plain, POOL_ID);
    await admin.globalSignOut(USERNAME);
    await admin.deleteUser(USERNAME);
    expect(net.seen[0]?.amzDate).toBe(amzDateOf(NOW));
    expect(net.seen[1]?.amzDate).not.toBe(amzDateOf(NOW));
  });

  it("+360 秒へ決め直させる応答の後でも、サインアウトと削除の署名の時刻は Date.now() と同じ", async () => {
    const { net, admin } = adminOver([{ statusCode: 200, date: SKEWED_DATE }]);
    await admin.globalSignOut(USERNAME);
    await admin.deleteUser(USERNAME);
    await admin.globalSignOut(USERNAME);
    expect(net.seen.map((s) => s.amzDate)).toEqual([amzDateOf(NOW), amzDateOf(NOW), amzDateOf(NOW)]);
  });

  it("時計のずれを理由に拒む応答（RequestTimeTooSkewed 相当）の後でも、署名の時刻を Date.now() に保ち、打ち直さない", async () => {
    const skewedFailure: NetworkReply = {
      statusCode: 403,
      errorType: "InvalidSignatureException",
      body: { message: "Signature expired" },
      date: SKEWED_DATE,
    };
    const { net, admin } = adminOver([skewedFailure, OK]);
    await expect(admin.deleteUser(USERNAME)).rejects.toThrow();
    await admin.deleteUser(USERNAME);
    expect(net.seen).toHaveLength(2);
    expect(net.seen.map((s) => s.amzDate)).toEqual([amzDateOf(NOW), amzDateOf(NOW)]);
  });

  it("時計が進んだ後の署名の時刻は、そのときの Date.now() と同じ", async () => {
    const { net, admin } = adminOver([OK]);
    await admin.deleteUser(USERNAME);
    vi.setSystemTime(NOW + 90_000);
    await admin.deleteUser(USERNAME);
    expect(net.seen.map((s) => s.amzDate)).toEqual([amzDateOf(NOW), amzDateOf(NOW + 90_000)]);
  });
});

describe("createCognitoAdmin のログ", () => {
  const recorder = () => {
    const lines: { level: string; msg: string; fields: Record<string, unknown> }[] = [];
    const make = (): Logger => ({
      info: (msg, fields) => void lines.push({ level: "info", msg, fields: fields ?? {} }),
      warn: (msg, fields) => void lines.push({ level: "warn", msg, fields: fields ?? {} }),
      error: (msg, fields) => void lines.push({ level: "error", msg, fields: fields ?? {} }),
      child: () => make(),
    });
    return { lines, log: make() };
  };

  it("失敗は warn で、呼び出しの名前と失敗の名前だけを出し、応答の本文・username を出さない", async () => {
    const { lines, log } = recorder();
    const { admin } = adminOver([UNAVAILABLE], log);
    await expect(admin.globalSignOut(USERNAME)).rejects.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", fields: { call: "AdminUserGlobalSignOut", error_name: "ServiceUnavailableException" } });
    const text = JSON.stringify(lines);
    expect(text).not.toContain("secret-body-text");
    expect(text).not.toContain(USERNAME);
  });

  it("利用者が無い getUser（null を返す）は失敗として出さない", async () => {
    const { lines, log } = recorder();
    const { admin } = adminOver([NOT_FOUND], log);
    await expect(admin.getUser(USERNAME)).resolves.toBeNull();
    expect(lines).toEqual([]);
  });

  it("成功は何も出さない", async () => {
    const { lines, log } = recorder();
    const { admin } = adminOver([OK], log);
    await admin.deleteUser(USERNAME);
    expect(lines).toEqual([]);
  });
});
