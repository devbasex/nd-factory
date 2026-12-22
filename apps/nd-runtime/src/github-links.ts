import { rm } from "node:fs/promises";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部ではなく、コンテナの中のループバックで git と gh の要求を受ける
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, performServerHandshake, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import { Duplex, Readable, type Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import type { EditorExec } from "./editor.ts";
import type { GateAnswer, GateCall, GateSession } from "./github-gate.ts";
import { SCRIPT } from "./session-containers.ts";

// GitHub の仲立ちと、ミッションのセッションのコンテナのつなぎ（docs/nd-factory/detail/work-repository.md の「GitHub の仲立ち」）。PC に待ち受けるポートを開かないよう、
// nd ランタイムが docker exec -i を 1 本張り、その標準入出力の上の HTTP/2 で要求を並べて運ぶ。コンテナの側の受け口は、同じ配布物の github-gate の手順である

/** コンテナの中の受け口。git はポート、gh はソケットへ送る（session.sh の github_gate_setup と同じ値） */
const GATE_PORT = 8418;
const GATE_SOCKET = "/work/.nd/run/github.sock";

/** 要求の本文の上限（バイト）。push はこれより小さく分ける */
const GATE_BODY_MAX = 64 * 1024 * 1024;
/** 1 本のつなぎで並べる要求の数 */
const STREAMS_MAX = 16;
/** つなぎごとに決め直す、HTTP/1.1 のヘッダー */
const HOP_HEADERS: ReadonlySet<string> = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host", "expect", "http2-settings"]);

// ---- コンテナの中 ----

/** コンテナの中の受け口（`github-gate`）。受けた要求を標準入出力で nd ランタイムへ渡す。標準入力が閉じたら終わる。token も規則も持たない */
export async function githubGateCommand(stdin: Readable, stdout: Writable, { port = GATE_PORT, socketPath = GATE_SOCKET }: { readonly port?: number; readonly socketPath?: string } = {}): Promise<number> {
  const session = connect("http://nd-runtime", { createConnection: () => Duplex.from({ readable: stdin, writable: stdout }) });
  const servers = [createServer(relay), createServer(relay)] as const;
  function relay(request: IncomingMessage, response: ServerResponse): void {
    const fail = (): void => {
      if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      response.end();
    };
    if (session.closed || session.destroyed) return fail();
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !HOP_HEADERS.has(name)));
    const stream = session.request({ ...headers, ":method": request.method ?? "GET", ":path": request.url ?? "/", ":authority": request.headers.host ?? "" });
    stream.on("response", ({ ":status": status, ...given }) => {
      response.writeHead(status ?? 502, Object.fromEntries(Object.entries(given).filter(([name]) => !name.startsWith(":"))));
      stream.pipe(response);
    });
    stream.on("error", fail);
    response.on("close", () => stream.close());
    request.pipe(stream);
  }
  const listening = (server: (typeof servers)[number], where: number | string): Promise<void> =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      if (typeof where === "number") server.listen(where, "127.0.0.1", resolve);
      else server.listen(where, resolve);
    });
  try {
    await rm(socketPath, { force: true });
    await Promise.all([listening(servers[0], port), listening(servers[1], socketPath)]);
    await new Promise<void>((resolve) => {
      session.on("close", resolve);
      session.on("error", () => undefined);
    });
    return 0;
  } catch {
    // 前の受け口がまだ閉じていない。nd ランタイムがすぐに張り直す
    return 1;
  } finally {
    session.destroy();
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
}

// ---- nd ランタイム ----

type Handle = (session: GateSession, call: GateCall) => Promise<GateAnswer>;

async function bodyOf(stream: ServerHttp2Stream): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    size += (part as Buffer).length;
    if (size > GATE_BODY_MAX) return null;
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}

/** push の本文は、判定した中身そのものを送れるよう、詰めたものを開いておく。上限を超えるか開けなければ null */
function plainPush(path: string, headers: Readonly<Record<string, string | undefined>>, body: Buffer): Buffer | null {
  if (headers["content-encoding"] === undefined || path.split("?")[0]?.endsWith("/git-upload-pack") === true) return body;
  if (headers["content-encoding"] !== "gzip") return null;
  try {
    return gunzipSync(body, { maxOutputLength: GATE_BODY_MAX });
  } catch {
    return null;
  }
}

async function serve(session: GateSession, handle: Handle, stream: ServerHttp2Stream, given: Readonly<Record<string, string | string[] | undefined>>): Promise<void> {
  const headers = Object.fromEntries(Object.entries(given).flatMap(([name, value]) => (name.startsWith(":") || typeof value !== "string" ? [] : [[name, value]])));
  const path = String(given[":path"] ?? "/");
  const raw = await bodyOf(stream);
  const body = raw === null ? null : plainPush(path, headers, raw);
  if (body === null) {
    stream.respond({ ":status": 413, "content-type": "text/plain; charset=utf-8" });
    stream.end(`一度に送れる大きさは ${GATE_BODY_MAX / 1024 / 1024} MiB までです。\n`);
    return;
  }
  const answer = await handle(session, { method: String(given[":method"] ?? "GET"), host: String(given[":authority"] ?? ""), path, headers, body });
  if (stream.destroyed) return void (typeof answer.body === "object" && (await answer.body?.cancel()));
  stream.respond({ ":status": answer.status, ...answer.headers });
  if (answer.body === null || typeof answer.body === "string") stream.end(answer.body ?? undefined);
  else Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0]).on("error", () => stream.close()).pipe(stream);
}

/** 標準入出力 1 本の上で、コンテナの要求に答える */
export function serveGate(duplex: Duplex, session: GateSession, handle: Handle): ServerHttp2Session {
  const http2 = performServerHandshake(duplex, { settings: { maxConcurrentStreams: STREAMS_MAX } });
  http2.on("error", () => undefined);
  http2.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    serve(session, handle, stream, headers).catch(() => stream.close());
  });
  return http2;
}

/** 受け口を起こす docker の引数 */
export const gateExecArgs = (container: string): string[] => ["exec", "--interactive", container, ...SCRIPT, "github-gate"];

export type GithubLinks = {
  /** 動いているミッションのセッションに合わせて、つなぎを張り、要らないものを閉じる。切れたつなぎも張り直す */
  follow(sessions: readonly GateSession[]): void;
  size(): number;
};

export function createGithubLinks(deps: { readonly exec: (args: readonly string[]) => Promise<EditorExec>; readonly container: (sessionId: string) => string; readonly handle: Handle; readonly log: (kind: string, fields?: Record<string, unknown>) => void }): GithubLinks {
  const links = new Map<string, { close(): void }>();

  const open = (session: GateSession): void => {
    let closed = false;
    let opened: { readonly exec: EditorExec; readonly http2: ServerHttp2Session } | null = null;
    const link = {
      close: (): void => {
        if (closed) return;
        closed = true;
        if (links.get(session.sessionId) === link) links.delete(session.sessionId);
        opened?.http2.destroy();
        opened?.exec.kill();
      },
    };
    links.set(session.sessionId, link);
    deps.exec(gateExecArgs(deps.container(session.sessionId))).then(
      (exec) => {
        opened = { exec, http2: serveGate(exec.stream, session, deps.handle) };
        if (closed) {
          opened.http2.destroy();
          return exec.kill();
        }
        exec.stream.once("close", link.close);
        opened.http2.once("close", link.close);
      },
      () => {
        deps.log("github_gate_not_connected", { reason: "spawn" });
        link.close();
      },
    );
  };

  return {
    follow: (sessions) => {
      const wanted = new Set(sessions.map((session) => session.sessionId));
      for (const [id, link] of links) if (!wanted.has(id)) link.close();
      for (const session of sessions) if (!links.has(session.sessionId)) open(session);
    },
    size: () => links.size,
  };
}
