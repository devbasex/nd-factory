import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { RUNTIME_FEATURES, RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import { createClock } from "@nd-factory/core/clock";
import type { JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  normalizeInterval,
  OUTDATED_FILE,
  REQUEST_NONCE_HEADER,
  REREGISTER_FLAG_FILE,
  sendSigned as send,
  type ClientContext,
  type OnRejected,
} from "../src/client.ts";
import { makeInstallation, type Installation } from "../../../packages/core/test/fakes/response-keys.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { readState, writeState, type RuntimeState } from "../src/state.ts";
import { NEW_TOKEN, reply, startServer, TOKEN, verifyProof, type FakeServer } from "./support.ts";

let dir: string;
let jwk: JWK;
let server: FakeServer | undefined;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-client-"));
  jwk = await createDeviceKey("file", dir);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function seed(api: string, over: Partial<RuntimeState> = {}): Promise<void> {
  await writeState(dir, {
    api,
    token: TOKEN,
    machine_state: "pending",
    key_storage: "file",
    key_jwk: jwk as Record<string, unknown>,
    ...over,
  });
}

function context(over: Partial<ClientContext> = {}): ClientContext {
  return { dir, version: "0.1.0", signer: loadSigner("file", dir), sleep: async () => undefined, ...over };
}

const BODY = { sessions: [], paused: false };

/** 断られたときの処理を見ないテストは、何もしない処理を渡す */
const sendSigned = (route: Parameters<typeof send>[0], body: unknown, ctx: ClientContext, onRejected: OnRejected = () => undefined) => send(route, body, ctx, onRejected);

describe("sendSigned", () => {
  it("どの要求にも ND-Runtime-Version と、照合を通る proof を載せる", async () => {
    server = await startServer(async (req, res) => {
      const verdict = await verifyProof({
        proof: (req.headers["dpop"] as string | undefined) ?? null,
        token: TOKEN,
        url: `${server!.origin}${req.path}`,
        body: req.body,
        requestNonce: (req.headers[REQUEST_NONCE_HEADER.toLowerCase()] as string | undefined) ?? null,
        jwk,
      });
      reply(res, verdict.ok ? 200 : 401, { request_interval_seconds: 60 });
    });
    await seed(server.origin, { server_nonce: "server-nonce-0001" });
    const result = await sendSigned("heartbeats/create", BODY, context({ version: "0.1.7" }));
    expect(result.kind).toBe("ok");
    expect(server.requests[0]!.path).toBe("/v1/machine/heartbeats/create");
    expect(server.requests[0]!.headers[RUNTIME_VERSION_HEADER.toLowerCase()]).toBe("0.1.7");
    expect(server.requests[0]!.headers["nd-runtime-features"]).toBe(RUNTIME_FEATURES.join(","));
    expect(server.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("応答の nonce と token と request_interval_seconds と socket_url を状態へ書き、状態を online にする", async () => {
    server = await startServer((_req, res) => {
      reply(
        res,
        200,
        { request_interval_seconds: 60, socket_url: "wss://socket.example.test/stage", token: NEW_TOKEN },
        { "DPoP-Nonce": "server-nonce-0002" },
      );
    });
    await seed(server.origin);
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result.kind).toBe("ok");
    const state = (await readState(dir))!;
    expect(state).toMatchObject({
      machine_state: "online",
      server_nonce: "server-nonce-0002",
      token: NEW_TOKEN,
      request_interval_seconds: 60,
      socket_url: "wss://socket.example.test/stage",
    });
  });

  it("形の違う token の応答は取り込まない", async () => {
    server = await startServer((_req, res) => {
      reply(res, 200, { request_interval_seconds: 2, token: "not-a-token" });
    });
    await seed(server.origin);
    await sendSigned("heartbeats/create", BODY, context());
    expect((await readState(dir))!.token).toBe(TOKEN);
  });

  it.each([
    ["1 秒", 1, 2],
    ["0 秒", 0, 2],
    ["文字列", "fast", 2],
    ["null", null, 2],
    ["2 秒", 2, 2],
    ["60 秒", 60, 60],
  ])("request_interval_seconds が %s なら %i 秒として書く", async (_name, value, expected) => {
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: value }));
    await seed(server.origin);
    await sendSigned("heartbeats/create", BODY, context());
    expect((await readState(dir))!.request_interval_seconds).toBe(expected);
  });

  it("つながらない間は状態を進めない", async () => {
    server = await startServer((_req, res) => reply(res, 200, {}));
    const origin = server.origin;
    await server.close();
    server = undefined;
    await seed(origin, { server_nonce: "server-nonce-0001" });
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result).toEqual({ kind: "retry", reason: "network", network: "connect" });
    const state = (await readState(dir))!;
    expect(state.machine_state).toBe("pending");
    expect(state.server_nonce).toBe("server-nonce-0001");
    expect(state.token).toBe(TOKEN);
  });

  it.each([
    ["ENOTFOUND", "dns"],
    ["EAI_AGAIN", "dns"],
    ["ECONNREFUSED", "connect"],
    ["ETIMEDOUT", "timeout"],
    ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls"],
    ["CERT_HAS_EXPIRED", "tls"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls"],
  ])("つながらない理由 %s を %s と見分ける", async (code, network) => {
    await seed("https://api.example.com");
    const failing: typeof fetch = async () => await Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }));
    expect(await sendSigned("heartbeats/create", BODY, context({ fetch: failing }))).toEqual({ kind: "retry", reason: "network", network });
  });

  describe("応答が返り切らないとき", () => {
    /** 時間の上限。`abort` で、上限を過ぎたことにする */
    let limit: AbortController;
    beforeEach(() => {
      limit = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("上限は、API の関数の時間の上限より長く、切れているとみなす 180 秒の半分より短い", async () => {
      server = await startServer((_req, res) => reply(res, 200, {}));
      await seed(server.origin);
      await sendSigned("heartbeats/create", BODY, context());
      const ms = vi.mocked(AbortSignal.timeout).mock.calls[0]![0];
      expect(ms).toBeGreaterThan(API_FUNCTION_TIMING.functionTimeoutSeconds * 1000);
      expect(ms).toBeLessThan(90_000);
    });

    it("応答のヘッダーが返らなければ、上限でつながらないときと同じに扱う", async () => {
      // 要求は受けるが、応答しない
      server = await startServer(() => limit.abort());
      await seed(server.origin);
      expect(await sendSigned("heartbeats/create", BODY, context())).toEqual({ kind: "retry", reason: "network", network: "timeout" });
      expect(server.requests).toHaveLength(1);
    });

    it.each([
      ["止まった", "timeout", () => limit.abort()],
      ["切れた", "connect", (res: ServerResponse) => res.destroy()],
    ])("本文の途中で%sら、つながらないときと同じに扱い、状態を進めない", async (_name, network, interrupt) => {
      let sent: ServerResponse | undefined;
      server = await startServer((_req, res) => {
        sent = res;
        res.writeHead(200, { "content-type": "application/json", "DPoP-Nonce": "server-nonce-0002" });
        res.write('{"request_interval_seconds":');
      });
      await seed(server.origin, { server_nonce: "server-nonce-0001" });
      // ヘッダーを受け取ってから、本文を途切れさせる
      const headersThenInterrupt: typeof fetch = async (...args) => {
        const response = await fetch(...args);
        interrupt(sent!);
        return response;
      };
      expect(await sendSigned("heartbeats/create", BODY, context({ fetch: headersThenInterrupt }))).toEqual({ kind: "retry", reason: "network", network });
      expect(await readState(dir)).toMatchObject({ machine_state: "pending", server_nonce: "server-nonce-0001" });
    });
  });

  it.each([500, 502, 503])("%i では状態を進めず、同じ token で送り直せる", async (status) => {
    server = await startServer((_req, res) =>
      reply(res, status, { request_interval_seconds: 60, token: NEW_TOKEN }, { "DPoP-Nonce": "server-nonce-9999" }),
    );
    await seed(server.origin);
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result).toMatchObject({ kind: "retry", reason: String(status) });
    const state = (await readState(dir))!;
    expect(state.machine_state).toBe("pending");
    expect(state.server_nonce).toBeUndefined();
    expect(state.token).toBe(TOKEN);
  });

  it.each([
    ["machine_suspended", "suspended"],
    ["machine_deleted", "deleted"],
  ] as const)("401 %s で終了コード 3 の止め方をし、最後の状態を書いて登録し直しの印を残す", async (reason, machineState) => {
    server = await startServer((_req, res) => reply(res, 401, { reason }));
    await seed(server.origin, { machine_state: "online" });
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result).toEqual({ kind: "stopped", exitCode: 3, status: 401, reason });
    expect((await readState(dir))!.machine_state).toBe(machineState);
    expect((await stat(join(dir, REREGISTER_FLAG_FILE))).mode & 0o777).toBe(0o600);
    expect(server.requests).toHaveLength(1);
  });

  it("401 unauthorized は最後の状態を変えずに終了コード 3 の止め方をする", async () => {
    server = await startServer((_req, res) => reply(res, 401, { reason: "unauthorized" }));
    await seed(server.origin, { machine_state: "online" });
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result).toMatchObject({ kind: "stopped", exitCode: 3, reason: "unauthorized" });
    expect((await readState(dir))!.machine_state).toBe("online");
  });

  it("401 use_dpop_nonce は返された nonce で作り直して送り直す", async () => {
    server = await startServer(async (req, res, index) => {
      if (index === 0) return reply(res, 401, { reason: "use_dpop_nonce" }, { "DPoP-Nonce": "server-nonce-0003" });
      const verdict = await verifyProof({
        proof: (req.headers["dpop"] as string | undefined) ?? null,
        token: TOKEN,
        url: `${server!.origin}${req.path}`,
        body: req.body,
        requestNonce: (req.headers[REQUEST_NONCE_HEADER.toLowerCase()] as string | undefined) ?? null,
        jwk,
        serverNonce: "server-nonce-0003",
      });
      reply(res, verdict.ok ? 200 : 401, { request_interval_seconds: 2 });
    });
    await seed(server.origin, { server_nonce: "server-nonce-0001" });
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result.kind).toBe("ok");
    expect(server.requests).toHaveLength(2);
  });

  // 現状固定: nonce を受けられないか、同じ求めが続けば、止めずに後で送り直す
  it.each([
    ["nonce の無い", {}, 1],
    ["nonce を返し続ける", { "DPoP-Nonce": "server-nonce-0003" }, 3],
  ])("%s 401 use_dpop_nonce では、登録し直しの印を書かずに retry を返す", async (_name, headers, requests) => {
    server = await startServer((_req, res) => reply(res, 401, { reason: "use_dpop_nonce" }, headers));
    await seed(server.origin);
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject({ kind: "retry", reason: "use_dpop_nonce" });
    expect(server.requests).toHaveLength(requests);
    await expect(stat(join(dir, REREGISTER_FLAG_FILE))).rejects.toThrow();
  });

  it.each([
    [409, { kind: "retry", reason: "409" }],
    [400, { kind: "rejected", status: 400, reason: "body_invalid" }],
  ])("%i の扱い", async (status, expected) => {
    server = await startServer((_req, res) => reply(res, status, { reason: "body_invalid" }));
    await seed(server.origin);
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(expected);
    expect(server.requests).toHaveLength(1);
  });

  it.each([
    [200, 0],
    [400, 1],
    [409, 0],
    [429, 0],
    [503, 0],
  ])("%i の応答を受けると、断られたときの処理を %i 回呼ぶ。渡しても渡さなくても、同じ結果を返す", async (status, calls) => {
    server = await startServer((_req, res) => reply(res, status, { reason: "body_invalid" }));
    await seed(server.origin);
    const rejected: unknown[] = [];
    const result = await sendSigned("heartbeats/create", BODY, context(), (failed) => rejected.push(failed));
    expect(rejected).toEqual(Array.from({ length: calls }, () => result));
    expect(await sendSigned("heartbeats/create", BODY, context())).toEqual(result);
  });

  it("同じ 401 dpop_invalid が 3 回続いたら終了コード 3 で止める。時計のずれは終了コード 1", async () => {
    server = await startServer((_req, res) => reply(res, 401, { reason: "dpop_invalid" }));
    await seed(server.origin);
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject({ kind: "stopped", exitCode: 3 });
    expect(server.requests).toHaveLength(3);
    await server.close();

    server = await startServer((_req, res) => reply(res, 401, { reason: "dpop_invalid", detail: "clock_skew" }));
    await seed(server.origin);
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject({ kind: "stopped", exitCode: 1, reason: "clock_skew" });
    expect(server.requests).toHaveLength(1);
  });

  it("426 で outdated.json に最小の版を書き、終了コード 4 に当たる結果を返す", async () => {
    server = await startServer((_req, res) =>
      reply(res, 426, { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "0.2.0" }),
    );
    await seed(server.origin);
    const result = await sendSigned("heartbeats/create", BODY, context({ version: "0.1.0", nowMs: () => Date.parse("2026-12-01T00:00:00Z") }));
    expect(result).toEqual({ kind: "outdated", outdated: "0.2.0" });
    const file = JSON.parse(await readFile(join(dir, OUTDATED_FILE), "utf8")) as Record<string, unknown>;
    expect(file).toEqual({ min_version: "0.2.0", received_at: "2026-12-01T00:00:00.000Z", version: "0.1.0" });
    expect((await stat(join(dir, OUTDATED_FILE))).mode & 0o777).toBe(0o600);
    expect((await readState(dir))!.machine_state).toBe("pending");
  });

  it("429 は待つ秒（Retry-After。無ければ 60、上限 86,400）と上限の種類を返し、状態を進めない", async () => {
    const cases: Array<[string | undefined, number]> = [["30", 30], [undefined, 60], ["100000", 86_400], ["abc", 60]];
    for (const [header, seconds] of cases) {
      server = await startServer((_req, res) =>
        reply(res, 429, { type: "about:blank", status: 429, reason: "storage_limit" }, header === undefined ? {} : { "Retry-After": header }),
      );
      await seed(server.origin);
      expect(await sendSigned("heartbeats/create", BODY, context())).toEqual({
        kind: "limited",
        limited: "storage_limit",
        retryAfterSeconds: seconds,
      });
      expect((await readState(dir))!.machine_state).toBe("pending");
      await server.close();
      server = undefined;
    }
  });

  it("状態に接続先か token か端末キーが無ければ送らずに止める", async () => {
    await writeState(dir, {});
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject({ kind: "stopped", exitCode: 1, reason: "not_registered" });
  });
});

describe("normalizeInterval", () => {
  it("2 秒より短い値と読めない値は 2 秒にする", () => {
    expect(normalizeInterval(1.5)).toBe(2);
    expect(normalizeInterval(Number.NaN)).toBe(2);
    expect(normalizeInterval(undefined)).toBe(2);
    expect(normalizeInterval(60)).toBe(60);
  });
});

describe("応答の署名の検証", () => {
  /** api が署名して返すサーバー。null なら署名しない */
  const signedServer = async (by: () => Installation | null, status = 200, body: unknown = { request_interval_seconds: 60, token: NEW_TOKEN }, headers: Record<string, string> = {}): Promise<FakeServer> =>
    await startServer(async (req, res) => {
      const response = { url: `${server!.origin}${req.path}`, requestNonce: String(req.headers["nd-request-nonce"]), status, body: new TextEncoder().encode(JSON.stringify(body)), header: (name: string) => headers[name] ?? null };
      reply(res, status, body, { ...headers, ...(await by()?.sign(response)) });
    });
  const clock = createClock(() => Date.now());
  const refused = { kind: "retry", reason: "response_unverified" };

  it("固定した配布キーで検証できる応答だけを状態へ書く。署名の無い応答では token を進めず、報告する印を残す", async () => {
    const api = await makeInstallation(clock);
    let by: Installation | null = null;
    server = await signedServer(() => by);
    await seed(server.origin, { response_trust: { key: api.key } });
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(refused);
    expect(await readState(dir)).toMatchObject({ token: TOKEN, machine_state: "pending", response_unverified: true });
    by = await makeInstallation(clock);
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(refused);
    by = api;
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
    expect((await readState(dir))!.token).toBe(NEW_TOKEN);
  });

  it.each([302, 401, 426, 400])("署名の無い %i では、止まらず、版の食い違いの印も登録し直しの印も書かない", async (status) => {
    server = await signedServer(() => null, status, { reason: "machine_suspended" }, { location: "/elsewhere" });
    await seed(server.origin, { response_trust: { key: "k".repeat(43) } });
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(refused);
    expect(server.requests).toHaveLength(1);
    for (const file of [OUTDATED_FILE, REREGISTER_FLAG_FILE]) await expect(stat(join(dir, file))).rejects.toThrow();
  });

  it.each([429, 503])("API の手前が返した署名の無い %i は、送り直すだけで報告しない", async (status) => {
    server = await signedServer(() => null, status, {}, { "retry-after": "86400" });
    await seed(server.origin, { response_trust: { key: "k".repeat(43) } });
    expect(await sendSigned("heartbeats/create", BODY, context())).toEqual({ kind: "retry", reason: String(status), response: { status, reason: null, signed: false } });
    expect((await readState(dir))!.response_unverified).toBeUndefined();
  });

  it("前から登録しているマシンは、署名の無い古い API の応答を受け、最初に検証できた応答で配布キーを固定する。後は署名の無い応答を受けない", async () => {
    const api = await makeInstallation(clock);
    let by: Installation | null = null;
    server = await signedServer(() => by);
    await seed(server.origin);
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
    expect((await readState(dir))!.response_trust).toBeUndefined();
    by = api;
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
    expect((await readState(dir))!.response_trust).toEqual({ key: api.key });
    by = null;
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(refused);
  });

  it("配布キーの切り替えの途中は、新しいキーへ進み、前のキーの応答を受けずに送り直す。報告はしない", async () => {
    const before = await makeInstallation(clock);
    const after = await makeInstallation(clock, { from: before.distribution });
    let by = before;
    server = await signedServer(() => by);
    await seed(server.origin, { response_trust: { key: before.key } });
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
    by = after;
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
    by = before;
    expect(await sendSigned("heartbeats/create", BODY, context())).toMatchObject(refused);
    expect(await readState(dir)).toMatchObject({ response_trust: { key: after.key, previous: { key: before.key } } });
    expect((await readState(dir))!.response_unverified).toBeUndefined();
    by = after;
    expect((await sendSigned("heartbeats/create", BODY, context())).kind).toBe("ok");
  });

  it("手元の時計がずれているときは、時計のずれとして止まる", async () => {
    const api = await makeInstallation(clock);
    server = await signedServer(() => api, 401, { reason: "dpop_invalid", detail: "clock_skew" });
    await seed(server.origin, { response_trust: { key: api.key } });
    expect(await sendSigned("heartbeats/create", BODY, context({ nowMs: () => Date.now() + 3_600_000 }))).toEqual({ kind: "stopped", exitCode: 1, status: 401, reason: "clock_skew" });
  });
});
