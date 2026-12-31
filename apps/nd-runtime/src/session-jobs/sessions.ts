import type { AreaJobs, SessionJobParams } from "@nd-factory/contracts/runtime-channel";
import { readRelay, retractAsk, writeRelayFile, writeRelayResult, writeTriageOutcome, type TriageOutcome } from "../approval-triages.ts";
import { approvalsStatusPath } from "../approvals-status.ts";
import { readBrowserApproval } from "../browser-approval.ts";
import { RELAY_ROOT } from "../collect.ts";
import type { CommandRunner } from "../command.ts";
import { answerSupervisor, ndfTakesAnswers, OUTPUT_BROKEN, readRunApprovals, readSupervisorApprovals, runNdfCommand } from "../ndf-runs.ts";
import { followSwitches } from "../relay-switch.ts";
import { cloneFor, clonePathsFor, type OpenIssues, readSessionApprovals, type SessionPlace } from "../session-approvals.ts";
import { answerAsk, readAsks } from "../session-asks.ts";
import { statusRunner } from "../session-status.ts";
import type { SessionNotice } from "../sessions.ts";
import { commandTerminal, interruptResponse, settleTerminal, terminalAwaitsChoice, typeCommand, wakeConversation } from "../terminal.ts";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// セッションの範囲の仕事。承認と依頼の読み取り・答えの受け渡し・端末の見分け（docs/nd-factory/runtime-split.md の「3 で作った形」）

type Jobs = AreaJobs<"sessions">;
type FindAnswer = Jobs["find_answer"];
type Conversation = Pick<SessionJobParams<"interrupt_response">, "session_id" | "conversation_id" | "process">;

const noticeOf = ({ session_id, conversation_id, process }: Conversation): Pick<SessionNotice, "containerId" | "sessionId" | "process"> => ({
  containerId: session_id,
  sessionId: conversation_id,
  ...(process === null ? {} : { process }),
});

export function createJobs({ runnerOf, sharedRunnerOf, signal }: SessionJobsDeps): Jobs {
  const placeOf = (sessionId: string): SessionPlace => ({ container_id: sessionId, run: (command) => runnerOf(sessionId, command) });
  /** 質問の Issue のうち、開いていると読めたもの（メモリ）。閉じた Issue の質問は取り下げる */
  const openAskIssues: OpenIssues = new Map();

  /**
   * 今待っているものと、それを待つクローン。`ndf run` が待つ Issue を先にすべてのクローンで見て、無ければスーパーバイザーが待つものを見る。
   * リリース（issue が null）はスーパーバイザーだけが待つ
   */
  const findRun = async ({ issue, digest }: SessionJobParams<"find_answer">["answer"], ndf: CommandRunner, paths: readonly string[]): ReturnType<FindAnswer> => {
    const isAnswered = (a: { readonly issue: number | null; readonly digest: string }): boolean => a.issue === issue && a.digest === digest;
    for (const readWaits of issue === null ? [readSupervisorApprovals] : [readRunApprovals, readSupervisorApprovals]) {
      const reads = await Promise.all(paths.map(async (path) => ({ path, waits: await readWaits(ndf, path, signal) })));
      for (const { path, waits } of reads) {
        const held = waits?.find(isAnswered);
        if (held !== undefined) return { state: "found", path, held };
      }
      if (reads.some(({ waits }) => waits === null)) return { state: "unread" };
    }
    return { state: "gone" };
  };
  const findAsk = async (digest: string, ndf: CommandRunner, path: string): ReturnType<FindAnswer> => {
    const asks = await readAsks(ndf, path, signal);
    if (asks === null || asks === OUTPUT_BROKEN) return { state: "unread" };
    const held = asks.waiting.find((a) => a.digest === digest);
    return held === undefined ? { state: "gone" } : { state: "found", path, held };
  };

  return {
    read_approvals: async ({ session_ids, now }) => {
      const places = session_ids.map((id) => ({ ...placeOf(id), status: statusRunner({ sharedRunnerOf }, id, { startedFor: now, masked: false }) }));
      return await readSessionApprovals(places, signal, openAskIssues, now);
    },
    read_relay: async ({ session_id }) => {
      const { requests, mark } = await readRelay(placeOf(session_id), signal);
      return { requests: [...requests].map(([dirName, items]) => [dirName, [...items]]), mark };
    },
    write_triage_outcome: async ({ session_id, request_id, outcome }) => await writeTriageOutcome(placeOf(session_id), request_id, outcome as TriageOutcome, signal),
    write_approvals_status: async ({ session_id, approvals }) => await writeRelayFile(placeOf(session_id), approvalsStatusPath(`${RELAY_ROOT}/${session_id}`), JSON.stringify(approvals), signal),
    write_relay_result: async ({ session_id, dir, request_id, outcome }) => await writeRelayResult(placeOf(session_id), dir, request_id, outcome, signal),
    retract_ask: async ({ session_id, repository, question_id, reason }) => {
      const place = placeOf(session_id);
      const clone = await cloneFor(place, repository, signal);
      return clone === null ? "質問を出したリポジトリのクローンが見つからない" : await retractAsk(place, clone.path, question_id, reason, signal);
    },
    find_answer: async ({ answer, check }) => {
      const place = placeOf(answer.container_id);
      const ndf = runnerOf(answer.container_id, "ndf");
      if (answer.kind === "approval") {
        const { paths, complete } = await clonePathsFor(place, answer.repository, signal);
        const found = paths.length === 0 ? { state: "no_clone" as const } : await findRun(answer, ndf, paths);
        // 見ていないクローンがあり得る間は、もう待っていないとも、クローンが無いとも言わない
        return found.state === "found" || complete ? found : { state: "unread" };
      }
      const clone = await cloneFor(place, answer.repository, signal);
      if (clone === null) return { state: "no_clone" };
      const { path } = clone;
      return check ? await findAsk(answer.digest, ndf, path) : { state: "found", path, held: null };
    },
    takes_answers: async ({ session_id }) => await ndfTakesAnswers(runnerOf(session_id, "ndf"), signal),
    give_answer: async ({ answer, path, held }) => {
      const ndf = runnerOf(answer.container_id, "ndf");
      if (answer.kind === "ask") return await answerAsk(ndf, path, answer, signal);
      if (held !== null && "reply" in held) return await answerSupervisor(ndf, path, held, answer, signal);
      const issue = answer.issue ?? 0;
      return await runNdfCommand(ndf, path, answer.word === "approved" ? { kind: "approve", issue } : { kind: "reject", issue, reason: answer.reason ?? "" }, signal);
    },
    settle_terminal: async ({ session_id, role }) => await settleTerminal(runnerOf(session_id, "tmux"), role),
    terminal_awaits_choice: async ({ session_id, role }) => await terminalAwaitsChoice(runnerOf(session_id, "tmux"), role),
    command_terminal: async ({ session_id }) => await commandTerminal(runnerOf(session_id, "tmux")),
    type_command: async ({ line, ...conversation }) => await typeCommand(runnerOf(conversation.session_id, "sh"), noticeOf(conversation), line),
    wake_conversation: async ({ role, action, ...conversation }) => await wakeConversation(runnerOf(conversation.session_id, "sh"), noticeOf(conversation), role, action),
    interrupt_response: async ({ starting, ...conversation }) => await interruptResponse(runnerOf(conversation.session_id, "sh"), noticeOf(conversation), starting),
    browser_approval: async ({ session_id, now }) => await readBrowserApproval(runnerOf(session_id, "sh"), now),
    follow_switches: async (params) => followSwitches(params),
  };
}

export const UNKNOWN_RESULTS: UnknownResults<"sessions"> = {
  give_answer: { state: "unknown", text: null },
  type_command: "half",
  wake_conversation: "unreadable",
  interrupt_response: null,
};
