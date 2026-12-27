import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUNTIME_VERSION_HEADER } from "@nd-factory/contracts/machine-endpoint";
import type { JWK } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REQUEST_NONCE_HEADER, SEND_AT_FILE, type ClientContext } from "../src/client.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { connectWake, isAllowedSocketUrl, wakeBackoffMs, type WakeClosed } from "../src/socket.ts";
import { writeState } from "../src/state.ts";
import { waitUntil } from "./fixtures/wait.ts";
import { startSocketServer, type FakeSocketServer } from "./fixtures/websocket.ts";
import { TOKEN, verifyProof } from "./support.ts";

let dir: string;
let jwk: JWK;
let server: FakeSocketServer;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-socket-"));
  jwk = await createDeviceKey("file", dir);
  server = await startSocketServer();
});
afterEach(async () => {
  await server.close();
  await rm(dir, { recursive: true, force: true });
});

async function seed(over: { socket_url?: string } = {}): Promise<void> {
  await writeState(dir, {
    api: "https://api.example.test",
    token: TOKEN,
    machine_state: "online",
    key_storage: "file",
    key_jwk: jwk as Record<string, unknown>,
    server_nonce: "server-nonce-0001",
    socket_url: over.socket_url ?? server.url,
  });
}

function context(): ClientContext {
  return { dir, version: "0.1.7", signer: loadSigner("file", dir) };
}

describe("wakeBackoffMs", () => {
  it("1 秒から 5 分までの指数", () => {
    expect([0, 1, 2, 3].map(wakeBackoffMs)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(wakeBackoffMs(8)).toBe(256_000);
    expect(wakeBackoffMs(9)).toBe(300_000);
    expect(wakeBackoffMs(40)).toBe(300_000);
  });
});

describe("connectWake", () => {
  it("token と proof（GET・本文は空）とヘッダ ND-Runtime-Version を付けてつなぎ、つなぐ要求を送る時刻のファイルに入れる", async () => {
    await seed();
    let woke = 0;
    let opened = false;
    const handle = connectWake(context(), () => (woke += 1), { onOpen: () => (opened = true) });
    await waitUntil(() => opened);
    expect(handle.connected()).toBe(true);
    const headers = server.connects[0]!;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers[RUNTIME_VERSION_HEADER.toLowerCase()]).toBe("0.1.7");
    // `$connect` の照合（htm は GET、htu は WebSocket の URL、本文は空）を通る
    const verdict = await verifyProof({
      proof: (headers.dpop as string | undefined) ?? null,
      token: TOKEN,
      url: server.url,
      body: new Uint8Array(),
      requestNonce: (headers[REQUEST_NONCE_HEADER.toLowerCase()] as string | undefined) ?? null,
      jwk,
      method: "GET",
    });
    expect(verdict.ok).toBe(true);
    const sent = (await readFile(join(dir, SEND_AT_FILE), "utf8")).trim().split("\n");
    expect(sent).toHaveLength(1);
    handle.close();
  });

  it("wake で onWake が呼ばれ、ほかの通知では呼ばれない", async () => {
    await seed();
    let woke = 0;
    const handle = connectWake(context(), (type) => void (type === "wake" && (woke += 1)));
    await waitUntil(() => handle.connected());
    server.send({ type: "other" });
    server.send({ type: "wake" });
    server.send({ type: "wake" });
    await waitUntil(() => woke === 2);
    expect(woke).toBe(2);
    handle.close();
  });

  it("決めた間隔ごとに ping を送る（テストでは短い間隔）", async () => {
    await seed();
    const handle = connectWake(context(), () => undefined, { pingMs: 20 });
    await waitUntil(() => server.pings >= 2);
    expect(handle.connected()).toBe(true);
    handle.close();
  });

  it("ping に決めた時間のうちに pong が返らなければ、切れたと見て接続を捨て、pong_timeout を知らせる", async () => {
    await seed();
    const closed: WakeClosed[] = [];
    const handle = connectWake(context(), () => undefined, { pingMs: 20, pongTimeoutMs: 40, onClosed: (info) => closed.push(info) });
    await waitUntil(() => handle.connected());
    server.silenceAll();
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: true, reason: "pong_timeout" });
    expect(handle.connected()).toBe(false);
    await waitUntil(() => server.open() === 0);
  });

  it("切れると onClosed で everOpened を知らせる。こちらから close したときは知らせない", async () => {
    await seed();
    const closed: WakeClosed[] = [];
    const first = connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => first.connected());
    server.dropAll();
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toMatchObject({ everOpened: true, reason: "closed" });
    expect(first.connected()).toBe(false);

    const second = connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => second.connected());
    second.close();
    await waitUntil(() => server.closes === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(closed).toHaveLength(1);
  });

  it("相手が終了の番号を付けて切ると、その番号を知らせる", async () => {
    await seed();
    const closed: WakeClosed[] = [];
    const handle = connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => handle.connected());
    server.closeAll(1001);
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: true, reason: "closed", closeCode: 1001 });
  });

  it("つながった後の回線の誤りは、誤りの名前を知らせる", async () => {
    await seed();
    const closed: WakeClosed[] = [];
    const handle = connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => handle.connected());
    server.resetAll();
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: true, reason: "closed", closeCode: 1006, error: "ECONNRESET" });
  });

  it("つながらない回線の誤りは、誤りの名前だけを知らせる", async () => {
    await server.close();
    await seed();
    const closed: WakeClosed[] = [];
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: false, reason: "error", error: "ECONNREFUSED" });
  });

  it("握手が 401・426・429 で拒まれると、状態コードと Retry-After を知らせる", async () => {
    await seed();
    const closed: WakeClosed[] = [];
    server.rejectWith(401);
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: false, reason: "rejected", status: 401 });
    server.rejectWith(429, { "Retry-After": "30" });
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 2);
    expect(closed[1]).toEqual({ everOpened: false, reason: "rejected", status: 429, retryAfterSeconds: 30 });
    server.rejectWith(426);
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 3);
    expect(closed[2]).toMatchObject({ status: 426 });
  });

  it("ループバックでない平文の ws: にはつながず、token と proof を送らない", async () => {
    await seed({ socket_url: "ws://api.example.test/dev" });
    const closed: WakeClosed[] = [];
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toEqual({ everOpened: false, reason: "unavailable" });
    expect(server.connects).toHaveLength(0);
    await expect(readFile(join(dir, SEND_AT_FILE), "utf8")).rejects.toThrow();
  });

  it("isAllowedSocketUrl は wss: と、ループバックの ws: だけを許す", () => {
    expect(isAllowedSocketUrl(new URL("wss://ws.example.test/v1"))).toBe(true);
    expect(isAllowedSocketUrl(new URL("ws://127.0.0.1:8080/dev"))).toBe(true);
    expect(isAllowedSocketUrl(new URL("ws://localhost/dev"))).toBe(true);
    expect(isAllowedSocketUrl(new URL("ws://[::1]/dev"))).toBe(true);
    expect(isAllowedSocketUrl(new URL("ws://ws.example.test/v1"))).toBe(false);
    expect(isAllowedSocketUrl(new URL("https://ws.example.test/v1"))).toBe(false);
  });

  it("つながらない・socket_url が無いときも、onClosed を呼ぶ", async () => {
    await seed({ socket_url: "ws://127.0.0.1:1/dev" });
    const closed: WakeClosed[] = [];
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 1);
    expect(closed[0]).toMatchObject({ everOpened: false });
    await writeState(dir, { api: "https://api.example.test", token: TOKEN, key_jwk: jwk as Record<string, unknown> });
    connectWake(context(), () => undefined, { onClosed: (info) => closed.push(info) });
    await waitUntil(() => closed.length === 2);
  });
});
