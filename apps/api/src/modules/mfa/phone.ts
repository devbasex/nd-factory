import type { ItemOf } from "@nd-factory/contracts/operation";
import type { Operation } from "@nd-factory/contracts/operations";
import { expireAtSeconds } from "@nd-factory/contracts/rows/common";
import { type MfaMethodRow, mfaPhoneRequestCodec, mfaPhoneRequestKey, type MfaPhoneRequestRow, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, newPhoneNumber, newTokenSecret } from "@nd-factory/core/ids";
import type { StepUpPorts } from "@nd-factory/core/step-up";
import { asksPhone, destinationsOf } from "../notices/deliver.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { answerRefused, noticeWrite, recorded } from "./events.ts";
import { methodsOf, summaryOf, summaryWrite } from "./method-rows.ts";
import type { Passkeys } from "./passkeys.ts";
import { codeLocked, refused } from "./refusal.ts";
import { signInOf, signInRef } from "./sign-in-rows.ts";

// スマートフォンの確かめ役（docs/nd-factory/mfa-phone.md の「依頼の決まり」）。PC が依頼を作り、同じ利用者のほかのサインインが番号とパスキーの署名で答え、PC が引き換える。
// 引き換えの後の、確認済みにする処理は、種類によらない側（confirmations.ts）が行う

const REQUEST_MS = 300_000; // 5 分
// 答えた後に、PC が引き換えるために残す長さ
const REDEEM_MS = 60_000;
const REQUESTS_PER_LOCK = 5;
const LOCK_MS = 900_000; // 15 分

type Item<Name extends Operation["name"]> = ItemOf<Extract<Operation, { name: Name }>>;
type Request = Loaded<MfaPhoneRequestRow>;
type Summary = Loaded<MfaSummaryRow> | null;
type PhoneDeps = { readonly stepUp: Pick<StepUpPorts, "isBrowserConnected">; readonly passkeys: Passkeys };

export type Phone = ReturnType<typeof createPhone>;

const subjectOf = ({ operation, os, browser }: Pick<MfaPhoneRequestRow, "operation" | "os" | "browser">) => ({ operation, os, browser });
const isExpired = (ctx: HandlerContext, { expires_at }: MfaPhoneRequestRow) => Date.parse(expires_at) <= ctx.clock.epochMs();
const isCurrent = (summary: Summary, { request_id }: MfaPhoneRequestRow) => summary?.row.phone?.current.request_id === request_id;

/** そのサインインが出した、呼んだ本人の依頼。ログインを別の利用者へ移した後は、前の利用者の依頼を使わない */
async function requestFrom(ctx: HandlerContext, signIn: Parameters<typeof mfaPhoneRequestKey>[0]): Promise<Request | null> {
  const read = await load(ctx.db, mfaPhoneRequestCodec, mfaPhoneRequestKey(signIn), "users");
  return read?.row.user_id === signInOf(ctx).userId ? read : null;
}

const ownRequest = (ctx: HandlerContext) => requestFrom(ctx, signInRef(signInOf(ctx)));

/** ほかのサインインが出した、今答えられる依頼。自分が出した依頼と、済んだ・期限の切れた依頼は null */
async function answerable(ctx: HandlerContext, summary: Summary): Promise<Request | null> {
  const current = summary?.row.phone?.current;
  const me = signInRef(signInOf(ctx));
  if (current === undefined || (current.cognito_sub === me.cognito_sub && current.session_id === me.session_id)) return null;
  const read = await requestFrom(ctx, current);
  return read !== null && isCurrent(summary, read.row) && read.row.state === "waiting" && !isExpired(ctx, read.row) ? read : null;
}

const rewrite = (read: Request, change: Partial<MfaPhoneRequestRow>): TransactItem => replaceRead({ table: "users", codec: mfaPhoneRequestCodec, read, next: { ...read.row, ...change }, onConflict: "rebuild" });

const removal = ({ row, stored }: Request): TransactItem => deleteIfVersion({ table: "users", key: mfaPhoneRequestKey(row), expect: stored, onConflict: "rebuild" });

/** 依頼を 1 つ数える。5 回目から 15 分止め、止めた期限を過ぎたら 1 から数え直す */
function counted(ctx: HandlerContext, phone: MfaSummaryRow["phone"]) {
  const before = phone === undefined || phone.locked_until !== null ? 0 : phone.failed_requests;
  const failed_requests = before + 1;
  return { failed_requests, locked_until: failed_requests < REQUESTS_PER_LOCK ? null : new Date(ctx.clock.epochMs() + LOCK_MS).toISOString() };
}

export function createPhone({ stepUp, passkeys }: PhoneDeps) {
  /** 今のホスト名で使えるパスキーと、スマートフォンかタブレットの通知先の両方があるか */
  const isReady = async (ctx: HandlerContext, methods: readonly MfaMethodRow[]): Promise<boolean> =>
    passkeys.hasUsable(methods) && (await destinationsOf(ctx.db, signInOf(ctx).userId)).some(({ row }) => row.state === "active" && asksPhone(row));

  const methodRows = async (ctx: HandlerContext) => (await methodsOf(ctx.db, signInOf(ctx).userId)).map(({ row }) => row);

  const create: Handler = async (raw, ctx) => {
    const subject = subjectOf(raw as Item<"mfa_phone_requests.create">);
    const me = signInOf(ctx);
    if (await stepUp.isBrowserConnected(me)) return refused("browser_connected");
    const summary = await summaryOf(ctx.db, me.userId);
    if (!(await isReady(ctx, await methodRows(ctx)))) return refused("phone_not_ready");
    const until = summary?.row.phone?.locked_until ?? null;
    if (until !== null && Date.parse(until) > ctx.clock.epochMs()) return { result: codeLocked(until), writes: [] };

    const request_id = newId("mfp", ctx.clock);
    const number = newPhoneNumber();
    const expiresAtMs = ctx.clock.epochMs() + REQUEST_MS;
    const expires_at = new Date(expiresAtMs).toISOString();
    const columns = { ...signInRef(me), request_id, user_id: me.userId, ...subject, number, challenge: newTokenSecret(), state: "waiting" as const, method_id: null, created_at: ctx.clock.iso(), expires_at, expire_at: expireAtSeconds(expiresAtMs) };
    const before = await load(ctx.db, mfaPhoneRequestCodec, mfaPhoneRequestKey(signInRef(me)), "users");
    const count = counted(ctx, summary?.row.phone);
    return recorded(
      { event: "phone_requested", ...subject, locked_until: count.locked_until },
      {
        result: { ok: true, item: { request_id, number, expires_at } },
        writes: [
          summaryWrite(me.userId, summary, { phone: { current: { ...signInRef(me), request_id }, ...count } }, "rebuild"),
          before === null ? putIfAbsent({ table: "users", item: rowToCreate(mfaPhoneRequestCodec, { ...columns, version: 1 }), onConflict: "rebuild" }) : rewrite(before, columns),
          noticeWrite(ctx, { kind: "mfa_request" }),
        ],
      },
    );
  };

  const list: Handler = async (_item, ctx) => {
    const summary = await summaryOf(ctx.db, signInOf(ctx).userId);
    const [own, other] = await Promise.all([ownRequest(ctx), answerable(ctx, summary)]);
    const items: object[] = [];
    if (own !== null) {
      const { request_id, state, expires_at } = own.row;
      const isOpen = state === "waiting" || state === "answered";
      items.push({ role: "requester", request_id, state: !isOpen ? state : !isCurrent(summary, own.row) ? "replaced" : isExpired(ctx, own.row) ? "expired" : state, expires_at });
    }
    const options = other === null ? null : await passkeys.confirmationOptions(await methodRows(ctx), other.row.challenge);
    if (other !== null && options !== null) {
      const { request_id, created_at, expires_at } = other.row;
      items.push({ role: "answerer", request_id, ...subjectOf(other.row), created_at, expires_at, options_json: JSON.stringify(options) });
    }
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };

  const remove: Handler = async (raw, ctx) => {
    const { request_id } = raw as Item<"mfa_phone_requests.delete">;
    const own = await ownRequest(ctx);
    if (own?.row.request_id !== request_id) return refused("not_found");
    return { result: { ok: true, item: { request_id } }, writes: [removal(own)] };
  };

  const answer: Handler = async (raw, ctx) => {
    const item = raw as Item<"mfa_phone_answers.create">;
    if (await stepUp.isBrowserConnected(signInOf(ctx))) return refused("browser_connected");
    const read = await answerable(ctx, await summaryOf(ctx.db, signInOf(ctx).userId));
    // 今の依頼への答えでなければ、今の依頼には触れない
    if (read === null || read.row.request_id !== item.request_id) return answerRefused();
    const { row } = read;
    const subject = subjectOf(row);
    const done = (state: "answered" | "refused", writes: readonly TransactItem[]): HandlerOutput => ({ result: { ok: true, item: { request_id: row.request_id, state } }, writes });
    if (item.kind === "refuse") return recorded({ event: "phone_refused", ...subject }, done("refused", [rewrite(read, { state: "refused" })]));

    const signed = await passkeys.checkResponse(ctx, item.response_json, row.challenge);
    // 番号と署名のどちらが違うかは教えず、どちらでも依頼を使えなくする
    if (signed === null || item.number !== row.number) return recorded({ event: "phone_wrong", ...subject }, answerRefused([rewrite(read, { state: "wrong" })]));
    const expiresAtMs = Math.max(Date.parse(row.expires_at), ctx.clock.epochMs() + REDEEM_MS);
    const answered = rewrite(read, { state: "answered", method_id: signed.methodId, expires_at: new Date(expiresAtMs).toISOString(), expire_at: expireAtSeconds(expiresAtMs) });
    return recorded({ event: "phone_answered", ...subject, method_id: signed.methodId }, done("answered", [answered, signed.write]));
  };

  /** 答えの済んだ依頼を、出したサインインが引き換える。パスキーと認証アプリの確かめ役の checkRegistered と同じ形で返す */
  async function redeem(ctx: HandlerContext, summary: Summary, requestId: string): Promise<{ readonly ok: true; readonly methodId: Id<"mfa">; readonly writes: readonly TransactItem[] } | { readonly ok: false; readonly output: HandlerOutput }> {
    const own = await ownRequest(ctx);
    if (own === null || own.row.request_id !== requestId || !isCurrent(summary, own.row)) return { ok: false, output: answerRefused() };
    const { state, method_id } = own.row;
    if (state !== "answered" || method_id === null || isExpired(ctx, own.row)) return { ok: false, output: answerRefused() };
    return { ok: true, methodId: method_id as Id<"mfa">, writes: [removal(own)] };
  }

  return { isReady, create, list, remove, answer, redeem };
}
