import { type Reading, readingOf } from "@nd-factory/core/reading";
import { readBuilds } from "../build-cache.ts";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { usedImageIds } from "./cleanup.ts";
import { checked, linesOf, LOCAL_ENV_LABEL, LocalEnvFailure } from "./containers.ts";
import { builtFor } from "./images.ts";
import { readLedgerImages } from "./ledger.ts";
import { readLocalEnvRecordsOrThrow } from "./records.ts";
import { cacheOwnerOf, type DockerUsage, usageOf } from "./usage.ts";

// PC のストレージの内訳に出す、検証環境ごとの量（docs/nd-factory/local-environment.md の「ストレージ」）。
// Docker に付けたラベルから読む。ラベルを持たない取ってきたイメージだけは、台帳と覚え書きから見分ける

/** 作り直せるもの。ほかの種類は、消すと戻らないデータとみる */
const REBUILDABLE_KINDS: ReadonlySet<string> = new Set(["cache", "code", "layer"]);

type EnvBytes = { readonly env: string; readonly bytes: number };

type Run = (args: readonly string[], timeoutMs?: number) => ReturnType<CommandRunner>;

/** 組み立てたイメージ。取ってきたイメージはラベルを持たないので、`pulledBytes` が数える */
async function imageBytes(run: Run, { images }: DockerUsage): Promise<EnvBytes[]> {
  const ids = new Set(linesOf(checked(await run(["image", "ls", "--all", "--no-trunc", "--quiet", "--filter", `label=${LOCAL_ENV_LABEL}`]), "docker_failed")));
  if (ids.size === 0) return [];
  const inspected = checked(await run(["image", "inspect", "--format", `{{.Id}} {{index .Config.Labels "${LOCAL_ENV_LABEL}"}}`, ...ids]), "docker_failed");
  return linesOf(inspected).map((line) => {
    const [id, env] = line.split(" ") as [string, string];
    return { env, bytes: images.get(id)?.unique ?? 0 };
  });
}

/** 取ってきたイメージ。使う検証環境のすべてに入れる。台帳が無ければ null。組み立てたイメージは `imageBytes` が数えるので除く */
async function pulledBytes(dir: string, { images }: DockerUsage): Promise<EnvBytes[] | null> {
  const listed = await readLedgerImages(dir);
  if (listed === null) return null;
  const pulled = listed.filter(({ ref }) => builtFor(ref) === null);
  return (await readLocalEnvRecordsOrThrow(dir)).flatMap((record) =>
    [...usedImageIds(record, pulled)].flatMap((id) => {
      const image = images.get(id);
      return image === undefined ? [] : [{ env: record.name, bytes: image.unique }];
    }),
  );
}

/** 検証環境の組み立てが作ったビルドキャッシュ */
async function cacheBytes(run: Run, { cache }: DockerUsage): Promise<EnvBytes[]> {
  const builds = await readBuilds(run);
  if ("failed" in builds) throw new LocalEnvFailure("docker_failed", ["docker buildx history"]);
  const ownerOf = cacheOwnerOf(builds);
  return cache.flatMap(({ createdAt, bytes }) => {
    const env = ownerOf(createdAt);
    return env === undefined ? [] : [{ env, bytes }];
  });
}

/** 検証環境ごとの量。`unreadable` は読めなかった所の失敗で、空でなければ `items` は全部ではない */
export type LocalEnvBytes = { readonly items: readonly (readonly [name: string, bytes: number])[]; readonly unreadable: readonly unknown[] };

/** 検証環境ごとの、データと作り直せるもの。`verboseDf` は `docker system df --verbose` の JSON、`dir` は状態ディレクトリ。読めない所があっても、読めた分は返す */
export async function localEnvBytes(docker: CommandRunner, verboseDf: string, dir: string): Promise<LocalEnvBytes> {
  const run: Run = async (args, timeoutMs = SHORT_MS) => await docker(args, { timeoutMs });
  const usage = await readingOf(async () => usageOf(verboseDf));
  if (usage.kind !== "found") return { items: [], unreadable: errorsOf([usage]) };
  const images = await readingOf(async () => await imageBytes(run, usage.value));
  // 組み立てたイメージはキャッシュより長く残るので、イメージが無ければ履歴も読まない
  const caches = images.kind === "found" && images.value.length > 0 ? [await readingOf(async () => await cacheBytes(run, usage.value))] : [];
  const readings = [images, ...caches, await readingOf(async () => await pulledBytes(dir, usage.value))];
  return {
    items: [
      ...usage.value.parts.map(({ env, kind, bytes }) => [`local_env:${env}:${REBUILDABLE_KINDS.has(kind) ? "rebuildable" : "data"}`, bytes] as const),
      ...readings.flatMap((reading) => (reading.kind === "found" ? reading.value : [])).map(({ env, bytes }) => [`local_env:${env}:rebuildable`, bytes] as const),
    ],
    unreadable: errorsOf(readings),
  };
}

const errorsOf = (readings: readonly Reading<unknown>[]): unknown[] => readings.flatMap((reading) => (reading.kind === "unreadable" ? [reading.error] : []));
