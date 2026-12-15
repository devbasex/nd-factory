import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { commitSha, documentRef, gitBranch, githubRepo, repoPath } from "../values.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, one, PROJECT_A } from "./samples.ts";

// F38: 文書ビューア（docs/nd-factory/detail/documents.md）。プロジェクトのリポジトリの仕様書・設計書を、GitHub App の導入で読む

const { read } = ownedBy("#721");

const format = z.enum(["markdown", "html"]);
const depth = z.int().min(0);
const title = z.string().min(1).max(300);
const pullNumber = z.int().min(1).max(999_999_999);

// 一覧の 1 行。並べた順で返し、段は depth で表す
const documentEntry = z.discriminatedUnion("kind", [
  // listed は、目次のファイルに載っているか。目次のファイルの無い置き場の文書は、どれも真。
  // changed は、Pull Request の版で、その Pull Request が足したか変えた文書か
  z.strictObject({ kind: z.literal("document"), depth, title, path: repoPath, format, size: z.int().min(0), listed: z.boolean(), changed: z.boolean() }),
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

const BODY = `# acme-web の設計

nd-factory の画面で読む見本の文書である。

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
const opened = { project_id: idOf("prj"), repository: githubRepo, commit: commitSha, pull_request: pullNumber.optional() };

const FOUND: z.infer<typeof searchResult> = {
  project_id: PROJECT_A,
  repository: REPOSITORY,
  commit: COMMIT,
  matches: [{ title: "acme-web の設計", path: "docs/design.md", format: "markdown", excerpt: { before: "nd-factory の画面で読む", hit: "見本", after: "の文書である。" } }],
  truncated: false,
  unsearched: 0,
};

// repo_not_in_project は登録していないリポジトリ、documents_unreadable は GitHub App がリポジトリの中身を読めない（権限・導入の範囲・止められた導入）
const REASONS = [
  { code: "repo_not_in_project", status: 409, when: "always" },
  { code: "documents_unreadable", status: 409, when: "always" },
  { code: "github_rate_limited", status: 503, when: "always" },
] as const;

export const DOCUMENT_OPERATIONS = [
  read("documents.list", ["F38"], {
    // ref を省くと、プロジェクトの設定で決めたブランチの先頭
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo, ref: documentRef.optional() }),
    result: okList(documentSet),
    rowId: "repository",
    // 指した版が無い
    reasons: [...REASONS, { code: "version_not_found", status: 409, when: "always" }],
    examples: {
      normal: [list([SET])],
      edge: [list([{ ...SET, branch: "b".repeat(255), outline_errors: ["docs/nd-docs.json"], truncated: true, untitled: 700, pull_request: { number: 999_999_999, from_fork: true, changes_truncated: true } }])],
    },
  }),
  read("documents.get", ["F38"], {
    item: z.strictObject({ ...opened, path: repoPath }),
    result: okItem(z.strictObject({ project_id: idOf("prj"), repository: githubRepo, commit: commitSha, path: repoPath, format, text: z.string() })),
    targetId: "path",
    reasons: [
      ...REASONS,
      // 無いファイルと、文書の置き場の外や文書でない形式のパスを分けない（ファイルの有無を伝えない）
      { code: "document_not_found", status: 409, when: "always" },
      { code: "document_too_large", status: 409, when: "always" },
      { code: "document_not_text", status: 409, when: "always" },
    ],
    examples: {
      normal: [one({ project_id: PROJECT_A, repository: REPOSITORY, commit: COMMIT, path: "docs/design.md", format: "markdown", text: BODY })],
      edge: [one({ project_id: PROJECT_A, repository: REPOSITORY, commit: COMMIT, path: "docs/design.md", format: "markdown", text: "" })],
    },
  }),
  read("documents.search", ["F38"], {
    item: z.strictObject({ ...opened, query: z.string().max(200).regex(/\S/) }),
    result: okItem(searchResult),
    targetId: "repository",
    reasons: [...REASONS, { code: "version_not_found", status: 409, when: "always" }],
    examples: {
      normal: [one(FOUND)],
      edge: [one({ ...FOUND, matches: [{ ...FOUND.matches[0]!, excerpt: null }], truncated: true, unsearched: 700 })],
    },
  }),
] as const;
