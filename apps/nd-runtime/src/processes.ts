import { readdir, readFile } from "node:fs/promises";
import { z } from "zod";
import { isErrno } from "./state.ts";

// Claude Code のプロセスがまだあるかを確かめる部分。プロセスの番号は使い回されるので、始まった時刻の印と組にして見分ける。
// 印は「同じプロセスなら、スリープの前後でも変わらない」ことだけを約束し、時刻としては読まない

/** プロセスの番号と、始まった時刻の印 */
export const sessionProcess = z.object({ pid: z.int().min(1), started: z.string().min(1).max(64) });
export type SessionProcess = z.infer<typeof sessionProcess>;

export const sameProcess = (a: SessionProcess, b: SessionProcess): boolean => a.pid === b.pid && a.started === b.started;

/**
 * `/proc/<番号>/stat` の中身から、番号と始まった時刻の印（起動からの刻み）を取る。終わって片付けを待つもの（Z・X）と、読めない形は null。
 * `ps` の時刻でなくこの値を使うのは、`ps` が時計の補正で 1 秒ずれうるため
 */
export function parseProcStat(text: string): SessionProcess | null {
  const pid = Number.parseInt(text, 10);
  const rest = statFields(text);
  const [state, started] = [rest[0], rest[19]];
  if (!Number.isSafeInteger(pid) || started === undefined || state === "Z" || state === "X") return null;
  return { pid, started };
}

/** 3 つ目から後ろの欄。2 つ目の欄（名前）は空白と括弧を含みうるので、最後の閉じ括弧の後ろを数える */
const statFields = (text: string): string[] => text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/);

/** コンテナの中のプロセスの、始まった時刻の印。プロセスが無ければ null、有無を確かめられなければ投げる */
export async function processStart(pid: number): Promise<string | null> {
  return parseProcStat((await readStat(pid)) ?? "")?.started ?? null;
}

/** コンテナの中のプロセスの親。どちらかのプロセスが無ければ null */
export async function parentProcess(pid: number): Promise<SessionProcess | null> {
  const parent = Number(statFields((await readStat(pid)) ?? "")[1]);
  return Number.isSafeInteger(parent) && parent > 0 ? parseProcStat((await readStat(parent)) ?? "") : null;
}

/** コンテナの中のプロセスが、始まったときに受けた環境変数の値。無いか読めなければ null */
export async function startedWithEnv(pid: number, name: string): Promise<string | null> {
  const text = await readFile(`/proc/${pid}/environ`, "utf8").catch(() => "");
  const found = text.split("\0").find((one) => one.startsWith(`${name}=`));
  return found === undefined ? null : found.slice(name.length + 1);
}

/** 1 刻みの長さ。Linux が `/proc` に出す CPU の時間は、いつも 1 秒に 100 刻み */
const TICK_MS = 10;
/** 読んでいる間にプロセスが終わるか始まったとき、読み直す回数 */
const TREE_READS = 5;

type ProcessCpu = { readonly pid: number; readonly parent: number; readonly cpuMs: number };

/** プロセスと、その下で動いているすべてのプロセス。CPU の時間には、終わって片付けた子の分（cutime と cstime）も入る */
async function readTree(root: number): Promise<ProcessCpu[]> {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
  const all = await Promise.all(
    pids.map(async (pid): Promise<ProcessCpu[]> => {
      const text = await readStat(pid);
      if (text === null) return [];
      const fields = statFields(text);
      return [{ pid, parent: Number(fields[1]), cpuMs: fields.slice(11, 15).reduce((sum, ticks) => sum + Number(ticks), 0) * TICK_MS }];
    }),
  );
  const found = all.flat();
  const tree = new Set([root]);
  // 足した子も、続けてこの繰り返しで回る
  for (const parent of tree) for (const one of found) if (one.parent === parent) tree.add(one.pid);
  return found.filter(({ pid }) => tree.has(pid));
}

/**
 * プロセスとその子のプロセスが、始まってから使った CPU の時間（ミリ秒）。終わった子の分も入る。
 * `/proc` の無い OS（macOS）か、読めなければ投げる。子が終わると時間は親へ移るので、顔ぶれが 2 回続けて同じになるまで読み直し、数え漏れと二重を避ける
 */
export async function treeCpuMs(root: number): Promise<number> {
  const pidsOf = (tree: readonly ProcessCpu[]): string => tree.map(({ pid }) => pid).toSorted((a, b) => a - b).join(" ");
  let before = await readTree(root);
  for (let i = 0; i < TREE_READS; i += 1) {
    const after = await readTree(root);
    const total = after.reduce((sum, { cpuMs }) => sum + cpuMs, 0);
    if (pidsOf(before) === pidsOf(after) && total > 0) return total;
    before = after;
  }
  throw new Error("プロセスの CPU の時間を読めない");
}

/** `/proc/<番号>/stat` の中身。プロセスが無ければ null */
async function readStat(pid: number): Promise<string | null> {
  try {
    return await readFile(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    // ESRCH は、開いた後に終わったとき
    if (isErrno(error, "ENOENT") || isErrno(error, "ESRCH")) return null;
    throw error;
  }
}
