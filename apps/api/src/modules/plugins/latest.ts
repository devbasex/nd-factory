import { type PluginRow, pluginKey } from "@nd-factory/contracts/rows/users";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import { type CopiedEntry, within } from "./catalog.ts";
import { headOf, isSameFolder, orProblem } from "./contents.ts";
import type { RepositoryReader } from "./repository.ts";

// 入れたものの新しいバージョンを調べる（docs/nd-factory/plugin-catalog.md の「新しいバージョンの調べ方」）。
// 見つけた SHA を行に控えるだけで、入れた SHA は変えない。変えるのは、本人が更新を押したとき（plugins.update）だけである

type Latest = NonNullable<PluginRow["latest"]>;

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
// 一覧を待たせる長さと、1 回に調べる件数。残りは、次に一覧を読むときに続きから調べる
const CHECK_WAIT_MS = 4000;
const CHECK_ROWS_MAX = 20;

// 一覧の側の中身は、公式の一覧の写しに今ある SHA の分しか引けないので、見つけた後も写しに合わせ直す
const isDue = ({ latest, manifest }: PluginRow, nowMs: number): boolean =>
  latest === undefined || nowMs - Date.parse(latest.checked_at) >= CHECK_INTERVAL_MS || (manifest !== undefined && latest.commit_sha !== null);

/** 同じものを 2 回読まない読み手。1 つのリポジトリから入れたものどうしで、先頭のコミットとファイルの一覧を共有する */
function readingOnce(reader: RepositoryReader): RepositoryReader {
  const found = new Map<string, ReturnType<RepositoryReader["get"]>>();
  return {
    get: (path) => {
      const answer = found.get(path) ?? reader.get(path);
      found.set(path, answer);
      return answer;
    },
  };
}

/** 入れた SHA より新しく、フォルダの中身が違うコミットの SHA。無ければ null。listed は、公式の一覧にある同じ所 */
async function newerThan(row: PluginRow, reader: RepositoryReader, listed: CopiedEntry | undefined): Promise<string | null> {
  // 一覧から外れたものの、一覧の側の中身は、もう引けない
  if (row.manifest !== undefined && listed?.manifest === undefined) return null;
  // 公式の一覧が決めた SHA があれば、その先は勧めない
  const sha = listed?.place?.commit_sha ?? (await headOf(reader));
  if (sha === row.commit_sha) return null;
  const isManifestSame = row.manifest === undefined || row.manifest === listed?.manifest;
  if (isManifestSame && (await isSameFolder(reader, row.path, row.commit_sha, sha))) return null;
  // 変わったファイルの一覧は 1 ページ目にだけ付くので、2 ページ目を読んで答えを小さくする
  const { status } = await reader.get(`/compare/${row.commit_sha}...${sha}?per_page=1&page=2`);
  return status === "behind" ? null : sha;
}

// 版は上げない。開いたままのほかのページからの変更を、調べただけで断らないためである
const latestWrite = (row: PluginRow, latest: Latest): TransactItem => ({
  table: "users",
  op: "update",
  key: pluginKey(row),
  update: [{ kind: "set", path: "latest", value: latest }],
  condition: cond.and(cond.exists("pk"), cond.eq("incarnation", row.incarnation), cond.eq("commit_sha", row.commit_sha)),
  onConflict: "fail",
});

type CheckDeps = {
  readonly log: Logger;
  /** 公式の一覧。今は読めなければ null */
  readonly official: () => Promise<readonly CopiedEntry[] | null>;
  /** 今読めるリポジトリの読み手。鍵はリポジトリの名前 */
  readonly readers: ReadonlyMap<string, RepositoryReader>;
};

/**
 * 前に調べてから 1 日が過ぎたものを調べ直し、行ごとの、見つけた新しい SHA（無ければ null）を返す。読めないリポジトリのものは調べず、null にする。
 * 調べられなくても一覧は返せるよう、投げずに前の結果を使い、次に一覧を読むときに試し直す
 */
export async function latestShas({ log, official, readers }: CheckDeps, ctx: HandlerContext, rows: readonly PluginRow[]): Promise<(row: PluginRow) => string | null> {
  const nowMs = ctx.clock.epochMs();
  const checked = new Map<string, Latest>();
  const checkedAt = ({ latest }: PluginRow): string => latest?.checked_at ?? "";
  const due = rows.filter((row) => readers.has(row.repository) && isDue(row, nowMs)).sort((a, b) => checkedAt(a).localeCompare(checkedAt(b))).slice(0, CHECK_ROWS_MAX);

  const check = async (): Promise<void> => {
    const entries = await official();
    // 公式の一覧を読めない間は、どれが一覧のものかが分からず、一覧が決めていない SHA を勧めうる
    if (entries === null) throw new Error("公式の一覧を読めない");
    const once = new Map([...readers].map(([name, reader]) => [name, readingOnce(reader)]));
    const settled = await Promise.allSettled(
      due.map(async (row) => {
        const listed = entries.find(({ place }) => place?.repository === row.repository && place.path === row.path);
        const found = await orProblem(async () => ({ sha: await newerThan(row, once.get(row.repository)!, listed) }));
        // 比べるコミットが無いか、ファイルが多すぎる。替える先が無いのと同じに扱い、明日まで調べ直さない
        const latest = { commit_sha: typeof found === "string" ? null : found.sha, checked_at: ctx.clock.iso() };
        checked.set(row.plugin_id, latest);
        await writeAtomically(ctx.db, [latestWrite(row, latest)]);
      }),
    );
    const failed = settled.filter((one) => one.status === "rejected");
    if (failed.length > 0) log.warn("プラグインの新しいバージョンを調べられない", { failed: failed.length, total: due.length, error: errorNameOf(failed[0]!.reason) });
  };
  if (due.length > 0) await within(check(), CHECK_WAIT_MS).catch((error: unknown) => log.warn("プラグインの新しいバージョンを調べ終えていない", { total: due.length, done: checked.size, error: errorNameOf(error) }));

  return (row) => (readers.has(row.repository) ? ((checked.get(row.plugin_id) ?? row.latest)?.commit_sha ?? null) : null);
}
