import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { readHookContext, readHookNotice } from "@nd-factory/contracts/hook-notice";
import { ID_KINDS } from "@nd-factory/contracts/ids";
import type { SessionNumbers, SessionProject } from "@nd-factory/contracts/machine-endpoint";
import { REPORT_STATE, splitReport } from "@nd-factory/contracts/problem-report";
import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { githubRepo } from "@nd-factory/contracts/values";
import { secretShapeIn } from "@nd-factory/core/redact";
import { RELAY_ROOT } from "./collect.ts";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import { readSessionNumbers } from "./session-numbers.ts";
import { readSessionProject } from "./session-project.ts";
import { isSkipped, parseSessionFile } from "./sessions.ts";

// 伝えられた問題を起票するコマンド `nd-report-issue`（docs/nd-factory/problem-report.md の「公開のリポジトリへの起票」）。
// 公開のリポジトリへは、会話の中身・名前・シークレットが無いことを検査した文を、そのまま起票する。当たった所は種類と行の番号だけを出し、値は出さない

const USAGE = `使い方: nd-report-issue [--check] --repo <owner/name> --title <タイトル>   （本文は標準入力で渡す）
  公開のリポジトリなら、タイトルと本文に、会話の中身・プロジェクトとほかのリポジトリとセッションの名前・シークレットが無いことを検査してから起票し、URL を出す。
  1 つでも当たるか、比べる一覧を読めなければ起票しない。非公開のリポジトリでは、シークレットの値の形だけを検査する。
  --check は検査だけを行い、起票しない（--title は省ける）。Pull Request の本文とコメントを書く前に使う`;

const GH_MS = 60_000;
/** 会話の中身とみなす、空白を除いて続けて同じ文字の数 */
const SAME_CHARS = 20;

type Finding = { readonly kind: string; readonly line: number };
/** 名前と、当たったときに出す種類 */
type KnownName = { readonly kind: string; readonly name: string };
/** 公開のリポジトリへ書く文と比べる一覧 */
type Known = { readonly names: readonly KnownName[]; readonly said: readonly string[] };

// ---- 検査 ----

const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

const FIXED_FORMS: readonly { readonly kind: string; readonly pattern: RegExp }[] = [
  { kind: "メールアドレス", pattern: /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  { kind: "ホームのパス", pattern: /(?<![\w.])\/(?:home|Users)\/[^\s/]+|[A-Za-z]:\\Users\\[^\s\\]+/g },
  { kind: "フロントの状態の行", pattern: new RegExp(escaped(REPORT_STATE), "g") },
  { kind: "nd-factory の ID", pattern: new RegExp(`(?<![A-Za-z0-9])(?:${ID_KINDS.join("|")})_[0-9a-f]{8}`, "g") },
];

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** 名前を探す形。大文字と小文字を分けず、英数字の語の途中には当てない */
const nameForm = (name: string): RegExp => new RegExp(`${/^[A-Za-z0-9]/.test(name) ? "(?<![A-Za-z0-9])" : ""}${escaped(name)}${/[A-Za-z0-9]$/.test(name) ? "(?![A-Za-z0-9])" : ""}`, "gi");

/** 起票先のリポジトリの名前に含まれる語か。もう公開なので当てない。owner/name の形は、同じときだけ */
const isInTarget = (name: string, repo: string): boolean => (name.includes("/") ? name.toLowerCase() === repo.toLowerCase() : nameForm(name).test(repo));

/** 利用者が送った文と、空白を除いて SAME_CHARS 字以上続けて同じ所の行 */
function sameLines(text: string, said: readonly string[]): number[] {
  const chars = [...text.matchAll(/\S/g)];
  const packed = chars.map(([char]) => char).join("");
  const lines = new Map<string, number>();
  for (let i = 0; i + SAME_CHARS <= packed.length; i += 1) {
    const part = packed.slice(i, i + SAME_CHARS);
    if (!lines.has(part)) lines.set(part, i);
  }
  const found = new Set<number>();
  for (const message of said) {
    const other = message.replace(/\s/g, "");
    for (let i = 0; i + SAME_CHARS <= other.length; i += 1) {
      const at = lines.get(other.slice(i, i + SAME_CHARS));
      if (at !== undefined) found.add(lineAt(text, chars[at]!.index));
    }
  }
  return [...found];
}

/** 秘密の値の形に当たる所。非公開のリポジトリでは、これだけを検査する */
function secretFindings(text: string): Finding[] {
  const secret = secretShapeIn(text);
  return secret === null ? [] : [{ kind: `シークレットの値の形（${secret.name}）`, line: secret.line }];
}

/** 公開のリポジトリへ書けない所。同じ種類は 1 行に 1 つ */
function publicFindings(text: string, repo: string, { names, said }: Known): Finding[] {
  // 起票先の名前は、ほかの名前と会話の文に含まれていても当てない。行の番号が変わらないよう、同じ長さの文字に替える
  const masked = text.replace(new RegExp(`(?<![\\w.-])${escaped(repo)}(?![\\w-]|\\.\\w)`, "gi"), (name) => "\0".repeat(name.length));
  const found = [
    ...secretFindings(text),
    ...FIXED_FORMS.flatMap(({ kind, pattern }) => [...text.matchAll(pattern)].map(({ index }) => ({ kind, line: lineAt(text, index) }))),
    ...names.filter(({ name }) => !isInTarget(name, repo)).flatMap(({ kind, name }) => [...masked.matchAll(nameForm(name))].map(({ index }) => ({ kind, line: lineAt(text, index) }))),
    ...sameLines(masked, said).map((line) => ({ kind: "会話の中身", line })),
  ];
  return [...new Map(found.map((finding) => [`${finding.line} ${finding.kind}`, finding])).values()].sort((a, b) => a.line - b.line);
}

// ---- 比べる一覧 ----

/** 写しに載らない分も含めた、比べる名前。`secretNames` は、このセッションに渡したシークレットの全部の名前（環境変数 ND_SECRET_NAMES） */
function knownNames(project: SessionProject, numbers: SessionNumbers, secretNames: readonly string[]): KnownName[] {
  const repositories = [...project.repositories.map(({ github_repo }) => github_repo), ...numbers.sessions.map(({ repository }) => repository)];
  const all = [
    { kind: "プロジェクトの名前", name: project.name },
    ...repositories.flatMap((repository) => [repository, repository.slice(repository.indexOf("/") + 1)]).map((name) => ({ kind: "ほかのリポジトリの名前", name })),
    ...[...project.secrets.map(({ name }) => name), ...secretNames].map((name) => ({ kind: "シークレットの名前", name })),
    ...numbers.sessions.flatMap(({ name }) => (name === null ? [] : [{ kind: "セッションの名前", name }])),
    ...[numbers.short_id, ...numbers.sessions.map(({ short_id }) => short_id)].map((id) => ({ kind: "セッションの番号", name: shortSessionId(id) })),
  ];
  return all.map(({ kind, name }) => ({ kind, name: name.trim() })).filter(({ name }) => name !== "");
}

type Json = Readonly<Record<string, unknown>>;
const objectOf = (value: unknown): Json => (typeof value === "object" && value !== null ? (value as Json) : {});

/** 発言の中身（文か、部分の並び）の文 */
const textsOf = (content: unknown): string[] =>
  typeof content === "string" ? [content] : Array.isArray(content) ? content.map((part) => objectOf(part)["text"]).filter((text) => typeof text === "string") : [];

/** 発言の行の文のうち、利用者が書いた文。仕組みと別のセッションが組んだ文・裏の作業の知らせは除く */
function personTexts(text: string): string[] {
  const notice = readHookNotice(text);
  if (notice !== null) return notice.text === null || notice.agent !== undefined ? [] : [notice.text];
  return text.startsWith("<task-notification>") ? [] : [text];
}

/** 会話ログの 1 行から、利用者が送った文。読めない行は、中身を見逃さないよう行の全部を比べる */
function saidIn(line: string): string[] {
  let entry: Json;
  try {
    entry = objectOf(JSON.parse(line));
  } catch {
    return [line];
  }
  if (entry["type"] === "attachment") {
    const sent = readHookContext(entry["attachment"]);
    if (sent !== null) return sent.agent === undefined ? [sent.text] : [];
    const attachment = objectOf(entry["attachment"]);
    // 応答の途中に入力欄へ打った文
    return attachment["type"] === "queued_command" ? textsOf(attachment["prompt"]).flatMap(personTexts) : [];
  }
  if (entry["type"] !== "user" || entry["isMeta"] === true || entry["isCompactSummary"] === true || entry["isSidechain"] === true) return [];
  const answers = Object.values(objectOf(objectOf(entry["toolUseResult"])["answers"])).filter((answer) => typeof answer === "string");
  return [...textsOf(objectOf(entry["message"])["content"]).flatMap(personTexts), ...answers];
}

/** この会話と、中継が切り替える前の会話で、利用者が送った文。会話ログを 1 つでも読めなければ投げる */
async function readSaid(place: { readonly id: string; readonly dir: string }, sessionId: string): Promise<string[]> {
  const notice = parseSessionFile(JSON.parse(await readFile(join(place.dir, "sessions", `${sessionId}.json`), "utf8")), sessionId, place.id);
  if (isSkipped(notice)) throw new Error("セッションファイルの形が合わない");
  const logs = [...(notice.continues ?? []).map((id) => join(dirname(notice.transcriptPath), `${id}.jsonl`)), notice.transcriptPath];
  const said: string[] = [];
  for (const log of logs) {
    for await (const line of createInterface({ input: createReadStream(log, "utf8"), crlfDelay: Infinity })) {
      // 「問題を伝える」の状態の行にあるのは、公開のコードの語と、一覧で比べる名前だけなので、会話の中身に数えない
      if (line !== "") said.push(...saidIn(line).map((text) => splitReport(text)?.said ?? text));
    }
  }
  return said;
}

type Deps = { relayRoot?: string; gh?: CommandRunner; projectFile?: string; numbersFile?: string };

/** 比べる一覧。どれかを読めなければ、読めなかったものの名前 */
async function readKnown(io: Io, deps: Deps): Promise<Known | string> {
  const project = await readSessionProject(deps.projectFile);
  if (project === null) return "プロジェクトの設定の写し";
  const numbers = await readSessionNumbers(deps.numbersFile);
  if (numbers === null) return "セッションの一覧";
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  const said = place === null ? null : await readSaid(place, io.env["CLAUDE_CODE_SESSION_ID"] ?? "").catch(() => null);
  if (said === null) return "この会話の記録";
  return { names: knownNames(project, numbers, (io.env["ND_SECRET_NAMES"] ?? "").split(" ")), said };
}

// ---- コマンド ----

/** GitHub が非公開と答えたか。聞けなかったときと、組織の中へ公開（internal）は、公開として扱う */
async function isPrivate(gh: CommandRunner, repo: string): Promise<boolean> {
  const result = await gh(["api", `repos/${repo}`, "--jq", ".visibility"], { timeoutMs: GH_MS }).catch(() => null);
  return result?.code === 0 && result.stdout.trim() === "private";
}

/** 検査したタイトルと本文を、そのまま起票する。終了コードを返す */
async function createIssue(gh: CommandRunner, repo: string, issue: { readonly title: string; readonly body: string }, io: Io): Promise<number> {
  const result = await gh(["api", "--method", "POST", `repos/${repo}/issues`, "--input", "-", "--jq", ".html_url"], { input: JSON.stringify(issue), timeoutMs: GH_MS }).catch(() => null);
  if (result?.code === 0) {
    io.out(result.stdout.trim());
    return 0;
  }
  io.err(
    result === null
      ? "起票できたか分かりません（gh が終わりませんでした）。同じタイトルの Issue が無いことを確かめてから、もう一度実行してください"
      : `起票できませんでした: ${result.stderr.trim().split("\n").at(-1) ?? ""}`,
  );
  return 1;
}

/** `nd-report-issue`。終了コード: 0 起票した（--check は当たらなかった）・1 起票しなかった・2 引数の誤り */
export async function ndReportIssueCommand(args: readonly string[], io: Io, deps: Deps = {}): Promise<number> {
  const usage = (problem: string): number => {
    io.err(problem);
    io.err(USAGE);
    return 2;
  };
  let values;
  try {
    ({ values } = parseArgs({ args: [...args], options: { check: { type: "boolean" }, repo: { type: "string" }, title: { type: "string" } }, strict: true }));
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  const { check = false, repo = "", title = "" } = values;
  if (!githubRepo.safeParse(repo).success) return usage("--repo に、リポジトリを <owner/name> の形で指定してください");
  if (!check && title.trim() === "") return usage("--title にタイトルを指定してください");
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString("utf8");
  if (body.trim() === "") return usage("本文を標準入力で渡してください");

  const gh = deps.gh ?? createCommandRunner("gh", io.env);
  const known = (await isPrivate(gh, repo)) ? null : await readKnown(io, deps);
  const stopped = check ? "検査に通りませんでした" : "起票しませんでした";
  if (typeof known === "string") {
    io.err(`${stopped}: ${repo} は公開か、非公開と確かめられないリポジトリで、比べる一覧（${known}）を読めません。中身は会話にだけ書いてください`);
    return 1;
  }
  const findingsIn = (text: string): Finding[] => (known === null ? secretFindings(text) : publicFindings(text, repo, known));
  const found = [...findingsIn(title).map(({ kind }) => `- タイトル: ${kind}`), ...findingsIn(body).map(({ kind, line }) => `- 本文の ${line} 行目: ${kind}`)];
  if (found.length > 0) {
    io.err(`${stopped}。次の所を一般の言葉に書き直してから、もう一度実行してください。書き直せないものは載せずに、会話にだけ書いてください`);
    for (const line of found) io.err(line);
    return 1;
  }
  if (!check) return await createIssue(gh, repo, { title, body }, io);
  io.out("検査に通りました");
  return 0;
}
