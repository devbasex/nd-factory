import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_PROTOCOL, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRpcPeer, RpcRefusal } from "../src/rpc-peer.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { delegateJobs } from "../src/session-jobs.ts";
import { sha256Hex } from "../src/tail.ts";
import { API, devWorld, EMPTY, WEB } from "./fixtures/dev-containers.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets } from "./fixtures/runtime-container.ts";

// 開発コンテナの一覧と会話の表示を、nd ランタイムのコンテナに任せる（#2916）。コンテナの部分は、本物の入口を同じプロセスで動かす

const PART = "// コンテナの部分の見本\n";
const NOW = Date.parse("2026-12-27T00:00:00.000Z");
const MESSAGE = { input_id: "inp_0190a0b0-0000-7000-8000-000000000001", text: "続けて" };

let root: string;
let part: FakePartDocker;
let container: RuntimeContainer;
let at: ReturnType<typeof devWorld>;
/** 本体が、コンテナの部分に任せずに自分で行った仕事 */
let byHost: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-dev-jobs-"));
  await mkdir(join(root, "nd-relay"));
  await writeFile(join(root, "nd-runtime.mjs"), "// 配布物の見本\n");
  part = fakePartDocker(join(root, "nd-relay"));
  byHost = [];
  const devContainers: typeof at.devContainers = { scan: async () => await at.devContainers.scan(), run: async (id, command) => await at.devContainers.run(id, command) };
  container = await createRuntimeContainer({
    dir: root,
    machineId: "mch_01890a5d-ac96-774b-bcce-0000000000c1",
    version: "2026.1227.900",
    image: "node:24.0.0-alpine",
    docker: part.run,
    exec: part.exec,
    maskOf: async () => null,
    ...noOperationTargets,
    devContainers,
    startable: async () => true,
    inUse: () => false,
    removeCollector: async () => undefined,
    restoreCollector: async () => undefined,
    now: () => NOW,
    log: () => undefined,
  });
  at = devWorld(root, [WEB, API], [], (local) =>
    delegateJobs(container, {
      ...local,
      list_dev_containers: async (params) => (byHost.push("list"), await local.list_dev_containers(params)),
      ask_dev_container: async (params) => (byHost.push("ask"), await local.ask_dev_container(params)),
    }),
  );
});
afterEach(async () => {
  container.close();
  await rm(root, { recursive: true, force: true });
});

const open = async (): Promise<void> => {
  await container.update({ version: "2026.1227.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(PART));
  await container.keep();
  expect(container.open()).toBe(true);
};

/** 選んで置き、読み、文を渡し、やめて消す。乱数の入る会話のコンテナの ID は伏せる */
const wholeFlow = async () => {
  at.want(WEB.id, true);
  const shown = await at.pass();
  const container_id = shown.find((c) => c.docker_container_id === WEB.id)!.container_id!;
  at.world.answer = { ...EMPTY, sessions: [{ container_id, file: { session_id: "a", transcript_path: "/root/.claude/projects/-work-app/a.jsonl" }, subagents: [] }] };
  const read = await at.relay.collect(new Set(), [], undefined);
  at.world.answer = { op: "message", state: { session_id: "a", phase: "idle", message: MESSAGE.input_id, handed: null } };
  const placed = await at.relay.message(new Set(), { container_id, session_id: "a" }, MESSAGE);
  at.world.answer = { op: "answer" };
  const answered = await at.relay.answer(new Set(), { container_id, session_id: "a", question_id: `${"0".repeat(32)}-1` }, { input_id: MESSAGE.input_id, answers: ["A"] });
  at.want(WEB.id, false);
  const stopped = await at.pass();
  return JSON.parse(JSON.stringify({ shown, read, placed, answered, stopped, ran: at.ran() }).replaceAll(container_id, "web")) as Record<string, unknown>;
};
const EXPECTED = {
  shown: [{ name: "api-dev-1", state: "not_installed" }, { name: "web-dev-1", state: "shown", container_id: "web" }],
  read: [{ containerId: "web", fresh: true, result: { sessions: [{ file: { transcript_path: "web:/root/.claude/projects/-work-app/a.jsonl" } }] } }],
  placed: { phase: "idle", message: MESSAGE.input_id },
  answered: true,
  stopped: [{ state: "not_installed" }, { state: "not_installed" }],
  ran: [[WEB.id, "install"], [WEB.id, "collect"], [WEB.id, "collect"], [WEB.id, "collect"], [WEB.id, "uninstall"]],
};

describe("開発コンテナの仕事", () => {
  it("一覧の組み立て・会話の読み取り・答えと文の受け渡しを、コンテナの部分が行う", async () => {
    await open();
    expect(await wholeFlow()).toMatchObject(EXPECTED);
    expect(byHost).toEqual([]);
  });

  it("コンテナの部分が動いていなければ、本体が同じ結果で行う", async () => {
    expect(await wholeFlow()).toMatchObject(EXPECTED);
    expect(byHost).toEqual(["list", "ask", "ask", "ask", "list"]);
  });

  it("名乗りにこの仕事が無いコンテナの部分には任せず、本体が同じ結果で行う", async () => {
    part.agent = async ({ stdin, stdout }) => {
      const peer = createRpcPeer(stdin, stdout, async (method) => {
        if (method === "collect") return EMPTY;
        throw new RpcRefusal(RPC_ERROR.methodNotFound, "知らない頼みです");
      });
      await peer.request("hello", { sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL, jobs: ["read_approvals"] }, 1_000);
      await peer.closed;
    };
    await open();
    expect(await wholeFlow()).toMatchObject(EXPECTED);
    expect(byHost).toHaveLength(5);
    expect(container.open()).toBe(true);
  });

  it("コンテナの部分が、表示を始めていない開発コンテナで打つよう頼んでも、本体は何も打たない", async () => {
    await open();
    await at.pass();
    expect(await container.work("ask_dev_container", { docker_container_id: API.id, request: { op: "collect", cursors: [], max_bytes: 1 } })).toBeNull();
    at.want(WEB.id, true);
    await at.pass();
    at.world.input = false;
    at.world.ran.length = 0;
    expect(await container.work("ask_dev_container", { docker_container_id: WEB.id, request: { op: "message", container_id: "web", session_id: "a", message: MESSAGE } })).toBeNull();
    expect(at.ran()).toEqual([]);
  });

  it("コンテナの部分が返した一覧のうち、本体が調べていないものと、選びと違う会話のコンテナの ID は受けない", async () => {
    at.want(WEB.id, true);
    await at.pass();
    const item = { docker_container_id: WEB.id, name: "web-dev-1", source: null, state: "shown" } as const;
    expect(at.relay.accept([{ ...item, docker_container_id: "f".repeat(64) }, { ...item, container_id: "other-a1b2c3" }])).toEqual([]);
  });

  it("コンテナの部分へは、ボリューム nd-relay と nd-runtime-state だけを渡し、Docker のソケットも端末キーも渡さない", async () => {
    await open();
    await wholeFlow();
    const created = part.calls.find(([command]) => command === "create" || command === "run")!;
    const mounts = created.flatMap((arg, i) => (["-v", "--volume", "--mount"].includes(arg) ? [created[i + 1]!] : arg.startsWith("--mount=") || arg.startsWith("--volume=") ? [arg] : []));
    expect(mounts).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    expect(created.join(" ")).toMatch(/--network[ =]none/);
    expect(created.join(" ")).not.toMatch(/docker\.sock|DOCKER_HOST|--privileged|--env/);
    // 入れるファイルは、コンテナの部分の配布物だけ
    expect(part.calls.filter(([command]) => command === "cp").map(([, from]) => from)).toEqual([expect.stringMatching(/nd-runtime-container\.mjs$/)]);
  });
});
