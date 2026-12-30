import type { InputResult } from "@nd-factory/contracts/machine-endpoint";
import { heldInput, isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { isNoReplyNotice } from "@nd-factory/contracts/triage";
import { keyOf } from "../conversations.ts";
import { type ClosedStep, type Conversation, isConversationMessage } from "../messages.ts";
import type { RelayedSessions } from "../relay-switch.ts";
import type { SessionNotice } from "../sessions.ts";
import { terminalRoleOf } from "../terminal.ts";
import type { InputMessagesDeps } from "./input-messages.ts";
import type { RunBase } from "./base.ts";
import { conversationOf } from "./received-inputs.ts";

// 文を受け取れない会話を起こし、起こせない間の文の扱い（待たせる理由・渡せなかった理由）を決める（docs/nd-factory/detail/machine-messages.md の「文を受け取れない会話」）。
// 文を渡すのは input-messages.ts で、ここは文の中身を扱わない

/** 起こす行を打ってから、会話が動き出すのを待つ長さ */
const RESPONSE_WAIT_MS = 60_000;
/** 端末の入力欄を見分けられないまま、文を待たせる長さ */
const UNREADABLE_WAIT_MS = 600_000;
/** 役の端末が無いのを続けて見たら、Claude Code が終わったとみなす長さ。中継を起こし直す間の、端末の無いわずかな間と取り違えない */
const ENDED_CONFIRM_MS = 10_000;
/** 会話を見直す間隔。打った直後は、動き出すのを早く見つける */
const LOOK_MS = 5_000;
const WOKEN_LOOK_MS = 1_000;

/** 起こしている会話 1 つの様子（メモリ）。文がもう待っていないか、会話が文を受け取れるようになれば捨てる */
type Wake = {
  /** 会話のプロセス。替わったら、下の時刻を数え直す */
  pid: number | undefined;
  wokenAt?: number | undefined;
  unreadableSince?: number | undefined;
  endedSince?: number | undefined;
  nextAtMs: number;
  step: ClosedStep;
  /** 診断のログに残した、待っている理由 */
  readonly logged: Set<string>;
};
type HeldReason = NonNullable<InputResult["held"]>["reason"];

const held = (reason: HeldReason): ClosedStep => ({ held: heldInput(reason) as NonNullable<InputResult["held"]> });
const WAKING = held("conversation_waking");
/** 待たせる理由を nd ランタイムからは言えない（セッションの停止と一時停止は、API とフロントが状態から出す） */
const QUIET: ClosedStep = {};

export type InputWakesDeps = Pick<InputMessagesDeps, "received" | "readings" | "notices" | "isRefused"> & {
  readonly relayed: Pick<RelayedSessions, "view">;
  readonly jobs: Pick<SessionJobs, "wake_conversation">;
};

export function createInputWakes({ log, now }: RunBase, { received, relayed, readings, notices, jobs, isRefused }: InputWakesDeps) {
  const wakes = new Map<string, Wake>();

  const stateOf = ({ container_id, session_id }: Conversation) => readings.messageStates.find((s) => s.container_id === container_id && s.session_id === session_id);
  /** 文が待っているのに、受け取れない会話。もう hook が受け取った文と、返事の要らない知らせのためには起こさない */
  const closedTargets = (): Map<string, Conversation> => {
    const { currentOf } = relayed.view();
    const waiting = received.list.filter((input) => isConversationMessage(input) && !isNoReplyNotice(input) && !isRefused(input) && !readings.messageStates.some((s) => s.container_id === input.container_id && s.handed === input.input_id));
    const targets = waiting.map(({ container_id, ...input }): Conversation => ({ container_id, session_id: currentOf({ container_id, session_id: input.session_id }) }));
    return new Map(targets.filter((target) => (stateOf(target)?.phase ?? "closed") === "closed").map((target) => [keyOf(target.container_id, target.session_id), target]));
  };

  const endedStep = (wake: Wake): ClosedStep => {
    wake.endedSince ??= now();
    return now() - wake.endedSince < ENDED_CONFIRM_MS ? QUIET : held("session_stopped");
  };
  const unreadableStep = (wake: Wake): ClosedStep => {
    wake.unreadableSince ??= now();
    return now() - wake.unreadableSince < UNREADABLE_WAIT_MS ? WAKING : { cause: "terminal_unreadable" };
  };
  /** 起きた会話へ、次に読み直すのを待たずに渡し始める。文を置くときに、もう一度印を確かめる */
  const noteAwake = (target: Conversation): void => {
    const { message = null, handed = null } = stateOf(target) ?? {};
    readings.messageStates = [...readings.messageStates.filter((s) => s.container_id !== target.container_id || s.session_id !== target.session_id), { container_id: target.container_id, session_id: target.session_id, phase: "busy", message, handed }];
  };
  /** 会話を起こす手順を 1 つ進める */
  const wakeOne = async (target: Conversation, notice: SessionNotice, wake: Wake): Promise<ClosedStep> => {
    const role = terminalRoleOf(notice.role);
    const action = wake.wokenAt === undefined ? "wake" : now() - wake.wokenAt < RESPONSE_WAIT_MS ? "look" : "clear";
    const result = await jobs.wake_conversation({ ...conversationOf(notice), role, action });
    if (result !== "unreadable") wake.unreadableSince = undefined;
    if (result !== "ended") wake.endedSince = undefined;
    switch (result) {
      case "woken":
        wake.wokenAt = now();
        log("conversation_woken", { session_id: target.container_id, conversation_id: target.session_id });
        return WAKING;
      case "awake":
        noteAwake(target);
        return WAKING;
      case "waiting":
        return action === "clear" ? { cause: "wake_no_response" } : WAKING;
      case "unreadable":
        return action === "clear" ? { cause: "wake_no_response" } : unreadableStep(wake);
      case "working":
      case "gone":
        return WAKING;
      case "draft":
        return held("terminal_draft");
      case "choice":
        return held("terminal_choice");
      case "elsewhere":
        return { cause: "no_terminal" };
      case "ended":
        return role === "organizer" ? endedStep(wake) : { cause: "no_terminal" };
    }
  };
  /** 会話のプロセスがもう無い。オーガナイザーの端末で別の会話が動いていれば渡す先が無く、端末だけがあれば、中継が始める続きの会話を待つ */
  const absentStep = async (containerId: string, organizers: readonly SessionNotice[], wake: Wake): Promise<ClosedStep> => {
    // 止まっているコンテナの端末は見に行かない
    if (organizers.length === 0 && readings.placeSeen.get(containerId)?.state !== "running") return QUIET;
    const look = async (process: SessionNotice["process"], conversation_id: string) => await jobs.wake_conversation({ session_id: containerId, conversation_id, process: process ?? null, role: "organizer", action: "look" });
    const found = new Set(await Promise.all(organizers.map(async (other) => (other.process === undefined ? "waiting" : await look(other.process, other.sessionId)))));
    if (found.has("waiting") || found.has("awake")) return { cause: "conversation_replaced" };
    const terminal = organizers.length === 0 ? await look(undefined, containerId) : found.has("ended") ? "ended" : "gone";
    if (terminal === "ended") return endedStep(wake);
    wake.endedSince = undefined;
    // コンテナが止まった直後は読めない
    return terminal === "unreadable" ? QUIET : WAKING;
  };
  const nextStep = async (target: Conversation, wake: Wake): Promise<ClosedStep> => {
    const { container_id, session_id } = target;
    if (readings.pausedPlaces.has(container_id)) return QUIET;
    const { switching, resting } = relayed.view();
    const here = readings.reportedAll().filter((one) => one.containerId === container_id && !notices.isGone(one));
    const notice = here.find((one) => one.sessionId === session_id);
    const organizers = here.filter((one) => one !== notice && one.role === "organizer");
    if (wake.pid !== notice?.process?.pid) Object.assign(wake, { pid: notice?.process?.pid, wokenAt: undefined, unreadableSince: undefined });
    if (!isSessionContainer(container_id)) {
      if (switching(target)) return WAKING;
      return { cause: notice === undefined && organizers.length > 0 ? "conversation_replaced" : "no_terminal" };
    }
    if (notice === undefined && resting(container_id)) return await absentStep(container_id, [], wake);
    if (switching(target)) return WAKING;
    if (notice === undefined) return await absentStep(container_id, organizers, wake);
    if (notice.process === undefined) return { cause: "no_terminal" };
    // 同じ Claude Code で、後から別の会話が始まっている（端末での /clear など）。打つと、違う会話を起こす
    if (here.some((one) => one !== notice && one.process?.pid === notice.process?.pid && one.startedAt > notice.startedAt)) return { cause: "conversation_replaced" };
    return await wakeOne(target, notice, wake);
  };

  return {
    /** 文が待っている会話のうち、受け取れないものを 1 つずつ見て、起こす */
    run: async (): Promise<void> => {
      if (!readings.collectorOk) return;
      const targets = closedTargets();
      for (const key of wakes.keys()) if (!targets.has(key)) wakes.delete(key);
      for (const [key, target] of targets) {
        const wake = wakes.get(key) ?? { pid: undefined, nextAtMs: Number.NEGATIVE_INFINITY, step: QUIET, logged: new Set<string>() };
        wakes.set(key, wake);
        if (now() < wake.nextAtMs) continue;
        wake.step = await nextStep(target, wake);
        wake.nextAtMs = now() + (wake.wokenAt === undefined ? LOOK_MS : WOKEN_LOOK_MS);
        const reason = wake.step.cause === undefined ? wake.step.held?.reason : undefined;
        if (reason === undefined || wake.wokenAt !== undefined || wake.logged.has(reason)) continue;
        wake.logged.add(reason);
        log("conversation_wake_held", { session_id: target.container_id, conversation_id: target.session_id, reason });
      }
    },
    /** 次に会話を見直す時刻。起こしている会話が無ければ無限の先 */
    nextAtMs: (): number => (readings.collectorOk ? Math.min(...[...wakes.values()].map((wake) => wake.nextAtMs)) : Number.POSITIVE_INFINITY),
    stepOf: ({ container_id, session_id }: Conversation): ClosedStep => wakes.get(keyOf(container_id, session_id))?.step ?? QUIET,
  };
}
