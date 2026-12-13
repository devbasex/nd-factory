import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { githubRepo } from "../values.ts";
import { at, REASON_FIELDS, version } from "./fields.ts";
import { OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, PROJECT_A, PROJECT_B, uuid } from "./samples.ts";

// F4〜F6: プロジェクト・GitHub App の導入・リポジトリ・割り当ての移し（受け持つ子 #5）。
// 画面 R8・R10 が読み書きする操作の最初の形は #28 が書く
const { read, write, human } = ownedBy("#5");

// 全部か無かの上限は要素 1 つの書き込みの件の数から見積もる（詳細設計の「全部か無かの上限」）。
// projects.create はプロジェクト・主リポジトリ・サブのリポジトリ（SUB_REPOSITORIES_MAX まで）・割り当て・記録の行・冪等の済みの行の
// 5 + 10 = 15 件、repositories.add はリポジトリの行・プロジェクトの行の照らし・記録の行・冪等の済みの行の 4 件。
// 主体が人のときは要求元の対応の行とセッションの取り消しの行の照らしの 2 件が 1 回だけ入るため、
// 上限は 100 件から 2 件を残して決める（データの文書の「人の書き込みの要求元の照らし」）。
// projects.create は 6 × 15 + 2 = 92 件、repositories.add は 24 × 4 + 2 = 98 件
const SUB_REPOSITORIES_MAX = 10;
const PROJECTS_CREATE_MAX_ITEMS = 6;
const REPOSITORIES_ADD_MAX_ITEMS = 24;

// プロジェクトの名前（screens.md の「プロジェクトを作る」の 1〜100 字）
const projectName = z.string().min(1).max(100);
const teamName = z.string().min(1).max(100);

// 見られるプロジェクトの一覧。枠の場所の一覧と、見られるプロジェクトの確かめ（そろえ方の段 1）が読む。
// team_id は今の割り当て先のチーム
const projectListRow = z.strictObject({
  project_id: idOf("prj"),
  team_id: idOf("team"),
  name: z.string().min(1),
});

// 割り当てを移す途中の状態（rows/projects.ts の transfer）。画面は移す先と状態だけを読む。
// stopping は止めている途中、waiting は止め終えて移す先の持ち主の受け入れを待つ、withdrawn は取り下げた後の片づけの途中
const transferView = z.strictObject({
  transfer_id: idOf("trf"),
  to_team_id: idOf("team"),
  to_team_name: teamName,
  state: z.enum(["stopping", "waiting", "withdrawn"]),
  created_at: at,
});

// プロジェクトの 1 件。スプリントの一覧（R3）は名前を、プロジェクトの設定（R8）は名前・割り当て・移行・終わっていないスプリントの数を読む。
// unfinished_sprints は、移す・閉じると止まる（動いているか止まった）スプリントの数で、確認のダイアログに出す
const projectDetail = z.strictObject({
  ...projectListRow.shape,
  version,
  transfer: transferView.nullable(),
  unfinished_sprints: z.int().min(0),
});
type ProjectDetail = z.infer<typeof projectDetail>;

// プロジェクトに登録したリポジトリの行（rows/projects.ts の repositoryRow）。主はちょうど 1 つ（I1）
const repositoryListRow = z.strictObject({
  repo_id: idOf("repo"),
  project_id: idOf("prj"),
  github_repo: githubRepo,
  primary: z.boolean(),
  added_at: at,
});
type RepositoryListRow = z.infer<typeof repositoryListRow>;

// チームが結んだ GitHub App の導入の行。導入の状態・アカウントの名前・導入の対象のリポジトリは、使う時に GitHub から読んだ値
// （docs/nd-factory/detail/users-and-teams.md の「プロジェクトとリポジトリ」）。repositories は、そのチームが登録の候補にできるリポジトリ
const installationRow = z.strictObject({
  installation_id: z.int().min(1),
  team_id: idOf("team"),
  account: z.string().min(1).max(39),
  state: z.enum(["active", "suspended"]),
  repositories: z.array(githubRepo).max(1000),
});

// teams.list の見本のチーム
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const TRANSFER_A = `trf_${uuid(0xa201)}`;

const one = <T>(item: T) => ({ ok: true, item });

const PROJECT: ProjectDetail = { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web", version: 1, transfer: null, unfinished_sprints: 2 };
const PROJECT_OTHER: ProjectDetail = { project_id: PROJECT_B, team_id: TEAM_B, name: "acme-api", version: 1, transfer: null, unfinished_sprints: 1 };

const repository = (n: number, over: Partial<RepositoryListRow>): RepositoryListRow => ({
  repo_id: `repo_${uuid(0xa100 + n)}`,
  project_id: PROJECT_A,
  github_repo: "acme/web",
  primary: false,
  added_at: "2026-01-01T00:00:00.000Z",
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
  },
];

// 作ったプロジェクト。成功の結果の k 件目と、projects.list・projects.get の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_PROJECTS: ProjectDetail[] = Array.from({ length: AFTER_ROWS }, (_, k) => ({
  project_id: `prj_${uuid(0xa301 + k)}`,
  team_id: TEAM_A,
  name: `acme-new-${k + 1}`,
  version: 1,
  transfer: null,
  unfinished_sprints: 0,
}));

// 名前を変える入力欄（R8）
const UPDATE_FIELDS = z.strictObject({ name: projectName });

// 作るの入力欄（R10）。主のリポジトリはちょうど 1 つ（I1）なので 1 つの欄に持ち、サブは 0 以上を別の欄に持つ
const CREATE_FIELDS = z.strictObject({
  name: projectName,
  primary_repository: githubRepo,
  sub_repositories: z.array(githubRepo).max(SUB_REPOSITORIES_MAX).optional(),
});

// リポジトリを足す入力欄（R8）。足すのはサブのリポジトリで、主は作るときに決める
const ADD_FIELDS = z.strictObject({ github_repo: githubRepo });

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

// 割り当ての移行の間と、資格情報の差し替えの保留の間は 409（I20）
const TRANSFER_BLOCKED = [
  { code: "project_transfer_in_progress", status: 409, when: "always" },
  { code: "credential_rotation_in_progress", status: 409, when: "always" },
] as const;

// 移した後と取り下げた後の 1 件。見本のプロジェクトごとに、変えた後の行
const transferred = (p: ProjectDetail, state: z.infer<typeof transferView>["state"]): ProjectDetail => ({
  ...p,
  version: p.version + 1,
  transfer: { transfer_id: TRANSFER_A, to_team_id: p.team_id === TEAM_A ? TEAM_B : TEAM_A, to_team_name: p.team_id === TEAM_A ? "acme-lab" : "acme", state, created_at: "2026-01-02T03:00:00.000Z" },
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
            { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web" },
            { project_id: PROJECT_B, team_id: TEAM_B, name: "acme-api" },
          ],
          next_cursor: null,
        },
      ],
      edge: [{ ok: true, items: [{ project_id: PROJECT_A, team_id: TEAM_A, name: "p".repeat(200) }], next_cursor: null }],
      after: { "projects.create": CREATED_PROJECTS.map(({ project_id, team_id, name }) => ({ project_id, team_id, name })) },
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
          unfinished_sprints: 999,
          transfer: { ...transferred(PROJECT, "stopping").transfer!, to_team_name: "t".repeat(100) },
        }),
      ],
      after: {
        "projects.create": CREATED_PROJECTS.map(one),
        "projects.update": [one({ ...PROJECT, name: "acme-web-renamed", version: 2 }), one({ ...PROJECT_OTHER, name: "acme-api-renamed", version: 2 })],
        "project_transfers.create": [one(transferred(PROJECT, "stopping")), one(transferred(PROJECT_OTHER, "stopping"))],
        "project_transfers.delete": [one(transferred(PROJECT, "withdrawn")), one(transferred(PROJECT_OTHER, "withdrawn"))],
      },
    },
  }),
  human("projects.create", ["F4"], "teams.list", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: PROJECTS_CREATE_MAX_ITEMS } }, {
    fields: CREATE_FIELDS,
    item: itemWith(CREATE_FIELDS, { team_id: idOf("team"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ project_id: idOf("prj"), team_id: idOf("team") })),
    after: [
      { read: "projects.list", target: "result.item.project_id" },
      { read: "projects.get", target: "result.item.project_id" },
    ],
    examples: { normal: CREATED_PROJECTS.map((p) => one({ project_id: p.project_id, team_id: p.team_id })), edge: [] },
  }),
  // ask_human_only を変える要素だけ人だけ（docs/nd-factory/detail/api.md の「人に限る操作」）。委任が自分の答えられる問いの範囲を広げないため。
  // 画面（R8）は名前だけを変えるので、ask_human_only の項目は受け持つ子（#5）が足す
  write("projects.update", ["F4"], "manage", { ...OWNER_ONLY, humanOnly: "per_item" }, {
    fields: UPDATE_FIELDS,
    item: itemWith(UPDATE_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ project_id: idOf("prj"), version })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    examples: { normal: [one({ project_id: PROJECT_A, version: 2 })], edge: [] },
  }),
  read("github_installations.list", ["F5"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(installationRow),
    examples: {
      normal: [list(INSTALLATIONS)],
      edge: [list([{ ...INSTALLATIONS[0]!, account: "a".repeat(39), state: "suspended" as const, repositories: [] }])],
    },
  }),
  // GitHub App を入れた後の戻りで結ぶ操作。結ぶ人の GitHub の token と許すリポジトリの選び方の入力が設計に無いため、形は後に書く
  human("github_installations.link", ["F5"], "github_installations.list"),
  read("repositories.list", ["F5"], {
    item: z.strictObject({ project_id: idOf("prj"), ...pageItem }),
    result: okList(repositoryListRow),
    // 行はプロジェクトの ID も持つので、行自身の ID の項目を示す
    rowId: "repo_id",
    examples: {
      normal: [list(REPOSITORIES)],
      edge: [list([repository(4, { github_repo: `${"o".repeat(39)}/${"r".repeat(100)}`, primary: true })])],
      after: { "repositories.add": ADDED_REPOSITORIES },
    },
  }),
  write("repositories.add", ["F5"], "manage", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: REPOSITORIES_ADD_MAX_ITEMS } }, {
    fields: ADD_FIELDS,
    item: itemWith(ADD_FIELDS, { project_id: idOf("prj"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ repo_id: idOf("repo"), project_id: idOf("prj") })),
    after: [{ read: "repositories.list", target: "result.item.repo_id" }],
    examples: { normal: ADDED_REPOSITORIES.map((r) => one({ repo_id: r.repo_id, project_id: r.project_id })), edge: [] },
  }),
  // 外した行は一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（画面は確定の後に読み直す）。主は外せない
  write("repositories.remove", ["F5"], "manage", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { repo_id: idOf("repo"), project_id: idOf("prj") }),
    sameTarget: ["repo_id"],
    result: okItem(z.strictObject({ repo_id: idOf("repo") })),
    examples: { normal: [one({ repo_id: REPOSITORIES[1]!.repo_id })], edge: [] },
  }),
  // 受け入れ先のチームに届いた移行の一覧（R9）。受け入れた後は一覧から消えるが、書いた後の見本は行を消す形を持たないので、
  // 受け入れは反映先を持たない（画面は確定の後に読み直す）
  read("project_transfers.list", ["F6"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(incomingTransferRow),
    rowId: "transfer_id",
    examples: {
      normal: [list([INCOMING, { ...INCOMING, transfer_id: `trf_${uuid(0xa203)}`, project_name: "acme-batch", state: "stopping", version: 1 }])],
      edge: [list([{ ...INCOMING, project_name: "p".repeat(100), from_team_name: "t".repeat(100) }])],
    },
  }),
  // 確定待ちに置くとき、移す先のチームの ID と対象のバージョンを保存する（screens.md の「操作の 3 つの区分」）
  human("project_transfers.create", ["F6"], "project_transfers.list", OWNER_ONLY_IDEMPOTENT, {
    fields: TRANSFER_FIELDS,
    item: itemWith(TRANSFER_FIELDS, { project_id: idOf("prj"), version, idempotency_key: uuidValue }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ transfer_id: idOf("trf"), project_id: idOf("prj") })),
    after: [{ read: "projects.get", target: "item.project_id" }],
    reasons: TRANSFER_BLOCKED,
    examples: { normal: [one({ transfer_id: TRANSFER_A, project_id: PROJECT_A })], edge: [] },
  }),
  // 確定待ちに置くとき、対象のバージョン・移行の ID・受け入れ先のチームの ID を保存する（screens.md の「オフライン」）。
  // 受け入れ先のチームはまだこのプロジェクトを見られないので、アイテムにプロジェクトの ID を持たせない
  human("project_transfers.accept", ["F6"], "project_transfers.list", OWNER_ONLY, {
    item: z.strictObject({ transfer_id: idOf("trf"), team_id: idOf("team"), version }),
    sameTarget: ["transfer_id"],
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
  // 閉じた後のプロジェクトはどのチームからも見えない（読み出しは not_found）ので、反映先を持たない。確定待ちに置くとき、対象のバージョンを保存する
  human("projects.close", ["F6"], "projects.get", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { project_id: idOf("prj"), version }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ project_id: idOf("prj") })),
    examples: { normal: [one({ project_id: PROJECT_A })], edge: [] },
  }),
] as const;
