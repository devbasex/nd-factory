import { DIGEST_HOURS_DEFAULT, DIGEST_PENDING, type DestinationRow, noticeCodec, type NoticeRow } from "@nd-factory/contracts/rows/notices";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { RowKey, StoredRow } from "@nd-factory/core/db";
import { load, type Loaded } from "../projects/rows.ts";
import { DEFAULT_TIME_ZONE, isKnownTimeZone } from "../users/profile.ts";
import { canSee } from "./create.ts";
import { type DeliverDeps, destinationsOf, noticeMessage, readinessOf, recordDeliveries, sendTo, userPk } from "./deliver.ts";
import { isUrgent, stillWaiting } from "./urgency.ts";

// まとめて受け取る通知先へ、待たせた通知を送る（docs/nd-factory/mission-mode.md の「通知」）。定期の関数が数分ごとに呼ぶ。
// 待つ間に急ぎへ変わった通知と、まとめて受け取らない通知先へ待たせた通知はその回にすぐ 1 件ずつ送り、まとめて送る時刻を過ぎた通知は通知先ごとに件数をまとめた 1 通で送る。0 件なら送らない。
// どれも送る直前に一覧と同じ判定で読み直し、今は一覧に出ない依頼は次の回まで待たせる

const INDEX = "digest-pending";
const PAGE = 50;
// 時刻帯のずれは 15 分の倍数なので、この刻みで時ちょうどを探す
const STEP_MS = 15 * 60_000;
// 呼ばれない回が続いても、待たせるのは 1 日まで
const DAY_MS = 24 * 60 * 60_000;

type Delivery = NoticeRow["deliveries"][string];

function localTime(ms: number, timeZone: string): { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "numeric", hourCycle: "h23" }).formatToParts(new Date(ms));
  const value = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { hour: value("hour"), minute: value("minute") };
}

/** 待ち始め（含まない）から今（含む）までに、利用者の時刻帯でまとめて送る時（hours 時ちょうど）を過ぎたか。知らない時刻帯は UTC で数える */
export function digestDue(sinceMs: number, nowMs: number, hours: readonly number[], timeZone: string): boolean {
  if (nowMs - sinceMs >= DAY_MS) return true;
  const zone = isKnownTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  for (let at = Math.floor(sinceMs / STEP_MS) * STEP_MS + STEP_MS; at <= nowMs; at += STEP_MS) {
    const { hour, minute } = localTime(at, zone);
    if (minute === 0 && hours.includes(hour)) return true;
  }
  return false;
}

// 索引から、待たせた通知の鍵を全部引く。索引は候補を出すだけで、行は強い整合で読み直す（決定 14）
async function pendingKeys(deps: DeliverDeps): Promise<RowKey[]> {
  const out: RowKey[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await deps.db.queryIndex("notices", INDEX, { partition: { column: "digest_pending", value: DIGEST_PENDING } }, { limit: PAGE, startKey });
    out.push(...page.items.map((item) => ({ pk: String(item["pk"]), sk: String(item["sk"]) })));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

// 通知 1 つの、待たせた通知先ごとの扱い。single はこの回に 1 件の通知で送る通知先、grouped は件数をまとめて送る通知先
type Verdict = { readonly notice: NoticeRow; readonly key: RowKey; readonly now: Record<string, Delivery>; readonly single: readonly string[]; readonly grouped: readonly string[] };

/** 通知 1 つを確かめる。答えた・見られなくなった・外した通知先の分は送らずに閉じ、この回に送る通知先を、1 件で送るものとまとめるものに分ける */
async function judge(deps: DeliverDeps, key: RowKey, destinations: ReadonlyMap<string, Loaded<DestinationRow>>, zone: string): Promise<Verdict | null> {
  const notice = (await load(deps.db, noticeCodec, key, "notices"))?.row;
  if (notice === undefined) return null;
  const pending = Object.entries(notice.deliveries).filter(([, d]) => d.state === "pending").map(([id]) => id);
  const nothing = { notice, key, now: {}, single: [], grouped: [] };
  if (pending.length === 0) return nothing;
  const closed: Delivery = { state: "skipped", attempts: 0 };
  const allClosed = { ...nothing, now: Object.fromEntries(pending.map((id) => [id, closed])) };
  if (!(await stillWaiting(deps.db, notice)) || !(await canSee(deps.db, notice.user_id, notice.project_id))) return allClosed;
  const now: Record<string, Delivery> = {};
  const live: string[] = [];
  for (const id of pending) {
    const to = destinations.get(id);
    if (to === undefined || to.row.state !== "active") now[id] = closed;
    else live.push(id);
  }
  const urgent = live.length > 0 && (await isUrgent(deps.db, notice));
  const since = Date.parse(notice.occurred_at);
  // まとめて受け取らない通知先（一覧に出るのを待たせたもの・まとめて受け取るのをやめたもの）へは、この回に 1 件で送る
  const single = live.filter((id) => urgent || destinations.get(id)?.row.digest !== true);
  const grouped = live.filter((id) => !single.includes(id) && digestDue(since, deps.clock.epochMs(), destinations.get(id)?.row.digest_hours ?? DIGEST_HOURS_DEFAULT, zone));
  // GitHub を読むので、この回に送る通知だけを確かめる
  const readiness = single.length + grouped.length === 0 ? "later" : await readinessOf(deps, notice);
  if (readiness === "gone") return allClosed;
  return readiness === "later" ? { ...nothing, now } : { notice, key, now, single, grouped };
}

/** 利用者 1 人の、待たせた通知を確かめて送る */
async function digestUser(deps: DeliverDeps, userId: string, keys: readonly RowKey[]): Promise<void> {
  const destinations = new Map((await destinationsOf(deps.db, userId)).map((d) => [d.row.destination_id, d]));
  const user = (await load(deps.db, userCodec, { pk: userPk(userId), sk: "USER" }, "users"))?.row;
  const language = user?.language;
  const verdicts = (await Promise.all(keys.map((key) => judge(deps, key, destinations, user?.time_zone ?? DEFAULT_TIME_ZONE)))).filter((v): v is Verdict => v !== null);
  // 1 件で送る通知は、通知 1 つの文で、時刻を待たずに送る
  for (const v of verdicts.filter((v) => v.single.length > 0)) {
    const message = await noticeMessage(deps, v.notice, v.single.some((id) => destinations.get(id)?.row.show_details === true));
    for (const id of v.single) {
      const to = destinations.get(id);
      if (to !== undefined) v.now[id] = await sendTo(deps, to, message, language);
    }
  }
  // 時刻を過ぎた通知は、通知先ごとに件数をまとめた 1 通にする。文は件数と答えるページの URL だけで、プロジェクトの名前も番号も載せない
  const grouped = new Map<string, Verdict[]>();
  for (const v of verdicts) for (const id of v.grouped) grouped.set(id, [...(grouped.get(id) ?? []), v]);
  for (const [id, group] of grouped) {
    const to = destinations.get(id);
    if (to === undefined) continue;
    const delivery = await sendTo(deps, to, { kind: "digest", url: `${deps.webOrigin}/approvals`, tag: `digest-${id}`, count: group.length }, language);
    for (const v of group) v.now[id] = delivery;
  }
  for (const v of verdicts) {
    // 待ちが残らない行から索引の印を外す
    if (Object.keys(v.now).length > 0 || !Object.values(v.notice.deliveries).some((d) => d.state === "pending")) await recordDeliveries(deps, v.key, v.now);
  }
}

/** 定期の関数の 1 回。利用者ごとに分け、1 人の失敗でほかの人を止めない。失敗した人の通知は印が残り、次の回が続きから送る */
export async function deliverDigests(deps: DeliverDeps): Promise<{ readonly users: number; readonly failed: number }> {
  const byUser = new Map<string, RowKey[]>();
  for (const key of await pendingKeys(deps)) byUser.set(key.pk, [...(byUser.get(key.pk) ?? []), key]);
  const results = await Promise.allSettled([...byUser].map(([pk, keys]) => digestUser(deps, pk.slice("USER#".length), keys)));
  const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.name : "unknown"] : []));
  if (errors.length > 0) deps.log.error("まとめた通知を送れない", { failed: errors.length, errors });
  return { users: byUser.size, failed: errors.length };
}
