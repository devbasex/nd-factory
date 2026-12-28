import { generateKeyPairSync } from "node:crypto";
import type { GetPublicKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, Context } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { defaultCloudOidcDeps } from "../src/entries/cloud-oidc-fn.ts";
import { readCloudOidcConfig, type CloudOidcConfig } from "../src/modules/cloud-oidc/config.ts";
import { createCloudOidcHandler } from "../src/modules/cloud-oidc/index.ts";
import type { CloudOidcDeps } from "../src/modules/cloud-oidc/ports.ts";
import { publicJwkOf } from "../src/modules/oidc-signing/keys.ts";
import type { SignerPort } from "../src/modules/oidc-signing/ports.ts";

// クラウドの 1 時間の証明の発行者の公開の端点（#1018）。KMS には触れない（ポートを差し替える）。値はすべて作り物

const ISSUER = "https://api.example.com/oidc/cloud";
const DISCOVERY = "/oidc/cloud/.well-known/openid-configuration";
const JWKS = "/oidc/cloud/jwks";

const keyArn = (slot: string): string => `arn:aws:kms:<region>:<account>:key/<${slot}>`;

const ENV = { CLOUD_OIDC_ISSUER: ISSUER, CLOUD_SIGNING_KEYS: JSON.stringify([{ slot: "a", key_arn: keyArn("a") }]) } as const;
const CONFIG: CloudOidcConfig = { issuer: ISSUER, signingKeys: [{ slot: "a", keyArn: keyArn("a") }] };
const TWO_SLOTS: CloudOidcConfig = { ...CONFIG, signingKeys: [...CONFIG.signingKeys, { slot: "b", keyArn: keyArn("b") }] };

const KEYS = new Map(
  ["a", "b"].map((slot) => [slot, new Uint8Array(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" }))]),
);

const testSigner: Pick<SignerPort, "publicKey"> = {
  publicKey: async (slot) => {
    const der = KEYS.get(slot);
    if (der === undefined) throw new Error(`知らない枠: ${slot}`);
    return der;
  },
};

function setup(config: CloudOidcConfig | null = CONFIG, signer: Pick<SignerPort, "publicKey"> = testSigner) {
  const lines: string[] = [];
  const deps: CloudOidcDeps = { config, signer, clock: createClock(), log: (context) => createLogger(context, (line) => lines.push(line)) };
  const handle = createCloudOidcHandler(deps);
  const call = async (method: string, path: string): Promise<APIGatewayProxyStructuredResultV2> =>
    (await handle(
      { rawPath: path, rawQueryString: "", headers: {}, isBase64Encoded: false, requestContext: { requestId: "acme-request-1", http: { method, path } } } as unknown as APIGatewayProxyEventV2,
      {} as Context,
    )) as APIGatewayProxyStructuredResultV2;
  return { call, logged: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>), lines };
}

const bodyOf = (response: APIGatewayProxyStructuredResultV2): unknown => JSON.parse(response.body ?? "");

describe("readCloudOidcConfig", () => {
  it("発行者と枠の 2 つの環境変数がそろえば設定を返す", () => {
    expect(readCloudOidcConfig(ENV)).toEqual(CONFIG);
  });

  it.each([
    ["発行者が無い", { CLOUD_SIGNING_KEYS: ENV.CLOUD_SIGNING_KEYS }],
    ["発行者が https でない", { ...ENV, CLOUD_OIDC_ISSUER: "http://api.example.com/oidc/cloud" }],
    ["枠が無い", { CLOUD_OIDC_ISSUER: ISSUER }],
    ["枠が JSON でない", { ...ENV, CLOUD_SIGNING_KEYS: "a" }],
    ["枠が 0 個", { ...ENV, CLOUD_SIGNING_KEYS: "[]" }],
  ])("%sなら null", (_name, env) => {
    expect(readCloudOidcConfig(env)).toBeNull();
  });
});

describe("発見の文書", () => {
  it("issuer と、その下の jwks_uri と RS256 を返し、5 分の控えを許す", async () => {
    const response = await setup().call("GET", DISCOVERY);
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("max-age=300");
    expect(bodyOf(response)).toMatchObject({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks`, id_token_signing_alg_values_supported: ["RS256"] });
  });

  it("認可と token の端点を持たない（証明は公開の端点から出さない）", async () => {
    const body = bodyOf(await setup().call("GET", DISCOVERY)) as Record<string, unknown>;
    expect(body).not.toHaveProperty("authorization_endpoint");
    expect(body).not.toHaveProperty("token_endpoint");
  });
});

describe("公開鍵の端点", () => {
  it("枠の数だけ JWK を返し、5 分の控えを許す", async () => {
    const response = await setup(TWO_SLOTS).call("GET", JWKS);
    expect(response.statusCode).toBe(200);
    expect(response.headers?.["cache-control"]).toBe("max-age=300");
    expect(bodyOf(response)).toEqual({ keys: [publicJwkOf(KEYS.get("a")!), publicJwkOf(KEYS.get("b")!)] });
    expect(response.body).not.toContain("arn:");
  });

  it("KMS に届かなければ 500 でなく 503 にし、控えさせず、例外の文をログに出さない", async () => {
    const { call, logged, lines } = setup(CONFIG, { publicKey: async () => Promise.reject(new Error("acme-secret-value")) });
    const response = await call("GET", JWKS);
    expect(response.statusCode).toBe(503);
    expect(response.headers?.["cache-control"]).toBe("no-store");
    expect(bodyOf(response)).toEqual({ error: "temporarily_unavailable" });
    expect(logged()).toEqual([expect.objectContaining({ level: "error", fn: "cloud-oidc-fn", endpoint: "jwks", outcome: "temporarily_unavailable", status: 503 })]);
    expect(lines.join("\n")).not.toContain("acme-secret-value");
  });
});

describe("振り分け", () => {
  it.each([
    ["GET", "/oidc/cloud/token"],
    ["POST", JWKS],
    ["GET", "/idp/github/jwks"],
  ])("ほかの経路（%s %s）は 404", async (method, path) => {
    const response = await setup().call(method, path);
    expect(response.statusCode).toBe(404);
    expect(bodyOf(response)).toEqual({ error: "not_found" });
  });

  it("設定が読めなければ、どの経路も 503", async () => {
    for (const path of [DISCOVERY, JWKS]) expect((await setup(null).call("GET", path)).statusCode).toBe(503);
  });

  it("形の違うイベントでも投げずに 503", async () => {
    const handle = createCloudOidcHandler({ config: CONFIG, signer: testSigner, clock: createClock(), log: (context) => createLogger(context, () => {}) });
    const response = (await handle({} as APIGatewayProxyEventV2, {} as Context)) as APIGatewayProxyStructuredResultV2;
    expect(response.statusCode).toBe(503);
  });
});

// NOTE: 現状固定（#1822 のリファクタリングの前に、要求ごとのログの振る舞いを固定する）
describe("要求ごとのログ（現状固定）", () => {
  it.each([
    ["成功", CONFIG, DISCOVERY, { level: "info", endpoint: "discovery", outcome: "ok", status: 200 }],
    ["経路が無い", CONFIG, "/oidc/cloud/acme-path-value", { level: "info", endpoint: "unknown", outcome: "not_found", status: 404 }],
    ["設定が無い", null, JWKS, { level: "error", endpoint: "jwks", outcome: "temporarily_unavailable", status: 503 }],
  ] as const)("%sの要求は、端点の名前・結果の種類・状態・時間を 1 行で書き、要求の値を書かない", async (_name, config, path, expected) => {
    const { call, logged, lines } = setup(config);
    await call("GET", path);
    expect(logged()).toHaveLength(1);
    const line = logged()[0] ?? {};
    expect(line).toMatchObject({ ...expected, fn: "cloud-oidc-fn", request_id: "acme-request-1", msg: "発行者の公開の端点の要求に答えた" });
    expect(Object.keys(line).sort()).toEqual(["duration_ms", "endpoint", "fn", "level", "msg", "outcome", "request_id", "status", "time"]);
    expect(lines.join("\n")).not.toContain("acme-path-value");
  });
});

describe("defaultCloudOidcDeps", () => {
  it("環境変数から設定を読み、KMS の公開鍵を枠の ARN で読む", async () => {
    const asked: unknown[] = [];
    const kms = {
      send: async (command: GetPublicKeyCommand) => {
        asked.push(command.input.KeyId);
        return { PublicKey: KEYS.get("a") };
      },
    } as unknown as KMSClient;
    const deps = defaultCloudOidcDeps(ENV, { kms });
    expect(deps.config).toEqual(CONFIG);
    expect(await deps.signer.publicKey("a")).toEqual(KEYS.get("a"));
    expect(asked).toEqual([keyArn("a")]);
  });

  it("環境変数が無ければ設定は null で、関数は作れる", () => {
    expect(defaultCloudOidcDeps({}, { kms: {} as KMSClient }).config).toBeNull();
  });
});
