import { z } from "zod";
import { idOf } from "../ids.ts";
import { IMAGE_MEDIA_TYPES } from "../image-type.ts";
import { okItem, okList } from "../operation.ts";
import { commitSha, documentRef, gitBranch, githubRepo, repoPath } from "../values.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, one, PROJECT_A } from "./samples.ts";

// F38: 文書ビューア（docs/nd-factory/detail/documents.md）。プロジェクトのリポジトリの仕様書・設計書と、共有文書を、GitHub App の導入で読む

/** 読む先が、プロジェクトの共有文書の置き場であることを指す値。リポジトリの名前には / があるので重ならない */
export const SHARED_DOCUMENTS = "shared_documents";
/** documents.history が返す版の上限 */
const HISTORY_MAX = 20;

const { read } = ownedBy("#721");

const format = z.enum(["markdown", "html"]);
const depth = z.int().min(0);
const title = z.string().min(1).max(300);
const source = z.union([githubRepo, z.literal(SHARED_DOCUMENTS)]);
const pullNumber = z.int().min(1).max(999_999_999);

// 一覧の 1 行。並べた順で返し、段は depth で表す
const documentEntry = z.discriminatedUnion("kind", [
  // listed は、目次のファイルに載っているか。目次のファイルの無い置き場の文書は、どれも真。
  // changed は、Pull Request の版で、その Pull Request が足したか変えた文書か。updated_at は最後に直した時刻で、共有文書だけが持つ
  z.strictObject({ kind: z.literal("document"), depth, title, path: repoPath, format, size: z.int().min(0), listed: z.boolean(), changed: z.boolean(), updated_at: at.optional() }),
  // 目次のファイルの、文書を指さない見出し
  z.strictObject({ kind: z.literal("group"), depth, title }),
  // 目次のファイルに書かれているのに、この版に無い文書
  z.strictObject({ kind: z.literal("missing"), depth, title, path: repoPath }),
]);

// リポジトリの、1 つの版の文書の一覧。一覧の封筒は行のほかに値を持てないので、版ごとに 1 行にして、コミットと文書を中に持つ
const documentSet = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  // 読んだブランチ。タグ・Pull Request・コミットの版では空
  branch: gitBranch.nullable(),
  commit: commitSha,
  committed_at: at,
  // Pull Request の版でだけ持つ。changes_truncated は、変えたファイルが多く、印を付ける文書の一部しか読んでいないか
  pull_request: z.strictObject({ number: pullNumber, from_fork: z.boolean(), changes_truncated: z.boolean() }).nullable(),
  documents: z.array(documentEntry),
  // 読めなかった目次のファイル
  outline_errors: z.array(repoPath),
  // 一覧に出す上限を超え、残りを出していない
  truncated: z.boolean(),
  // 題を読む上限を超え、ファイルの名前で出した文書の数
  untitled: z.int().min(0),
  // 置き場のリポジトリを、GitHub で private と確かめられたか。共有文書だけが持つ
  private: z.boolean().optional(),
});

const REPOSITORY = "acme/web";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const SET: z.infer<typeof documentSet> = {
  project_id: PROJECT_A,
  repository: REPOSITORY,
  branch: "main",
  commit: COMMIT,
  committed_at: "2026-01-02T00:00:00.000Z",
  pull_request: null,
  documents: [
    { kind: "document", depth: 0, title: "acme-web の設計", path: "docs/design.md", format: "markdown", size: 420, listed: true, changed: false },
    { kind: "group", depth: 0, title: "詳細設計" },
    { kind: "document", depth: 1, title: "API", path: "docs/detail/api.md", format: "markdown", size: 180, listed: true, changed: false },
    { kind: "missing", depth: 1, title: "画面", path: "docs/detail/web.md" },
    { kind: "document", depth: 0, title: "作業のメモ", path: "docs/notes.md", format: "markdown", size: 90, listed: false, changed: false },
  ],
  outline_errors: [],
  truncated: false,
  untitled: 0,
};

const DOCUMENT = "doc_01935b4e-7c2a-7d10-8f3e-00000000c001";
const SHARED_PATH = `${PROJECT_A}/${DOCUMENT}/index.html`;
const SHARED_SET: z.infer<typeof documentSet> = {
  ...SET,
  repository: "acme/shared",
  documents: [{ kind: "document", depth: 0, title: "検索の画面の 2 案", path: SHARED_PATH, format: "html", size: 420, listed: true, changed: false, updated_at: "2026-01-02T00:00:00.000Z" }],
  private: true,
};

const BODY = `# acme-web の設計

nd-factory のフロントで読む見本の文書である。

## 流れ

\`\`\`mermaid
flowchart LR
  A[要求] --> B[設計] --> C[実装]
\`\`\`

## 決めたこと

| 問い | 決めたこと |
| --- | --- |
| どこから読むか | リポジトリ[^1] |

詳しくは [API](detail/api.md) にある。

[^1]: 既定のブランチの \`docs\` から読む。
`;

// 検索の 1 件。excerpt は本文の当たった所で、題かパスにだけ当たれば空
const match = z.strictObject({ title, path: repoPath, format, excerpt: z.strictObject({ before: z.string(), hit: z.string(), after: z.string() }).nullable() });

// 1 つの版を検索した結果
const searchResult = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  commit: commitSha,
  matches: z.array(match),
  // 返す上限を超え、残りを出していない
  truncated: z.boolean(),
  // 本文を探していない（題かファイルの名前とパスだけを探した）文書の数
  unsearched: z.int().min(0),
});

// 一覧の版をそのまま指す。pull_request は Pull Request の版のときだけ添え、その Pull Request が変えた、文書の置き場の外の文書も読む
const opened = { project_id: idOf("prj"), commit: commitSha, pull_request: pullNumber.optional() };

// 1 つの文書の本文。title と updated_at は、共有文書だけが持つ。共有文書の commit は、開いた版の文書を最後に直したコミット
const documentBody = z.strictObject({ project_id: idOf("prj"), repository: githubRepo, commit: commitSha, path: repoPath, format, text: z.string(), title: title.optional(), updated_at: at.optional() });

/** documents.image が返す画像の上限。base64 にした応答が Lambda の上限（6 MB）に収まる大きさ */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;

// リポジトリの画像 1 つ。data は base64。種類は image-type.ts が決める
const documentImage = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  commit: commitSha,
  path: repoPath,
  media_type: z.enum(IMAGE_MEDIA_TYPES),
  data: z.string().min(1),
});

// 共有文書の版。新しい順。deleted は、その版で文書を消したか
const documentHistory = z.strictObject({
  project_id: idOf("prj"),
  document_id: idOf("doc"),
  repository: githubRepo,
  versions: z.array(z.strictObject({ commit: commitSha, committed_at: at, deleted: z.boolean() })).min(1).max(HISTORY_MAX),
});

const HISTORY: z.infer<typeof documentHistory> = {
  project_id: PROJECT_A,
  document_id: DOCUMENT,
  repository: "acme/shared",
  versions: [
    { commit: COMMIT, committed_at: "2026-01-02T00:00:00.000Z", deleted: false },
    { commit: "f".repeat(40), committed_at: "2026-01-01T00:00:00.000Z", deleted: false },
  ],
};

const FOUND: z.infer<typeof searchResult> = {
  project_id: PROJECT_A,
  repository: REPOSITORY,
  commit: COMMIT,
  matches: [{ title: "acme-web の設計", path: "docs/design.md", format: "markdown", excerpt: { before: "nd-factory のフロントで読む", hit: "見本", after: "の文書である。" } }],
  truncated: false,
  unsearched: 0,
};

// 1 × 1 の PNG
const IMAGE: z.infer<typeof documentImage> = {
  project_id: PROJECT_A,
  repository: REPOSITORY,
  commit: COMMIT,
  path: "docs/mock/login.png",
  media_type: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};

// repo_not_in_project は登録していないリポジトリ、documents_unreadable は GitHub App がリポジトリの中身を読めない（権限・導入の範囲・止められた導入）
const REASONS = [
  { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
  { code: "documents_unreadable", status: 409, when: "always", ground: "wait" },
  { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
] as const;

const PLACE_UNSET = { code: "shared_document_place_unset", status: 409, when: "always", ground: "wait" } as const;

export const DOCUMENT_OPERATIONS = [
  read("documents.list", ["F38"], {
    // ref を省くと、プロジェクトの設定で決めたブランチの先頭。共有文書は、置き場の既定のブランチの先頭か commit: の版だけを読める。
    // コミットが 1 つも無い置き場は、空の一覧を返す
    item: z.strictObject({ project_id: idOf("prj"), repository: source, ref: documentRef.optional() }),
    result: okList(documentSet),
    rowId: "repository",
    // 指した版が無い
    reasons: [...REASONS, PLACE_UNSET, { code: "version_not_found", status: 409, when: "always", ground: "corruption" }],
    examples: {
      normal: [list([SET]), list([SHARED_SET])],
      edge: [list([{ ...SET, branch: "b".repeat(255), outline_errors: ["docs/nd-docs.json"], truncated: true, untitled: 700, pull_request: { number: 999_999_999, from_fork: true, changes_truncated: true } }])],
    },
  }),
  read("documents.get", ["F38"], {
    // 共有文書は文書の ID で読む。commit を省くと最新の版
    item: z.union([
      z.strictObject({ ...opened, repository: githubRepo, path: repoPath }),
      z.strictObject({ project_id: idOf("prj"), document_id: idOf("doc"), commit: commitSha.optional() }),
    ]),
    result: okItem(documentBody),
    reasons: [
      ...REASONS,
      PLACE_UNSET,
      { code: "version_not_found", status: 409, when: "always", ground: "corruption" },
      // 開いた版より前に消された共有文書
      { code: "shared_document_deleted", status: 409, when: "always", ground: "corruption" },
      // 無いファイルと、文書の置き場の外や文書でない形式のパスを分けない（ファイルの有無を伝えない）
      { code: "document_not_found", status: 409, when: "always", ground: "corruption" },
      { code: "document_too_large", status: 409, when: "always", ground: "capacity" },
      { code: "document_not_text", status: 409, when: "always", ground: "corruption" },
    ],
    examples: {
      normal: [
        one({ project_id: PROJECT_A, repository: REPOSITORY, commit: COMMIT, path: "docs/design.md", format: "markdown", text: BODY }),
        one({ project_id: PROJECT_A, repository: "acme/shared", commit: COMMIT, path: SHARED_PATH, format: "html", text: "<title>検索の画面の 2 案</title><h1>検索の画面の 2 案</h1>", title: "検索の画面の 2 案", updated_at: "2026-01-02T00:00:00.000Z" }),
      ],
      edge: [one({ project_id: PROJECT_A, repository: REPOSITORY, commit: COMMIT, path: "docs/design.md", format: "markdown", text: "" })],
    },
  }),
  // モックなどの画像を、承認の資料の中で開く。読めるのは、documents.get と同じく文書の置き場の中と、その Pull Request が変えたもの
  read("documents.image", ["F38"], {
    item: z.strictObject({ ...opened, repository: githubRepo, path: repoPath }),
    result: okItem(documentImage),
    targetId: "repository",
    reasons: [
      ...REASONS,
      // 無いファイルと、文書の置き場の外や画像でない形式のパスを分けない（ファイルの有無を伝えない）
      { code: "document_not_found", status: 409, when: "always", ground: "corruption" },
      { code: "document_too_large", status: 409, when: "always", ground: "capacity" },
    ],
    examples: {
      normal: [one(IMAGE)],
      edge: [one({ ...IMAGE, path: "docs/mock/login.webp", media_type: "image/webp" })],
    },
  }),
  read("documents.search", ["F38"], {
    item: z.strictObject({ ...opened, repository: source, query: z.string().max(200).regex(/\S/) }),
    result: okItem(searchResult),
    targetId: "repository",
    reasons: [...REASONS, PLACE_UNSET, { code: "version_not_found", status: 409, when: "always", ground: "corruption" }],
    examples: {
      normal: [one(FOUND)],
      edge: [one({ ...FOUND, matches: [{ ...FOUND.matches[0]!, excerpt: null }], truncated: true, unsearched: 700 })],
    },
  }),
  // 共有文書の 1 つの文書の版
  read("documents.history", ["F38"], {
    item: z.strictObject({ project_id: idOf("prj"), document_id: idOf("doc") }),
    result: okItem(documentHistory),
    targetId: "document_id",
    reasons: [...REASONS, PLACE_UNSET, { code: "document_not_found", status: 409, when: "always", ground: "corruption" }],
    examples: {
      normal: [one(HISTORY)],
      edge: [one({ ...HISTORY, versions: [{ ...HISTORY.versions[0]!, deleted: true }, HISTORY.versions[1]!] })],
    },
  }),
] as const;
