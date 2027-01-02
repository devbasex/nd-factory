import type { Capacity } from "@nd-factory/contracts/capacity";
import { type LocalEnvDefinition, localEnvStartOrder, type LocalEnvViolation, parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { localEnvName } from "@nd-factory/contracts/rows/local/local-envs";
import { newTokenSecret } from "@nd-factory/core/ids";
import { readDockerMemory } from "../concurrency.ts";
import { SHORT_MS, START_MS, textOf } from "../session-containers.ts";
import { type CodeSource, copyCode } from "./code.ts";
import { checked, gateContainer, guardArgs, LocalEnvFailure, type LocalEnvFailureCode, localEnvNetwork, removeContainers, removeLabeled, serviceContainer, serviceRunArgs, serviceVolumes, StorageShort, volumeCreateArgs } from "./containers.ts";
import { type Gate, GATE_IMAGE, GATE_PORT, gateRunArgs, localEnvUrl } from "./gate.ts";
import { checkImageSize, ensureServiceImage, type ImageDeps, imageFacts, imageOwner, pullImage, undeclaredVolumes } from "./images.ts";
import { ensureGatePort, type freeHosts } from "./port.ts";
import { checkSpace, type DiskSpace } from "./space.ts";

// ローカル検証環境を立てる手順（docs/nd-factory/local-environment.md）。寿命と数の決まりは envs.ts が持つ

/** すべてのサービスの `port` が応えるまで待つ上限。初めの依存の導入を含む（NDF の contracts/limits/local-env.ready.json と同じ） */
const READY_MS = 15 * 60_000;
const PROBE_INTERVAL_MS = 500;
/** 失敗の理由に添える、アプリの出力の行の数 */
const LOG_TAIL_LINES = 20;
/** サービスの `memory_mb` の合計の上限。Docker が使えるメモリの 4 分の 1 で、下限より小さくはしない */
const MEMORY_SHARE = 4;
const MEMORY_FLOOR_MB = 2048;

export type LocalEnvDeps = ImageDeps & {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  /** PC 本体の空きと段階（storage.ts） */
  readonly space: DiskSpace;
  /** PC の空いているポートの見方。省けば本物 */
  readonly freeHosts?: typeof freeHosts;
};
export type LocalEnvRequest = {
  readonly env: string;
  /** 読んだ環境定義の JSON。検査してから使う */
  readonly definition: unknown;
  /** コードを写す元。無ければ、前に写したコードで起こす */
  readonly source: CodeSource | null;
  /** `caches` が上限を超えていたので、空にして起こす */
  readonly dropCaches?: boolean;
  /** 張ってある `serve` の名前。起こし直しても、受付に受けさせ続ける */
  readonly tailnetHost?: string | null;
};
export type LocalEnvStarted = {
  readonly ok: true;
  readonly url: string;
  /** 受付の合言葉。起こすたびに替わる。ログに書かない */
  readonly gateKey: string;
};
/** どこまで進んだか。前のコンテナを消したか、コードを写し終えたか */
type Progress = { replaced: boolean; copied: boolean };
export type LocalEnvStart = LocalEnvStarted | ({ readonly ok: false; readonly code: LocalEnvFailureCode; readonly details: readonly string[]; readonly capacity?: Capacity; /** `storage_short` のときの、足りない量 */ readonly shortageMb?: number } & Readonly<Progress>);

type Prepared = { readonly name: string; readonly image: string; readonly owner: string };

const violationText = ({ path, rule }: LocalEnvViolation): string => `${path}: ${rule}`;

/** イメージをそろえ、宣言の無いボリュームが 1 つでもあるか、大きさの合計が上限を超えれば、何も起こさずに断る */
async function prepareImages(deps: LocalEnvDeps, { env, source }: LocalEnvRequest, { services }: LocalEnvDefinition): Promise<readonly Prepared[]> {
  await pullImage(deps, GATE_IMAGE);
  const prepared: Prepared[] = [];
  const undeclared: string[] = [];
  for (const [name, service] of Object.entries(services)) {
    const image = await ensureServiceImage(deps, env, name, service, source);
    const facts = await imageFacts(deps.docker, image);
    undeclared.push(...undeclaredVolumes(facts, service).map((path) => `services.${name}: ${path}`));
    // 持ち主は、書く場所を持つサービスだけで要る
    const writes = serviceVolumes(env, name, service).length > 0;
    prepared.push({ name, image, owner: writes ? await imageOwner(deps.docker, image, facts) : "0:0" });
  }
  if (undeclared.length > 0) throw new LocalEnvFailure("undeclared_volume", undeclared);
  await checkImageSize(deps.docker, [GATE_IMAGE, ...prepared.map(({ image }) => image)]);
  return prepared;
}

/** サービスのボリュームを作り、root でない利用者のものは持ち主を替え、コードを写す */
async function prepareVolumes({ docker }: LocalEnvDeps, { env, source }: LocalEnvRequest, { services }: LocalEnvDefinition, { name, owner }: Prepared): Promise<void> {
  const volumes = serviceVolumes(env, name, services[name]!);
  for (const volume of volumes) checked(await docker(volumeCreateArgs(env, volume), { timeoutMs: SHORT_MS }), "start_failed");
  if (owner !== "0:0" && volumes.length > 0) {
    const mounts = volumes.flatMap((volume, index) => ["--volume", `${volume.name}:/nd/${index}`]);
    const chown = ["run", "--rm", "--network", "none", ...guardArgs(64, 64), "--user", "0", "--cap-add", "CHOWN", ...mounts, "--entrypoint", "chown", GATE_IMAGE, owner, ...volumes.map((_, index) => `/nd/${index}`)];
    checked(await docker(chown, { timeoutMs: START_MS }), "start_failed");
  }
  const code = volumes.find(({ kind }) => kind === "code");
  if (code !== undefined && source !== null) await copyCode(docker, source, code.name, owner);
}

/** コンテナの `port` が応えるまで待つ。起こし直しを使い切って終わったら、出力の末尾を添えて投げる。`label` は、理由に書く呼び名 */
async function waitForPort({ docker, now, sleep }: LocalEnvDeps, env: string, { container, label, port }: { container: string; label: string; port: number }, deadline: number): Promise<void> {
  const fail = async (why: string): Promise<never> => {
    const logs = await docker(["logs", "--tail", String(LOG_TAIL_LINES), container], { timeoutMs: SHORT_MS });
    throw new LocalEnvFailure("start_failed", [`${label}: ${why}`, textOf(logs)]);
  };
  const probe = ["run", "--rm", "--network", localEnvNetwork(env), ...guardArgs(64, 64), "--user", "65534:65534", "--entrypoint", "nc", GATE_IMAGE, "-z", "-w", "2", container, String(port)];
  while ((await docker(probe, { timeoutMs: SHORT_MS })).code !== 0) {
    const state = await docker(["container", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", container], { timeoutMs: SHORT_MS });
    const [status = "", exit = ""] = state.stdout.trim().split(" ");
    if (state.code !== 0 || status === "exited" || status === "dead") return await fail(`exited ${exit}`);
    if (now() >= deadline) return await fail("timed_out");
    await sleep(PROBE_INTERVAL_MS);
  }
}

/** 先に要るサービスの `port` を待ちながら、順に起こす */
async function startServices(deps: LocalEnvDeps, env: string, { services }: LocalEnvDefinition, prepared: readonly Prepared[]): Promise<void> {
  const deadline = deps.now() + READY_MS;
  const ready = new Set<string>();
  const wait = async (name: string): Promise<void> => {
    const port = services[name]!.port;
    if (port === undefined || ready.has(name)) return;
    await waitForPort(deps, env, { container: serviceContainer(env, name), label: `services.${name}`, port }, deadline);
    ready.add(name);
  };
  const images = new Map(prepared.map(({ name, image }) => [name, image]));
  // 輪は検査で断ってあるので、null にはならない
  for (const name of localEnvStartOrder(services) ?? []) {
    const service = services[name]!;
    for (const need of service.needs) await wait(need);
    checked(await deps.docker(serviceRunArgs(env, name, service, images.get(name)!), { timeoutMs: START_MS }), "start_failed");
  }
  for (const name of Object.keys(services)) await wait(name);
}

async function checkMemory({ docker }: LocalEnvDeps, { services }: LocalEnvDefinition): Promise<void> {
  const total = Object.values(services).reduce((sum, { memory_mb }) => sum + memory_mb, 0);
  const limit = Math.max(MEMORY_FLOOR_MB, Math.floor(((await readDockerMemory(docker)) ?? 0) / 1024 ** 2 / MEMORY_SHARE));
  if (total > limit) throw new LocalEnvFailure("memory_limit", [], { now: total, limit, unit: "MB", reduce: "shrink" });
}

const targetOf = ({ open, services }: LocalEnvDefinition): Gate["target"] => ({ service: open, port: services[open]!.port! });

/** 受付を起こし、応えるまで待つ */
async function startGate(deps: LocalEnvDeps, gate: Gate, hosts: readonly string[]): Promise<void> {
  checked(await deps.docker(gateRunArgs(gate, hosts), { timeoutMs: START_MS }), "start_failed");
  await waitForPort(deps, gate.env, { container: gateContainer(gate.env), label: "gate", port: GATE_PORT }, deps.now() + START_MS);
}

/** 動いている検証環境の受付だけを、新しい設定で起こし直す。ポートは替えず、サービスには触れない */
export async function replaceGate(deps: LocalEnvDeps, { definition, ...gate }: Pick<Gate, "env" | "key" | "tailnetHost"> & { readonly definition: unknown }): Promise<void> {
  const parsed = parseLocalEnvDefinition(definition);
  if (!parsed.ok) throw new LocalEnvFailure("definition", parsed.violations.map(violationText));
  checked(await deps.docker(["rm", "--force", gateContainer(gate.env)], { timeoutMs: SHORT_MS }), "docker_failed");
  const { port, hosts } = await ensureGatePort(deps.docker, gate.env, deps.freeHosts);
  await startGate(deps, { ...gate, port, target: targetOf(parsed.definition) }, hosts);
}

async function raise(deps: LocalEnvDeps, request: LocalEnvRequest, definition: LocalEnvDefinition, progress: Progress): Promise<LocalEnvStarted> {
  const env = localEnvName.parse(request.env);
  await checkMemory(deps, definition);
  await checkSpace(deps, env, definition, request.source);
  const prepared = await prepareImages(deps, request, definition);
  progress.replaced = true;
  await removeContainers(deps.docker, env);
  if (request.dropCaches === true) await removeLabeled(deps.docker, env, ["volume", "ls"], ["volume", "rm"], "cache");
  const gatePort = await ensureGatePort(deps.docker, env, deps.freeHosts);
  for (const service of prepared) await prepareVolumes(deps, request, definition, service);
  progress.copied = request.source !== null;
  const key = newTokenSecret();
  try {
    await startServices(deps, env, definition, prepared);
    await startGate(deps, { env, port: gatePort.port, key, target: targetOf(definition), tailnetHost: request.tailnetHost ?? null }, gatePort.hosts);
  } catch (error) {
    // 起きかけのものにメモリを持たせ続けない。元の失敗を伝えるため、ここの失敗は投げない
    await removeContainers(deps.docker, env).catch(() => undefined);
    throw error;
  }
  return { ok: true, url: localEnvUrl(env, gatePort.port), gateKey: key };
}

/**
 * 検証環境を立てる。動いていれば、新しい中身で起こし直す。データ・`caches`・受付のポートは前のものを使う。
 * 環境定義・メモリ・空き・イメージの検査に外れたら、今動いているものに触れずに理由を返す。同じ検証環境の操作は、呼ぶ側が 1 つずつ行う
 */
export async function startLocalEnv(deps: LocalEnvDeps, request: LocalEnvRequest): Promise<LocalEnvStart> {
  const parsed = parseLocalEnvDefinition(request.definition);
  const progress: Progress = { replaced: false, copied: false };
  if (!parsed.ok) return { ok: false, code: "definition", details: parsed.violations.map(violationText), ...progress };
  try {
    return await raise(deps, request, parsed.definition, progress);
  } catch (error) {
    if (error instanceof LocalEnvFailure) return { ok: false, code: error.code, details: error.details, ...progress, ...(error.capacity === undefined ? {} : { capacity: error.capacity }), ...(error instanceof StorageShort ? { shortageMb: error.shortageMb } : {}) };
    throw error;
  }
}
