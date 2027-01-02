import type { LocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import type { StorageStage } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import type { CommandRunner } from "../command.ts";
import { SHORT_MS } from "../session-containers.ts";
import { floorsOf, RECOVER_MARGIN_BYTES } from "../storage.ts";
import { type CodeSource, codeBytes } from "./code.ts";
import { LocalEnvFailure, StorageShort } from "./containers.ts";
import { builtFor, imageId, imageRefs } from "./images.ts";

// 始める前の空きの確認（docs/nd-factory/local-environment.md の「ストレージ」）。使う見込みの量を空きと比べ、足りなければ始めない

/** PC 本体の空きと段階 */
export type DiskSpace = {
  readonly stage: () => StorageStage | null;
  /** 今の空きを測る。測れなければ null */
  readonly measure: () => Promise<{ readonly freeBytes: number; readonly totalBytes: number } | null>;
};

const GB = 1_000_000_000;
/** 圧縮した大きさに対する、使う量の見込み */
const UNPACKED_RATIO = 5;
/** レジストリから大きさを読めないイメージの、使う量の見込み。測った中で最も大きい node:24（3.3 GB）より多めにする */
const UNKNOWN_IMAGE_BYTES = 5 * GB;
const BUILD_BYTES = 2 * GB;
/** データと `caches` の増える分 */
const GROWTH_BYTES = GB;

const layered = z.object({ layers: z.array(z.object({ digest: z.string(), size: z.number() })) });
const indexed = z.object({ manifests: z.array(z.object({ digest: z.string(), platform: z.object({ os: z.string(), architecture: z.string() }).optional() })) });

/** レジストリの一覧を読む。取るわけではない。読めなければ null（取れるかどうかは、取るときに分かる） */
async function readManifest(docker: CommandRunner, image: string): Promise<unknown> {
  const found = await docker(["manifest", "inspect", image], { timeoutMs: SHORT_MS }).catch(() => null);
  if (found?.code !== 0) return null;
  try {
    return JSON.parse(found.stdout);
  } catch {
    return null;
  }
}

/** まだ無いイメージの層の、圧縮した大きさ。読めなければ null */
async function layersOf(docker: CommandRunner, image: string, platform: string): Promise<z.infer<typeof layered>["layers"] | null> {
  let found = await readManifest(docker, image);
  const index = indexed.safeParse(found);
  if (index.success) {
    const own = index.data.manifests.find((entry) => `${entry.platform?.os}/${entry.platform?.architecture}` === platform);
    const repository = image.replace(/@.*$/, "").replace(/:[^/:]*$/, "");
    found = own === undefined ? null : await readManifest(docker, `${repository}@${own.digest}`);
  }
  const manifest = layered.safeParse(found);
  return manifest.success ? manifest.data.layers : null;
}

/** まだ無いイメージを取ると使う見込みの量。同じ層は 1 回だけ数える */
async function pullBytes(docker: CommandRunner, images: readonly string[]): Promise<number> {
  const present = await Promise.all(images.map(async (image) => (await imageId(docker, image)) !== null));
  const missing = images.filter((_, index) => !present[index]);
  if (missing.length === 0) return 0;
  const platform = (await docker(["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"], { timeoutMs: SHORT_MS })).stdout.trim();
  const found = await Promise.all(missing.map(async (image) => await layersOf(docker, image, platform)));
  const layers = new Map(found.flatMap((list) => list ?? []).map(({ digest, size }) => [digest, size]));
  return [...layers.values()].reduce((sum, size) => sum + size, 0) * UNPACKED_RATIO + found.filter((list) => list === null).length * UNKNOWN_IMAGE_BYTES;
}

/** 起こすと使う見込みの量 */
async function neededBytes(docker: CommandRunner, env: string, { services }: LocalEnvDefinition, source: CodeSource | null): Promise<number> {
  const all = Object.values(services);
  const builds = source !== null && all.some(({ dockerfile }) => dockerfile !== undefined);
  const copies = source !== null && all.some(({ code }) => code !== undefined);
  const pulled = await pullBytes(
    docker,
    imageRefs(env, services).filter((ref) => builtFor(ref) === null),
  );
  return pulled + (builds ? BUILD_BYTES : 0) + (copies ? await codeBytes(docker, source) : 0) + GROWTH_BYTES;
}

/**
 * 見込みを使った後に、段階の「停止」の下限を残せなければ投げる。段階が「停止」の間は、始めてもすぐ止まるので、空きが足りていても storage_recovering を投げて待たせる。
 * 空きを測れなければ、足りないとは言えないので通す
 */
export async function checkSpace({ docker, space }: { readonly docker: CommandRunner; readonly space: DiskSpace }, env: string, definition: LocalEnvDefinition, source: CodeSource | null): Promise<void> {
  const needed = await neededBytes(docker, env, definition, source);
  const measured = await space.measure();
  const isStopped = space.stage() === "stop";
  const floor = measured === null ? 0 : floorsOf(measured.totalBytes).stop + (isStopped ? RECOVER_MARGIN_BYTES : 0);
  const short = measured === null ? 0 : needed + floor - measured.freeBytes;
  if (measured !== null && short > 0) {
    // 今の値は、始めた後に使っている見込みの量。切り上げと切り捨てで、上限を超えて見えるようにする
    const now = Math.ceil(((measured.totalBytes - measured.freeBytes + needed) / GB) * 10) / 10;
    const limit = Math.floor((Math.max(0, measured.totalBytes - floor) / GB) * 10) / 10;
    throw new StorageShort(Math.ceil(short / 1_000_000), { now, limit, unit: "GB", reduce: "remove" });
  }
  if (isStopped) throw new LocalEnvFailure("storage_recovering", []);
}
