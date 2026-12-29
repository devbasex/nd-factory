import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, type AfterChange, okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { childProfile } from "../rows/teams.ts";
import { CHILD_CONSENT_VERSION } from "../values.ts";
import { at, version } from "./fields.ts";
import { missionClosed, OWNER_ONLY, OWNER_ONLY_IDEMPOTENT, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { list, one, uuid } from "./samples.ts";

// F3: 子どもの利用者（docs/nd-factory/kids-mode.md の「子どもを足す」）。チャイルドモードを許すチームの持ち主だけが使う。
// どの操作も、フィーチャートグル guide.kids_mode が Off の間は 404 feature_disabled で断る
const { read, write, human } = ownedBy("#3372");

const childItem = z.strictObject({
  user_id: idOf("usr"),
  ...childProfile.shape,
  added_at: at,
  version,
  // 外した子どもだけが持つ、戻せる期限
  restore_until: at.optional(),
});
type ChildItem = z.infer<typeof childItem>;

const CHILD_KEY = { team_id: idOf("team"), user_id: idOf("usr"), version };

// 足す子どもの項目。段を省くと学年から決まる段に、固定するかを省くと固定しない
const NEW_CHILD = {
  team_id: idOf("team"),
  ...childProfile.shape,
  stage: childProfile.shape.stage.optional(),
  stage_fixed: childProfile.shape.stage_fixed.optional(),
  consent_version: z.literal(CHILD_CONSENT_VERSION),
  idempotency_key: uuidValue,
};

const conflict = <const C extends string>(code: C) => ({ code, status: 409, when: "always" }) as const;
const GATE = [FEATURE_DISABLED, conflict("child_mode_off")];
const NICKNAME_TAKEN = conflict("child_nickname_taken");
// 学年が対象（小学 2 年〜中学 3 年）の外・段が、学年から決まる段の 1 つ上か下までに無い
const PROFILE = [NICKNAME_TAKEN, conflict("child_grade_out_of_range"), conflict("child_stage_out_of_range")];

const child = (n: number, over: Partial<ChildItem> = {}): ChildItem => ({
  user_id: `usr_${uuid(0xb300 + n)}`,
  nickname: `こども${n}`,
  birth_year: 2015,
  birth_month: 6,
  stage: "g5",
  stage_fixed: false,
  added_at: "2026-01-02T00:00:00.000Z",
  version: 1,
  ...over,
});
const CHILDREN = [child(1), child(2, { birth_year: 2013, birth_month: 2, stage: "junior_first", stage_fixed: true })];
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k) => child(0x10 + k));
const CHANGED = Object.fromEntries([...CHILDREN, ...CREATED].map((row): [string, AfterChange] => [row.user_id, { row: { ...row, nickname: "そら", version: row.version + 1 } }]));
const keyOf = ({ user_id }: ChildItem, next: number) => one({ user_id, version: next });

export const CHILD_OPERATIONS = [
  // removed を付けると、外してから 30 日たたない、戻せる子どもだけを返す。付けなければ、外した子どもは載らない
  read("children.list", ["F3"], {
    item: z.strictObject({ team_id: idOf("team"), removed: z.literal(true).optional(), ...pageItem }),
    result: okList(childItem),
    rowId: "user_id",
    reasons: GATE,
    examples: {
      normal: [list(CHILDREN)],
      edge: [list([child(3, { nickname: "あ".repeat(12), restore_until: "2026-02-01T00:00:00.000Z" })])],
      after: { "children.create": CREATED, "children.update": CHANGED },
    },
  }),
  // 足す人が保護者でないときは、保護者の同意を得たこと（guardian_consent）を選ばないと、形の誤り（item_invalid）として断る。
  // 同意は、見守る人が自分で行う。委任にもミッションの証明にも許さない
  human("children.create", ["F3"], "children.list", { ...OWNER_ONLY_IDEMPOTENT, auditKeys: ["team_id"], ...missionClosed("/t/{team_id}") }, {
    item: z.discriminatedUnion("is_guardian", [
      z.strictObject({ ...NEW_CHILD, is_guardian: z.literal(true) }),
      z.strictObject({ ...NEW_CHILD, is_guardian: z.literal(false), guardian_consent: z.literal(true) }),
    ]),
    sameTarget: "item",
    reasons: [...GATE, ...PROFILE],
    result: okItem(z.strictObject({ user_id: idOf("usr"), version })),
    after: [{ read: "children.list", target: "item.team_id" }],
    examples: { normal: CREATED.map((row) => keyOf(row, 1)), edge: [] },
  }),
  write("children.update", ["F3"], "manage", { ...OWNER_ONLY, auditKeys: ["team_id", "user_id"] }, {
    item: z.strictObject({ ...CHILD_KEY, ...childProfile.shape }),
    sameTarget: ["team_id", "user_id"],
    reasons: [...GATE, ...PROFILE],
    result: okItem(z.strictObject({ user_id: idOf("usr"), version })),
    after: [{ read: "children.list", target: "item.team_id" }],
    examples: { normal: [keyOf(CHILDREN[0]!, 2)], edge: [] },
  }),
  // 外した子どもは一覧から消えるが、書いた後の見本は行を消す形を持たないので、反映先を持たない（フロントは確定の後に読み直す）。戻すのも同じ
  write("children.delete", ["F3"], "manage", { ...OWNER_ONLY, auditKeys: ["team_id", "user_id"] }, {
    item: z.strictObject(CHILD_KEY),
    sameTarget: ["team_id", "user_id"],
    reasons: GATE,
    result: okItem(z.strictObject({ user_id: idOf("usr"), version, restore_until: at })),
    examples: { normal: [one({ user_id: CHILDREN[0]!.user_id, version: 2, restore_until: "2026-02-01T00:00:00.000Z" })], edge: [] },
  }),
  write("children.restore", ["F3"], "manage", { ...OWNER_ONLY, auditKeys: ["team_id", "user_id"] }, {
    item: z.strictObject(CHILD_KEY),
    sameTarget: ["team_id", "user_id"],
    reasons: [...GATE, NICKNAME_TAKEN, conflict("child_restore_expired")],
    result: okItem(z.strictObject({ user_id: idOf("usr"), version })),
    examples: { normal: [keyOf(CHILDREN[0]!, 3)], edge: [] },
  }),
] as const;
