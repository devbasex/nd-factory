import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type NodeSwitchProblem, nodeSwitchProblem } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { bundledNodePath, hasBundledNode, installBundledNode, launcherPath, launcherScript, NODE_DIST, NODE_DIST_ORIGIN, type NodeDist, type NodePlatform, nodePlatformOf, switchBundledNode } from "./bundled-node.ts";
import { RUNTIME_FILE, serviceFileOf } from "./install.ts";
import type { Io } from "./io.ts";
import { readTextOrNull, writeFileAtomic } from "./state.ts";

// 常駐を同梱の Node.js へ移す（docs/nd-factory/runtime-split.md の「1 段目: 同梱の Node.js へ移る」。#1718）。
// PC の Node.js で動いている常駐は、同梱の Node.js を置いて常駐サービスの設定を書き替える。同梱の Node.js で動いていて版が
// 束ねた版と違えば、新しい版を置いて `current` を替える。どちらも、入れ替えの印に戻し方（この NodeMarker）を残し、
// 起き直した常駐が 5 分のうちに応答を受けなければ、見張りが前の形へ戻す。端末キー・token・状態ディレクトリには触れない

/** 入れ替えの印の、Node.js を替えたときの部分。起き直した常駐が `path` の `version` で動いていれば、移れたとみなす */
export const nodeMarker = z.object({
  path: z.string(),
  version: z.string(),
  /** 替える前に `current` が指していた版。初めて同梱の Node.js を置いたなら null */
  previous: z.string().nullable(),
  /** 書き替えた常駐サービスの設定と、その前の中身の写し。PC の Node.js から移ったときだけある */
  service: z.object({ path: z.string(), backup: z.string() }).optional(),
});
export type NodeMarker = z.infer<typeof nodeMarker>;

/** 今動いている Node.js と、束ねた同梱の版（テストが差し替える） */
export type NodeEnv = { dist: NodeDist | null; arch: string; version: string };
export const RUNNING_NODE: NodeEnv = { dist: NODE_DIST, arch: process.arch, version: process.versions.node };

/** 移れなかった同梱の版と、その理由（1 行ずつ）。同じ版では移り直さず、次の版でやり直す。理由の無い前の形の記録では、理由を知るために 1 回だけやり直す（#2114） */
const FAILED_FILE = "node-switch-failed";
const SERVICE_BACKUP_FILE = "service.previous";

const writeFailed = (dir: string, version: string, problem: NodeSwitchProblem): Promise<void> => writeFileAtomic(join(dir, FAILED_FILE), `${version}\n${problem}\n`, 0o600);

/** 移る先の版と配布物の名前 */
type NodeSwitchTarget = { dist: NodeDist; platform: NodePlatform };

/** 同梱の Node.js へ移る（か、同梱の版を替える）要があれば、移る先（due）。その版で移れなかった記録があれば、移り直さずに理由（problem） */
export async function nodeSwitchState(dir: string, io: Io, env: NodeEnv): Promise<{ due: NodeSwitchTarget | null; problem: NodeSwitchProblem | null }> {
  const none = { due: null, problem: null };
  const platform = nodePlatformOf(io.platform, env.arch);
  // 束ねていない・対応しない OS・状態ディレクトリの写しでなく配布物を直に打った（入れていない）ときは移らない
  if (env.dist === null || platform === null || io.scriptPath !== join(dir, RUNTIME_FILE)) return none;
  if (io.nodePath === bundledNodePath(dir) && env.version === env.dist.version) return none;
  const [failedVersion, reason] = ((await readTextOrNull(join(dir, FAILED_FILE))) ?? "").split("\n");
  const problem = nodeSwitchProblem.safeParse(reason).data;
  if (failedVersion === env.dist.version && problem !== undefined) return { due: null, problem };
  return { due: { dist: env.dist, platform }, problem: null };
}

/** 起き直した常駐が、印の求める Node.js で動いているか */
export const runningOn = (marker: NodeMarker, io: Io, env: NodeEnv): boolean => io.nodePath === marker.path && env.version === marker.version;

/** 同梱の Node.js があるのに、利用者が打つコマンドの入口 `bin/nd-runtime` が無いか古ければ置く。起動の設定には触れない（#3420） */
export async function ensureLauncher(dir: string, io: Pick<Io, "scriptPath">): Promise<void> {
  // 状態ディレクトリの写しでなく配布物を直に打った（入れていない）ときは置かない
  if (io.scriptPath !== join(dir, RUNTIME_FILE) || !(await hasBundledNode(dir))) return;
  const path = launcherPath(dir);
  const content = launcherScript(dir, RUNTIME_FILE);
  if ((await readTextOrNull(path)) === content) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await writeFileAtomic(path, content, 0o700);
}

export type NodeSwitchResult = { ok: true; marker: NodeMarker } | { ok: false; reason: NodeSwitchProblem };

/**
 * 同梱の Node.js を置いて確かめ、`current` を替え、PC の Node.js で動いていれば常駐サービスの設定を書き替える（読み直しは見張りが行う）。
 * 新しい Node.js でこの配布物が `version` を名乗れなければ、何も替えずに理由を返す。
 * 起動の設定を利用者が自分で管理していれば（`own`）、設定は書き替えず、替える先の `current` と `bin/nd-runtime` だけを置く（#2202・#3420）
 */
export async function switchNode(dir: string, io: Io, due: NodeSwitchTarget, doFetch: typeof fetch, version: string, own: boolean): Promise<NodeSwitchResult> {
  const { dist, platform } = due;
  const installed = await installBundledNode(dir, dist, platform, { fetch: doFetch, origin: io.env.ND_NODE_MIRROR ?? NODE_DIST_ORIGIN }, io);
  if (!installed.ok) {
    // 取得の元に届かないときは、次の機会にやり直す。中身が違う・動かない版では、同じ版で移り直さない
    if (installed.reason !== "fetch_failed") await writeFailed(dir, dist.version, installed.reason);
    return installed;
  }
  const trial = await io.exec(join(dir, "node", dist.version, "bin", "node"), [io.scriptPath, "--version"]).catch(() => null);
  if (trial === null || trial.code !== 0 || !trial.output.split("\n").some((line) => line.trim() === version)) {
    await writeFailed(dir, dist.version, "start_failed");
    return { ok: false, reason: "start_failed" };
  }
  const path = bundledNodePath(dir);
  const onBundled = io.nodePath === path;
  if (own && !onBundled) {
    await switchBundledNode(dir, dist.version);
    await ensureLauncher(dir, io);
    return { ok: false, reason: "service_missing" };
  }
  const before = onBundled ? null : await serviceFileOf(io, dir);
  const backup = before === null ? null : await readTextOrNull(before.path);
  // PC の Node.js で動いていて常駐サービスの設定が無い（手で起こした）なら、起こし直す先が無いので移らない
  if (before !== null && backup === null) return { ok: false, reason: "service_missing" };
  if (backup !== null) await writeFileAtomic(join(dir, SERVICE_BACKUP_FILE), backup, 0o600);
  const previous = await switchBundledNode(dir, dist.version);
  if (before === null || backup === null) return { ok: true, marker: { path, version: dist.version, previous } };
  // `current` を置いた後に作り直すと、同梱の Node.js を指し、PC の Node.js の場所を PATH に足さない設定になる
  const after = await serviceFileOf(io, dir);
  await ensureLauncher(dir, io);
  await writeFileAtomic(after.path, after.content, 0o644);
  return { ok: true, marker: { path, version: dist.version, previous, service: { path: after.path, backup: join(dir, SERVICE_BACKUP_FILE) } } };
}

/** 見張りが、移る前の形へ戻す。常駐サービスの設定を写しから戻し、`current` を前の版へ戻し、同じ版で移り直さない印を残す */
export async function rollbackNode(dir: string, marker: NodeMarker): Promise<void> {
  if (marker.service !== undefined) {
    const backup = await readFile(marker.service.backup, "utf8");
    await writeFileAtomic(marker.service.path, backup, 0o644);
  }
  if (marker.previous !== null) await switchBundledNode(dir, marker.previous);
  await writeFailed(dir, marker.version, "rolled_back");
}

/** 移れたら、常駐サービスの設定の写しを消す */
export async function settleNode(dir: string): Promise<void> {
  await rm(join(dir, SERVICE_BACKUP_FILE), { force: true });
}
