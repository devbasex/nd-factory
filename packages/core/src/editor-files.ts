import { isWorkspacePath } from "./editor-relay.ts";

// セッションのエディターのファイルの操作（docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// ブラウザーが中継の 1 本に項目の種類 files（RELAY_KINDS.files）で載せ、nd ランタイムがコンテナの中の小さなプログラム（nd ランタイムの
// editor-files）へ標準入出力の 1 行 1 つの JSON で渡す。答えは同じ番号（channel）の files で返し、変わった知らせは番号 0 で送る。
// 中身は運び方が暗号化するので、中継には暗号文しか見えない。フロントでも動くよう node: の組み込みを読まない

/** ファイルの操作の数（設計の値） */
export const EDITOR_FILE_LIMITS = {
  /** 開く・書くファイルの大きさの上限。超えるファイルは開かない */
  maxFileBytes: 10 * 1024 * 1024,
  /** 名前の検索・中身の検索で返す数の上限 */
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

/** ファイルの操作の要求。path は作業場所からの相対の path で、一覧の path の "" は作業場所の根。base は読んだときの中身の SHA-256（新しいファイルは null） */
export type EditorFileRequest =
  | { readonly op: "list"; readonly path: string }
  | { readonly op: "read"; readonly path: string }
  | { readonly op: "write"; readonly path: string; readonly content: string; readonly base: string | null }
  | { readonly op: "find"; readonly query: string }
  | { readonly op: "grep"; readonly query: string }
  | { readonly op: "watch"; readonly paths: readonly string[] };

/** 一覧の 1 件。outside は作業場所の外を指すリンク（出すが開かない）、other は壊れたリンクなど、開けないもの */
export type EditorFileEntry = { readonly name: string; readonly kind: "file" | "directory" | "outside" | "other" };
export type EditorFileMatch = { readonly path: string; readonly line: number; readonly text: string };

/** 断った理由。outside は作業場所の外（リンクの先を含む）と `.git` の中、conflict は読んだ後に中身が変わった */
export type EditorFileError = "invalid" | "outside" | "not_found" | "too_large" | "binary" | "conflict" | "busy" | "failed";

export type EditorFileReply =
  | { readonly ok: true; readonly entries: readonly EditorFileEntry[] }
  | { readonly ok: true; readonly content: string; readonly sha256: string }
  | { readonly ok: true; readonly sha256: string }
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: true; readonly matches: readonly EditorFileMatch[] }
  | { readonly ok: true }
  | { readonly ok: false; readonly error: EditorFileError; readonly sha256?: string | null };

/** 開いているファイルが変わった知らせ。sha256 は今の中身の要約値で、消えたら null */
export type EditorFileEvent = { readonly event: "changed"; readonly path: string; readonly sha256: string | null };

const SHA256 = /^[0-9a-f]{64}$/;
const isQuery = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= EDITOR_FILE_LIMITS.maxQueryChars && ![...value].some((char) => char.charCodeAt(0) < 0x20);

const isBase = (value: unknown): value is string | null => value === null || (typeof value === "string" && SHA256.test(value));

/** 操作ごとの、要求の欄の読み方。形が違えば null */
const REQUEST_OF: { readonly [Op in EditorFileRequest["op"]]: (one: Record<string, unknown>) => EditorFileRequest | null } = {
  list: ({ path }) => (path === "" || isWorkspacePath(path) ? { op: "list", path: path as string } : null),
  read: ({ path }) => (isWorkspacePath(path) ? { op: "read", path } : null),
  write: ({ path, content, base }) => (isWorkspacePath(path) && typeof content === "string" && isBase(base) ? { op: "write", path, content, base } : null),
  find: ({ query }) => (isQuery(query) ? { op: "find", query } : null),
  grep: ({ query }) => (isQuery(query) ? { op: "grep", query } : null),
  watch: ({ paths }) => (Array.isArray(paths) && paths.length <= EDITOR_FILE_LIMITS.maxWatched && paths.every(isWorkspacePath) ? { op: "watch", paths } : null),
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
