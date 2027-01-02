import type { Capacity } from "@nd-factory/contracts/capacity";
import type { LocalEnvService } from "@nd-factory/contracts/local-env-definition";
import type { CommandResult, CommandRunner } from "../command.ts";
import { maskLines, SHORT_MS, textOf } from "../session-containers.ts";

// ローカル検証環境のコンテナ・ボリューム・ネットワークの名前と、`docker` の引数（docs/nd-factory/local-environment.md の「守り」）。
// 守りの引数はここで決め、環境定義からは変えられない

/** 検証環境の名前を持つラベル。検証環境の資源は、どれもこのラベルで選ぶ */
export const LOCAL_ENV_LABEL = "dev.nd-factory.local-env";
/** ボリュームの種類のラベル。data は残すデータ、cache は作り直せるもの、code はコードの写し */
export const KIND_LABEL = `${LOCAL_ENV_LABEL}.kind`;
/** 権限を戻してよいイメージ。初めに root で持ち主を替え、利用者を切り替えて動く DB の公式のイメージだけにする */
const RESTORED_IMAGES: ReadonlySet<string> = new Set(["postgres", "mysql", "mariadb", "mongo", "redis", "valkey/valkey"]);
/** 戻す権限。KILL は、`--init` が利用者を切り替えた後の DB へ止める合図を渡すために要る。無いと DB が片付けをせずに落ちる */
const RESTORED_CAPS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"] as const;

/** 立てられない理由。フロントの文は、コードから出し分ける */
export const LOCAL_ENV_FAILURE_CODES = [
  "definition",
  "undeclared_volume",
  "dockerfile",
  "image_failed",
  "copy_failed",
  "code_too_large",
  "port_taken",
  "start_failed",
  /** メモリの合計が上限を超える */
  "memory_limit",
  /** 同時に動かせる数を超える。details は動いている検証環境の名前 */
  "too_many",
  /** イメージの合計が上限を超える */
  "images_too_large",
  /** 空きが、使う見込みの量に足りない */
  "storage_short",
  /** 空きは足りたが、ストレージの段階がまだ「停止」で、戻るのを待つ */
  "storage_recovering",
  /** 写したコードが無く、写す元も渡されていない */
  "code_missing",
  /** Docker から状態を読めないか、止める・消す操作に失敗した */
  "docker_failed",
  /** 張った Tailscale の `serve` を外せない */
  "serve_left",
] as const;
export type LocalEnvFailureCode = (typeof LOCAL_ENV_FAILURE_CODES)[number];
export class LocalEnvFailure extends Error {
  readonly code: LocalEnvFailureCode;
  /** 人と AI が直すための材料。秘密の形は伏せてある */
  readonly details: readonly string[];
  /** 待っても通らない上限で断ったときの、今の値・上限・減らし方 */
  readonly capacity: Capacity | undefined;
  constructor(code: LocalEnvFailureCode, details: readonly string[], capacity?: Capacity) {
    super(code);
    this.code = code;
    this.details = details.map(maskLines);
    this.capacity = capacity;
  }
}

/** PC の空きが、使う見込みの量に足りない。`shortageMb` は足りない量 */
export class StorageShort extends LocalEnvFailure {
  readonly shortageMb: number;
  constructor(shortageMb: number, capacity: Capacity) {
    super("storage_short", [`あと ${(shortageMb / 1000).toFixed(1)} GB`], capacity);
    this.shortageMb = shortageMb;
  }
}

/** 失敗したら、出力の末尾を添えて `code` で投げる */
export function checked(result: CommandResult, code: LocalEnvFailureCode): CommandResult {
  if (result.code !== 0) throw new LocalEnvFailure(code, [textOf(result)]);
  return result;
}

/** 区切りの `_` は、検証環境とサービスの名前に使えないので、別の組の名前と重ならない */
const PREFIX = "nd-env_";
export const localEnvNetwork = (env: string): string => `${PREFIX}${env}`;
export const gateContainer = (env: string): string => `${PREFIX}${env}`;
export const serviceContainer = (env: string, service: string): string => `${PREFIX}${env}_${service}`;

export type ServiceVolume = { readonly name: string; readonly path: string; readonly kind: "data" | "cache" | "code" };
/** サービスが使うボリューム。コードの写しは先に置き、その中の `caches` が上に重なる */
export function serviceVolumes(env: string, service: string, { code, volumes, caches }: LocalEnvService): readonly ServiceVolume[] {
  const base = serviceContainer(env, service);
  const named = (kind: "data" | "cache", entries: Readonly<Record<string, string>>) => Object.entries(entries).map(([key, path]) => ({ name: `${base}_${kind}_${key}`, path, kind }));
  return [...(code === undefined ? [] : [{ name: `${base}_code`, path: code, kind: "code" as const }]), ...named("data", volumes), ...named("cache", caches)];
}

export const envLabel = (env: string): string[] => ["--label", `${LOCAL_ENV_LABEL}=${env}`];
export const volumeCreateArgs = (env: string, { name, kind }: ServiceVolume): string[] => ["volume", "create", ...envLabel(env), "--label", `${KIND_LABEL}=${kind}`, name];

/** どのコンテナにも付ける守り。メモリは、スワップで上限を超えさせない */
export const guardArgs = (memoryMb: number, pids: number): string[] => [
  "--init",
  ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges"],
  ...["--pids-limit", String(pids), "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`],
];
/** 動かし続けるコンテナに付ける守り。落ちたら 5 回まで起こし直し、Docker の再起動では起こさない */
export const longRunArgs = (memoryMb: number, pids: number): string[] => [
  "--detach",
  ...guardArgs(memoryMb, pids),
  ...["--restart", "on-failure:5", "--log-driver", "local", "--log-opt", "max-size=10m", "--log-opt", "max-file=3"],
];

/** 公式のイメージの名前。Docker Hub の `library` と、AWS の公開の置き場にある同じものを 1 つの名前にする */
function officialName(image: string): string {
  const repository = image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
  return repository.replace(/^(?:docker\.io\/|public\.ecr\.aws\/docker\/)/, "").replace(/^library\//, "");
}
const restoredCaps = ({ image }: LocalEnvService): string[] => (image !== undefined && RESTORED_IMAGES.has(officialName(image)) ? RESTORED_CAPS.flatMap((cap) => ["--cap-add", cap]) : []);

/** サービスを起こす `docker run` の引数。ポートは出さない。`image` は、組み立てたものならそのタグ */
export function serviceRunArgs(env: string, service: string, definition: LocalEnvService, image: string): string[] {
  return [
    ...["run", ...longRunArgs(definition.memory_mb, 1024), ...restoredCaps(definition)],
    ...["--name", serviceContainer(env, service), ...envLabel(env), "--network", localEnvNetwork(env), "--network-alias", service],
    // `--mount` は、パスの中の `,` で項目を足せるので使わない
    ...serviceVolumes(env, service, definition).flatMap(({ name, path }) => ["--volume", `${name}:${path}`]),
    ...Object.entries(definition.env).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
    ...(definition.code === undefined ? [] : ["--workdir", definition.code]),
    image,
    ...(definition.command ?? []),
  ];
}

/** 出力の空でない行 */
export const linesOf = ({ stdout }: CommandResult): string[] => stdout.split("\n").filter((line) => line !== "");

/** 検証環境のラベルを持つ資源を並べて消し、消した数を返す。`kind` を渡せば、その種類のボリュームだけにする */
export async function removeLabeled(docker: CommandRunner, env: string, list: readonly string[], remove: readonly string[], kind?: "cache" | "code"): Promise<number> {
  const filters = [`label=${LOCAL_ENV_LABEL}=${env}`, ...(kind === undefined ? [] : [`label=${KIND_LABEL}=${kind}`])];
  const found = new Set(linesOf(checked(await docker([...list, "--quiet", ...filters.flatMap((filter) => ["--filter", filter])], { timeoutMs: SHORT_MS }), "docker_failed")));
  if (found.size > 0) checked(await docker([...remove, ...found], { timeoutMs: SHORT_MS }), "docker_failed");
  return found.size;
}

/** 検証環境のコンテナの ID。止まっているものも含む */
export const containerIds = async (docker: CommandRunner, env: string): Promise<string[]> =>
  linesOf(checked(await docker(["ps", "--all", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}=${env}`], { timeoutMs: SHORT_MS }), "docker_failed"));

/** 検証環境のコンテナを、止める合図で終わらせてから消す。ボリュームとネットワークは残す */
export async function removeContainers(docker: CommandRunner, env: string): Promise<void> {
  const ids = await containerIds(docker, env);
  if (ids.length === 0) return;
  checked(await docker(["stop", ...ids], { timeoutMs: SHORT_MS }), "docker_failed");
  checked(await docker(["rm", "--force", ...ids], { timeoutMs: SHORT_MS }), "docker_failed");
}
