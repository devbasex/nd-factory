import { IDEMPOTENCY_TTL_SECONDS, keepsAccessReason, type OperationDef, PROJECT_FIELD } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import type { CallOptions, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { ApiReply, SessionOwner } from "../../offline/api-transport.ts";
import { WITHDRAW } from "../../offline/conversation.ts";
import { lockNameOf } from "../../offline/direct-records.ts";
import { buildItem } from "../../offline/item-build.ts";
import { missingChecks, operationClassOf } from "../../offline/operation-classes.ts";
import type { Draft, HeldCheck } from "../../offline/outbox.ts";
import { checkDeadline } from "../../offline/resend-time.ts";
import { retryUntilFrom } from "../../offline/send-wait.ts";
import type { ReadTicket } from "../../offline/sync.ts";
import type { RouteId } from "../../routes/route-table.ts";
import { type Found, type ListWords, pressCheckOf } from "./press-check.ts";
import type { MemoryHold } from "./read.ts";
import { handleAuthReply } from "./reply-verdict.ts";

// フロントの書き込み（#28 の詳細設計の「書き込み」）。入力の検査を通った値から共通の組み立てでアイテムを組み、
// 操作の 3 つの区分に従って送る列・確定待ち・直の送信へ分ける。直の送信の結果は、確定した・確定していない・
// 確定したか分からないの 3 つに分け、分からないときは同じアイテムと同じ冪等キーで送り直す。
// 確定したか分からない送信は、初回の送信の前に記録を作り、ページを離れても引き継ぐ

// 送り直しの回数の上限
/** @internal */
export const RESEND_LIMIT = 5;
// 送り直しの最初の待ち。送り直すたびに倍にし、RESEND_MAX_MS で止める
const RESEND_BASE_MS = 1_000;
const RESEND_MAX_MS = 16_000;
// 端末のデータを使えないタブの「照合できない間の印」。乱数と保持期間の終わりの時刻だけを持つ
/** @internal */
export const BLIND_KEY = "nd-direct-blind";
const KEY_TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;
// 認証の取り直しの後に、同じ送信を送り直す回数
const AUTH_RETRY = 1;
// 送り直し 1 回あたりの時刻の読み出しの回数（時刻の新しさの照合で送らなかったときに 1 度読み直す）
const TIME_READS = 2;

type ItemResult = { ok: true; item?: unknown } | { ok: false; status: number; reason: string };

// ---- 応答の分け方 ----

// 直の送信の応答の分け方。scope は拒否がアイテムか要求全体か。next は確定したか分からないときの続け方
// （again は間を空けて送り直す、wait は Retry-After まで待って送り直す、stop は送り直しをやめて読み直す）
/** @internal */
export type DirectVerdict =
  | { kind: "confirmed"; item: Record<string, unknown> }
  | { kind: "rejected"; scope: "item" | "request"; status: number; reason: string; retryAfter: string | null }
  | {
      kind: "unknown";
      next: "again" | "wait" | "stop";
      resent: boolean;
      scope: "item" | "request" | "none";
      status: number | null;
      reason: string | null;
      retryAfter: string | null;
      date: string | null;
    }
  | { kind: "auth" };

const REJECTABLE = new Set([400, 403, 404, 409, 422]);

/** @internal */
export function classifyDirect(reply: Exclude<ApiReply, { kind: "aborted" }>, resent: boolean): DirectVerdict {
  const unknown = (next: "again" | "wait" | "stop", scope: "item" | "request" | "none", status: number | null, reason: string | null) =>
    ({
      kind: "unknown",
      next,
      resent,
      scope,
      status,
      reason,
      retryAfter: reply.kind === "response" ? reply.retryAfter : null,
      date: reply.kind === "response" ? reply.date : null,
    }) as const;
  if (reply.kind === "network") return unknown("again", "none", null, null);
  const { result } = reply;
  if (!result.ok) {
    if (reply.status === 401) return { kind: "auth" };
    if (reply.status === 429) {
      return resent
        ? unknown("wait", "request", 429, result.reason)
        : { kind: "rejected", scope: "request", status: 429, reason: result.reason, retryAfter: reply.retryAfter };
    }
    // HTTP 200 の response_invalid（status 0）と 5xx は、サーバーで済んだかを確かめられない
    if (result.status === 0 || reply.status >= 500 || result.status >= 500) return unknown("again", "request", result.status, result.reason);
    if (resent) return unknown("stop", "request", result.status, result.reason);
    return { kind: "rejected", scope: "request", status: result.status, reason: result.reason, retryAfter: reply.retryAfter };
  }
  const item = result.results[0] as ItemResult | undefined;
  if (item === undefined) return unknown("again", "none", null, null);
  if (item.ok) return { kind: "confirmed", item: item as Record<string, unknown> };
  if (item.reason === "in_progress") return unknown("again", "item", item.status, item.reason);
  if (!REJECTABLE.has(item.status)) return unknown("again", "item", item.status, item.reason);
  // 送り直しには今の認可が掛かるので、送り直しの拒否は 1 回目の結果を示さない
  if (resent) return unknown("stop", "item", item.status, item.reason);
  return { kind: "rejected", scope: "item", status: item.status, reason: item.reason, retryAfter: null };
}

// 権限の喪失を示し得る拒否のとき、失効の処理へ渡すプロジェクトの ID。プロジェクトに属する操作のアイテムの 404 と、
// 権限の喪失を示さない印の無い理由のアイテムの 403 だけが当たる。初回と送り直しの両方に当てる
/** @internal */
export function deniedProjectOf(
  op: OperationDef,
  item: Record<string, unknown>,
  verdict: DirectVerdict,
  routeProjectId: string | null,
): string | null {
  if ((verdict.kind !== "rejected" && verdict.kind !== "unknown") || verdict.scope !== "item") return null;
  const projectId = typeof item[PROJECT_FIELD] === "string" ? (item[PROJECT_FIELD] as string) : routeProjectId;
  if (projectId === null) return null;
  if (verdict.status === 404) return projectId;
  if (verdict.status === 403 && verdict.reason !== null && !keepsAccessReason(op, verdict.reason)) return projectId;
  return null;
}

// 同じキーの送り直しの応答が「未適用の終了」（アイテムの 409 で、理由が in_progress でない）か。
// 判定はここ 1 か所に置き、judgeReread とフロントの確定のボタンの判定はこれだけを使う
/** @internal */
export function isUnappliedEnd(lastReply: DirectVerdict | null): boolean {
  return (
    lastReply !== null &&
    lastReply.kind === "unknown" &&
    lastReply.resent &&
    lastReply.scope === "item" &&
    lastReply.status === 409 &&
    lastReply.reason !== "in_progress"
  );
}

// ---- 読み直しの判定 ----

// 送り直しを止めた後に読み直した結果。確定は持たない（確定は同じキーの送り直しの成功だけで決める）
export type RereadRow = "changed" | "not_confirmed" | "in_progress" | "unknown";

type Row = Record<string, unknown>;
type BuiltItem = { item: Row; idempotencyKey: string | null; localId: string };
// 送る列に置く件の対象の ID。操作が決めた欄、無ければプロジェクトのほかの欄、それも無ければプロジェクト
const targetIdOf = (def: OperationDef, ids: SubmitContext["ids"]): string => ids[def.targetId ?? ""] ?? Object.entries(ids).find(([k]) => k !== PROJECT_FIELD)?.[1] ?? ids[PROJECT_FIELD] ?? "";
type RereadRule = {
  // 読み直す操作。frame は枠のクライアントで読む
  read: string;
  via: "route" | "frame";
  itemOf: (sent: Row) => Row;
  // 対象の状態が変わった（今の状態を出し、送った操作の結果は分からないとする）
  changed: (after: unknown, sent: Row) => boolean;
  // 対象が操作の前のまま
  untouched: (after: unknown, sent: Row) => boolean;
  // 対象が、送った中身のとおりに自分の操作で変わっている（届いたと見てよい）。確定のアイテムを返し、そう言えなければ null
  delivered?: (after: unknown, sent: Row, selfName: string | null) => Row | null;
  // 読み直して分かったことを、保留の件の一覧に出す形にする。読めなければ after は undefined
  checkedOf?: (after: unknown) => HeldCheck;
};

const asRow = (value: unknown): Row | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : null);
const stateOf = (after: unknown): unknown => asRow(after)?.["state"];
const sameVersion = (after: unknown, sent: Row) => Number.isInteger(sent["version"]) && asRow(after)?.["version"] === sent["version"];
const pick =
  (...keys: string[]) =>
  (sent: Row): Row =>
    Object.fromEntries(keys.filter((k) => sent[k] !== undefined).map((k) => [k, sent[k]]));

// 状態の項目の値で、待っている・動いているを判定する。読めない値は変わったとも前のままとも扱わない
const byState = (before: string, after: readonly string[]) => ({
  changed: (value: unknown) => after.includes(stateOf(value) as string),
  untouched: (value: unknown, sent: Row) => stateOf(value) === before && sameVersion(value, sent),
});
// 取り下げられた依頼も、送った回答の前の状態から変わっている
const ANSWERED = byState("waiting", ["answered", "canceled"]);

// 承認の依頼の答え（approvals.get の answer）
const answerOf = (after: unknown): HeldCheck["answer"] => {
  const a = asRow(asRow(after)?.["answer"]);
  if (a === null || typeof a["word"] !== "string" || typeof a["answered_by_name"] !== "string" || typeof a["answered_at"] !== "string") return null;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  return { word: a["word"], option: text(a["option"]), reason: text(a["reason"]), step: typeof a["step"] === "number" ? a["step"] : null, answered_by_name: a["answered_by_name"], answered_at: a["answered_at"] };
};

// 答え済みで、答えた人が自分で、回答の種類・選択肢・手順の番号・理由が送った中身と同じなら届いたとする。
// 自分の名前を読めなければ、届いたと言えない
function answerDelivered(after: unknown, sent: Row, selfName: string | null): Row | null {
  const answer = answerOf(after);
  if (stateOf(after) !== "answered" || answer === null || selfName === null) return null;
  const same =
    answer.answered_by_name === selfName &&
    answer.word === sent["answer"] &&
    answer.option === (sent["option"] ?? null) &&
    answer.step === (sent["step"] ?? null) &&
    answer.reason === (sent["reason"] ?? null);
  return same ? pick("approval_id", "state", "version")(asRow(after)!) : null;
}

const CHECKED_STATES: Readonly<Record<string, HeldCheck["state"]>> = { answered: "answered", canceled: "withdrawn", waiting: "waiting" };

function approvalChecked(after: unknown): HeldCheck {
  const row = asRow(after);
  const title = typeof row?.["title"] === "string" ? row["title"] : null;
  const state = CHECKED_STATES[stateOf(after) as string] ?? "unreadable";
  return { state, title, answer: state === "answered" ? answerOf(after) : null };
}

// 表に無い操作は判断できない
const REREAD: Readonly<Record<string, RereadRule>> = {
  "approvals.answer": { read: "approvals.get", via: "route", itemOf: pick("approval_id"), ...ANSWERED, delivered: answerDelivered, checkedOf: approvalChecked },
  "project_transfers.create": {
    read: "projects.get",
    via: "route",
    itemOf: pick("project_id"),
    changed: (value) => asRow(asRow(value)?.["transfer"]) !== null,
    untouched: (value, sent) => asRow(value)?.["transfer"] === null && sameVersion(value, sent),
  },
  // 本人の所属だけを返す枠の teams.list で、加わっているかだけを確かめる。seats.list は読まない
  "invitations.accept": {
    read: "teams.list",
    via: "frame",
    itemOf: () => ({}),
    changed: (value, sent) => Array.isArray(value) && value.some((row) => asRow(row)?.["team_id"] === sent["team_id"]),
    untouched: () => false,
  },
};

/** 結果の分からない記録を、確かめ直して読み直せる操作か。保留の件の確かめ直し（held-recheck.ts）が引く */
export const rereadOf = (op: string): Pick<RereadRule, "read" | "via"> | undefined => REREAD[op];

/** @internal */
export function judgeReread(op: string, sent: Row, lastReply: DirectVerdict | null, after: unknown): RereadRow {
  const rule = REREAD[op];
  if (rule === undefined || after === undefined || after === null) return "unknown";
  if (rule.changed(after, sent)) return "changed";
  if (rule.untouched(after, sent)) return isUnappliedEnd(lastReply) ? "not_confirmed" : "in_progress";
  return "unknown";
}

// 判断できないときに、フロントで確かめる場所
const CHECK_AT: Readonly<Record<string, RouteId>> = { "projects.archive": "R28" };

// ---- 待ち ----

// 送り直しの前の待ち時間。429 は Retry-After に任せ、無ければ今の既定の待ち（retryUntilFrom）を使う
/** @internal */
export function resendWaitMs(attempt: number, reply: ApiReply, wallNow: number): number {
  if (reply.kind === "response" && reply.status === 429) {
    return Math.max(0, retryUntilFrom(reply.retryAfter, reply.date, wallNow, 0).retryUntil - wallNow);
  }
  return Math.min(RESEND_BASE_MS * 2 ** Math.max(0, attempt - 1), RESEND_MAX_MS);
}

// 待ち終えたら真、ページを離れて止めたら偽
const sleepFor = (ms: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// ---- 送信中の記録 ----

// 直に送る書き込みの「送信中」の記録。target は操作の名前とルートの ID から作る。resend は item と idempotencyKey の
// 両方を持つときだけ with_body。秘密の項目を持つアイテムは item を null にする
export type UnconfirmedWrite = {
  id: string;
  operation: string;
  userId: string;
  target: string;
  projectId: string | null;
  item: Record<string, unknown> | null;
  // 保留の件の一覧に出す入力欄の値。秘密の項目を持つアイテムは null
  input: unknown;
  idempotencyKey: string | null;
  resend: "with_body" | "state_only";
  phase: "sending" | "stopped";
  // 初回の送信の時刻（初回の応答の Date か、初回の前に読んだ API の時刻）と、そのときの単調な時計
  sentAt: number | null;
  sentPerf: number | null;
  lastReply: DirectVerdict | null;
  // 確かめ直して対象から読めたこと。保留の件の一覧に出す
  checked?: HeldCheck;
};

// 端末のデータを使えるときの記録の置き場（#12 の保留の件として暗号化して置く）。同じ利用者・操作・対象の記録の
// 確認と登録は、保留の件を書く排他ロックの中で 1 つのトランザクションで行う。anew は新しいキーで始め直す件で、
// 残った件と並べて置く。session はこのタブのセッションが端末の持ち主に合わない。
// denied は残った件のプロジェクトを今の権限で見られない（中身を返さない）。
// 端末側の実装は offline/direct-records.ts で、フロントは ScreenIo.device.records をそのまま渡す
export type DirectRecords = {
  claim(
    write: UnconfirmedWrite,
    anew: boolean,
  ): Promise<{ kind: "created" } | { kind: "existing"; write: UnconfirmedWrite } | { kind: "denied" } | { kind: "session" }>;
  update(write: UnconfirmedWrite): Promise<void>;
  remove(write: UnconfirmedWrite): Promise<void>;
};

type Claim = { readonly lock: string; readonly id: string };

type ClaimResult =
  | { kind: "claimed"; claim: Claim }
  | { kind: "existing"; claim: Claim; pending: UnconfirmedWrite }
  | { kind: "busy" }
  | { kind: "denied" }
  | { kind: "session" };

export type UnconfirmedStore = {
  // 初回の送信の前に記録を登録する。同じ排他ロックを ifAvailable で取り、取れなければ busy
  claim(write: UnconfirmedWrite, options?: { anew?: boolean }): Promise<ClaimResult>;
  update(claim: Claim, write: UnconfirmedWrite): Promise<void>;
  // 送信の口が aborted を返した（fetch を呼んでいない）。その押下の記録と印を消し、ロックを放す
  release(claim: Claim): Promise<void>;
  // 確定したか確定していないと分かった。記録と自分の印を消し、ほかに記録が無ければロックを放す
  settle(claim: Claim): Promise<void>;
  // 照合の値を持たない冪等キーつきの操作の通常の確定を出さない間は真
  blinded(): boolean;
  // ページを離れた。端末のデータベースの記録は残し、このタブのロックを放す
  leave(): Promise<void>;
};

export type UnconfirmedStoreDeps = {
  // 端末のデータを使えないときは null で、記録をメモリにだけ持つ
  records: DirectRecords | null;
  blind: Pick<Storage, "getItem" | "setItem">;
  locks: Pick<LockManager, "request">;
  wallNow: () => number;
  // 記録をメモリにだけ持つ間、タブを離れる前にブラウザーの確認を出す
  unload?: Pick<Window, "addEventListener" | "removeEventListener">;
  // 記録をメモリにだけ持つ間、新しい版への切り替えを止める。返す関数で放す
  hold?: () => () => void;
};

type Mark = { n: string; until: number };

export function createUnconfirmedStore(d: UnconfirmedStoreDeps): UnconfirmedStore {
  // 印の乱数。横断の部品の鍵（時刻と乱数だけの UUID）を使う
  const clock = createClock(d.wallNow);
  // このタブが持つロックと、その中の記録
  const slots = new Map<string, { free: () => void; writes: Map<string, UnconfirmedWrite>; marks: Map<string, string> }>();

  const readMarks = (): Mark[] => {
    try {
      const parsed: unknown = JSON.parse(d.blind.getItem(BLIND_KEY) ?? "[]");
      return Array.isArray(parsed)
        ? parsed.filter((m): m is Mark => typeof m?.n === "string" && typeof m?.until === "number")
        : [];
    } catch {
      return [];
    }
  };
  const writeMarks = (marks: Mark[]) => {
    try {
      d.blind.setItem(BLIND_KEY, JSON.stringify(marks));
    } catch {
      // 置けなければ、このタブの blinded が真のままなので、ほかのタブだけが印を見落とす
    }
  };
  const dropMark = (n: string | undefined) => {
    if (n !== undefined) writeMarks(readMarks().filter((m) => m.n !== n));
  };

  const memoryCount = () => (d.records === null ? [...slots.values()].reduce((n, s) => n + s.writes.size, 0) : 0);
  const onUnload = (event: Event) => event.preventDefault();
  let guarding = false;
  let letGo: (() => void) | undefined;
  const guardUnload = () => {
    const want = memoryCount() > 0;
    if (want === guarding) return;
    guarding = want;
    if (want) {
      letGo = d.hold?.();
      d.unload?.addEventListener("beforeunload", onUnload);
    } else {
      letGo?.();
      d.unload?.removeEventListener("beforeunload", onUnload);
    }
  };

  // 排他ロックを ifAvailable で取り、放すまで持ち続ける。取れなければ null
  async function acquire(name: string): Promise<(() => void) | null> {
    let free!: () => void;
    const held = new Promise<void>((resolve) => (free = resolve));
    const got = await new Promise<boolean>((resolve) => {
      void d.locks
        .request(name, { mode: "exclusive", ifAvailable: true }, async (lock) => {
          resolve(lock !== null);
          if (lock !== null) await held;
        })
        .catch(() => resolve(false));
    });
    return got ? free : null;
  }

  function drop(lock: string) {
    const slot = slots.get(lock);
    if (slot === undefined || slot.writes.size > 0) return;
    slots.delete(lock);
    slot.free();
  }

  async function remove(claim: Claim) {
    const slot = slots.get(claim.lock);
    const write = slot?.writes.get(claim.id);
    if (slot === undefined || write === undefined) return;
    if (d.records !== null) await d.records.remove(write);
    slot.writes.delete(claim.id);
    dropMark(slot.marks.get(claim.id));
    slot.marks.delete(claim.id);
    drop(claim.lock);
    guardUnload();
  }

  return {
    async claim(write, options = {}) {
      const lock = await lockNameOf(write);
      let slot = slots.get(lock);
      if (slot === undefined) {
        const free = await acquire(lock);
        if (free === null) return { kind: "busy" };
        slot = { free, writes: new Map(), marks: new Map() };
        slots.set(lock, slot);
      }
      const anew = options.anew === true;
      if (d.records !== null) {
        const got = await d.records.claim(write, anew);
        if (got.kind === "session" || got.kind === "denied") {
          drop(lock);
          return { kind: got.kind };
        }
        if (got.kind === "existing") {
          slot.writes.set(got.write.id, got.write);
          return { kind: "existing", claim: { lock, id: got.write.id }, pending: got.write };
        }
      } else {
        const found = anew ? undefined : [...slot.writes.values()][0];
        if (found !== undefined) return { kind: "existing", claim: { lock, id: found.id }, pending: found };
        const n = newIdempotencyKey(clock);
        writeMarks([...readMarks(), { n, until: d.wallNow() + KEY_TTL_MS }]);
        slot.marks.set(write.id, n);
      }
      slot.writes.set(write.id, write);
      guardUnload();
      return { kind: "claimed", claim: { lock, id: write.id } };
    },
    async update(claim, write) {
      const slot = slots.get(claim.lock);
      if (slot === undefined || !slot.writes.has(claim.id)) return;
      slot.writes.set(claim.id, write);
      if (d.records !== null) await d.records.update(write);
    },
    release: remove,
    settle: remove,
    blinded() {
      if (d.records === null) return true;
      const now = d.wallNow();
      const marks = readMarks();
      const live = marks.filter((m) => m.until > now);
      if (live.length !== marks.length) writeMarks(live);
      return live.length > 0;
    },
    async leave() {
      for (const [lock, slot] of [...slots]) {
        slots.delete(lock);
        slot.free();
      }
      guardUnload();
    },
  };
}

// ---- 書き込み ----

// 冪等キーを持たないが、繰り返し送っても結果が増えない操作。会話の項目の取り下げは、渡す前で取り下げ前の項目にだけ
// 掛かる（docs/nd-factory/detail/organizer.md の「会話」）。シークレット・プロジェクトの名前・共有文書の置き場・クラウドの連携の変更は
// 見ていた版が今の版のときだけ掛かり、結果はすぐ保存の部品（instant-save.tsx）が読み直して確かめる。結果が分からなくても記録を残さず、押し直せるようにする
const REPEATABLE: ReadonlySet<string> = new Set([WITHDRAW, "secrets.update", "projects.update", "shared_document_places.update", "cloud_federations.update"]);

export type WriteOutcome =
  // item は createOperationClient が検証した成功のアイテム。tokenLost は 1 度だけ返す値を受け取れなかった
  | { kind: "confirmed"; item: Record<string, unknown>; tokenLost?: true }
  | { kind: "rejected"; status: number; reason: string; retryAfter: string | null }
  | { kind: "unconfirmed"; row: RereadRow; state: unknown; pending: UnconfirmedWrite; checkAt?: RouteId }
  // answerTag は送る列に置いた件の答えの ID。会話の先映しした行の取り下げ（ScreenDevice.withdraw）に使う
  | { kind: "queued"; answerTag: string }
  | { kind: "pending" }
  | { kind: "offline" }
  | { kind: "aborted" }
  // 組んだアイテムが形に外れたか、照合の値がそろわない。フロントの誤りなので共通のエラーを出す
  | { kind: "failed" }
  // 別のタブが同じ操作の結果を確かめている
  | { kind: "busy" }
  // 同じ操作と対象に残った件がある。新しく組まず、残った件の「確かめ直す」を主の操作にする
  | { kind: "resume"; pending: UnconfirmedWrite }
  // 照合できない間に、フロントが確かめても送ってよいと決められなかった。聞いてから startAnew で送る
  | { kind: "ask"; ask: PressAsk };

// 照合できない間の押下で、人に聞く中身（press-check.ts）。found は同じ名前や宛先のものがある、unreadable は一覧を読み直せない、
// twice は確かめる方法の無い操作で、何が 2 回起きるかを操作の言葉で書く
export type PressAsk =
  | { why: "found"; words: ListWords; found: Found }
  | { why: "unreadable"; words: ListWords }
  | { why: "twice"; twice: MessageKey };

export type SubmitContext = {
  // ルートの ID（アイテムの項目の名前と値）
  ids: Record<string, string>;
  // 確定を押した時点にフロントが表示していた照合の値
  check?: Record<string, string | number | null>;
  // 割り当ての受け入れの、押した時点の受け入れ先
  transfer?: { teamId: string; transferId: string };
  // 送り直しを始めた（「確定を確かめています」を出し、確定のボタンを押せなくする）
  onChecking?: () => void;
};

export type Writer<R extends RouteId> = {
  submit(op: Parameters<RouteClient<R>["call"]>[0], values: unknown, ctx: SubmitContext): Promise<WriteOutcome>;
  recheck(pending: UnconfirmedWrite): Promise<WriteOutcome>;
  // 残った件か、照合できない間に聞いた押下を、確認のダイアログの後に新しいキーで送る
  startAnew(from: UnconfirmedWrite | { op: string; values: unknown; ctx: SubmitContext }): Promise<WriteOutcome>;
};

export type WriterOptions = {
  returnTo: string;
  store: UnconfirmedStore;
  // ルートから決まるプロジェクト（アイテムが project_id を持たない操作の拒否に使う）
  routeProjectId?: string | null;
  // 端末のデータを使えないときの拒否の渡し先
  hold?: Pick<MemoryHold, "hold">;
  // 枠の操作で読み直す行（invitations.accept と、照合できない間の作る操作の一覧）のクライアント。無ければ ScreenIo の枠のクライアント
  frame?: RouteClient<"frame">;
  ops?: readonly OperationDef[];
  perfNow?: () => number;
  // ページを離れたら待ちと送り直しを止める
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
};

type Caller = (name: string, items: readonly unknown[], options?: CallOptions) => Promise<ApiReply>;
const callerOf = (client: unknown): Caller => (client as { call: Caller }).call.bind(client);

// 記録の対象。ルートの ID を名前の順に並べた JSON で、startAnew がルートの ID へ戻す
const targetOf = (ids: Record<string, string>) => JSON.stringify(Object.keys(ids).sort().map((k) => [k, ids[k]]));
const idsOfTarget = (target: string): Record<string, string> => {
  try {
    const pairs: unknown = JSON.parse(target);
    return Array.isArray(pairs) ? Object.fromEntries(pairs.filter((p): p is [string, string] => Array.isArray(p) && p.length === 2)) : {};
  } catch {
    return {};
  }
};

// 残った件のプロジェクトを見られない。送らずに、サーバーが見られない対象に返すのと同じ理由を出す
const DENIED: WriteOutcome = { kind: "rejected", status: 404, reason: "not_found", retryAfter: null };

// 送る前の記録。秘密の入力を持つ操作は、項目と入力を残さず、状態だけを読み直す
function unsentWrite(owner: SessionOwner, def: OperationDef, built: BuiltItem, input: unknown, ids: SubmitContext["ids"], routeProjectId: string | null): UnconfirmedWrite {
  const projectId = typeof built.item[PROJECT_FIELD] === "string" ? (built.item[PROJECT_FIELD] as string) : routeProjectId;
  const withBody = built.idempotencyKey !== null && !def.secretInput;
  return {
    id: built.localId,
    operation: def.name,
    userId: owner.userId,
    target: targetOf(ids),
    projectId,
    item: def.secretInput ? null : built.item,
    input: def.secretInput ? null : input,
    idempotencyKey: built.idempotencyKey,
    resend: withBody ? "with_body" : "state_only",
    phase: "sending",
    sentAt: null,
    sentPerf: null,
    lastReply: null,
  };
}

// 記録を登録できなかったときの結果
function unclaimedOutcome(got: Exclude<ClaimResult, { kind: "claimed" }>): WriteOutcome {
  switch (got.kind) {
    case "busy":
      return { kind: "busy" };
    case "session":
      return { kind: "aborted" };
    case "denied":
      return DENIED;
    case "existing":
      return { kind: "resume", pending: got.pending };
  }
}

// 送った時刻。応答の Date を読めなければ、送る前に読んだ API の時刻（読んでいなければ null）
function sentAtOf(reply: Exclude<ApiReply, { kind: "aborted" }>, apiNow: number | null): number | null {
  const date = reply.kind === "response" && reply.date !== null ? Date.parse(reply.date) : Number.NaN;
  return Number.isNaN(date) ? apiNow : date;
}

export function createWriter<R extends RouteId>(client: RouteClient<R>, io: ScreenIo, options: WriterOptions): Writer<R> {
  const ops = options.ops ?? (OPERATIONS as readonly OperationDef[]);
  const call = callerOf(client);
  const frameClient = options.frame ?? io.frame ?? null;
  const frame = frameClient === null ? null : callerOf(frameClient);
  const perfNow = options.perfNow ?? (() => performance.now());
  const sleep = options.sleep ?? sleepFor;
  const { store, signal } = options;
  const left = () => signal?.aborted === true;
  // ページを離れたか、送った後にセッションが替わった。待ちと送り直しと読み直しを止める
  const away = async (owner: SessionOwner) => left() || !(await io.auth.isCurrent(owner));

  // 送り始めたセッションのままのときだけ、結果をフロントへ渡す。替わっていれば、成功（token を含む）も失敗も渡さない
  async function forSession(run: (owner: SessionOwner) => Promise<WriteOutcome>): Promise<WriteOutcome> {
    const owner = io.auth.current();
    if (owner === null) return { kind: "aborted" };
    const outcome = await run(owner);
    const answered = outcome.kind === "confirmed" || outcome.kind === "rejected" || outcome.kind === "unconfirmed";
    return answered && !(await io.auth.isCurrent(owner)) ? { kind: "aborted" } : outcome;
  }

  // 権限の喪失を示し得る拒否を失効の処理へ渡す。端末のデータを使えるときは送信を始めた時点の番号で deny、
  // 使えないときはメモリの保留
  async function passDenied(owner: SessionOwner, def: OperationDef, item: Row, verdict: DirectVerdict, ticket: ReadTicket | null) {
    const projectId = deniedProjectOf(def, item, verdict, options.routeProjectId ?? null);
    if (projectId === null || !(await io.auth.isCurrent(owner))) return;
    if (io.device !== null) {
      if (ticket !== null) await io.device.deny(ticket, projectId);
    } else await options.hold?.hold(projectId);
  }

  // 401 を共通の関数で扱い、取り直せたら同じ本文で 1 回だけ送り直す。サインインへ移るか前のセッションなら null
  async function send(name: string, item: Row, callOptions?: CallOptions): Promise<ApiReply | null> {
    let reply = await call(name, [item], callOptions);
    for (let attempt = 0; reply.kind !== "aborted" && classifyDirect(reply, false).kind === "auth"; attempt++) {
      const handled = await handleAuthReply(reply, io.auth, options.returnTo);
      if (handled !== "retry" || attempt >= AUTH_RETRY) return null;
      reply = await call(name, [item], callOptions);
    }
    return reply;
  }

  // 期限の内と確かめてから、時刻の読み出しを始めた時点（timed）を添えて送る。送信の口が時刻の新しさの照合で
  // 送らなかった（stale-time）ときは、時刻を読み直して 1 度だけ送り直す（send.ts の送る列と同じ回数）。
  // 期限の外か期限を確かめられなければ expired
  async function sendTimed(name: string, item: Row, pending: UnconfirmedWrite): Promise<ApiReply | null | "expired"> {
    let reply: ApiReply | null = null;
    for (let read = 0; read < TIME_READS; read++) {
      const time = await io.readTime();
      const deadline = checkDeadline(
        { kind: "direct", pressedAt: pending.sentAt ?? 0, pressedFloor: null, sendStarted: true, sentAt: pending.sentAt, sentPerf: pending.sentPerf ?? undefined },
        time?.apiNow ?? null,
        io.clock.epochMs(),
        perfNow(),
      );
      if (deadline !== "send" || time === null) return "expired";
      reply = await send(name, item, { timed: { since: time.since } });
      if (reply === null || reply.kind !== "aborted" || reply.reason !== "stale-time") return reply;
    }
    return reply;
  }

  // 対象を読み直す。読めなければ undefined
  async function reread(pending: UnconfirmedWrite, sent: Row): Promise<unknown> {
    const rule = REREAD[pending.operation];
    if (rule === undefined) return undefined;
    const via = rule.via === "frame" ? frame : call;
    if (via === null) return undefined;
    const reply = await via(rule.read, [rule.itemOf(sent)]).catch(() => null);
    if (reply === null || reply.kind !== "response" || !reply.result.ok) return undefined;
    const first = reply.result.results[0] as (ItemResult & { items?: unknown[] }) | undefined;
    if (first === undefined || !first.ok) return undefined;
    return first.items ?? first.item;
  }

  async function stopAndReread(owner: SessionOwner, claim: Claim, pending: UnconfirmedWrite, sent: Row): Promise<WriteOutcome> {
    const stopped: UnconfirmedWrite = { ...pending, phase: "stopped" };
    await store.update(claim, stopped);
    const state = (await away(owner)) ? undefined : await reread(stopped, sent);
    const rule = REREAD[stopped.operation];
    // 対象が送った中身のとおりに変わっていれば、届いたとして記録を消す（応答だけを失った送信を失敗に見せない）
    const done = state === undefined ? null : (rule?.delivered?.(state, sent, io.selfName?.() ?? null) ?? null);
    if (done !== null) {
      await store.settle(claim);
      return { kind: "confirmed", item: done };
    }
    const row = judgeReread(stopped.operation, sent, stopped.lastReply, state);
    // 未適用の終了と分かった件は記録を消す。次の押下で新しいキーを作れる
    if (row === "not_confirmed") await store.settle(claim);
    // 残す件には、読み直して分かったこと（別の回答・取り下げ・まだ待っている）を添えて、保留の件の一覧に出す
    const checked = row === "not_confirmed" || rule?.checkedOf === undefined ? undefined : rule.checkedOf(state);
    const left: UnconfirmedWrite = checked === undefined ? stopped : { ...stopped, checked };
    if (checked !== undefined) await store.update(claim, left);
    const checkAt = row === "unknown" ? CHECK_AT[stopped.operation] : undefined;
    return { kind: "unconfirmed", row, state, pending: left, ...(checkAt === undefined ? {} : { checkAt }) };
  }

  const confirmed = (def: OperationDef, verdict: Extract<DirectVerdict, { kind: "confirmed" }>, resent: boolean): WriteOutcome => {
    // 送り直しの成功は、1 度だけ返す値を null にして返る
    const lost = resent && def.onceOnly.some((path) => path.split(".").reduce<unknown>((v, k) => asRow(v)?.[k], verdict.item) === null);
    return lost ? { kind: "confirmed", item: verdict.item, tokenLost: true } : { kind: "confirmed", item: verdict.item };
  };

  // 同じアイテムと同じキーで送り直す。上限・期限・送り直しをやめる応答で止め、読み直す
  async function resend(
    owner: SessionOwner,
    def: OperationDef,
    claim: Claim,
    pending: UnconfirmedWrite,
    item: Row,
    ticket: ReadTicket | null,
    // 直前の応答。確かめ直す（recheck）は待たずに 1 回だけ送るので null
    last: ApiReply | null,
    limit: number,
  ): Promise<WriteOutcome> {
    let current = pending;
    let lastReply = last;
    for (let attempt = 1; attempt <= limit; attempt++) {
      if (lastReply !== null && !(await sleep(resendWaitMs(attempt, lastReply, io.clock.epochMs()), signal))) break;
      if (await away(owner)) break;
      const reply = await sendTimed(def.name, item, current);
      if (reply === "expired") break;
      // 送っていないか、サインインへ移った。結果は分からないまま記録を残す
      if (reply === null || reply.kind === "aborted") {
        await store.update(claim, { ...current, phase: "stopped" });
        return { kind: "aborted" };
      }
      if (await away(owner)) break;
      lastReply = reply;
      const verdict = classifyDirect(reply, true);
      if (verdict.kind === "confirmed") {
        await store.settle(claim);
        return confirmed(def, verdict, true);
      }
      current = { ...current, lastReply: verdict };
      await store.update(claim, current);
      await passDenied(owner, def, item, verdict, ticket);
      if (verdict.kind === "unknown" && verdict.next === "stop") break;
    }
    return stopAndReread(owner, claim, current, current.item ?? item);
  }

  // 直に送る。初回の送信の前に記録を登録し、キーを持つ操作だけ初回の前に API の時刻を読む
  async function direct(
    owner: SessionOwner,
    def: OperationDef,
    built: BuiltItem,
    input: unknown,
    ctx: SubmitContext,
    anew: boolean,
  ): Promise<WriteOutcome> {
    const pending = unsentWrite(owner, def, built, input, ctx.ids, options.routeProjectId ?? null);
    const got = await store.claim(pending, { anew });
    if (got.kind !== "claimed") return unclaimedOutcome(got);
    const { claim } = got;

    const ticket = io.device === null ? null : await io.device.begin();
    const time = built.idempotencyKey === null ? null : await io.readTime();
    const sentPerf = perfNow();
    const reply = await send(def.name, built.item);
    if (reply === null || reply.kind === "aborted") {
      await store.release(claim);
      return { kind: "aborted" } as const;
    }
    const verdict = classifyDirect(reply, false);
    const current: UnconfirmedWrite = { ...pending, sentAt: sentAtOf(reply, time?.apiNow ?? null), sentPerf, lastReply: verdict };
    if (verdict.kind === "confirmed") {
      await store.settle(claim);
      return confirmed(def, verdict, false);
    }
    if (verdict.kind === "rejected") {
      await store.settle(claim);
      await passDenied(owner, def, built.item, verdict, ticket);
      return { kind: "rejected", status: verdict.status, reason: verdict.reason, retryAfter: verdict.retryAfter } as const;
    }
    if (REPEATABLE.has(def.name)) {
      await store.settle(claim);
      return { kind: "unconfirmed", row: "unknown", state: undefined, pending: current } as const;
    }
    await store.update(claim, current);
    // キーを持たない操作は送り直さず、対象を読み直す。セッションが替わっていれば、記録だけを残して止める
    if (built.idempotencyKey === null || (await away(owner))) return stopAndReread(owner, claim, current, built.item);
    ctx.onChecking?.();
    return resend(owner, def, claim, current, built.item, ticket, reply, RESEND_LIMIT);
  }

  // 照合できない間の押下を、聞かずに送れるか確かめる。送れるなら null
  async function pressAsk(name: string, item: Row): Promise<PressAsk | null> {
    const check = pressCheckOf(name);
    switch (check.kind) {
      case "repeatable":
        return null;
      case "ask":
        // 端末のデータを開いている途中（ほかのタブがサインインのロックを持つ間を含む）は聞かずに送る
        return io.deviceWaiting?.() === true ? null : { why: "twice", twice: check.twice };
      case "list": {
        const found = await check.find({ frame: frameClient, call }, item).catch(() => "unreadable" as const);
        if (found === null) return null;
        return found === "unreadable" ? { why: "unreadable", words: check.words } : { why: "found", words: check.words, found };
      }
    }
  }

  // 端末の送る列に置く。queued は、キャッシュして送る操作か。偽なら確定待ちに置く
  async function pressQueued(device: NonNullable<ScreenIo["device"]>, def: OperationDef, queued: boolean, built: BuiltItem, values: unknown, ctx: SubmitContext): Promise<WriteOutcome> {
    const { name } = def;
    if (missingChecks(name, ctx.check).length > 0) return { kind: "failed" };
    const draft: Draft = {
      operation: name,
      targetId: targetIdOf(def, ctx.ids),
      projectId: ctx.ids[PROJECT_FIELD] ?? options.routeProjectId ?? null,
      input: values,
      ...(ctx.check === undefined ? {} : { check: { ...ctx.check } }),
      ...(ctx.transfer === undefined ? {} : { transfer: ctx.transfer }),
      item: built.item,
      localId: built.localId,
      idempotencyKey: built.idempotencyKey,
    };
    const answerTag = await device.press(draft);
    // 端末に保存できなかった。結果は端末の帯の結果の一覧に出る
    if (answerTag === null) return { kind: "failed" };
    return queued ? { kind: "queued", answerTag } : { kind: "pending" };
  }

  async function submitWith(name: string, values: unknown, ctx: SubmitContext, anew: boolean): Promise<WriteOutcome> {
    const def = ops.find((o) => o.name === name);
    if (def === undefined) return { kind: "failed" };
    const cls = operationClassOf(name);
    const online = io.online();
    const device = io.device;
    const queueable = device !== null && (cls.class === "queued" || (cls.class === "confirm" && !online));
    if (!online && !queueable) return { kind: "offline" };

    const built = buildItem({ operation: name, fields: values, ids: ctx.ids, check: ctx.check }, { clock: io.clock, ops });
    if (!built.ok) return { kind: "failed" };

    // 照合の値を持たない冪等キーつきの操作は、照合できない間はフロントが確かめ、送ってよいと決められなければ聞く
    const noCheck = ctx.check?.["version"] === undefined;
    if (!queueable && !anew && def.idempotencyKey && noCheck && store.blinded()) {
      const ask = await pressAsk(name, built.item);
      if (ask !== null) return { kind: "ask", ask };
    }

    if (queueable) return pressQueued(device, def, cls.class === "queued", built, values, ctx);
    return forSession((owner) => direct(owner, def, built, values, ctx, anew));
  }

  return {
    submit: (op, values, ctx) => submitWith(op as string, values, ctx, false),

    async recheck(pending) {
      const def = ops.find((o) => o.name === pending.operation);
      if (def === undefined) return { kind: "failed" };
      // このタブが記録のロックを持っていなければ取り直す（別のタブが持っていれば busy）
      return forSession(async (owner) => {
        const got = await store.claim(pending);
        if (got.kind === "busy") return { kind: "busy" };
        if (got.kind === "session") return { kind: "aborted" };
        if (got.kind === "denied") return DENIED;
        const current = got.kind === "existing" ? got.pending : pending;
        const ticket = io.device === null ? null : await io.device.begin();
        if (current.resend === "with_body" && current.item !== null) {
          return resend(owner, def, got.claim, current, current.item, ticket, null, 1);
        }
        return stopAndReread(owner, got.claim, current, current.item ?? {});
      });
    },

    async startAnew(from) {
      if ("op" in from) return submitWith(from.op, from.values, from.ctx, true);
      const def = ops.find((o) => o.name === from.operation);
      if (def === undefined || from.item === null) return { kind: "failed" };
      // 残った件のアイテムから冪等キーだけを外して組み直す。残った件は保留の件の一覧に残す
      const { idempotency_key: _old, ...fields } = from.item;
      const ids = idsOfTarget(from.target);
      const built = buildItem({ operation: from.operation, fields, ids: {} }, { clock: io.clock, ops });
      if (!built.ok) return { kind: "failed" };
      return forSession((owner) => direct(owner, def, built, from.input, { ids }, true));
    },
  };
}
