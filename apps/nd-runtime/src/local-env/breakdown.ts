import { readBuilds } from "../build-cache.ts";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { checked, linesOf, LOCAL_ENV_LABEL, LocalEnvFailure } from "./containers.ts";
import { cacheOwnerOf, type DockerUsage, usageOf } from "./usage.ts";

// PC のストレージの内訳に出す、検証環境ごとの量（docs/nd-factory/local-environment.md の「ストレージ」）。
// Docker に付けたラベルだけから読み、覚え書きと台帳には頼らない

/** 作り直せるもの。ほかの種類は、消すと戻らないデータとみる */
const REBUILDABLE_KINDS: ReadonlySet<string> = new Set(["cache", "code", "layer"]);

type EnvBytes = { readonly env: string; readonly bytes: number };

/** 組み立てたイメージと、その組み立てが作ったビルドキャッシュ。取ってきたイメージはラベルを持たないので入らない */
async function builtBytes(docker: CommandRunner, { images, cache }: DockerUsage): Promise<EnvBytes[]> {
  const run = async (args: readonly string[], timeoutMs = SHORT_MS) => await docker(args, { timeoutMs });
  const ids = new Set(linesOf(checked(await run(["image", "ls", "--all", "--no-trunc", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}`]), "docker_failed")));
  // 組み立てたイメージはキャッシュより長く残るので、無ければ履歴も読まない
  if (ids.size === 0) return [];
  const inspected = checked(await run(["image", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${LOCAL_ENV_LABEL}"}}`, ...ids]), "docker_failed");
  const imageBytes = linesOf(inspected).map((line) => {
    const [id, env] = line.split(" ") as [string, string];
    return { env, bytes: images.get(id)?.unique ?? 0 };
  });
  const builds = await readBuilds(run);
  if ("failed" in builds) return imageBytes;
  const ownerOf = cacheOwnerOf(builds);
  return [
    ...imageBytes,
    ...cache.flatMap(({ createdAt, bytes }) => {
      const env = ownerOf(createdAt);
      return env === undefined ? [] : [{ env, bytes }];
    }),
  ];
}

/** 検証環境ごとの、データと作り直せるもの。`verboseDf` は `docker system df --verbose` の JSON。読めないものは数えない */
export async function localEnvBytes(docker: CommandRunner, verboseDf: string): Promise<(readonly [name: string, bytes: number])[]> {
  try {
    const usage = usageOf(verboseDf);
    const built = await builtBytes(docker, usage).catch(() => []);
    return [
      ...usage.parts.map(({ env, kind, bytes }) => [`local_env:${env}:${REBUILDABLE_KINDS.has(kind) ? "rebuildable" : "data"}`, bytes] as const),
      ...built.map(({ env, bytes }) => [`local_env:${env}:rebuildable`, bytes] as const),
    ];
  } catch (error) {
    if (error instanceof LocalEnvFailure) return [];
    throw error;
  }
}
