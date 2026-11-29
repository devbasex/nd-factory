import { z } from "zod";
import { idOf } from "../ids.ts";
import { okList } from "../operation.ts";
import { seatRole } from "../rows/teams.ts";
import { IDEMPOTENT, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";

// F3: チーム・席・招待（受け持つ子 #4）
const { read, write, human } = ownedBy("#4");

// 自分が席を持つチームの一覧。枠の場所の一覧と、画面へ渡す自分の席の役割（my_role）の出所（#28 の設計の「席の役割」）。
// 自分の役割はこの結果だけが持ち、ほかの操作の結果には持たせない
const teamListRow = z.strictObject({
  team_id: idOf("team"),
  name: z.string().min(1).max(100),
  my_role: seatRole,
});
type TeamListRow = z.infer<typeof teamListRow>;

const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
// 役割ごとの見本は、チームの数と並びを同じにして、役割だけを替える
const teamsOf = (role: TeamListRow["my_role"]) => [
  {
    ok: true,
    items: [
      { team_id: TEAM_A, name: "acme", my_role: role },
      { team_id: TEAM_B, name: "acme-lab", my_role: role },
    ],
    next_cursor: null,
  },
];

export const TEAM_OPERATIONS = [
  read("teams.list", ["F3"], {
    item: z.strictObject(pageItem),
    result: okList(teamListRow),
    examples: {
      normal: teamsOf("owner"),
      // 名前は上限の 100 文字
      edge: [{ ok: true, items: [{ team_id: TEAM_A, name: "a".repeat(100), my_role: "member" }], next_cursor: null }],
      byRole: { owner: teamsOf("owner"), member: teamsOf("member") },
    },
  }),
  read("teams.get", ["F3"]),
  human("teams.create", ["F3"], "teams.list", IDEMPOTENT),
  write("teams.update", ["F3"], "manage", OWNER_ONLY),
  read("seats.list", ["F3"]),
  human("seats.update", ["F3"], "seats.list", OWNER_ONLY),
  human("seats.delete", ["F3"], "seats.list", OWNER_ONLY),
  read("invitations.list", ["F3"]),
  human("invitations.create", ["F3"], "invitations.list", OWNER_ONLY_IDEMPOTENT),
  human("invitations.accept", ["F3"], "invitations.list", IDEMPOTENT),
  human("invitations.delete", ["F3"], "invitations.list", OWNER_ONLY),
] as const;
