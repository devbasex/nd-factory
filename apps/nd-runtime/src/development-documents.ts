import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { z } from "zod";
import type { HandedFile } from "@nd-factory/core/development/content-digest";
import type { CommandRunner } from "./command.ts";
import { callGh, DevelopmentError, findPull, mustGh } from "./development-github.ts";
import { blobSha } from "./development-records.ts";
import { contentsIn, readTree, type RepositoryTree } from "./development-repository.ts";

// 渡す文書を、本人の gh のログインで新しいリポジトリへ入れる（docs/nd-factory/detail/development-start.md の「文書を入れる」）。
// 元のリポジトリの git の履歴を持ち込まないよう、clone を使わず、GitHub の API で中身だけのコミットを組む。題と文に、相談があったことを書かない

const DOCUMENTS_FOLDER = "docs";
/** 空いているフォルダを探す数の上限 */
const FOLDERS_MAX = 50;
/** ブランチの保護が書き込みを拒むときの HTTP の状態 */
const PROTECTED: ReadonlySet<number> = new Set([403, 409, 422]);
const TITLE = "要求と決定の文書を足す";

export type Entered = NonNullable<DevelopmentRecord["documents"]>;
type Target = {
  readonly repository: string;
  readonly branch: string;
  /** 文書を入れる docs/ の下のフォルダの名前。同じパスに別のファイルがあるときだけ使う */
  readonly name: string;
  /** Pull Request のブランチ。同じ記録の同じ中身なら同じ名前になり、途中で止まっても作り足さない */
  readonly pullBranch: string;
  /** コミットの文に入れる、記録の印 */
  readonly key: string;
};

const headOf = z.object({ commit: z.string(), tree: z.string() });

/** 移行が入れたファイル（中身が渡す文書と同じもの）のパス */
export const ownPaths = (tree: RepositoryTree, folder: string, documents: readonly HandedFile[]): ReadonlySet<string> =>
  new Set(documents.map(({ path, bytes }) => ({ path: `${folder}/${path}`, sha: blobSha(bytes) })).filter(({ path, sha }) => tree.files.get(path) === sha).map(({ path }) => path));

/** 一覧が途中で切れたリポジトリでは、入れるパスを 1 つずつ確かめて補う */
async function withAsked(gh: CommandRunner, repository: string, commit: string, tree: RepositoryTree, paths: readonly string[]): Promise<RepositoryTree> {
  if (!tree.truncated) return tree;
  const files = new Map(tree.files);
  for (const path of paths) {
    if (files.has(path)) continue;
    const found = await callGh(gh, `repos/${repository}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${commit}`, "if type == \"array\" then \"folder\" else .sha end");
    if (found.ok) files.set(path, String(found.value));
    else if (found.status !== 404) throw new DevelopmentError(`${repository} に ${path} があるかを確かめられない: ${found.reason}`);
  }
  return { ...tree, files };
}

/** 中身の違うファイルと同じパスにならないフォルダ */
async function freeFolder(gh: CommandRunner, { repository, name }: Target, commit: string, tree: RepositoryTree, documents: readonly HandedFile[]): Promise<{ readonly folder: string; readonly own: ReadonlySet<string> }> {
  for (let n = 0; n <= FOLDERS_MAX; n += 1) {
    const folder = n === 0 ? DOCUMENTS_FOLDER : `${DOCUMENTS_FOLDER}/${name}${n === 1 ? "" : `-${n}`}`;
    const paths = documents.map(({ path }) => `${folder}/${path}`);
    const known = await withAsked(gh, repository, commit, tree, paths);
    const own = ownPaths(known, folder, documents);
    if (paths.every((path) => own.has(path) || !known.files.has(path))) return { folder, own };
  }
  throw new DevelopmentError(`${repository} の ${DOCUMENTS_FOLDER}/ の下に、文書を置ける空いているフォルダが無い`);
}

/** 足すファイルだけを替えたコミットを組む。まだどのブランチにも入れない */
async function commitFiles(gh: CommandRunner, { repository, key }: Target, head: z.infer<typeof headOf>, files: readonly HandedFile[]): Promise<string> {
  const what = `${repository} に文書のコミットを作れない`;
  const post = async (path: string, body: object): Promise<string> => z.string().parse(await mustGh(gh, what, `repos/${repository}/git/${path}`, ".sha", { method: "POST", body }));
  const tree = [];
  for (const { path, bytes } of files) tree.push({ path, mode: "100644", type: "blob", sha: await post("blobs", { content: Buffer.from(bytes).toString("base64"), encoding: "base64" }) });
  return await post("commits", { message: `${TITLE}\n\nnd-factory: ${key}`, tree: await post("trees", { base_tree: head.tree, tree }), parents: [head.commit] });
}

/** 既定のブランチを進める。ブランチの保護で拒まれたら偽。保護は外さない */
async function advance(gh: CommandRunner, { repository, branch }: Target, commit: string): Promise<boolean> {
  const moved = await callGh(gh, `repos/${repository}/git/refs/heads/${branch}`, ".object.sha", { method: "PATCH", body: { sha: commit, force: false } });
  if (moved.ok) return true;
  if (/fast.forward/i.test(moved.reason)) throw new DevelopmentError(`${repository} へほかの変更が先に入った。同じコマンドをもう一度実行する`);
  if (moved.status !== null && PROTECTED.has(moved.status)) return false;
  throw new DevelopmentError(`${repository} に文書を入れられない: ${moved.reason}`);
}

async function openPull(gh: CommandRunner, { repository, branch, pullBranch }: Target, commit: string, folder: string): Promise<number> {
  const made = await callGh(gh, `repos/${repository}/git/refs`, ".object.sha", { method: "POST", body: { ref: `refs/heads/${pullBranch}`, sha: commit } });
  // 前に、Pull Request を作る前に止まっていれば、そのブランチを続ける
  if (!made.ok && !/already exists/i.test(made.reason)) throw new DevelopmentError(`${repository} に文書のブランチを作れない: ${made.reason}`);
  const body = `このプロジェクトの要求と決定の文書を \`${folder}/\` に足します。どの文書も案で、承認はこのプロジェクトで受けます。`;
  return z.int().positive().parse(await mustGh(gh, `${repository} に文書の Pull Request を作れない`, `repos/${repository}/pulls`, ".number", { method: "POST", body: { title: TITLE, head: pullBranch, base: branch, body } }));
}

/** 文書を入れる。README だけなら 1 つのコミットで直に入れ、コードがあるか、保護で拒まれたら Pull Request にする。もう同じ中身があれば何も書かない */
export async function enterDocuments(gh: CommandRunner, target: Target, documents: readonly HandedFile[]): Promise<Entered> {
  const { repository, pullBranch } = target;
  const head = headOf.parse(await mustGh(gh, `${repository} の既定のブランチを読めない`, `repos/${repository}/commits/HEAD`, "{commit: .sha, tree: .commit.tree.sha}"));
  const tree = await readTree(gh, repository, head.tree);
  if (tree === null) throw new DevelopmentError(`${repository} にコミットが無い`);
  const { folder, own } = await freeFolder(gh, target, head.commit, tree, documents);
  const missing = documents.map(({ path, bytes }) => ({ path: `${folder}/${path}`, bytes })).filter(({ path }) => !own.has(path));
  if (missing.length === 0) return { commit: head.commit, folder };
  const before = await findPull(gh, repository, pullBranch);
  if (before !== null) return { pull: before, folder };
  const commit = await commitFiles(gh, target, head, missing);
  if (contentsIn(tree, own) === "readme_only" && (await advance(gh, target, commit))) return { commit, folder };
  return { pull: await openPull(gh, target, commit, folder), folder };
}

const pullState = z.object({ state: z.string(), merged: z.boolean() });

/** 入れた文書の今の状態。閉じた Pull Request は、人が開き直すのを待つ */
export async function enteredState(gh: CommandRunner, repository: string, entered: Entered): Promise<"settled" | "open" | "closed"> {
  if (!("pull" in entered)) return "settled";
  const { state, merged } = pullState.parse(await mustGh(gh, `${repository} の文書の Pull Request を読めない`, `repos/${repository}/pulls/${entered.pull}`, "{state, merged}"));
  if (merged) return "settled";
  return state === "open" ? "open" : "closed";
}
