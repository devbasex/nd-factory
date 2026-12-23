import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type ChunkRequest, chunkRequest, type HeartbeatRequest, heartbeatRequest, type StatusItem } from "@nd-factory/contracts/machine-endpoint";

// 本物の nd ランタイムを子プロセスで動かし、偽の開発コンテナの会話を、偽の docker を通して読ませ、偽のエンドポイント machine へ送らせる道具。
// 本物の docker は打たない（PATH に偽の docker だけを置く）。PC のシェルで始めた会話も置き、送られないことを確かめられるようにする。
// apps/* どうしは import しないので、入口のファイルはパスで渡す。ホームと状態ディレクトリは一時のディレクトリに置き、手元のものを読まない

const ENTRY = new URL("../../../nd-runtime/src/main.ts", import.meta.url).href;
// 配布物の入口（nd-runtime の scripts/bundle.ts）と同じ呼び方をする
const RUNNER = `import { main } from ${JSON.stringify(ENTRY)};\nprocess.exitCode = await main(process.argv.slice(1), process.env);\n`;
/** 偽の docker（CommonJS のスクリプト）。収集コンテナの中の `collect` は、`relayRoot` を /nd-relay として本物のコードで動かす。
 * 動いているセッションのコンテナ（`sessions`）の中の `sh` も、`relayRoot` を /nd-relay として本物を打つ。
 * 打つのは /nd-relay/ のパスを渡されたときだけ。配布物の入れ替えなどはホームの絶対パスを渡すので、打つとテストを流した環境の本物が替わる（#2078） */
const fakeDocker = (relayRoot: string, sessions: readonly string[]): string => {
  const collect = `import { main } from ${JSON.stringify(ENTRY)};\nprocess.exitCode = await main(["collect"], process.env, { relayRoot: ${JSON.stringify(relayRoot)} });\n`;
  return `#!${process.execPath}
const [command, flag, ...rest] = process.argv.slice(2);
const sessions = ${JSON.stringify(sessions)};
if (command === "version" && sessions.length > 0) console.log("29.0.0");
else if (command === "ps" && rest.some((arg) => arg.endsWith(".role=session")) && !rest.some((arg) => arg.includes("consult"))) for (const id of sessions) console.log(id + " running");
else if (command === "exec" && rest[0] === "sh" && sessions.length > 0 && !rest.some((arg) => arg.startsWith("/nd-relay/"))) process.exitCode = 1;
else if (command === "exec" && rest[0] === "sh" && sessions.length > 0) process.exitCode = require("node:child_process").spawnSync("/bin/sh", rest.slice(1).map((arg) => arg.replace(/^\\/nd-relay(?=\\/)/, ${JSON.stringify(relayRoot)})), { stdio: "inherit", env: { PATH: "/usr/bin:/bin" } }).status ?? 1;
else if (command === "inspect") console.log("true");
else if (command === "ps" && rest.includes("{{.ID}} {{.State}}")) console.log("d1 running");
else if (command === "exec" && flag === "-i") process.exitCode = require("node:child_process").spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(collect)}], { stdio: "inherit" }).status ?? 1;
`;
};
/** 開発コンテナの中に置く配布物の代わり。`hook-install` が写し、設定の `statusLine` がその写しを呼ぶ */
const containerRuntime = (relayRoot: string): string => `import { main } from ${JSON.stringify(ENTRY)};\nprocess.exitCode = await main(process.argv.slice(2), process.env, { relayRoot: ${JSON.stringify(relayRoot)} });\n`;
/** 会話を置く開発コンテナ */
const CONTAINER_ID = "acme-dev";
/** PC のシェルで始めた会話（0.2 台までが読んでいた場所に置く） */
export const PC_SESSION = "pc-session-1";

// 作り物の登録の token（秘密の部分は 43 字）
const TOKEN = `ndfm_usr_0190a0b0-0000-7000-8000-00000000000a.mch_0190a0b0-0000-7000-8000-00000000000b.${"s".repeat(43)}`;

export type RuntimeRig = {
  /** 受けた status（受けた順） */
  statuses: StatusItem[];
  /** 受けたチャンク（受けた順） */
  chunks: ChunkRequest["chunks"];
  /** ハートビートに載った会話の ID（受けた順） */
  reported: string[];
  /** 開発コンテナの hook が書くセッションファイルと、会話ログを置く */
  addSession(id: string, transcript: string): Promise<void>;
  /** 動いているセッションのコンテナ（`sessions` の 1 つ）の中に、会話を 1 つ置く */
  addSessionIn(sessionId: string, id: string): Promise<void>;
  /** statusline が書く形の status のファイルを、上書きで置く */
  writeStatus(id: string, status: unknown): Promise<void>;
  /**
   * 開発コンテナの中で `hook-install` を打ち、その設定の `statusLine` のコマンドを、Claude Code と同じく標準入力に JSON を渡して動かす。
   * 作業フォルダは、`acme/web` から取得した `main` のリポジトリにする。NDF のしきい値は、判断開始の値 400k・運用上限 450k を返す。端末に出た文を返す。`env` は、会話の環境変数に足すもの
   */
  runStatusLine(id: string, input: Record<string, unknown>, env?: Record<string, string>): Promise<string>;
  /** 始まっているセッションのコンテナの中で、nd ランタイムのコマンドを標準入力に `input` を渡して打つ。`env` は、会話の環境変数に足すもの */
  runInSession(sessionId: string, args: readonly string[], input: string, env?: Record<string, string>): Promise<{ code: number | null; out: string; err: string }>;
  /** 同じコンテナの中で、`nd-settings` を打つ。`plan` は `--file` に渡す案の中身、`os` は `--os` の値 */
  runSettings(sessionId: string, action: "show" | "plan" | "add-pc", plan?: unknown, os?: string): Promise<{ code: number | null; out: string; err: string }>;
  /** 端末キーを作り、登録し、常駐を始める */
  start(): Promise<void>;
  close(): Promise<void>;
};

async function replaceFile(path: string, content: string): Promise<void> {
  await writeFile(`${path}.tmp`, content);
  await rename(`${path}.tmp`, path);
}

/** `sessions` は動いているセッションのコンテナの ID。`answer` は、エンドポイント machine の要求（`/v1/machine/` の後の経路）への応答の本文を返す。null なら、この道具の決まった応答にする */
export type RigOptions = { readonly sessions?: readonly string[]; readonly answer?: (route: string, body: unknown) => Promise<object | null> };

export async function createRuntimeRig({ sessions: sessionIds = [], answer = async () => null }: RigOptions = {}): Promise<RuntimeRig> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nd-web-e2e-")));
  const home = join(root, "home");
  const relayRoot = join(root, "nd-relay");
  const container = join(relayRoot, CONTAINER_ID);
  const projects = join(container, "projects", "-work-app");
  const sessions = join(container, "sessions");
  const bin = join(root, "bin");
  const env: NodeJS.ProcessEnv = { HOME: home, XDG_STATE_HOME: join(root, "state"), PATH: bin };
  const state = process.platform === "darwin" ? join(home, "Library", "Application Support", "nd-runtime") : join(root, "state", "nd-runtime");
  const pcProjects = join(home, ".claude", "projects", "-work-app");
  for (const dir of [projects, sessions, join(container, "accounts"), bin, pcProjects, join(state, "relay", "sessions")]) await mkdir(dir, { recursive: true });
  await writeFile(join(container, "container.json"), JSON.stringify({ docker_container_id: "d1", name: CONTAINER_ID }));
  await writeFile(join(bin, "docker"), fakeDocker(relayRoot, sessionIds), { mode: 0o755 });
  // 収集コンテナへ写す配布物
  await writeFile(join(state, "nd-runtime.mjs"), "export {};\n");

  const putSession = async (id: string, transcript: string, at: { projects: string; sessions: string; containerId: string }): Promise<void> => {
    const path = join(at.projects, `${id}.jsonl`);
    await writeFile(path, transcript);
    const session = { session_id: id, name: "acme-organizer", role: "organizer", started_at: new Date().toISOString(), ndf_version: "11.4.1", container_id: at.containerId, transcript_path: path };
    await replaceFile(join(at.sessions, `${id}.json`), JSON.stringify(session));
  };
  await putSession(PC_SESSION, "{}\n", { projects: pcProjects, sessions: join(state, "relay", "sessions"), containerId: "host" });

  const statuses: StatusItem[] = [];
  const chunks: ChunkRequest["chunks"] = [];
  const reported: string[] = [];
  const log: string[] = [];
  const server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", async () => {
      const json = JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
      const answered = await answer((req.url ?? "").replace("/v1/machine/", ""), json);
      if (answered !== null) return void res.writeHead(200, { "content-type": "application/json", "DPoP-Nonce": "nonce-e2e" }).end(JSON.stringify({ request_interval_seconds: 2, ...answered }));
      const heartbeat = req.url?.endsWith("/heartbeats/create") === true;
      const parsed = heartbeat ? heartbeatRequest.safeParse(json) : chunkRequest.safeParse(json);
      if (!parsed.success) {
        log.push(`要求の形が違う: ${req.url} ${parsed.error.message}`);
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ reason: "invalid" }));
        return;
      }
      const body: HeartbeatRequest | ChunkRequest = parsed.data;
      statuses.push(...(body.statuses ?? []));
      if ("sessions" in body) reported.push(...body.sessions.map((session) => session.session_id));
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

  // 開発コンテナの中のホームと、取得したリポジトリ。PC のホームとは分ける
  // 手元に本物の ndf があっても使わない。しきい値は作り物
  const insideBin = join(root, "container-bin");
  const inside = { HOME: join(root, "container-home"), PATH: `${insideBin}:${process.env["PATH"]}` };
  const repo = join(root, "work", "web");
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", repo, ...args], { env: inside });
  const installStatusLine = async (): Promise<string> => {
    await mkdir(join(inside.HOME, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(inside.HOME, ".config", "nd-relay", "container-id"), `${CONTAINER_ID}\n`);
    await mkdir(insideBin, { recursive: true });
    await writeFile(join(insideBin, "ndf"), `#!/bin/sh\necho '{"metrics":{"decide_from":400000,"limit":450000}}'\n`, { mode: 0o755 });
    await mkdir(repo, { recursive: true });
    await git("init", "-q", "-b", "main");
    await git("remote", "add", "origin", "https://github.com/acme/web.git");
    await git("-c", "user.name=acme", "-c", "user.email=ops@example.com", "commit", "-q", "--allow-empty", "-m", "first");
    const runtime = join(root, "nd-runtime.mjs");
    await writeFile(runtime, containerRuntime(relayRoot));
    await promisify(execFile)(process.execPath, [runtime, "hook-install"], { env: inside });
    const settings = JSON.parse(await readFile(join(inside.HOME, ".claude", "settings.json"), "utf8")) as { statusLine: { command: string } };
    return settings.statusLine.command;
  };
  let statusLine: Promise<string> | null = null;

  // セッションのコンテナのホームは 1 度だけ作る。打つたびに配布物を書き直すと、並べて打った別のコマンドが書きかけの空のファイルを読み、何もせず 0 で終わる
  const sessionHomes = new Map<string, Promise<string>>();
  const createSessionHome = async (sessionId: string): Promise<string> => {
    const inner = join(root, "session-homes", sessionId);
    await mkdir(join(inner, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(inner, ".config", "nd-relay", "container-id"), sessionId);
    await mkdir(join(relayRoot, sessionId), { recursive: true });
    await writeFile(join(inner, "nd-runtime.mjs"), containerRuntime(relayRoot));
    return inner;
  };
  const sessionHomeOf = (sessionId: string): Promise<string> => {
    const made = sessionHomes.get(sessionId) ?? createSessionHome(sessionId);
    sessionHomes.set(sessionId, made);
    return made;
  };

  const runInSession: RuntimeRig["runInSession"] = async (sessionId, args, input, more = {}) => {
    const inner = await sessionHomeOf(sessionId);
    const runtime = join(inner, "nd-runtime.mjs");
    const child = spawn(process.execPath, [runtime, ...args], { env: { HOME: inner, PATH: process.env["PATH"], ...more }, stdio: "pipe" });
    const text = { out: "", err: "" };
    child.stdout.on("data", (part: Buffer) => (text.out += part.toString("utf8")));
    child.stderr.on("data", (part: Buffer) => (text.err += part.toString("utf8")));
    child.stdin.end(input);
    const [code] = (await once(child, "close")) as [number | null];
    return { code, ...text };
  };

  let running: ChildProcess | null = null;
  return {
    runInSession,
    statuses,
    chunks,
    reported,
    addSession: (id, transcript) => putSession(id, transcript, { projects, sessions, containerId: CONTAINER_ID }),
    addSessionIn: async (sessionId, id) => {
      const at = join(relayRoot, sessionId);
      const places = { projects: join(at, "projects", "-work-app"), sessions: join(at, "sessions"), containerId: sessionId };
      for (const dir of [places.projects, places.sessions, join(at, "accounts")]) await mkdir(dir, { recursive: true });
      await putSession(id, "", places);
    },
    writeStatus: (id, status) => replaceFile(join(sessions, `${id}.status.json`), JSON.stringify(status)),
    runStatusLine: async (id, input, more = {}) => {
      const command = await (statusLine ??= installStatusLine());
      const child = spawn(command, { shell: true, env: { ...inside, CLAUDE_CONFIG_DIR: join(inside.HOME, ".claude", "ndf", "accounts", "acme-dev"), ...more }, stdio: "pipe" });
      let shown = "";
      child.stdout.on("data", (text: Buffer) => (shown += text.toString("utf8")));
      child.stderr.on("data", (text: Buffer) => log.push(text.toString("utf8")));
      child.stdin.end(JSON.stringify({ session_id: id, cwd: repo, workspace: { current_dir: repo, project_dir: repo }, ...input }));
      await once(child, "close");
      return shown.trim();
    },
    runSettings: async (sessionId, action, plan, os) => {
      const file = join(root, "plan.json");
      if (plan !== undefined) await writeFile(file, JSON.stringify(plan));
      return await runInSession(sessionId, ["nd-settings", action, ...(plan === undefined ? [] : ["--file", file]), ...(os === undefined ? [] : ["--os", os])], "");
    },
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
