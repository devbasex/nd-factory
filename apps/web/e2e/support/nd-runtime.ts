import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChunkRequest, chunkRequest, type HeartbeatRequest, heartbeatRequest, type StatusItem } from "@nd-factory/contracts/machine-endpoint";

// 本物の nd ランタイムを子プロセスで動かし、偽の共有ディレクトリから偽のエンドポイント machine へ送らせる道具。
// apps/* どうしは import しないので、入口のファイルはパスで渡す。ホームと状態ディレクトリは一時のディレクトリに置き、手元のものを読まない

const ENTRY = new URL("../../../nd-runtime/src/main.ts", import.meta.url).href;
// 配布物の入口（nd-runtime の scripts/bundle.ts）と同じ呼び方をする
const RUNNER = `import { main } from ${JSON.stringify(ENTRY)};\nprocess.exitCode = await main(process.argv.slice(1), process.env);\n`;
// 作り物の登録の token（秘密の部分は 43 字）
const TOKEN = `ndfm_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b.${"s".repeat(43)}`;

export type RuntimeRig = {
  /** 受けた status（受けた順） */
  statuses: StatusItem[];
  /** 受けたチャンク（受けた順） */
  chunks: ChunkRequest["chunks"];
  /** ラッパーが書くセッションファイルと会話ログを置く */
  addSession(id: string, transcript: string): Promise<void>;
  /** statusline が書く形の status のファイルを、上書きで置く */
  writeStatus(id: string, status: unknown): Promise<void>;
  /** 端末キーを作り、登録し、常駐を始める */
  start(): Promise<void>;
  close(): Promise<void>;
};

async function replaceFile(path: string, content: string): Promise<void> {
  await writeFile(`${path}.tmp`, content);
  await rename(`${path}.tmp`, path);
}

export async function createRuntimeRig(): Promise<RuntimeRig> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nd-web-e2e-")));
  const home = join(root, "home");
  const projects = join(home, ".claude", "projects", "-work-app");
  // 手元の PATH を渡さないので、docker を打たず、収集コンテナは「使っていない」になる
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_STATE_HOME: join(root, "state"), PATH: join(root, "bin") };
  const relay =
    process.platform === "darwin" ? join(home, "Library", "Application Support", "nd-runtime", "relay") : join(root, "state", "nd-runtime", "relay");
  const sessions = join(relay, "sessions");
  for (const dir of [projects, sessions]) await mkdir(dir, { recursive: true });

  const statuses: StatusItem[] = [];
  const chunks: ChunkRequest["chunks"] = [];
  const log: string[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      const json = JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
      const heartbeat = req.url?.endsWith("/heartbeats/create") === true;
      const parsed = heartbeat ? heartbeatRequest.safeParse(json) : chunkRequest.safeParse(json);
      if (!parsed.success) {
        log.push(`要求の形が違う: ${req.url} ${parsed.error.message}`);
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ reason: "invalid" }));
        return;
      }
      const body: HeartbeatRequest | ChunkRequest = parsed.data;
      statuses.push(...(body.statuses ?? []));
      const received = "chunks" in body ? body.chunks : [];
      chunks.push(...received);
      const results = received.map((chunk) => ({ result: "stored", next_offset: chunk.offset + chunk.length }));
      res
        .writeHead(200, { "content-type": "application/json", "DPoP-Nonce": "nonce-e2e" })
        .end(JSON.stringify(heartbeat ? { request_interval_seconds: 2 } : { results, inputs: [], request_interval_seconds: 2 }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const launch = (args: readonly string[], input = ""): ChildProcess => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", RUNNER, "--", ...args], { env, cwd: root, stdio: "pipe" });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (text: Buffer) => log.push(text.toString("utf8")));
    child.stdin.end(input);
    return child;
  };
  const runToEnd = async (args: readonly string[], input?: string): Promise<void> => {
    const [code] = (await once(launch(args, input), "close")) as [number | null];
    if (code !== 0) throw new Error(`nd ランタイムの ${args[0]} が ${code} で終わった\n${log.join("")}`);
  };

  let running: ChildProcess | null = null;
  return {
    statuses,
    chunks,
    addSession: async (id, transcript) => {
      const path = join(projects, `${id}.jsonl`);
      await writeFile(path, transcript);
      const session = { session_id: id, name: "acme-organizer", role: "organizer", started_at: new Date().toISOString(), ndf_version: "11.4.1", transcript_path: path };
      await replaceFile(join(sessions, `${id}.json`), JSON.stringify(session));
    },
    writeStatus: (id, status) => replaceFile(join(sessions, `${id}.status.json`), JSON.stringify(status)),
    start: async () => {
      await runToEnd(["init"]);
      await runToEnd(["register", "--api", origin, "--yes"], `${TOKEN}\n`);
      running = launch(["run"]);
    },
    close: async () => {
      if (running !== null && running.exitCode === null) {
        const closed = once(running, "close");
        running.kill("SIGTERM");
        await closed;
      }
      server.closeAllConnections();
      server.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}
