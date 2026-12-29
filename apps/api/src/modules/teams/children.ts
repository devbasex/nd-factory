import { readRow, type StoredIdentity } from "@nd-factory/contracts/row-codec";
import { childCodec, childConsentCodec, type ChildProfile, type ChildRow, teamCodec } from "@nd-factory/contracts/rows/teams";
import { personIdOf } from "@nd-factory/core/auth";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newIdempotencyKey } from "@nd-factory/core/ids";
import { schoolGradeOf, stageFitsGrade, stageOfGrade } from "@nd-factory/core/kanji/school-grade";
import type { TeamModuleDeps } from "./index.ts";
import { failed, pageOf } from "./rules.ts";
import { ownerSeatUnchanged, requireOwner, type SeatRead, seatOf } from "./seats-of.ts";
import { humanId, readTeam } from "./teams.ts";

// 子どもの利用者の 5 操作: children.list・create・update・delete・restore（docs/nd-factory/kids-mode.md の「子どもを足す」）。
// 足す・直す・戻す操作は、チームの行の version も上げる。同時に走った 2 つの操作（ニックネームの重なり・チャイルドモードをやめる操作）の
// どちらかが必ず外れ、読み直して判定し直す

// 外した子どもを戻せる長さ（30 日）
const CHILD_RESTORE_MS = 30 * 86_400_000;

type TeamRead = NonNullable<Awaited<ReturnType<typeof readTeam>>>;
type ChildRead = { readonly row: ChildRow; readonly raw: StoredRow; readonly stored: StoredIdentity };
type Gate = { readonly seat: SeatRead; readonly team: TeamRead; readonly children: readonly ChildRead[] };
type ChildKeyItem = { readonly team_id: Id<"team">; readonly user_id: Id<"usr">; readonly version: number };
type CreateItem = Omit<ChildProfile, "stage" | "stage_fixed"> & Partial<Pick<ChildProfile, "stage" | "stage_fixed">> & { readonly team_id: Id<"team">; readonly is_guardian: boolean; readonly consent_version: number };

const refuse = (...reason: Parameters<typeof failed>): HandlerOutput => ({ result: failed(...reason), writes: [] });

// チームの子どもの行を、外したものも含めて強い整合で読む。形を外れた行は読み飛ばさず投げる（子どもがいないと誤らないため）
async function readChildren(db: Db, teamId: Id<"team">): Promise<ChildRead[]> {
  const out: ChildRead[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page = await db.query("teams", { partition: { column: "pk", value: `TEAM#${teamId}` }, sort: { column: "sk", op: "begins_with", value: "CHILD#" } }, { consistent: true, startKey });
    for (const raw of page.items) {
      const read = readRow(childCodec, raw);
      if (!read.ok) throw new Error(`子どもの行の形が合わない: ${read.reason}`);
      out.push({ row: read.row, raw, stored: read.stored });
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

const isActive = ({ row }: ChildRead): boolean => row.removed_at === undefined;

/** 外していない子どもがいるか。チームの行を読んだ後に呼び、そのチームの行の version を条件に書く */
export const hasChildren = async (db: Db, teamId: Id<"team">): Promise<boolean> => (await readChildren(db, teamId)).some(isActive);

// チャイルドモードを許すチームの持ち主か。通れば、チーム、子どもの順に読んだものを渡す
const forGuardian =
  (handle: (item: never, gate: Gate, ctx: Parameters<Handler>[1]) => HandlerOutput): Handler =>
  async (raw, ctx) => {
    const { team_id } = raw as { readonly team_id: Id<"team"> };
    const owner = requireOwner(await seatOf(ctx.db, team_id, personIdOf(ctx.principal)));
    if (!owner.ok) return owner.refused;
    const team = await readTeam(ctx.db, team_id);
    if (team === null) return refuse(404, "not_found");
    if (team.row.child_mode !== true) return refuse(409, "child_mode_off");
    return handle(raw as never, { seat: owner.seat, team, children: await readChildren(ctx.db, team_id) }, ctx);
  };

const restoreUntil = (removedAt: string): string => new Date(Date.parse(removedAt) + CHILD_RESTORE_MS).toISOString();

// 全角と半角・大文字と小文字だけの違いは、子どもが見分けられないので同じとみなす
const nicknameKey = (nickname: string): string => nickname.normalize("NFKC").toLowerCase();
const isTaken = (children: readonly ChildRead[], nickname: string, self?: Id<"usr">): boolean =>
  children.some((c) => isActive(c) && c.row.user_id !== self && nicknameKey(c.row.nickname) === nicknameKey(nickname));

// 今の学年から決まる段。段を選んでいれば、学年に合うかを照らしてそれを使う
function stageOf(profile: Pick<ChildProfile, "birth_year" | "birth_month"> & Partial<Pick<ChildProfile, "stage">>, nowMs: number): { readonly stage: ChildProfile["stage"] } | { readonly refused: HandlerOutput } {
  const grade = schoolGradeOf({ year: profile.birth_year, month: profile.birth_month }, new Date(nowMs));
  if (grade === null) return { refused: refuse(409, "child_grade_out_of_range") };
  const stage = profile.stage ?? stageOfGrade(grade);
  return stageFitsGrade(stage, grade) ? { stage } : { refused: refuse(409, "child_stage_out_of_range") };
}

const profileOf = ({ nickname, birth_year, birth_month, stage, stage_fixed }: ChildProfile): ChildProfile => ({ nickname, birth_year, birth_month, stage, stage_fixed });

// 呼び出し元が持ち主のままで、チームの行が読んだときから変わっていないことを条件に、チームの version を上げる
const bumpTeam = ({ seat, team }: Gate): TransactItem[] => [
  replaceRead({ table: "teams", codec: teamCodec, read: team, next: team.row, onConflict: "rebuild" }),
  ownerSeatUnchanged(seat),
];
const childReplace = (read: ChildRead, next: ChildRow): TransactItem => replaceRead({ table: "teams", codec: childCodec, read, next, onConflict: "version_mismatch" });

export const childrenListHandler = (deps: TeamModuleDeps): Handler =>
  forGuardian((item: { readonly removed?: true; readonly limit?: number; readonly cursor?: string }, { children }) => {
    const now = deps.clock.epochMs();
    const rows = children.flatMap(({ row }) => {
      const until = row.removed_at === undefined ? undefined : restoreUntil(row.removed_at);
      const shown = item.removed === true ? until !== undefined && now < Date.parse(until) : until === undefined;
      return shown ? [{ user_id: row.user_id, ...profileOf(row), added_at: row.added_at, version: row.version, ...(until === undefined ? {} : { restore_until: until }) }] : [];
    });
    const page = pageOf(rows, (row) => row.user_id, item);
    return { result: { ok: true, items: page.items, next_cursor: page.next_cursor }, writes: [] };
  });

// 子どもの行と、足した人の同意を、同じトランザクションで書く
export const childrenCreateHandler = (deps: TeamModuleDeps): Handler =>
  forGuardian((item: CreateItem, gate, ctx) => {
    const staged = stageOf(item, deps.clock.epochMs());
    if ("refused" in staged) return staged.refused;
    if (isTaken(gate.children, item.nickname)) return refuse(409, "child_nickname_taken");
    const user_id = newId("usr", deps.clock);
    const now = deps.clock.iso();
    const profile = profileOf({ ...item, stage: staged.stage, stage_fixed: item.stage_fixed ?? false });
    const child = rowToCreate(childCodec, { team_id: item.team_id, user_id, ...profile, added_at: now, version: 1 });
    const consent = rowToCreate(childConsentCodec, {
      consent_id: newIdempotencyKey(deps.clock),
      team_id: item.team_id,
      child_user_id: user_id,
      agreed_by: humanId(ctx),
      agreed_at: now,
      is_guardian: item.is_guardian,
      consent_version: item.consent_version,
    });
    const writes = [child, consent].map((row) => putIfAbsent({ table: "teams", item: row, onConflict: "state_mismatch" }));
    return { result: { ok: true, item: { user_id, version: 1 } }, writes: [...writes, ...bumpTeam(gate)] };
  });

// 子どもを 1 人指す操作。外した子どもは、戻す操作のほかには無いものとして断る
const forChild = <T extends ChildKeyItem>(target: "active" | "removed", handle: (item: T, child: ChildRead, gate: Gate) => HandlerOutput): Handler =>
  forGuardian((item: T, gate) => {
    const child = gate.children.find((c) => c.row.user_id === item.user_id);
    if (child === undefined || (target === "active" && !isActive(child))) return refuse(404, "not_found");
    if (child.row.version !== item.version) return refuse(409, "version_mismatch");
    return handle(item, child, gate);
  });

export const childrenUpdateHandler = (deps: TeamModuleDeps): Handler =>
  forChild("active", (item: ChildKeyItem & ChildProfile, child, gate) => {
    const { row } = child;
    // 学年と段は、変えたときだけ照らす。足した後に学年が進んでも、ニックネームは直せる
    if (item.birth_year !== row.birth_year || item.birth_month !== row.birth_month || item.stage !== row.stage) {
      const staged = stageOf(item, deps.clock.epochMs());
      if ("refused" in staged) return staged.refused;
    }
    if (isTaken(gate.children, item.nickname, item.user_id)) return refuse(409, "child_nickname_taken");
    return { result: { ok: true, item: { user_id: item.user_id, version: row.version + 1 } }, writes: [childReplace(child, { ...row, ...profileOf(item) }), ...bumpTeam(gate)] };
  });

// 行は消さず、外した時刻を付ける。同意の行には触れない
export const childrenDeleteHandler = (deps: TeamModuleDeps): Handler =>
  forChild("active", (item, child, { seat }) => {
    const removed_at = deps.clock.iso();
    return {
      result: { ok: true, item: { user_id: item.user_id, version: child.row.version + 1, restore_until: restoreUntil(removed_at) } },
      writes: [childReplace(child, { ...child.row, removed_at }), ownerSeatUnchanged(seat)],
    };
  });

export const childrenRestoreHandler = (deps: TeamModuleDeps): Handler =>
  forChild("removed", (item, child, gate) => {
    const { removed_at, ...row } = child.row;
    if (removed_at === undefined) return refuse(409, "state_mismatch");
    if (deps.clock.epochMs() >= Date.parse(restoreUntil(removed_at))) return refuse(409, "child_restore_expired");
    if (isTaken(gate.children, row.nickname, item.user_id)) return refuse(409, "child_nickname_taken");
    return { result: { ok: true, item: { user_id: item.user_id, version: row.version + 1 } }, writes: [childReplace(child, row), ...bumpTeam(gate)] };
  });
