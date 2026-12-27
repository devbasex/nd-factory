import { SESSION_JOBS, type SessionJobName, type SessionJobParams, type SessionJobResult, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { readRelay, retractAsk, writeTriageOutcome, type TriageOutcome } from "./approval-triages.ts";
import { readBrowserApproval } from "./browser-approval.ts";
import type { CommandRunner } from "./command.ts";
import { answerSupervisor, ndfTakesAnswers, readRunApprovals, readSupervisorApprovals, runNdfCommand } from "./ndf-runs.ts";
import { cloneFor, type OpenIssues, readSessionApprovals, type SessionPlace } from "./session-approvals.ts";
import { answerAsk, readAsks } from "./session-asks.ts";
import type { SessionNotice } from "./sessions.ts";
import { commandTerminal, interruptResponse, settleTerminal, terminalAwaitsChoice, typeCommand } from "./terminal.ts";

// セッションの仕事（docs/nd-factory/runtime-split.md の「3 で作った形」）。セッションの中身を読む仕事と、答えを渡す仕事を、名前と形の決まった頼みにそろえる。
// 同じ実装を、nd ランタイムのコンテナの部分と、コンテナの部分が動かない間の本体が使う。違うのは、コンテナの中でコマンドを打つ実行器だけ

export type SessionJobsDeps = {
  /** セッションのコンテナの中で、コマンドを打つ実行器 */
  readonly runnerOf: (sessionId: string, command: string) => CommandRunner;
  readonly signal?: AbortSignal | undefined;
};

type FindAnswer = SessionJobs["find_answer"];
type Conversation = Pick<SessionJobParams<"interrupt_response">, "session_id" | "conversation_id" | "process">;

const noticeOf = ({ session_id, conversation_id, process }: Conversation): Pick<SessionNotice, "containerId" | "sessionId" | "process"> => ({
  containerId: session_id,
  sessionId: conversation_id,
  ...(process === null ? {} : { process }),
});

export function createSessionJobs({ runnerOf, signal }: SessionJobsDeps): SessionJobs {
  const placeOf = (sessionId: string): SessionPlace => ({ container_id: sessionId, run: (command) => runnerOf(sessionId, command) });
  /** 質問の Issue のうち、開いていると読めたもの（メモリ）。閉じた Issue の質問は取り下げる */
  const openAskIssues: OpenIssues = new Map();

  /** 今待っているもの。`ndf run` が待つ Issue を先に見て、無ければスーパーバイザーが待つものを見る。リリース（issue が null）はスーパーバイザーだけが待つ */
  const findRun = async ({ issue, digest }: SessionJobParams<"find_answer">["answer"], ndf: CommandRunner, path: string): ReturnType<FindAnswer> => {
    const isAnswered = (a: { readonly issue: number | null; readonly digest: string }): boolean => a.issue === issue && a.digest === digest;
    const runs = issue === null ? [] : await readRunApprovals(ndf, path, signal);
    if (runs === null) return { state: "unread" };
    const run = runs.find(isAnswered);
    if (run !== undefined) return { state: "found", path, held: run };
    const asked = await readSupervisorApprovals(ndf, path, signal);
    if (asked === null) return { state: "unread" };
    const held = asked.find(isAnswered);
    return held === undefined ? { state: "gone" } : { state: "found", path, held };
  };
  const findAsk = async (digest: string, ndf: CommandRunner, path: string): ReturnType<FindAnswer> => {
    const asks = await readAsks(ndf, path, signal);
    if (asks === null) return { state: "unread" };
    const held = asks.waiting.find((a) => a.digest === digest);
    return held === undefined ? { state: "gone" } : { state: "found", path, held };
  };

  return {
    read_approvals: async ({ session_ids, now }) => await readSessionApprovals(session_ids.map(placeOf), signal, openAskIssues, now),
    read_relay: async ({ session_id }) => {
      const { requests, mark } = await readRelay(placeOf(session_id), signal);
      return { requests: [...requests].map(([dirName, items]) => [dirName, [...items]]), mark };
    },
    write_triage_outcome: async ({ session_id, request_id, outcome }) => await writeTriageOutcome(placeOf(session_id), request_id, outcome as TriageOutcome, signal),
    retract_ask: async ({ session_id, repository, question_id, reason }) => {
      const place = placeOf(session_id);
      const clone = await cloneFor(place, repository, signal);
      return clone === null ? "質問を出したリポジトリのクローンが見つからない" : await retractAsk(place, clone.path, question_id, reason, signal);
    },
    find_answer: async ({ answer, check }) => {
      const clone = await cloneFor(placeOf(answer.container_id), answer.repository, signal);
      if (clone === null) return { state: "no_clone" };
      const { path } = clone;
      const ndf = runnerOf(answer.container_id, "ndf");
      if (answer.kind === "approval") return await findRun(answer, ndf, path);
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
    interrupt_response: async ({ starting, ...conversation }) => await interruptResponse(runnerOf(conversation.session_id, "sh"), noticeOf(conversation), starting),
    browser_approval: async ({ session_id, now }) => await readBrowserApproval(runnerOf(session_id, "sh"), now),
  };
}

/** 仕事を頼む相手。nd ランタイムのコンテナの通り道（runtime-container.ts） */
export type JobPart = {
  /** 通り道が開いていて、コンテナの部分が仕事を受ける版か */
  works(): boolean;
  /** 仕事を 1 つ頼む。結果の形は確かめてある。答えを受けられなければ投げる */
  work<N extends SessionJobName>(name: N, params: SessionJobParams<N>): Promise<SessionJobResult<N>>;
};

/**
 * もう一度行うと二重に効きうる仕事の、行えたかが分からないときの結果。頼んだ後に答えを受けられなくても、本体の中の実装でやり直さない。
 * ここに無い仕事は、読むだけか、くり返しても同じ結果になるので、やり直す
 */
const UNKNOWN_RESULTS: { readonly [N in SessionJobName]?: SessionJobResult<N> } = {
  give_answer: { state: "unknown", text: null },
  type_command: "half",
  interrupt_response: null,
};

/** 通り道が開いている間はコンテナの部分に頼み、開いていないか答えを受けられなければ、本体の中の実装（`local`）で行う */
export function delegateJobs(part: JobPart, local: SessionJobs): SessionJobs {
  const delegate = <N extends SessionJobName>(name: N) => async (params: SessionJobParams<N>): Promise<SessionJobResult<N>> => {
    if (part.works()) {
      try {
        return await part.work(name, params);
      } catch {
        // 失敗は通り道の側が記録し、数える
        const unknown = UNKNOWN_RESULTS[name];
        if (unknown !== undefined) return unknown as SessionJobResult<N>;
      }
    }
    return await local[name](params);
  };
  return Object.fromEntries((Object.keys(SESSION_JOBS) as SessionJobName[]).map((name) => [name, delegate(name)])) as unknown as SessionJobs;
}
