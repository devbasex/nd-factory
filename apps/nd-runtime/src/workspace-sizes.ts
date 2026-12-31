import { join } from "node:path";
import { idOf } from "@nd-factory/contracts/ids";
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { z } from "zod";
import type { DockerEngine } from "./docker-engine.ts";
import { SESSION_USER } from "./docker-operations/area.ts";
import { failureNameOf, type RuntimeLog } from "./logs.ts";
import { HOME, WORK } from "./session-containers.ts";
import { readTextOrNull, writeSmall } from "./state.ts";

// セッションのコンテナの中の大きさ（worktree・`.ndf/` の下・SQLite）を測り、最後の値を持つ（docs/nd-factory/detail/machine-status.md の「コンテナの中の大きさ」）。
// ディスクを広く読む重い測定なので、パネルに頼まれ、前の測定から 60 分たったセッションだけを、1 つずつ順に測る。
// 最後の値は状態ディレクトリにも置く。起き直しただけで測り直さないためである

/** 前の測定から、次に測るまでに空ける長さ */
const EVERY_MS = 60 * 60_000;
/** 1 つのセッションの測定の上限（秒）。過ぎたら、コンテナの中で止める */
const LIMIT_SECONDS = 300;
/** 止める合図で終わらないプロセスを、強く止めるまでの長さ（秒） */
const KILL_AFTER_SECONDS = 5;
/** 答えを待つ長さ。コンテナの中で止まるのを待ってから、次のセッションへ進む */
const WAIT_MS = (LIMIT_SECONDS + KILL_AFTER_SECONDS + 5) * 1_000;
const FILE = "workspace-sizes.json";

/**
 * 数だけを JSON で出す。パスは外へ出さない。1 つを測れなければ、その欄だけを null にする。
 * - worktree は、リポジトリごとの一覧の先頭（メインの作業場所）を除いたもの。消えたまま一覧に残るものは数えない
 * - 動いている作業がファイルを消すと du は失敗を返すが、合計は出るので、終了コードでなく出力の有無で測れたかを決める
 */
const SCRIPT = String.raw`
work=$1 state=$2
sum() { awk -v unit="$1" '{ total += $1 } END { if (NR == 0) exit 1; printf "%.0f", total * unit }'; }
worktrees=null worktree_bytes=null
if paths=$(for git in "$work"/*/.git; do
  [ -e "$git" ] || continue
  listed=$(git -C "$(dirname "$git")" worktree list --porcelain 2>/dev/null) || exit 1
  printf '%s\n' "$listed" | sed -n '1d; s/^worktree //p' | while IFS= read -r path; do if [ -d "$path" ]; then printf '%s\n' "$path"; fi; done
done); then
  paths=$(printf '%s' "$paths" | sort -u)
  worktrees=$(printf '%s' "$paths" | awk 'END { print NR }')
  if [ "$worktrees" = 0 ]; then worktree_bytes=0
  else worktree_bytes=$(printf '%s\n' "$paths" | tr '\n' '\0' | xargs -0 du -skx -- 2>/dev/null | sum 1024) || worktree_bytes=null; fi
fi
set --
for path in "$work"/*/.ndf "$state"; do [ -d "$path" ] && set -- "$@" "$path"; done
ndf_bytes=0
[ $# = 0 ] || ndf_bytes=$(du -skx -- "$@" 2>/dev/null | sum 1024) || ndf_bytes=null
set --
for base in "$work"/*/.ndf/run/dbos.sqlite "$work"/*/.ndf/run/verify/dbos.sqlite "$state/queue/dbos.sqlite"; do
  for path in "$base" "$base-wal" "$base-shm"; do [ -f "$path" ] && set -- "$@" "$path"; done
done
sqlite_bytes=0
[ $# = 0 ] || sqlite_bytes=$(stat -c %s -- "$@" 2>/dev/null | sum 1) || sqlite_bytes=null
printf '{"worktrees":%s,"worktree_bytes":%s,"ndf_bytes":%s,"sqlite_bytes":%s}\n' "$worktrees" "$worktree_bytes" "$ndf_bytes" "$sqlite_bytes"
`;

/** コンテナの中で打つコマンド。ほかの作業を遅くしないよう、優先度を下げる */
export const sizesCommand = (work: string, state: string): readonly string[] => ["nice", "-n", "19", "timeout", "-k", String(KILL_AFTER_SECONDS), String(LIMIT_SECONDS), "sh", "-c", SCRIPT, "sh", work, state];
/** セッションのコンテナでのコマンド。NDF の状態の置き場は、ホームの下に決まっている */
const COMMAND = sizesCommand(WORK, `${HOME}/.local/state/ndf`);

type Sizes = NonNullable<NonNullable<MachineStatus["sessions"]>[number]["workspace_sizes"]>;

const count = z.int().min(0).nullable();
const measuredSizes = z.strictObject({ worktrees: count, worktree_bytes: count, ndf_bytes: count, sqlite_bytes: count });
/** セッション 1 つの最後の測定。測れなかったときも、前に測れた値を残す。止まっているセッションでは、それを見せるためである */
const measurement = z.strictObject({ tried_at_ms: z.number(), has_failed: z.boolean(), sizes: measuredSizes.extend({ measured_at: z.iso.datetime() }).nullable() });
type Measurement = z.infer<typeof measurement>;
const saved = z.record(idOf("ses"), measurement);

export type WorkspaceSizes = {
  /** 最後の値。動いているのに測れなかったら null、見せる値が無ければ undefined */
  of(sessionId: string, isRunning: boolean): Promise<Sizes | null | undefined>;
  /** 動いているセッションのうち、前の測定から 60 分たったものを裏で測り始める。測っている間の頼みでは、何も始めない */
  refresh(running: readonly { readonly session_id: string; readonly container: string }[]): Promise<void>;
  /** 削除したセッションの値を消す */
  forget(sessionId: string): Promise<void>;
};

type WorkspaceSizesDeps = {
  /** 状態ディレクトリ */
  readonly dir: string;
  readonly engine: Pick<DockerEngine, "output">;
  readonly now: () => number;
  readonly log: RuntimeLog;
  readonly signal: AbortSignal | undefined;
};

/** 置いた値を読む。無いか読めなければ空にし、次に頼まれたときに測り直す */
async function readSaved(path: string): Promise<Map<string, Measurement>> {
  try {
    return new Map(Object.entries(saved.parse(JSON.parse((await readTextOrNull(path)) ?? "{}"))));
  } catch {
    return new Map();
  }
}

/** 手順の出力を読む。投げる文に出力を入れない */
function parseSizes(stdout: string): z.infer<typeof measuredSizes> {
  try {
    return measuredSizes.parse(JSON.parse(stdout));
  } catch {
    throw Object.assign(new Error("大きさの形でない"), { code: "unreadable" });
  }
}

export function createWorkspaceSizes({ dir, engine, now, log, signal }: WorkspaceSizesDeps): WorkspaceSizes {
  const path = join(dir, FILE);
  let loading: Promise<Map<string, Measurement>> | null = null;
  const load = async (): Promise<Map<string, Measurement>> => await (loading ??= readSaved(path));
  let isMeasuring = false;
  /** 測っている間に削除されたセッション。後から値を書き戻さない */
  const deleted = new Set<string>();
  let saving: Promise<unknown> = Promise.resolve();
  /** 書き込みを順に並べ、いつも今の値を書く。書けなければ、メモリの値だけで続ける */
  const save = async (held: ReadonlyMap<string, Measurement>): Promise<void> => {
    saving = saving.then(async () => await writeSmall(path, JSON.stringify(Object.fromEntries(held))));
    await saving;
  };

  const isDue = (last: Measurement | undefined): boolean => {
    if (last === undefined) return true;
    const age = now() - last.tried_at_ms;
    // 負になるのは、PC の時計が戻ったとき
    return age < 0 || age >= EVERY_MS;
  };

  const measureOne = async (held: Map<string, Measurement>, session_id: string, container: string): Promise<void> => {
    const startedAtMs = now();
    let sizes: Measurement["sizes"] = null;
    try {
      const measured = parseSizes(await engine.output(container, { user: SESSION_USER, command: COMMAND, timeoutMs: WAIT_MS, ...(signal === undefined ? {} : { signal }) }));
      sizes = { ...measured, measured_at: new Date(now()).toISOString() };
    } catch (error) {
      // nd ランタイムが止まるときは、測れなかったことにせず、次に起きたときに測る
      if (signal?.aborted === true) return;
      if (!deleted.has(session_id)) log("machine_status_unmeasured", { part: "workspace", reason: now() - startedAtMs >= LIMIT_SECONDS * 1_000 ? "timeout" : failureNameOf(error), session_id });
    }
    if (deleted.has(session_id)) return;
    held.set(session_id, { tried_at_ms: now(), has_failed: sizes === null, sizes: sizes ?? held.get(session_id)?.sizes ?? null });
    await save(held);
  };

  return {
    of: async (sessionId, isRunning) => {
      const last = (await load()).get(sessionId);
      if (isRunning && last?.has_failed === true) return null;
      return last?.sizes ?? undefined;
    },
    refresh: async (running) => {
      const held = await load();
      const due = running.filter(({ session_id }) => isDue(held.get(session_id)));
      if (isMeasuring || due.length === 0) return;
      isMeasuring = true;
      deleted.clear();
      const measureAll = async (): Promise<void> => {
        for (const { session_id, container } of due) if (signal?.aborted !== true && !deleted.has(session_id)) await measureOne(held, session_id, container);
      };
      void measureAll().finally(() => {
        isMeasuring = false;
      });
    },
    forget: async (sessionId) => {
      deleted.add(sessionId);
      const held = await load();
      if (held.delete(sessionId)) await save(held);
    },
  };
}
