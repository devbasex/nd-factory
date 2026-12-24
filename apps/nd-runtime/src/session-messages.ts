import { join } from "node:path";
import { parseArgs } from "node:util";
import { type SessionMessageRefusal, sessionMessageRefusal, type SessionMessageRequest, sessionMessageRequest, type SessionMessageResponse } from "@nd-factory/contracts/machine-endpoint";
import { INPUT_ANSWER_MAX, parseShortSessionId, shortSessionId } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { readRelayRequests, relayAndWait, type RelayWait, writeRelayResult } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";
import type { SessionPlace } from "./session-approvals.ts";

// 別のセッションへ指示を送る（docs/nd-factory/detail/session-messages.md）。ミッションのセッションの中の `nd-session-message` が、nd-approvals の返しと同じく
// 共有の場所（`/nd-relay/<コンテナ>/session-messages/`）へ依頼を書き、nd ランタイムが API へ送って結果を書き戻す。
// 送ってよいかは API が照らす。送り元のセッションは依頼に書かせず、依頼を読んだコンテナから nd ランタイムが決める

const MESSAGES_DIR = "session-messages";

const requestFile = sessionMessageRequest.omit({ session_id: true });

/** 結果のファイル。refused は API が断った、failed は API が要求を受けなかった */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("accepted") }),
  z.strictObject({ result: z.literal("refused"), reason: sessionMessageRefusal }),
  z.strictObject({ result: z.literal("failed"), status: z.int() }),
]);
export type SessionMessageOutcome = z.infer<typeof resultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-session-message S<番号> --name <名前> <<'EOF'
  <送る文>
  EOF
      標準入力の文（${INPUT_ANSWER_MAX} 字まで）を、短いセッション ID で指したセッションのオーガナイザーへ送る。<名前> は送り先の今の名前で、違えば送らない。
      名前の無いセッションへは、--name の代わりに --no-name を付ける
使えるのはミッションのセッションだけです。利用者がこの会話で頼んだときだけ送ってください`;

const REFUSAL_TEXTS: Readonly<Record<SessionMessageRefusal, string>> = {
  not_mission: "このセッションは、動いているミッションのセッションではないので、別のセッションへ送れません",
  not_found: "その番号のセッションは見つかりません",
  same_session: "このセッション自身へは送れません",
  name_mismatch: "送り先の今の名前が、指定した名前と違います。どのセッションへ送るかを利用者に確かめてください",
  not_running: "送り先のセッションは動いていません。始めずに止めました。始めるかは利用者が決めます",
  no_organizer: "送り先のセッションに、オーガナイザーの会話がありません",
  repository_not_private: "送り先のリポジトリが private だと確かめられません",
  text_blocked: "文に、秘密の値の形か、ndf-home の名前・URL・テーマの手掛かりがあります。除いてから送ってください",
};

/** 結果を待てなかったとき。サーバーが受けた後に応答だけが届かないこともあるので、すぐに打ち直させない */
const UNKNOWN = "nd ランタイムから結果が届かず、送れたかを確かめられませんでした。二重に送らないよう、この会話の末尾の「別のセッションへ送った指示」に出ているかを利用者に確かめてから、打ち直してください";

/**
 * `nd-session-message S<番号> --name <名前>`。
 * 終了コード: 0 受け付けた・1 断られたか届いたか分からない・2 引数の誤り
 */
export async function ndSessionMessageCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string } = {}): Promise<number> {
  const usage = (problem: string): number => {
    io.err(problem);
    io.err(USAGE);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: { name: { type: "string" }, "no-name": { type: "boolean" } }, allowPositionals: true, strict: true });
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  const to = positionals.length === 1 ? parseShortSessionId(positionals[0] as string) : null;
  if (to === null) return usage("送り先を S<番号> の形で 1 つ指定してください");
  if ((values.name === undefined) !== (values["no-name"] === true)) return usage("--name <名前> か --no-name のどちらか 1 つを付けてください");
  const place = await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT);
  if (place === null) {
    io.err("nd-session-message は、ミッションのセッションのコンテナの中で実行します");
    return 1;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
  const item = requestFile.safeParse({ request_id: newIdempotencyKey(createClock()), to_short_id: to, to_name: values.name ?? null, text: Buffer.concat(chunks).toString("utf8") });
  if (!item.success) return usage(`送る内容の形が違います: ${item.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("、")}`);
  const outcome = await relayAndWait(join(place.dir, MESSAGES_DIR), item.data, resultFile, deps);
  if (outcome?.result === "accepted") {
    io.out(`${shortSessionId(to)} への指示を受け付けました。送り先の会話の区切りで渡ります。渡ったかは、この会話の末尾の「別のセッションへ送った指示」に出ます`);
    return 0;
  }
  if (outcome === null) io.err(UNKNOWN);
  else io.err(outcome.result === "refused" ? `送りませんでした（${outcome.reason}）: ${REFUSAL_TEXTS[outcome.reason]}` : `送れませんでした: サーバーが受けませんでした（${outcome.status}）`);
  return 1;
}

// ---- nd ランタイムの側 ----

/** コンテナの中の、まだ結果の無い依頼。送り元は、依頼を読んだコンテナにする。読めなければ空 */
export async function readSessionMessages(place: SessionPlace, signal?: AbortSignal): Promise<SessionMessageRequest[]> {
  return (await readRelayRequests(place, MESSAGES_DIR, requestFile, signal)).map((item) => ({ ...item, session_id: place.container_id as SessionMessageRequest["session_id"] }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeSessionMessageOutcome(place: SessionPlace, requestId: string, outcome: SessionMessageOutcome, signal?: AbortSignal): Promise<boolean> {
  return await writeRelayResult(place, MESSAGES_DIR, requestId, outcome, signal);
}

/** API の結果を、コンテナへ書く結果にする。入力の ID は渡さない */
export const outcomeOf = (result: SessionMessageResponse["result"]): SessionMessageOutcome => (result.result === "accepted" ? { result: "accepted" } : result);

/** 待つのをやめたコマンドの依頼を後から送らない、送る依頼の並び（メモリ）。結果を書き終えた依頼は、もう一度送らない */
export function createWithdrawableQueue<T extends { readonly request_id: string; readonly session_id: string }>() {
  let queue: T[] = [];
  const done = new Set<string>();
  return {
    /** コンテナ 1 つの依頼を、今読めたもので置き換える。待つのをやめたコマンドは依頼を消すので、後から送らない。送るものがあれば真 */
    replace(sessionId: string, found: readonly T[]): boolean {
      const waiting = found.filter((item) => !done.has(item.request_id));
      queue = [...queue.filter((item) => item.session_id !== sessionId), ...waiting];
      return waiting.length > 0;
    },
    next: (): T | null => queue[0] ?? null,
    settle(item: T): void {
      done.add(item.request_id);
      queue = queue.filter((q) => q.request_id !== item.request_id);
    },
  };
}
