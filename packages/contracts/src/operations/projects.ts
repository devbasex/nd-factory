import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";

// F4〜F6: プロジェクト・GitHub App の導入・リポジトリ・割り当ての移し（受け持つ子 #5）
const { read, write, human } = ownedBy("#5");

// 全部か無かの上限は要素 1 つの書き込みの件の数から見積もる（詳細設計の「全部か無かの上限」）。
// projects.create はプロジェクト・主リポジトリ・割り当て・記録の行・冪等の済みの行の 5 件、
// repositories.add はリポジトリの行・プロジェクトの行の照らし・記録の行・冪等の済みの行の 4 件。
// 主体が人のときは要求元の対応の行とセッションの取り消しの行の照らしの 2 件が 1 回だけ入るため、
// 上限は 100 件から 2 件を残して決める（データの文書の「人の書き込みの要求元の照らし」）。
// projects.create は 19 × 5 + 2 = 97 件、repositories.add は 24 × 4 + 2 = 98 件
const PROJECTS_CREATE_MAX_ITEMS = 19;
const REPOSITORIES_ADD_MAX_ITEMS = 24;

// 見られるプロジェクトの一覧。枠の場所の一覧と、見られるプロジェクトの確かめ（そろえ方の段 1）が読む。
// team_id は今の割り当て先のチーム
const projectListRow = z.strictObject({
  project_id: idOf("prj"),
  team_id: idOf("team"),
  name: z.string().min(1),
});

const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const PROJECT_B = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
// teams.list の見本のチーム
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";

export const PROJECT_OPERATIONS = [
  read("projects.list", ["F4", "F7"], {
    item: z.strictObject(pageItem),
    result: okList(projectListRow),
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
    },
  }),
  read("projects.get", ["F4"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    // プロジェクトの 1 件。スプリントの一覧（R3）は名前を出す。プロジェクトの設定（R8）が読む項目は #28 の Task 18 が足す
    result: okItem(z.strictObject({ ...projectListRow.shape, version: z.int().min(1) })),
    targetId: "project_id",
    examples: {
      normal: [{ ok: true, item: { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web", version: 1 } }],
      edge: [{ ok: true, item: { project_id: PROJECT_A, team_id: TEAM_A, name: "p".repeat(200), version: 1 } }],
    },
  }),
  human("projects.create", ["F4"], "teams.list", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: PROJECTS_CREATE_MAX_ITEMS } }),
  // ask_human_only を変える要素だけ人だけ（docs/design/api.md の操作一覧）。委任が自分の答えられる問いの範囲を広げないため
  write("projects.update", ["F4"], "manage", { ...OWNER_ONLY, humanOnly: "per_item" }),
  read("github_installations.list", ["F5"]),
  human("github_installations.link", ["F5"], "github_installations.list"),
  read("repositories.list", ["F5"]),
  write("repositories.add", ["F5"], "manage", { ...OWNER_ONLY_IDEMPOTENT, allOrNothing: { maxItems: REPOSITORIES_ADD_MAX_ITEMS } }),
  write("repositories.remove", ["F5"], "manage", OWNER_ONLY),
  read("project_transfers.list", ["F6"]),
  human("project_transfers.create", ["F6"], "project_transfers.list", OWNER_ONLY_IDEMPOTENT),
  human("project_transfers.accept", ["F6"], "project_transfers.list", OWNER_ONLY),
  human("project_transfers.delete", ["F6"], "project_transfers.list", OWNER_ONLY),
  human("projects.close", ["F6"], "projects.get", OWNER_ONLY),
] as const;
