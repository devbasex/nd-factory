// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 外部ではなく、同じ PC の Docker の UNIX ソケットと話す。端末の入出力への切り替え（Upgrade）は横断の部品 callHttp では扱えない
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import type { CommandRunner } from "./command.ts";

// Docker の Engine API の、端末の口（PTY）のある exec（docs/nd-factory/terminal-panel.md の「コンテナの側」）。
// `docker exec -t` は打つ側の標準入力が端末であることを求めるので、常駐の nd ランタイムは API を直に呼ぶ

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

/** API を 1 回呼び、JSON の答えを返す。中身の無い答えは null。失敗の文には状態の番号だけを書く */
async function call(socketPath: string, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  const text = body === undefined ? "" : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath, method, path, headers: { host: "docker", "content-type": "application/json", "content-length": Buffer.byteLength(text) }, signal: AbortSignal.timeout(REQUEST_MS) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        if ((res.statusCode ?? 500) >= 300) return reject(new Error(`Docker の API が ${res.statusCode ?? 0} を返した`));
        try {
          const answer = Buffer.concat(chunks).toString("utf8").trim();
          resolve(answer === "" ? null : JSON.parse(answer));
        } catch (error) {
          reject(error as Error);
        }
      });
    });
    req.on("error", reject);
    req.end(text);
  });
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
