import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join } from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { editorPageCsp } from "@nd-factory/contracts/web-config";
import { chromium, type Browser, type FrameLocator, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { createCommandRunner } from "../src/command.ts";
import { createEditorLinks, type EditorExec, type EditorLinks } from "../src/editor.ts";

// セッションのエディターの通し（docs/nd-factory/detail/session-editor.md の「開くまでの流れ」。#681 の受け入れ条件 1）。
// 本物のセッションのイメージのコンテナ（ポートの公開なし・--cap-drop ALL・no-new-privileges）の code-server に、本物の nd ランタイムのつなぎ
// （createEditorLinks）とエディターのページ（apps/web/scripts/build-editor.ts の出力）と Chromium で、中継を通してつなぐ。
// 中継は、中継の Lambda と同じく、チケットで 2 つの接続を結び、通の中身を開かずに相手へ渡す偽を置く。画面は、別のサイト（localhost）から
// エディターのオリジン（127.0.0.1）を枠に開き、postMessage でチケットを渡す偽を置く。
// 打つにはセッションのイメージ（ND_SESSION_IMAGE か、手元の nd-session:* の新しいもの）と Docker と Playwright の Chromium が要る。
// ND_EDITOR_RELAY_DELAY_MS を渡すと、偽の中継が 1 通ごとにその分だけ遅らせて渡し、開くまで（ツリーが出るまで）の時間を出す（設計の「確かめていないこと」の測り方）

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const EDITOR_DIST = join(ROOT, "apps/web/dist/editor");
const SESSION_SCRIPT = join(ROOT, "apps/nd-runtime/session/session.sh");
const CONTAINER = `nd-editor-it-${randomBytes(4).toString("hex")}`;
const REPOSITORY = "acme/demo";
const WORKSPACE = "/work/demo";
const STAGE = "acme-test-ws";
const TICKET = () => randomBytes(32).toString("base64url");
const RELAY_DELAY_MS = Number(process.env["ND_EDITOR_RELAY_DELAY_MS"] ?? "0");
const SESSION = "ses_00000000-0000-7000-8000-000000000001";

const DEMO_FILES: Record<string, string> = {
  "src/lib.ts": "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n",
  "src/main.ts": 'import { greet } from "./lib";\n\nconsole.log(greet("nd"));\n',
  "notes.txt": "the needle-in-haystack line\n",
  "tsconfig.json": '{ "compilerOptions": { "strict": true, "module": "esnext", "target": "es2022" } }\n',
};

function docker(args: readonly string[], input?: string): string {
  const result = spawnSync("docker", [...args], { encoding: "utf8", input, timeout: 120_000 });
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}

/** 試すセッションのイメージ。code-server が入っていなければ止める */
function sessionImage(): string {
  const image = process.env["ND_SESSION_IMAGE"] ?? docker(["images", "nd-session", "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").find((line) => line.trim() !== "");
  if (image === undefined) throw new Error("セッションのイメージが無い。nd ランタイムでセッションを 1 度始めるか、ND_SESSION_IMAGE を渡す");
  docker(["run", "--rm", "--entrypoint", "/opt/code-server/bin/code-server", image, "--version"]);
  return image;
}

const execInContainer = async (args: readonly string[]): Promise<EditorExec> => {
  const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => undefined);
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  stream.on("error", () => undefined);
  return { stream, kill: () => void child.kill("SIGKILL") };
};

const listen = async (server: Server, host: string): Promise<number> =>
  await new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript" };

/** 中継の Lambda の代わり。ブラウザー（Sec-WebSocket-Protocol と Origin）と nd ランタイム（ヘッダー）をチケットで結び、通を開かずに渡す */
function fakeRelay(editorOrigin: string, tickets: { browser: string; runtime: string }) {
  const server = createServer();
  const peers: Partial<Record<"browser" | "runtime", WebSocket>> = {};
  const refused: string[] = [];
  const relayed: string[] = [];
  const directions: ("browser" | "runtime")[] = [];
  const sideOf = (req: IncomingMessage): "browser" | "runtime" | null => {
    const protocols = String(req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    if (protocols.includes(EDITOR_PROTOCOL)) return protocols.includes(`${EDITOR_TICKET_PROTOCOL_PREFIX}${tickets.browser}`) && req.headers.origin === editorOrigin ? "browser" : null;
    return req.headers[EDITOR_TICKET_HEADER] === tickets.runtime && req.headers.origin === undefined ? "runtime" : null;
  };
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has(EDITOR_PROTOCOL) ? EDITOR_PROTOCOL : false) });
  server.on("upgrade", (req, socket, head) => {
    const side = sideOf(req);
    if (side === null || req.url !== `/${STAGE}`) {
      refused.push(String(req.headers.origin));
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      peers[side] = ws;
      ws.on("message", (data, binary) => {
        // バイナリーのフレームは運ばない（API Gateway と同じ）
        if (binary) return;
        relayed.push(data.toString());
        directions.push(side);
        const forward = (): void => peers[side === "browser" ? "runtime" : "browser"]?.send(data.toString());
        if (RELAY_DELAY_MS > 0) setTimeout(forward, RELAY_DELAY_MS);
        else forward();
      });
      ws.on("close", () => peers[side === "browser" ? "runtime" : "browser"]?.close());
    });
  });
  return { server, refused, relayed, directions };
}

describe("セッションのエディターの通し", () => {
  let browser: Browser;
  let page: Page;
  let links: EditorLinks;
  const servers: Server[] = [];
  let relay: ReturnType<typeof fakeRelay>;
  let openedAt = 0;
  /** 落ちたときに理由を読むための、ブラウザーの誤りの出力（どの枠のものも） */
  const browserErrors: string[] = [];

  beforeAll(async () => {
    const image = sessionImage();
    const built = spawnSync(process.execPath, [join(ROOT, "apps/web/scripts/build-editor.ts")], { encoding: "utf8" });
    if (built.status !== 0) throw new Error(`エディターのページを作れない: ${built.stderr}`);

    // セッションのコンテナと同じ形（ポートの公開なし・--cap-drop ALL・no-new-privileges）。手順は手元の session.sh を写して使う
    docker(["run", "-d", "--name", CONTAINER, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "sleep", image, "infinity"]);
    docker(["exec", "-u", "0", "-i", CONTAINER, "sh", "-c", "cat > /opt/nd-session/session.sh"], await readFile(SESSION_SCRIPT, "utf8"));
    for (const [path, content] of Object.entries(DEMO_FILES)) docker(["exec", "-i", CONTAINER, "sh", "-c", `mkdir -p "$(dirname "$1")" && cat > "$1"`, "sh", `${WORKSPACE}/${path}`], content);
    // 作業場所の信頼の確かめは設定で止めず、session.sh の起動の引数（--disable-workspace-trust）だけで出ないことを確かめる
    docker(["exec", "-i", CONTAINER, "sh", "-c", "mkdir -p /work/.nd/editor/data/User && cat > /work/.nd/editor/data/User/settings.json"], '{"telemetry.telemetryLevel": "off", "workbench.startupEditor": "none"}');

    const tickets = { browser: TICKET(), runtime: TICKET() };
    const editorServer = createServer();
    const editorPort = await listen(editorServer, "127.0.0.1");
    const editorOrigin = `http://127.0.0.1:${editorPort}`;
    relay = fakeRelay(editorOrigin, tickets);
    const relayUrl = `ws://127.0.0.1:${await listen(relay.server, "127.0.0.1")}/${STAGE}`;
    const appServer = createServer();
    const appOrigin = `http://localhost:${await listen(appServer, "127.0.0.1")}`;
    servers.push(editorServer, relay.server, appServer);

    // エディターのオリジン。CloudFront の関数と同じヘッダーを付ける
    editorServer.on("request", (req, res) => {
      void (async () => {
        const path = new URL(req.url ?? "/", editorOrigin).pathname;
        const headers = { "content-security-policy": editorPageCsp({ appOrigin, relayUrl }), "referrer-policy": "no-referrer" };
        if (path === "/config.json") return res.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify({ app_origin: appOrigin, relay_url: relayUrl }));
        const file = path === "/" ? "index.html" : path.slice(1);
        if (!/^[a-z]+\.(html|js)$/.test(file)) return res.writeHead(404, headers).end();
        res.writeHead(200, { ...headers, "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(await readFile(join(EDITOR_DIST, file)));
      })();
    });
    // 画面の代わり。エディターのページを枠に開き、受けられると知らされたらチケットを渡す
    appServer.on("request", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><body style="margin:0">
<iframe id="editor" src="${editorOrigin}/" style="border:0;width:100vw;height:100vh"></iframe>
<script>
  const frame = document.getElementById("editor");
  window.events = [];
  window.opened = [];
  // 画面のファイルの名前から開くのと同じく、開くファイルと行を postMessage で渡す
  window.openFile = (path, line, issue) => frame.contentWindow.postMessage({ type: "nd-editor.open", path, line, issue }, ${JSON.stringify(editorOrigin)});
  window.addEventListener("message", (event) => {
    window.events.push(event.data && event.data.type);
    if (event.origin === ${JSON.stringify(editorOrigin)} && event.data.type === "nd-editor.opened") window.opened.push(event.data.place);
    if (event.origin === ${JSON.stringify(editorOrigin)} && event.source === frame.contentWindow && event.data.type === "nd-editor.ready") {
      frame.contentWindow.postMessage({ type: "nd-editor.ticket", ticket: ${JSON.stringify(tickets.browser)} }, ${JSON.stringify(editorOrigin)});
    }
  });
</script></body></html>`);
    });

    links = createEditorLinks({ exec: execInContainer, docker: createCommandRunner("docker"), container: () => CONTAINER, log: () => undefined });
    links.accept([{ session_id: SESSION, editor_id: "edt_00000000-0000-7000-8000-000000000001", repository: REPOSITORY, relay_url: relayUrl, ticket: tickets.runtime }]);

    browser = await chromium.launch();
    page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    page.on("console", (message) => {
      browserErrors.push(`${message.type()}: ${message.text()}`.slice(0, 300));
    });
    page.on("pageerror", (error) => browserErrors.push(`pageerror: ${error.message}`.slice(0, 400)));
    openedAt = performance.now();
    await page.goto(`${appOrigin}/`);
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    links?.closeAll();
    for (const server of servers) server.close();
    spawnSync("docker", ["rm", "-f", CONTAINER]);
  });

  const workbench = (): FrameLocator => page.frameLocator("#editor").frameLocator("iframe");
  const inContainer = (path: string): string => docker(["exec", CONTAINER, "cat", path]);
  /** 前の操作が残した入力の欄や知らせを閉じる */
  const settle = async (): Promise<void> => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  };
  const runCommand = async (name: string): Promise<void> => {
    await settle();
    await page.keyboard.press("F1");
    await workbench().locator(".quick-input-widget input").fill(`>${name}`);
    // 一覧が絞り込まれる前の先頭を選ばないよう、選ばれた行が名前に合ってから決める
    await workbench().locator(".quick-input-list .monaco-list-row.focused", { hasText: name }).waitFor();
    await page.keyboard.press("Enter");
  };
  const openFile = async (path: string): Promise<void> => {
    const name = path.split("/").at(-1) ?? path;
    await settle();
    await page.keyboard.press("Control+P");
    await workbench().locator(".quick-input-widget input").fill(path);
    await workbench().locator(".quick-input-list .monaco-list-row.focused", { hasText: name }).waitFor();
    await page.keyboard.press("Enter");
    await workbench().locator(".tab.active", { hasText: name }).waitFor();
  };

  it("ファイルのツリーが出る", async () => {
    try {
      await workbench().locator(".explorer-folders-view .monaco-list-row", { hasText: "notes.txt" }).waitFor({ timeout: 120_000 });
    } catch (error) {
      const frames = page.frames().map((frame) => frame.url());
      const events = await page.evaluate("window.events");
      const counts = { browser: relay.directions.filter((d) => d === "browser").length, runtime: relay.directions.filter((d) => d === "runtime").length };
      throw new Error(`ツリーが出ない。枠: ${frames.join(" ")}\n画面が受けた: ${JSON.stringify(events)}\n中継: ${relay.relayed.length} 通 ${JSON.stringify(counts)} 先頭 ${relay.relayed.slice(0, 4).map((f) => f.slice(0, 12)).join(",")}\n${browserErrors.slice(-40).join("\n")}`, { cause: error });
    }
    if (RELAY_DELAY_MS > 0) console.info(`開く（ツリーが出るまで、片道 ${RELAY_DELAY_MS} ミリ秒）: ${Math.round(performance.now() - openedAt)} ミリ秒`);
    await expect(workbench().locator(".explorer-folders-view .monaco-list-row", { hasText: "src" }).count()).resolves.toBe(1);
  }, 180_000);

  it("作業場所を信頼するかを尋ねず、Restricted Mode の帯も出ない", async () => {
    await expect(workbench().getByText("Restricted Mode", { exact: false }).count()).resolves.toBe(0);
    await expect(workbench().getByText("Trust this folder", { exact: false }).count()).resolves.toBe(0);
    await expect(workbench().locator(".monaco-dialog-box").count()).resolves.toBe(0);
  });

  it("ファイルを開いて中身を読み、編集して保存するとコンテナのファイルが変わる", async () => {
    await workbench().locator(".explorer-folders-view .monaco-list-row", { hasText: "notes.txt" }).click();
    await workbench().locator(".monaco-editor .view-lines", { hasText: "needle-in-haystack" }).waitFor();
    await workbench().locator(".editor-instance .monaco-editor .view-lines").first().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("saved through the relay");
    await page.keyboard.press("Control+S");
    await expect.poll(() => inContainer(`${WORKSPACE}/notes.txt`), { timeout: 30_000 }).toContain("saved through the relay");
  }, 120_000);

  it("画面から渡したファイルの行を、VS Code の画面を読み直さずに開く。実行の作業場所に残っていればそちらを開く", async () => {
    const frames = page.frames().map((frame) => frame.url());
    await settle();
    await page.evaluate('window.openFile("src/lib.ts", 2, null)');
    await workbench().locator(".tab.active", { hasText: "lib.ts" }).waitFor({ timeout: 60_000 });
    await workbench().locator("#status\\.editor\\.selection", { hasText: /Ln 2,/ }).waitFor({ timeout: 30_000 });
    docker(["exec", "-i", CONTAINER, "sh", "-c", `mkdir -p ${WORKSPACE}/.worktrees/run/7 && cat > ${WORKSPACE}/.worktrees/run/7/notes.txt`], "the run's copy\n");
    await page.evaluate('window.openFile("notes.txt", 1, 7)');
    await workbench().locator(".monaco-editor .view-lines", { hasText: "the run's copy" }).waitFor({ timeout: 60_000 });
    await expect.poll(() => page.evaluate("window.opened")).toEqual(["main", "worktree"]);
    // 枠は開き直さず、開くファイルはどの枠の URL にも入らない
    expect(page.frames().map((frame) => frame.url())).toEqual(frames);
    for (const url of frames) expect(url).not.toMatch(/lib\.ts|notes\.txt/);
    // 後のテストがツリーの notes.txt を 1 つと決めて押すので、実行の作業場所を消し、開いたタブも閉じる
    docker(["exec", CONTAINER, "rm", "-rf", `${WORKSPACE}/.worktrees`]);
    await runCommand("View: Close All Editors");
    await expect.poll(() => workbench().locator(".explorer-folders-view .monaco-list-row", { hasText: "notes.txt" }).count(), { timeout: 30_000 }).toBe(1);
  }, 150_000);

  it("検索で、作業場所のファイルの中の語が見つかる", async () => {
    await runCommand("Search: Find in Files");
    await page.keyboard.type("needle-in-haystack");
    await workbench().locator(".search-view .monaco-list-row", { hasText: "notes.txt" }).waitFor({ timeout: 60_000 });
  }, 120_000);

  it("ターミナルで打ったコマンドがコンテナの中で動く", async () => {
    await runCommand("Terminal: Create New Terminal");
    await workbench().locator(".terminal-wrapper.active").waitFor({ timeout: 60_000 });
    // 信頼の確かめ（「Do you trust the authors of the files in this folder?」）を挟まずにターミナルが開く
    await expect(workbench().locator(".monaco-dialog-box").count()).resolves.toBe(0);
    // シェルが立ち上がる前に打った文字は捨てられることがあるので、ファイルができるまで打ち直す
    await expect
      .poll(
        async () => {
          await workbench().locator(".terminal-wrapper.active").click();
          await page.keyboard.type(`echo terminal-ok > ${WORKSPACE}/terminal.txt`);
          await page.keyboard.press("Enter");
          return docker(["exec", CONTAINER, "sh", "-c", `cat ${WORKSPACE}/terminal.txt 2> /dev/null || true`]);
        },
        { timeout: 90_000, interval: 3_000 },
      )
      .toContain("terminal-ok");
  }, 150_000);

  it("定義へ移動で、使っている関数の定義のファイルが開く", async () => {
    await openFile("src/main.ts");
    await workbench().locator(".monaco-editor .view-line span", { hasText: "greet" }).last().click();
    // 言語サーバーが立ち上がるまでは定義が見つからないので、開くまで打ち直す
    await expect
      .poll(
        async () => {
          await runCommand("Go to Definition");
          return await workbench().locator(".tab.active", { hasText: "lib.ts" }).count();
        },
        { timeout: 90_000, interval: 3_000 },
      )
      .toBe(1);
  }, 150_000);

  it("会話が作業中になると、開いたままのファイルが読むだけになり、指示待ちに戻ると編集できる", async () => {
    const machineSettings = "/work/.nd/editor/data/Machine/settings.json";
    await runCommand("View: Show Explorer");
    await workbench().locator(".explorer-folders-view .monaco-list-row", { hasText: "notes.txt" }).click();
    await workbench().locator(".tab.active", { hasText: "notes.txt" }).waitFor();
    links.follow(new Map([[SESSION, "working"]]));
    await expect.poll(() => inContainer(machineSettings), { timeout: 30_000 }).toContain("files.readonlyInclude");
    // 読むだけの編集器に打つと、VS Code が編集できないと知らせる。設定を読み直すまでは打ち直す
    await expect
      .poll(
        async () => {
          await workbench().locator(".editor-instance .monaco-editor .view-lines").first().click();
          await page.keyboard.type("x");
          return await workbench().locator(".monaco-editor-overlaymessage").count();
        },
        { timeout: 30_000, interval: 1_000 },
      )
      .toBeGreaterThan(0);
    links.follow(new Map([[SESSION, "waiting"]]));
    await expect.poll(() => inContainer(machineSettings), { timeout: 30_000 }).not.toContain("files.readonlyInclude");
    await expect
      .poll(
        async () => {
          await workbench().locator(".editor-instance .monaco-editor .view-lines").first().click();
          await page.keyboard.press("Control+End");
          await page.keyboard.type(" editable-again");
          await page.keyboard.press("Control+S");
          return inContainer(`${WORKSPACE}/notes.txt`);
        },
        { timeout: 30_000, interval: 2_000 },
      )
      .toContain("editable-again");
  }, 120_000);

  it("中継には運び方の形の通（公開鍵・受け取りの番号・base64 の暗号文）だけが流れ、1 通は 32 KB を超えない", () => {
    expect(relay.relayed.length).toBeGreaterThan(0);
    // base64 は空白を含まないので、空白を含む平文（ファイルの中身と打った文）が混じれば形に合わない
    const FRAME = /^(?:[hH][A-Za-z0-9_-]{87}|a\d{1,15}|d\d{1,15}\.[01]\.\d{1,15}:[A-Za-z0-9+/=]*)$/;
    expect(relay.relayed.filter((frame) => !FRAME.test(frame))).toEqual([]);
    expect(relay.relayed.some((frame) => frame.includes("saved through the relay") || frame.includes("the needle-in-haystack line"))).toBe(false);
    expect(Math.max(...relay.relayed.map((frame) => Buffer.byteLength(frame)))).toBeLessThanOrEqual(32 * 1024);
  });
});
