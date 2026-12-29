import type { SessionMessageRefusal, SessionMessageRequest, SessionMessageResponse } from "@nd-factory/contracts/machine-endpoint";
import { localInputCodec, type LocalInputRow, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { isMissionRow, readContainer } from "./containers.ts";
import { INPUT_TTL_SECONDS, ownerMachine, patchInput, readInputs } from "./inputs.ts";
import { conversationOf } from "./queue-asks.ts";
import { isMovedAway, readInput, readSessions } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";

// セッションのオーガナイザーが、同じ持ち主の別のセッションのオーガナイザーへ文を送る。送り元か送り先のどちらかはミッションのセッションである（docs/nd-factory/detail/session-messages.md）。
// 送り元を信じず、持ち主・送り元と送り先の種類・送り先の番号と名前と状態をここで照らす（I48）。自分では書かず、書き込みを返す

/** 送った結果。to は文を残した送り先で、残さなければ null */
export type SessionMessageOutcome = { readonly result: SessionMessageResponse["result"]; readonly to: Pick<SessionContainerRow, "machine_id" | "session_id"> | null; readonly writes: readonly TransactItem[] };

const refused = (reason: SessionMessageRefusal): SessionMessageOutcome => ({ result: { result: "refused", reason }, to: null, writes: [] });

/** 持ち主のマシンの中の、この番号のセッション。無いか、持ち主の席が無いチームのものなら null。ほかの人の行は読まない */
async function targetOf(db: Db, userId: Id<"usr">, shortId: number): Promise<SessionContainerRow | null> {
  const machines = await readOwnerMachines(db, userId);
  const owned = await Promise.all(machines.map((machine) => readContainers(db, machine.machine_id)));
  const target = owned.flat().find((container) => container.short_id === shortId && !isMovedAway(container) && container.moving_to === undefined);
  return target === undefined || (await seatOf(db, target.team_id as Id<"team">, userId)) === null ? null : target;
}

/** 照らしてから、手元の入力の行として残す書き込みを返す。命令の印も問いの ID も付けない */
export async function sessionMessageCreate(db: Db, machine: MachineRow, request: SessionMessageRequest, clock: Clock): Promise<SessionMessageOutcome> {
  const userId = machine.user_id as Id<"usr">;
  const nowMs = clock.epochMs();
  const source = await readContainer(db, machine.machine_id, request.session_id);
  if (source?.short_id === undefined || source.state !== "running") return refused("not_mission");
  const container = await targetOf(db, userId, request.to_short_id);
  if (container === null) return refused("not_found");
  const to = { machine_id: container.machine_id, session_id: container.session_id };
  // 応答が届かず送り直した依頼には、前に残した文を返す。送り先がその後に止まっていても、結果を変えない
  const sent = (await readInputs(db, container.machine_id, nowMs)).find(({ from_session }) => from_session?.session_id === source.session_id && from_session.request_id === request.request_id);
  if (sent !== undefined) return { result: { result: "accepted", input_id: sent.input_id }, to, writes: [] };
  if (container.session_id === source.session_id) return refused("same_session");
  if (!isMissionRow(source) && !isMissionRow(container)) return refused("not_mission");
  if ((container.name ?? null) !== request.to_name) return refused("name_mismatch");
  if (container.state !== "running") return refused("not_running");
  const conversation = conversationOf(container, await readSessions(db, container.machine_id as Id<"mch">), nowMs);
  if (conversation === null) return refused("no_organizer");
  const input_id = newId("inp", clock);
  const row = rowToCreate(localInputCodec, {
    version: 1,
    machine_id: container.machine_id,
    input_id,
    container_id: conversation.container_id,
    session_id: conversation.session_id,
    question_id: null,
    answers: [request.text],
    origin: "session_message",
    from_session: { session_id: source.session_id, short_id: source.short_id, request_id: request.request_id },
    state: "pending",
    created_at: clock.iso(),
    expire_at: Math.floor(nowMs / 1000) + INPUT_TTL_SECONDS,
  });
  return { result: { result: "accepted", input_id }, to, writes: [putIfAbsent({ table: "local", item: row, onConflict: "fail" })] };
}

/** 送り先のセッションの今の番号と名前。消えたか、持ち主の席が無いチームのものなら null */
async function shownTarget(db: Db, userId: Id<"usr">, container: SessionContainerRow | null): Promise<{ readonly short_id: number; readonly name: string | null } | null> {
  if (container?.short_id === undefined || (await seatOf(db, container.team_id as Id<"team">, userId)) === null) return null;
  return { short_id: container.short_id, name: container.name ?? null };
}

// もう変わらない状態
const SETTLED_STATES: ReadonlySet<LocalInputRow["state"]> = new Set(["delivered", "withdrawn"]);

/** 送り元のセッション 1 つから送った文と状態を、送った順に返す。文は送り先のマシンの入力の行だけが持つので、持ち主のマシンの行から引く。本人のログインでなければ空。
 * 短い間隔で読み直すので、大きいマシンの行と全部の入力の行は結果整合で読んで候補を出し、まだ変わりうる文だけを強整合で読み直す（閉じた直後の文を、前の状態で返さない）。
 * 渡し終えた文と取り下げた文は、もう変わらないので読み直さない。多く送った会話では、これが 1 本 1 単位でたまる（#2950） */
export const sessionMessagesListHandler: Handler = async (raw, ctx) => {
  if (!isSelf(ctx.principal)) return EMPTY_LIST;
  const { userId } = ctx.principal;
  const item = raw as { readonly machine_id: string; readonly session_id: string };
  const sessionId = parseId("ses", item.session_id);
  const machines = await readOwnerMachines(ctx.db, userId, false);
  if (sessionId === null || !machines.some(({ machine_id }) => machine_id === item.machine_id)) return EMPTY_LIST;
  const nowMs = ctx.clock.epochMs();
  const sent = await Promise.all(
    machines.map(async ({ machine_id }) => {
      const found = (await readInputs(ctx.db, machine_id, nowMs, false)).filter(({ from_session }) => from_session?.session_id === sessionId);
      const rows = (await Promise.all(found.map((row) => (SETTLED_STATES.has(row.state) ? row : readInput(ctx.db, machine_id, row.input_id, nowMs))))).filter((row) => row !== null);
      const targets = new Map(await Promise.all([...new Set(rows.map(({ container_id }) => container_id))].map(async (id) => [id, await shownTarget(ctx.db, userId, await readContainer(ctx.db, machine_id, id))] as const)));
      return rows.map(({ container_id, session_id, input_id, answers, state, failure, dismissed, created_at }) => ({
        machine_id,
        container_id,
        session_id,
        input_id,
        to: targets.get(container_id) ?? null,
        text: answers.join("\n"),
        state,
        ...(failure === undefined ? {} : { failure }),
        dismissed: dismissed === true,
        created_at,
      }));
    }),
  );
  const items = sent.flat().sort((a, b) => a.created_at.localeCompare(b.created_at) || a.input_id.localeCompare(b.input_id));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };

/** 渡せなかったか、渡せたか分からない文を、送り元の会話の末尾から外す。状態と期限は変えないので、送り先の会話の表示も変わらない */
export const sessionMessagesDismissHandler: Handler = async (raw, ctx) => {
  const { machine_id, input_id } = raw as { readonly machine_id: string; readonly input_id: string };
  // 操作の表の human_only に加えて、ここでも委任とミッションの証明を断つ
  const machine = ctx.principal.kind === "human" ? await ownerMachine(ctx, machine_id) : null;
  const row = machine === null ? null : await readInput(ctx.db, machine.machine_id, input_id, ctx.clock.epochMs());
  if (row?.from_session === undefined) return NOT_FOUND;
  if (row.state !== "failed") return { result: { ok: false, status: 409, reason: "state_mismatch" }, writes: [] };
  return { result: { ok: true, item: { input_id } }, writes: row.dismissed === true ? [] : [patchInput(row, { dismissed: true }, "state_mismatch")] };
};
