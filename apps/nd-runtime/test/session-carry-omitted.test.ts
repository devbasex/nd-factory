import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { CarryOmitted } from "@nd-factory/contracts/session-carry";
import { createRelayEndpoint, RELAY_KINDS, type RelayItem } from "@nd-factory/core/editor-relay";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createCarryOmittedStore } from "../src/session-carry-omitted.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";

// 引き継がなかったものの一覧の置き場と、`run` がエディターの中継で答えること（docs/nd-factory/session-move.md の「上限」）。
// 要求の形・ほかのセッション・中継とログの平文は editor-links.test.ts が受け持つ

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
const SES_2 = "ses_01890a5d-ac96-774b-bcce-0000000000b2";
const SECRET_NAME = "secret-plan.md";
const OMITTED: CarryOmitted[] = [
  { path: `web/${SECRET_NAME}`, bytes: 60_000_000, reason: "file_limit" },
  { path: "web/.env", bytes: 12, reason: "ignored" },
];

describe("一覧の置き場", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-carry-omitted-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("書いた一覧をセッションごとに読み、書き直すと置き換わる", async () => {
    const store = createCarryOmittedStore(dir, "received");
    await store.write(SES, OMITTED);
    await store.write(SES_2, []);
    expect(await store.read(SES)).toEqual({ ok: true, omitted: OMITTED });
    expect(await store.read(SES_2)).toEqual({ ok: true, omitted: [] });
    await store.write(SES, OMITTED.slice(1));
    expect(await store.read(SES)).toEqual({ ok: true, omitted: OMITTED.slice(1) });
  });

  it("消すとそのセッションだけ not_found になる。無い一覧を消しても投げない", async () => {
    const store = createCarryOmittedStore(dir, "received");
    await store.write(SES, OMITTED);
    await store.write(SES_2, OMITTED);
    await store.remove(SES);
    await store.remove(SES);
    expect(await store.read(SES)).toEqual({ ok: false, error: "not_found" });
    expect(await store.read(SES_2)).toEqual({ ok: true, omitted: OMITTED });
  });

  it("受け取った一覧と、この PC に残した一覧は、同じセッションでも混ざらない", async () => {
    const [received, left] = [createCarryOmittedStore(dir, "received"), createCarryOmittedStore(dir, "left")];
    await received.write(SES, OMITTED);
    await left.write(SES, []);
    expect([await received.read(SES), await left.read(SES)]).toEqual([{ ok: true, omitted: OMITTED }, { ok: true, omitted: [] }]);
    await received.remove(SES);
    expect(await left.read(SES)).toEqual({ ok: true, omitted: [] });
  });

  it("持ち主だけが読める権限で置き、壊れた一覧は failed にする", async () => {
    const store = createCarryOmittedStore(dir, "received");
    await store.write(SES, OMITTED);
    const folder = join(dir, "session-carry-omitted");
    const [name] = await readdir(folder);
    const file = join(folder, name!);
    expect([(await stat(folder)).mode & 0o777, (await stat(file)).mode & 0o777]).toEqual([0o700, 0o600]);
    for (const broken of ["{", JSON.stringify([{ path: SECRET_NAME }])]) {
      await writeFile(file, broken);
      expect(await store.read(SES)).toEqual({ ok: false, error: "failed" });
    }
  });
});

describe("runCommand: 一覧の答え", { timeout: 30_000 }, () => {
  let h: Harness;
  let relay: WebSocketServer;
  beforeEach(async () => {
    h = await createStridedHarness({ server: { interval: 2 } });
    relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  });
  afterEach(async () => {
    for (const client of relay.clients) client.terminate();
    relay.close();
    await h.cleanup();
  });

  /** 止まっているセッションの、`docker system df` の内訳。作業場所 5 GB とサイドカーのデータ 2 GB と書き込みの層 1 GB */
  const LABELS = `dev.nd-factory.session=${SES}`;
  const DF = JSON.stringify({
    Images: [],
    Containers: [{ Names: `nd-${SES}`, Labels: LABELS, State: "exited", Size: "1GB (virtual 9GB)" }],
    Volumes: [
      { Name: `nd-${SES}-work`, Labels: LABELS, Size: "5GB" },
      { Name: `nd-${SES}-docker`, Labels: LABELS, Size: "2GB" },
    ],
  });
  const LEFT: CarryOmitted[] = [{ path: `web/left-${SECRET_NAME}`, bytes: 7, reason: "ignored" }];

  it.each([
    ["On の間は、受け取った一覧を答える", true, {}, { ok: true, omitted: OMITTED }],
    ["On の間は、移動済みのセッションの接続に、コンテナが止まっていても、この PC に残した一覧と残る分の大きさを答える", true, { carry_only: true }, { ok: true, omitted: LEFT, left_bytes: 8_000_000_000 }],
    ["Off の間は、一覧が置いてあっても not_found を返す", false, {}, { ok: false, error: "not_found" }],
    ["Off の間は、移動済みのセッションの接続にも not_found を返す", false, { carry_only: true }, { ok: false, error: "not_found" }],
  ])("フィーチャートグル session_move が %s。名前はログにも API への要求にも出ない", async (_name, on, over, expected) => {
    await createCarryOmittedStore(h.dir, "received").write(SES, OMITTED);
    await createCarryOmittedStore(h.dir, "left").write(SES, LEFT);
    h.server.featureFlags = [{ name: "session_move", on }];
    const stop = { session_id: SES, generation: 1, kind: "stop", repository: "acme/web", branch: null, confirmed: null } as unknown as SessionInstruction;
    const editor = { session_id: SES, editor_id: "edt_01890a5d-ac96-774b-bcce-000000000001", repository: "acme/web", relay_url: "wss://relay.example.com/acme-test-ws", ticket: "T".repeat(43), ...over };

    const got: RelayItem[] = [];
    relay.once("connection", (ws) => {
      const made = createRelayEndpoint("browser", { send: (text) => ws.send(text) }, (items) => got.push(...items));
      ws.on("message", (data: Buffer) => void made.then((endpoint) => endpoint.receive(data.toString("utf8"))));
      void made.then((endpoint) => {
        endpoint.start();
        endpoint.send({ channel: 1, kind: RELAY_KINDS.carry, data: new TextEncoder().encode(JSON.stringify({ op: "omitted" })) });
      });
    });
    h.start({
      sessionDocker: async (args) => ({ code: 0, stdout: args[0] === "info" ? "{}" : args.includes("--verbose") ? DF : "", stderr: "" }),
      editorConnect: () => new WebSocket(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`),
      editorExec: async () => ({ stream: new PassThrough(), kill: () => undefined }),
    });
    // 起動した直後に 1 回測る内訳が済んでから、指示を渡す
    const measured = async (): Promise<boolean> => (await Promise.all((await readdir(join(h.dir, "storage")).catch(() => [])).map(async (name) => await readFile(join(h.dir, "storage", name), "utf8")))).join("").includes(`session:${SES}:work`);
    for (let tries = 0; tries < 50 && !(await measured()); tries += 1) await h.settle();
    h.server.sessionInstructions = [stop];
    h.server.fixed.set("session_instructions/list", { status: 200, body: { instructions: [stop], editors: [editor], request_interval_seconds: 2 } });
    await h.runUntil(() => got.length > 0);

    expect(got.map(({ channel, kind }) => ({ channel, kind }))).toEqual([{ channel: 1, kind: RELAY_KINDS.carry }]);
    expect(JSON.parse(new TextDecoder().decode(got[0]!.data))).toEqual(expected);
    const seen = [...h.io.err, ...h.io.out, ...h.server.http.requests.map(({ body }) => body.toString("utf8"))].join("\n");
    expect(seen).not.toContain(SECRET_NAME);
  });
});
