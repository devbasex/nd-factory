import { lstat, lutimes, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { collectCommand, type DockerResult, type DockerRunner } from "../../src/collect.ts";
import { writeSessionFile } from "./sessions.ts";

// 偽の名前つきボリューム nd-relay（一時のディレクトリ）と、偽の docker の実行器。
// 偽の docker は、収集コンテナの中の `collect` を同じプロセスの collectCommand で動かす（本物の docker を打たない）

export type FakeContainer = { id: string; dir: string; projects: string };

/** `<root>/<id>/` に sessions・in・projects・accounts と、`dockerId` があれば container.json を作る */
export async function makeContainer(root: string, id: string, over: { name?: string; dockerId?: string } = {}): Promise<FakeContainer> {
  const dir = join(root, id);
  for (const sub of ["sessions", "in", "projects/-work-app", "accounts"]) await mkdir(join(dir, sub), { recursive: true });
  if (over.dockerId !== undefined) {
    await writeFile(join(dir, "container.json"), JSON.stringify({ docker_container_id: over.dockerId, name: over.name ?? id }));
  }
  return { id, dir, projects: join(dir, "projects") };
}

/** コンテナの中のセッションファイルを置き、会話ログを書く。会話ログのパスを返す */
export async function addContainerSession(
  container: FakeContainer,
  sessionId: string,
  over: { role?: "organizer" | "conductor" | "butler"; content?: string; transcriptPath?: string; containerId?: string; relay?: boolean; process?: { pid: number; started: string }; continues?: string[] } = {},
): Promise<string> {
  const path = over.transcriptPath ?? join(container.projects, "-work-app", `${sessionId}.jsonl`);
  if (over.content !== undefined) await writeFile(path, over.content);
  await writeSessionFile(container.dir, {
    id: sessionId,
    role: over.role ?? "organizer",
    transcriptPath: path,
    containerId: over.containerId ?? container.id,
    ...(over.relay === undefined ? {} : { relay: over.relay }),
    ...(over.process === undefined ? {} : { process: over.process }),
    ...(over.continues === undefined ? {} : { continues: over.continues }),
  });
  return path;
}

/** ディレクトリの下（そのディレクトリを含む）の変更の時刻を、リンクをたどらずに `atMs` にする */
export async function setTreeTimes(path: string, atMs: number): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) for (const name of await readdir(path)) await setTreeTimes(join(path, name), atMs);
  await lutimes(path, atMs / 1000, atMs / 1000);
}

export type DockerCall = { args: readonly string[]; input?: string; timeoutMs?: number };

export type FakeDocker = {
  run: DockerRunner;
  calls: DockerCall[];
  /** 収集コンテナの状態（missing は作っていない、no-docker は docker のコマンドが無い） */
  collector: "running" | "stopped" | "missing" | "no-docker";
  /** 収集コンテナの中に配布物を置いたか */
  placed: Set<string>;
  /** `docker ps -a` の行（`<ID> <状態>`） */
  ps: string[];
  /** 開発コンテナの中の `/proc/<番号>/stat` の行（Docker のコンテナの ID ごと）。無い ID への exec は失敗する */
  processes: Map<string, string[]>;
  /** 真のあいだ、`docker ps` を失敗させる */
  failPs: boolean;
  /** 真のあいだ、collect の exec を失敗させる */
  failExec: boolean;
  /** 真なら、collect の exec の出力を形の違うものにする */
  badOutput: boolean;
  /** collect の exec の出力の reads から外す会話ログのパス（読む量の上限や一時的な読み取りの失敗で返らなかった形） */
  hiddenReads: Set<string>;
  /** 収集コンテナの中の collect に、ボリュームを読めなくする（c1 だけを読めない、など）ための差し替え */
  root: string;
};

/** 偽の docker。`collect` の exec は、`root` を /nd-relay として collectCommand を動かす */
export function fakeDocker(root: string, over: Partial<Pick<FakeDocker, "collector" | "ps">> = {}): FakeDocker {
  const fake: FakeDocker = {
    calls: [],
    collector: over.collector ?? "running",
    placed: new Set(),
    ps: over.ps ?? [],
    processes: new Map(),
    failPs: false,
    failExec: false,
    badOutput: false,
    hiddenReads: new Set(),
    root,
    run: async (args, opts = {}) => {
      fake.calls.push({ args: [...args], ...(opts.input === undefined ? {} : { input: opts.input }), ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) });
      if (fake.collector === "no-docker") throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
      const ok = (stdout = ""): DockerResult => ({ code: 0, stdout, stderr: "" });
      const [command, ...rest] = args;
      if (command === "ps" && fake.failPs) return { code: 1, stdout: "", stderr: "ps failed" };
      if (command === "ps") return ok(fake.ps.map((line) => `${line}\n`).join(""));
      if (command === "inspect") {
        if (fake.collector === "missing") return { code: 1, stdout: "", stderr: "Error: No such object: nd-relay-collector" };
        return ok(fake.collector === "running" ? "true\n" : "false\n");
      }
      if (fake.collector !== "running") return { code: 1, stdout: "", stderr: "container is not running" };
      if (command === "cp") {
        fake.placed.add(String(rest[1]).split(":")[1] ?? "");
        return ok();
      }
      if (command === "exec") {
        if (rest[0] === "-i") {
          const target = rest[3] ?? "";
          if (!fake.placed.has(target) || fake.failExec) return { code: 1, stdout: "", stderr: "exec failed" };
          if (fake.badOutput) return ok("{\"op\":\"collect\"}");
          const chunks: Buffer[] = [];
          const sink = new Writable({
            write(chunk: Buffer, _encoding, callback) {
              chunks.push(chunk);
              callback();
            },
          });
          const code = await collectCommand(fake.root, Readable.from([opts.input ?? ""]), sink);
          const stdout = Buffer.concat(chunks).toString("utf8");
          if (fake.hiddenReads.size === 0 || code !== 0) return { code, stdout, stderr: "" };
          const body = JSON.parse(stdout) as { reads?: { path: string }[] };
          if (body.reads !== undefined) body.reads = body.reads.filter((r) => !fake.hiddenReads.has(r.path));
          return { code, stdout: JSON.stringify(body), stderr: "" };
        }
        if (rest[0] === "--user") {
          const lines = fake.processes.get(rest[2] ?? "");
          const pids = rest.slice(7);
          return lines === undefined ? { code: 1, stdout: "", stderr: "exec failed" } : ok([...lines.filter((line) => pids.includes(line.split(" ")[0] ?? "")), "end", ""].join("\n"));
        }
        const [, tool, flag, target] = rest;
        if (tool === "test" && flag === "-f") return { code: fake.placed.has(target ?? "") ? 0 : 1, stdout: "", stderr: "" };
        if (tool === "mkdir") return ok();
      }
      return { code: 1, stdout: "", stderr: `unknown: ${args.join(" ")}` };
    },
  };
  return fake;
}

/** 偽の docker が受けた collect の exec */
export const collectExecs = (fake: FakeDocker): DockerCall[] => fake.calls.filter((c) => c.args[0] === "exec" && c.args[1] === "-i");
