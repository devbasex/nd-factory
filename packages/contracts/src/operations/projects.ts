import { z } from "zod";
import { awsRoleArn, gcpProvider, gcpServiceAccount } from "../cloud-federation.ts";
import { DEFAULT_DOC_PATHS, docBranch, docPaths } from "../document-outline.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { secretDelivery } from "../rows/secrets.ts";
import { githubIssueRef, githubRepo, issueAssignee } from "../values.ts";
import { at, REASON_FIELDS, TEAM_SOLO, version } from "./fields.ts";
import { missionClosed, ownedBy, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F4〜F6: プロジェクト・GitHub App の導入・リポジトリ・割り当ての移し（受け持つ子 #5）。
// R8・R10 のページが読み書きする操作の最初の形は #28 が書く
const { read, write, human } = ownedBy("#5");
// 開発のセッションの AI が確認なしで変えたとき（machine.setting_plans.create の mode）に、変更の記録とセッションを操作の記録に残す
const DIRECT_CHANGE_AUDIT_KEYS = ["project_id", "change_id", "session_id"] as const;
const { human: humanCloud } = ownedBy("#1019");

// 全部か無かの上限は要素 1 つの書き込みの件の数から見積もる（詳細設計の「全部か無かの上限」）。
// projects.create はプロジェクト・主リポジトリ・メインの控え・サブのリポジトリ（SUB_REPOSITORIES_MAX まで）・割り当て・記録の行・冪等の済みの行の
// 6 + 10 = 16 件と、リポジトリごとの .ndf/ の用意の行の 1 + 10 = 11 件。repositories.add はリポジトリの行・プロジェクトの行・.ndf/ の用意の行・記録の行・冪等の済みの行の 5 件。
// どちらも、呼び出し元が今も持ち主であることの席の照らしが 1 件加わる（要素ごとにチームが違うときが最大）。
// ミッションの証明で作るとき（#3675）は、projects.create に、元のプロジェクトの照らしと会話への知らせの 2 件が加わる。
// 主体が人のときは要求元の対応の行とセッションの取り消しの行の照らしの 2 件が 1 回だけ入るため、
// 上限は 100 件から 2 件を残して決める（データの文書の「人の書き込みの要求元の照らし」）。
// projects.create は 3 × 30 + 2 = 92 件、repositories.add は 16 × 6 + 2 = 98 件
const SUB_REPOSITORIES_MAX = 10;
const PROJECTS_CREATE_MAX_ITEMS = 3;
const REPOSITORIES_ADD_MAX_ITEMS = 16;

// プロジェクトの名前（フロントの「プロジェクトを作る」の 1〜100 字）
export const projectName = z.string().min(1).max(100);
const githubUrl = z.string().regex(/^https:\/\/github\.com\//).max(300);
const teamName = z.string().min(1).max(100);

// 見られるプロジェクトの一覧。枠の場所の一覧と、見られるプロジェクトの確かめ（そろえ方の段 1）が読む。
// team_id は今の割り当て先のチーム
const projectListRow = z.strictObject({
  project_id: idOf("prj"),
  team_id: idOf("team"),
  name: z.string().min(1),
  // 共有文書の置き場のリポジトリ（docs/nd-factory/detail/projects.md の「共有文書の置き場」）。決めていなければ null。
  // リポジトリを選ぶページが、登録できないものを選ぶ前に示すために読む
  shared_document_repository: githubRepo.nullable(),
});

// 割り当てを移す途中の状態（rows/projects.ts の transfer）。フロントは移す先と状態だけを読む。
// stopping は止めている途中、waiting は止め終えて移す先の持ち主の受け入れを待つ、withdrawn は取り下げた後の片づけの途中
const transferView = z.strictObject({
  transfer_id: idOf("trf"),
  to_team_id: idOf("team"),
  to_team_name: teamName,
  state: z.enum(["stopping", "waiting", "withdrawn"]),
  created_at: at,
});

// プロジェクトの 1 件。設定の「プロジェクト」が、名前・割り当て・移行・動いているセッションの数を読む。
// running_sessions は、このプロジェクトで動いているセッション（準備中と止めている途中を含む）の数で、移すと止まり、ある間はアーカイブできない。確認のダイアログに出す
const projectDetail = z.strictObject({
  ...projectListRow.shape,
  version,
  transfer: transferView.nullable(),
  running_sessions: z.int().min(0),
  // クラウドの連携（docs/nd-factory/detail/secrets.md の「1 時間の証明（OIDC）」）。設定のファイルに cloud_federation を書かない設置では null。
  // issuer と subject は、利用者が自分のクラウドに作る信頼の設定へ書く値。クラウドごとの値は、決めていなければ null
  cloud_federation: z
    .strictObject({
      issuer: z.url(),
      subject: z.string().min(1),
      aws: z.strictObject({ role_arn: awsRoleArn, delivery: secretDelivery }).nullable(),
      gcp: z.strictObject({ provider: gcpProvider, service_account: gcpServiceAccount.nullable(), delivery: secretDelivery }).nullable(),
    })
    .nullable(),
});
type ProjectDetail = z.infer<typeof projectDetail>;

// プロジェクトに登録したリポジトリの行（rows/projects.ts の repositoryRow）。主はちょうど 1 つ（I1）
const repositoryListRow = z.strictObject({
  repo_id: idOf("repo"),
  project_id: idOf("prj"),
  github_repo: githubRepo,
  primary: z.boolean(),
  added_at: at,
  // 文書ビューアが読むブランチ（null は既定のブランチ）と文書の置き場
  doc_branch: docBranch,
  doc_paths: docPaths,
});
type RepositoryListRow = z.infer<typeof repositoryListRow>;

/** GitHub で読める人を数える上限 */
export const READERS_MAX = 100;

// チームが結んだ GitHub App の導入の行。導入の状態・アカウントの名前・導入の対象のリポジトリは、使う時に GitHub から読んだ値
// （docs/nd-factory/detail/projects.md の「プロジェクトとリポジトリ」）。repositories は、そのチームが登録の候補にできるリポジトリ
const installationRow = z.strictObject({
  installation_id: z.int().min(1),
  team_id: idOf("team"),
  account: z.string().min(1).max(39),
  state: z.enum(["active", "suspended"]),
  repositories: z.array(githubRepo).max(1000),
  // repositories のうち、GitHub で private のもの。仕事のリポジトリに選べる
  private_repositories: z.array(githubRepo).max(1000),
  // readers_of で指したリポジトリを GitHub で読める人の数。READERS_MAX 人で数え止める。
  // この導入のリポジトリでないか、GitHub から数を読めなければ null
  readers: z.int().min(0).max(READERS_MAX).nullable(),
});

// 開いている GitHub の Issue の行。開始のページ（R17）が、勧める作業として出す（docs/nd-factory/detail/web-screens.md）。
// rank は NDF の棚卸しの順位で、無ければ null（フロントは順位順、無ければ更新の新しい順に並べる）
const issueCandidateRow = z.strictObject({
  project_id: idOf("prj"),
  repository: githubRepo,
  issue: githubIssueRef,
  number: z.int().min(1),
  title: z.string().min(1).max(256),
  url: githubUrl,
  // 起票した人の GitHub の名前と、マイルストーンの名前。無ければ null
  author: z.string().min(1).max(100).nullable(),
  milestone: z.string().min(1).max(300).nullable(),
  rank: z.int().min(1).nullable(),
  updated_at: at,
});

// Issue の絞り込みの入力欄（題と番号・リポジトリ・マイルストーンの名前・担当者の GitHub の名前か NO_ASSIGNEE）。issue は 1 つだけ指して確かめるときに使い、ほかの絞り込みは効かない。
// 1 ページは 1 つのリポジトリの中だけを見るので、絞り込むと行が空で next_cursor だけがあるページが返りうる
const CANDIDATE_FIELDS = z.strictObject({
  query: z.string().min(1).max(100).optional(),
  repository: githubRepo.optional(),
  milestone: z.string().min(1).max(300).optional(),
  issue: githubIssueRef.optional(),
  assignee: issueAssignee.optional(),
});

// teams.list の見本のチーム
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const TRANSFER_A = `trf_${uuid(0xa201)}`;

const one = <T>(item: T) => ({ ok: true, item });

// 見本の連携。値はすべて作り物
const cloudFederation = (projectId: string, teamId: string): NonNullable<ProjectDetail["cloud_federation"]> => ({
  issuer: "https://api.example.com/oidc/cloud",
  subject: `${teamId}:${projectId}`,
  aws: { role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "always" },
  gcp: null,
});

const PROJECT: ProjectDetail = { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web", version: 1, transfer: null, running_sessions: 2, shared_document_repository: null, cloud_federation: { ...cloudFederation(PROJECT_A, TEAM_A), aws: null } };
const PROJECT_OTHER: ProjectDetail = { project_id: PROJECT_B, team_id: TEAM_B, name: "acme-api", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: { ...cloudFederation(PROJECT_B, TEAM_B), aws: null } };

const repository = (n: number, over: Partial<RepositoryListRow>): RepositoryListRow => ({
  repo_id: `repo_${uuid(0xa100 + n)}`,
  project_id: PROJECT_A,
  github_repo: "acme/web",
  primary: false,
  added_at: "2026-01-01T00:00:00.000Z",
  doc_branch: null,
  doc_paths: [...DEFAULT_DOC_PATHS],
  ...over,
});

const REPOSITORIES: RepositoryListRow[] = [
  repository(1, { github_repo: "acme/web", primary: true }),
  repository(2, { github_repo: "acme/ui", added_at: "2026-01-01T01:00:00.000Z" }),
  repository(3, { project_id: PROJECT_B, github_repo: "acme/api", primary: true }),
];

// 足したリポジトリ。成功の結果の k 件目と、repositories.list の書いた後の見本の k 件目が同じ ID を持つ
const ADDED_REPOSITORIES = Array.from({ length: AFTER_ROWS }, (_, k) =>
  repository(0x10 + k, { github_repo: k === 0 ? "acme/docs" : `acme/added-${k + 1}`, added_at: "2026-01-02T03:00:00.000Z" }),
);

const INSTALLATIONS = [
  {
    installation_id: 1001,
    team_id: TEAM_A,
    account: "acme",
    state: "active" as const,
    repositories: ["acme/web", "acme/ui", "acme/docs", "acme/api"],
    private_repositories: ["acme/docs"],
    readers: null,
  },
];

// 作ったプロジェクト。成功の結果の k 件目と、projects.list・projects.get の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_PROJECTS: ProjectDetail[] = Array.from({ length: AFTER_ROWS }, (_, k) => ({
  project_id: `prj_${uuid(0xa301 + k)}`,
  team_id: TEAM_A,
  name: `acme-new-${k + 1}`,
  version: 1,
  transfer: null,
  running_sessions: 0,
  shared_document_repository: null,
  cloud_federation: null,
}));

// 名前を変える入力欄（R8）
const UPDATE_FIELDS = z.strictObject({ name: projectName });

// 共有文書の置き場を決める入力欄（R9 のプロジェクトの項目）。null は外す
const SHARED_DOCUMENT_PLACE_FIELDS = z.strictObject({ github_repo: githubRepo.nullable() });

// クラウドの連携を決める入力欄（R9 のプロジェクトの項目）。ロールの ARN かプロバイダの名前が null なら、そのクラウドの設定を消す
const CLOUD_FEDERATION_FIELDS = z.discriminatedUnion("cloud", [
  z.strictObject({ cloud: z.literal("aws"), role_arn: awsRoleArn.nullable(), delivery: secretDelivery }),
  z.strictObject({ cloud: z.literal("gcp"), provider: gcpProvider.nullable(), service_account: gcpServiceAccount.nullable(), delivery: secretDelivery }),
]);

// 作るの入力欄（R10）。主のリポジトリはちょうど 1 つ（I1）なので 1 つの欄に持ち、サブは 0 以上を別の欄に持つ
const CREATE_FIELDS = z.strictObject({
  name: projectName,
  primary_repository: githubRepo,
  sub_repositories: z.array(githubRepo).max(SUB_REPOSITORIES_MAX).optional(),
});

// リポジトリを足す入力欄（R8）。足すのはサブのリポジトリで、主は作るときに決める
const ADD_FIELDS = z.strictObject({ github_repo: githubRepo });

// 文書の読み方を変える入力欄（R9 のプロジェクトの項目）
const REPOSITORY_UPDATE_FIELDS = z.strictObject({ doc_branch: docBranch, doc_paths: docPaths });

// フロントを通らない要求が主を欠いても、形の誤り（400）でなく 409 で拒む（I1）ため、アイテムでは主を省ける
const CREATE_ITEM_FIELDS = CREATE_FIELDS.partial({ primary_repository: true });

// 呼び出した人に見えるプロジェクトの、共有文書の置き場。登録すると、Issue とセッションの候補に出る
export const REPOSITORY_IS_DOCUMENT_PLACE = { code: "repository_is_document_place", status: 409, when: "always", ground: "visibility" } as const;

// 登録の 409。not_allowed は、登録する人が GitHub で読めると確かめて選んだ一覧（github_installations.link）の外か、導入が使えない
const REPOSITORY_REASONS = [
  { code: "repository_not_allowed", status: 409, when: "always", ground: "identity" },
  { code: "repository_already_added", status: 409, when: "always", ground: "corruption" },
  // 呼び出した人の仕事のリポジトリ。ほかのプロジェクトへ足すと、チームの人に見える（I36）
  { code: "repository_is_work", status: 409, when: "always", ground: "visibility" },
  REPOSITORY_IS_DOCUMENT_PLACE,
] as const;

// 同じチームの別のプロジェクトが、同じリポジトリをもうメインにしている（#775）
export const PRIMARY_TAKEN = { code: "primary_repository_taken", status: 409, when: "always", ground: "corruption" } as const;

// GitHub App を設定していない設置
const APP_UNCONFIGURED = { code: "github_app_unconfigured", status: 409, when: "always", ground: "off" } as const;
// 取引が無い・期限切れ・ほかの人かほかのセッションかほかのチームのもの・済んだものを分けない（ほかの人の取引の有無を伝えない）
const FLOW_INVALID = { code: "github_flow_invalid", status: 409, when: "always", ground: "corruption" } as const;

const REPOSITORIES_PER_INSTALLATION_MAX = 1000;
const githubId = z.int().min(1);
const FLOW_ID = uuid(0xa401);

// 割り当てを移す入力欄（R8）。移す先のチーム
const TRANSFER_FIELDS = z.strictObject({ to_team_id: idOf("team") });

// 受け入れ先のチームに届いた割り当ての移行の 1 行（R9 の受け入れ待ちの割り当て）。移す元のチームとプロジェクトの名前を持ち、
// version は受け入れの照合に使うプロジェクトの版。受け入れられるのは止め終えた（waiting）移行だけ
const incomingTransferRow = z.strictObject({
  transfer_id: idOf("trf"),
  project_id: idOf("prj"),
  project_name: projectName,
  from_team_id: idOf("team"),
  from_team_name: teamName,
  to_team_id: idOf("team"),
  state: z.enum(["stopping", "waiting"]),
  version,
  created_at: at,
});
type IncomingTransferRow = z.infer<typeof incomingTransferRow>;

// PROJECT_B（TEAM_B）を TEAM_A へ移す移行。止め終えて受け入れを待つ
const INCOMING: IncomingTransferRow = {
  transfer_id: `trf_${uuid(0xa202)}`,
  project_id: PROJECT_B,
  project_name: "acme-api",
  from_team_id: TEAM_B,
  from_team_name: "acme-lab",
  to_team_id: TEAM_A,
  state: "waiting",
  version: 2,
  created_at: "2026-01-02T00:00:00.000Z",
};

// 割り当ての移行の間は 409（I20）
export const TRANSFER_BLOCKED = [
  { code: "project_transfer_in_progress", status: 409, when: "always", ground: "wait" },
] as const;

export const SESSIONS_NOT_STOPPED = { code: "sessions_not_stopped", status: 409, when: "always", ground: "wait" } as const;

// 移した後と取り下げた後の 1 件。見本のプロジェクトごとに、変えた後の行
const transferred = (p: ProjectDetail, state: z.infer<typeof transferView>["state"]): ProjectDetail => ({
  ...p,
  version: p.version + 1,
  transfer: { transfer_id: TRANSFER_A, to_team_id: p.team_id === TEAM_A ? TEAM_B : TEAM_A, to_team_name: p.team_id === TEAM_A ? "acme-lab" : "acme", state, created_at: "2026-01-02T03:00:00.000Z" },
});

// 候補の 1 件。リポジトリごとに見出しを付けて出すので、リポジトリをまたいで並べる
const CANDIDATE_REPOS = ["acme/web", "acme/ui", "acme/docs"] as const;
const CANDIDATE_TITLES = [
  "ログイン画面の文言を直す",
  "検索の結果を並べ替える",
  "通知の設定を足す",
  "一覧の読み込みを速くする",
  "エラーの表示をそろえる",
  "設定の画面に説明を足す",
  "古い API の呼び出しを外す",
  "テストの待ちを減らす",
];

const CANDIDATES = Array.from({ length: 22 }, (_, i) => {
  const repository = CANDIDATE_REPOS[i % CANDIDATE_REPOS.length]!;
  const number = 40 + i;
  return {
    project_id: PROJECT_A,
    repository,
    issue: `${repository}#${number}`,
    number,
    title: CANDIDATE_TITLES[i % CANDIDATE_TITLES.length]!,
    url: `https://github.com/${repository}/issues/${number}`,
    author: "acme-dev",
    milestone: i % 4 === 3 ? null : `0${(i % 4) + 1}. 作り物の段階`,
    // 棚卸しの順位は先頭の 5 件だけが持つ
    rank: i < 5 ? i + 1 : null,
    updated_at: new Date(Date.UTC(2026, 0, 2, 3, 0) - i * 3_600_000).toISOString(),
  };
});

export const PROJECT_OPERATIONS = [
  read("projects.list", ["F4", "F7"], {
    item: z.strictObject(pageItem),
    result: okList(projectListRow),
    // 行は割り当て先のチームの ID も持つので、行自身の ID の項目を示す
    rowId: "project_id",
    examples: {
      normal: [
        {
          ok: true,
          items: [
            { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web", shared_document_repository: null },
            { project_id: PROJECT_B, team_id: TEAM_B, name: "acme-api", shared_document_repository: null },
          ],
          next_cursor: null,
        },
      ],
      edge: [{ ok: true, items: [{ project_id: PROJECT_A, team_id: TEAM_A, name: "p".repeat(200), shared_document_repository: `${"o".repeat(39)}/${"r".repeat(100)}` }], next_cursor: null }],
      after: { "projects.create": CREATED_PROJECTS.map(({ project_id, team_id, name, shared_document_repository }) => ({ project_id, team_id, name, shared_document_repository })) },
    },
  }),
  read("projects.get", ["F4"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    result: okItem(projectDetail),
    targetId: "project_id",
    examples: {
      normal: [one(PROJECT)],
      edge: [
        one({
          ...PROJECT,
          name: "p".repeat(200),
          running_sessions: 999,
          shared_document_repository: `${"o".repeat(39)}/${"r".repeat(100)}`,
          cloud_federation: {
            ...cloudFederation(PROJECT_A, TEAM_A),
            gcp: { provider: "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory", service_account: null, delivery: "ask" },
          },
          transfer: { ...transferred(PROJECT, "stopping").transfer!, to_team_name: "t".repeat(100) },
        }),
      ],
      after: {
        "projects.create": CREATED_PROJECTS.map(one),
        "projects.update": [one({ ...PROJECT, name: "acme-web-renamed", version: 2 }), one({ ...PROJECT_OTHER, name: "acme-api-renamed", version: 2 })],
        "shared_document_places.update": [PROJECT, PROJECT_OTHER].map((p) => one({ ...p, shared_document_repository: "acme/docs", version: 2 })),
        "cloud_federations.update": [PROJECT, PROJECT_OTHER].map((p) => one({ ...p, cloud_federation: cloudFederation(p.project_id, p.team_id), version: 2 })),
        "project_transfers.create": [one(transferred(PROJECT, "stopping")), one(transferred(PROJECT_OTHER, "stopping"))],
        "project_transfers.delete": [one(transferred(PROJECT, "withdrawn")), one(transferred(PROJECT_OTHER, "withdrawn"))],
      },
    },
  }),
  // ミッションの証明では、split_approval_id が指す分離の範囲の承認を本人がしてあり、見られる人が元のプロジェクトと変わらない要素だけを通す（#3675。docs/nd-factory/mission-setting-plans.md の「確定のカードを出さずに作るプロジェクト」）
  human("projects.create", ["F4"], "teams.list", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: PROJECTS_CREATE_MAX_ITEMS }, auditKeys: ["project_id", "team_id", "split_approval_id"], ...missionClosed("/projects?team={team_id}&new=1", "per_item") }, {
    fields: CREATE_FIELDS,
    reasons: [{ code: "primary_repository_missing", status: 409, when: "always", ground: "corruption" }, PRIMARY_TAKEN, ...REPOSITORY_REASONS],
    item: itemWith(CREATE_ITEM_FIELDS, { team_id: idOf("team"), split_approval_id: idOf("apr").optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ project_id: idOf("prj"), team_id: idOf("team") })),
    after: [
      { read: "projects.list", target: "result.item.project_id" },
      { read: "projects.get", target: "result.item.project_id" },
    ],
    examples: { normal: CREATED_PROJECTS.map((p) => one({ project_id: p.project_id, team_id: p.team_id })), edge: [] },
  }),
  // ask_human_only を変える要素だけ人だけ（docs/nd-factory/detail/api.md の「人に限る操作」）。委任が自分の答えられる問いの範囲を広げないため。
  // 今変えられるのは名前だけなので、人だけの要素はまだ無い。ask_human_only の項目は、問いの答えを作る子が足す
  write("projects.update", ["F4"], "manage", { ...OWNER_ONLY, humanOnly: "per_item", auditKeys: DIRECT_CHANGE_AUDIT_KEYS }, {
    fields: UPDATE_FIELDS,
    item: itemWith(UPDATE_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ project_id: idOf("prj"), version })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    examples: { normal: [one({ project_id: PROJECT_A, version: 2 })], edge: [] },
  }),
  // 共有文書の置き場を決める・外す。見られる範囲を決めるので人だけ（P2）。projects.update に足さないのは、委任から呼べる操作と印を分けるため
  human("shared_document_places.update", ["F4"], "projects.get", { ...OWNER_ONLY, ...missionClosed("/p/{project_id}/settings?item=shared-documents") }, {
    fields: SHARED_DOCUMENT_PLACE_FIELDS,
    item: itemWith(SHARED_DOCUMENT_PLACE_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    reasons: [
      { code: "repository_not_allowed", status: 409, when: "always", ground: "identity" },
      // GitHub で private と確かめられない（公開・組織の内部への公開を含む）
      { code: "repository_not_private", status: 409, when: "always", ground: "visibility" },
      { code: "repository_is_work", status: 409, when: "always", ground: "visibility" },
      // 呼び出した人に見えるプロジェクトが登録している。登録したリポジトリは、Issue とセッションの候補に出る
      { code: "repository_in_project", status: 409, when: "always", ground: "visibility" },
    ],
    result: okItem(z.strictObject({ project_id: idOf("prj"), version })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    examples: { normal: [one({ project_id: PROJECT_A, version: 2 })], edge: [] },
  }),
  // クラウドの連携を決める・消す。委任から強いロールへ向け替えると、セッションに渡る権限が人の判断なしに広がるので、人だけ
  humanCloud("cloud_federations.update", ["F44"], "projects.get", { ...OWNER_ONLY, auditKeys: ["project_id"] }, {
    fields: CLOUD_FEDERATION_FIELDS,
    item: itemWith(CLOUD_FEDERATION_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    // 設定のファイルに cloud_federation を書かない設置
    reasons: [{ code: "cloud_federation_unconfigured", status: 409, when: "always", ground: "off" }],
    result: okItem(z.strictObject({ project_id: idOf("prj"), version })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    examples: { normal: [one({ project_id: PROJECT_A, version: 2 })], edge: [] },
  }),
  read("github_installations.list", ["F5"], {
    item: z.strictObject({ team_id: idOf("team"), readers_of: githubRepo.optional(), ...pageItem }),
    result: okList(installationRow),
    examples: {
      normal: [list(INSTALLATIONS)],
      edge: [list([{ ...INSTALLATIONS[0]!, account: "a".repeat(39), state: "suspended" as const, repositories: [], private_repositories: [], readers: 100 }])],
    },
  }),
  // 導入を結ぶ流れの 3 つの操作（docs/nd-factory/detail/projects.md の「プロジェクトとリポジトリ」）。
  // start は取引を作り、App を入れる URL と、もう入れてある App を結ぶための認可の URL を返す。state はどちらの URL にも入っている
  human("github_installations.start", ["F5"], "github_installations.list", OWNER_ONLY_IDEMPOTENT, {
    item: z.strictObject({ team_id: idOf("team"), idempotency_key: uuidValue }),
    sameTarget: "item",
    reasons: [APP_UNCONFIGURED],
    result: okItem(z.strictObject({ state: uuidValue, install_url: z.url(), authorize_url: z.url() })),
    examples: {
      normal: [
        one({
          state: FLOW_ID,
          install_url: `https://github.com/apps/acme-nd-factory/installations/new?state=${FLOW_ID}`,
          authorize_url: `https://github.com/login/oauth/authorize?client_id=acme-client&state=${FLOW_ID}`,
        }),
      ],
      edge: [],
    },
  }),
  // 戻りの認可コードで結ぶ人を確かめ、その人が読める候補を返す。code は認可の情報。installation_id は戻りの URL の値で、
  // 信じずに、その人から見える導入を絞る条件にだけ使う
  human("github_installations.verify", ["F5"], "github_installations.list", { ...OWNER_ONLY_IDEMPOTENT, secretInput: true }, {
    item: z.strictObject({ team_id: idOf("team"), state: uuidValue, code: z.string().min(1).max(512), installation_id: githubId.optional(), idempotency_key: uuidValue }),
    sameTarget: "item",
    reasons: [
      APP_UNCONFIGURED,
      FLOW_INVALID,
      { code: "github_code_rejected", status: 409, when: "always", ground: "identity" },
      { code: "github_installation_not_visible", status: 409, when: "always", ground: "identity" },
      { code: "github_repositories_too_many", status: 409, when: "always", ground: "capacity" },
    ],
    result: okItem(
      z.strictObject({
        state: uuidValue,
        installations: z.array(
          z.strictObject({
            installation_id: githubId,
            account: z.string().min(1).max(39),
            // 呼び出した人が、この導入をこのチームへもう結んでいれば真。偽ならフロントは候補をすべて選んで出す
            linked: z.boolean(),
            // GitHub で App に許したリポジトリの範囲。selected（選んだリポジトリだけ）なら、フロントは選ぶ欄を出さずに結べる（fewer-actions.md の T2）
            selection: z.enum(["all", "selected"]),
            repositories: z
              .array(
                z.strictObject({
                  repository_id: githubId,
                  name: githubRepo,
                  // 今の結びで許したリポジトリか。ID で照らすので、名前を変えても外れない
                  linked: z.boolean(),
                  // 呼び出した人が、自分の席のあるほかのチームへ、このリポジトリを結んでいるか。真ならフロントは選ぶ欄を出し、自動で結ばない
                  elsewhere: z.boolean(),
                  // このチームのプロジェクトのうち呼び出した人に見えるものが、このリポジトリを登録しているか（repository）、
                  // 共有文書の置き場にしているか（shared_documents）。結びから外すときに、何が使えなくなるかを示す
                  uses: z.array(z.strictObject({ project: projectName, as: z.enum(["repository", "shared_documents"]) })),
                }),
              )
              .max(REPOSITORIES_PER_INSTALLATION_MAX),
          }),
        ),
      }),
    ),
    examples: {
      normal: [
        one({
          state: FLOW_ID,
          installations: [
            {
              installation_id: 1001,
              account: "acme",
              linked: true,
              selection: "all",
              repositories: ["acme/web", "acme/ui", "acme/docs", "acme/api"].map((name, k) => ({
                repository_id: 2001 + k,
                name,
                linked: k < 2,
                elsewhere: false,
                uses: k === 0 ? [{ project: "acme-web", as: "repository" as const }] : [],
              })),
            },
          ],
        }),
      ],
      // このチームへ初めて結ぶ導入
      edge: [one({ state: FLOW_ID, installations: [{ installation_id: 1001, account: "acme", linked: false, selection: "selected", repositories: [{ repository_id: 2001, name: "acme/web", linked: false, elsewhere: false, uses: [] }] }] })],
    },
  }),
  // 取引に控えた候補の中から、チームに許すリポジトリを選んで結ぶ。候補の外が 1 つでもあれば結ばない
  human("github_installations.link", ["F5"], "github_installations.list", OWNER_ONLY_IDEMPOTENT, {
    item: z.strictObject({
      team_id: idOf("team"),
      state: uuidValue,
      installation_id: githubId,
      repository_ids: z.array(githubId).min(1).max(REPOSITORIES_PER_INSTALLATION_MAX),
      idempotency_key: uuidValue,
    }),
    sameTarget: "item",
    reasons: [FLOW_INVALID, { code: "github_repository_not_readable", status: 409, when: "always", ground: "identity" }],
    result: okItem(z.strictObject({ team_id: idOf("team"), installation_id: githubId })),
    examples: { normal: [one({ team_id: TEAM_A, installation_id: 1001 })], edge: [] },
  }),
  read("repositories.list", ["F5"], {
    item: z.strictObject({ project_id: idOf("prj"), ...pageItem }),
    result: okList(repositoryListRow),
    // 行はプロジェクトの ID も持つので、行自身の ID の項目を示す
    rowId: "repo_id",
    examples: {
      normal: [list(REPOSITORIES)],
      edge: [list([repository(4, { github_repo: `${"o".repeat(39)}/${"r".repeat(100)}`, primary: true })])],
      after: {
        "repositories.add": ADDED_REPOSITORIES,
        "repositories.update": Object.fromEntries([...REPOSITORIES, ...ADDED_REPOSITORIES].map((row) => [row.repo_id, { row: { ...row, doc_branch: "docs", doc_paths: ["docs", "design"] } }])),
      },
    },
  }),
  // 登録したリポジトリが GitHub で非公開か。GitHub へ聞くので、枠が繰り返し読む repositories.list には入れない
  read("repositories.get", ["F5"], {
    item: z.strictObject({ project_id: idOf("prj"), repository: githubRepo }),
    // private は、非公開と確かめられたときだけ真。確かめられなければ公開とみなして偽
    result: okItem(z.strictObject({ project_id: idOf("prj"), repository: githubRepo, private: z.boolean() })),
    targetId: "repository",
    examples: { normal: [one({ project_id: PROJECT_A, repository: "acme/web", private: true })], edge: [one({ project_id: PROJECT_A, repository: "acme/web", private: false })] },
  }),
  write("repositories.add", ["F5"], "manage", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: REPOSITORIES_ADD_MAX_ITEMS } }, {
    fields: ADD_FIELDS,
    // primary は、主を替えようとする要求を 409 で拒む（I1）ための項目。登録できるのはサブだけ。
    // doc_branch と doc_paths は、外したリポジトリを元に戻すときに、文書の場所も 1 回で戻すための項目。無ければ既定にする
    item: itemWith(ADD_FIELDS, { project_id: idOf("prj"), primary: z.boolean().optional(), doc_branch: docBranch.optional(), doc_paths: docPaths.optional(), idempotency_key: uuidValue }),
    reasons: [{ code: "primary_repository_exists", status: 409, when: "always", ground: "corruption" }, ...REPOSITORY_REASONS],
    sameTarget: "item",
    result: okItem(z.strictObject({ repo_id: idOf("repo"), project_id: idOf("prj") })),
    after: [{ read: "repositories.list", target: "result.item.repo_id" }],
    examples: { normal: ADDED_REPOSITORIES.map((r) => one({ repo_id: r.repo_id, project_id: r.project_id })), edge: [] },
  }),
  // 照合の値を持たない。後から保存した値で置き換える
  write("repositories.update", ["F5", "F38"], "manage", { ...OWNER_ONLY, auditKeys: DIRECT_CHANGE_AUDIT_KEYS }, {
    fields: REPOSITORY_UPDATE_FIELDS,
    item: itemWith(REPOSITORY_UPDATE_FIELDS, { repo_id: idOf("repo"), project_id: idOf("prj") }),
    sameTarget: ["repo_id"],
    result: okItem(z.strictObject({ repo_id: idOf("repo"), project_id: idOf("prj") })),
    after: [{ read: "repositories.list", target: "item.repo_id" }],
    examples: { normal: REPOSITORIES.map((r) => one({ repo_id: r.repo_id, project_id: r.project_id })), edge: [] },
  }),
  // 外した行は一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）。主は外せない
  write("repositories.remove", ["F5"], "manage", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { repo_id: idOf("repo"), project_id: idOf("prj") }),
    sameTarget: ["repo_id"],
    reasons: [{ code: "primary_repository", status: 409, when: "always", ground: "corruption" }],
    result: okItem(z.strictObject({ repo_id: idOf("repo") })),
    examples: { normal: [one({ repo_id: REPOSITORIES[1]!.repo_id })], edge: [] },
  }),
  // 受け入れ先のチームに届いた移行の一覧（R9）。受け入れた後は一覧から消えるが、書いた後の見本は行を消す形を持たないので、
  // 受け入れは反映先を持たない（フロントは確定の後に読み直す）
  read("project_transfers.list", ["F6"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(incomingTransferRow),
    rowId: "transfer_id",
    examples: {
      normal: [list([INCOMING, { ...INCOMING, transfer_id: `trf_${uuid(0xa203)}`, project_name: "acme-batch", state: "stopping", version: 1 }])],
      edge: [list([{ ...INCOMING, project_name: "p".repeat(100), from_team_name: "t".repeat(100) }])],
    },
  }),
  // 確定待ちに置くとき、移す先のチームの ID と対象のバージョンを保存する（web-data.md の「操作の 3 つの扱い」）
  human("project_transfers.create", ["F6"], "project_transfers.list", { ...OWNER_ONLY_IDEMPOTENT, ...missionClosed("/p/{project_id}/settings?item=assignment") }, {
    fields: TRANSFER_FIELDS,
    item: itemWith(TRANSFER_FIELDS, { project_id: idOf("prj"), version, idempotency_key: uuidValue }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ transfer_id: idOf("trf"), project_id: idOf("prj") })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    reasons: [...TRANSFER_BLOCKED, TEAM_SOLO],
    examples: { normal: [one({ transfer_id: TRANSFER_A, project_id: PROJECT_A })], edge: [] },
  }),
  // 確定待ちに置くとき、対象のバージョン・移行の ID・受け入れ先のチームの ID を保存する（web-data.md の「操作の 3 つの扱い」）。
  // 受け入れ先のチームはまだこのプロジェクトを見られないので、アイテムにプロジェクトの ID を持たせない
  human("project_transfers.accept", ["F6"], "project_transfers.list", { ...OWNER_ONLY, ...missionClosed("/projects?team={team_id}") }, {
    item: z.strictObject({ transfer_id: idOf("trf"), team_id: idOf("team"), version }),
    sameTarget: ["transfer_id"],
    reasons: [PRIMARY_TAKEN, TEAM_SOLO],
    result: okItem(z.strictObject({ transfer_id: idOf("trf"), project_id: idOf("prj") })),
    examples: { normal: [one({ transfer_id: INCOMING.transfer_id, project_id: INCOMING.project_id })], edge: [] },
  }),
  // 確定待ちに置くとき、取り下げる移行の ID と対象のバージョンを保存する
  human("project_transfers.delete", ["F6"], "project_transfers.list", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { transfer_id: idOf("trf"), project_id: idOf("prj"), version }),
    sameTarget: ["transfer_id"],
    result: okItem(z.strictObject({ transfer_id: idOf("trf"), project_id: idOf("prj") })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    examples: { normal: [one({ transfer_id: TRANSFER_A, project_id: PROJECT_A })], edge: [] },
  }),
  // 永久にアーカイブした後のプロジェクトはどのチームからも見えない（読み出しは not_found）ので、反映先を持たない。確定待ちに置くとき、対象のバージョンを保存する
  human("projects.archive", ["F6"], "projects.get", { ...OWNER_ONLY, ...missionClosed("/p/{project_id}/settings?item=danger") }, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ project_id: idOf("prj") })),
    // 割り当ての移し・オーガナイザー・セッションの順に見て、最初に当たったものを返す
    reasons: [...TRANSFER_BLOCKED, { code: "organizers_not_ended", status: 409, when: "always", ground: "wait" }, SESSIONS_NOT_STOPPED],
    examples: { normal: [one({ project_id: PROJECT_A })], edge: [] },
  }),
  // 指せない理由は、プロジェクトに登録していないリポジトリ・GitHub App がそのリポジトリの Issue を読めない（App の権限か導入の範囲）・
  // 開いている Issue が無い（閉じた・無い番号・Pull Request の番号）
  read("issue_candidates.list", ["F8"], {
    fields: CANDIDATE_FIELDS,
    item: itemWith(CANDIDATE_FIELDS, { project_id: idOf("prj"), ...pageItem }),
    result: okList(issueCandidateRow),
    // 行はプロジェクトの ID も持つので、行自身の ID の項目を示す
    rowId: "issue",
    reasons: [
      { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
      { code: "issues_unreadable", status: 409, when: "always", ground: "wait" },
      { code: "issue_not_open", status: 409, when: "always", ground: "corruption" },
    ],
    examples: {
      normal: [list(CANDIDATES)],
      edge: [list([{ ...CANDIDATES[0]!, title: "t".repeat(256), rank: null }])],
    },
  }),
] as const;
