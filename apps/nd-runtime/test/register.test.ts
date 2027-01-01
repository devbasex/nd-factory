import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { heartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OUTDATED_FILE, REREGISTER_FLAG_FILE, SEND_AT_FILE } from "../src/client.ts";
import { initCommand } from "../src/keys.ts";
import { STOP_FILE } from "../src/pc-stops.ts";
import { readSecretLine, registerCommand } from "../src/register.ts";
import { readState, writeState } from "../src/state.ts";
import { fakeIo, MACHINE_ID, NEW_TOKEN, reply, startServer, TOKEN, type FakeServer } from "./support.ts";

let root: string;
let dir: string;
let server: FakeServer | undefined;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-register-"));
  dir = join(root, "state");
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await rm(root, { recursive: true, force: true });
});

/** file の端末キーを作っておく */
async function initKey(): Promise<void> {
  const fake = fakeIo({ home: root });
  const code = await initCommand(dir, { newKey: false, force: false }, fake.io, {
    probe: { arch: "x64", isWsl: async () => true, tpmDeviceUsable: async () => false, tpmProviderLoads: async () => false, helperAvailable: async () => false },
    helperSource: "// swift",
  });
  expect(code).toBe(0);
}

async function register(opts: { api: string; distributionKey?: string; yes?: boolean; stdin?: string; answers?: string[]; interactive?: boolean }) {
  const fake = fakeIo({ home: root, stdin: opts.stdin ?? `${TOKEN}\n`, answers: opts.answers ?? [], interactive: opts.interactive ?? false });
  const code = await registerCommand(
    dir,
    { api: opts.api, ...(opts.yes === undefined ? {} : { yes: opts.yes }), ...(opts.distributionKey === undefined ? {} : { distributionKey: opts.distributionKey }) },
    fake.io,
    { version: "0.1.0", sleep: async () => undefined },
  );
  return { code, ...fake };
}

describe("registerCommand", () => {
  it("端末キーが無ければ init を促して終了コード 1", async () => {
    const result = await register({ api: "https://api.example.test" });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain("init");
  });

  it("接続先が https でなければ終了コード 2（ループバックだけ http を許す）", async () => {
    await initKey();
    expect((await register({ api: "http://api.example.test" })).code).toBe(2);
    expect((await register({ api: "not a url" })).code).toBe(2);
  });

  it("形の違う token は終了コード 2 で、何も送らず状態に token を書かない", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    const result = await register({ api: server.origin, stdin: "ndfm_broken\n" });
    expect(result.code).toBe(2);
    expect(result.err.join("\n")).toContain("登録トークンの形式が違います");
    expect(server.requests).toHaveLength(0);
    expect((await readState(dir))!.token).toBeUndefined();
  });

  it("接続先の確認で「続けない」なら何も送らず終了コード 1", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    const result = await register({ api: server.origin, interactive: true, answers: ["n"] });
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect((await readState(dir))!.token).toBeUndefined();
  });

  it("登録して最初のハートビートを送り、応答の値を状態へ書き、接続先と owner_name を表示する", async () => {
    await initKey();
    await writeFile(join(dir, REREGISTER_FLAG_FILE), "x\n");
    server = await startServer((_req, res) =>
      reply(
        res,
        200,
        { request_interval_seconds: 60, owner_name: "山田", socket_url: "wss://socket.example.test/stage" },
        { "DPoP-Nonce": "server-nonce-0002" },
      ),
    );
    const result = await register({ api: server.origin, yes: true });
    expect(result.code).toBe(0);

    const request = server.requests[0]!;
    expect(request.path).toBe("/v1/machine/heartbeats/create");
    expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers["nd-runtime-version"]).toBe("0.1.0");
    const body = heartbeatRequest.parse(JSON.parse(request.body.toString("utf8")));
    const state = (await readState(dir))!;
    expect(body.registration_jwk).toEqual(state.key_jwk);
    expect(body.key_storage).toBe("file");

    expect(state).toMatchObject({
      api: server.origin,
      token: TOKEN,
      machine_id: MACHINE_ID,
      machine_state: "online",
      server_nonce: "server-nonce-0002",
      request_interval_seconds: 60,
      socket_url: "wss://socket.example.test/stage",
    });
    expect(state.send_declined).toBeUndefined();
    const text = result.out.join("\n");
    expect(text).toContain(`接続先: ${server.origin}`);
    expect(text).toContain("山田");
    // token は表示しない
    expect(text).not.toContain(TOKEN);
    expect(result.err.join("\n")).not.toContain(TOKEN);
    expect((await stat(join(dir, SEND_AT_FILE))).mode & 0o777).toBe(0o600);
    await expect(stat(join(dir, REREGISTER_FLAG_FILE))).rejects.toThrow();
  });

  it("渡された配布キーを固定し、署名の無い応答では登録を終えない。登録し直すと、前の固定を外す", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60, token: NEW_TOKEN }));
    expect((await register({ api: server.origin, distributionKey: "short" })).code).toBe(2);
    const refused = await register({ api: server.origin, yes: true, distributionKey: "k".repeat(43) });
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n")).toContain("署名を検証できませんでした");
    expect(await readState(dir)).toMatchObject({ token: TOKEN, machine_state: "pending", response_trust: { key: "k".repeat(43) } });
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    expect((await readState(dir))!.response_trust).toBeUndefined();
  });

  it("応答の新しい token を状態へ書く", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 2, token: NEW_TOKEN }));
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    expect((await readState(dir))!.token).toBe(NEW_TOKEN);
  });

  it("登録のあと「続けない」を選ぶと、会話ログを送らない印を書く", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60, owner_name: "山田" }));
    const result = await register({ api: server.origin, interactive: true, answers: ["y", "n"] });
    expect(result.code).toBe(0);
    expect((await readState(dir))!.send_declined).toBe(true);
    expect(result.out.join("\n")).toContain("送らない");
  });

  it("--yes を付けて登録し直すと、送らない印を外す", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    await register({ api: server.origin, interactive: true, answers: ["y", "n"] });
    expect((await readState(dir))!.send_declined).toBe(true);
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    expect((await readState(dir))!.send_declined).toBeUndefined();
  });

  it("「続けない」を選んだ後の登録し直しは、通信の失敗でも送らない印を外さない", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    await register({ api: server.origin, interactive: true, answers: ["y", "n"] });
    await server.close();
    server = await startServer((_req, res) => reply(res, 503, {}));
    expect((await register({ api: server.origin, yes: true })).code).toBe(1);
    expect((await readState(dir))!.send_declined).toBe(true);
  });

  it("持ち主の確認の前は、送らない印を立てたまま送る", async () => {
    await initKey();
    let seen: boolean | undefined;
    server = await startServer((_req, res) => {
      void readState(dir).then((state) => {
        seen = state?.send_declined;
        reply(res, 200, { request_interval_seconds: 60 });
      });
    });
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    expect(seen).toBe(true);
    expect((await readState(dir))!.send_declined).toBeUndefined();
  });

  it("登録し直すと、マシンの ID を今回の token から取り直す", async () => {
    await initKey();
    const state = (await readState(dir))!;
    await writeState(dir, { ...state, machine_id: "mch_0190a0b0-0000-7000-8000-0000000000ff" });
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    expect((await readState(dir))!.machine_id).toBe(MACHINE_ID);
  });

  it("解除された PC を登録し直すと、解除で止めた印を引き継がない（#3001）", async () => {
    await initKey();
    await writeState(dir, { ...(await readState(dir))!, machine_id: MACHINE_ID, machine_state: "deleted" });
    await writeFile(join(dir, STOP_FILE), "{}");
    server = await startServer((_req, res) => reply(res, 200, { request_interval_seconds: 60 }));
    expect((await register({ api: server.origin, yes: true })).code).toBe(0);
    await expect(stat(join(dir, STOP_FILE))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    [401, "machine_deleted"],
    [400, "body_invalid"],
  ])("%i は理由を出して終了コード 1", async (status, reason) => {
    await initKey();
    server = await startServer((_req, res) => reply(res, status, { reason }));
    const result = await register({ api: server.origin, yes: true });
    expect(result.code).toBe(1);
    expect(result.err.join("\n")).toContain(reason);
    expect(result.err.join("\n")).toContain("登録し直して");
  });

  it("426 は更新を促して終了コード 4 で、outdated.json を書く", async () => {
    await initKey();
    server = await startServer((_req, res) =>
      reply(res, 426, { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "0.2.0" }),
    );
    const result = await register({ api: server.origin, yes: true });
    expect(result.code).toBe(4);
    expect(result.err.join("\n")).toContain("0.2.0");
    expect(JSON.parse(await readFile(join(dir, OUTDATED_FILE), "utf8"))).toMatchObject({ min_version: "0.2.0", version: "0.1.0" });
  });

  it("5xx では状態を進めず終了コード 1", async () => {
    await initKey();
    server = await startServer((_req, res) => reply(res, 503, {}, { "DPoP-Nonce": "server-nonce-9999" }));
    const result = await register({ api: server.origin, yes: true });
    expect(result.code).toBe(1);
    const state = (await readState(dir))!;
    expect(state.machine_state).toBe("pending");
    expect(state.server_nonce).toBeUndefined();
  });
});

describe("readSecretLine", () => {
  it("最初の 1 行を返し、改行の無い入力は終わりまでを返す", async () => {
    expect(await readSecretLine(Readable.from(["abc\nrest"]))).toBe("abc");
    expect(await readSecretLine(Readable.from(["ab", "cd"]))).toBe("abcd");
    expect(await readSecretLine(Readable.from(["x\r\n"]))).toBe("x");
  });

  it("端末の Ctrl+C では、改行と同じく後片付けをしてから中断を返す", async () => {
    const modes: boolean[] = [];
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: (mode: boolean) => {
        modes.push(mode);
      },
    });
    const pending = readSecretLine(input);
    input.write("ab\u0003");
    await expect(pending).rejects.toThrow("中断");
    expect(modes).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
    expect(input.listenerCount("error")).toBe(0);
    expect(input.isPaused()).toBe(true);
  });
});
