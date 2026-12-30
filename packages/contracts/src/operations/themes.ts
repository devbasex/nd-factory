import { z } from "zod";
import { idOf } from "../ids.ts";
import { NDF_HOME_MARK_KINDS } from "../ndf-home.ts";
import { okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { commitSha, githubRepo, repoPath } from "../values.ts";
import { at } from "./fields.ts";
import { missionClosed, ownedBy, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT } from "./marks.ts";
import { PRIMARY_TAKEN, REPOSITORY_IS_DOCUMENT_PLACE, SESSIONS_NOT_STOPPED, TRANSFER_BLOCKED } from "./projects.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F43: 仕事のリポジトリの登録と、テーマを読む操作（docs/nd-factory/detail/work-repository.md）。
// テーマは仕事のリポジトリの theme.md が正本で、表に行を持たない

const { read, human } = ownedBy("#813");

const title = z.string().min(1).max(300);
const line = z.string().min(1).max(300);

// テーマの 1 行。theme_id が null のテーマは、theme.md に正しい ID が無いので開けない
const themeRow = z.strictObject({
  theme_id: idOf("thm").nullable(),
  name: title,
  status: z.enum(["active", "paused", "done"]),
  // theme.md のパス
  path: repoPath,
  latest_decision: line.nullable(),
  next: line.nullable(),
  // フォルダの最後のコミットの時刻。履歴に無ければ null
  updated_at: at.nullable(),
  // id_duplicated は、パスの順で先にあるほかのテーマと ID が重なる
  problem: z.enum(["id_missing", "id_duplicated"]).nullable(),
});

// theme.md の無い、Markdown が直下にあるフォルダ。first は最初に開く文書
const folderRow = z.strictObject({ path: z.string().min(1), documents: z.int().min(1), first: repoPath });

const repositoryNow = {
  project_id: idOf("prj"),
  repository: githubRepo,
  // 今も GitHub で private か（I38）
  private: z.boolean(),
};

// 一覧の封筒は行のほかに値を持てないので、仕事のリポジトリ 1 つを 1 行にする
const themeSet = z.strictObject({
  ...repositoryNow,
  // コミットの無い空のリポジトリでは null
  commit: commitSha.nullable(),
  themes: z.array(themeRow),
  // 上限を超えて出していない数
  themes_omitted: z.int().min(0),
  folders: z.array(folderRow),
  folders_omitted: z.int().min(0),
  // GitHub がファイルの一覧を途中で切った。出していないテーマとフォルダの数は分からない
  truncated: z.boolean(),
});

// 節。kind が null の節は、決まった見出しに当たらない節で、heading が null なら最初の見出しのすぐ下の文
const section = z.strictObject({ kind: z.enum(["aim", "decisions", "undecided", "next", "handed"]).nullable(), heading: z.string().nullable(), body: z.string() });

const themeDetail = z.strictObject({
  ...repositoryNow,
  commit: commitSha,
  ...themeRow.shape,
  theme_id: idOf("thm"),
  sections: z.array(section),
  documents: z.array(z.strictObject({ path: repoPath, title, format: z.enum(["markdown", "html"]) })),
  documents_omitted: z.int().min(0),
});

const THEME = `thm_${uuid(0xc001)}`;
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NOW = { project_id: PROJECT_A, repository: "acme/notes", private: true };
const ROW: z.infer<typeof themeRow> = {
  theme_id: THEME,
  name: "問い合わせの対応を、人が考える仕事だけにする",
  status: "active",
  path: "support/theme.md",
  latest_decision: "2026-01-02 返事の下書きは AI、送るのは担当者にする",
  next: "どの種類の問い合わせから始めるかを、1 つに絞る。",
  updated_at: "2026-01-02T00:00:00.000Z",
  problem: null,
};
const SET: z.infer<typeof themeSet> = {
  ...NOW,
  commit: COMMIT,
  themes: [ROW, { ...ROW, theme_id: `thm_${uuid(0xc002)}`, name: "最初の 10 分で価値が伝わるようにする", path: "onboarding/theme.md", latest_decision: null, next: null }],
  themes_omitted: 0,
  folders: [{ path: "memo", documents: 2, first: "memo/README.md" }],
  folders_omitted: 0,
  truncated: false,
};
const DETAIL: z.infer<typeof themeDetail> = {
  ...NOW,
  ...ROW,
  theme_id: THEME,
  commit: COMMIT,
  sections: [
    { kind: "aim", heading: "ねらい", body: "担当者が、製品を良くする提案に時間を使えるようにする。" },
    { kind: "decisions", heading: "決めたことと理由", body: "- 2026-01-02 返事の下書きは AI、送るのは担当者にする\n  - 理由: 誤った返事を出したときの影響が大きい" },
    { kind: "undecided", heading: "まだ決めていないこと", body: "- 効果を何で見るか" },
    { kind: "next", heading: "次に考えること", body: "どの種類の問い合わせから始めるかを、1 つに絞る。" },
  ],
  documents: [{ path: "support/survey.md", title: "問い合わせの分け方", format: "markdown" }],
  documents_omitted: 0,
};

// documents_unreadable は GitHub App がリポジトリの中身を読めない（権限・導入の範囲・止められた導入）、version_not_found は設定したブランチが無い
const REASONS = [
  { code: "documents_unreadable", status: 409, when: "always", ground: "wait" },
  { code: "version_not_found", status: 409, when: "always", ground: "corruption" },
  { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
] as const;

// 本人の導入で読める、ndf-home の名前（ndf-home・ndf-home-<番号>）のリポジトリ 1 つ。印と中身の有無で、つなぐか作るかを決める
// （docs/nd-factory/mission-work.md の「専用のリポジトリ」）。empty は、GitHub の作成のページが足せるファイルのほかに中身が無い
const ndfHomeRow = z.strictObject({ github_repo: githubRepo, mark: z.enum(NDF_HOME_MARK_KINDS), empty: z.boolean(), private: z.boolean() });

// 登録と、別のリポジトリへの変更を断る理由
const REGISTER_REFUSED = [
  { code: "team_not_solo", status: 409, when: "always", ground: "visibility" },
  { code: "work_repository_exists", status: 409, when: "always", ground: "corruption" },
  { code: "repository_not_allowed", status: 409, when: "always", ground: "identity" },
  // GitHub で private と確かめられない（公開・組織の内部への公開を含む。I38）
  { code: "repository_not_private", status: 409, when: "always", ground: "visibility" },
  // 呼び出した人に見えるプロジェクトが、もう登録している。そのチームの人に見えてしまう
  { code: "repository_in_project", status: 409, when: "always", ground: "visibility" },
  PRIMARY_TAKEN,
  REPOSITORY_IS_DOCUMENT_PLACE,
] as const;

export const THEME_OPERATIONS = [
  // 1 人だけのチームの導入で読める ndf-home の候補。読めないリポジトリは、印の無い、中身のある、private と分からないものとして返す
  read("ndf_homes.list", ["F43"], {
    item: z.strictObject({ team_id: idOf("team") }),
    result: okList(ndfHomeRow),
    rowId: "github_repo",
    reasons: [{ code: "team_not_solo", status: 409, when: "always", ground: "visibility" }, { code: "github_rate_limited", status: 503, when: "always", ground: "wait" }],
    examples: {
      normal: [list([{ github_repo: "example-user/ndf-home", mark: "current", empty: false, private: true }])],
      edge: [
        list([]),
        list([
          { github_repo: "example-user/ndf-home", mark: "none", empty: false, private: true },
          { github_repo: "example-user/ndf-home-2", mark: "none", empty: true, private: true },
          { github_repo: "example-user/ndf-home-3", mark: "newer", empty: false, private: false },
        ]),
      ],
    },
  }),
  // 1 人だけのチームへ、プロジェクトを作って登録する。1 人に 1 つ
  human("work_repositories.create", ["F43"], "teams.list", { ...OWNER_ONLY_IDEMPOTENT, ...missionClosed("/me?item=work") }, {
    item: z.strictObject({ team_id: idOf("team"), github_repo: githubRepo, idempotency_key: uuidValue }),
    sameTarget: "item",
    reasons: REGISTER_REFUSED,
    result: okItem(z.strictObject({ project_id: idOf("prj"), team_id: idOf("team") })),
    examples: { normal: [one({ project_id: PROJECT_A, team_id: `team_${uuid(0xa001)}` })], edge: [] },
  }),
  // 別のリポジトリに変える。今のプロジェクト（project_id）を永久にアーカイブし、新しいプロジェクトを作って指す。操作の記録に、前（repo_id）と後（new_repo_id）のリポジトリを残す
  human("work_repositories.update", ["F43"], "repositories.list", { ...OWNER_ONLY, auditKeys: ["project_id", "repo_id", "new_repo_id"], ...missionClosed("/me?item=work") }, {
    item: z.strictObject({ project_id: idOf("prj"), repo_id: idOf("repo"), github_repo: githubRepo }),
    sameTarget: ["project_id"],
    reasons: [...REGISTER_REFUSED, ...TRANSFER_BLOCKED, SESSIONS_NOT_STOPPED],
    result: okItem(z.strictObject({ project_id: idOf("prj"), new_repo_id: idOf("repo") })),
    examples: { normal: [one({ project_id: `prj_${uuid(0xc011)}`, new_repo_id: `repo_${uuid(0xc012)}` })], edge: [] },
  }),
  // 登録を外す。プロジェクトを永久にアーカイブし、GitHub のリポジトリには何もしない。repo_id は、操作の記録に残すために受け、今の登録と違えば断る
  human("work_repositories.delete", ["F43"], "repositories.list", { ...OWNER_ONLY, auditKeys: ["project_id", "repo_id"], ...missionClosed("/me?item=work") }, {
    item: z.strictObject({ project_id: idOf("prj"), repo_id: idOf("repo") }),
    sameTarget: ["project_id"],
    reasons: [...TRANSFER_BLOCKED, SESSIONS_NOT_STOPPED],
    result: okItem(z.strictObject({ project_id: idOf("prj") })),
    examples: { normal: [one({ project_id: PROJECT_A })], edge: [] },
  }),
  read("themes.list", ["F43"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    result: okList(themeSet),
    rowId: "project_id",
    reasons: REASONS,
    examples: {
      normal: [list([SET])],
      edge: [list([{ ...SET, private: false, themes: [{ ...ROW, theme_id: null, problem: "id_missing", status: "done", updated_at: null }, { ...ROW, problem: "id_duplicated" }], themes_omitted: 3, folders_omitted: 2, truncated: true }])],
    },
  }),
  read("themes.get", ["F43"], {
    item: z.strictObject({ project_id: idOf("prj"), theme_id: idOf("thm") }),
    result: okItem(themeDetail),
    targetId: "theme_id",
    reasons: REASONS,
    examples: {
      normal: [one(DETAIL)],
      edge: [one({ ...DETAIL, private: false, status: "paused", sections: [{ kind: null, heading: null, body: "メモ" }, { kind: null, heading: "参考", body: "" }], documents: [], documents_omitted: 5, latest_decision: null, next: null })],
    },
  }),
] as const;
