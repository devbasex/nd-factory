import { DEFAULT_DOC_PATHS, DOCUMENT_MAX_BYTES, documentOutline, OUTLINE_FILE, type OutlineNode } from "@nd-factory/contracts/document-outline";
import { imageTypeOf } from "@nd-factory/contracts/image-type";
import { IMAGE_MAX_BYTES, type OPERATIONS } from "@nd-factory/contracts/operations";
import type { ResultOf } from "@nd-factory/contracts/operation";
import { repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { repoPath } from "@nd-factory/contracts/values";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { formatOf, titleOf } from "@nd-factory/core/document-title";
import { type Failed, failed, failedAtLimit } from "../teams/rules.ts";
import type { ByteCache } from "./byte-cache.ts";
import { excerptOf, foldedOf, searchableOf } from "./document-search.ts";
import { type ContentsScope, type GithubApp, type GithubContents, GithubContentsError } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { loadAll, projectPk } from "./rows.ts";

// documents.list・documents.get・documents.image・documents.search（docs/nd-factory/detail/documents.md）。
// リポジトリの中身は GitHub が正本で、表にも S3 にも置かない。控えるのは、内容で決まる ID（コミット・ツリー・本文）で引くものだけ

type ListOp = Extract<(typeof OPERATIONS)[number], { name: "documents.list" }>;
export type DocumentSet = Extract<ResultOf<ListOp>, { ok: true }>["items"][number];
type Entry = DocumentSet["documents"][number];
type DocumentEntry = Extract<Entry, { kind: "document" }>;
type SearchOp = Extract<(typeof OPERATIONS)[number], { name: "documents.search" }>;
export type SearchResult = Extract<ResultOf<SearchOp>, { ok: true }>["item"];
export type File = { readonly path: string; readonly oid: string; readonly size: number };

export const MAX_DOCUMENTS = 1000;
// 題と検索のために本文を読む文書の上限
const MAX_TITLED = 300;
const MAX_TITLED_BYTES = 5 * 1024 * 1024;
// 1 回の GraphQL でまとめて読む本文の上限
const BATCH_DOCUMENTS = 50;
const BATCH_BYTES = 1024 * 1024;
// Pull Request の変えたファイルを読む上限（1 回の GraphQL で 100 件。API の関数の 10 秒に収める）
const CHANGES_PER_PAGE = 100;
const MAX_CHANGE_PAGES = 5;
const MAX_MATCHES = 50;
// フォルダの最後のコミットを、1 回の GraphQL で読む数。GitHub は履歴をたどるので、小さく分けて並べて読む
const BATCH_HISTORIES = 20;

export const refuse = (reason: string, status = 409): HandlerOutput => ({ result: failed(status, reason), writes: [] });

export const directoryOf = (place: string): string => (place === "." ? "" : `${place}/`);
export const placesOf = (repository: RepositoryRow): readonly string[] => repository.doc_paths ?? DEFAULT_DOC_PATHS;

export const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});
export const unexpected = (): Error => new Error("GitHub のリポジトリの中身の形が違う");

export function textOf(value: unknown): string {
  if (typeof value !== "string") throw unexpected();
  return value;
}

async function repositoryNamed(db: Db, projectId: string, name: string): Promise<RepositoryRow | null> {
  const rows = await loadAll<RepositoryRow>(db, repositoryCodec, projectPk(projectId), "REPO#");
  return rows.find(({ row }) => row.github_repo.toLowerCase() === name.toLowerCase())?.row ?? null;
}

// 読む版。expression は Git の版の式で、null は既定のブランチ。branch はブランチの版のときだけ持つ
type Version = { readonly expression: string | null; readonly branch: string | null; readonly pull: number | null };

export const branchVersion = (branch: string): Version => ({ expression: `refs/heads/${branch}`, branch, pull: null });

// 版の書き方（contracts の documentRef）を解く。省くと、持ち主の決めたブランチ
function versionOf(text: string | undefined, branch: string | undefined): Version {
  if (text === undefined) return branch === undefined ? { expression: null, branch: null, pull: null } : branchVersion(branch);
  const at = text.indexOf(":");
  const [kind, value] = [text.slice(0, at), text.slice(at + 1)];
  if (kind === "branch") return branchVersion(value);
  if (kind === "tag") return { expression: `refs/tags/${value}`, branch: null, pull: null };
  if (kind === "pr") return { expression: `refs/pull/${value}/head`, branch: null, pull: Number(value) };
  return { expression: value, branch: null, pull: null };
}

// Pull Request。changed は足したか変えたファイルのパス
type Pull = { readonly number: number; readonly fromFork: boolean; readonly changed: readonly string[]; readonly truncated: boolean };
type Head = { readonly branch: string | null; readonly commit: string; readonly committedAt: string; readonly trees: readonly (string | null)[]; readonly pull: Pull | null };

const FILES = `files(first: ${CHANGES_PER_PAGE}, after: $after) { nodes { path changeType } pageInfo { hasNextPage endCursor } }`;

// 変えたファイルの 1 ページ目から続きを読む。Pull Request の先頭が開くコミットと違えば、変えたファイルの対応が取れないので使わない
async function pullOf(github: GithubContents, number: number, first: Readonly<Record<string, unknown>>, commit: string): Promise<Pull> {
  const fromFork = first["isCrossRepository"] === true;
  if (first["headRefOid"] !== commit) return { number, fromFork, changed: [], truncated: true };
  const changed: string[] = [];
  let page = recordOf(first["files"]);
  for (let read = 1; ; read += 1) {
    if (!Array.isArray(page["nodes"])) throw unexpected();
    changed.push(...page["nodes"].map(recordOf).filter((file) => file["changeType"] !== "DELETED").map((file) => textOf(file["path"])));
    const { hasNextPage, endCursor } = recordOf(page["pageInfo"]);
    if (hasNextPage !== true) return { number, fromFork, changed, truncated: false };
    if (read === MAX_CHANGE_PAGES) return { number, fromFork, changed, truncated: true };
    const next = await github.query(`pull: pullRequest(number: $number) { ${FILES} }`, ", $number: Int!, $after: String", { number, after: endCursor });
    page = recordOf(recordOf(next["pull"])["files"]);
  }
}

// 版のコミットと、文書の置き場ごとのツリーの ID。版が無ければ null、この版に無い置き場は ID が null
export async function headOf(github: GithubContents, version: Version, places: readonly string[]): Promise<Head | null> {
  const directories = places.flatMap((place, k) => (place === "." ? [] : [[`p${k}`, place] as const]));
  const files = directories.map(([name]) => `${name}: file(path: $${name}) { object { ... on Tree { oid } } }`).join(" ");
  const fields = `... on Commit { oid committedDate tree { oid } ${files} }`;
  const { expression, pull } = version;
  const found = await github.query(
    [
      expression === null ? `head: defaultBranchRef { name target { ${fields} } }` : `head: object(expression: $version) { ${fields} }`,
      ...(pull === null ? [] : [`pull: pullRequest(number: $number) { headRefOid isCrossRepository ${FILES} }`]),
    ].join(" "),
    [...(expression === null ? [] : [", $version: String!"]), ...(pull === null ? [] : [", $number: Int!, $after: String"]), ...directories.map(([name]) => `, $${name}: String!`)].join(""),
    // 注釈つきのタグは、指すコミットまでたどる
    { ...Object.fromEntries(directories), ...(expression === null ? {} : { version: `${expression}^{commit}` }), ...(pull === null ? {} : { number: pull, after: null }) },
  );
  if (found["head"] == null || (pull !== null && found["pull"] == null)) return null;
  const head = recordOf(found["head"]);
  const commit = recordOf(expression === null ? head["target"] : head);
  const trees = places.map((place, k) => {
    const oid = recordOf(place === "." ? commit["tree"] : recordOf(commit[`p${k}`])["object"])["oid"];
    return typeof oid === "string" ? oid : null;
  });
  const oid = textOf(commit["oid"]);
  return {
    branch: expression === null ? textOf(head["name"]) : version.branch,
    commit: oid,
    committedAt: new Date(textOf(commit["committedDate"])).toISOString(),
    trees,
    pull: pull === null ? null : await pullOf(github, pull, recordOf(found["pull"]), oid),
  };
}

// Pull Request が変えた、文書の置き場の外の文書のパス
const outsidePathsOf = (pull: Pull, places: readonly string[]): string[] => pull.changed.filter((path) => formatOf(path) !== null && repoPath.safeParse(path).success && !isWithin(path, places));

async function filesAt(github: GithubContents, commit: string, paths: readonly string[]): Promise<File[]> {
  if (paths.length === 0) return [];
  const variables = Object.fromEntries(paths.map((path, k) => [`f${k}`, `${commit}:${path}`]));
  const found = await github.query(paths.map((_, k) => `f${k}: object(expression: $f${k}) { ... on Blob { oid byteSize } }`).join(" "), paths.map((_, k) => `, $f${k}: String!`).join(""), variables);
  return paths.flatMap((path, k) => {
    const { oid, byteSize } = recordOf(found[`f${k}`]);
    return typeof oid === "string" ? [{ path, oid, size: Number(byteSize) }] : [];
  });
}

type Tree = { readonly files: readonly File[]; readonly truncated: boolean };

// ツリーの下の、文書と、直下の目次のファイル。パスはツリーからの相対
export async function treeOf(github: GithubContents, oid: string, cache: ByteCache): Promise<Tree> {
  const key = `tree:${oid}`;
  const hit = cache.get(key);
  if (hit !== undefined) return JSON.parse(hit) as Tree;
  const { tree, truncated } = await github.get(`/git/trees/${oid}?recursive=1`);
  if (!Array.isArray(tree)) throw unexpected();
  const files = tree.map(recordOf).flatMap((entry): File[] => {
    const path = textOf(entry["path"]);
    if (entry["type"] !== "blob" || (formatOf(path) === null && path !== OUTLINE_FILE)) return [];
    return [{ path, oid: textOf(entry["sha"]), size: Number(entry["size"] ?? 0) }];
  });
  const found = { files, truncated: truncated === true };
  cache.set(key, JSON.stringify(found));
  return found;
}

// 本文の ID で引く本文。partial は、GitHub が途中で切った本文の ID
type Bodies = { readonly texts: ReadonlyMap<string, string>; readonly partial: ReadonlySet<string> };

// 本文をまとめて読む。文字でない本文は入らない。途中で切れた大きな本文は控えない
export async function bodiesOf(github: GithubContents, files: readonly File[], cache: ByteCache): Promise<Bodies> {
  const bodies = new Map<string, string>();
  const partial = new Set<string>();
  const wanted = new Map<string, File>();
  for (const file of files) {
    const hit = cache.get(`blob:${file.oid}`);
    if (hit === undefined) wanted.set(file.oid, file);
    else bodies.set(file.oid, hit);
  }
  const batches: File[][] = [];
  let bytes = Infinity;
  for (const file of wanted.values()) {
    const last = batches.at(-1);
    if (last === undefined || last.length >= BATCH_DOCUMENTS || bytes + file.size > BATCH_BYTES) {
      batches.push([file]);
      bytes = file.size;
    } else {
      last.push(file);
      bytes += file.size;
    }
  }
  await Promise.all(
    batches.map(async (batch) => {
      const found = await github.query(batch.map(({ oid }, k) => `b${k}: object(oid: ${JSON.stringify(oid)}) { ... on Blob { text isTruncated } }`).join(" "));
      batch.forEach(({ oid }, k) => {
        const { text, isTruncated } = recordOf(found[`b${k}`]);
        if (typeof text !== "string") return;
        bodies.set(oid, text);
        if (isTruncated === true) partial.add(oid);
        else cache.set(`blob:${oid}`, text);
      });
    }),
  );
  return { texts: bodies, partial };
}

// フォルダごとの、最後のコミットの時刻
export async function updatedAtOf(github: GithubContents, repository: string, { commit, committedAt }: Pick<Head, "commit" | "committedAt">, folders: readonly string[], cache: ByteCache): Promise<ReadonlyMap<string, string>> {
  const found = new Map<string, string>([[".", committedAt]]);
  const keyOf = (folder: string) => `updated:${repository}@${commit}:${folder}`;
  const wanted = [...new Set(folders)].filter((folder) => {
    const hit = cache.get(keyOf(folder));
    if (hit !== undefined) found.set(folder, hit);
    return !found.has(folder);
  });
  const batches = Array.from({ length: Math.ceil(wanted.length / BATCH_HISTORIES) }, (_, k) => wanted.slice(k * BATCH_HISTORIES, (k + 1) * BATCH_HISTORIES));
  await Promise.all(
    batches.map(async (batch) => {
      const fields = batch.map((_, k) => `h${k}: history(first: 1, path: $h${k}) { nodes { committedDate } }`).join(" ");
      const { at } = await github.query(`at: object(oid: ${JSON.stringify(commit)}) { ... on Commit { ${fields} } }`, batch.map((_, k) => `, $h${k}: String!`).join(""), Object.fromEntries(batch.map((folder, k) => [`h${k}`, folder])));
      batch.forEach((folder, k) => {
        const { nodes } = recordOf(recordOf(at)[`h${k}`]);
        const date = Array.isArray(nodes) ? recordOf(nodes[0])["committedDate"] : undefined;
        if (typeof date !== "string") return;
        const iso = new Date(date).toISOString();
        found.set(folder, iso);
        cache.set(keyOf(folder), iso);
      });
    }),
  );
  return found;
}

function outlineOf(text: string | undefined): readonly OutlineNode[] | null {
  try {
    const parsed = documentOutline.safeParse(JSON.parse(text ?? ""));
    return parsed.success ? parsed.data.documents : null;
  } catch {
    return null;
  }
}

// 題のために本文を読む文書。上限を超えた残りは、ファイルの名前で出す
export function titledOf(documents: readonly File[]): File[] {
  let bytes = 0;
  return documents.slice(0, MAX_TITLED).filter((file) => (bytes += file.size) <= MAX_TITLED_BYTES);
}

export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const byPath = (a: File, b: File): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// 目次の順に並べ、目次に無い文書を後ろに足す。目次が無ければ（null）パスの順
function entriesOf(files: readonly File[], outline: readonly OutlineNode[] | null, directory: string, rowOf: (file: File, depth: number, listed: boolean, title?: string) => Entry): { listed: Entry[]; rest: Entry[] } {
  const left = new Map([...files].sort(byPath).map((file) => [file.path, file]));
  const listed: Entry[] = [];
  const add = (nodes: readonly OutlineNode[], depth: number): void => {
    for (const { title, path: relative, children = [] } of nodes) {
      const path = relative === undefined ? undefined : `${directory}${relative}`;
      const file = path === undefined ? undefined : left.get(path);
      if (file !== undefined) {
        listed.push(rowOf(file, depth, true, title));
        left.delete(file.path);
      } else if (path !== undefined) listed.push({ kind: "missing", depth, title: title ?? baseName(path), path });
      else if (title !== undefined) listed.push({ kind: "group", depth, title });
      add(children, depth + 1);
    }
  };
  if (outline !== null) add(outline, 0);
  const rest = [...left.values()].map((file) => rowOf(file, 0, outline === null));
  return outline === null ? { listed: rest, rest: [] } : { listed, rest };
}

const isInPlaces = (path: string, places: readonly string[]): boolean => places.some((place) => path.startsWith(directoryOf(place)));
const isWithin = (path: string, places: readonly string[]): boolean => formatOf(path) !== null && isInPlaces(path, places);

// GitHub を読む前に、登録したリポジトリかと、App が今そのリポジトリを読めるかを確かめる。控えた中身も、その後にだけ使う
async function reading(
  deps: ProjectModuleDeps,
  db: Db,
  item: { readonly project_id: string; readonly repository: string },
  scope: ContentsScope,
  read: (github: GithubContents, repository: RepositoryRow) => Promise<HandlerOutput>,
): Promise<HandlerOutput> {
  const repository = await repositoryNamed(db, item.project_id, item.repository);
  return repository === null ? refuse("repo_not_in_project") : readingAt(deps, repository, scope, (github) => read(github, repository));
}

// App が今そのリポジトリを読めるかを確かめてから読む。GitHub の断りは理由にして返す
export async function readingAt(
  deps: { readonly github?: Pick<GithubApp, "contents"> | null },
  { installation_id, github_repo }: Pick<RepositoryRow, "installation_id" | "github_repo">,
  scope: ContentsScope,
  read: (github: GithubContents) => Promise<HandlerOutput>,
): Promise<HandlerOutput> {
  if (deps.github == null) return refuse("documents_unreadable");
  try {
    return await read(await deps.github.contents(installation_id, github_repo, scope));
  } catch (error) {
    if (!(error instanceof GithubContentsError)) throw error;
    return error.cause === "rate" ? refuse("github_rate_limited", 503) : refuse("documents_unreadable");
  }
}

export type Reading = { readonly set: DocumentSet; readonly oids: ReadonlyMap<string, string>; readonly bodies: Bodies };

const scopeOf = (pull: number | null | undefined): ContentsScope => (pull == null ? "contents" : "contents_and_pulls");
// 置き場はプロジェクトごとに違うので、同じリポジトリでもプロジェクトで分ける
const outsideKey = (repository: RepositoryRow, commit: string, pull: number): string => `outside:${repository.project_id}:${repository.github_repo}@${commit}#${pull}`;

// 1 つの版の文書の一覧と、題のために読んだ本文。版が無ければ null
async function readingOf(github: GithubContents, repository: RepositoryRow, version: Version, cache: ByteCache): Promise<Reading | null> {
  const places = placesOf(repository);
  const head = await headOf(github, version, places);
  if (head === null) return null;

  const outsidePaths = head.pull === null ? [] : outsidePathsOf(head.pull, places);
  if (head.pull !== null && outsidePaths.length > 0) cache.set(outsideKey(repository, head.commit, head.pull.number), JSON.stringify(outsidePaths));
  const [outside, ...trees] = await Promise.all([
    filesAt(github, head.commit, outsidePaths),
    ...head.trees.map(async (oid): Promise<Tree> => (oid === null ? { files: [], truncated: false } : treeOf(github, oid, cache))),
  ]);
  // 重なる置き場（docs と docs/api など）の文書は、先の置き場にだけ出す
  const seen = new Set<string>();
  let room = MAX_DOCUMENTS - outside.length;
  let truncated = trees.some((tree) => tree.truncated);
  const perPlace = places.map((place, k) => {
    // 制御文字などの入った名前は、URL と API の形に載らないので出さない
    const files = trees[k]!.files.map((file) => ({ ...file, path: `${directoryOf(place)}${file.path}` })).filter(({ path }) => repoPath.safeParse(path).success);
    const fresh = files.filter((file) => formatOf(file.path) !== null && !seen.has(file.path)).sort(byPath);
    for (const { path } of fresh) seen.add(path);
    const documents = fresh.slice(0, room);
    if (documents.length < fresh.length) truncated = true;
    room -= documents.length;
    return { directory: directoryOf(place), documents, outline: files.find((file) => file.path === `${directoryOf(place)}${OUTLINE_FILE}`) };
  });

  const documents = [...outside, ...perPlace.flatMap((place) => place.documents)];
  const titled = titledOf(documents);
  const bodies = await bodiesOf(github, [...perPlace.flatMap(({ outline }) => (outline === undefined ? [] : [outline])), ...titled], cache);
  const changed = new Set(head.pull?.changed);
  const rowOf = (file: File, depth: number, listed: boolean, title?: string): DocumentEntry => {
    const format = formatOf(file.path)!;
    return { kind: "document", depth, title: title ?? titleOf(format, bodies.texts.get(file.oid) ?? "") ?? baseName(file.path), path: file.path, format, size: file.size, listed, changed: changed.has(file.path) };
  };

  const outlineErrors: string[] = [];
  const sections = perPlace.map(({ directory, documents: files, outline }) => {
    const nodes = outline === undefined ? null : outlineOf(bodies.texts.get(outline.oid));
    if (outline !== undefined && nodes === null) outlineErrors.push(outline.path);
    return entriesOf(files, nodes, directory, rowOf);
  });
  const oids = new Map(documents.map(({ path, oid }) => [path, oid]));
  cache.set(`commit:${repository.github_repo}@${head.commit}`, JSON.stringify([...oids]));
  const set: DocumentSet = {
    project_id: repository.project_id,
    repository: repository.github_repo,
    branch: head.branch,
    commit: head.commit,
    committed_at: head.committedAt,
    pull_request: head.pull === null ? null : { number: head.pull.number, from_fork: head.pull.fromFork, changes_truncated: head.pull.truncated },
    documents: [...sections.flatMap((s) => s.listed), ...sections.flatMap((s) => s.rest), ...outside.sort(byPath).map((file) => rowOf(file, 0, false))],
    outline_errors: outlineErrors,
    truncated,
    untitled: documents.length - titled.length,
  };
  return { set, oids, bodies };
}

// 題・パス・本文に、続いた文字で当たる文書。題かパスに当たったものを先に並べる
export function searchIn({ set, oids, bodies }: Reading, query: string): Pick<SearchResult, "matches" | "truncated" | "unsearched"> {
  const wanted = foldedOf(query);
  const documents = set.documents.filter((entry) => entry.kind === "document");
  const named: SearchResult["matches"] = [];
  const inBody: SearchResult["matches"] = [];
  let unsearched = 0;
  for (const { title, path, format } of documents) {
    const oid = oids.get(path)!;
    const text = bodies.texts.get(oid);
    if (text === undefined || bodies.partial.has(oid)) unsearched += 1;
    const excerpt = text === undefined ? null : excerptOf(searchableOf(format, text), wanted);
    if (foldedOf(title).includes(wanted) || foldedOf(path).includes(wanted)) named.push({ title, path, format, excerpt });
    else if (excerpt !== null) inBody.push({ title, path, format, excerpt });
  }
  const matches = [...named, ...inBody];
  return { matches: matches.slice(0, MAX_MATCHES), truncated: matches.length > MAX_MATCHES, unsearched };
}

// 1 つの本文を GraphQL で読む項目と、その応答から本文の文字を取り出す関数。開けなければ、その理由
export const BLOB_FIELDS = "oid byteSize isBinary isTruncated text";
export async function blobTextOf(github: GithubContents, blob: Readonly<Record<string, unknown>>): Promise<{ readonly text: string } | { readonly refused: Failed }> {
  if (Number(blob["byteSize"]) > DOCUMENT_MAX_BYTES) return { refused: failedAtLimit(409, "document_too_large", Number(blob["byteSize"]), DOCUMENT_MAX_BYTES) };
  if (blob["isBinary"] === true || typeof blob["text"] !== "string") return { refused: failed(409, "document_not_text") };
  // GraphQL は大きな本文を途中で切るので、REST で読み直す
  const text = blob["isTruncated"] === true ? utf8Of(textOf((await github.get(`/git/blobs/${textOf(blob["oid"])}`))["content"])) : blob["text"];
  return text === null ? { refused: failed(409, "document_not_text") } : { text };
}

type ImageOp = Extract<(typeof OPERATIONS)[number], { name: "documents.image" }>;
type DocumentImage = Extract<ResultOf<ImageOp>, { ok: true }>["item"];

type Opened = { readonly project_id: string; readonly repository: string; readonly commit: string; readonly pull_request?: number };

export function createDocumentHandlers(deps: ProjectModuleDeps, cache: ByteCache): Readonly<Record<"documents.list" | "documents.get" | "documents.image" | "documents.search", Handler>> {
  // 開いている版の Pull Request が変えた、文書の置き場の外の文書か。一覧を返した関数の控えが無ければ、GitHub に聞き直す
  const isChangedOutside = async (github: GithubContents, repository: RepositoryRow, { commit, pull_request: pull }: Opened, path: string): Promise<boolean> => {
    if (pull === undefined || formatOf(path) === null) return false;
    const known = cache.get(outsideKey(repository, commit, pull));
    if (known !== undefined) return (JSON.parse(known) as string[]).includes(path);
    const head = await headOf(github, { expression: commit, branch: null, pull }, []);
    return head?.pull != null && outsidePathsOf(head.pull, placesOf(repository)).includes(path);
  };

  return {
    "documents.list": async (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly repository: string; readonly ref?: string };
      const { pull } = versionOf(item.ref, undefined);
      return reading(deps, ctx.db, item, scopeOf(pull), async (github, repository) => {
        const found = await readingOf(github, repository, versionOf(item.ref, repository.doc_branch), cache);
        return found === null ? refuse("version_not_found") : { result: { ok: true, items: [found.set], next_cursor: null }, writes: [] };
      });
    },

    "documents.search": async (raw, ctx) => {
      const item = raw as Opened & { readonly query: string };
      const { commit, pull_request: pull } = item;
      return reading(deps, ctx.db, item, scopeOf(pull), async (github, repository) => {
        const found = await readingOf(github, repository, { expression: commit, branch: null, pull: pull ?? null }, cache);
        if (found === null) return refuse("version_not_found");
        const result: SearchResult = { project_id: item.project_id, repository: repository.github_repo, commit, ...searchIn(found, item.query) };
        return { result: { ok: true, item: result }, writes: [] };
      });
    },

    "documents.image": async (raw, ctx) => {
      const item = raw as Opened & { readonly path: string };
      const { commit, path, pull_request: pull } = item;
      return reading(deps, ctx.db, item, scopeOf(pull), async (github, repository) => {
        const media_type = imageTypeOf(path);
        if (media_type === null) return refuse("document_not_found");
        // 文書と同じく、置き場の中か、開く版の Pull Request が変えたものだけを見せる
        if (!isInPlaces(path, placesOf(repository))) {
          const head = pull === undefined ? null : await headOf(github, { expression: commit, branch: null, pull }, []);
          if (head?.pull?.changed.includes(path) !== true) return refuse("document_not_found");
        }
        const found = await github.query("file: object(expression: $expression) { ... on Blob { oid byteSize } }", ", $expression: String!", { expression: `${commit}:${path}` });
        const { oid, byteSize } = recordOf(found["file"]);
        if (typeof oid !== "string" || Number(byteSize) === 0) return refuse("document_not_found");
        if (Number(byteSize) > IMAGE_MAX_BYTES) return { result: failedAtLimit(409, "document_too_large", Number(byteSize), IMAGE_MAX_BYTES), writes: [] };
        // GitHub は base64 を行で折って返す
        const data = textOf((await github.get(`/git/blobs/${oid}`))["content"]).replaceAll("\n", "");
        const image: DocumentImage = { project_id: item.project_id, repository: repository.github_repo, commit, path, media_type, data };
        return { result: { ok: true, item: image }, writes: [] };
      });
    },

    "documents.get": async (raw, ctx) => {
      const item = raw as Opened & { readonly path: string };
      return reading(deps, ctx.db, item, scopeOf(item.pull_request), async (github, repository) => {
        // GitHub を見られないメンバーに、文書でないファイルを見せない
        if (!isWithin(item.path, placesOf(repository)) && !(await isChangedOutside(github, repository, item, item.path))) return refuse("document_not_found");
        const answer = (text: string): HandlerOutput => ({
          result: { ok: true, item: { project_id: item.project_id, repository: repository.github_repo, commit: item.commit, path: item.path, format: formatOf(item.path), text } },
          writes: [],
        });

        const known = cache.get(`commit:${repository.github_repo}@${item.commit}`);
        const oid = known === undefined ? undefined : new Map(JSON.parse(known) as [string, string][]).get(item.path);
        const hit = oid === undefined ? undefined : cache.get(`blob:${oid}`);
        if (hit !== undefined) return answer(hit);

        const found = await github.query(`file: object(expression: $expression) { ... on Blob { ${BLOB_FIELDS} } }`, ", $expression: String!", { expression: `${item.commit}:${item.path}` });
        const blob = recordOf(found["file"]);
        // 無いパスは null、ディレクトリは Blob の値を持たない
        if (typeof blob["oid"] !== "string") return refuse("document_not_found");
        const read = await blobTextOf(github, blob);
        if ("refused" in read) return { result: read.refused, writes: [] };
        cache.set(`blob:${blob["oid"]}`, read.text);
        return answer(read.text);
      });
    },
  };
}

// base64 の本文を UTF-8 として読む。読めなければ null
function utf8Of(base64: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(base64, "base64"));
  } catch {
    return null;
  }
}
