import { sharedDocumentIdOf } from "@nd-factory/contracts/document-outline";
import { SHARED_DOCUMENTS, type OPERATIONS } from "@nd-factory/contracts/operations";
import type { ResultOf } from "@nd-factory/contracts/operation";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { ByteCache } from "./byte-cache.ts";
import { formatOf, titleOf } from "@nd-factory/core/document-title";
import { BLOB_FIELDS, blobTextOf, bodiesOf, type DocumentSet, type File, headOf, MAX_DOCUMENTS, type Reading, readingAt, recordOf, refuse, searchIn, type SearchResult, textOf, titledOf, treeOf, unexpected, updatedAtOf } from "./documents.ts";
import type { GithubContents } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { loadProject } from "./rows.ts";

// 共有文書の読み出し（docs/nd-factory/shared-documents.md）。プロジェクトの置き場の <プロジェクトの ID>/<文書の ID>/ だけを読む。
// 同じリポジトリを使うほかのプロジェクトのフォルダは、読むツリーにもパスにも入れない（I41）

type Place = NonNullable<ProjectRow["shared_documents"]>;
type HistoryOp = Extract<(typeof OPERATIONS)[number], { name: "documents.history" }>;
type History = Extract<ResultOf<HistoryOp>, { ok: true }>["item"];
type Names = "documents.list" | "documents.get" | "documents.image" | "documents.search";

const HISTORY_VERSIONS = 20;

const isoOf = (value: unknown): string => new Date(textOf(value)).toISOString();
const ok = (item: object): HandlerOutput => ({ result: { ok: true, item }, writes: [] });
const folderOf = (projectId: string, documentId: string): string => `${projectId}/${documentId}`;

// 読む版。commit を省くと既定のブランチの先頭。field は head を読む GraphQL の項目、commitOf はその応答のコミット
function headField(commit: string | undefined, fields: string) {
  const selection = `... on Commit { ${fields} }`;
  if (commit === undefined) {
    return { field: `head: defaultBranchRef { target { ${selection} } }`, params: "", variables: {}, commitOf: (found: Readonly<Record<string, unknown>>) => recordOf(found["head"])["target"] };
  }
  return { field: `head: object(expression: $version) { ${selection} }`, params: ", $version: String!", variables: { version: `${commit}^{commit}` }, commitOf: (found: Readonly<Record<string, unknown>>) => found["head"] };
}

function nodesOf(commit: unknown): Readonly<Record<string, unknown>>[] {
  const { nodes } = recordOf(recordOf(commit)["history"]);
  if (!Array.isArray(nodes)) throw unexpected();
  return nodes.map(recordOf);
}

// 1 つの版の共有文書の一覧と、題のために読んだ本文。直したのが新しい順に並べる。版が無ければ null
async function readingOf(github: GithubContents, projectId: string, { github_repo: repository }: Place, commit: string | undefined, cache: ByteCache): Promise<Reading | null> {
  const [{ visibility }, head] = await Promise.all([github.query("visibility"), headOf(github, { expression: commit ?? null, branch: null, pull: null }, [projectId])]);
  if (head === null) return null;
  const oid = head.trees[0]!;
  const tree = oid === null ? { files: [], truncated: false } : await treeOf(github, oid, cache);

  // 1 つの文書に HTML と Markdown が並んでいたら、本文を読むときと同じく HTML を採る
  const byId = new Map<string, File>();
  for (const file of tree.files) {
    const path = `${projectId}/${file.path}`;
    const id = sharedDocumentIdOf(path);
    if (id !== null && (!byId.has(id) || formatOf(path) === "html")) byId.set(id, { ...file, path });
  }
  // 上限を超えたら、後から作った文書を残す（ID は作った順に大きくなる）
  const found = [...byId].sort(([a], [b]) => (a < b ? 1 : -1)).slice(0, MAX_DOCUMENTS);
  const updatedAt = await updatedAtOf(github, repository, head, found.map(([id]) => folderOf(projectId, id)), cache);
  const timeOf = (id: string) => updatedAt.get(folderOf(projectId, id));
  const shown = found.sort(([a], [b]) => (timeOf(b) ?? "").localeCompare(timeOf(a) ?? ""));

  const files = shown.map(([, file]) => file);
  const titled = titledOf(files);
  const bodies = await bodiesOf(github, titled, cache);
  const set: DocumentSet = {
    project_id: projectId,
    repository,
    branch: head.branch,
    commit: head.commit,
    committed_at: head.committedAt,
    pull_request: null,
    documents: shown.map(([id, { path, oid: blob, size }]) => {
      const format = formatOf(path)!;
      const time = timeOf(id);
      return { kind: "document", depth: 0, title: titleOf(format, bodies.texts.get(blob) ?? "") ?? id, path, format, size, listed: true, changed: false, ...(time === undefined ? {} : { updated_at: time }) };
    }),
    outline_errors: [],
    truncated: tree.truncated || byId.size > found.length,
    untitled: files.length - titled.length,
    private: visibility === "PRIVATE",
  };
  return { set, oids: new Map(files.map(({ path, oid: blob }) => [path, blob])), bodies };
}

// 1 つの文書の本文と、その版で最後に直したコミット
async function documentAt(github: GithubContents, { project_id: projectId, document_id: id, commit }: { readonly project_id: string; readonly document_id: string; readonly commit?: string }, repository: string): Promise<HandlerOutput> {
  const folder = folderOf(projectId, id);
  const paths = { html: `${folder}/index.html`, md: `${folder}/index.md` };
  const file = (name: string) => `${name}: file(path: $${name}) { object { ... on Blob { ${BLOB_FIELDS} } } }`;
  const { field, params, variables, commitOf } = headField(commit, `${file("html")} ${file("md")} history(first: 1, path: $folder) { nodes { oid committedDate } }`);
  const head = commitOf(await github.query(field, `${params}, $html: String!, $md: String!, $folder: String!`, { ...variables, ...paths, folder }));
  // コミットが 1 つも無い置き場では、最新の版も無い
  if (head == null) return refuse(commit === undefined ? "document_not_found" : "version_not_found");
  const [last] = nodesOf(head);
  if (last === undefined) return refuse("document_not_found");
  const blobs = (["html", "md"] as const).map((name) => ({ path: paths[name], blob: recordOf(recordOf(recordOf(head)[name])["object"]) }));
  const found = blobs.find(({ blob }) => typeof blob["oid"] === "string");
  if (found === undefined) return refuse("shared_document_deleted");
  const read = await blobTextOf(github, found.blob);
  if ("refused" in read) return { result: read.refused, writes: [] };
  const format = formatOf(found.path)!;
  return ok({ project_id: projectId, repository, commit: textOf(last["oid"]), path: found.path, format, text: read.text, title: titleOf(format, read.text) ?? id, updated_at: isoOf(last["committedDate"]) });
}

async function historyOf(github: GithubContents, { project_id, document_id }: { readonly project_id: string; readonly document_id: string }, repository: string): Promise<HandlerOutput> {
  const { field, commitOf } = headField(undefined, `history(first: ${HISTORY_VERSIONS}, path: $folder) { nodes { oid committedDate folder: file(path: $folder) { type } } }`);
  const head = commitOf(await github.query(field, ", $folder: String!", { folder: folderOf(project_id, document_id) }));
  const versions: History["versions"] = head == null ? [] : nodesOf(head).map((node) => ({ commit: textOf(node["oid"]), committed_at: isoOf(node["committedDate"]), deleted: node["folder"] == null }));
  return versions.length === 0 ? refuse("document_not_found") : ok({ project_id, document_id, repository, versions } satisfies History);
}

/** 文書ビューアの操作に、共有文書を読む枝と、版の一覧を足す */
export function withSharedDocuments(deps: ProjectModuleDeps, cache: ByteCache, handlers: Readonly<Record<Names, Handler>>): Readonly<Record<Names | "documents.history", Handler>> {
  const reads = async (ctx: HandlerContext, projectId: string, read: (github: GithubContents, place: Place) => Promise<HandlerOutput>): Promise<HandlerOutput> => {
    const place = (await loadProject(ctx.db, projectId))?.row.shared_documents;
    return place === undefined ? refuse("shared_document_place_unset") : readingAt(deps, place, "contents", (github) => read(github, place));
  };

  return {
    "documents.list": (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly repository: string; readonly ref?: string };
      if (item.repository !== SHARED_DOCUMENTS) return handlers["documents.list"](raw, ctx);
      const commit = item.ref === undefined ? undefined : /^commit:(.+)$/.exec(item.ref)?.[1];
      // Pull Request の版は、ほかのプロジェクトのフォルダの変更も含むので読まない
      if (item.ref !== undefined && commit === undefined) return Promise.resolve(refuse("version_not_found"));
      return reads(ctx, item.project_id, async (github, place) => {
        const found = await readingOf(github, item.project_id, place, commit, cache);
        if (found === null && commit !== undefined) return refuse("version_not_found");
        return { result: { ok: true, items: found === null ? [] : [found.set], next_cursor: null }, writes: [] };
      });
    },

    "documents.search": (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly repository: string; readonly commit: string; readonly query: string };
      if (item.repository !== SHARED_DOCUMENTS) return handlers["documents.search"](raw, ctx);
      return reads(ctx, item.project_id, async (github, place) => {
        const found = await readingOf(github, item.project_id, place, item.commit, cache);
        if (found === null) return refuse("version_not_found");
        return ok({ project_id: item.project_id, repository: place.github_repo, commit: item.commit, ...searchIn(found, item.query) } satisfies SearchResult);
      });
    },

    "documents.get": (raw, ctx) => {
      if (!("document_id" in (raw as object))) return handlers["documents.get"](raw, ctx);
      const item = raw as { readonly project_id: string; readonly document_id: string; readonly commit?: string };
      return reads(ctx, item.project_id, (github, place) => documentAt(github, item, place.github_repo));
    },

    "documents.image": handlers["documents.image"],

    "documents.history": (raw, ctx) => {
      const item = raw as { readonly project_id: string; readonly document_id: string };
      return reads(ctx, item.project_id, (github, place) => historyOf(github, item, place.github_repo));
    },
  };
}
