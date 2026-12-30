import type { InputResult, MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { commandLineOf, type ParsedCommand, parseBuiltinCommand } from "@nd-factory/contracts/session-commands";
import { keyOf } from "../conversations.ts";
import type { RelayedSessions } from "../relay-switch.ts";
import { type CommandSituation, commandStep, HELD_BY_DRAFT, type TypedCommand } from "../session-commands.ts";
import type { SessionNotice } from "../sessions.ts";
import type { RunBase } from "./base.ts";
import type { HeldReports } from "./input-holds.ts";
import type { Notices } from "./notices.ts";
import type { Readings } from "./readings.ts";
import { type Cancelled, conversationOf, placeOf, type ReceivedInputs } from "./received-inputs.ts";

// 許す命令の入力を、セッションのコンテナの端末へ打ち込む（docs/nd-factory/detail/machine-inputs.md の「端末へ打ち込む決まり」）

export type InputCommandsDeps = {
  readonly received: ReceivedInputs;
  readonly relayed: RelayedSessions;
  readonly readings: Readings;
  readonly notices: Notices;
  readonly holds: HeldReports;
  readonly jobs: Pick<SessionJobs, "command_terminal" | "type_command">;
};

export function createInputCommands({ log, now, status }: RunBase, { received, relayed, readings, notices, holds, jobs }: InputCommandsDeps) {
  /** 許す命令の入力（入力の ID ごと。メモリ）。この nd ランタイムが claimed を記したもの・打った会話と命令・まだ返していない結果 */
  const claimed = new Set<string>();
  const typedCommands = new Map<string, TypedCommand & { readonly sessionId: string }>();
  const reports = new Map<string, InputResult>();

  const report = (input_id: string, result: Omit<InputResult, "input_id">): void => void reports.set(input_id, { input_id, ...result });
  /** 命令の入力を打つ先の会話の、端末の様子。渡す先の会話が無ければ gone。切り替えの途中・停止の間・作業の途中・選択肢を出している間は待つ */
  const terminalOf = async (notice: SessionNotice | undefined, awaited: boolean): Promise<CommandSituation["terminal"]> => {
    if (status.paused || !readings.collectorOk) return "wait";
    if (notice === undefined) return awaited ? "wait" : "gone";
    if (notice.role !== "organizer" || !isSessionContainer(notice.containerId) || notice.process === undefined) return "gone";
    if (notice.working === true || notices.waiting("organizer").has(notice.containerId)) return "wait";
    return await jobs.command_terminal({ session_id: notice.containerId });
  };
  /** claimed を記した命令を、もう一度端末を見てから 1 度だけ打つ。打てなければ渡す前に戻す */
  const typeClaimed = async (input: MachineInput, parsed: ParsedCommand, notice: SessionNotice | undefined): Promise<void> => {
    claimed.delete(input.input_id);
    const again = await terminalOf(notice, false);
    if (again === "draft") {
      log("command_not_typed", { ...placeOf(input), reason: again });
      return report(input.input_id, HELD_BY_DRAFT);
    }
    if (notice === undefined || again === "gone") return report(input.input_id, { state: "failed", failure: "not_delivered" });
    const result = again === "ready" ? await jobs.type_command({ ...conversationOf(notice), line: commandLineOf(parsed) }) : "busy";
    if (result === "typed" || result === "half") typedCommands.set(input.input_id, { command: parsed.command, at: now(), sessionId: notice.sessionId });
    if (result === "typed") return;
    report(input.input_id, result === "half" ? { state: "failed", failure: "unconfirmed" } : { state: "pending" });
    log("command_not_typed", { ...placeOf(input), reason: result });
  };

  return {
    /** 受け取った許す命令を、端末へ打ち込む。結果は次に返す */
    type: async (): Promise<void> => {
      const view = relayed.view();
      // 返していない結果のある入力は、返すまで次へ進めない
      for (const input of received.list.filter((i) => i.command === true && (reports.get(i.input_id)?.state ?? i.state) === i.state)) {
        // 受けた文をそのまま打たず、許す命令の形に読めたものだけを組み直して打つ
        const parsed = input.answers.length === 1 ? parseBuiltinCommand(input.answers[0] ?? "") : null;
        if (parsed === null) {
          report(input.input_id, { state: "failed", failure: "not_delivered" });
          continue;
        }
        const typed = typedCommands.get(input.input_id);
        const target = { ...input, session_id: typed?.sessionId ?? view.currentOf(input) };
        const notice = readings.reportedAll().find((n) => n.containerId === target.container_id && n.sessionId === target.session_id && !notices.isGone(n));
        const step = commandStep(input, {
          terminal: input.state === "pending" ? await terminalOf(notice, view.awaited(target)) : "wait",
          claimed: claimed.has(input.input_id),
          typed,
          compactedAt: readings.compactedAt.get(keyOf(target.container_id, target.session_id)),
          clearedAt: notices.organizerStartedAfter(target.container_id, target.session_id),
          now: now(),
        });
        if (step.kind === "report") {
          report(input.input_id, step.result);
          if (step.result.state === "claimed") claimed.add(input.input_id);
        } else if (step.kind === "type") await typeClaimed(input, parsed, notice);
        // 書きかけは消えたが、応答の途中などでまだ待つ。前に知らせた理由を消す
        else if (input.state === "pending") report(input.input_id, { state: "pending" });
      }
    },
    /** 命令の結果。サーバーの今の値と同じなら返さない（claimed か、待たせている理由を記せた後） */
    results: (): InputResult[] =>
      received.list.flatMap((input) => {
        const result = reports.get(input.input_id);
        return result === undefined || !holds.isNews(input, result) ? [] : [result];
      }),
    /** 応答の停止 `stop` が添えた命令を、打つ前なら外す */
    cancel: ({ input_id, state }: MachineInput, stop: MachineInput): Cancelled => {
      if (state === "claimed" && !claimed.has(input_id)) return { handedTo: typedCommands.get(input_id)?.sessionId ?? stop.session_id };
      claimed.delete(input_id);
      report(input_id, { state: "withdrawn" });
      return "withdrawn";
    },
    /** 結果を返し終えた命令を片付ける */
    forget: (inputId: string): void => {
      claimed.delete(inputId);
      typedCommands.delete(inputId);
      reports.delete(inputId);
    },
  };
}
