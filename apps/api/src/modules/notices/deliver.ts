import { NOTICE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { DIGEST_HOURS_DEFAULT, DIGEST_PENDING, destinationCodec, type DestinationRow, frontNoticeFacts, isOwnNotice, MFA_REQUEST_NOTICE, noticeCodec, type NoticeRow, storageNoticeFacts } from "@nd-factory/contracts/rows/notices";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Clock } from "@nd-factory/core/clock";
import { replaceRead, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, RowKey } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { actionableHoldOf, answerableNow, holdOf, issueTitleOf, notWaitedOf } from "../decisions/answerable.ts";
import { loadApproval, stateOf, waitingApprovals } from "../decisions/waiting.ts";
import type { GithubApp } from "../projects/github-app.ts";
import { load, loadAll, type Loaded, loadProject, workProjectOf } from "../projects/rows.ts";
import type { FeatureFlags } from "../saas/flags.ts";
import { timeZoneOfUser } from "../users/profile.ts";
import { canSee } from "./create.ts";
import { noticeTtlMs, noticeUrl, type Sender, type SendResult } from "./send.ts";
import type { Message } from "./text.ts";
import { isUrgent } from "./urgency.ts";

// 通知の行 1 つを、受け取る人の通知先へ送り、送達の状態を行に残す

export type NoticeFlags = Pick<FeatureFlags, "isOn">;

// github は、送る直前に依頼の PR の今の先頭と CI を読む。GitHub App を設定していない設置では null（一覧と同じく、PR を持つ依頼は答えられない）
export type DeliverDeps = { readonly db: Db; readonly github: GithubApp | null; readonly clock: Clock; readonly log: Logger; readonly send: Sender; readonly flags: NoticeFlags; readonly webOrigin: string };

const ATTEMPTS = 3;

// 通知先へ送る種類。「承認待ち・問い合わせ」に並ぶ依頼（承認・質問・検証依頼）と、本人だけに作る知らせ（所有PC・多要素認証・コネクタの認証の依頼）だけ
const PUSHED_KINDS: ReadonlySet<NoticeRow["kind"]> = new Set(["approval", "question", "verification", "storage", "front", "mfa", "mfa_request", "connector_auth"]);

// 確かめの依頼は、本人の手元で答えられる端末にだけ送る。Slack はほかの人も読むことがあり、PC は依頼を出した側で、種類の無い通知先はどちらか分からない
export const asksPhone = (to: DestinationRow): boolean => to.kind === "web_push" && (to.device === "phone" || to.device === "tablet");
const reaches = (kind: NoticeRow["kind"], to: DestinationRow): boolean => kind !== "mfa_request" || asksPhone(to);

export const userPk = (userId: string): string => `USER#${userId}`;

export const destinationsOf = (db: Db, userId: string): Promise<Loaded<DestinationRow>[]> => loadAll(db, destinationCodec, userPk(userId), "DEST#", "notices");

/** 通知先の受け取り方。選んでいないものは既定で補う */
export const receivingOf = ({ show_details, digest, digest_hours }: Pick<DestinationRow, "show_details" | "digest" | "digest_hours">) => ({
  show_details: show_details ?? false,
  digest: digest ?? false,
  digest_hours: digest_hours ?? [...DIGEST_HOURS_DEFAULT],
});

export const languageOf = async (db: Db, userId: string): Promise<string | undefined> => (await load(db, userCodec, { pk: userPk(userId), sk: "USER" }, "users"))?.row.language;

// 送った結果から決まる通知先の状態。今は送れなかっただけか、届いたか分からないだけなら変えない
export const stateAfter = (before: DestinationRow["state"], result: SendResult): DestinationRow["state"] => (result === "sent" ? "active" : result === "unreachable" || result === "unknown" ? before : result);

// 送達の状態を重ねた行。まとめて送るのを待つ通知先が残る間だけ、索引の印を付ける
const withDeliveries = (row: NoticeRow, deliveries: NoticeRow["deliveries"]): NoticeRow => {
  const { digest_pending: _pending, ...rest } = row;
  const merged = { ...row.deliveries, ...deliveries };
  return { ...rest, deliveries: merged, ...(Object.values(merged).some((d) => d.state === "pending") ? { digest_pending: DIGEST_PENDING } : {}) };
};

// 送達の状態を書く。並んだ既読の書き込みに外れたら、読み直して重ねる
export async function recordDeliveries(deps: Pick<DeliverDeps, "db" | "log">, key: RowKey, deliveries: NoticeRow["deliveries"]): Promise<void> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const read = await load(deps.db, noticeCodec, key, "notices");
    if (read === null) return;
    if ((await writeAtomically(deps.db, [replaceRead({ table: "notices", codec: noticeCodec, read, next: withDeliveries(read.row, deliveries), onConflict: "rebuild" })], deps.log)).ok) return;
  }
  deps.log.warn("送達の状態を書けない", {});
}

// 受け取る人に、その種類の通知のトグルが On か
export const noticeOn = (flags: NoticeFlags, to: Pick<DestinationRow, "kind" | "user_id">): Promise<boolean> => flags.isOn(NOTICE_FLAGS[to.kind], to.user_id);

/** 送った結果を通知先の状態に書き、送達の状態を返す。並んだ試し・外すに外れたら、そちらの書いた状態を残す。
 * 受け取る人にトグルが Off なら送らず、通知先の状態も変えない */
export async function sendTo(deps: DeliverDeps, read: Loaded<DestinationRow>, message: Message, language: string | undefined): Promise<NoticeRow["deliveries"][string]> {
  if (!(await noticeOn(deps.flags, read.row))) return { state: "disabled", attempts: 0 };
  const result = await deps.send(read.row, message, language);
  const state = stateAfter(read.row.state, result);
  if (state !== read.row.state) {
    await writeAtomically(deps.db, [replaceRead({ table: "notices", codec: destinationCodec, read, next: { ...read.row, state }, onConflict: "state_mismatch" })], deps.log);
  }
  return { state: result === "sent" ? "sent" : "failed", attempts: 1 };
}

/**
 * 送る直前に、通知の依頼を一覧（approvals.list）と同じ判定で読み直す。ready は一覧に行が出る、later は待っているが今は答えられない（捌いている途中・人が始めた受け入れテスト・CI が動いているなど）、
 * gone は答え済み・取り下げ済み・出し直し済みで、もう出ない。登録を頼む通知（hold）は、待たせている間だけ ready で、登録が済めば gone。依頼を持たない通知はいつも ready
 */
export async function readinessOf(deps: Pick<DeliverDeps, "db" | "github" | "clock" | "flags">, notice: Pick<NoticeRow, "project_id" | "target_id" | "hold">): Promise<"ready" | "later" | "gone"> {
  const { db, clock } = deps;
  if (!notice.target_id.startsWith("apr_") || notice.project_id === undefined) return "ready";
  const row = (await loadApproval(db, notice.project_id, notice.target_id))?.row;
  if (row === undefined || stateOf(row) !== "waiting") return "gone";
  const waiting = await waitingApprovals(db, row.project_id);
  const isHoldNotice = notice.hold !== undefined;
  if (isHoldNotice && (await holdOf(db, row)) === null) return "gone";
  if (isHoldNotice ? (await actionableHoldOf(deps, row, waiting)) !== null : await answerableNow(deps, row, waiting, clock.epochMs())) return "ready";
  return (await notWaitedOf(db, row, waiting)) === null ? "later" : "gone";
}

/** 通知 1 つの文の材料。詳しい内容を出す通知先が無ければ、プロジェクトの名前と Issue の題を読まない */
export async function noticeMessage(deps: Pick<DeliverDeps, "db" | "github" | "webOrigin">, notice: NoticeRow, detailed: boolean): Promise<Message> {
  const { db } = deps;
  // 多要素認証の変更は 1 件ずつ読めるように、印を通知の ID にする（端末で前の知らせを置き換えない）
  if (notice.mfa !== undefined) return { kind: notice.kind, url: noticeUrl(deps.webOrigin, notice), tag: notice.notice_id, mfa: { change: notice.mfa, at: notice.occurred_at, timeZone: await timeZoneOfUser(db, notice.user_id) } };
  // 確かめの依頼は、どの依頼でも同じ印にし、前の依頼の通知を新しい通知で置き換える。材料を持たせず、何の操作かは開いたページが出す
  if (notice.kind === "mfa_request") return { kind: notice.kind, url: `${deps.webOrigin}${MFA_REQUEST_NOTICE.path}`, tag: MFA_REQUEST_NOTICE.tag };
  if (notice.kind === "connector_auth") return { kind: notice.kind, url: noticeUrl(deps.webOrigin, notice), tag: notice.target_id, connector: notice.connector };
  // 所有PC の知らせはプロジェクトを持たない。印をマシンの ID にし、同じ PC の知らせを端末で 1 つにまとめる
  if (isOwnNotice(notice.kind) || notice.project_id === undefined) return { kind: notice.kind, url: noticeUrl(deps.webOrigin, notice), tag: notice.target_id, storage: storageNoticeFacts.safeParse(notice.storage).data, front: frontNoticeFacts.safeParse(notice.front).data };
  // 仕事のリポジトリの通知には、どの通知先でも中身を載せない（I36）
  const work = (await workProjectOf(db, notice.user_id))?.row.project_id === notice.project_id;
  // 持ち主だけが読める依頼の通知には、どの通知先でも名前・番号・題を載せない。Slack の通知先は、ほかのメンバーも読むことがある
  const ownerOnly = notice.owner_only === true;
  const isHidden = work || ownerOnly;
  const project = detailed && !isHidden ? (await loadProject(db, notice.project_id))?.row.name : undefined;
  const asked = notice.target_id.startsWith("apr_") ? (await loadApproval(db, notice.project_id, notice.target_id))?.row : undefined;
  const title = detailed && !isHidden && asked !== undefined ? await issueTitleOf(deps.github, db, asked) : undefined;
  return {
    kind: notice.kind,
    url: noticeUrl(deps.webOrigin, notice),
    // 依頼の ID を印にする。同じ依頼の通知は端末で 1 つにまとまり、答えたフロントがこの印で閉じる
    tag: notice.target_id,
    issues: ownerOnly || (detailed && work) ? [] : notice.issue_numbers,
    // 名前と題を載せない通知では、変わる動作の 1 文も載せない
    approval: isHidden && notice.approval !== undefined ? { ...notice.approval, behavior: undefined } : notice.approval,
    hold: notice.hold !== undefined,
    reasked: asked?.reasked === true,
    hidden: isHidden,
    details: isHidden ? undefined : { project, title, subject: asked?.headline ?? asked?.title },
  };
}

export async function deliverNotice(deps: DeliverDeps, key: RowKey): Promise<void> {
  const { db, clock } = deps;
  const notice = (await load(db, noticeCodec, key, "notices"))?.row;
  // 送達の状態がある行は、前の回が送り終えている
  if (notice === undefined || Object.keys(notice.deliveries).length > 0) return;
  // 送るのは、人の答えを待つ依頼が出たときだけ。前の版の行（終わった・止まった・上限額）は一覧で読めるが、送らない
  if (!PUSHED_KINDS.has(notice.kind)) return;
  // 廃止した macOS の許可の案内（#1912）の行も、読めるが送らない
  if (notice.storage?.notice === "docker_settings_blocked") return;
  // 行ができた後に席を失った人には送らない（I2）。本人だけに作る知らせは、席を見ない
  if (!isOwnNotice(notice.kind) && !(await canSee(db, notice.user_id, notice.project_id))) return;
  const destinations = (await destinationsOf(db, notice.user_id)).filter((d) => d.row.state === "active" && reaches(notice.kind, d.row));
  if (destinations.length === 0) return;
  const expired = clock.epochMs() - Date.parse(notice.occurred_at) > noticeTtlMs(notice.kind);
  // まとめて受け取る通知先へは急ぎだけをすぐ送り、ほかは決めた時刻まで待たせる（digest.ts が送る）。急ぎかを読むのは、まとめて受け取る通知先があるときだけ
  const deferred = !expired && !isOwnNotice(notice.kind) && destinations.some((d) => d.row.digest === true) && !(await isUrgent(db, notice));
  const language = await languageOf(db, notice.user_id);
  const message = await noticeMessage(deps, notice, destinations.some((d) => d.row.show_details === true));
  const readiness = expired ? "gone" : await readinessOf(deps, notice);
  const sent = await Promise.all(
    destinations.map(async (read): Promise<[string, NoticeRow["deliveries"][string]]> => {
      if (readiness === "gone") return [read.row.destination_id, { state: "skipped", attempts: 0 }];
      // 今は一覧に出ない依頼は、出るまで待たせる（digest.ts が読み直して送る）。トグルが Off なら待たせず、sendTo が disabled にする
      if ((readiness === "later" || (deferred && read.row.digest === true)) && (await noticeOn(deps.flags, read.row))) return [read.row.destination_id, { state: "pending", attempts: 0 }];
      return [read.row.destination_id, await sendTo(deps, read, message, language)];
    }),
  );
  await recordDeliveries(deps, key, Object.fromEntries(sent));
}
