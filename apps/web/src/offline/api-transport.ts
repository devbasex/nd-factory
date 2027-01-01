import { type CallResult, createOperationClient, httpTransport } from "@nd-factory/contracts/client";
import type { OperationDef } from "@nd-factory/contracts/operation";
import { tagOf } from "./crypto.ts";
import { type DeviceDb, readOwner } from "./db.ts";
import { type Deadline, startDeadline } from "./deadline.ts";
import { apiFailureRecorder } from "./front-failures.ts";
import { withSigninLock } from "./quarantine.ts";

// API への送り方。照合した token をそのまま送り、照合と送信の開始の間にサインアウトや
// アカウントの切り替えが入らないようにする（#12 の設計書の「送信の直前の照合と token の固定」）。
// 場面ごとの照合の関数は起動の組み立て（compose.ts の senderFor）が選ぶ

// 時刻の読み出しを始めてから、件を送り始めるまでに許す長さ
const TIME_READ_MAX_MS = 60_000;
export const DEADLINE_MS = 24 * 60 * 60 * 1000;

export type SessionOwner = { userId: string; fingerprint: string };

type ApiCall = {
  name: string;
  items: readonly unknown[];
  // そろえ方の回の持ち主。回でないリクエストは持たない
  round?: SessionOwner;
  // 送る列の件を送るとき。件が残っていなければ送らない
  answerTag?: string;
  // 件ごとに時刻を読み直したときの、読み出しを始めた時点
  timed?: { since: { perf: number; wall: number } };
  // 確定待ちの、押したときの端末の時刻
  pressedAt?: number;
};

export type ApiReply =
  | {
      kind: "response";
      status: number;
      result: CallResult<OperationDef>;
      retryAfter: string | null;
      date: string | null;
      owner: SessionOwner;
    }
  // 通信の失敗。サーバーに届いたかは分からない。timedOut は、返事か本文の続きが来ないまま期限を過ぎたとき
  | { kind: "network"; owner: SessionOwner; timedOut?: true }
  // 本物の fetch を呼んでいない
  | { kind: "aborted"; reason: "session" | "gone" | "stale-time" | "deadline" };

/** まとめて送った要求の応答から、index 番目のアイテムだけの応答を取り出す。要求全体の失敗は、どのアイテムにも同じ応答を返す */
export function replyAt(reply: Exclude<ApiReply, { kind: "aborted" }>, index: number): Exclude<ApiReply, { kind: "aborted" }> {
  if (reply.kind === "network" || !reply.result.ok) return reply;
  return { ...reply, result: { ...reply.result, results: reply.result.results.slice(index, index + 1) } };
}

// 送る access token と、その利用者とセッションの指紋
export type ApiSession = { accessToken: string } & SessionOwner;

// token を一時の失敗で取り直せない。本物の fetch を呼ばずに、通信の失敗として扱う
export class SessionUnavailableError extends Error {
  override name = "SessionUnavailableError";
  readonly owner: SessionOwner;
  constructor(owner: SessionOwner) {
    super("token を取り直せない");
    this.owner = owner;
  }
}

export type SenderDeps = {
  db: DeviceDb;
  baseUrl: string;
  fetch: typeof fetch;
  ops?: readonly OperationDef[];
  // サインアウトか連携ログインの解除の途中のフラグがあるか
  flagged: () => boolean;
  // 送る access token と、その利用者とセッションの指紋。取り直しもここで済ませる
  session: () => Promise<ApiSession | null>;
  // このタブのメモリの利用者とセッション
  memory: () => SessionOwner | null;
  perfNow: () => number;
  wallNow: () => number;
};

export type ApiSender = (call: ApiCall) => Promise<ApiReply>;

type Abort = Extract<ApiReply, { kind: "aborted" }>["reason"];

// 照合の関数を受けて送る共通の送信。場面ごとの違いは照合の関数だけにする
export type GuardedDeps = {
  baseUrl: string;
  fetch: typeof fetch;
  ops?: readonly OperationDef[];
  // 送る access token と、その利用者とセッションの指紋。取り直しもここで済ませる
  session: () => Promise<ApiSession | null>;
  // サインインの錠の中で、fetch の直前に呼ぶ。送ってよければ null を返す。応答と token の取り直しは待たない
  check: (call: ApiCall, owner: SessionOwner) => Promise<Abort | null>;
};

class Aborted extends Error {
  override name = "Aborted";
  readonly reason: Abort;
  constructor(reason: Abort) {
    super("送らなかった");
    this.reason = reason;
  }
}

export const sameSession = (a: SessionOwner, b: SessionOwner | null): boolean =>
  b !== null && a.userId === b.userId && a.fingerprint === b.fingerprint;

// 応答のうちの失敗。要求全体の失敗は 1 件、アイテムごとの失敗はその数だけ返す。本文とアイテムの中身は渡さない
function failuresOf(reply: ApiReply): { status: number; reason: string }[] {
  if (reply.kind === "aborted") return [];
  if (reply.kind === "network") return [{ status: 0, reason: reply.timedOut === true ? "timeout" : "network" }];
  const { result, status } = reply;
  // 形に合わない応答の result.status は 0 なので、HTTP の状態を使う
  if (!result.ok) return [{ status, reason: result.reason }];
  return (result.results as ({ ok: true } | { ok: false; status: number; reason: string })[]).flatMap((item) => (item.ok ? [] : [{ status: item.status, reason: item.reason }]));
}

// API の失敗は、どの場面の送信も通るここの 1 か所で覚える
export function createGuardedSender(d: GuardedDeps): ApiSender {
  const send = guardedSend(d);
  return async (call) => {
    const record = apiFailureRecorder(call.name);
    const reply = await send(call);
    failuresOf(reply).forEach(record);
    return reply;
  };
}

// 本文の続きが届くたびに期限を延ばす。遅い回線で読み続けている大きい応答は切らず、途中で止まった応答だけを切る
function extendingBody(response: Response, deadline: Deadline, signal: AbortSignal): Response {
  if (!response.body) return response;
  const watched = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      deadline.extend();
      controller.enqueue(chunk);
    },
  });
  return new Response(response.body.pipeThrough(watched, { signal }), { status: response.status, headers: response.headers });
}

function guardedSend(d: GuardedDeps): ApiSender {
  return async (call) => {
    let session: ApiSession | null;
    try {
      session = await d.session();
    } catch (error) {
      if (error instanceof SessionUnavailableError) return { kind: "network", owner: error.owner };
      throw error;
    }
    if (session === null) return { kind: "aborted", reason: "session" };
    const owner: SessionOwner = { userId: session.userId, fingerprint: session.fingerprint };

    // 呼び出しの口は状態とヘッダーを捨てることがあるので、リクエストごとに持つ
    const seen: { status: number; retryAfter: string | null; date: string | null } = { status: 0, retryAfter: null, date: null };
    const canceller = new AbortController();
    const { signal } = canceller;
    const expired = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
    expired.catch(() => {});
    let deadline: Deadline | undefined;
    const guarded: typeof fetch = async (input, init) => {
      let pending: Promise<Response> | undefined;
      await withSigninLock(async () => {
        const reason = await d.check(call, owner);
        if (reason !== null) throw new Aborted(reason);
        // 照合から送信の開始まで await を挟まない。応答は錠を放してから待つ
        pending = d.fetch(input, { ...init, signal });
        deadline = startDeadline(() => canceller.abort());
        pending.catch(() => {});
      });
      const response = await Promise.race([pending!, expired]);
      deadline?.extend();
      seen.status = response.status;
      seen.retryAfter = response.headers.get("retry-after");
      seen.date = response.headers.get("date");
      return extendingBody(response, deadline!, signal);
    };

    const transport = httpTransport({ baseUrl: d.baseUrl, fetch: guarded, token: async () => session.accessToken });
    // 名前は呼び手の値なので、表の型を操作の定義の並びに広げる（d.ops が無ければ既定の操作の表）
    const client = createOperationClient<readonly OperationDef[]>(transport, d.ops);
    try {
      const result = (await client.call(call.name as never, call.items as never)) as CallResult<OperationDef>;
      return { kind: "response", ...seen, result, owner };
    } catch (error) {
      if (error instanceof Aborted) return { kind: "aborted", reason: error.reason };
      if (error instanceof TypeError && error.message.startsWith("操作の表に無い操作")) throw error;
      // 本文の読み取りの失敗も、通信の失敗として扱う
      return { kind: "network", owner, ...(signal.aborted ? { timedOut: true as const } : {}) };
    } finally {
      deadline?.stop();
    }
  };
}

// 端末のデータを使える場面の送り方。端末の鍵・ログインの行・メモリのセッション・送る列の件・期限・時刻の新しさで照合する
export function createApiSender(d: SenderDeps): ApiSender {
  // 錠の中で読む。応答と token の取り直しは待たない
  async function check(call: ApiCall, owner: SessionOwner): Promise<Abort | null> {
    if (d.flagged()) return "session";
    const owned = await readOwner(d.db);
    if (owned === null) return "session";
    const tags = { user: await tagOf(owned.tagKey, owner.userId), fingerprint: await tagOf(owned.tagKey, owner.fingerprint) };
    const tx = d.db.transaction(["keys", "login", "outbox"], "readonly");
    const [keys, login, queued] = await Promise.all([
      tx.objectStore("keys").get("main"),
      tx.objectStore("login").get("login"),
      call.answerTag === undefined ? undefined : tx.objectStore("outbox").get(call.answerTag),
    ]);
    await tx.done;
    const memory = d.memory();
    if (keys === undefined || login === undefined) return "session";
    if (login.userTag !== keys.ownerTag || login.userTag !== tags.user || login.fingerprintTag !== tags.fingerprint) return "session";
    if (!sameSession(owner, call.round ?? memory) || !sameSession(owner, memory)) return "session";
    if (call.answerTag !== undefined && queued === undefined) return "gone";
    if (call.pressedAt !== undefined && d.wallNow() - call.pressedAt >= DEADLINE_MS) return "deadline";
    if (call.timed !== undefined) {
      const { since } = call.timed;
      const fresh = (elapsed: number) => elapsed >= 0 && elapsed < TIME_READ_MAX_MS;
      if (!fresh(d.perfNow() - since.perf) || !fresh(d.wallNow() - since.wall)) return "stale-time";
    }
    return null;
  }

  return createGuardedSender({ baseUrl: d.baseUrl, fetch: d.fetch, ops: d.ops, session: d.session, check });
}
