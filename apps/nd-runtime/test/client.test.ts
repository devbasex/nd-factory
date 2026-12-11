import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import type { JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  normalizeInterval,
  OUTDATED_FILE,
  REQUEST_NONCE_HEADER,
  REREGISTER_FLAG_FILE,
  sendSigned,
  type ClientContext,
} from "../src/client.ts";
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
    extra_config_dirs: [],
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
    expect(server.requests[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("応答の nonce と token と request_interval_seconds と socket_url を状態へ書き、状態を online にする", async () => {
    server = await startServer((_req, res) => {
      reply(
        res,
        200,
        { request_interval_seconds: 60, socket_url: "wss://socket.example.test/stage" },
        { "DPoP-Nonce": "server-nonce-0002", "ND-Machine-Token": NEW_TOKEN },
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

  it("形の違う token の応答ヘッダは取り込まない", async () => {
    server = await startServer((_req, res) => {
      reply(res, 200, { request_interval_seconds: 2 }, { "ND-Machine-Token": "not-a-token" });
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
    expect(result).toEqual({ kind: "retry", reason: "network" });
    const state = (await readState(dir))!;
    expect(state.machine_state).toBe("pending");
    expect(state.server_nonce).toBe("server-nonce-0001");
    expect(state.token).toBe(TOKEN);
  });

  it.each([500, 502, 503])("%i では状態を進めず、同じ token で送り直せる", async (status) => {
    server = await startServer((_req, res) =>
      reply(res, status, { request_interval_seconds: 60 }, { "DPoP-Nonce": "server-nonce-9999", "ND-Machine-Token": NEW_TOKEN }),
    );
    await seed(server.origin);
    const result = await sendSigned("heartbeats/create", BODY, context());
    expect(result).toEqual({ kind: "retry", reason: String(status) });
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
    await writeState(dir, { extra_config_dirs: [] });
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
