import { releaseManifestKey, RELEASES_PREFIX, STEPPING_STONE_KEY } from "@nd-factory/contracts/release-files";
import { steppingStoneSchema, SUPERSEDED_WEB_FILES_KEY, type SupersededWebFiles, supersededWebFilesSchema, WEB_FILE_RETENTION_DAYS, WEB_FILES_KEY, webFilesSchema } from "@nd-factory/contracts/web-files";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import { releaseManifestFiles, runtimeReleaseFiles } from "./released.ts";

// フロントの置き場から、次の版に置き換わって残す期間を過ぎたファイルを消す（docs/nd-factory/detail/app-stack.md の
// 「フロントの古い版のファイルを消す」）。置いた日では決めない。長く変わらない今の版のファイルまで消えるためである

const RETENTION_MS = WEB_FILE_RETENTION_DAYS * 86_400_000;

export type StoredFile = { readonly key: string; readonly modifiedMs: number };

export type WebFileStore = {
  readonly list: () => Promise<readonly StoredFile[]>;
  /** 無ければ null */
  readonly readJson: (key: string) => Promise<unknown>;
  /** 無ければ null */
  readonly readText: (key: string) => Promise<string | null>;
  readonly writeJson: (key: string, value: unknown) => Promise<void>;
  /** 消せないものがあれば投げる */
  readonly remove: (keys: readonly string[]) => Promise<void>;
};

/** いま配っているもの。runtimeRelease は踏み台の版（<版>,<マニフェスト>）、channelDev は dev のチャンネルが指す通し番号。無ければ空の文字列 */
export type Released = { readonly runtimeRelease: string; readonly channelDev: string };

// 配っているマニフェストが指す配布物。中身の変わらない nd ランタイムは前の版を引き継ぐので、今の版のファイルとは限らない。
// 読めなければ投げる。無いものとみなすと、PC が取る配布物を消す
async function releasedFiles(store: WebFileStore, { runtimeRelease, channelDev }: Released): Promise<string[]> {
  const files = runtimeRelease === "" ? [] : [...runtimeReleaseFiles(runtimeRelease.split(",")[1] ?? "")];
  if (channelDev === "") return files;
  const jws = await store.readText(releaseManifestKey(Number(channelDev)));
  if (jws === null) throw new Error(`指し先の Release Manifest（通し番号 ${channelDev}）が無い`);
  return [...files, ...releaseManifestFiles(jws)];
}

/** 今の版の一覧か、配っているマニフェストを読めなければ投げ、何も消さない。途中で落ちても、次の回が同じ所から続ける */
export async function purgeWebFiles({ store, released, clock, log }: { store: WebFileStore; released: Released; clock: Clock; log: Logger }): Promise<void> {
  const stored = await store.list();
  const known = supersededWebFilesSchema.parse((await store.readJson(SUPERSEDED_WEB_FILES_KEY)) ?? {});
  // 踏み台の版は、置き換わっても残す。長く止まっていた PC が、これを通って今の版へ上がるためである
  const steppingStone = steppingStoneSchema.nullable().parse(await store.readJson(STEPPING_STONE_KEY));
  const current = new Set([...webFilesSchema.parse(await store.readJson(WEB_FILES_KEY)).files, SUPERSEDED_WEB_FILES_KEY, STEPPING_STONE_KEY, ...(steppingStone?.files ?? []), ...(await releasedFiles(store, released))]);
  const nowMs = clock.epochMs();
  const superseded: SupersededWebFiles = {};
  const expired: string[] = [];
  for (const { key, modifiedMs } of stored) {
    // Release Manifest と通し番号を取った印は、置き換わるものでない。消すと、最後の通し番号が分からなくなる
    if (current.has(key) || key.startsWith(RELEASES_PREFIX)) continue;
    // 置き直されたファイル（前の版への戻しなど）は、置いた時刻から数え直す
    const sinceMs = Math.max(known[key] ?? nowMs, modifiedMs);
    if (nowMs - sinceMs >= RETENTION_MS) expired.push(key);
    else superseded[key] = sinceMs;
  }
  await store.remove(expired);
  await store.writeJson(SUPERSEDED_WEB_FILES_KEY, superseded);
  log.info("web_files_purged", { stored: stored.length, superseded: Object.keys(superseded).length, removed: expired.length });
}
