import type { LocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { z } from "zod";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { checked, containerIds, gateContainer, linesOf, serviceContainer } from "./containers.ts";
import type { LocalEnvStatus } from "./records.ts";

// 検証環境を止めるかの判定と、判定に使う様子の Docker からの読み取り（docs/nd-factory/local-environment.md の「持ち主と寿命」）

/** だれも使わなければ止めるまでの時間 */
const IDLE_MS = 60 * 60_000;
/** 受付の記録から読む行の数。最後の要求は、この中にある */
const REQUEST_TAIL_LINES = 100;

/** 同じプロジェクトのセッション。始める・再開・再起動の指示が途中のものと、待機モードのものは、動いているものに数える */
export type ProjectSession = { readonly active: true } | { readonly active: false; readonly endedAtMs: number };

/** 動いているセッションが 0 で、最後に止まったものの終わりが、検証環境を起こした時刻より後か */
export const lastSessionEnded = (sessions: readonly ProjectSession[], startedAtMs: number): boolean =>
  sessions.every(({ active }) => !active) && sessions.some((session) => !session.active && session.endedAtMs > startedAtMs);

export const isIdle = (usedAtMs: number, nowMs: number): boolean => nowMs - usedAtMs >= IDLE_MS;

export type EnvContainer = { readonly name: string; readonly alive: boolean; readonly exitCode: number; readonly restarts: number; readonly startedAt: string };

/** 起こし直しの途中（restarting）も、動いているものに数える */
const ENDED = new Set(["exited", "dead", "removing"]);
const INSPECT = "{{.Name}} {{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} {{.State.StartedAt}}";

/** 検証環境のコンテナの様子。名前で引く */
export async function readContainers(docker: CommandRunner, env: string): Promise<ReadonlyMap<string, EnvContainer>> {
  const ids = await containerIds(docker, env);
  if (ids.length === 0) return new Map();
  const found = checked(await docker(["container", "inspect", "--format", INSPECT, ...ids], { timeoutMs: SHORT_MS }), "docker_failed");
  return new Map(
    linesOf(found).map((line) => {
      const [path = "", status = "", exit, restarts, startedAt = ""] = line.split(" ");
      const name = path.replace(/^\//, "");
      return [name, { name, alive: !ENDED.has(status), exitCode: Number(exit), restarts: Number(restarts), startedAt }];
    }),
  );
}

/**
 * PC か Docker の再起動で止まったか。受付は自分では終わらないので、動いていなければ再起動とみる。
 * Docker は再起動の後に、失敗で終わったと記録したコンテナを起こすことがある。そのときは、落ちて起こし直した回数が 0 のまま、起きた時刻だけが替わる
 */
export function machineRestarted(gate: EnvContainer | undefined, gateStartedAt: string | null): boolean {
  if (gate?.alive !== true) return true;
  return gate.restarts === 0 && gate.startedAt !== gateStartedAt;
}

/** 起こし直しを使い切って落ちたサービスがあるか。`port` の無いサービスは、成功で終わってよい */
export const hasCrashed = (env: string, services: LocalEnvDefinition["services"], containers: ReadonlyMap<string, EnvContainer>): boolean =>
  Object.entries(services).some(([name, { port }]) => {
    const container = containers.get(serviceContainer(env, name));
    return container === undefined || (!container.alive && (container.exitCode !== 0 || port !== undefined));
  });

const requestLine = z.object({ msg: z.literal("handled request"), ts: z.number(), duration: z.number() });
/** 受付に最後の要求が届いた時刻（ミリ秒）。無ければ null。記録は応答を終えたときに付くので、かかった時間を引く */
export async function lastRequestAt(docker: CommandRunner, env: string): Promise<number | null> {
  const logs = checked(await docker(["logs", "--tail", String(REQUEST_TAIL_LINES), gateContainer(env)], { timeoutMs: SHORT_MS }), "docker_failed");
  const times = linesOf(logs).flatMap((line) => {
    const { success, data } = requestLine.safeParse(jsonOrNull(line));
    return success ? [Math.round((data.ts - data.duration) * 1000)] : [];
  });
  return times.length === 0 ? null : Math.max(...times);
}
/** 受付の記録の 1 行。JSON でなければ null */
export function jsonOrNull(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // 書きかけの行は数えない
    return null;
  }
}

/** `docker stats` の単位（1024 の累乗） */
const UNITS = ["B", "KiB", "MiB", "GiB", "TiB"];
/** 使っているメモリと、そのうちの、残すデータを持つサービス（DB）の分。Docker が量を測れなければ null */
export async function readMemory(docker: CommandRunner, env: string, services: LocalEnvDefinition["services"], containers: ReadonlyMap<string, EnvContainer>): Promise<LocalEnvStatus["memory_mb"]> {
  const names = [...containers.values()].filter(({ alive }) => alive).map(({ name }) => name);
  if (names.length === 0) return null;
  const stats = checked(await docker(["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}", ...names], { timeoutMs: SHORT_MS }), "docker_failed");
  const databases = new Set(Object.entries(services).filter(([, { volumes }]) => Object.keys(volumes).length > 0).map(([name]) => serviceContainer(env, name)));
  let total = 0;
  let db = 0;
  for (const line of linesOf(stats)) {
    const [, name = "", amount, unit = ""] = /^(\S+) ([\d.]+)([A-Za-z]+) /.exec(line) ?? [];
    const megabytes = amount === undefined ? 0 : Number(amount) * 1024 ** (UNITS.indexOf(unit) - 2);
    total += megabytes;
    if (databases.has(name)) db += megabytes;
  }
  return total === 0 ? null : { total: Math.round(total), db: Math.round(db) };
}
