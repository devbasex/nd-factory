import { isWorkspacePath } from "./editor-relay.ts";

// セッションのエディターのファイルの操作（docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// ブラウザーが中継の 1 本に項目の種類 files（RELAY_KINDS.files）で載せ、nd ランタイムがコンテナの中の小さなプログラム（nd ランタイムの
// editor-files）へ標準入出力の 1 行 1 つの JSON で渡す。答えは同じ番号（channel）の files で返し、変わった知らせは番号 0 で送る。
// 中身は運び方が暗号化するので、中継には暗号文しか見えない。フロントでも動くよう node: の組み込みを読まない

/** ファイルの操作の数（設計の値） */
export const EDITOR_FILE_LIMITS = {
  /** 開く・書くファイルの大きさの上限。超えるファイルは開かない */
  maxFileBytes: 10 * 1024 * 1024,
  /** 名前の検索・中身の検索で返す、リポジトリごとの数の上限 */
  maxResults: 200,
  /** 検索の語の長さの上限 */
  maxQueryChars: 256,
  /** 中身の検索で返す 1 行の長さの上限（字） */
  maxLineChars: 400,
  /** 変わったかを見張るファイルの数の上限 */
  maxWatched: 64,
} as const;

/** 変わった知らせを載せる番号。要求には使わない */
export const EDITOR_FILE_EVENT_CHANNEL = 0;

// path は、主リポジトリのファイルなら作業場所からの相対の path、サブリポジトリのファイルなら `/<owner>/<name>/<相対の path>` で書く。
// 相対の path は `/` で始まらないので、同じ名前のファイルがほかのリポジトリにあっても取り違えない。前の版の nd ランタイムは `/` で始まる path を
// invalid で断るので、サブリポジトリへの要求を主リポジトリのファイルに当てることもない

/** リポジトリ repo（owner/name）のファイルを指す path。path が "" なら、そのリポジトリの作業場所の根 */
export const editorPathOf = (repo: string, path: string): string => (path === "" ? `/${repo}` : `/${repo}/${path}`);

/** path を、リポジトリ（主リポジトリなら null）と、その作業場所からの相対の path に分ける */
export function splitEditorPath(path: string): { readonly repo: string | null; readonly path: string } {
  const match = /^\/([^/]+\/[^/]+)(?:\/(.*))?$/s.exec(path);
  return match?.[1] === undefined ? { repo: null, path } : { repo: match[1], path: match[2] ?? "" };
}

/** ファイルを指す path か。どのリポジトリのファイルでも、isWorkspacePath と同じく上の階層・制御文字・`-` で始まる名前は受けない */
function isEditorPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const { repo, path } = splitEditorPath(value);
  return repo === null ? isWorkspacePath(value) : path !== "" && isWorkspacePath(value.slice(1));
}
/** フォルダーを指す path か。リポジトリの作業場所の根も受ける */
const isEditorFolder = (value: unknown): value is string => value === "" || isEditorPath(value) || (typeof value === "string" && splitEditorPath(value).repo !== null && isWorkspacePath(value.slice(1)));

/** ファイルの名前の長さの上限（バイト）。Linux のファイルシステムの上限 */
const NAME_MAX_BYTES = 255;

/** path のファイルの名前を name に変えた後の path。変えられない名前なら null。フロントと nd ランタイムが、名前の変更の前に同じこの確かめを使う */
export function renamedEditorPath(path: string, name: string): string | null {
  if (name.includes("/") || name === ".git" || !isWorkspacePath(name) || new TextEncoder().encode(name).length > NAME_MAX_BYTES) return null;
  const renamed = path.slice(0, path.lastIndexOf("/") + 1) + name;
  return isEditorPath(renamed) ? renamed : null;
}

/** ファイルの操作の要求。一覧の path の "" は主リポジトリの作業場所の根。名前と中身の検索は、clone のあるリポジトリをすべて探す。base は読んだときの中身の SHA-256（新しいファイルは null）。rename の name は、場所を含まない新しい名前 */
export type EditorFileRequest =
  | { readonly op: "list"; readonly path: string }
  | { readonly op: "read"; readonly path: string }
  | { readonly op: "write"; readonly path: string; readonly content: string; readonly base: string | null }
  | { readonly op: "rename"; readonly path: string; readonly name: string }
  | { readonly op: "find"; readonly query: string }
  | { readonly op: "grep"; readonly query: string }
  | { readonly op: "watch"; readonly paths: readonly string[] };

/** 一覧の 1 件。outside は作業場所の外を指すリンク（出すが開かない）、other は壊れたリンクなど、開けないもの */
export type EditorFileEntry = { readonly name: string; readonly kind: "file" | "directory" | "outside" | "other" };
export type EditorFileMatch = { readonly path: string; readonly line: number; readonly text: string };

/** 断った理由。outside は作業場所の外（リンクの先を含む）と `.git` の中、conflict は読んだ後に中身が変わった、exists は新しい名前のファイルかフォルダーがもうある */
export type EditorFileError = "invalid" | "outside" | "not_found" | "too_large" | "binary" | "conflict" | "exists" | "busy" | "failed";

/** セッションのプロジェクトの、主リポジトリのほかのリポジトリ。cloned は、このセッションに clone があるか */
export type EditorRepository = { readonly repo: string; readonly cloned: boolean };

/** 操作の答え。others は、主リポジトリのほかにリポジトリがあるときだけ、成功の答えに添える。前の版の nd ランタイムは添えない */
export type EditorFileReply =
  | (EditorFileDone & { readonly others?: readonly EditorRepository[] })
  | { readonly ok: false; readonly error: EditorFileError; readonly sha256?: string | null };
type EditorFileDone =
  | { readonly ok: true; readonly entries: readonly EditorFileEntry[] }
  | { readonly ok: true; readonly content: string; readonly sha256: string }
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: true; readonly matches: readonly EditorFileMatch[] }
  | { readonly ok: true };

/** 開いているファイルが変わった知らせ。sha256 は今の中身の要約値で、消えたら null */
export type EditorFileEvent = { readonly event: "changed"; readonly path: string; readonly sha256: string | null };

const SHA256 = /^[0-9a-f]{64}$/;
const isQuery = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= EDITOR_FILE_LIMITS.maxQueryChars && ![...value].some((char) => char.charCodeAt(0) < 0x20);

const isBase = (value: unknown): value is string | null => value === null || (typeof value === "string" && SHA256.test(value));

/** 操作ごとの、要求の欄の読み方。形が違えば null */
const REQUEST_OF: { readonly [Op in EditorFileRequest["op"]]: (one: Record<string, unknown>) => EditorFileRequest | null } = {
  list: ({ path }) => (isEditorFolder(path) ? { op: "list", path } : null),
  read: ({ path }) => (isEditorPath(path) ? { op: "read", path } : null),
  write: ({ path, content, base }) => (isEditorPath(path) && typeof content === "string" && isBase(base) ? { op: "write", path, content, base } : null),
  rename: ({ path, name }) => (isEditorPath(path) && typeof name === "string" && renamedEditorPath(path, name) !== null ? { op: "rename", path, name } : null),
  find: ({ query }) => (isQuery(query) ? { op: "find", query } : null),
  grep: ({ query }) => (isQuery(query) ? { op: "grep", query } : null),
  watch: ({ paths }) => (Array.isArray(paths) && paths.length <= EDITOR_FILE_LIMITS.maxWatched && paths.every(isEditorPath) ? { op: "watch", paths } : null),
};

/** 受けた値が、ファイルの操作の要求の形なら返す。形の違うもの・作業場所の外を指す path は null */
export function editorFileRequest(value: unknown): EditorFileRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const one = value as Record<string, unknown>;
  const op = one["op"];
  return typeof op === "string" && Object.hasOwn(REQUEST_OF, op) ? REQUEST_OF[op as EditorFileRequest["op"]](one) : null;
}

/** 秘密を含みうるファイルの名前。持ち主本人は開けるが、中身の検索の結果には出さない */
const SECRET_NAMES = [/^\.env(\..+)?$/, /^\.envrc$/, /\.(pem|key|p12|pfx)$/, /^id_(rsa|ecdsa|ed25519|dsa)$/, /^\.npmrc$/, /^\.netrc$/, /^credentials(\.json)?$/];

/** 中身の検索の結果に出さないファイルか */
export const isSecretFile = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return SECRET_NAMES.some((pattern) => pattern.test(name));
};
