import { join } from "node:path";
import { parseArgs } from "node:util";
import { type SessionMessageRefusal, sessionMessageRefusal, type SessionMessageRequest, sessionMessageRequest, type SessionMessageResponse, sessionMessageStatus, type SessionMessageStatus } from "@nd-factory/contracts/machine-endpoint";
import { INPUT_ANSWER_MAX, parseShortSessionId, shortSessionId } from "@nd-factory/contracts/rows/local";
import { uuid } from "@nd-factory/contracts/rows/common";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { z } from "zod";
import { createRelayQueue, type RelayReading, type RelayResultJobs, relayRequestsOf, relayAndWait, type RelayWait } from "./approval-triages.ts";
import { RELAY_ROOT } from "./collect.ts";
import { containerPlace } from "./hook.ts";
import type { Io } from "./io.ts";

// 別のセッションへ指示を送る（docs/nd-factory/detail/session-messages.md）。セッションの中の `nd-session-message` が、nd-approvals の返しと同じく
// 共有の場所（`/nd-relay/<コンテナ>/session-messages/`）へ依頼を書き、nd ランタイムが API へ送って結果を書き戻す。
// 送ってよいかは API が照らす。送り元のセッションは依頼に書かせず、依頼を読んだコンテナから nd ランタイムが決める

const MESSAGES_DIR = "session-messages";

const requestFile = sessionMessageRequest.omit({ session_id: true });

/** 送った文が渡ったかを読む依頼。sent_request_id は、送ったときの依頼の ID */
const statusRequestFile = z.strictObject({ request_id: uuid, sent_request_id: uuid });
/** nd ランタイムが読んだ、渡ったかを読む依頼。session_id は依頼を読んだコンテナ */
export type SessionMessageCheck = z.infer<typeof statusRequestFile> & Pick<SessionMessageRequest, "session_id">;

/** 結果のファイル。refused は API が断った、failed は API が要求を受けなかった */
const resultFile = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("accepted") }),
  z.strictObject({ result: z.literal("refused"), reason: sessionMessageRefusal }),
  z.strictObject({ result: z.literal("failed"), status: z.int() }),
]);
export type SessionMessageOutcome = z.infer<typeof resultFile>;
const statusResultFile = z.discriminatedUnion("result", [z.strictObject({ result: z.literal("read"), status: sessionMessageStatus }), z.strictObject({ result: z.literal("failed"), status: z.int() })]);
export type SessionMessageCheckOutcome = z.infer<typeof statusResultFile>;

// ---- コンテナの中のコマンド ----

const USAGE = `使い方:
  nd-session-message S<番号> --name <名前> <<'EOF'
  <送る文>
  EOF
      標準入力の文（${INPUT_ANSWER_MAX} 字まで）を、短いセッション ID で指したセッションのオーガナイザーへ送る。<名前> は送り先の今の名前で、違えば送らない。
      名前の無いセッションへは、--name の代わりに --no-name を付ける
  nd-session-message --status <ID>
      このセッションから送った指示が渡ったかを出す。<ID> は、送ったときに出た ID
送れるのは、このセッションか送り先がミッションのセッションのときだけです`;

const REFUSAL_TEXTS: Readonly<Record<SessionMessageRefusal, string>> = {
  not_mission: "このセッションが動いていないか、このセッションと送り先のどちらもミッションのセッションではないので、送れません",
  not_found: "その番号のセッションは見つかりません",
  same_session: "このセッション自身へは送れません",
  name_mismatch: "送り先の今の名前が、指定した名前と違います。今の名前は /opt/nd-session/session-numbers.json にあります",
  not_running: "送り先のセッションは削除の途中で、もう動かないので、送れません",
  no_organizer: "送り先のセッションに、オーガナイザーの会話がありません。始めたばかりのセッションなら、会話が始まってから送り直してください",
};

/** 渡ったかの読み取りの結果に添える文 */
const STATUS_TEXTS: Readonly<Record<SessionMessageStatus, string>> = {
  waiting: "渡す前か、渡している途中です。送り先が止まっていれば、再開するまで待ちます",
  delivered: "渡しました",
  not_delivered: "渡せませんでした。送り先に届いていないので、送り直してよいです",
  unconfirmed: "渡ったか分かりません。送り直すと二度渡るおそれがあるので、送り先に届いていないと確かめてから送り直してください",
  withdrawn: "取り下げられました。送り先には渡りません",
  unknown: "このセッションから送った指示に、この ID のものはありません。送ってから 24 時間を過ぎた指示も消えます",
};

/** 結果を待てなかったとき。サーバーが受けた後に応答だけが届かないこともあるので、すぐに打ち直させない */
const unknownText = (requestId: string): string =>
  `nd ランタイムから結果が届かず、送れたかを確かめられませんでした。二重に送らないよう、nd-session-message --status ${requestId} で送れていないと確かめてから、打ち直してください`;

/** 依頼の置き場。セッションのコンテナの外なら、そう伝えて null */
async function messagesDirOf(io: Io, relayRoot = RELAY_ROOT): Promise<string | null> {
  const place = await containerPlace(io.home, relayRoot);
  if (place === null) io.err("nd-session-message は、セッションのコンテナの中で実行します");
  return place === null ? null : join(place.dir, MESSAGES_DIR);
}

/** 送った文 1 つが渡ったかを出す。終了コード: 0 読めた・1 読めなかった */
async function printStatus(dir: string, sentRequestId: string, io: Io, deps: RelayWait): Promise<number> {
  const item: z.infer<typeof statusRequestFile> = { request_id: newIdempotencyKey(createClock()), sent_request_id: sentRequestId };
  const outcome = await relayAndWait(dir, item, statusResultFile, deps);
  if (outcome?.result === "read") {
    io.out(`${outcome.status}: ${STATUS_TEXTS[outcome.status]}`);
    return 0;
  }
  io.err(outcome === null ? "nd ランタイムから結果が届かず、渡ったかを読めませんでした。しばらくしてから打ち直してください" : `渡ったかを読めませんでした: サーバーが受けませんでした（${outcome.status}）`);
  return 1;
}

/**
 * `nd-session-message S<番号> --name <名前>` と `nd-session-message --status <ID>`。
 * 終了コード: 0 受け付けたか読めた・1 断られたか届いたか分からない・2 引数の誤り
 */
export async function ndSessionMessageCommand(args: readonly string[], io: Io, deps: RelayWait & { relayRoot?: string } = {}): Promise<number> {
  const usage = (problem: string): number => {
    io.err(problem);
    io.err(USAGE);
    return 2;
  };
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: { name: { type: "string" }, "no-name": { type: "boolean" }, status: { type: "string" } }, allowPositionals: true, strict: true });
  } catch (error) {
    return usage(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.status !== undefined) {
    if (positionals.length > 0 || values.name !== undefined || values["no-name"] === true) return usage("--status は、ほかの引数と一緒に付けられません");
    if (!uuid.safeParse(values.status).success) return usage("--status には、送ったときに出た ID を指定してください");
    const dir = await messagesDirOf(io, deps.relayRoot);
    return dir === null ? 1 : await printStatus(dir, values.status, io, deps);
  }
  const to = positionals.length === 1 ? parseShortSessionId(positionals[0] as string) : null;
  if (to === null) return usage("送り先を S<番号> の形で 1 つ指定してください");
  if ((values.name === undefined) !== (values["no-name"] === true)) return usage("--name <名前> か --no-name のどちらか 1 つを付けてください");
  const dir = await messagesDirOf(io, deps.relayRoot);
  if (dir === null) return 1;
  const chunks: Buffer[] = [];
  for await (const chunk of io.stdin) chunks.push(Buffer.from(chunk));
  const item = requestFile.safeParse({ request_id: newIdempotencyKey(createClock()), to_short_id: to, to_name: values.name ?? null, text: Buffer.concat(chunks).toString("utf8") });
  if (!item.success) return usage(`送る内容の形が違います: ${item.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("、")}`);
  const outcome = await relayAndWait(dir, item.data, resultFile, deps);
  if (outcome?.result === "accepted") {
    io.out(`${shortSessionId(to)} への指示を受け付けました（ID: ${item.data.request_id}）。送り先の会話の区切りで渡ります。送り先が止まっていれば、始めずに待たせ、再開したら渡します。待たせるのは 24 時間（一時停止中なら 30 日）までです。渡せなかったときと、渡ったか分からないときは、この会話へ知らせが届きます。渡ったかは nd-session-message --status ${item.data.request_id} で読めます`);
    return 0;
  }
  if (outcome === null) io.err(unknownText(item.data.request_id));
  else io.err(outcome.result === "refused" ? `送りませんでした（${outcome.reason}）: ${REFUSAL_TEXTS[outcome.reason]}` : `送れませんでした: サーバーが受けませんでした（${outcome.status}）`);
  return 1;
}

// ---- nd ランタイムの側 ----

/** 読んだもののうち、まだ結果の無い依頼（送る文と、渡ったかの読み取り）。送り元は、依頼を読んだコンテナにする */
export function sessionMessagesOf(reading: RelayReading): (SessionMessageRequest | SessionMessageCheck)[] {
  const session_id = reading.container_id as SessionMessageRequest["session_id"];
  return relayRequestsOf<z.infer<typeof requestFile> | z.infer<typeof statusRequestFile>>(reading, MESSAGES_DIR, z.union([requestFile, statusRequestFile])).map((item) => ({ ...item, session_id }));
}

/** 結果をコンテナの中へ書き戻す。書けなければ偽 */
export async function writeSessionMessageOutcome(jobs: RelayResultJobs, sessionId: string, requestId: string, outcome: SessionMessageOutcome | SessionMessageCheckOutcome): Promise<boolean> {
  return await jobs.write_relay_result({ session_id: sessionId, dir: MESSAGES_DIR, request_id: requestId, outcome });
}

/** API の結果を、コンテナへ書く結果にする。入力の ID は渡さない */
export const outcomeOf = (result: SessionMessageResponse["result"]): SessionMessageOutcome => (result.result === "accepted" ? { result: "accepted" } : result);

/** 待つのをやめたコマンドの依頼を後から送らない、送る依頼の並び（メモリ）。結果を書き終えた依頼は、もう一度送らない */
export function createWithdrawableQueue<T extends { readonly request_id: string; readonly session_id: string }>() {
  const { replace, next, settle } = createRelayQueue<T>();
  return {
    /** コンテナ 1 つの依頼を、今読めたもので置き換える。待つのをやめたコマンドは依頼を消すので、後から送らない。送るものがあれば真 */
    replace: (sessionId: string, found: readonly T[]): boolean => replace((item) => item.session_id === sessionId, found),
    next,
    settle,
  };
}
