import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MachineStatus, machineStatus } from "@nd-factory/contracts/machine-status";
import { type MachineStorage, SESSION_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { createRelayEndpoint, RELAY_KINDS } from "@nd-factory/core/editor-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createDockerEngine, type DockerEngine, type EngineContainer } from "../src/docker-engine.ts";
import { createMachineLoad, type MachineLoad } from "../src/machine-load.ts";
import { COUNT_COMMAND, parseCounts } from "../src/machine-roles.ts";
import { createMachineStatusLinks } from "../src/machine-status-links.ts";
import { createMachineStatus } from "../src/machine-status.ts";
import { MACHINE_ID } from "./support.ts";

// 「ステータス」パネルに返す値の測定と、中継での受け答え（docs/nd-factory/detail/machine-status.md）。
// プロセスの一覧は、動いている実物の形に合わせた作り物で、本物の引数は写していない

const SES_A = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const SES_B = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
const SECRET = "acme-made-up-secret";
const T0 = Date.parse("2026-12-31T00:00:00.000Z");

const PLUGIN = "/work/.nd/home/plugins/ndf";
const PYTHON = "/work/.nd/home/venv/bin/python";
const uv = (args: string) => `/usr/local/bin/uv run --quiet --project ${PLUGIN} python -P ${PLUGIN}/bin/start.py ${args}`;
const ndf = (args: string) => `${PYTHON} -P ${PLUGIN}/bin/start.py ${args}`;
const child = (args: string) => `${PYTHON} -I -c import runpy, sys; sys.path.insert(0, sys.argv.pop(1)); runpy.run_module('ndf', run_name='__main__', alter_sys=True) ${PLUGIN}/src ${args}`;

const PROCESSES = [
  "1 0 sleep infinity",
  `10 1 tmux new-session -d -s session claude --token ${SECRET}`,
  `11 10 ${uv("relay run --name session -- --x")}`,
  // 案内の文に、ほかの役の引数と同じ形が入っていても、頭の引数だけで決める
  `12 11 ${ndf(`relay run --name session -- --append-system-prompt ${SECRET} /bin/start.py run 1 supervisor --detached`)}`,
  `13 12 /usr/local/bin/claude --settings {"key":"${SECRET}"}`,
  `14 13 /bin/bash -c ndf supervisor --wait`,
  `15 14 ${uv("supervisor --wait")}`,
  `16 15 ${ndf("supervisor --wait")}`,
  `20 10 ${uv("relay run --name butler -- --x")}`,
  `21 20 ${ndf("relay run --name butler -- --x")}`,
  "22 21 claude",
  `30 1 sh -c ndf supervisor --detached /work/plan.json`,
  `31 30 ${uv("supervisor --detached /work/plan.json")}`,
  `32 31 ${ndf("supervisor --detached /work/plan.json")}`,
  `33 10 ${ndf("relay run --name secretary-judge-acme-web -- --x")}`,
  "34 33 /usr/local/bin/claude -p judge",
  `40 32 ${child("run 101")}`,
  "41 40 /usr/local/bin/claude -p work",
  `42 32 ${child("run 102")}`,
  "43 42 /usr/local/bin/codex exec",
  `44 10 ${ndf("relay run --name secretary-run-acme-web-103 -- --x")}`,
  "45 44 /usr/local/bin/kiro-cli chat",
  `46 1 ${child("run --status")}`,
  "50 1 /usr/local/bin/claude",
  "51 50 [claude] <defunct>",
].join("\n");
const ROLES = { organizer: { ai: 1, processes: 1 }, butler: { ai: 1, processes: 1 }, referee: { ai: 1, processes: 2 }, worker: { ai: 3, processes: 3 }, other: { ai: 1, processes: 0 } };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-status-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** コンテナの中の手順を、作り物の一覧を出す `ps` で動かす */
async function runCount(command: readonly string[], listed: string): Promise<string> {
  await writeFile(join(root, "listed"), listed);
  await writeFile(join(root, "ps"), `#!/bin/sh\ncat "${join(root, "listed")}"\n`);
  await chmod(join(root, "ps"), 0o755);
  return await new Promise((resolve) => execFile(command[0]!, command.slice(1), { env: { PATH: `${root}:${process.env["PATH"] ?? ""}` } }, (_error, stdout, stderr) => resolve(stdout + stderr)));
}

describe("AI とプロセスの数え方", () => {
  it("役ごとに AI とプロセスを分けて数え、uv・sh・--wait は数えない。親をたどって、最初に当たる役の AI にする", async () => {
    expect(parseCounts(await runCount(COUNT_COMMAND, PROCESSES)).roles).toEqual(ROLES);
  });

  it("一覧を読めなければ、0 と返さずに失敗にする。失敗の文に出力を入れない", async () => {
    const empty = await runCount(COUNT_COMMAND, "");
    expect(() => parseCounts(empty)).toThrow("数の形でない");
    expect(() => parseCounts(`{"roles":"${SECRET}"}`)).toThrow(/^数の形でない$/);
  });
});

describe("PC 全体の値", () => {
  const cpus = (idle: number, user: number) => [{ times: { idle, user } }, { times: { idle, user } }];

  it("CPU は前に読んだ累計と比べる。前が無いか 1 分より古ければ、0.5 秒空けて 2 回読む", async () => {
    let now = T0;
    const waits: number[] = [];
    const ticks = [cpus(0, 0), cpus(75, 25), cpus(80, 120), cpus(1_000, 1_000), cpus(1_000, 1_100)];
    const load = createMachineLoad({ platform: "linux", now: () => now, wait: async (ms) => void waits.push(ms), cpus: () => ticks.shift()! });
    expect(await load.cpu()).toEqual({ used_percent: 25, cores: 2 });
    now += 10_000;
    expect(await load.cpu()).toEqual({ used_percent: 95, cores: 2 });
    expect(waits).toEqual([500]);
    now += 60_001;
    expect(await load.cpu()).toEqual({ used_percent: 100, cores: 2 });
    expect(waits).toEqual([500, 500]);
  });

  it("Linux と WSL2 は、すぐ空けられる分を含む空きと Swap を読む", async () => {
    const meminfo = async () => "MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    400 kB\nSwapTotal:       200 kB\nSwapFree:        150 kB\n";
    const load = createMachineLoad({ platform: "linux", now: () => T0, wait: async () => undefined, meminfo });
    expect([await load.memory(), await load.swap()]).toEqual([{ available_bytes: 400 * 1024, total_bytes: 1000 * 1024 }, { used_bytes: 50 * 1024, total_bytes: 200 * 1024 }]);
  });

  it("macOS は vm_stat と sysctl を読む。読めない形なら投げる", async () => {
    const outputs: Record<string, string> = {
      vm_stat: "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:                 10.\nPages active:              500.\nPages purgeable:             5.\nFile-backed pages:          20.\n",
      "hw.memsize": "17179869184\n",
      "vm.swapusage": "total = 2048.00M  used = 1024.50M  free = 1023.50M  (encrypted)\n",
    };
    const load = createMachineLoad({ platform: "darwin", now: () => T0, wait: async () => undefined, mac: async (command, args) => outputs[args[1] ?? command]! });
    expect([await load.memory(), await load.swap()]).toEqual([{ available_bytes: 35 * 16_384, total_bytes: 17_179_869_184 }, { used_bytes: 1024.5 * 1024 ** 2, total_bytes: 2048 * 1024 ** 2 }]);
    outputs["vm_stat"] = "";
    await expect(load.memory()).rejects.toThrow("数を読めない");
  });
});

const LABELS = (session: string, role: string, machine = MACHINE_ID) => ({ "dev.nd-factory.machine": machine, "dev.nd-factory.session": session, "dev.nd-factory.role": role });
const container = (id: string, running: boolean, labels: Record<string, string> = {}): EngineContainer => ({ id, names: [id], running, labels });
const CONTAINERS = [
  container("a", true, LABELS(SES_A, "session")),
  container("a-docker", true, LABELS(SES_A, "docker")),
  container("b", false, LABELS(SES_B, "session")),
  container("nd-relay-collector", true),
  container("runtime", true, { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "runtime" }),
  container("elsewhere", true, LABELS(SES_B, "session", "mch_01890a5d-ac96-774b-bcce-0000000000ff")),
  container("db", true),
];
const COUNTED = JSON.stringify({ roles: ROLES, kib: { available: 400, total: 1000, swapFree: 150, swapTotal: 200 } });
const MEMORY = { available_bytes: 1, total_bytes: 2 };
const SWAP = { used_bytes: 0, total_bytes: 0 };
const STORAGE: MachineStorage = { stage: "attention", reasons: ["free"], kind: "docker_engine_linux", free_bytes: 5, total_bytes: 9, forecast_seconds: null, top: [], measured_at: "2026-12-30T23:58:00.000Z" };
const SIZES = { work_bytes: 1, docker_bytes: 2, layer_bytes: 3, measured_at: "2026-12-30T23:30:00.000Z" };

type Overrides = { engine?: Partial<DockerEngine>; load?: Partial<MachineLoad>; platform?: string; runs?: number };
/** 作り物の PC。clock を進めると、測定の間に時間がたつ */
function machine({ engine = {}, load = {}, platform = "linux", runs = 3 }: Overrides = {}) {
  const clock = { ms: T0 };
  const calls = { containers: 0, storage: 0 };
  const logs: string[] = [];
  const measure = createMachineStatus({
    engine: {
      containers: async () => {
        calls.containers += 1;
        return CONTAINERS;
      },
      output: async () => COUNTED,
      ...engine,
    },
    load: { cpu: async () => ({ used_percent: 12.5, cores: 8 }), memory: async () => MEMORY, swap: async () => SWAP, ...load },
    platform,
    machineId: MACHINE_ID,
    collectorName: "nd-relay-collector",
    storage: () => STORAGE,
    containerSizes: (id) => (id === SES_A ? SIZES : undefined),
    // コンテナの中の大きさは workspace-sizes.test.ts で確かめる
    workspaceSizes: { of: async () => undefined, refresh: async () => undefined },
    runsOf: () => runs,
    now: () => clock.ms,
    log: (name, fields) => void logs.push(JSON.stringify({ name, ...fields })),
  });
  return { clock, calls, logs, measure };
}
const broken = async (): Promise<never> => {
  throw Object.assign(new Error(SECRET), { code: "ENOENT" });
};

describe("1 回分の測定", () => {
  it("軽い数値・コンテナの数・役ごとの数を、測った時刻と返す。ストレージと大きさは最後に測った値を、その時刻のまま使う", async () => {
    expect(await machine().measure()).toEqual({
      measured_at: "2026-12-31T00:00:00.000Z",
      next_after_seconds: 10,
      cpu: { used_percent: 12.5, cores: 8 },
      memory: MEMORY,
      swap: SWAP,
      storage: { stage: "attention", free_bytes: 5, total_bytes: 9, measured_at: STORAGE.measured_at },
      other_containers: { nd_factory: 3, others: 1, foreign_sessions: 1 },
      sessions: [
        { session_id: SES_A, running: true, attached_containers: 1, roles: ROLES, container_sizes: SIZES },
        { session_id: SES_B, running: false, attached_containers: 0 },
      ],
    } satisfies MachineStatus);
  });

  it("ほかの登録のセッションに付くコンテナが無ければ、その数の欄を省く", async () => {
    const containers = async () => CONTAINERS.filter(({ id }) => id !== "elsewhere");
    expect((await machine({ engine: { containers } }).measure()).other_containers).toEqual({ nd_factory: 2, others: 1 });
  });

  it("まだ測らない A/B テストの状況は、null でも空の並びでもなく、欄を省く", async () => {
    for (const session of (await machine().measure()).sessions ?? []) expect(session).not.toHaveProperty("comparisons");
  });

  it("一部を測れなければ、その欄だけを null にする。続いている間は、理由のコードを 1 回だけログに残す", async () => {
    const at = machine({ load: { memory: broken }, engine: { output: broken } });
    const status = await at.measure();
    expect(status).toMatchObject({ cpu: { used_percent: 12.5 }, memory: null, swap: SWAP, other_containers: { nd_factory: 3 }, sessions: [{ session_id: SES_A, roles: null }, { session_id: SES_B }] });
    at.clock.ms += 10_000;
    await at.measure();
    expect(at.logs.map((line) => JSON.parse(line) as object)).toEqual([
      { name: "machine_status_unmeasured", part: "memory", reason: "ENOENT" },
      { name: "machine_status_unmeasured", part: "roles", reason: "ENOENT", session_id: SES_A },
    ]);
  });

  it("コンテナの一覧を読めなければ、コンテナの数とセッションを null にし、PC 全体の値は返す", async () => {
    expect(await machine({ engine: { containers: broken } }).measure()).toMatchObject({ cpu: { cores: 8 }, storage: { free_bytes: 5 }, other_containers: null, sessions: null });
  });

  it("セッションが上限を超えたら、載せなかった数を返す。上限までなら、その欄を省く", async () => {
    const stopped = Array.from({ length: SESSION_CONTAINERS_MAX + 2 }, (_, index) => container(`s${index}`, false, LABELS(`ses_01890a5d-ac96-774b-bcce-${String(index).padStart(12, "0")}`, "session")));
    const over = await machine({ engine: { containers: async () => stopped } }).measure();
    expect([over.sessions?.length, over.sessions_remaining]).toEqual([SESSION_CONTAINERS_MAX, 2]);
    expect(await machine({ engine: { containers: async () => stopped.slice(2) } }).measure()).not.toHaveProperty("sessions_remaining");
  });

  it("計画では実行中なのにワーカーを見分けられなければ、0 でなく null にする", async () => {
    const output = async () => JSON.stringify({ ...(JSON.parse(COUNTED) as object), roles: { ...ROLES, worker: { ai: 0, processes: 0 } } });
    expect((await machine({ engine: { output }, runs: 1 }).measure()).sessions?.[0]?.roles).toBeNull();
    expect((await machine({ engine: { output }, runs: 0 }).measure()).sessions?.[0]?.roles?.worker).toEqual({ ai: 0, processes: 0 });
  });

  it("macOS では、コンテナの中から読んだ Docker の仮想マシンの分を足す", async () => {
    expect((await machine({ platform: "darwin" }).measure()).docker).toEqual({ memory: { available_bytes: 400 * 1024, total_bytes: 1000 * 1024 }, swap: { used_bytes: 50 * 1024, total_bytes: 200 * 1024 } });
    expect((await machine({ platform: "darwin", engine: { output: broken } }).measure()).docker).toEqual({ memory: null, swap: null });
  });
});

describe("測定の間隔と重なり", () => {
  it("頼まれるまで測らず、並んだ 2 つの頼みと 5 秒以内の頼みには同じ測定の結果を返す", async () => {
    const at = machine();
    expect(at.calls.containers).toBe(0);
    const [first, second] = await Promise.all([at.measure(), at.measure()]);
    expect(second).toBe(first);
    at.clock.ms += 4_999;
    expect(await at.measure()).toBe(first);
    expect(at.calls.containers).toBe(1);
    at.clock.ms += 1;
    expect(await at.measure()).not.toBe(first);
    expect(at.calls.containers).toBe(2);
  });

  it("1 秒より長くかかったら次までを 30 秒にし、1 秒以内に戻れば 10 秒に戻す", async () => {
    let took = 1_001;
    const at = machine({ load: { cpu: async () => ((at.clock.ms += took), { used_percent: 1, cores: 1 }) } });
    expect((await at.measure()).next_after_seconds).toBe(30);
    at.clock.ms += 30_000;
    took = 1_000;
    expect((await at.measure()).next_after_seconds).toBe(10);
  });
});

describe("中継での受け答え", () => {
  let docker: Server;
  let relay: WebSocketServer;
  /** 偽の Docker が受けた要求。exec の中身は入れない */
  const asked: string[] = [];

  beforeEach(async () => {
    asked.length = 0;
    let command: string[] = [];
    docker = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        asked.push(`${req.method ?? ""} ${req.url ?? ""}`);
        if (req.url === "/containers/json?all=1") return res.end(JSON.stringify(CONTAINERS.map(({ id, names, running, labels }) => ({ Id: id, Names: names.map((name) => `/${name}`), State: running ? "running" : "exited", Labels: labels, Command: SECRET }))));
        if (req.url === "/containers/a/exec") {
          command = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { Cmd: string[] }).Cmd;
          return res.writeHead(201).end(JSON.stringify({ Id: "exec-1" }));
        }
        void runCount(command, PROCESSES).then((output) => {
          // 2 つのかたまりに分けて返す
          for (const part of [output.slice(0, 7), output.slice(7)]) {
            const head = Buffer.alloc(8);
            head[0] = 1;
            head.writeUInt32BE(Buffer.byteLength(part), 4);
            res.write(Buffer.concat([head, Buffer.from(part)]));
          }
          res.end();
        });
      });
    });
    await new Promise<void>((resolve) => docker.listen(join(root, "d.sock"), resolve));
    relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => relay.on("listening", resolve));
  });
  afterEach(async () => {
    for (const client of relay.clients) client.terminate();
    await new Promise((resolve) => relay.close(resolve));
    await new Promise((resolve) => docker.close(resolve));
  });

  it("「測って」と頼むと 1 回分を返し、頼みが来なければ測らない。引数の中の秘密は、答えにもログにも出ない", async () => {
    const engine = createDockerEngine(async () => ({ code: 0, stdout: `unix://${join(root, "d.sock")}\n`, stderr: "" }));
    const { measure, logs } = machine({ engine });
    const links = createMachineStatusLinks({ measure, log: (name, fields) => void logs.push(JSON.stringify({ name, ...fields })) });
    const got: { channel: number; kind: number; text: string }[] = [];
    const peer = new Promise<Awaited<ReturnType<typeof createRelayEndpoint>>>((resolve) =>
      relay.once("connection", (ws) => {
        const made = createRelayEndpoint("browser", { send: (text) => ws.send(text) }, (items) => got.push(...items.map(({ channel, kind, data }) => ({ channel, kind, text: new TextDecoder().decode(data) }))));
        ws.on("message", (data: Buffer) => void made.then((endpoint) => endpoint.receive(data.toString("utf8"))));
        void made.then((endpoint) => (endpoint.start(), resolve(endpoint)));
      }),
    );
    links.accept([{ editor_id: "edt_01890a5d-ac96-774b-bcce-000000000001", relay_url: `ws://127.0.0.1:${(relay.address() as { port: number }).port}/acme-test-ws`, ticket: "T".repeat(43) }]);
    const browser = await peer;
    const ask = (channel: number, body: object, kind: number = RELAY_KINDS.status) => browser.send({ channel, kind, data: new TextEncoder().encode(JSON.stringify(body)) });
    await vi.waitFor(() => expect(logs).toContain(JSON.stringify({ name: "machine_status_linked" })));
    // 場所やコマンドの付いた頼みと、ほかの種類の項目では測らない。先に送ったので、答えが来るなら次の頼みより先に来る
    ask(1, { op: "measure", command: SECRET });
    browser.send({ channel: 1, kind: RELAY_KINDS.status, data: new TextEncoder().encode(SECRET) });
    ask(2, { op: "measure" }, RELAY_KINDS.files);
    expect(asked).toEqual([]);
    ask(3, { op: "measure" });
    await vi.waitFor(() => expect(got).toHaveLength(1), { timeout: 10_000 });

    expect(got[0]).toMatchObject({ channel: 3, kind: RELAY_KINDS.status });
    expect(machineStatus.parse(JSON.parse(got[0]!.text))).toMatchObject({
      measured_at: "2026-12-31T00:00:00.000Z",
      cpu: { used_percent: 12.5 },
      memory: MEMORY,
      swap: SWAP,
      other_containers: { nd_factory: 3, others: 1, foreign_sessions: 1 },
      sessions: [{ session_id: SES_A, attached_containers: 1, roles: ROLES }, { session_id: SES_B, running: false }],
    });
    // 読めない頼みは、黙って捨てずに理由だけを残す
    expect(logs.map((line) => JSON.parse(line) as object).filter((line) => "part" in line)).toEqual(["ZodError", "SyntaxError"].map((reason) => ({ name: "machine_status_unmeasured", part: "request", reason })));
    // ストレージの空きと内訳は測り直さない。Docker に頼むのは、一覧と数える手順だけである
    expect(asked).toEqual(["GET /containers/json?all=1", "POST /containers/a/exec", "POST /exec/exec-1/start"]);
    expect([await runCount(COUNT_COMMAND, PROCESSES), got[0]!.text, ...logs].join("\n")).not.toContain(SECRET);
    links.closeAll();
  });
});
