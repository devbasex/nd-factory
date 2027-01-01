import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { z } from "zod";
import { type MemoryLoad, memoryLoadOf } from "./machine-load.ts";

// セッションのコンテナの中の AI とプロセスを、役ごとに数える（docs/nd-factory/detail/machine-status.md の「AI とプロセスの数え方」）。
// 引数には指示の文や秘密が入りうるので、コンテナの中で数にしてから出す。本体は数の形だけを受け、形が違えば中身を書かずに捨てる。
// 見分けは NDF の起動の引数に頼るので、数え方はここだけに置く

/** AI の CLI の実行ファイルの名前 */
export const AI_PROGRAMS = ["claude", "codex", "kiro-cli"] as const;

/** コンテナの中の手順を待つ長さ（秒）。過ぎたら、コンテナの中で止める */
const LIMIT_SECONDS = "10";

/**
 * `ps` の一覧（番号・親の番号・引数）から、数だけを JSON で出す。
 * - 役は、NDF の Python（`…/bin/start.py <引数>` か、`run_module('ndf', …) <src> <引数>`）の引数で決める。起動のための uv と sh は Python でないので数えない
 * - AI は、親をたどって最初に当たる役のもの。どの役にも当たらなければ other
 * - 一覧を読めなければ何も出さない。0 と見分けるためである
 */
const COUNT = String.raw`
function role(args) {
  if (args ~ /^relay run --name session( |$)/) return "organizer"
  if (args ~ /^relay run --name butler( |$)/) return "butler"
  if (args ~ /^relay run --name secretary-judge-/) return "referee"
  if (args ~ /^supervisor (.* )?--(detached|judge-compare-run)( |$)/) return "referee"
  if (args ~ /^relay run --name secretary-run-/) return "worker"
  if (args ~ /^run [0-9]+( |$)/) return "worker"
  return ""
}
{
  parent[$1] = $2
  name = $3
  sub(/.*\//, "", name)
  if (name ~ /^(${AI_PROGRAMS.join("|")})$/) ai[$1] = 1
  else if (name ~ /^python[0-9.]*$/ && match($0, /(\/bin\/start\.py|run_module\('ndf'[^)]*\) +[^ ]+) +/)) {
    found = role(substr($0, RSTART + RLENGTH))
    if (found != "") { own[$1] = found; processes[found]++ }
  }
}
END {
  if (NR == 0) exit 1
  for (pid in ai) {
    at = parent[pid]
    for (hops = 0; (at in parent) && !(at in own) && hops < 1000; hops++) at = parent[at]
    ais[(at in own) ? own[at] : "other"]++
  }
  count = split("organizer butler referee worker other", roles, " ")
  printf "{\"roles\":{"
  for (i = 1; i <= count; i++) printf "%s\"%s\":{\"ai\":%d,\"processes\":%d}", (i > 1 ? "," : ""), roles[i], ais[roles[i]], processes[roles[i]]
  while ((getline line < "/proc/meminfo") > 0) { split(line, field, /[: ]+/); kib[field[1]] = field[2] }
  printf "},\"kib\":{\"available\":%.0f,\"total\":%.0f,\"swapFree\":%.0f,\"swapTotal\":%.0f}}\n", kib["MemAvailable"], kib["MemTotal"], kib["SwapFree"], kib["SwapTotal"]
}`;

/** コンテナの中で打つコマンド */
export const COUNT_COMMAND: readonly string[] = ["timeout", LIMIT_SECONDS, "sh", "-c", 'ps -ww -eo pid=,ppid=,args= | awk "$1"', "sh", COUNT];

const count = z.int().min(0);
const roleCount = z.strictObject({ ai: count, processes: count });
const counted = z.strictObject({
  roles: z.strictObject({ organizer: roleCount, butler: roleCount, referee: roleCount, worker: roleCount, other: roleCount }),
  kib: z.strictObject({ available: count, total: count, swapFree: count, swapTotal: count }),
});

type RoleCounts = NonNullable<NonNullable<MachineStatus["sessions"]>[number]["roles"]>;
/** 役ごとの数と、コンテナが使える空きメモリと Swap（macOS では、Docker の仮想マシンの分）。読めなければ load は null */
export type Counted = { readonly roles: RoleCounts; readonly load: MemoryLoad | null };

/** 手順の出力を読む。形が違えば投げる。投げる文に出力を入れない */
export function parseCounts(stdout: string): Counted {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    value = null;
  }
  const parsed = counted.safeParse(value);
  if (!parsed.success) throw Object.assign(new Error("数の形でない"), { code: "unreadable" });
  const { roles, kib } = parsed.data;
  return { roles, load: kib.total === 0 ? null : memoryLoadOf(kib) };
}
