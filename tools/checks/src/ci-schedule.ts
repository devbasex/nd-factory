/**
 * main の定期の全体の `ci` の 2 つの手順（#1824。設計は docs/nd-factory/detail/ci-schedule.md の「main の定期の全体の実行」）。
 *
 *     node tools/checks/src/ci-schedule.ts scope <所有者/名前> <コミット>
 *     node tools/checks/src/ci-schedule.ts notify <所有者/名前> <実行の ID> <コミット> <ブランチ> <GitHub の URL>
 *
 * `scope` は、そのコミットで定期か手動の全体の回が既に成功していれば `full=false`、そうでなければ `full=true` を 1 行出す。
 * `notify` は、定期の回の落ちたジョブ（時間切れと取り消しを含む）・実行の URL・前に成功した回からのコミットの範囲を、同じ題の開いた Issue があればコメントで足し、
 * 無ければ Issue を起こす。題は NDF の `ndf supervisor` が定期実行で落ちたチェックに使う題と同じにし、同じ失敗で Issue を 2 件にしない。
 * GitHub は `gh api`（環境変数 `GH_TOKEN`）で読み書きする。`gh` が失敗したら例外にし、終了コード 1 で落ちる。
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** gh の 1 回の実行の結果。起動できなかったとき `status` は null */
export type GhResult = { status: number | null; stdout: string };

/** gh を起動する関数。テストでは偽のものに差し替える */
export type GhRun = (args: readonly string[]) => GhResult;

/** 全体の回と数える起動。Pull Request と main への push の回は数えない */
const FULL_EVENTS: readonly string[] = ["schedule", "workflow_dispatch"];

/** 全体の回を流すワークフローのファイルの名前 */
const WORKFLOW = "ci.yml";

/** 落ちたジョブと数える結論。`timeout-minutes` で打ち切られたジョブの結論は `cancelled` になる */
const FAILED_CONCLUSIONS: readonly (string | null)[] = ["failure", "timed_out", "cancelled"];

/** 起こした Issue を使い回してよい作成者の関わり（外の人が同じ題で作った Issue に書かない） */
const TRUSTED_ASSOCIATIONS: readonly string[] = ["OWNER", "MEMBER", "COLLABORATOR"];

/** このワークフローが起こす Issue の作成者 */
const ACTIONS_BOT = "github-actions[bot]";

type Run = { event: string; head_sha: string };
type JobRow = { name: string; conclusion: string | null };
type IssueRow = { number: number; title: string; author_association?: string; user?: { login?: string } | null; pull_request?: unknown };

/** gh を打ち、標準出力の JSON を返す。失敗したら例外 */
function ghJson<T>(gh: GhRun, args: readonly string[]): T {
  const got = gh(args);
  if (got.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} が終了コード ${String(got.status)} で失敗した`);
  return JSON.parse(got.stdout) as T;
}

/** ワークフローの成功した回のうち、全体の回（新しい順）。`query` は絞り込み（`head_sha=…` か `branch=…`） */
function fullSuccesses(gh: GhRun, repo: string, query: string): Run[] {
  const got = ghJson<{ workflow_runs: Run[] }>(gh, ["api", `repos/${repo}/actions/workflows/${WORKFLOW}/runs?${query}&status=success&per_page=100`]);
  return got.workflow_runs.filter((run) => FULL_EVENTS.includes(run.event));
}

/** `GITHUB_OUTPUT` に足す 1 行。そのコミットで全体の回が既に成功していれば `full=false` */
export function scopeLine(gh: GhRun, repo: string, sha: string): string {
  return `full=${String(fullSuccesses(gh, repo, `head_sha=${sha}`).length === 0)}`;
}

/** NDF の `ndf supervisor` が、既定のブランチの定期実行で落ちたチェックに使う題（同じ題の Issue は NDF も使い回す） */
export function issueTitle(branch: string): string {
  return `デフォルトブランチ ${branch} の必須でないチェックが落ちている`;
}

/** 失敗の知らせに要る材料 */
export type Failure = { repo: string; runId: string; sha: string; branch: string; server: string };

/** 定期の回の落ちたジョブの名前（行列のジョブは値つき）と結論 */
export function failedJobs(gh: GhRun, repo: string, runId: string): string[] {
  const got = ghJson<{ jobs: JobRow[] }>(gh, ["api", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100`]);
  return got.jobs.filter((job) => FAILED_CONCLUSIONS.includes(job.conclusion)).map((job) => `${job.name}（${String(job.conclusion)}）`);
}

/** 前に成功した全体の回からのコミットの範囲の文 */
export function rangeText(gh: GhRun, { repo, sha, branch, server }: Failure): string {
  const [previous] = fullSuccesses(gh, repo, `branch=${encodeURIComponent(branch)}`);
  if (!previous) return `前に成功した全体の回が見つからない（${sha} より前のすべてのコミット）`;
  if (previous.head_sha === sha) return `前に成功した全体の回と同じコミット ${sha}（コミットの差は無い）`;
  return `${previous.head_sha}..${sha}（${server}/${repo}/compare/${previous.head_sha}...${sha}）`;
}

/** Issue の本文とコメントの文。落ちたチェックの見出しは NDF が置き換える章の見出しと同じにする */
export function failureText(failure: Failure, jobs: readonly string[], range: string): string {
  const { repo, runId, sha, branch, server } = failure;
  const listed = jobs.length > 0 ? jobs.map((job) => `- ${job}`).join("\n") : "- （落ちたジョブを読めなかった。実行の記録を見る）";
  return [
    `ブランチ ${branch} の定期の全体の \`ci\` が落ちた。`,
    "",
    "## 落ちたチェック",
    "",
    `コミット ${sha} で落ちたチェック:`,
    "",
    listed,
    "",
    "## 実行",
    "",
    `${server}/${repo}/actions/runs/${runId}`,
    "",
    "## 前に成功した回からのコミットの範囲",
    "",
    range,
    "",
  ].join("\n");
}

/** 同じ題の開いた Issue のうち、使い回してよい作成者のもの。無ければ undefined */
export function openIssue(gh: GhRun, repo: string, title: string): number | undefined {
  const query = `repo:${repo} is:issue is:open in:title "${title}"`;
  const got = ghJson<{ items: IssueRow[] }>(gh, ["api", "--method", "GET", "search/issues", "-f", `q=${query}`, "-f", "per_page=100"]);
  const found = got.items.find(
    (row) =>
      row.title === title &&
      row.pull_request === undefined &&
      (TRUSTED_ASSOCIATIONS.includes(row.author_association ?? "") || row.user?.login === ACTIONS_BOT),
  );
  return found?.number;
}

/** 失敗を知らせ、書いた先（`comment #番号` か `issue #番号`）を返す */
export function notify(gh: GhRun, failure: Failure): string {
  const text = failureText(failure, failedJobs(gh, failure.repo, failure.runId), rangeText(gh, failure));
  const title = issueTitle(failure.branch);
  const existing = openIssue(gh, failure.repo, title);
  if (existing !== undefined) {
    ghJson(gh, ["api", "--method", "POST", `repos/${failure.repo}/issues/${String(existing)}/comments`, "-f", `body=${text}`]);
    return `comment #${String(existing)}`;
  }
  const created = ghJson<{ number: number }>(gh, ["api", "--method", "POST", `repos/${failure.repo}/issues`, "-f", `title=${title}`, "-f", `body=${text}`]);
  return `issue #${String(created.number)}`;
}

const runGh: GhRun = (args) => {
  // 回の一覧の応答は既定の上限（1 MiB）を超える
  const got = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { status: got.status, stdout: got.stdout ?? "" };
};

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = "", repo = "", ...rest] = process.argv.slice(2);
  if (command === "scope") {
    process.stdout.write(`${scopeLine(runGh, repo, rest[0] ?? "")}\n`);
  } else if (command === "notify") {
    const [runId = "", sha = "", branch = "", server = ""] = rest;
    process.stdout.write(`${notify(runGh, { repo, runId, sha, branch, server })} に書いた\n`);
  } else {
    process.stderr.write(`使い方: ci-schedule.ts scope <所有者/名前> <コミット> | notify <所有者/名前> <実行の ID> <コミット> <ブランチ> <GitHub の URL>\n`);
    process.exitCode = 2;
  }
}
