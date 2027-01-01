import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import { CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import { containerMain } from "../../src/container-main.ts";
import type { CommandRunner } from "../../src/command.ts";
import type { DockerOperationDeps } from "../../src/docker-operations/area.ts";
import type { EditorExec } from "../../src/editor.ts";
import { sha256Hex as digestOf } from "../../src/tail.ts";

// 偽の Docker の中の nd ランタイムのコンテナ。`docker cp` で入れたファイルを持ち、`docker exec -i` で、本物のコンテナの部分
// （containerMain）を同じプロセスで動かす。`containers` は名前ごとのコンテナで、ほかのコンテナも置ける

/** ログインの待ちのコンテナと開発コンテナと、セッションのコンテナの操作を使わないテストの、Docker の決めた操作の相手 */
export const noOperationTargets: Pick<DockerOperationDeps, "loginContainers" | "devContainers" | "sessionParts" | "openShell" | "stream"> = {
  openShell: () => Promise.reject(new Error("使わない")),
  stream: () => { throw new Error("使わない"); },
  loginContainers: { authArgs: () => Promise.reject(new Error("使わない")), authHoldArgs: () => Promise.reject(new Error("使わない")), authExecArgs: () => [], authHolds: async () => [] },
  devContainers: { scan: async () => null, run: async () => null },
  sessionParts: { containersAllowed: () => false, dir: "/nonexistent", bundlePath: "/nonexistent", collectorName: "nd-runtime-collector", files: () => Promise.reject(new Error("使わない")), published: null, values: () => { throw new Error("使わない"); }, instructionParts: () => { throw new Error("使わない"); } },
};

/** Docker の決めた操作を頼まないテストの、仕事の実装へ渡すもの */
export const noOperate = (): Promise<never> => Promise.reject(new Error("決めた操作を頼んだ"));

/** `volumes` は、マウントしている名前つきボリューム */
type FakeContainerState = { running: boolean; labels: Record<string, string>; image: string; volumes?: readonly string[] };

export type FakePartDocker = {
  run: CommandRunner;
  exec: (args: readonly string[]) => Promise<EditorExec>;
  calls: string[][];
  containers: Map<string, FakeContainerState>;
  /** Docker が止まっている */
  down: boolean;
  /** コンテナの部分の代わりに動かすもの（起きない・違う名乗りをする配布物）。省くと本物 */
  agent: ((io: { stdin: PassThrough; stdout: PassThrough; scriptPath: string }) => Promise<unknown>) | null;
  /** 今開いている通り道を切る（コンテナが消された・止まった） */
  cut(): void;
  /** 動かしたコンテナの部分が、すべて終わるまで待つ。本体が通り道を閉じた後に呼ぶ */
  ended(): Promise<void>;
};

export function fakePartDocker(volume: string): FakePartDocker {
  let copied = "";
  let cut = (): void => undefined;
  const agents: Promise<unknown>[] = [];
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const fake: FakePartDocker = {
    calls: [],
    containers: new Map(),
    down: false,
    agent: null,
    cut: () => cut(),
    ended: async () => void (await Promise.allSettled(agents)),
    run: async (args) => {
      fake.calls.push([...args]);
      if (fake.down) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      const [command = "", ...rest] = args;
      const target = rest.at(-1) ?? "";
      if (command === "run") {
        const labels = Object.fromEntries(rest.flatMap((value, i) => (rest[i - 1] === "--label" ? [value.split("=") as [string, string]] : [])));
        const volumes = rest.flatMap((value, i) => (rest[i - 1] === "--mount" ? [/src=([^,]+)/.exec(value)![1]!] : []));
        fake.containers.set(rest[rest.indexOf("--name") + 1]!, { running: true, labels, image: rest[rest.indexOf("sh") - 1]!, volumes });
        return ok();
      }
      if (command === "container") {
        const found = fake.containers.get(target);
        if (found === undefined) return { code: 1, stdout: "", stderr: `Error: No such container: ${target}` };
        const label = (name: string): string => found.labels[`dev.nd-factory.${name}`] ?? "";
        if (args.join(" ").includes("{{.Id}}")) return ok(`id-${target} ${label("machine")} ${label("role")}\n`);
        return ok(`${found.running} ${label("machine")} ${label("role")} ${found.image} ${found.volumes?.includes("nd-runtime-state") ? "stateful" : ""}\n`);
      }
      if (command === "ps") {
        // `--filter label=<名前>=<値>` に合うコンテナだけを並べる
        const wanted = rest.flatMap((value, i) => (rest[i - 1] === "--filter" && value.startsWith("label=") ? [value.slice("label=".length).split("=") as [string, string]] : []));
        const listed = [...fake.containers].filter(([, c]) => wanted.every(([name, value]) => c.labels[name] === value));
        return ok(listed.map(([name, c]) => `id-${name} ${c.running ? "running" : "exited"}\n`).join(""));
      }
      // 名前でも、`container inspect` が返す ID でも消せる
      if (command === "rm") fake.containers.delete(target.replace(/^id-/, ""));
      if (command === "start") fake.containers.get(target)!.running = true;
      if (command === "cp") copied = rest[0]!;
      return ok();
    },
    exec: async (args) => {
      fake.calls.push([...args]);
      const [toAgent, fromAgent] = [new PassThrough(), new PassThrough()];
      const io = { stdin: toAgent, stdout: fromAgent, scriptPath: copied };
      cut = () => void fromAgent.end();
      // `docker exec` の子が終わると、標準出力も閉じる
      agents.push((fake.agent === null ? containerMain(["agent"], { ...io, relayRoot: volume, stateRoot: `${volume}-state` }) : fake.agent(io)).finally(() => fromAgent.end()));
      const stream = Duplex.from({ readable: fromAgent, writable: toAgent });
      stream.on("error", () => undefined);
      return { stream, kill: () => void fromAgent.end() };
    },
  };
  return fake;
}

/**
 * コンテナの部分の代わりに、JSON-RPC の行を直に書く相手。`lines` を書き、本体から来た頼みには `reply` の結果を返して、本体が閉じるまで待つ。
 * `lines` は自分の SHA-256 を受ける
 */
export const speaking =
  (lines: (sha256: string) => readonly unknown[], sha256Hex: (text: string) => string, reply?: unknown): NonNullable<FakePartDocker["agent"]> =>
  async ({ stdin, stdout, scriptPath }) => {
    const sha256 = sha256Hex(await readFile(scriptPath, "utf8"));
    for (const line of lines(sha256)) stdout.write(`${JSON.stringify(line)}\n`);
    for await (const line of createInterface({ input: stdin })) {
      const message = JSON.parse(line) as { id: number; method?: string };
      if (message.method !== undefined && reply !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: reply })}\n`);
    }
  };

/** 空の収集の結果 */
const EMPTY_COLLECTED = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };

/**
 * コンテナの部分の代わりに、`jobs` の仕事を名乗り、頼みごとに `reply` の答えを返す相手。`reply` が undefined を返した頼みには答えない。
 * 収集には空の結果を返す
 */
export const replying =
  (jobs: readonly string[], reply: (method: string) => { result: unknown } | { error: { code: number; message: string } } | undefined): NonNullable<FakePartDocker["agent"]> =>
  async ({ stdin, stdout, scriptPath }) => {
    const params = { sha256: digestOf(await readFile(scriptPath, "utf8")), protocol: CHANNEL_PROTOCOL, jobs };
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params })}\n`);
    for await (const line of createInterface({ input: stdin })) {
      const { id, method } = JSON.parse(line) as { id: number; method?: string };
      const answer = method === undefined ? undefined : (reply(method) ?? (method === "collect" ? { result: EMPTY_COLLECTED } : undefined));
      if (answer !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...answer })}\n`);
    }
  };
