import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { DOCUMENT_MAX_BYTES, REMOVED_HTML_ELEMENTS, sharedDocumentIdOf } from "@nd-factory/contracts/document-outline";
import { type ProjectDocumentPlace, projectDocumentPlace, type SharedDocumentPlace, sharedDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import { createClock } from "@nd-factory/core/clock";
import { type DocumentFormat, formatOf, titleOf } from "@nd-factory/core/document-title";
import { newId, parseId } from "@nd-factory/core/ids";
import { secretShapeIn } from "@nd-factory/core/redact";
import { z } from "zod";
import { type CommandResult, type CommandRunner, createCommandRunner, receiveFile } from "./command.ts";
import type { Io } from "./io.ts";
import { isErrno } from "./state.ts";

// セッションのコンテナと開発コンテナの中の `nd-doc`（docs/nd-factory/shared-documents.md の「出す・直す」）。共有文書を置き場のリポジトリへ直に push し、
// URL を返す。会話の作業場所には触れず、一時の bare の clone の中でコミットを組む。API は呼べない（I29）ので、置き場はファイルで受ける

/** 置き場を書いたファイル。nd ランタイムが root で置く（docker-operations/session-files.ts） */
export const DOCUMENT_PLACE_FILE = "/opt/nd-session/nd-doc.json";
/** 開発コンテナでの置き場のファイル（dev-container-relay.ts）。使えるプロジェクトの全部が入る */
export const DEV_DOCUMENT_PLACE_FILE = "/opt/nd-runtime/nd-doc.json";
/** コンテナの中の `nd-doc` の入口 */
export const DOCUMENT_ENTRY = "/usr/local/bin/nd-doc";
const PLACE_DOCUMENTS = `${receiveFile("644")}; printf '%s\\n' "$4" > "$3.new" && chmod 755 "$3.new" && mv -f "$3.new" "$3"`;
/** 標準入力の置き場 `text` をファイル `placeFile` に、`entry` を `nd-doc` の入口に置く、`sh` の引数。root で打つ */
export const placeDocumentsArgs = (placeFile: string, text: string, entry: string): readonly string[] => ["-c", PLACE_DOCUMENTS, "sh", placeFile, String(Buffer.byteLength(text)), DOCUMENT_ENTRY, entry];

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const COMMAND_MS = 60_000;
/** ほかの文書の push とぶつかったときに、取り込んで出し直す回数 */
const PUSH_RETRIES = 3;
const ERROR_TEXT_MAX = 800;
/** gh のログインで GitHub に接続させる。開発コンテナでは、利用者の git の設定に無いことがある */
const GH_CREDENTIAL = ["-c", "credential.https://github.com.helper=!gh auth git-credential"];
const EMPTY_OID = "0".repeat(40);
const FILE_NAMES: Readonly<Record<DocumentFormat, string>> = { html: "index.html", markdown: "index.md" };

const USAGE = `使い方: nd-doc <コマンド>
  publish <ファイル>               HTML か Markdown のファイルを共有文書として公開し、URL を返す
  publish <ファイル> --url <URL>   同じ URL のまま、新しいバージョンを公開する
  get <URL> <フォルダ>             最新のバージョンをフォルダに取得する
  list                             このプロジェクトの共有文書の更新日時・タイトル・URL を出す
  remove <URL>                     共有文書を削除する
自分で作成したコンテナでは、現在のリポジトリの origin からプロジェクトを選ぶ。1 つに決まらないときは、どのコマンドにも --project <プロジェクトの ID> を付ける`;

/** フロントの枠の中で動かない書き方（shared-documents.md の「残る危険と、受け入れる理由」） */
const NOT_RUNNING: readonly { readonly pattern: RegExp; readonly text: string }[] = [
  { pattern: /\bsrc\s*=\s*["']?(?:https?:)?\/\//i, text: "外部の画像・スクリプトはフロントで読み込めません。ファイルの中に埋め込んでください" },
  { pattern: /<link\b[^>]*\bhref\s*=\s*["']?(?:https?:)?\/\//i, text: "外部の CSS はフロントで読み込めません。ファイルの中に埋め込んでください" },
  { pattern: /\blocalStorage\b/, text: "localStorage はフロントで動きません" },
];
const REMOVED_TAG = new RegExp(`<(?:${REMOVED_HTML_ELEMENTS.join("|")})(?=[\\s/>])`, "i");
/** コメントとスクリプトの中は要素にならず、フロントも取り除かない */
const NOT_ELEMENTS = /<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>/gi;

/** フロントの枠の中で動かないものへの注意。見つけても公開は止めない */
function warningsOf(html: string): readonly string[] {
  const warnings = NOT_RUNNING.filter(({ pattern }) => pattern.test(html)).map(({ text }) => text);
  if (!REMOVED_TAG.test(html.replace(NOT_ELEMENTS, ""))) return warnings;
  return [...warnings, `${REMOVED_HTML_ELEMENTS.join("・")} の要素は、フロントで取り除かれます。場面を切り替えるモックなら、場面を同じページの中に並べてください`];
}

/** 理由のコードと、次にすることを添えて止める */
class Refusal extends Error {
  constructor(code: string, text: string) {
    super(`${code}: ${text}`);
  }
}

type NdDocDeps = { readonly placeFile?: string; readonly cwd?: string; readonly git?: CommandRunner; readonly gh?: CommandRunner };
/** 決まった置き場。`held` は、get か publish で持ったバージョンを文書ごとに残すディレクトリ */
type Desk = { readonly place: SharedDocumentPlace; readonly repository: string; readonly git: CommandRunner; readonly gh: CommandRunner; readonly held: string };
type Git = (args: readonly string[], input?: string) => Promise<CommandResult>;
/** 一時の clone。`head` は、コミットの無いリポジトリでは null */
type Clone = { readonly git: Git; readonly must: (args: readonly string[], input?: string) => Promise<string>; readonly head: string | null };

const tail = (result: CommandResult): string => `${result.stdout}\n${result.stderr}`.trim().slice(-ERROR_TEXT_MAX);

export async function ndDocCommand(argv: readonly string[], io: Io, deps: NdDocDeps = {}): Promise<number> {
  const args = parse(argv);
  if (args === null) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  try {
    const desk = await deskOf(args, io, deps);
    switch (args.command) {
      case "publish":
        io.out(await publish(desk, args.file, args.url, io));
        break;
      case "get":
        io.out(await get(desk, args.url, args.folder));
        break;
      case "list":
        for (const line of await list(desk)) io.out(line);
        break;
      case "remove":
        await remove(desk, args.url);
        break;
    }
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(error.message);
    return EXIT_FAILURE;
  }
}

type Command = { command: "publish"; file: string; url: string | undefined } | { command: "get"; url: string; folder: string } | { command: "list" } | { command: "remove"; url: string };
/** `dev` は、開発コンテナの入口（dev-container-relay.ts）が付ける */
type Scope = { readonly dev: boolean; readonly project: string | undefined };
type Args = Command & Scope;

function parse(argv: readonly string[]): Args | null {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: { url: { type: "string" }, project: { type: "string" }, dev: { type: "boolean", default: false } }, allowPositionals: true, strict: true });
    const [command, first, second, ...rest] = positionals;
    const scope: Scope = { dev: values.dev, project: values.project };
    if (rest.length > 0 || (values.url !== undefined && command !== "publish")) return null;
    if (command === "publish" && first !== undefined && second === undefined) return { ...scope, command, file: first, url: values.url };
    if (command === "get" && first !== undefined && second !== undefined) return { ...scope, command, url: first, folder: second };
    if (command === "list" && first === undefined) return { ...scope, command };
    if (command === "remove" && first !== undefined && second === undefined) return { ...scope, command, url: first };
    return null;
  } catch {
    return null;
  }
}

// ---- 置き場 ----

/** GitHub の URL（https・ssh・git@）が指すリポジトリの名前。GitHub でなければ null */
const repositoryIn = (url: string): string | null => /^(?:(?:https?|ssh):\/\/)?(?:[^@/]+@)?(?:ssh\.)?github\.com(?::\d+\/|[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1]?.toLowerCase() ?? null;

/** 開発コンテナで使うプロジェクト。`--project` が無ければ、今いるリポジトリの origin で選ぶ。1 つに決まらなければ止める */
async function choosePlace(places: readonly ProjectDocumentPlace[], project: string | undefined, originUrl: () => Promise<string>): Promise<ProjectDocumentPlace> {
  if (places.length === 0) throw new Refusal("project_unavailable", "共有文書を公開できるプロジェクトがありません。設定の「所有PC」で、このPCで使用するチームを確認してください");
  const repository = project === undefined ? repositoryIn(await originUrl()) : null;
  const found = places.filter((p) => (project === undefined ? p.repositories.some((name) => name.toLowerCase() === repository) : p.project_id === project));
  if (found.length === 1) return found[0]!;
  const choices = (found.length === 0 ? places : found).map((p) => `\n  ${p.project_id}  ${p.repositories.join(", ")}`).join("");
  if (project !== undefined) throw new Refusal("project_not_found", `このPCで使えるプロジェクトに ${project} がありません。次の中から選んでください${choices}`);
  throw new Refusal("project_undetermined", `現在のリポジトリの origin から、プロジェクトが 1 つに決まりません。--project <プロジェクトの ID> を付けて、もう一度実行してください${choices}`);
}

async function deskOf({ dev, project }: Scope, io: Io, deps: NdDocDeps): Promise<Desk> {
  const text = await readFile(deps.placeFile ?? (dev ? DEV_DOCUMENT_PLACE_FILE : DOCUMENT_PLACE_FILE), "utf8").catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) throw new Refusal("shared_document_place_unknown", "共有文書の保存先をまだ受け取っていません。1 分ほど待って、もう一度実行してください");
    throw error;
  });
  // 出力を読んで見分けるので、言語をそろえる。認証を聞く入力では待たない
  const env = { ...io.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  const run = deps.git ?? createCommandRunner("git", env);
  const given: unknown = JSON.parse(text);
  const originUrl = async (): Promise<string> => (await run(["remote", "get-url", "origin"], { timeoutMs: COMMAND_MS, ...(deps.cwd === undefined ? {} : { cwd: deps.cwd }) })).stdout;
  const place = dev ? await choosePlace(z.array(projectDocumentPlace).parse(given), project, originUrl) : sharedDocumentPlace.parse(given);
  if (project !== undefined && project !== place.project_id) throw new Refusal("project_not_found", `このセッションのプロジェクトは ${place.project_id} です。--project を付けずに実行してください`);
  if (place.github_repo === null) {
    const settings = `${place.web_origin}/p/${place.project_id}/settings?item=shared-documents`;
    throw new Refusal("shared_document_place_unset", `共有文書の保存先が決まっていません。プロジェクトのオーナーがこのページで決めると公開できます: ${settings}`);
  }
  return { place, repository: place.github_repo, git: (args, opts) => run([...GH_CREDENTIAL, ...args], opts), gh: deps.gh ?? createCommandRunner("gh", env), held: join(io.home, ".local", "state", "nd-doc") };
}

const urlOf = ({ place }: Desk, id: string): string => `${place.web_origin}/p/${place.project_id}/docs?doc=${id}`;
const folderOf = ({ place }: Desk, id: string): string => `${place.project_id}/${id}`;

function documentIdIn({ place }: Desk, url: string): string {
  const parsed = URL.canParse(url) ? new URL(url) : null;
  const id = parsed?.origin === place.web_origin && parsed.pathname === `/p/${place.project_id}/docs` ? parseId("doc", parsed.searchParams.get("doc") ?? "") : null;
  if (id === null) throw new Refusal("document_url_invalid", `このプロジェクトの共有文書の URL ではありません: ${url}`);
  return id;
}

/**
 * 共有文書に出したモックの URL を、取り次ぎの資料が指す形（`<プロジェクトの ID>/<文書の ID>`）にする（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1698）。
 * このプロジェクトの HTML の共有文書でなければ、直し方の文。GitHub から読めないだけなら、依頼を止めずに受ける
 */
export async function sharedMockRef(url: string, io: Io, deps: NdDocDeps = {}): Promise<{ readonly ref: string } | { readonly problem: string }> {
  try {
    const desk = await deskOf({ dev: false, project: undefined }, io, deps);
    const ref = folderOf(desk, documentIdIn(desk, url));
    const found = await desk.gh(["api", `repos/${desk.repository}/contents/${ref}`, "--jq", ".[].name"], { timeoutMs: COMMAND_MS }).catch(() => null);
    if (found !== null && found.code !== 0 && found.stderr.includes("HTTP 404")) throw notFound(url);
    if (found?.code === 0 && !found.stdout.split("\n").includes(FILE_NAMES.html)) return { problem: `HTML の共有文書ではないので、モックとして開けません: ${url}` };
    return { ref };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { problem: error.message };
  }
}

/** 置き場が今も private か（I40）。確かめられなければ止める。push の前に必ず通す */
async function mustBePrivate({ gh, repository }: Desk): Promise<void> {
  const result = await gh(["api", `repos/${repository}`, "--jq", ".visibility"], { timeoutMs: COMMAND_MS });
  const visibility = result.stdout.trim();
  if (result.code === 0 && visibility === "private") return;
  const reason = result.code === 0 ? `現在は ${visibility} です` : `確認できませんでした。${tail(result)}`;
  throw new Refusal("repository_not_private", `保存先の ${repository} が private のときだけ公開・削除できます。${reason}`);
}

// ---- 一時の clone ----

/** 文書の本文を除いて clone し、`work` の後に消す。本文は読むときだけ GitHub から届く。`history` が真なら履歴も取り込む */
async function withClone<T>({ git: run, repository }: Desk, history: boolean, work: (clone: Clone) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "nd-doc-"));
  try {
    const dir = join(root, "documents.git");
    const cloned = await run(["clone", "-q", "--bare", "--single-branch", "--no-tags", "--filter=blob:none", ...(history ? [] : ["--depth", "1"]), "--", `https://github.com/${repository}.git`, dir], { timeoutMs: COMMAND_MS });
    if (cloned.code !== 0) throw new Refusal("clone_failed", tail(cloned));
    const git: Git = (args, input) => run(["-C", dir, ...args], { timeoutMs: COMMAND_MS, ...(input === undefined ? {} : { input }) });
    const must = async (args: readonly string[], input?: string): Promise<string> => {
      const result = await git(args, input);
      if (result.code !== 0) throw new Refusal("git_failed", tail(result));
      return result.stdout;
    };
    const head = await git(["rev-parse", "-q", "--verify", "HEAD"]);
    return await work({ git, must, head: head.code === 0 ? head.stdout.trim() : null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type StoredFile = { readonly path: string; readonly oid: string };

/** `folder` の下のファイル。コミットが無ければ空 */
async function filesIn({ must, head }: Clone, folder: string): Promise<StoredFile[]> {
  if (head === null) return [];
  const out = await must(["ls-tree", "-r", "-z", head, "--", `${folder}/`]);
  return out.split("\0").flatMap((line) => {
    const [, oid, path] = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
    return oid === undefined || path === undefined ? [] : [{ path, oid }];
  });
}

/** フロントと同じく、HTML と Markdown が並んでいれば HTML を選ぶ */
const documentIn = (files: readonly StoredFile[]): StoredFile | undefined => files.filter(({ path }) => sharedDocumentIdOf(path) !== null).sort((a, b) => (a.path < b.path ? -1 : 1))[0];

/** 文書のバージョン。フォルダの中身から決まる値で、ほかの文書の push では変わらない。文書が無ければ null */
async function versionIn({ git, head }: Clone, folder: string): Promise<string | null> {
  if (head === null) return null;
  const result = await git(["rev-parse", "-q", "--verify", `${head}:${folder}`]);
  return result.code === 0 ? result.stdout.trim() : null;
}

const notFound = (url: string): Refusal => new Refusal("document_not_found", `共有文書が見つかりません。削除されたかもしれません: ${url}`);

// ---- 持っているバージョン ----

const heldVersion = async ({ held }: Desk, id: string): Promise<string | null> => await readFile(join(held, id), "utf8").catch(() => null);
async function hold({ held }: Desk, id: string, version: string): Promise<void> {
  await mkdir(held, { recursive: true });
  await writeFile(join(held, id), version);
}

// ---- 公開・削除 ----

/** フォルダ `folder` の中身を `blob`（null なら消す）だけに替えたコミットを push する。ほかの push とぶつかったら偽 */
async function pushFolder({ git, must, head }: Clone, old: readonly StoredFile[], next: { readonly path: string; readonly text: string } | null, message: string): Promise<boolean> {
  if (head !== null) await must(["read-tree", head]);
  const lines = old.map(({ path }) => `0 ${EMPTY_OID}\t${path}`);
  if (next !== null) lines.push(`100644 ${(await must(["hash-object", "-w", "--stdin"], next.text)).trim()}\t${next.path}`);
  await must(["update-index", "-z", "--index-info"], lines.map((line) => `${line}\0`).join(""));
  // ほかの文書の本文は手元に無いので、あるかを確かめさせない
  const tree = (await must(["write-tree", "--missing-ok"])).trim();
  if (head !== null && (await must(["rev-parse", `${head}^{tree}`])).trim() === tree) return true;
  const commit = (await must(["commit-tree", tree, ...(head === null ? [] : ["-p", head]), "-m", message])).trim();
  const branch = (await must(["symbolic-ref", "HEAD"])).trim();
  const pushed = await git(["push", "-q", "origin", `${commit}:${branch}`]);
  if (pushed.code === 0) return true;
  if (/\[rejected\]|cannot lock ref/.test(pushed.stderr)) return false;
  throw new Refusal("push_failed", tail(pushed));
}

/** 新しい clone から push し、ほかの文書の push とぶつかったら、取り込んで出し直す。private の確かめも毎回行う */
async function pushWithRetries(desk: Desk, attempt: (clone: Clone) => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries <= PUSH_RETRIES; tries += 1) {
    await mustBePrivate(desk);
    if (await withClone(desk, false, attempt)) return;
  }
  throw new Refusal("push_conflict", "ほかの公開と続けて重なりました。しばらくしてから、もう一度実行してください");
}

async function readDocument(file: string, io: Io): Promise<{ readonly name: string; readonly text: string }> {
  const format = formatOf(file);
  const found = await stat(file).catch(() => null);
  if (found?.isFile() !== true) throw new Refusal("file_not_found", `ファイルがありません: ${file}`);
  const notDocument = new Refusal("document_format_invalid", "公開できるのは、HTML（.html）か Markdown（.md）の UTF-8 のファイルだけです");
  if (format === null) throw notDocument;
  if (found.size > DOCUMENT_MAX_BYTES) throw new Refusal("document_too_large", `公開できるのは ${DOCUMENT_MAX_BYTES / 1024 / 1024} MB までです（このファイルは ${(found.size / 1024 / 1024).toFixed(1)} MB）`);
  const bytes = await readFile(file);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw notDocument;
  }
  if (text.includes("\0")) throw notDocument;
  const secret = secretShapeIn(text);
  if (secret !== null) throw new Refusal("document_has_secret", `${secret.line} 行目に、秘密の値の形をした文字（${secret.name}）があります。削除してから公開してください`);
  if (format === "html") for (const warning of warningsOf(text)) io.err(`注意: ${warning}`);
  return { name: FILE_NAMES[format], text };
}

async function publish(desk: Desk, file: string, url: string | undefined, io: Io): Promise<string> {
  const target = url === undefined ? null : documentIdIn(desk, url);
  const { name, text } = await readDocument(file, io);
  const id = target ?? newId("doc", createClock());
  const folder = folderOf(desk, id);
  const path = `${folder}/${name}`;
  await pushWithRetries(desk, async (clone) => {
    if (target !== null) {
      const current = await versionIn(clone, folder);
      if (current === null) throw notFound(urlOf(desk, id));
      if (current !== (await heldVersion(desk, id))) {
        throw new Refusal("document_changed", `取得していない新しいバージョンがあるので、上書きせずに止めました。nd-doc get '${urlOf(desk, id)}' <新しいフォルダ> で取得し、違いを合わせてから、もう一度実行してください`);
      }
    }
    if (!(await pushFolder(clone, await filesIn(clone, folder), { path, text }, `nd-doc publish ${id}`))) return false;
    await hold(desk, id, (await clone.must(["write-tree", "--missing-ok", `--prefix=${folder}/`])).trim());
    return true;
  });
  return urlOf(desk, id);
}

async function remove(desk: Desk, url: string): Promise<void> {
  const id = documentIdIn(desk, url);
  await pushWithRetries(desk, async (clone) => {
    const files = await filesIn(clone, folderOf(desk, id));
    if (files.length === 0) throw notFound(url);
    return await pushFolder(clone, files, null, `nd-doc remove ${id}`);
  });
}

// ---- 取得・一覧 ----

async function get(desk: Desk, url: string, folder: string): Promise<string> {
  const id = documentIdIn(desk, url);
  return await withClone(desk, false, async (clone) => {
    const found = documentIn(await filesIn(clone, folderOf(desk, id)));
    const version = await versionIn(clone, folderOf(desk, id));
    if (found === undefined || version === null) throw notFound(url);
    const file = join(folder, found.path.slice(dirname(found.path).length + 1));
    const text = await clone.must(["cat-file", "blob", found.oid]);
    await mkdir(folder, { recursive: true });
    await writeFile(file, text, { flag: "wx" }).catch((error: unknown) => {
      if (isErrno(error, "EEXIST")) throw new Refusal("file_exists", `${file} がすでにあります。編集中の内容を上書きしないよう、別のフォルダを指定してください`);
      throw error;
    });
    await hold(desk, id, version);
    return file;
  });
}

async function list(desk: Desk): Promise<string[]> {
  return await withClone(desk, true, async (clone) => {
    const stored = await filesIn(clone, desk.place.project_id);
    const ids = [...new Set(stored.flatMap(({ path }) => sharedDocumentIdOf(path) ?? []))];
    if (clone.head === null || ids.length === 0) return [];
    const documents = ids.map((id) => ({ id, file: documentIn(stored.filter(({ path }) => path.startsWith(`${folderOf(desk, id)}/`)))! }));
    // 題に要る本文を、1 回でまとめて取り寄せる
    await clone.must(["-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin"], documents.map(({ file }) => `${file.oid}\n`).join(""));
    const updated = await updatedTimes(clone, clone.head, desk.place.project_id);
    const rows: { readonly at: string; readonly line: string }[] = [];
    for (const { id, file } of documents) {
      const title = titleOf(formatOf(file.path)!, await clone.must(["cat-file", "blob", file.oid])) ?? id;
      const at = updated.get(id) ?? "";
      rows.push({ at, line: `${at}\t${title}\t${urlOf(desk, id)}` });
    }
    return rows.sort((a, b) => b.at.localeCompare(a.at)).map(({ line }) => line);
  });
}

/** 文書ごとの、最後に直した時刻（UTC）。履歴は新しい順に出るので、最初に見つけたものを採る */
async function updatedTimes({ must }: Clone, head: string, projectId: string): Promise<ReadonlyMap<string, string>> {
  const out = await must(["log", "--format=commit %ct", "--name-only", "--no-renames", head, "--", `${projectId}/`]);
  const found = new Map<string, string>();
  let at = "";
  for (const line of out.split("\n")) {
    const seconds = /^commit (\d+)$/.exec(line)?.[1];
    if (seconds !== undefined) at = new Date(Number(seconds) * 1000).toISOString();
    const id = sharedDocumentIdOf(line);
    if (id !== null && !found.has(id)) found.set(id, at);
  }
  return found;
}
