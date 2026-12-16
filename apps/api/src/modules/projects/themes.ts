import { posix } from "node:path";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import type { ResultOf } from "@nd-factory/contracts/operation";
import { repoPath } from "@nd-factory/contracts/values";
import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { failed } from "../teams/rules.ts";
import type { ByteCache } from "./byte-cache.ts";
import { titleOf } from "./document-title.ts";
import { baseName, bodiesOf, branchVersion, byPath, directoryOf, type File, formatOf, headOf, MAX_DOCUMENTS, placesOf, reading, recordOf, titledOf, treeOf } from "./documents.ts";
import type { GithubContents } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { personOf, repositoriesOf, workProjectOf } from "./rows.ts";
import { readThemeFile, type ThemeDetail, type ThemeFile } from "./theme-file.ts";

// themes.list・themes.get（docs/nd-factory/detail/work-repository.md）。仕事のリポジトリの theme.md を、読むたびに GitHub から読む

type ListOp = Extract<(typeof OPERATIONS)[number], { name: "themes.list" }>;
type ThemeSet = Extract<ResultOf<ListOp>, { ok: true }>["items"][number];
type ThemeRow = ThemeSet["themes"][number];
type FolderRow = ThemeSet["folders"][number];

const THEME_FILE = "theme.md";
const MAX_THEMES = 100;
const MAX_FOLDERS = 300;
// フォルダの最後のコミットを、1 回の GraphQL で読む数。GitHub は履歴をたどるので、小さく分けて並べて読む
const BATCH_HISTORIES = 20;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// ファイルの入っているフォルダ。根は "."
const folderOf = (path: string): string => posix.dirname(path);
const isUnder = (path: string, folder: string): boolean => path.startsWith(directoryOf(folder));

type Theme = { readonly path: string; readonly folder: string; readonly file: ThemeFile; readonly problem: ThemeRow["problem"] };
type Work = {
  readonly private: boolean;
  readonly commit: string;
  readonly committedAt: string;
  readonly documents: readonly File[];
  readonly truncated: boolean;
  // theme.md の全部のフォルダ。上限を超えて読んでいないものを含む
  readonly themeFolders: readonly string[];
  readonly themes: readonly Theme[];
};

// パスの順で先のテーマが ID を使い、後のものは重なりにする
function withProblems(files: readonly { readonly path: string; readonly file: ThemeFile }[]): Theme[] {
  const used = new Set<string>();
  return files.map(({ path, file }) => {
    const problem = file.id === null ? "id_missing" : used.has(file.id) ? "id_duplicated" : null;
    if (file.id !== null) used.add(file.id);
    return { path, folder: folderOf(path), file, problem };
  });
}

type Found = { readonly kind: "work"; readonly work: Work } | { readonly kind: "empty"; readonly private: boolean } | { readonly kind: "no_version" };

async function workOf(github: GithubContents, repository: RepositoryRow, cache: ByteCache): Promise<Found> {
  const places = placesOf(repository);
  const version = repository.doc_branch === undefined ? { expression: null, branch: null, pull: null } : branchVersion(repository.doc_branch);
  const [{ visibility }, head] = await Promise.all([github.query("visibility"), headOf(github, version, places)]);
  const isPrivate = visibility === "PRIVATE";
  // 既定のブランチの無いリポジトリは、まだ 1 つもコミットが無い
  if (head === null) return repository.doc_branch === undefined ? { kind: "empty", private: isPrivate } : { kind: "no_version" };

  const trees = await Promise.all(head.trees.map((oid) => (oid === null ? null : treeOf(github, oid, cache))));
  const files = new Map<string, File>();
  places.forEach((place, k) => {
    for (const file of trees[k]?.files ?? []) {
      const path = `${directoryOf(place)}${file.path}`;
      if (formatOf(path) !== null && repoPath.safeParse(path).success) files.set(path, { ...file, path });
    }
  });
  const documents = [...files.values()].sort(byPath);
  const themeFiles = documents.filter(({ path }) => baseName(path) === THEME_FILE);
  const read = themeFiles.slice(0, MAX_THEMES);
  const { texts } = await bodiesOf(github, read, cache);
  return {
    kind: "work",
    work: {
      private: isPrivate,
      commit: head.commit,
      committedAt: head.committedAt,
      documents,
      truncated: trees.some((tree) => tree?.truncated === true),
      themeFolders: themeFiles.map(({ path }) => folderOf(path)),
      themes: withProblems(read.map(({ path, oid }) => ({ path, file: readThemeFile(texts.get(oid) ?? "") }))),
    },
  };
}

// フォルダごとの、最後のコミットの時刻
async function updatedAtOf(github: GithubContents, repository: string, { commit, committedAt }: Work, folders: readonly string[], cache: ByteCache): Promise<ReadonlyMap<string, string>> {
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

const rowOf = ({ path, folder, file, problem }: Theme, updatedAt: ReadonlyMap<string, string>): ThemeRow => ({
  theme_id: file.id,
  name: file.name ?? baseName(folder === "." ? path : folder),
  status: file.status,
  path,
  latest_decision: file.latestDecision,
  next: file.next,
  updated_at: updatedAt.get(folder) ?? null,
  problem,
});

// 新しい順。時刻の無いものは後ろ
const byUpdate = (a: ThemeRow, b: ThemeRow): number => (b.updated_at ?? "").localeCompare(a.updated_at ?? "");

// 中の文書が直下にあり、どのテーマにも入らないフォルダ。最初に開くのは、README か、パスの順の先頭
function foldersOf({ documents, themeFolders }: Work): FolderRow[] {
  const folders = new Map<string, File[]>();
  for (const file of documents) {
    if (themeFolders.some((folder) => isUnder(file.path, folder))) continue;
    const folder = folderOf(file.path);
    folders.set(folder, [...(folders.get(folder) ?? []), file]);
  }
  return [...folders].filter(([, files]) => files.some(({ path }) => formatOf(path) === "markdown")).map(([path, files]) => ({ path, documents: files.length, first: (files.find((file) => /^readme\./i.test(baseName(file.path))) ?? files[0]!).path }));
}

// テーマの文書。フォルダの下（下の別のテーマの中を除く）と、theme.md のリンクの先
function documentsOf({ documents, themeFolders }: Work, theme: Theme): File[] {
  const inner = themeFolders.filter((folder) => folder !== theme.folder && isUnder(`${folder}/`, theme.folder));
  const linked = new Set(theme.file.links.map((link) => linkedPath(theme.folder, link)));
  return documents.filter(({ path }) => path !== theme.path && (linked.has(path) || (isUnder(path, theme.folder) && !inner.some((folder) => isUnder(path, folder)))));
}

// リンクの先のパス。/ で始まれば、リポジトリの根から
function linkedPath(folder: string, link: string): string {
  const path = decoded(link.split(/[?#]/)[0]!);
  return path.startsWith("/") ? posix.normalize(path).slice(1) : posix.join(folder, path);
}

function decoded(link: string): string {
  try {
    return decodeURIComponent(link);
  } catch {
    return link;
  }
}

type Item = { readonly project_id: string; readonly theme_id?: string };

export function createThemeHandlers(deps: ProjectModuleDeps, cache: ByteCache): Readonly<Record<"themes.list" | "themes.get", Handler>> {
  // 本人の仕事のリポジトリだけを読む。ほかのプロジェクトは、無いときと同じに断る（I36）
  const reads = async (ctx: HandlerContext, item: Item, answer: (github: GithubContents, repository: RepositoryRow, found: Found) => Promise<HandlerOutput>): Promise<HandlerOutput> => {
    const project = await workProjectOf(ctx.db, personOf(ctx));
    if (project?.row.project_id !== item.project_id) return refuse(404, "not_found");
    const primary = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.primary);
    if (primary === undefined) throw new Error("主のリポジトリが無いプロジェクト");
    return reading(deps, ctx.db, { project_id: item.project_id, repository: primary.row.github_repo }, "contents", async (github, repository) => {
      const found = await workOf(github, repository, cache);
      return found.kind === "no_version" ? refuse(409, "version_not_found") : answer(github, repository, found);
    });
  };

  return {
    "themes.list": (raw, ctx) =>
      reads(ctx, raw as Item, async (github, repository, found) => {
        const base = { project_id: repository.project_id, repository: repository.github_repo };
        if (found.kind !== "work") {
          const empty: ThemeSet = { ...base, private: found.kind === "empty" && found.private, commit: null, themes: [], themes_omitted: 0, folders: [], folders_omitted: 0, truncated: false };
          return { result: { ok: true, items: [empty], next_cursor: null }, writes: [] };
        }
        const { work } = found;
        const updatedAt = await updatedAtOf(github, repository.github_repo, work, work.themes.map((theme) => theme.folder), cache);
        const folders = foldersOf(work);
        const set: ThemeSet = {
          ...base,
          private: work.private,
          commit: work.commit,
          themes: work.themes.map((theme) => rowOf(theme, updatedAt)).sort(byUpdate),
          themes_omitted: work.themeFolders.length - work.themes.length,
          folders: folders.slice(0, MAX_FOLDERS),
          folders_omitted: Math.max(folders.length - MAX_FOLDERS, 0),
          truncated: work.truncated,
        };
        return { result: { ok: true, items: [set], next_cursor: null }, writes: [] };
      }),

    "themes.get": (raw, ctx) =>
      reads(ctx, raw as Item, async (github, repository, found) => {
        const themeId = (raw as Item).theme_id!;
        const work = found.kind === "work" ? found.work : null;
        const theme = work?.themes.find(({ file, problem }) => file.id === themeId && problem === null);
        if (work === null || theme === undefined) return refuse(404, "not_found");
        const files = documentsOf(work, theme);
        const documents = files.slice(0, MAX_DOCUMENTS);
        const [updatedAt, { texts }] = await Promise.all([updatedAtOf(github, repository.github_repo, work, [theme.folder], cache), bodiesOf(github, titledOf(documents), cache)]);
        const detail: ThemeDetail = {
          project_id: repository.project_id,
          repository: repository.github_repo,
          private: work.private,
          commit: work.commit,
          ...rowOf(theme, updatedAt),
          theme_id: themeId,
          sections: [...theme.file.sections],
          documents: documents.map(({ path, oid }) => {
            const format = formatOf(path)!;
            return { path, title: titleOf(format, texts.get(oid) ?? "") ?? baseName(path), format };
          }),
          documents_omitted: files.length - documents.length,
        };
        return { result: { ok: true, item: detail }, writes: [] };
      }),
  };
}
