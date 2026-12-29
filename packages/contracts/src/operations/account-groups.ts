import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { AFTER_ROWS, type AfterChange, okItem, okList } from "../operation.ts";
import { accountGroupId, accountGroupName, accountGroupRef } from "../rows/account-groups.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { list, one, uuid } from "./samples.ts";

// F44: アカウントグループ（docs/nd-factory/work-teams.md の「保存する形と操作」）。どの操作も本人のものだけを扱う。
// 書く操作は、フィーチャートグル account_groups が Off の間は 404 feature_disabled で断る
const { read, human } = ownedBy("#3253");

// 初めのアカウントグループは default で指す
const groupItem = z.strictObject({ account_group: accountGroupRef, name: accountGroupName });
type GroupItem = z.infer<typeof groupItem>;

const GROUPS: GroupItem[] = [{ account_group: "default", name: "default" }, { account_group: `acg_${uuid(0xfa01)}`, name: "取引先 B" }];
// 足すことで作るもの（k 件目の成功の結果と、一覧の k 件目の見本が同じ ID を持つ）
const CREATED = Array.from({ length: AFTER_ROWS }, (_, k): GroupItem => ({ account_group: `acg_${uuid(0xfa02 + k)}`, name: `取引先 ${k + 3}` }));
const RENAMED = Object.fromEntries([...GROUPS, ...CREATED].map((row): [string, AfterChange] => [row.account_group, { row: { ...row, name: "取引先 A" } }]));

// 委任には、分けていることも見せない
export const ACCOUNT_GROUPS_HIDDEN_FROM_DELEGATION = ["account_groups.list"] as const;

// 分け方は本人だけが決める。AI が足すと、本人が次に始めるセッションに鍵が渡らなくなり、消すと、ほかのグループが在ることが応答で分かる
const HUMAN = { auditKeys: ["account_group"], ...missionClosed("/me?item=secrets") };
const reasons = [FEATURE_DISABLED];

export const ACCOUNT_GROUP_OPERATIONS = [
  // 初めのもの、足した順。21 個までなのでページに分けない。ミッションのセッションの AI には、そのセッションのものだけを返す
  read("account_groups.list", ["F44"], {
    item: z.strictObject({}),
    result: okList(groupItem),
    rowId: "account_group",
    examples: { normal: [list(GROUPS)], edge: [list([GROUPS[0]!])], after: { "account_groups.create": CREATED, "account_groups.update": RENAMED } },
  }),
  human("account_groups.create", ["F44"], "account_groups.list", { ...IDEMPOTENT, ...HUMAN }, {
    item: z.strictObject({ name: accountGroupName, idempotency_key: uuidValue }),
    sameTarget: "item",
    // 追加できるのは 20 まで
    reasons: [...reasons, { code: "account_group_limit", status: 409, when: "always", ground: "capacity" }],
    result: okItem(groupItem),
    after: [{ read: "account_groups.list", target: "result.item.account_group" }],
    examples: { normal: CREATED.map(one), edge: [] },
  }),
  // 名前を変える。初めのものの名前も変えられる
  human("account_groups.update", ["F44"], "account_groups.list", HUMAN, {
    item: groupItem,
    sameTarget: ["account_group"],
    reasons,
    result: okItem(groupItem),
    after: [{ read: "account_groups.list", target: "item.account_group" }],
    examples: { normal: [one({ ...GROUPS[1]!, name: "取引先 A" })], edge: [] },
  }),
  // 消せるのは、シークレットも接続も入っていない、追加したものだけ。1 つに戻るときは、同じ名前のシークレットが残っていれば name_taken
  human("account_groups.delete", ["F44"], "account_groups.list", HUMAN, {
    item: z.strictObject({ account_group: accountGroupId }),
    sameTarget: ["account_group"],
    reasons: [...reasons, { code: "account_group_in_use", status: 409, when: "always", ground: "irreversible" }, { code: "name_taken", status: 409, when: "always", ground: "corruption" }],
    result: okItem(z.strictObject({ account_group: accountGroupId })),
    examples: { normal: [one({ account_group: GROUPS[1]!.account_group })], edge: [] },
  }),
] as const;
