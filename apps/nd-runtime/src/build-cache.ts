import { z } from "zod";
import type { CommandResult } from "./command.ts";
import { exitCodeOf, type ProblemFacts } from "./session-containers.ts";
import { SESSION_IMAGE_LABEL } from "./session-image.ts";

// セッションのイメージの組み立てが、PC の Docker に残したビルドキャッシュの片付け（docs/nd-factory/detail/session-images.md の「組み立てのビルドキャッシュを残さない」）。
// ビルドキャッシュの記録はラベルを持たないので、組み立ての履歴（ラベルと時刻を持つ）と照らして、nd ランタイムの組み立てが作ったと言い切れるものだけを ID で消す

const PRUNE_MS = 2 * 60_000;

/** `docker buildx history inspect --format json` のうち使う項目。動いている組み立ては CompletedAt を持たない */
const buildRecord = z.object({
  StartedAt: z.iso.datetime({ offset: true }),
  CompletedAt: z.iso.datetime({ offset: true }).optional(),
  Labels: z.array(z.object({ Name: z.string() })).nullish(),
});

/** 組み立て 1 回の、始めと終わりの時刻（ミリ秒）。`own` は nd ランタイムのラベルを付けた組み立て */
type Build = { readonly own: boolean; readonly from: number; readonly to: number };

function parseBuild(stdout: string): Build | null {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return null;
  }
  const parsed = buildRecord.safeParse(value);
  if (!parsed.success) return null;
  const { StartedAt, CompletedAt, Labels } = parsed.data;
  return { own: Labels?.some(({ Name }) => Name === SESSION_IMAGE_LABEL) === true, from: Date.parse(StartedAt), to: CompletedAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(CompletedAt) };
}

/** `docker buildx du --verbose` の、記録ごとの ID と作った時刻（ミリ秒）。時刻を読めない記録は除く（消さない） */
function parseRecords(stdout: string): { readonly id: string; readonly at: number }[] {
  return stdout.split(/\n\s*\n/).flatMap((block) => {
    const id = /^ID:\s+([a-z0-9]+)\s*$/m.exec(block)?.[1];
    const [, date, time, hours, minutes] = /^Created at:\s+(\S+) (\d\d:\d\d:\d\d(?:\.\d{1,3})?)\d* ([+-]\d\d)(\d\d)/m.exec(block) ?? [];
    const at = Date.parse(`${date}T${time}${hours}:${minutes}`);
    return id === undefined || Number.isNaN(at) ? [] : [{ id, at }];
  });
}

/**
 * nd ランタイムの組み立てが作ったビルドキャッシュの記録を消す。消すのは、作った時刻が nd ランタイムの組み立ての間に入り、ほかの組み立ての間に入らないものだけである。
 * 履歴を 1 件でも読めなければ、利用者の分と見分けられないので何も消さない。消せたか、消すものが無ければ null。消せなければ、失敗したコマンドの終了コード（コマンドの失敗でなければ空）を返す
 */
export async function dropOwnBuildCache(docker: (args: readonly string[], timeoutMs?: number) => Promise<CommandResult>): Promise<Pick<ProblemFacts, "exit_code"> | null> {
  // 履歴より先に読む。逆にすると、履歴を読んだ後に始まった利用者の組み立ての記録を見分けられない
  const listed = await docker(["buildx", "du", "--verbose"]);
  if (listed.code !== 0) return exitCodeOf(listed);
  const records = parseRecords(listed.stdout);
  if (records.length === 0) return null;
  const history = await docker(["buildx", "history", "ls", "--no-trunc", "--format", "{{.Ref}}"]);
  if (history.code !== 0) return exitCodeOf(history);
  const builds: Build[] = [];
  for (const ref of history.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "")) {
    const inspected = await docker(["buildx", "history", "inspect", "--format", "json", ref]);
    const build = inspected.code === 0 ? parseBuild(inspected.stdout) : null;
    if (build === null) return exitCodeOf(inspected);
    builds.push(build);
  }
  const during = (at: number, own: boolean): boolean => builds.some((build) => build.own === own && build.from <= at && at <= build.to);
  const ids = records.filter(({ at }) => during(at, true) && !during(at, false)).map(({ id }) => id);
  if (ids.length === 0) return null;
  // id の絞り込みは 1 つしか受けないので、正規表現でまとめる。--all は、組み立てたイメージと中身を共有する記録も消すため（イメージは残る）
  const pruned = await docker(["buildx", "prune", "--force", "--all", "--filter", `id~=^(${ids.join("|")})$`], PRUNE_MS);
  return pruned.code === 0 ? null : exitCodeOf(pruned);
}
