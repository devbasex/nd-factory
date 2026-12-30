import type { CommandRunner } from "../command.ts";
import { isMadeOnlyBy, pruneBuildCache, readBuilds } from "../build-cache.ts";
import { SHORT_MS } from "../session-containers.ts";
import type { Book } from "./book.ts";
import { checked, LOCAL_ENV_LABEL, LocalEnvFailure, removeLabeled } from "./containers.ts";
import { builtFor, imageId, imageRefs } from "./images.ts";
import type { Ledger, LedgerImage } from "./ledger.ts";
import { isAtRest, type LocalEnvRecord, servicesOf } from "./records.ts";
import { type CacheRecord, type DockerUsage, imageTotalBytes, readUsage } from "./usage.ts";

// 使っているストレージの測定と、作り直せるものの上限と期限による片付け（docs/nd-factory/local-environment.md の「ストレージ」）。
// データのボリュームと、台帳（ledger.ts）に無いイメージには触れない

const DAY_MS = 24 * 60 * 60_000;
/** 「動かす」だけで取り直せるもの（取ったイメージ・`caches`・ビルドキャッシュ）を、使わなくなってから残す長さ */
const REFETCHED_KEEP_MS = 7 * DAY_MS;
/** セッションから写し直すまで戻らないもの（コードの写しと、それから組み立てたイメージ）を残す長さ。段階が悪くても早めない */
const COPIED_KEEP_MS = 30 * DAY_MS;
const BUILD_CACHE_BYTES_MAX = 5_000_000_000;

export type Cleaned = { readonly removed: number; readonly failed: number };

type CleanerDeps = {
  readonly docker: CommandRunner;
  readonly now: () => number;
  readonly book: Book;
  readonly ledger: Ledger;
  readonly inOrder: <T>(name: string, work: () => Promise<T>) => Promise<T>;
  /** 起こす頼みを受けて、まだ終えていないか */
  readonly isStarting: (name: string) => boolean;
  /** 起こしている途中の検証環境（`except` を除く）が使うイメージか */
  readonly isReserved: (ref: string, except?: string) => boolean;
};

const megabytes = (bytes: number): number => Math.round(bytes / 1_000_000);
const refsOf = (record: LocalEnvRecord): readonly string[] => imageRefs(record.name, servicesOf(record.definition));

/** 検証環境 1 つの、データと作り直せるもの。取る前からあったイメージは数えない */
function measuredOf({ name, definition }: LocalEnvRecord, usage: DockerUsage, ledger: Ledger): Pick<LocalEnvRecord, "storage_mb" | "caches_mb"> {
  const partBytes = (...kinds: readonly string[]): number => usage.parts.filter(({ env, kind }) => env === name && kinds.includes(kind)).reduce((sum, { bytes }) => sum + bytes, 0);
  const refs = new Set(imageRefs(name, servicesOf(definition)));
  const images = imageTotalBytes(usage, new Set(ledger.images().flatMap(({ ref, id }) => (refs.has(ref) ? [id] : []))));
  const owners = ledger.cache();
  const cache = usage.cache.filter(({ id }) => owners.get(id) === name).reduce((sum, { bytes }) => sum + bytes, 0);
  const caches = partBytes("cache", "layer");
  return { storage_mb: { data: megabytes(partBytes("data")), rebuildable: megabytes(images + cache + partBytes("code") + caches) }, caches_mb: megabytes(caches) };
}

/** 消すビルドキャッシュ。`isDue` のものと、残りの合計が上限を超える分を、使っていないものから選ぶ */
export function cacheToDrop(records: readonly CacheRecord[], isDue: (record: CacheRecord) => boolean): readonly string[] {
  // 後のものの土台になっている記録は、後のものが残る間は消せない。土台を使った時刻は、後のものを使った時刻より古くしない
  const usedAt = new Map(records.map(({ id, lastUsedAt }) => [id, lastUsedAt]));
  const newestFirst = [...records].sort((a, b) => b.createdAt - a.createdAt);
  for (const { id, parents } of newestFirst) for (const parent of parents) if (usedAt.has(parent)) usedAt.set(parent, Math.max(usedAt.get(parent)!, usedAt.get(id)!));
  const current = newestFirst.map((record) => ({ ...record, lastUsedAt: usedAt.get(record.id)! }));
  const dropped = new Set(current.filter(isDue).map(({ id }) => id));
  const kept = current.filter(({ id }) => !dropped.has(id));
  let total = kept.reduce((sum, { bytes }) => sum + bytes, 0);
  // 並べ替えは同じ時刻の順を保つので、同じ時刻なら新しく作ったもの（土台でない側）から消える
  for (const { id, bytes } of kept.sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
    if (total <= BUILD_CACHE_BYTES_MAX) break;
    dropped.add(id);
    total -= bytes;
  }
  return [...dropped];
}

export function createEnvCleaner({ docker, now, book: { records, patch }, ledger, inOrder, isStarting, isReserved }: CleanerDeps) {
  const run = async (args: readonly string[], timeoutMs = SHORT_MS) => await docker(args, { timeoutMs });
  const usersOf = (ref: string): readonly LocalEnvRecord[] => [...records.values()].filter((record) => refsOf(record).includes(ref));

  /** 検証環境の組み立てが作ったビルドキャッシュを台帳に足し、もう無いものを外す */
  const learnCache = async ({ cache }: DockerUsage): Promise<void> => {
    const known = ledger.cache();
    const hasBuilds = [...records.values()].some(({ definition }) => Object.values(servicesOf(definition)).some(({ dockerfile }) => dockerfile !== undefined));
    if (known.size === 0 && !hasBuilds) return;
    const builds = await readBuilds(run);
    if ("failed" in builds) throw new LocalEnvFailure("docker_failed", ["docker buildx history"]);
    const envs = new Set(builds.flatMap(({ labels }) => labels.get(LOCAL_ENV_LABEL) ?? []));
    const madeFor = (at: number): string | undefined => [...envs].find((env) => isMadeOnlyBy(builds, ({ labels }) => labels.get(LOCAL_ENV_LABEL) === env, at));
    await ledger.setCache(new Map(cache.flatMap(({ id, createdAt }) => {
      const env = known.get(id) ?? madeFor(createdAt);
      return env === undefined ? [] : [[id, env] as const];
    })));
  };

  /** 使っている量を測って覚える。ビルドキャッシュを見分けられなければ、台帳にある分だけで測り、`failed` に数える */
  const measure = async (): Promise<{ readonly usage: DockerUsage; readonly failed: number }> => {
    const usage = await readUsage(docker);
    const failed = await learnCache(usage).then(
      () => 0,
      () => 1,
    );
    for (const record of [...records.values()]) await patch(record.name, measuredOf(record, usage, ledger));
    return { usage, failed };
  };

  /** 台帳のイメージ 1 つを消し、消した数を返す。`--force` を付けないので、ほかのコンテナが使うものは残る */
  const dropImage = async (image: LedgerImage): Promise<number> => {
    let target = image.ref;
    if ((await imageId(docker, image.ref)) !== image.id) {
      // 名前が別の版を指しているか、もう無い。前の版は、利用者が別の名前を付けていなければ ID で消す
      const tags = (await imageId(docker, image.id)) === null ? null : checked(await run(["image", "inspect", "--format", "{{json .RepoTags}}", image.id]), "docker_failed").stdout.trim();
      if (tags !== "[]" && tags !== "null") {
        await ledger.forgetImage(image);
        return 0;
      }
      target = image.id;
    }
    if ((await run(["image", "rm", target])).code !== 0) return 0;
    await ledger.forgetImage(image);
    return 1;
  };
  const isSuperseded = (image: LedgerImage): boolean => ledger.images().findLast(({ ref }) => ref === image.ref) !== image;
  const isImageDue = (image: LedgerImage, isTight: boolean): boolean => {
    if (isReserved(image.ref)) return false;
    if (isSuperseded(image)) return true;
    const users = usersOf(image.ref);
    if (users.some((record) => !isAtRest(record))) return false;
    const restedMs = now() - Math.max(image.added_at, ...users.map(({ stopped_at }) => stopped_at ?? 0));
    if (builtFor(image.ref) !== null) return users.length === 0 || restedMs >= COPIED_KEEP_MS;
    return isTight || restedMs >= REFETCHED_KEEP_MS;
  };
  const dropImages = async (isDue: (image: LedgerImage) => boolean): Promise<number> => {
    let removed = 0;
    for (const image of ledger.images()) if (isDue(image)) removed += await dropImage(image);
    return removed;
  };

  /** 止まっている検証環境の、`caches` とコードの写しを消す。消したコードは、写し直すまで動かせない */
  const dropVolumes = async (name: string, isTight: boolean): Promise<number> => {
    const record = records.get(name);
    if (record === undefined || !isAtRest(record) || record.stopped_at === null) return 0;
    const restedMs = now() - record.stopped_at;
    const drop = async (kind: "cache" | "code"): Promise<number> => await removeLabeled(docker, name, ["volume", "ls"], ["volume", "rm"], kind);
    const caches = isTight || restedMs >= REFETCHED_KEEP_MS ? await drop("cache") : 0;
    if (restedMs < COPIED_KEEP_MS) return caches;
    // 先に覚える。消した後に終わると、空のコードで起こしてしまう
    if (record.code_at !== null) await patch(name, { code_at: null });
    return caches + (await drop("code"));
  };

  const dropCache = async ({ cache }: DockerUsage, isTight: boolean): Promise<number> => {
    const owners = ledger.cache();
    const isDue = ({ id, lastUsedAt }: CacheRecord): boolean => isTight || !records.has(owners.get(id)!) || now() - lastUsedAt >= REFETCHED_KEEP_MS;
    const ids = cacheToDrop(cache.filter(({ id }) => owners.has(id)), isDue);
    if (ids.length > 0) checked(await pruneBuildCache(run, ids), "docker_failed");
    return ids.length;
  };

  return {
    measure: async (): Promise<void> => void (await measure()),

    /** 新しい版で起きた後に、`refs` のうちどの検証環境も使わなくなったイメージと、前の版を消す。消せなければ、次の片付けに任せる */
    dropReplaced: async (name: string, refs: readonly string[]): Promise<void> => {
      const isDue = (image: LedgerImage): boolean => refs.includes(image.ref) && !isReserved(image.ref, name) && (isSuperseded(image) || usersOf(image.ref).length === 0);
      await dropImages(isDue).catch(() => 0);
    },

    /** 上限か期限を超えた、作り直せるものを消す。`isTight`（段階が「注意」以上）なら、止まっている検証環境の分は期限を待たない。1 つ失敗しても、残りを続ける */
    clean: async (isTight: boolean): Promise<Cleaned> => {
      if (records.size === 0 && ledger.images().length === 0 && ledger.cache().size === 0) return { removed: 0, failed: 0 };
      const first = await measure();
      let { failed } = first;
      let removed = 0;
      const step = async (work: () => Promise<number>): Promise<void> => {
        try {
          removed += await work();
        } catch {
          failed += 1;
        }
      };
      // 起こしている途中のものは、終わるのを待つと片付け全体が止まるので飛ばす
      for (const name of [...records.keys()]) if (!isStarting(name)) await step(async () => await inOrder(name, async () => await dropVolumes(name, isTight)));
      await step(async () => await dropImages((image) => isImageDue(image, isTight)));
      await step(async () => await dropCache(first.usage, isTight));
      if (removed > 0) failed += (await measure()).failed;
      return { removed, failed };
    },
  };
}
