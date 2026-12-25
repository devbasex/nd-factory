import type { SessionMessageRefusal, SessionMessageRequest, SessionMessageResponse } from "@nd-factory/contracts/machine-endpoint";
import { localInputCodec, type MachineRow, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import { handoverFindings } from "@nd-factory/core/handover-check";
import { type Id, newId } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";
import { workRepositoryNameOf } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { readContainer } from "./containers.ts";
import { isMission } from "./github-requests.ts";
import type { LocalDeps } from "./index.ts";
import { INPUT_TTL_SECONDS, ownSession, readInputs, refusesConsultation } from "./inputs.ts";
import { conversationOf } from "./queue-asks.ts";
import { isMovedAway, readSessions } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";

// ミッションのセッションのオーガナイザーが、同じ持ち主の別のセッションのオーガナイザーへ文を送る（docs/nd-factory/detail/session-messages.md）。
// 送り元を信じず、持ち主・送り元の種類・送り先の番号と名前と状態をここで照らす（I48）。自分では書かず、書き込みを返す

/** 送った結果。to は文を残した送り先で、残さなければ null */
export type SessionMessageOutcome = { readonly result: SessionMessageResponse["result"]; readonly to: Pick<SessionContainerRow, "machine_id" | "session_id"> | null; readonly writes: readonly TransactItem[] };

const refused = (reason: SessionMessageRefusal): SessionMessageOutcome => ({ result: { result: "refused", reason }, to: null, writes: [] });

type Target = { readonly machine: MachineRow; readonly container: SessionContainerRow };

/** 持ち主のマシンの中の、この番号のセッション。無いか、持ち主の席が無いチームのものなら null。ほかの人の行は読まない */
async function targetOf(db: Db, userId: Id<"usr">, shortId: number): Promise<Target | null> {
  const machines = await readOwnerMachines(db, userId);
  const owned = await Promise.all(machines.map(async (machine) => (await readContainers(db, machine.machine_id)).map((container) => ({ machine, container }))));
  const target = owned.flat().find(({ container }) => container.short_id === shortId && !isMovedAway(container) && container.moving_to === undefined);
  return target === undefined || (await seatOf(db, target.container.team_id as Id<"team">, userId)) === null ? null : target;
}

/** 文に、秘密の形か ndf-home の手掛かりがあるか。送り先の公開の範囲によらず照らす（後から公開に変わることも、確かめられないこともある） */
async function isBlockedText(db: Db, userId: string, source: SessionContainerRow, text: string): Promise<boolean> {
  const workRepository = (await workRepositoryNameOf(db, userId)) ?? source.repository;
  const folder = source.consultation?.folder;
  return handoverFindings({ issues: [{ title: "", body: text }], mvv: null }, { workRepository, paths: folder === undefined ? [] : [folder] }).blocked.length > 0;
}

/** 照らしてから、手元の入力の行として残す書き込みを返す。命令の印も問いの ID も付けない */
export async function sessionMessageCreate(deps: LocalDeps, db: Db, machine: MachineRow, request: SessionMessageRequest, clock: Clock): Promise<SessionMessageOutcome> {
  const userId = machine.user_id as Id<"usr">;
  const nowMs = clock.epochMs();
  const source = await readContainer(db, machine.machine_id, request.session_id);
  if (!isMission(source) || source.short_id === undefined) return refused("not_mission");
  const target = await targetOf(db, userId, request.to_short_id);
  if (target === null) return refused("not_found");
  const { container } = target;
  const to = { machine_id: container.machine_id, session_id: container.session_id };
  // 応答が届かず送り直した依頼には、前に残した文を返す。送り先がその後に止まっていても、結果を変えない
  const sent = (await readInputs(db, container.machine_id, nowMs)).find(({ from_session }) => from_session?.session_id === source.session_id && from_session.request_id === request.request_id);
  if (sent !== undefined) return { result: { result: "accepted", input_id: sent.input_id }, to, writes: [] };
  if (container.session_id === source.session_id) return refused("same_session");
  if ((container.name ?? null) !== request.to_name) return refused("name_mismatch");
  if (container.state !== "running") return refused("not_running");
  const conversation = conversationOf(container, await readSessions(db, container.machine_id as Id<"mch">), nowMs);
  if (conversation === null) return refused("no_organizer");
  if (await refusesConsultation(deps, { db }, { machine: target.machine, session: conversation })) return refused("repository_not_private");
  if (await isBlockedText(db, userId, source, request.text)) return refused("text_blocked");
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
async function shownTarget(db: Db, userId: Id<"usr">, container: SessionContainerRow | undefined): Promise<{ readonly short_id: number; readonly name: string | null } | null> {
  if (container?.short_id === undefined || (await seatOf(db, container.team_id as Id<"team">, userId)) === null) return null;
  return { short_id: container.short_id, name: container.name ?? null };
}

/** 送り元のセッション 1 つから送った文と状態を、送った順に返す。文は送り先のマシンの入力の行だけが持つので、持ち主のマシンの行から引く。本人のログインでなければ空 */
export const sessionMessagesListHandler: Handler = async (raw, ctx) => {
  const own = ctx.principal.kind === "human" ? await ownSession(ctx, raw as { readonly machine_id: string; readonly session_id: string }) : null;
  if (own === null) return EMPTY_LIST;
  const userId = own.machine.user_id as Id<"usr">;
  const machines = await readOwnerMachines(ctx.db, userId);
  const sent = await Promise.all(
    machines.map(async ({ machine_id }) => {
      const rows = (await readInputs(ctx.db, machine_id, ctx.clock.epochMs())).filter(({ from_session }) => from_session?.session_id === own.sessionId);
      if (rows.length === 0) return [];
      const containers = await readContainers(ctx.db, machine_id);
      return await Promise.all(
        rows.map(async ({ container_id, session_id, input_id, answers, state, failure, created_at }) => ({
          machine_id,
          container_id,
          session_id,
          input_id,
          to: await shownTarget(ctx.db, userId, containers.find((container) => container.session_id === container_id)),
          text: answers.join("\n"),
          state,
          ...(failure === undefined ? {} : { failure }),
          created_at,
        })),
      );
    }),
  );
  const items = sent.flat().sort((a, b) => a.created_at.localeCompare(b.created_at) || a.input_id.localeCompare(b.input_id));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};
