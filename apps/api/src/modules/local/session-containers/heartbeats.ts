import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { ownerNameColumn } from "../../machines/rows.ts";
import { timeZoneOfUser } from "../../users/profile.ts";
import { readContainers } from "../consultations.ts";
import { type AskAudit, conversationOf, messageWrites } from "../queue-asks.ts";
import { type ListedSessionRow, readContainerSessions, readSessions } from "../rows.ts";
import { legacyName, nameWrite } from "../session-names.ts";
import { backfillWrites, readSessionNumber } from "../session-numbers.ts";
import { type CarryAccess, discardCarry } from "../session-carries.ts";
import { retireTargetOf } from "../session-moves.ts";
import type { EditorAccess } from "../editors.ts";
import { isResumeWanted } from "../held-inputs.ts";
import { closeLinks } from "../relay-links.ts";
import { type Patch, instruct, isSpaceAwaited, patched, seatlessSessions, write } from "./rows.ts";
import { stopWrites } from "./stops.ts";

// ハートビートで届いた実際の様子を行に写す

type Owned = { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> };

// 持ち主が席を失ったチームのセッションを止め、マシンに実際にあるコンテナへ、指示の終わっている行を合わせる。
// sessions が無ければ（Docker に聞けなかった回）状態を合わせない。人の文か回答が再開を求めた印のある行か、ストレージの空くのを待つ行があれば、合わせた後に resumeWanted を呼ぶ。返す値は、マシンがまだ終えていない指示があるか
export async function containersHeartbeat(db: Db, owned: Owned, sessions: HeartbeatContainers["sessions"], nowMs: number, editors?: EditorAccess, carries?: CarryAccess, resumeWanted?: () => Promise<boolean>): Promise<boolean> {
  const { machineId, userId } = owned;
  const rows = await numberedAndNamed(db, owned);
  const seatless = await seatlessSessions(db, userId, rows);
  await stopSeatless(db, machineId, rows, seatless, nowMs, editors);
  const stopsMoved = sessions === undefined ? false : await matchActual(db, machineId, rows.filter((row) => !seatless.has(row.session_id) && row.instruction === null), sessions, nowMs, carries);
  const hasResumed = rows.some((row) => isResumeWanted(row) || isSpaceAwaited(row)) && (await resumeWanted?.()) === true;
  return hasResumed || stopsMoved || seatless.size > 0 || rows.some((row) => row.instruction !== null);
}

/**
 * マシンの行を読む。短いセッション ID の無い行（付ける前に作ったもの）には番号を付ける。並んだ採番に外れたら、次の回に付ける。
 * 名前の無い行（始めたときの名前を付ける前に作ったもの）には、前の版の会話のタイトルか始めたときの名前を一度だけ付ける
 */
async function numberedAndNamed(db: Db, { machineId, userId }: Owned): Promise<readonly SessionContainerRow[]> {
  const unnumbered = await readContainers(db, machineId);
  const backfill = unnumbered.some((row) => row.short_id === undefined) ? backfillWrites(userId, await readSessionNumber(db, userId), unnumbered) : [];
  if (backfill.length > 0) await writeAtomically(db, backfill);
  const numbered = backfill.length === 0 ? unnumbered : await readContainers(db, machineId);
  const unnamed = numbered.filter((row) => row.name === undefined);
  if (unnamed.length === 0) return numbered;
  const [conversations, timeZone] = await Promise.all([readSessions(db, machineId), timeZoneOfUser(db, userId)]);
  for (const row of unnamed) await write(db, nameWrite(row, await legacyName(db, row, conversations, timeZone)));
  return await readContainers(db, machineId);
}

/** 席を失ったチームのセッションを止め、そのエディターと手元の Chrome への接続も切る */
async function stopSeatless(db: Db, machineId: Id<"mch">, rows: readonly SessionContainerRow[], seatless: ReadonlySet<string>, nowMs: number, editors: EditorAccess | undefined): Promise<void> {
  if (seatless.size === 0) return;
  const now = new Date(nowMs).toISOString();
  for (const row of rows.filter((r) => seatless.has(r.session_id))) for (const item of stopWrites(row, now)) await write(db, item);
  await closeLinks({ access: editors, db, nowMs }, machineId, (opener) => seatless.has(opener.session_id), "team");
}

/** 行をマシンの実際のコンテナに合わせる。返す値は、移動済みのセッションのどれかに停止を指示したか */
async function matchActual(db: Db, machineId: Id<"mch">, rows: readonly SessionContainerRow[], sessions: NonNullable<HeartbeatContainers["sessions"]>, nowMs: number, carries: CarryAccess | undefined): Promise<boolean> {
  let conversations: readonly ListedSessionRow[] | undefined;
  const failed = rows.filter((row) => row.state === "failed").map((row) => row.session_id);
  let stopsMoved = false;
  for (const row of rows) {
    const reported = sessions.find((s) => s.session_id === row.session_id);
    const actual = reported?.state;
    if (row.state === "moved") {
      if (actual === "running") stopsMoved = (await stopMoved(db, row, nowMs)) || stopsMoved;
      continue;
    }
    if (row.state === "failed" && actual === "running") conversations ??= await readContainerSessions(db, machineId, failed);
    const patch = { ...actualPatch(row, actual, conversations ?? [], nowMs), ...standbyPatch(row, reported?.standby_at) };
    if (Object.keys(patch).length > 0) await applyPatch(db, row, patch, nowMs, carries);
  }
  return stopsMoved;
}

/** 別の PC へ移したセッションが、切れていた PC で動いていた。区切りを待たずに止める。返す値は、停止を指示できたか */
async function stopMoved(db: Db, row: SessionContainerRow, nowMs: number): Promise<boolean> {
  const { writes } = instruct(row, { state: "moved", step: "stop", instruction: "stop", force: true }, new Date(nowMs).toISOString());
  return (await writeAtomically(db, writes)).ok;
}

/** 合わせる値を行に書く。移す準備の間に元の PC で動いたら、まとめた中身と変わるので取りやめる。コピーも、続きに使えないので消す */
async function applyPatch(db: Db, row: SessionContainerRow, patch: Patch, nowMs: number, carries: CarryAccess | undefined): Promise<void> {
  const now = new Date(nowMs).toISOString();
  if (patch.state !== "running" && patch.state !== "paused") {
    await writeAtomically(db, [patched(row, patch, now, [])]);
    return;
  }
  const discarded = await discardCarry(carries, db, [row.machine_id], row.session_id);
  const left = (["fell_at", "moving_to"] as const).filter((key) => row[key] !== undefined);
  const { ok } = await writeAtomically(db, [patched(row, patch, now, left), ...(await retireTargetOf(db, row, now)), ...discarded.writes]);
  if (ok) await discarded.remove();
}

type ActualState = NonNullable<HeartbeatContainers["sessions"]>[number]["state"];

/**
 * 指示の終わっている行を、マシンにある実際のコンテナに合わせる値。合わせなくてよければ null（session-containers.md の「指示と知らせ」）。
 * 失敗の行は、コンテナが動いていて今の会話も動いているときだけ動いている扱いに戻し、失敗の理由は知らせとして残す（#1602）。
 * 止まっているか消えたか、会話が起きていなければ、失敗のままにする。一時停止で凍っていれば、一時停止中に戻す（止める前に凍った所から戻せなかった）。
 * 一時停止中に止まった行には、止まった時刻（fell_at）を付けない。人が動かさないと選んでいたので、自動では再開しない
 */
function actualPatch(row: SessionContainerRow, actual: ActualState | undefined, conversations: readonly ListedSessionRow[], nowMs: number): Patch | null {
  const now = new Date(nowMs).toISOString();
  if (row.state === "failed" && actual === "paused") return { state: "paused", paused_at: now };
  if (row.state === "failed") return actual === "running" && isConversationLive(row, conversations, nowMs) ? { state: "running" } : null;
  if ((row.state !== "running" && row.state !== "stopped" && row.state !== "paused") || actual === row.state) return null;
  if (actual === undefined) return { state: "failed", step: "container", problem: { code: "container_missing", text: "" } };
  if (actual === "paused") return { state: actual, paused_at: now };
  if (row.state === "paused") return { state: actual, ...(actual === "running" ? { unpaused_at: now } : {}) };
  return { state: actual, ...(actual === "stopped" ? { fell_at: now } : {}) };
}

/** 待機モードの知らせ（#1568）を行に合わせる値。知らせていない（前の版か、まだ確かめていない）か、同じなら何もしない */
const standbyPatch = (row: SessionContainerRow, reported: string | null | undefined): Patch | null => (reported === undefined || (row.standby_at ?? null) === reported ? null : { standby_at: reported });

// 今の会話が、最後に始めるか再開した後に始まり、終わっていないか。止める前の会話は数えない
function isConversationLive(row: SessionContainerRow, conversations: readonly ListedSessionRow[], nowMs: number): boolean {
  const conversation = conversationOf({ ...row, state: "running" }, conversations, nowMs);
  return conversation !== null && conversation.state?.kind !== "ended" && conversation.started_at >= (row.resumed_at ?? row.created_at);
}

/**
 * セッションを始めるときに添えた最初の文を、始めた会話へ送る（setting-plans.md の「最初の文」）。会話の行を書いた後に、ハートビートのたびに呼ぶ。
 * 入力の行を作る書き込みと、文を行から消す書き込みを 1 つのトランザクションにし、読んだ版を条件にするので、2 回は送らない。
 * 会話がまだ無いか終わっていれば、文を残して次の回に見る。本人が確定した文には出所の印を付けず、ミッションの証明で始めたセッションの文には送り元のセッションの印を付ける。命令の印は付けず、/ で始まる文もふつうの文として送る
 */
export async function firstMessagesHeartbeat(db: Db, { machineId, userId }: Owned, { clock, audit }: { readonly clock: Clock; readonly audit: AskAudit }): Promise<void> {
  const waiting = (await readContainers(db, machineId)).filter((row) => row.state === "running" && row.first_message !== undefined);
  if (waiting.length === 0) return;
  const [sessions, owner] = await Promise.all([readContainerSessions(db, machineId, waiting.map((row) => row.session_id)), ownerNameColumn(db, userId)]);
  for (const row of waiting) {
    const conversation = conversationOf(row, sessions, clock.epochMs());
    if (conversation === null || conversation.state?.kind === "ended" || row.first_message === undefined) continue;
    const sent = messageWrites({ machineId, conversation, text: row.first_message, columns: row.first_message_from === undefined ? owner : { origin: "session_message", from_session: row.first_message_from }, clock, audit });
    // 書けなければ、次のハートビートで送る
    await writeAtomically(db, [...sent, patched(row, {}, clock.iso(), ["first_message", "first_message_from"])]);
  }
}
