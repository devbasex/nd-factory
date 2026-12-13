import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { RUN_REASON_MAX, runEntry, RUNS_MAX, runState, type RunEntry } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { readSmallFile } from "./sessions.ts";
import { isErrno } from "./state.ts";

// `ndf run` が Issue ごとに残す記録（`<リポジトリ>/.ndf/run/<Issue の番号>.json`）を読む。
// NDF の公開の口ではないので、置き場と形を知るのはこのモジュールだけにする。形が違う記録は送らず、理由だけを返す。読むだけで、書かない

const RECORD_MAX_BYTES = 1_048_576;
/** 終わった Issue を出す長さ（ミリ秒）。進行中と止まったものは、件数の上限まで出す */
const DONE_KEEP_MS = 7 * 86_400_000;

export const runsDirOf = (repo: string): string => join(repo, ".ndf", "run");

const recordSchema = z.looseObject({
  issue: z.int(),
  status: runState,
  step: z.string().nullable(),
  reason: z.string().nullable(),
  usd: z.number(),
  pr: z.int().nullish(),
  times: z.array(z.looseObject({ step: z.string(), end: z.string().nullable() })),
});

type RejectReason = "missing" | "read_error" | "shape";
export type RunRepo = { path: string; sending: number; rejected: { file: string; reason: RejectReason }[] };
export type NdfRuns = { runs: RunEntry[]; repos: RunRepo[] };

/** リポジトリの並びから、進行中と止まったものを先に、それぞれ新しい順で、上限までの進み具合を返す */
export async function readNdfRuns(repos: readonly string[], nowMs: number): Promise<NdfRuns> {
  const found: { repo: string; entry: RunEntry }[] = [];
  const results: RunRepo[] = [];
  for (const repo of repos) {
    const { entries, rejected } = await readRepo(repo);
    results.push({ path: repo, sending: 0, rejected });
    for (const entry of entries) {
      if (entry.state !== "done" || nowMs - Date.parse(entry.updated_at) <= DONE_KEEP_MS) found.push({ repo, entry });
    }
  }
  found.sort((a, b) => Number(a.entry.state === "done") - Number(b.entry.state === "done") || b.entry.updated_at.localeCompare(a.entry.updated_at));
  const sending = found.slice(0, RUNS_MAX);
  for (const result of results) result.sending = sending.filter((item) => item.repo === result.path).length;
  return { runs: sending.map((item) => item.entry), repos: results };
}

async function readRepo(repo: string): Promise<{ entries: RunEntry[]; rejected: RunRepo["rejected"] }> {
  const dir = runsDirOf(repo);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    return { entries: [], rejected: [{ file: ".ndf/run", reason: isErrno(error, "ENOENT") ? "missing" : "read_error" }] };
  }
  const entries: RunEntry[] = [];
  const rejected: RunRepo["rejected"] = [];
  for (const file of names.filter((name) => /^\d+\.json$/.test(name)).sort()) {
    const result = await readRecord(repo, join(dir, file));
    if (typeof result === "string") rejected.push({ file, reason: result });
    else entries.push(result);
  }
  return { entries, rejected };
}

async function readRecord(repo: string, path: string): Promise<RunEntry | RejectReason> {
  const info = await lstat(path).catch(() => null);
  const raw = await readSmallFile(path, RECORD_MAX_BYTES);
  if (info === null || raw === null) return "read_error";
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return "shape";
  }
  const record = recordSchema.safeParse(json);
  if (!record.success) return "shape";
  const { issue, status, step, reason, usd, pr, times } = record.data;
  // 直す工程（fix・resolve）の間、`step` は直す前の工程のまま。動いている工程は、終わりの無い最後の時刻の記録から分かる
  const last = times.at(-1);
  const entry = runEntry.safeParse({
    repo: basename(repo),
    issue,
    step: status === "running" && last?.end === null ? last.step : step,
    pr: pr ?? null,
    state: status,
    // 上限で切るとき、サロゲートペアの片方を残さない
    reason: status === "stopped" ? (reason?.slice(0, RUN_REASON_MAX).replace(/[\uD800-\uDBFF]$/, "") ?? null) : null,
    usd,
    updated_at: info.mtime.toISOString(),
  });
  return entry.success ? entry.data : "shape";
}
