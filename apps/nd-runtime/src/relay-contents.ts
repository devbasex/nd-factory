import { MERGE_CHECK_CONTEXT } from "@nd-factory/contracts/pull-ci";
import type { DocumentTarget } from "@nd-factory/contracts/relay-rules";
import { clipRelayExcerpt, PULL_TITLE_MAX, RELAY_FILES_MAX, RELAY_PATH_MAX, type RelayChanges, type RelayContent, type RelayEvidence } from "@nd-factory/contracts/rows/decisions";
import type { Clock } from "@nd-factory/core/clock";
import { sectionOf } from "@nd-factory/core/document-title";
import { redact } from "@nd-factory/core/redact";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// 取り次ぎの資料の読む資料の中身を、実物から取る（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1506）。
// Issue と PR は gh で、ファイルとコミットはクローンの git で読む。取れなければ unavailable にして依頼を止めず、
// 読めたのに指した所に中身が無い（無い見出し・無い行）ときだけ、直し方の文を返す

/** git をクローンの中で打ち、出力をそのまま返す。打てなければ null */
export type Git = (dir: string, args: readonly string[]) => Promise<string | null>;
/** 読む資料の中身の欄 */
export type Content = Required<Pick<RelayEvidence, "content" | "excerpt" | "clipped" | "redacted">>;
type Found = Content | { readonly problem: string };
type ReaderDeps = {
  readonly git: Git;
  readonly gh: CommandRunner;
  readonly clock: Clock;
  readonly cloneOf: (repo: string) => string;
  /** チケットの管理先が Redmine のリポジトリか */
  readonly isRedmine: (repo: string) => Promise<boolean>;
};

const GH_TIMEOUT_MS = 20_000;
/** 無い見出しを断るときに、使える見出しを並べる数 */
const HEADINGS_SHOWN = 10;

const contentOf = (content: RelayContent, text = ""): Content => {
  // 上限で切ってから伏せると、秘密の形が途中で切れて当たらなくなる。先に伏せる
  const hidden = redact(text) as string;
  return { content: redact(content) as RelayContent, ...clipRelayExcerpt(hidden), redacted: hidden !== text };
};
/** 中身を取れなかった資料 */
export const UNAVAILABLE = contentOf({ kind: "unavailable" });

/** 前後の空の行を除く。行の頭の字下げは残す */
const trimLines = (text: string): string => text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
/** 長いパスは、ファイルの名前が残るよう頭を省く */
const shortPath = (path: string): string => (path.length <= RELAY_PATH_MAX ? path : `…${path.slice(1 - RELAY_PATH_MAX)}`);

type ChangedFile = RelayChanges["files"][number];
const filesOf = (files: readonly ChangedFile[]): ChangedFile[] => files.slice(0, RELAY_FILES_MAX).map(({ path, additions, deletions }) => ({ path: shortPath(path), additions, deletions }));

// ---- Issue と PR ----

const issueAnswer = z.object({ title: z.string(), body: z.string().nullable(), pull_request: z.object({}).nullish() });
// GitHub Actions などのチェック（CheckRun）は status と conclusion を、ほかのステータス（StatusContext）は state を持つ
const check = z.object({
  name: z.string().nullish(),
  workflowName: z.string().nullish(),
  context: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
  startedAt: z.string().nullish(),
});
const pullAnswer = z.object({
  title: z.string(),
  changedFiles: z.int(),
  additions: z.int(),
  deletions: z.int(),
  files: z.array(z.object({ path: z.string(), additions: z.int(), deletions: z.int() })),
  statusCheckRollup: z.array(check).nullable(),
  latestReviews: z.array(z.object({ state: z.string() })).nullable(),
});
type Check = z.infer<typeof check>;

type CheckResult = "passed" | "failed" | "running";
/** チェックの結果の語から、フロントに出す 3 つの結果への対応。スキップは GitHub と同じく成功に数え、ここに無い語（待ち・実行中）は実行中とする */
const CHECK_RESULTS: Readonly<Record<string, CheckResult>> = {
  SUCCESS: "passed",
  NEUTRAL: "passed",
  SKIPPED: "passed",
  FAILURE: "failed",
  ERROR: "failed",
  CANCELLED: "failed",
  TIMED_OUT: "failed",
  ACTION_REQUIRED: "failed",
  STARTUP_FAILURE: "failed",
};

/** 同じ名前のチェックは、後に始まったもの（再実行）だけを数える。nd-factory が付ける承認のチェックは、CI でないので数えない */
function checksOf(checks: readonly Check[]): Record<CheckResult, number> {
  const latest = new Map<string, Check>();
  for (const one of checks) {
    if (one.context === MERGE_CHECK_CONTEXT) continue;
    const key = JSON.stringify([one.workflowName ?? null, one.name ?? one.context ?? null]);
    const before = latest.get(key);
    if (before === undefined || (one.startedAt ?? "") >= (before.startedAt ?? "")) latest.set(key, one);
  }
  const counts = { passed: 0, failed: 0, running: 0 };
  for (const { conclusion, state } of latest.values()) counts[CHECK_RESULTS[conclusion || state || ""] ?? "running"] += 1;
  return counts;
}

/** gh の JSON の出力。打てないか、形が違えば null */
export async function readGh<T>(gh: CommandRunner, args: readonly string[], shape: z.ZodType<T>): Promise<T | null> {
  try {
    const result = await gh(args, { timeoutMs: GH_TIMEOUT_MS });
    return result.code === 0 ? (shape.safeParse(JSON.parse(result.stdout)).data ?? null) : null;
  } catch {
    // gh が無い・時間切れ・JSON でない。どれも「取れなかった」とフロントに出す
    return null;
  }
}

/** Issue か PR の中身。チケットの管理先が Redmine のリポジトリ（isRedmine）では PR だけを読み、PR と確かめられない番号は、GitHub の同じ番号の Issue と取り違えないよう null にする（#2358） */
async function issueContent({ gh, clock, isRedmine }: Pick<ReaderDeps, "gh" | "clock" | "isRedmine">, repo: string, { number, section }: Extract<DocumentTarget, { kind: "issue" }>): Promise<Found | null> {
  const issue = await readGh(gh, ["api", `repos/${repo}/issues/${String(number)}`], issueAnswer);
  const isPull = issue?.pull_request != null;
  if (!isPull && (await isRedmine(repo))) return null;
  if (issue === null) return UNAVAILABLE;
  const body = (issue.body ?? "").replace(/\r\n/g, "\n");
  let text = isPull ? "" : body;
  if (section !== null) {
    const { body: found, headings } = sectionOf(body, section);
    if (found === null || found.trim() === "") {
      const usable = headings.length === 0 ? "見出しが無いので、:節の見出し を外してください" : `ある見出しは ${headings.slice(0, HEADINGS_SHOWN).join("・")} です`;
      return { problem: `${repo}#${String(number)} に、中身のある節「${section}」がありません。${usable}` };
    }
    text = found;
  }
  if (!isPull) return contentOf({ kind: "issue", title: cut(issue.title, PULL_TITLE_MAX) }, trimLines(text));
  const asOf = clock.iso();
  const pull = await readGh(gh, ["pr", "view", String(number), "--repo", repo, "--json", Object.keys(pullAnswer.shape).join(",")], pullAnswer);
  if (pull === null) return UNAVAILABLE;
  const reviews = (state: string): number => (pull.latestReviews ?? []).filter((review) => review.state === state).length;
  return contentOf(
    {
      kind: "pull",
      title: cut(pull.title, PULL_TITLE_MAX),
      changes: { files: filesOf(pull.files), total: pull.changedFiles, additions: pull.additions, deletions: pull.deletions },
      ci: { ...checksOf(pull.statusCheckRollup ?? []), as_of: asOf },
      reviews: { approved: reviews("APPROVED"), changes_requested: reviews("CHANGES_REQUESTED"), commented: reviews("COMMENTED") },
    },
    trimLines(text),
  );
}

// ---- ファイルとコミット ----

async function fileContent(git: Git, dir: string, sha: string, { path, line, end }: Extract<DocumentTarget, { kind: "file" }>): Promise<Found> {
  const text = await git(dir, ["cat-file", "blob", `${sha}:${path}`]);
  if (text === null || text.includes("\0")) return UNAVAILABLE;
  // 空のファイルは、中身が無いまま出す。断ると、元の依頼の資料のとき、指しても外しても断られる（#3919）
  if (text.trim() === "") return contentOf({ kind: "file" });
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const found = trimLines((line === null ? lines : lines.slice(line - 1, Math.max(line, end ?? line))).join("\n"));
  if (found !== "") return contentOf({ kind: "file" }, found);
  return { problem: `${path} の指した行に中身がありません（全部で ${String(lines.length)} 行）。読ませる行を指してください` };
}

/** `git show --numstat` の 1 行。バイナリのファイルの行数は - なので 0 にする */
const NUMSTAT = /^(\d+|-)\t(\d+|-)\t(.+)$/;

async function commitContent(git: Git, dir: string, sha: string): Promise<Content> {
  // マージのコミットは、取り込んだ先（1 つ目の親）からの変わり方を出す
  const text = await git(dir, ["-c", "core.quotePath=false", "show", "--format=%s", "--numstat", "--no-renames", "--diff-merges=first-parent", sha]);
  if (text === null) return UNAVAILABLE;
  const [title = "", ...rest] = text.split("\n");
  const files = rest.flatMap((row) => {
    const [, additions, deletions, path] = NUMSTAT.exec(row) ?? [];
    return path === undefined ? [] : [{ path, additions: Number(additions) || 0, deletions: Number(deletions) || 0 }];
  });
  const sum = (name: "additions" | "deletions"): number => files.reduce((all, file) => all + file[name], 0);
  return contentOf({ kind: "commit", title: cut(title, PULL_TITLE_MAX), changes: { files: filesOf(files), total: files.length, additions: sum("additions"), deletions: sum("deletions") } });
}

/** 読む資料の指す先の中身を取るもの。sha は実在を確かめたコミット（Issue と PR は null）。GitHub のものと確かめられない番号は null */
export const contentReader =
  ({ git, cloneOf, ...deps }: ReaderDeps) =>
  async (repo: string, target: DocumentTarget, sha: string | null): Promise<Found | null> => {
    if (target.kind === "issue") return await issueContent(deps, repo, target);
    if (sha === null) return UNAVAILABLE;
    return target.kind === "file" ? await fileContent(git, cloneOf(repo), sha, target) : await commitContent(git, cloneOf(repo), sha);
  };
