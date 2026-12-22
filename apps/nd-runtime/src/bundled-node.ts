import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Io } from "./io.ts";
import { isErrno } from "./state.ts";

// 同梱の Node.js（docs/nd-factory/runtime-split.md の「Node.js の同梱」。#1718）。nd ランタイムは PC の Node.js でなく、
// 状態ディレクトリの `node/<版>/` に置いた、決まった版の公式の Node.js で動く。常駐サービスは `node/current` を通して指すので、
// 版を替えるときは `current` のリンクだけを替え、常駐サービスの設定を書き直さない。
// 取得の元（nodejs.org）は信じず、束ねたときに入れた SHA-256 だけを信じる。この SHA-256 は配布物の中にあるので、配布キーが署名した
// マニフェストの SHA-256 で一緒に守られる

/** 公式の配布物の OS と CPU の名前（`node-v<版>-<名前>.tar.gz`）。WSL2 は Linux のものを使う */
export const NODE_PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
export type NodePlatform = (typeof NODE_PLATFORMS)[number];
/** 同梱する Node.js の版と、OS と CPU ごとの配布物の SHA-256 と、同じ版の公式のイメージ（nd ランタイムのコンテナ。要約値で固定する） */
export type NodeDist = { version: string; sha256: Readonly<Record<NodePlatform, string>>; image: string };

/** 束ねるとき（scripts/bundle.ts）に、`.node-version` の版と公式の SHASUMS256.txt から入れる。束ねていないテストでは無い */
declare const __ND_NODE_DIST__: NodeDist | undefined;
export const NODE_DIST: NodeDist | null = typeof __ND_NODE_DIST__ === "undefined" ? null : __ND_NODE_DIST__;

/** 取得の元。`ND_NODE_MIRROR` で替えられる（SHA-256 で確かめるので、元を替えても守りは変わらない） */
export const NODE_DIST_ORIGIN = "https://nodejs.org/dist";
const NODE_DIR = "node";
const CURRENT = "current";
const DOWNLOAD_TIMEOUT_MS = 300_000;
const DOWNLOAD_MAX_BYTES = 256 * 1024 * 1024;

export const nodeArchiveName = (version: string, platform: NodePlatform): string => `node-v${version}-${platform}.tar.gz`;

/** この PC の OS と CPU に合う配布物の名前。対応しない組なら null */
export function nodePlatformOf(platform: NodeJS.Platform, arch: string): NodePlatform | null {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
  if (cpu === null || (platform !== "darwin" && platform !== "linux")) return null;
  return `${platform}-${cpu}`;
}

/** 常駐サービスと `bin/nd-runtime` が使う Node.js のパス。版が替わっても変わらない */
export const bundledNodePath = (stateDir: string): string => join(stateDir, NODE_DIR, CURRENT, "bin", "node");

/** 同梱の Node.js が置いてあるか */
export async function hasBundledNode(stateDir: string): Promise<boolean> {
  return (await lstat(bundledNodePath(stateDir)).catch(() => null)) !== null;
}

/** `current` が指している版。無ければ null */
async function currentNodeVersion(stateDir: string): Promise<string | null> {
  return await readlink(join(stateDir, NODE_DIR, CURRENT)).catch(() => null);
}

/** 配布物の中身の出どころ。setup は nd-setup.sh が取って確かめたファイルを、更新は取得の元を使う */
export type NodeSource = { archive: string } | { fetch: typeof fetch; origin: string };

export type NodeInstallResult = { ok: true } | { ok: false; reason: "unsupported" | "fetch_failed" | "digest_mismatch" | "start_failed" };

async function download(url: string, doFetch: typeof fetch): Promise<Buffer> {
  const response = await doFetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || response.body === null) throw new Error(`状態 ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > DOWNLOAD_MAX_BYTES) throw new Error("配布物が大きすぎる");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * `dist` の版を `node/<版>/` に置き、`--version` で動くことを確かめる。`current` はまだ替えない。
 * 置いてあって動けば取り直さない。失敗したら途中のものを消して理由を返す
 */
export async function installBundledNode(stateDir: string, dist: NodeDist, platform: NodePlatform, source: NodeSource, io: Pick<Io, "exec">): Promise<NodeInstallResult> {
  const root = join(stateDir, NODE_DIR);
  const target = join(root, dist.version);
  if (await runs(join(target, "bin", "node"), dist.version, io)) return { ok: true };
  let content: Buffer;
  try {
    content = "archive" in source ? await readFile(source.archive) : await download(`${source.origin}/v${dist.version}/${nodeArchiveName(dist.version, platform)}`, source.fetch);
  } catch {
    return { ok: false, reason: "fetch_failed" };
  }
  if (createHash("sha256").update(content).digest("hex") !== dist.sha256[platform]) return { ok: false, reason: "digest_mismatch" };
  const partial = join(root, `.${dist.version}.partial`);
  const archive = join(root, `.${dist.version}.tar.gz`);
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { mode: 0o700 });
    await writeFile(archive, content, { mode: 0o600 });
    const extracted = await io.exec("tar", ["-xzf", archive, "-C", partial, "--strip-components", "1"]);
    if (extracted.code !== 0 || !(await runs(join(partial, "bin", "node"), dist.version, io))) return { ok: false, reason: "start_failed" };
    await rm(target, { recursive: true, force: true });
    await rename(partial, target);
    return { ok: true };
  } finally {
    await rm(partial, { recursive: true, force: true });
    await rm(archive, { force: true });
  }
}

/** `node --version` が `v<版>` を返すか */
async function runs(nodePath: string, version: string, io: Pick<Io, "exec">): Promise<boolean> {
  try {
    const result = await io.exec(nodePath, ["--version"]);
    return result.code === 0 && result.output.trim() === `v${version}`;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "EACCES")) return false;
    throw error;
  }
}

/**
 * `current` を `version` へ替え、今の版と 1 つ前の版のほかを消す。替える前に指していた版を返す（無ければ null）。
 * リンクは別の名前で作ってから置き換えるので、途中で止まっても `current` が無くなる時はない
 */
export async function switchBundledNode(stateDir: string, version: string): Promise<string | null> {
  const root = join(stateDir, NODE_DIR);
  const before = await currentNodeVersion(stateDir);
  const next = join(root, `.${CURRENT}.next`);
  await rm(next, { force: true });
  await symlink(version, next);
  await rename(next, join(root, CURRENT));
  const keep = new Set([CURRENT, version, ...(before === null ? [] : [before])]);
  for (const name of await readdir(root).catch(() => [])) {
    if (!keep.has(name) && !name.startsWith(".")) await rm(join(root, name), { recursive: true, force: true });
  }
  return before;
}

/** 利用者が打つコマンドの入口（`bin/nd-runtime`）の中身。同梱の Node.js で状態ディレクトリの nd-runtime.mjs を起こす */
export function launcherScript(stateDir: string, runtimeFile: string): string {
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\n# nd ランタイムのコマンドの入口。PC の Node.js でなく、同梱の Node.js で動かす\nexec ${quote(bundledNodePath(stateDir))} ${quote(join(stateDir, runtimeFile))} "$@"\n`;
}

/** `bin/nd-runtime` の置き場 */
export const launcherPath = (stateDir: string): string => join(stateDir, "bin", "nd-runtime");

