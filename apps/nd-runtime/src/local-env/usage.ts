import { z } from "zod";
import { type Build, isMadeOnlyBy } from "../build-cache.ts";
import type { CommandRunner } from "../command.ts";
import { parseDockerSize } from "../docker-size.ts";
import { START_MS } from "../session-containers.ts";
import { checked, KIND_LABEL, LOCAL_ENV_LABEL, LocalEnvFailure } from "./containers.ts";

// 検証環境が使っているストレージの読み取り（docs/nd-factory/local-environment.md の「ストレージ」）

/** `docker system df` の大きさ。コンテナは `2B (virtual 1GB)` の頭の書き込みの層だけを読む。量の分からない `N/A` は 0 とみる */
const size = z.string().transform((text) => parseDockerSize(text.split(" (")[0]!) ?? 0);
const labels = z.string().transform((text) => new Map(text.split(",").map((pair) => pair.split("=", 2) as [string, string])));
/** `2026-12-30 16:57:29.641106176 +0000 UTC`。読めなければ null */
const time = z.string().transform((text) => {
  const [, date, clock, hours, minutes] = /^(\S+) (\d\d:\d\d:\d\d(?:\.\d{1,3})?)\d* ([+-]\d\d)(\d\d)/.exec(text) ?? [];
  const at = Date.parse(`${date}T${clock}${hours}:${minutes}`);
  return Number.isNaN(at) ? null : at;
});
const verboseDf = z.object({
  Images: z.array(z.object({ ID: z.string(), UniqueSize: size, SharedSize: size })),
  Containers: z.array(z.object({ Labels: labels, Size: size })),
  Volumes: z.array(z.object({ Labels: labels, Size: size })),
  BuildCache: z.array(z.object({ ID: z.string(), Parent: z.string().default(""), Size: size, Shared: z.string(), CreatedAt: time, LastUsedAt: time })),
});

export type CacheRecord = {
  readonly id: string;
  readonly parents: readonly string[];
  /** 消すと空く量。イメージと中身を共有する記録は 0 */
  readonly bytes: number;
  readonly createdAt: number;
  readonly lastUsedAt: number;
};
export type DockerUsage = {
  readonly images: ReadonlyMap<string, { readonly unique: number; readonly shared: number }>;
  /** 検証環境のコンテナの書き込みの層（layer）と、種類ごとのボリューム */
  readonly parts: readonly { readonly env: string; readonly kind: string; readonly bytes: number }[];
  readonly cache: readonly CacheRecord[];
};

/** PC の Docker の内訳を読む。読めなければ投げる */
export async function readUsage(docker: CommandRunner): Promise<DockerUsage> {
  const { stdout } = checked(await docker(["system", "df", "--verbose", "--format", "{{json .}}"], { timeoutMs: START_MS }), "docker_failed");
  return usageOf(stdout);
}

/** `docker system df --verbose` の JSON から、内訳を取り出す。形が違えば投げる */
export function usageOf(stdout: string): DockerUsage {
  const { Images, Containers, Volumes, BuildCache } = parseUsage(stdout);
  const partsOf = (rows: readonly { Labels: ReadonlyMap<string, string>; Size: number }[], kindOf: (labels: ReadonlyMap<string, string>) => string) =>
    rows.flatMap(({ Labels, Size }) => {
      const env = Labels.get(LOCAL_ENV_LABEL);
      return env === undefined ? [] : [{ env, kind: kindOf(Labels), bytes: Size }];
    });
  return {
    images: new Map(Images.map(({ ID, UniqueSize, SharedSize }) => [ID, { unique: UniqueSize, shared: SharedSize }])),
    parts: [...partsOf(Containers, () => "layer"), ...partsOf(Volumes, (found) => found.get(KIND_LABEL) ?? "")],
    // 時刻を読めない記録は、だれの組み立てが作ったか決められないので除く（消さない）
    cache: BuildCache.flatMap(({ ID, Parent, Size, Shared, CreatedAt, LastUsedAt }) =>
      CreatedAt === null ? [] : [{ id: ID, parents: Parent.split(/[\s,]+/).filter((id) => id !== ""), bytes: Shared === "true" ? 0 : Size, createdAt: CreatedAt, lastUsedAt: LastUsedAt ?? CreatedAt }],
    ),
  };
}
function parseUsage(stdout: string): z.infer<typeof verboseDf> {
  try {
    return verboseDf.parse(JSON.parse(stdout));
  } catch {
    throw new LocalEnvFailure("docker_failed", ["docker system df: unreadable"]);
  }
}

/** 作られた時刻から、そのビルドキャッシュを作った検証環境を答える。ほかの組み立てと重なった時刻なら undefined */
export function cacheOwnerOf(builds: readonly Build[]): (at: number) => string | undefined {
  const envs = new Set(builds.flatMap(({ labels }) => labels.get(LOCAL_ENV_LABEL) ?? []));
  return (at) => [...envs].find((env) => isMadeOnlyBy(builds, ({ labels }) => labels.get(LOCAL_ENV_LABEL) === env, at));
}

/** イメージの合計。`docker` は、どのイメージどうしが層を共有するかを出さないので、共有する分は最も大きい 1 つだけを数える（多く見積もって断らない） */
export function imageTotalBytes({ images }: DockerUsage, ids: ReadonlySet<string>): number {
  const found = [...ids].flatMap((id) => images.get(id) ?? []);
  return found.reduce((sum, { unique }) => sum + unique, 0) + Math.max(0, ...found.map(({ shared }) => shared));
}
