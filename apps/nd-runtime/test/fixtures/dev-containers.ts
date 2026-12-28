import { join } from "node:path";
import type { CollectResponse } from "@nd-factory/contracts/machine-endpoint";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { CollectResult } from "../../src/collect.ts";
import type { CommandRunner } from "../../src/command.ts";
import { createDevContainerRelay } from "../../src/dev-container-relay.ts";
import { type ProbeCache, scanDevContainers } from "../../src/dev-containers.ts";
import type { DockerOperationDeps } from "../../src/docker-operations/area.ts";
import { runDockerOperation } from "../../src/docker-operations.ts";
import { createSessionJobs } from "../../src/session-jobs.ts";
import type { DevContainerChoice } from "../../src/state.ts";

// 開発コンテナのある偽の docker と、その上の開発コンテナの係。本物の docker は打たず、打ったコマンドと標準入力を見る

export const ME = 1000;
export const idOf = (n: number): string => n.toString(16).padStart(64, "0");
const labels = (project: string): Record<string, string> => ({ "com.docker.compose.project": project, "com.docker.compose.service": "dev", "com.docker.compose.container-number": "1", "com.docker.compose.project.working_dir": "/home/me/web" });
const PLACE_FILE = "/opt/nd-runtime/nd-doc.json";
export const EMPTY: CollectResult = { op: "collect", containers: [], sessions: [], statuses: [], reads: [] };

export type Box = { id: string; name: string; startedAt?: string; labels: Record<string, string> };
export const WEB: Box = { id: idOf(1), name: "web-dev-1", labels: labels("web") };
export const API: Box = { id: idOf(2), name: "api-dev-1", labels: labels("api") };

/** 仕事は、`via` を省けば本体の中の実装が行う。`ran` に、持ち主を確かめた後に中で打ったもの（調べるコマンドを除く）を残す */
export function devWorld(tmp: string, boxes: Box[], choices: readonly DevContainerChoice[] = [], via: (local: SessionJobs) => SessionJobs = (local) => local) {
  const world = {
    boxes,
    owner: ME,
    code: 0,
    /** 送信と回答を、持ち主が許しているか */
    input: true,
    answer: EMPTY as CollectResponse,
    ran: [] as { id: string; kind: "install" | "uninstall" | "collect" | "documents"; args: readonly string[]; input: string }[],
    recreated: [] as string[],
    problems: [] as string[],
    /** 調べ終えてから、置くか消すまでの間に起こすこと */
    afterScan: (): unknown => undefined,
  };
  const docker: CommandRunner = async (args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "ps") return ok(world.boxes.map((b) => `${b.id}\n`).join(""));
    if (args[0] === "context") return ok("unix:///var/run/docker.sock\n");
    if (args[0] === "container") {
      const line = (b: Box) => `${JSON.stringify({ id: b.id, name: `/${b.name}`, running: true, paused: false, started_at: b.startedAt ?? "t1", read_only: false, labels: b.labels })}\n`;
      return ok(world.boxes.filter((b) => args.includes(b.id)).map(line).join(""));
    }
    const id = args.find((arg) => world.boxes.some((b) => b.id === arg))!;
    if (args.includes("collect")) {
      world.ran.push({ id, kind: "collect", args, input: String(opts?.input) });
      return { ...ok(JSON.stringify(world.answer)), code: world.code };
    }
    if (!args.includes("--interactive")) return ok("claude\nv24.1.0 /usr/bin/node\nend\n");
    world.ran.push({ id, kind: args.includes(PLACE_FILE) ? "documents" : opts?.input === "" ? "uninstall" : "install", args, input: String(opts?.input) });
    return { ...ok(""), code: world.code };
  };
  const deps = { docker, uid: ME, collectorName: "nd-relay-collector", ownerOf: async (path: string) => (path === "/home/me/web" ? world.owner : 0) };
  const cache: ProbeCache = new Map();
  const NONE: ReadonlySet<string> = new Set();
  /** Docker の決めた操作の相手。本体の開発コンテナの係（dev-watch.ts）と同じ形 */
  const devContainers: DockerOperationDeps["devContainers"] = {
    scan: async () => {
      const found = await scanDevContainers(deps, { added: NONE, known: NONE, collected: NONE }, cache);
      const chosen = found && { ...found, chosen: relay.choose(found) };
      world.afterScan();
      return chosen;
    },
    run: async (dockerId, command) => await relay.run(NONE, world.input, dockerId, command),
  };
  const unused = (): never => {
    throw new Error("使わない");
  };
  const local = createSessionJobs({ runnerOf: unused, maskedRunnerOf: unused, sharedRunnerOf: unused, operate: async (operation) => await runDockerOperation({ devContainers } as DockerOperationDeps, operation), readRelayFile: unused });
  const jobs = via(local);
  const relay = createDevContainerRelay({
    ...deps,
    bundlePath: join(tmp, "nd-runtime.mjs"),
    choices,
    ask: async (docker_container_id, request) => await jobs.ask_dev_container({ docker_container_id, request }),
    onRecreated: (id) => world.recreated.push(id),
    onProblem: (reason) => world.problems.push(reason),
  });
  const pass = async () => relay.accept((await jobs.list_dev_containers({}))!.listed);
  const want = (id: string, show: boolean) => relay.want([{ docker_container_id: id, show, requested_at: "2026-01-02T00:00:00.000Z" }]);
  const ran = () => world.ran.map(({ id, kind }) => [id, kind]);
  return { world, relay, devContainers, pass, want, ran };
}
