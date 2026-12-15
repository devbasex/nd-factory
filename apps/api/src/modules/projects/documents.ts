import { DEFAULT_DOC_PATHS, documentOutline, OUTLINE_FILE, type OutlineNode } from "@nd-factory/contracts/document-outline";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { ResultOf } from "@nd-factory/contracts/operation";
import { repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { repoPath } from "@nd-factory/contracts/values";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { failed } from "../teams/rules.ts";
import { type ByteCache, createByteCache } from "./byte-cache.ts";
import { titleOf } from "./document-title.ts";
import { type GithubContents, GithubContentsError } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { loadAll, projectPk } from "./rows.ts";

// documents.list・documents.get（docs/nd-factory/detail/documents.md）。
// リポジトリの中身は GitHub が正本で、表にも S3 にも置かない。控えるのは、内容で決まる ID（コミット・ツリー・本文）で引くものだけ

type ListOp = Extract<(typeof OPERATIONS)[number], { name: "documents.list" }>;
type DocumentSet = Extract<ResultOf<ListOp>, { ok: true }>["items"][number];
type Entry = DocumentSet["documents"][number];
type Format = "markdown" | "html";
type File = { readonly path: string; readonly oid: string; readonly size: number };

const FORMATS: Readonly<Record<string, Format>> = { md: "markdown", markdown: "markdown", html: "html", htm: "html" };
// 1 つの文書の上限。Lambda の応答の上限（6 MB）に収める
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
const MAX_DOCUMENTS = 1000;
// 題を読むために本文を読む文書の上限
const MAX_TITLED = 300;
const MAX_TITLED_BYTES = 5 * 1024 * 1024;
// 1 回の GraphQL でまとめて読む本文の上限
const BATCH_DOCUMENTS = 50;
const BATCH_BYTES = 1024 * 1024;
const CACHE_BYTES = 32 * 1024 * 1024;

const refuse = (reason: string, status = 409): HandlerOutput => ({ result: failed(status, reason), writes: [] });

const formatOf = (path: string): Format | null => FORMATS[/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ""] ?? null;
const directoryOf = (place: string): string => (place === "." ? "" : `${place}/`);
const placesOf = (repository: RepositoryRow): readonly string[] => repository.doc_paths ?? DEFAULT_DOC_PATHS;

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {});
const unexpected = (): Error => new Error("GitHub のリポジトリの中身の形が違う");

function textOf(value: unknown): string {
  if (typeof value !== "string") throw unexpected();
  return value;
}

async function repositoryNamed(db: Db, projectId: string, name: string): Promise<RepositoryRow | null> {
  const rows = await loadAll<RepositoryRow>(db, repositoryCodec, projectPk(projectId), "REPO#");
  return rows.find(({ row }) => row.github_repo.toLowerCase() === name.toLowerCase())?.row ?? null;
}

type Head = { readonly branch: string; readonly commit: string; readonly committedAt: string; readonly trees: readonly (string | null)[] };

// 読むブランチの先頭のコミットと、文書の置き場ごとのツリーの ID。ブランチが無ければ null、この版に無い置き場は ID が null
async function headOf(github: GithubContents, branch: string | undefined, places: readonly string[]): Promise<Head | null> {
  const directories = places.flatMap((place, k) => (place === "." ? [] : [[`p${k}`, place] as const]));
  const files = directories.map(([name]) => `${name}: file(path: $${name}) { object { ... on Tree { oid } } }`).join(" ");
  const ref = branch === undefined ? "defaultBranchRef" : "ref(qualifiedName: $ref)";
  const found = await github.query(
    `head: ${ref} { name target { ... on Commit { oid committedDate tree { oid } ${files} } } }`,
    `${branch === undefined ? "" : ", $ref: String!"}${directories.map(([name]) => `, $${name}: String!`).join("")}`,
    { ...Object.fromEntries(directories), ...(branch === undefined ? {} : { ref: `refs/heads/${branch}` }) },
  );
  if (found["head"] === null) return null;
  const { name, target } = recordOf(found["head"]);
  const commit = recordOf(target);
  const trees = places.map((place, k) => {
    const oid = recordOf(place === "." ? commit["tree"] : recordOf(commit[`p${k}`])["object"])["oid"];
    return typeof oid === "string" ? oid : null;
  });
  return { branch: textOf(name), commit: textOf(commit["oid"]), committedAt: new Date(textOf(commit["committedDate"])).toISOString(), trees };
}

type Tree = { readonly files: readonly File[]; readonly truncated: boolean };

// ツリーの下の、文書と、直下の目次のファイル。パスはツリーからの相対
async function treeOf(github: GithubContents, oid: string, cache: ByteCache): Promise<Tree> {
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

// 本文をまとめて読む。文字でない本文は入らない。GitHub が途中で切った大きな本文は、題だけに使い、控えない
async function bodiesOf(github: GithubContents, files: readonly File[], cache: ByteCache): Promise<ReadonlyMap<string, string>> {
  const bodies = new Map<string, string>();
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
        if (isTruncated !== true) cache.set(`blob:${oid}`, text);
      });
    }),
  );
  return bodies;
}

function outlineOf(text: string | undefined): readonly OutlineNode[] | null {
  try {
    const parsed = documentOutline.safeParse(JSON.parse(text ?? ""));
    return parsed.success ? parsed.data.documents : null;
  } catch {
    return null;
  }
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const byPath = (a: File, b: File): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

// 目次の順に並べ、目次に無い文書を後ろに足す。目次が無ければ（null）パスの順
function entriesOf(files: readonly File[], outline: readonly OutlineNode[] | null, directory: string, titleFor: (file: File) => string): { listed: Entry[]; rest: Entry[] } {
  const left = new Map([...files].sort(byPath).map((file) => [file.path, file]));
  const listed: Entry[] = [];
  const add = (nodes: readonly OutlineNode[], depth: number): void => {
    for (const { title, path: relative, children = [] } of nodes) {
      const path = relative === undefined ? undefined : `${directory}${relative}`;
      const file = path === undefined ? undefined : left.get(path);
      if (file !== undefined) {
        listed.push({ kind: "document", depth, title: title ?? titleFor(file), path: file.path, format: formatOf(file.path)!, size: file.size, listed: true });
        left.delete(file.path);
      } else if (path !== undefined) listed.push({ kind: "missing", depth, title: title ?? baseName(path), path });
      else if (title !== undefined) listed.push({ kind: "group", depth, title });
      add(children, depth + 1);
    }
  };
  if (outline !== null) add(outline, 0);
  const rest = [...left.values()].map((file): Entry => ({ kind: "document", depth: 0, title: titleFor(file), path: file.path, format: formatOf(file.path)!, size: file.size, listed: outline === null }));
  return outline === null ? { listed: rest, rest: [] } : { listed, rest };
}

function isWithin(path: string, places: readonly string[]): boolean {
  return formatOf(path) !== null && places.some((place) => path.startsWith(directoryOf(place)));
}

// GitHub を読む前に、登録したリポジトリかと、App が今そのリポジトリを読めるかを確かめる。控えた中身も、その後にだけ使う
async function reading(
  deps: ProjectModuleDeps,
  db: Db,
  item: { readonly project_id: string; readonly repository: string },
  read: (github: GithubContents, repository: RepositoryRow) => Promise<HandlerOutput>,
): Promise<HandlerOutput> {
  const repository = await repositoryNamed(db, item.project_id, item.repository);
  if (repository === null) return refuse("repo_not_in_project");
  if (deps.github === null) return refuse("documents_unreadable");
  try {
    return await read(await deps.github.contents(repository.installation_id, repository.github_repo), repository);
  } catch (error) {
    if (!(error instanceof GithubContentsError)) throw error;
    return error.cause === "rate" ? refuse("github_rate_limited", 503) : refuse("documents_unreadable");
  }
}

export function createDocumentHandlers(deps: ProjectModuleDeps): Readonly<Record<"documents.list" | "documents.get", Handler>> {
  const cache = createByteCache(CACHE_BYTES);

  return {
    "documents.list": async (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly repository: string };
      return reading(deps, ctx.db, item, async (github, repository) => {
        const places = placesOf(repository);
        const head = await headOf(github, repository.doc_branch, places);
        if (head === null) return refuse("version_not_found");

        const trees = await Promise.all(head.trees.map((oid) => (oid === null ? { files: [], truncated: false } : treeOf(github, oid, cache))));
        // 重なる置き場（docs と docs/api など）の文書は、先の置き場にだけ出す
        const seen = new Set<string>();
        let room = MAX_DOCUMENTS;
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

        const documents = perPlace.flatMap((place) => place.documents);
        let bytes = 0;
        const titled = documents.slice(0, MAX_TITLED).filter((file) => (bytes += file.size) <= MAX_TITLED_BYTES);
        const bodies = await bodiesOf(github, [...perPlace.flatMap(({ outline }) => (outline === undefined ? [] : [outline])), ...titled], cache);
        const titleFor = (file: File): string => titleOf(formatOf(file.path)!, bodies.get(file.oid) ?? "") ?? baseName(file.path);

        const outlineErrors: string[] = [];
        const sections = perPlace.map(({ directory, documents: files, outline }) => {
          const nodes = outline === undefined ? null : outlineOf(bodies.get(outline.oid));
          if (outline !== undefined && nodes === null) outlineErrors.push(outline.path);
          return entriesOf(files, nodes, directory, titleFor);
        });
        cache.set(`commit:${repository.github_repo}@${head.commit}`, JSON.stringify(documents.map(({ path, oid }) => [path, oid])));
        const set: DocumentSet = {
          project_id: item.project_id,
          repository: repository.github_repo,
          branch: head.branch,
          commit: head.commit,
          committed_at: head.committedAt,
          documents: [...sections.flatMap((s) => s.listed), ...sections.flatMap((s) => s.rest)],
          outline_errors: outlineErrors,
          truncated,
          untitled: documents.length - titled.length,
        };
        return { result: { ok: true, items: [set], next_cursor: null }, writes: [] };
      });
    },

    "documents.get": async (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly repository: string; readonly commit: string; readonly path: string };
      return reading(deps, ctx.db, item, async (github, repository) => {
        // GitHub を見られないメンバーに、文書でないファイルを見せない
        if (!isWithin(item.path, placesOf(repository))) return refuse("document_not_found");
        const answer = (text: string): HandlerOutput => ({
          result: { ok: true, item: { project_id: item.project_id, repository: repository.github_repo, commit: item.commit, path: item.path, format: formatOf(item.path), text } },
          writes: [],
        });

        const known = cache.get(`commit:${repository.github_repo}@${item.commit}`);
        const oid = known === undefined ? undefined : new Map(JSON.parse(known) as [string, string][]).get(item.path);
        const hit = oid === undefined ? undefined : cache.get(`blob:${oid}`);
        if (hit !== undefined) return answer(hit);

        const found = await github.query("file: object(expression: $expression) { ... on Blob { oid byteSize isBinary isTruncated text } }", ", $expression: String!", { expression: `${item.commit}:${item.path}` });
        const blob = recordOf(found["file"]);
        // 無いパスは null、ディレクトリは Blob の値を持たない
        if (typeof blob["oid"] !== "string") return refuse("document_not_found");
        if (Number(blob["byteSize"]) > MAX_DOCUMENT_BYTES) return refuse("document_too_large");
        if (blob["isBinary"] === true || typeof blob["text"] !== "string") return refuse("document_not_text");
        // GraphQL は大きな本文を途中で切るので、REST で読み直す
        const text = blob["isTruncated"] === true ? utf8Of(textOf((await github.get(`/git/blobs/${blob["oid"]}`))["content"])) : blob["text"];
        if (text === null) return refuse("document_not_text");
        cache.set(`blob:${blob["oid"]}`, text);
        return answer(text);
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
