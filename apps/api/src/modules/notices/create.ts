import { noticeCodec, noticeExpireAt, type NoticeRow, type OwnNoticeKind } from "@nd-factory/contracts/rows/notices";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import { loadProject } from "../projects/rows.ts";
import { readTeamSeats, seatOf } from "../teams/seats-of.ts";

// 通知の行を作る書き込み（docs/nd-factory/detail/decisions.md の「通知」）。知らせる元の変わりと同じトランザクションに入れる。
// 送るのは、行ができたことで起きる関数（deliver.ts）

// 始めた人が席を失ったときに知らせる持ち主の数の上限。元の変わりのトランザクションを件数の上限で落とさない
const OWNERS_MAX = 10;

const teamOf = async (db: Db, projectId: string): Promise<Id<"team"> | undefined> => (await loadProject(db, projectId))?.row.current_team_id as Id<"team"> | undefined;

// 利用者が今そのプロジェクトを見られるか。割り当てたチームに席がある人だけ（I2）
export async function canSee(db: Db, userId: string, projectId: string | undefined): Promise<boolean> {
  if (projectId === undefined) return false;
  const teamId = await teamOf(db, projectId);
  return teamId !== undefined && (await seatOf(db, teamId, userId as Id<"usr">)) !== null;
}

// 始めた人。始めた人がプロジェクトを見られなければ、今割り当てたチームの持ち主。始めた人だけが読める依頼（ownerOnly）は、ほかの人へ回さない
async function recipientsOf(db: Db, projectId: string, startedBy: string, ownerOnly: boolean): Promise<string[]> {
  const teamId = await teamOf(db, projectId);
  if (teamId === undefined) return [];
  if ((await seatOf(db, teamId, startedBy as Id<"usr">)) !== null) return [startedBy];
  if (ownerOnly) return [];
  const owners = (await readTeamSeats(db, teamId)).filter((s) => s.row.role === "owner");
  return owners.slice(0, OWNERS_MAX).map((s) => s.row.user_id);
}

type About = { readonly project_id: string } & Pick<NoticeRow, "kind" | "target_id" | "approval" | "owner_only" | "hold"> & { readonly started_by: string; readonly issues: readonly { readonly issue: string }[] };

/** 本人だけに作る知らせの行を 1 つ作る書き込み */
export function ownNoticeWrite(clock: Clock, userId: string, material: Pick<NoticeRow, "target_id" | "mfa" | "connector"> & { readonly kind: OwnNoticeKind }): TransactItem {
  const occurred_at = clock.iso();
  const columns = { version: 1, notice_id: newId("ntc", clock), user_id: userId, ...material, occurred_at, deliveries: {}, expire_at: noticeExpireAt({ occurred_at }) };
  return putIfAbsent({ table: "notices", item: rowToCreate(noticeCodec, columns), onConflict: "rebuild" });
}

// owner/name#番号 の番号
export const numberOf = (issue: string): number => Number(issue.slice(issue.lastIndexOf("#") + 1));

export async function noticeWrites(db: Db, about: About, now: string): Promise<TransactItem[]> {
  const { started_by, issues, approval, ...rest } = about;
  // 文に要る番号だけを持つ。リポジトリの名前は入れない
  const row = { ...rest, ...(issues.length === 0 ? {} : { issue_numbers: issues.map((i) => numberOf(i.issue)) }), ...(approval === undefined ? {} : { approval }) };
  const clock = createClock(() => Date.parse(now));
  return (await recipientsOf(db, about.project_id, started_by, about.owner_only === true)).map((user_id) =>
    putIfAbsent({ table: "notices", item: rowToCreate(noticeCodec, { ...row, version: 1, notice_id: newId("ntc", clock), user_id, occurred_at: now, deliveries: {}, expire_at: noticeExpireAt({ occurred_at: now }) }), onConflict: "rebuild" }),
  );
}
