// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部ではなく、同じ PC の Docker の UNIX ソケットと話す。端末の入出力への切り替え（Upgrade）は横断の部品 callHttp では扱えない
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// Docker の Engine API を直に呼ぶもの。
// - 端末の口（PTY）のある exec（docs/nd-factory/terminal-panel.md の「コンテナの側」）。`docker exec -t` は打つ側の標準入力が端末であることを求めるため
// - コンテナの一覧と、出力だけを読む exec（docs/nd-factory/detail/machine-status.md の「測り方」）。10 秒ごとに読むので、`docker` のプロセスを起こす重さを省く

const REQUEST_MS = 30_000;

/** 使っている docker の context の接続先が UNIX ソケットでない */
export class DockerEndpointError extends Error {
  override name = "DockerEndpointError";
}

export type DockerPty = {
  /** 端末の入出力。止めた状態（読み始める前）で渡す */
  readonly stream: Duplex;
  resize(size: TerminalSize): Promise<void>;
  /** 終わったプロセスの終了コード。読めなければ null */
  exitCode(): Promise<number | null>;
};

/** docker の context（DOCKER_HOST を含む）の接続先のソケット */
async function socketPathOf(docker: CommandRunner): Promise<string> {
  const { code, stdout } = await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { timeoutMs: REQUEST_MS });
  if (code !== 0) throw new Error("docker context inspect が失敗した");
  const host = stdout.trim();
  if (!host.startsWith("unix://")) throw new DockerEndpointError("Docker の接続先が UNIX ソケットでない");
  return host.slice("unix://".length);
}

/** API を 1 回呼び、答えの中身を返す。`maxBytes` を超えたら、続きを読まずに投げる。失敗の文には状態の番号だけを書く */
async function send(socketPath: string, method: "GET" | "POST", path: string, body?: unknown, { maxBytes = Infinity, timeoutMs = REQUEST_MS, signal }: { readonly maxBytes?: number; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<Buffer> {
  const text = body === undefined ? "" : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method, path, headers: { host: "docker", "content-type": "application/json", "content-length": Buffer.byteLength(text) }, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal === undefined ? [] : [signal])]) }, (res) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) req.destroy(new Error("Docker の API の答えが大きすぎる"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 300) return reject(new Error(`Docker の API が ${res.statusCode ?? 0} を返した`));
        resolve(Buffer.concat(chunks));
      });
    });
    req.on("error", reject);
    req.end(text);
  });
}

/** API を 1 回呼び、JSON の答えを返す。中身の無い答えは null */
async function call(...args: Parameters<typeof send>): Promise<unknown> {
  const answer = (await send(...args)).toString("utf8").trim();
  return answer === "" ? null : JSON.parse(answer);
}

/** exec を始め、HTTP の接続を端末の入出力の流れに替える */
async function startExec(socketPath: string, execId: string): Promise<Duplex> {
  const text = JSON.stringify({ Detach: false, Tty: true });
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method: "POST", path: `/exec/${execId}/start`, headers: { host: "docker", "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "Upgrade", upgrade: "tcp" } });
    req.setTimeout(REQUEST_MS, () => req.destroy(new Error("Docker の API が答えない")));
    req.on("upgrade", (_res: IncomingMessage, socket: Duplex & { setTimeout?(ms: number): void }, head: Buffer) => {
      // 開いた後は、何も出ない間も切らない
      socket.setTimeout?.(0);
      socket.on("error", () => undefined);
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.on("response", (res) => {
      res.resume();
      reject(new Error(`Docker の API が ${res.statusCode ?? 0} を返した`));
    });
    req.on("error", reject);
    req.end(text);
  });
}

/** コンテナの中の user で、端末の口のあるプロセスを起こす */
export async function openDockerPty(docker: CommandRunner, container: string, options: { readonly user: string; readonly command: readonly string[]; readonly workingDir: string; readonly env: readonly string[]; readonly size: TerminalSize }): Promise<DockerPty> {
  const socketPath = await socketPathOf(docker);
  const { user, command, workingDir, env, size } = options;
  const created = (await call(socketPath, "POST", `/containers/${encodeURIComponent(container)}/exec`, {
    Tty: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    User: user,
    Cmd: command,
    WorkingDir: workingDir,
    Env: env,
    ConsoleSize: [size.rows, size.cols],
  })) as { readonly Id: string };
  const path = `/exec/${created.Id}`;
  return {
    stream: await startExec(socketPath, created.Id),
    resize: async ({ cols, rows }) => void (await call(socketPath, "POST", `${path}/resize?h=${rows}&w=${cols}`)),
    exitCode: async () => {
      const { ExitCode } = (await call(socketPath, "GET", `${path}/json`)) as { readonly ExitCode?: number | null };
      return ExitCode ?? null;
    },
  };
}

/** 出力だけを読む exec の、出力の長さの上限（バイト） */
const OUTPUT_MAX = 64 * 1024;
/** 端末の口の無い exec の出力の、かたまりごとの頭の長さ。5 バイト目からの 4 バイトが、続く中身の長さ */
const FRAME_HEAD = 8;

const listedContainer = z.object({ Id: z.string().min(1), Names: z.array(z.string()).nullish(), State: z.string(), Labels: z.record(z.string(), z.string()).nullish() });
export type EngineContainer = { readonly id: string; readonly names: readonly string[]; readonly running: boolean; readonly labels: Readonly<Record<string, string>> };

export type DockerEngine = {
  /** 止まっているものも含む、すべてのコンテナ */
  containers(): Promise<EngineContainer[]>;
  /** コンテナの中の user でコマンドを打ち、標準出力を返す。終了コードは見ない。30 秒より長くかかるコマンドには、待つ長さを渡す */
  output(container: string, options: { readonly user: string; readonly command: readonly string[]; readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<string>;
};

/** かたまりの頭を除いて、中身をつなぐ */
function framesText(data: Buffer): string {
  const parts: Buffer[] = [];
  for (let at = 0; at + FRAME_HEAD <= data.length; ) {
    const end = at + FRAME_HEAD + data.readUInt32BE(at + 4);
    parts.push(data.subarray(at + FRAME_HEAD, end));
    at = end;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** くり返し読む口。接続先は 1 回だけ引き、一覧を読めなかったら次に引き直す */
export function createDockerEngine(docker: CommandRunner): DockerEngine {
  let socketPath: Promise<string> | null = null;
  const socket = async (): Promise<string> => await (socketPath ??= socketPathOf(docker));
  return {
    containers: async () => {
      try {
        const listed = z.array(listedContainer).parse(await call(await socket(), "GET", "/containers/json?all=1"));
        return listed.map(({ Id, Names, State, Labels }) => ({ id: Id, names: (Names ?? []).map((name) => name.replace(/^\//, "")), running: State === "running", labels: Labels ?? {} }));
      } catch (error) {
        socketPath = null;
        throw error;
      }
    },
    output: async (container, { user, command, ...limits }) => {
      const path = await socket();
      const created = (await call(path, "POST", `/containers/${encodeURIComponent(container)}/exec`, { Tty: false, AttachStdout: true, User: user, Cmd: command })) as { readonly Id: string };
      return framesText(await send(path, "POST", `/exec/${created.Id}/start`, { Detach: false, Tty: false }, { maxBytes: OUTPUT_MAX, ...limits }));
    },
  };
}
