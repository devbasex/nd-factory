import type { SessionMessageRefusal, SessionMessageRequest, SessionMessageResponse, SessionMessageStatus, SessionMessageStatusRequest } from "@nd-factory/contracts/machine-endpoint";
import { isPausedContainer, localInputCodec, type LocalInputRow, type MachineRow, type SessionContainerRow, shortSessionId } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import type { Clock } from "@nd-factory/core/clock";
import { marksOf } from "@nd-factory/core/change-marks";
import { type MarkChange, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { readOwnerMachines } from "../machines/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { readContainers } from "./consultations.ts";
import { isMissionRow, readContainer } from "./containers.ts";
import { expiryOf, heldOf, INPUT_TTL_SECONDS, PAUSED_INPUT_TTL_SECONDS } from "./held-inputs.ts";
import { moveTo, ownerMachine, patchInput, readExpiredSessionMessages, readInputs } from "./inputs.ts";
import { type AskAudit, askConversationWrites, talkOf } from "./queue-asks.ts";
import { isMovedAway, readInput, readSessions } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";

// セッションのオーガナイザーが、同じ持ち主の別のセッションのオーガナイザーへ文を送る。送り元か送り先のどちらかはミッションのセッションである（docs/nd-factory/detail/session-messages.md）。
// 送り元を信じず、持ち主・送り元と送り先の種類・送り先の番号と名前と状態をここで照らす（I48）。自分では書かず、書き込みを返す

/** 送った結果。to は文を残した送り先で、残さなければ null */
export type SessionMessageOutcome = { readonly result: SessionMessageResponse["result"]; readonly to: Pick<SessionContainerRow, "machine_id" | "session_id"> | null; readonly writes: readonly TransactItem[] };

const refused = (reason: SessionMessageRefusal): SessionMessageOutcome => ({ result: { result: "refused", reason }, to: null, writes: [] });

/** 持ち主のマシンの中の、条件に合うセッション。移動済みの行と、移す準備中の元の行は除く。ほかの人の行は読まない */
async function ownedSession(db: Db, userId: Id<"usr">, matches: (container: SessionContainerRow) => boolean): Promise<SessionContainerRow | null> {
  const machines = await readOwnerMachines(db, userId);
  const owned = await Promise.all(machines.map((machine) => readContainers(db, machine.machine_id)));
  return owned.flat().find((container) => matches(container) && !isMovedAway(container) && container.moving_to === undefined) ?? null;
}

/** 持ち主のマシンの中の、この番号のセッション。無いか、持ち主の席が無いチームのものなら null */
async function targetOf(db: Db, userId: Id<"usr">, shortId: number): Promise<SessionContainerRow | null> {
  const target = await ownedSession(db, userId, (container) => container.short_id === shortId);
  return target === null || (await seatOf(db, target.team_id as Id<"team">, userId)) === null ? null : target;
}

/**
 * 照らしてから、手元の入力の行として残す書き込みを返す。命令の印も問いの ID も付けない。
 * 送り先が止まっていても断らず、始めもしない。文は渡す前のまま待ち、再開した会話へ渡る（machine-messages.md の「切り替えと停止の間の文」）
 */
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
  // 削除の途中のセッションは、もう戻らない
  if (container.state === "deleting") return refused("not_running");
  const conversation = talkOf(container, await readSessions(db, container.machine_id as Id<"mch">), nowMs);
  if (conversation === null) return refused("no_organizer");
  const input_id = newId("inp", clock);
  const from_session = { session_id: source.session_id, short_id: source.short_id, request_id: request.request_id };
  const row = rowToCreate(localInputCodec, {
    version: 1,
    machine_id: container.machine_id,
    input_id,
    container_id: conversation.container_id,
    session_id: conversation.session_id,
    question_id: null,
    answers: [request.text],
    origin: "session_message",
    from_session,
    state: "pending",
    created_at: clock.iso(),
    ...expiryOf({ question_id: null, from_session }, nowMs, isPausedContainer(container) ? PAUSED_INPUT_TTL_SECONDS : INPUT_TTL_SECONDS),
  });
  // 文の行は送り先のセッションにあるので、送り元の会話の「送った文」が気づけるよう、送り元の変化の印も進める
  const marks: MarkChange[] = [...marksOf("local_input", { machine_id: container.machine_id, container_id: conversation.container_id }), { machine_id: machine.machine_id, container_id: source.session_id, session: ["inputs"] }];
  return { result: { result: "accepted", input_id }, to, writes: [{ ...putIfAbsent({ table: "local", item: row, onConflict: "fail" }), marks }] };
}

/** 送り先のセッションの今の番号と名前。消えたか、持ち主の席が無いチームのものなら null */
async function shownTarget(db: Db, userId: Id<"usr">, container: SessionContainerRow | null): Promise<{ readonly short_id: number; readonly name: string | null } | null> {
  if (container?.short_id === undefined || (await seatOf(db, container.team_id as Id<"team">, userId)) === null) return null;
  return { short_id: container.short_id, name: container.name ?? null };
}

// もう変わらない状態
const SETTLED_STATES: ReadonlySet<LocalInputRow["state"]> = new Set(["delivered", "withdrawn"]);

/** 知らせの文。送り直してよいかは、届いていないと確かかで分ける。理由の無い結果（前の版の nd ランタイム）は、確かめられないとみなす */
const failureText = ({ failure, cause, from_session, created_at }: LocalInputRow, to: number | null): string => {
  const sent = `${to === null ? "見られなくなったセッション" : shortSessionId(to)} へ送った指示（ID: ${from_session?.request_id}、${created_at} に送信）`;
  return failure === "not_delivered"
    ? `${sent}は${cause === "wait_expired" ? "、渡す期限を過ぎても" : ""}渡せませんでした。送り先に届いていないので、送り直してよいです。`
    : `${sent}が渡ったか分かりません。送り直すと二度渡るおそれがあるので、送り先に届いていないと確かめてから送り直してください。`;
};

/** 渡せなかったか、渡ったか分からない文のうち、別のセッションから送ったものを、送り元の会話へ知らせる書き込みと、起こすマシン。
 * 文を failed へ移す書き込みと同じトランザクションで書くので、文ごとに 1 回だけになる。知らせは送り元を持たないので、渡らなくても次の知らせを作らない。
 * 止まっている送り元には、再開した会話で渡る。送り元のセッションか会話がもう無ければ、知らせない */
export async function sessionMessageFailedWrites(db: Db, userId: Id<"usr">, failed: readonly LocalInputRow[], clock: Clock, audit: AskAudit): Promise<{ readonly writes: readonly TransactItem[]; readonly machineIds: readonly string[] }> {
  const notices = await Promise.all(
    failed.map(async (row) => {
      const sender = row.from_session;
      const source = sender === undefined ? null : await ownedSession(db, userId, ({ session_id }) => session_id === sender.session_id);
      if (source === null) return [];
      const machineId = source.machine_id as Id<"mch">;
      const conversation = talkOf(source, await readSessions(db, machineId), clock.epochMs());
      if (conversation === null) return [];
      const to = await shownTarget(db, userId, await readContainer(db, row.machine_id, row.container_id));
      return [{ machineId, writes: askConversationWrites({ machineId, conversation, text: failureText(row, to?.short_id ?? null), origin: "session_message_failed", clock, audit }) }];
    }),
  );
  return { writes: notices.flat().flatMap(({ writes }) => writes), machineIds: [...new Set(notices.flat().map(({ machineId }) => machineId))] };
}

// 渡す期限を過ぎた文を探す間隔。持ち主のすべてのマシンの入力を読むので、ハートビートのたびには探さない
const EXPIRY_CHECK_MS = 10 * 60_000;

/**
 * 渡す期限を過ぎた文を「渡せなかった」に移し、送り元の会話へ知らせて、そのマシンを起こす。
 * 送り先の PC がつながっていなくても届くよう、持ち主のどのマシンのハートビートでも、持ち主のすべてのマシンの文を見る。
 * 前のハートビートから間隔の区切りをまたいだときだけ探す。行の版を条件に 1 文ずつ書くので、並んでも知らせは 1 回になる。外れた文は、次の区切りで見直す
 */
export async function expireSessionMessages(db: Db, userId: Id<"usr">, previousBeatAt: string | null | undefined, clock: Clock, audit: AskAudit, wake: (machineId: string) => Promise<unknown>): Promise<void> {
  const nowMs = clock.epochMs();
  const slotOf = (ms: number): number => Math.floor(ms / EXPIRY_CHECK_MS);
  if (previousBeatAt != null && slotOf(Date.parse(previousBeatAt)) === slotOf(nowMs)) return;
  const machines = await readOwnerMachines(db, userId, false);
  const expired = (await Promise.all(machines.map(({ machine_id }) => readExpiredSessionMessages(db, machine_id, nowMs)))).flat();
  for (const row of expired) {
    const { writes, machineIds } = await sessionMessageFailedWrites(db, userId, [row], clock, audit);
    if ((await writeAtomically(db, [moveTo(row, row, "fail"), ...writes])).ok) await Promise.all(machineIds.map(wake));
  }
}

/** 渡せなかった文は、送り先で消すと取り下げた状態に移るが、理由は残る。渡ったかもしれない文を取り下げたと返さないよう、理由を先に見る */
const statusOf = ({ state, failure }: LocalInputRow): SessionMessageStatus => {
  if (failure !== undefined) return failure;
  switch (state) {
    case "pending":
    case "claimed":
      return "waiting";
    case "failed":
      return "unconfirmed";
    default:
      return state;
  }
};

/** 要求したマシンのセッションが送った文 1 つが、渡ったか。ほかのセッションが送った文と、無い文は、同じ unknown にする */
export async function sessionMessageStatusOf(db: Db, machine: MachineRow, { session_id, request_id }: SessionMessageStatusRequest, nowMs: number): Promise<SessionMessageStatus> {
  if ((await readContainer(db, machine.machine_id, session_id)) === null) return "unknown";
  const machines = await readOwnerMachines(db, machine.user_id as Id<"usr">);
  const inputs = await Promise.all(machines.map(({ machine_id }) => readInputs(db, machine_id, nowMs)));
  const sent = inputs.flat().find(({ from_session }) => from_session?.session_id === session_id && from_session.request_id === request_id);
  return sent === undefined ? "unknown" : statusOf(sent);
}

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
      const targets = new Map(
        await Promise.all(
          [...new Set(rows.map(({ container_id }) => container_id))].map(async (id) => {
            const container = await readContainer(ctx.db, machine_id, id);
            return [id, { container, shown: await shownTarget(ctx.db, userId, container) }] as const;
          }),
        ),
      );
      return rows.map((row) => {
        const { container_id, session_id, input_id, answers, state, failure, cause, dismissed, created_at } = row;
        const target = targets.get(container_id);
        // 見られなくなったセッションの状態は、待たせている理由からも分からないようにする
        const held = target?.shown == null ? undefined : heldOf(row, target.container);
        return {
          machine_id,
          container_id,
          session_id,
          input_id,
          to: target?.shown ?? null,
          text: answers.join("\n"),
          state,
          ...(failure === undefined ? {} : { failure }),
          ...(cause === undefined ? {} : { cause }),
          ...(held === undefined ? {} : { held }),
          dismissed: dismissed === true,
          created_at,
        };
      });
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
