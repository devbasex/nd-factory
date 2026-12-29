import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, itemWith, okItem, okList } from "../operation.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { invitedEmail as email, seatRole } from "../rows/teams.ts";
import { GUARDIAN_PROMISE_VERSION } from "../values.ts";
import { at, REASON_FIELDS, TEAM_SOLO, version } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, uuid } from "./samples.ts";

// F3: チーム・席・招待（受け持つ子 #4）。
// R9 のページが読み書きする操作の最初の形は #28 が書く
const { read, write, human } = ownedBy("#4");

const teamName = z.string().min(1).max(100);

// 1 人だけのチーム（仕事のリポジトリを登録する、人を招けないチーム）の印。ほかのチームは持たない
const solo = z.literal(true).optional();

// 自分が席を持つチームの一覧。枠の場所の一覧と、フロントへ渡す自分の席の役割（my_role）の出所（#28 の設計の「席の役割」）。
// 自分の役割はこの結果だけが持ち、ほかの操作の結果には持たせない
const teamListRow = z.strictObject({
  team_id: idOf("team"),
  name: teamName,
  my_role: seatRole,
  solo,
});
type TeamListRow = z.infer<typeof teamListRow>;

// チームの 1 件（R9 の名前）。rows/teams.ts のチームの行のうち、フロントが読む項目
const teamDetail = z.strictObject({
  team_id: idOf("team"),
  name: teamName,
  version,
  created_at: at,
  solo,
  // チャイルドモードを許すチームの印（docs/nd-factory/kids-mode.md）。許していなければ項目が無い
  child_mode: z.literal(true).optional(),
});
type TeamDetail = z.infer<typeof teamDetail>;

// 席の 1 行（R9 の席の一覧の呼び名・役割・加えた時刻）。席は rows/teams.ts の席の行のとおりチームと利用者の組で決まるので、
// 行自身の ID は利用者の ID にする。役割は各席の役割で、自分の役割の出所に使わない（設計の「席の役割」）
const seatListRow = z.strictObject({
  user_id: idOf("usr"),
  display_name: z.string().max(32),
  // サインインのアカウントの表示。持ち主が読むときだけ、呼び名の無い席に入る（users-and-teams.md の「フロントの決まり」）
  account_label: z.string().min(1).max(254).optional(),
  role: seatRole,
  added_at: at,
  version,
});
type SeatListRow = z.infer<typeof seatListRow>;

// 招待の 1 行。状態は rows/teams.ts の招待の行の accepted_at・withdrawn_at・expires_at から導く。
// 招く相手の指定の仕方（メールアドレス）は #4 が列を足す（rows/teams.ts の招待の行）
const invitationListRow = z.strictObject({
  invitation_id: idOf("inv"),
  email,
  role: seatRole,
  state: z.enum(["pending", "accepted", "withdrawn", "expired"]),
  created_at: at,
  expires_at: at,
});
type InvitationListRow = z.infer<typeof invitationListRow>;

const TEAM_A = `team_${uuid(0xa001)}`;
const TEAM_B = `team_${uuid(0xa002)}`;

// 役割ごとの見本は、チームの数と並びを同じにして、役割だけを替える
const teamsOf = (role: TeamListRow["my_role"]) => [
  list([
    { team_id: TEAM_A, name: "acme", my_role: role },
    { team_id: TEAM_B, name: "acme-lab", my_role: role },
  ]),
];

// チーム 1 件の見本。作られたばかりのチームの版は 1
const teamDetailOf = (team_id: string, name: string, created_at = "2026-01-01T00:00:00.000Z"): TeamDetail => ({ team_id, name, version: 1, created_at });

const TEAM = teamDetailOf(TEAM_A, "acme");
const TEAM_OTHER = teamDetailOf(TEAM_B, "acme-lab");

// 作ったチーム。成功の結果の k 件目と、teams.list・teams.get の書いた後の見本の k 件目が同じ ID を持つ。作った人は持ち主になる
const CREATED_TEAMS: TeamDetail[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  teamDetailOf(`team_${uuid(0xa030 + k)}`, `acme-new-${k + 1}`, "2026-01-02T03:00:00.000Z"),
);

// 招待を受けて加わったチーム。招待のリンクの見本のチームで、受ける前の teams.list には無い。加わった人はメンバーになる
const INVITED_TEAMS: TeamDetail[] = Array.from({ length: AFTER_ROWS }, (_, k) => teamDetailOf(`team_${uuid(0xa020 + k)}`, `acme-guest-${k + 1}`));

const listRowOf = (t: TeamDetail, role: TeamListRow["my_role"]): TeamListRow => ({ team_id: t.team_id, name: t.name, my_role: role });

const seat = (n: number, over: Partial<SeatListRow>): SeatListRow => ({
  user_id: `usr_${uuid(0xb000 + n)}`,
  display_name: `acme-${n}`,
  role: "member",
  added_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});

const SEATS: SeatListRow[] = [
  seat(1, { display_name: "acme", role: "owner" }),
  seat(2, { display_name: "acme-dev", added_at: "2026-01-01T01:00:00.000Z" }),
  // 呼び名の無い利用者
  seat(3, { display_name: "", added_at: "2026-01-01T02:00:00.000Z" }),
];

// 持ち主が読む席の一覧。呼び名の無い席にアカウントの表示が入る
const OWNER_SEATS: SeatListRow[] = SEATS.map((row) => (row.display_name === "" ? { ...row, account_label: "ops@example.com" } : row));

// 役割を変える見本（変えられるのは持ち主だけ）。一覧の行ごとに、役割を替えて版を進めた行
const ROLE_CHANGED = Object.fromEntries(
  OWNER_SEATS.map((row): [string, AfterChange] => [row.user_id, { row: { ...row, role: row.role === "owner" ? "member" : "owner", version: row.version + 1 } }]),
);

const invitation = (n: number, over: Partial<InvitationListRow>): InvitationListRow => ({
  invitation_id: `inv_${uuid(0xb100 + n)}`,
  email: `guest-${n}@example.com`,
  role: "member",
  state: "pending",
  created_at: "2026-01-02T00:00:00.000Z",
  expires_at: "2026-01-09T00:00:00.000Z",
  ...over,
});

const INVITATIONS: InvitationListRow[] = [
  invitation(1, { email: "ops@example.com" }),
  invitation(2, { role: "owner", state: "expired", created_at: "2025-12-20T00:00:00.000Z", expires_at: "2025-12-27T00:00:00.000Z" }),
];

// 招いた招待。成功の結果の k 件目と、invitations.list の書いた後の見本の k 件目が同じ ID を持つ
const CREATED_INVITATIONS: InvitationListRow[] = Array.from({ length: AFTER_ROWS }, (_, k) =>
  invitation(0x10 + k, { email: `invited-${k + 1}@example.com`, created_at: "2026-01-02T03:00:00.000Z", expires_at: "2026-01-09T03:00:00.000Z" }),
);

// 取り下げの見本。一覧に現れうる行（normal の行と招く書き込みが作る行）ごとに、取り下げた後の行。行は消さない（rows/teams.ts の招待の行）
const WITHDRAWN = Object.fromEntries(
  [...INVITATIONS, ...CREATED_INVITATIONS].map((row): [string, AfterChange] => [row.invitation_id, { row: { ...row, state: "withdrawn" } }]),
);

// 招待の状態の理由（招待の行の accepted_at・withdrawn_at・expires_at から導く状態の 409）。招待の相手でない人には返さない（404 not_found）
const INVITATION_ACCEPTED = { code: "invitation_accepted", status: 409, when: "always" } as const;
const INVITATION_WITHDRAWN = { code: "invitation_withdrawn", status: 409, when: "always" } as const;
const INVITATION_EXPIRED = { code: "invitation_expired", status: 409, when: "always" } as const;

// 招待のリンクの見本の招待。受け先のチームは INVITED_TEAMS の先頭
const INVITATION_LINK = `inv_${uuid(0xb201)}`;

// 名前の入力欄（作る・変える）
const NAME_FIELDS = z.strictObject({ name: teamName });
// 人を招く入力欄
const INVITE_FIELDS = z.strictObject({ email, role: seatRole });
// 役割を変える入力欄
const ROLE_FIELDS = z.strictObject({ role: seatRole });

// 席を指す項目。席はチームと利用者の組で決まり、版で食い違いを見る。席の役割を変える・席を外す 2 操作が共有する
const SEAT_KEY = { team_id: idOf("team"), user_id: idOf("usr"), version };

// 通るとチームの持ち主の席が 0 になる要求の拒み。席の役割を変える・席を外す 2 操作が同じ理由で返す
// （docs/nd-factory/detail/users-and-teams.md の「持ち主を 0 人にしない」）。判定は版・状態の食い違いの後に掛かる
const LAST_OWNER = [{ code: "last_owner", status: 409, when: "always" }] as const;

// 子どもの利用者が 1 人でもいる間は、チャイルドモードをやめられない
const TEAM_HAS_CHILDREN = { code: "team_has_children", status: 409, when: "always" } as const;

// 席と招待の一覧への反映先は、読み出しの対象（一覧のアイテムのチームの ID）を指す。ダミーは一覧を読むアイテムの ID で書いた後の記録を引くため、
// 行の ID（利用者・招待）を指すと記録が読み出しに当たらない（#28 の設計の「書いた後の反映先」）
export const TEAM_OPERATIONS = [
  read("teams.list", ["F3"], {
    item: z.strictObject(pageItem),
    result: okList(teamListRow),
    examples: {
      normal: teamsOf("owner"),
      // 名前は上限の 100 文字
      edge: [list([{ team_id: TEAM_A, name: "a".repeat(100), my_role: "member" }])],
      byRole: { owner: teamsOf("owner"), member: teamsOf("member") },
      after: {
        "teams.create": CREATED_TEAMS.map((t) => listRowOf(t, "owner")),
        "invitations.accept": INVITED_TEAMS.map((t) => listRowOf(t, "member")),
      },
    },
  }),
  read("teams.get", ["F3"], {
    item: z.strictObject({ team_id: idOf("team") }),
    result: okItem(teamDetail),
    examples: {
      normal: [one(TEAM)],
      edge: [one({ ...TEAM, name: "t".repeat(100) })],
      after: {
        "teams.create": CREATED_TEAMS.map(one),
        "teams.update": [one({ ...TEAM, name: "acme-renamed", version: 2 }), one({ ...TEAM_OTHER, name: "acme-lab-renamed", version: 2 })],
        "team_child_modes.update": [one({ ...TEAM, version: 2, child_mode: true })],
        "invitations.accept": INVITED_TEAMS.map(one),
      },
    },
  }),
  human("teams.create", ["F3"], "teams.list", IDEMPOTENT, {
    fields: NAME_FIELDS,
    item: itemWith(NAME_FIELDS, { solo, idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ team_id: idOf("team") })),
    after: [
      { read: "teams.list", target: "result.item.team_id" },
      { read: "teams.get", target: "result.item.team_id" },
    ],
    examples: { normal: CREATED_TEAMS.map((t) => one({ team_id: t.team_id })), edge: [] },
  }),
  write("teams.update", ["F3"], "manage", OWNER_ONLY, {
    fields: NAME_FIELDS,
    item: itemWith(NAME_FIELDS, { team_id: idOf("team"), version }),
    sameTarget: ["team_id"],
    result: okItem(z.strictObject({ team_id: idOf("team"), version })),
    after: [{ read: "teams.get", target: "item.team_id" }],
    examples: { normal: [one({ team_id: TEAM_A, version: 2 })], edge: [] },
  }),
  // チャイルドモードを許す・許すのをやめる（docs/nd-factory/kids-mode.md の「チャイルドモードを許すチーム」）。
  // 許すときは、今の版の約束への同意を要る。前の版の文に同意した要求は、形の誤り（item_invalid）として断る
  ownedBy("#3241").human("team_child_modes.update", ["F3"], "teams.get", { ...OWNER_ONLY, ...missionClosed("/t/{team_id}") }, {
    item: z.discriminatedUnion("child_mode", [
      z.strictObject({ team_id: idOf("team"), version, child_mode: z.literal(true), promise_version: z.literal(GUARDIAN_PROMISE_VERSION) }),
      z.strictObject({ team_id: idOf("team"), version, child_mode: z.literal(false) }),
    ]),
    sameTarget: ["team_id"],
    reasons: [FEATURE_DISABLED, TEAM_HAS_CHILDREN],
    result: okItem(z.strictObject({ team_id: idOf("team"), version, child_mode: z.boolean() })),
    after: [{ read: "teams.get", target: "item.team_id" }],
    examples: { normal: [one({ team_id: TEAM_A, version: 2, child_mode: true })], edge: [one({ team_id: TEAM_A, version: 3, child_mode: false })] },
  }),
  read("seats.list", ["F3"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(seatListRow),
    rowId: "user_id",
    examples: {
      normal: [list(SEATS)],
      edge: [list([seat(4, { display_name: "s".repeat(32), role: "owner" })])],
      byRole: { owner: [list(OWNER_SEATS)], member: [list(SEATS)] },
      after: { "seats.update": ROLE_CHANGED },
    },
  }),
  human("seats.update", ["F3"], "seats.list", OWNER_ONLY, {
    fields: ROLE_FIELDS,
    item: itemWith(ROLE_FIELDS, SEAT_KEY),
    sameTarget: ["team_id", "user_id"],
    result: okItem(z.strictObject({ user_id: idOf("usr"), version })),
    after: [{ read: "seats.list", target: "item.team_id" }],
    reasons: LAST_OWNER,
    examples: { normal: [one({ user_id: SEATS[1]!.user_id, version: 2 })], edge: [] },
  }),
  // 外した席は一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）
  human("seats.delete", ["F3"], "seats.list", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, SEAT_KEY),
    sameTarget: ["team_id", "user_id"],
    result: okItem(z.strictObject({ user_id: idOf("usr") })),
    reasons: LAST_OWNER,
    examples: { normal: [one({ user_id: SEATS[1]!.user_id })], edge: [] },
  }),
  // 自分の席を外す（チームから抜ける）。メンバーも呼べる。最後の持ち主は抜けられない（last_owner）。
  // 抜けたチームは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）
  human("seats.leave", ["F3"], "teams.list", {}, {
    item: z.strictObject({ team_id: idOf("team") }),
    sameTarget: ["team_id"],
    result: okItem(z.strictObject({ team_id: idOf("team") })),
    reasons: LAST_OWNER,
    examples: { normal: [one({ team_id: TEAM_B })], edge: [] },
  }),
  // チームを消す（#131。docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。チームの行と席を消し、残りの行（招待など）は定期ジョブが消す。
  // 割り当てたプロジェクトが残る間は断る。消したチームは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）
  human("teams.delete", ["F3"], "teams.get", { ...OWNER_ONLY, ...missionClosed("/t/{team_id}?item=delete") }, {
    item: z.strictObject({ team_id: idOf("team"), version }),
    sameTarget: ["team_id"],
    reasons: [{ code: "team_has_projects", status: 409, when: "always" }],
    result: okItem(z.strictObject({ team_id: idOf("team") })),
    examples: { normal: [one({ team_id: TEAM_B })], edge: [] },
  }),
  read("invitations.list", ["F3"], {
    item: z.strictObject({ team_id: idOf("team"), ...pageItem }),
    result: okList(invitationListRow),
    rowId: "invitation_id",
    examples: {
      normal: [list(INVITATIONS)],
      edge: [list([invitation(3, { email: `${"e".repeat(64)}@example.com` })])],
      after: { "invitations.create": CREATED_INVITATIONS, "invitations.delete": WITHDRAWN },
    },
  }),
  human("invitations.create", ["F3"], "invitations.list", { ...OWNER_ONLY_IDEMPOTENT, ...missionClosed("/t/{team_id}?item=members") }, {
    fields: INVITE_FIELDS,
    item: itemWith(INVITE_FIELDS, { team_id: idOf("team"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result: okItem(z.strictObject({ invitation_id: idOf("inv"), team_id: idOf("team") })),
    after: [{ read: "invitations.list", target: "item.team_id" }],
    reasons: [TEAM_SOLO],
    examples: { normal: CREATED_INVITATIONS.map((i) => one({ invitation_id: i.invitation_id, team_id: TEAM_A })), edge: [] },
  }),
  // 招待のリンク（R9 の invitation）から受ける。受けた人はまだ席を持たないので、反映先は本人の所属を返す teams.list と、加わったチームの teams.get
  human("invitations.accept", ["F3"], "invitations.list", IDEMPOTENT, {
    item: z.strictObject({ invitation_id: idOf("inv"), team_id: idOf("team"), idempotency_key: uuidValue }),
    sameTarget: ["invitation_id"],
    reasons: [INVITATION_ACCEPTED, INVITATION_WITHDRAWN, INVITATION_EXPIRED],
    result: okItem(z.strictObject({ team_id: idOf("team"), invitation_id: idOf("inv") })),
    after: [
      { read: "teams.list", target: "result.item.team_id" },
      { read: "teams.get", target: "result.item.team_id" },
    ],
    examples: { normal: INVITED_TEAMS.map((t) => one({ team_id: t.team_id, invitation_id: INVITATION_LINK })), edge: [] },
  }),
  human("invitations.delete", ["F3"], "invitations.list", OWNER_ONLY, {
    fields: REASON_FIELDS,
    item: itemWith(REASON_FIELDS, { team_id: idOf("team"), invitation_id: idOf("inv") }),
    sameTarget: ["invitation_id"],
    reasons: [INVITATION_ACCEPTED, INVITATION_WITHDRAWN],
    result: okItem(z.strictObject({ invitation_id: idOf("inv") })),
    after: [{ read: "invitations.list", target: "item.team_id" }],
    examples: { normal: [one({ invitation_id: INVITATIONS[0]!.invitation_id })], edge: [] },
  }),
] as const;
