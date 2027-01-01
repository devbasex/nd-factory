// ほかの端末から開く道を実機で確かめるための、見本のアプリ（docs/nd-factory/test-procedure/local-environment-away.md）。
// HTTP・ログインの Cookie・ストリーミング・WebSocket・大きなファイルを、開いたブラウザーが自分で試して結果を出す。
// 公式の Node.js のイメージにこのファイルだけを載せて動かすので、npm の依存を足さない
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

/** ストリーミングで 1 件ずつ送る数と間隔。まとめて届けば、途中でためられている */
const EVENTS = 5;
const EVENT_GAP_MS = 300;
/** 大きなファイルの大きさ（10 MB） */
const LARGE_BYTES = 10 * 1024 * 1024;

const PAGE = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>見本のアプリ</title>
<h1>見本のアプリ</h1><p id="where"></p><ul id="results"></ul><p id="end">確かめています…</p>
<script type="module">
document.querySelector("#where").textContent = location.origin + " / " + navigator.userAgent;
const limit = (work) => Promise.race([work, new Promise((_, no) => setTimeout(() => no(new Error("60 秒で終わらない")), 60000))]);
const checks = {
  "HTTP": async () => (await (await fetch("/ping")).text()) === "pong",
  "ログインの Cookie": async () => { await fetch("/login", { method: "POST" }); return (await (await fetch("/me")).text()) === "taro" && !document.cookie.includes("sample_login"); },
  "ストリーミング": () => new Promise((yes, no) => { const at = []; const source = new EventSource("/events"); source.onerror = () => { source.close(); no(new Error("切れた")); };
    source.onmessage = () => { at.push(performance.now()); if (at.length === ${EVENTS}) { source.close(); yes(at.at(-1) - at[0] > ${(EVENTS - 1) * EVENT_GAP_MS * 0.5}); } }; }),
  "WebSocket": () => new Promise((yes, no) => { const socket = new WebSocket(location.origin.replace("http", "ws") + "/echo"); socket.onerror = () => no(new Error("つながらない"));
    socket.onopen = () => socket.send("hello"); socket.onmessage = ({ data }) => { socket.close(); yes(data === "hello"); }; }),
  "大きなファイル（10 MB）": async () => (await (await fetch("/large", { cache: "no-store" })).arrayBuffer()).byteLength === ${LARGE_BYTES},
};
let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  const from = performance.now();
  const result = await limit(check()).then((ok) => (ok ? "○" : "×"), (error) => "×（" + error.message + "）");
  if (result !== "○") failed += 1;
  const line = document.createElement("li"); line.textContent = name + ": " + result + " " + ((performance.now() - from) / 1000).toFixed(1) + " 秒"; document.querySelector("#results").append(line);
}
document.querySelector("#end").textContent = failed === 0 ? "すべて○" : failed + " 件が×";
</script></html>`;

/** 見本のアプリ。WebSocket は、短い文を 1 つのフレームで受けて同じ文を返すだけ */
export function createSampleApp(): Server {
  const server = createServer((request, response) => {
    const text = (body: string, headers: Record<string, string> = {}): void => void response.writeHead(200, { "content-type": "text/plain; charset=utf-8", ...headers }).end(body);
    switch (`${request.method} ${request.url}`) {
      case "GET /":
        return text(PAGE, { "content-type": "text/html; charset=utf-8" });
      case "GET /ping":
        return text("pong");
      case "POST /login":
        return text("", { "set-cookie": "sample_login=taro; Path=/; HttpOnly; SameSite=Lax" });
      case "GET /me":
        return text(/(?:^|; )sample_login=(\w+)/.exec(request.headers.cookie ?? "")?.[1] ?? "");
      case "GET /large":
        return void response.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.alloc(LARGE_BYTES));
      case "GET /events": {
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        let sent = 0;
        const timer = setInterval(() => {
          sent += 1;
          response.write(`data: ${sent}\n\n`);
          if (sent === EVENTS) response.end();
        }, EVENT_GAP_MS);
        response.on("close", () => clearInterval(timer));
        return;
      }
      default:
        response.writeHead(404).end();
    }
  });
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => socket.destroy());
    socket.on("data", (frame: Buffer) => {
      const length = (frame[1] ?? 0) & 0x7f;
      if (frame[0] !== 0x81 || length > 125 || frame.length < 6 + length) return void socket.end();
      const mask = frame.subarray(2, 6);
      const body = frame.subarray(6, 6 + length).map((byte, index) => byte ^ mask[index % 4]!);
      socket.write(Buffer.concat([Buffer.from([0x81, length]), body]));
    });
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) createSampleApp().listen(18_081, () => console.log("見本のアプリが 18081 で動いています。終えるときは Ctrl+C を押します"));
