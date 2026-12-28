import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandResult } from "./command.ts";

// サイドカーの中の利用者に割り当てる番号の範囲（docs/nd-factory/detail/session-containers.md の「利用者の番号を置き換える Docker」）。
// イメージの既定は 100000 番から 65536 個で、PC の Docker が番号を置き換えていると（rootless か userns-remap）コンテナに無い番号になり、newuidmap が拒まれる

type Run = (args: readonly string[]) => Promise<CommandResult | null>;

/** イメージの既定の範囲が要る番号の数（100000 + 65536） */
const DEFAULT_IDS_END = 165_536;
/** 下の範囲が要る番号の数 */
const NARROW_IDS_END = 65_536;
/** 0〜65535 番に収まる範囲。サイドカーの利用者の 1000 番を除く。中の 0〜65534 番（nobody まで）を使える */
const NARROW_IDS = "rootless:1:999\nrootless:1001:64535\n";
/** 上の範囲で、中の 1000 番に当たる、サイドカーの外側の番号 */
export const NARROW_INNER_USER = "1001";

/** `image` のコンテナの、利用者の番号の範囲を読む `docker` の引数 */
export const idRangeArgs = (image: string): string[] => ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "cat", image, "/proc/self/uid_map"];

/** コンテナの番号が、サイドカーのイメージの既定の範囲に足りないか。`image` の一時のコンテナで読む */
export const needsNarrowIds = async (run: Run, image: string): Promise<boolean> => lacksDefaultIds(await run(idRangeArgs(image)));

/** `idRangeArgs` で読んだ番号が、サイドカーのイメージの既定の範囲に足りないか。読めなければ既定のままにする */
export function lacksDefaultIds(read: CommandResult | null): boolean {
  if (read?.code !== 0) return false;
  // 1 行は「中の始まり・外の始まり・数」
  const ends = [...read.stdout.matchAll(/^\s*(\d+)\s+\d+\s+(\d+)\s*$/gm)].map(([, start, count]) => Number(start) + Number(count));
  const end = Math.max(0, ...ends);
  return end >= NARROW_IDS_END && end < DEFAULT_IDS_END;
}

/** 起こす前のサイドカーに、狭い範囲を置く。置けなかったら、その結果を返す */
export async function placeNarrowIds(run: Run, container: string): Promise<CommandResult | null> {
  const dir = await mkdtemp(join(tmpdir(), "nd-sidecar-ids-"));
  try {
    const file = join(dir, "ids");
    await writeFile(file, NARROW_IDS, { mode: 0o644 });
    const users = await run(["cp", file, `${container}:/etc/subuid`]);
    return users?.code === 0 ? await run(["cp", file, `${container}:/etc/subgid`]) : users;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
