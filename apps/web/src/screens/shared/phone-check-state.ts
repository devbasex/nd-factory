import { MFA_REQUEST_NOTICE } from "@nd-factory/contracts/rows/notices";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { startAuthentication, WebAuthnAbortService } from "@simplewebauthn/browser";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { ApiReply } from "../../offline/api-transport.ts";
import { closeNotices } from "../../sw/close-notices.ts";
import { classifyRead, handleAuthReply, type ItemResult } from "./reply-verdict.ts";

// スマートフォンの確かめのページの状態（docs/nd-factory/mfa-phone.md の「スマートフォンの側」）。
// 答えは、つながっているときに人が押した分だけを送り、送れなくても後で送る列に入れない

/** 確かめのページを出すきっかけ。pressed は通知を押した、arrived は開いている間に通知が届いた */
export type PhoneAsk = { readonly by: "pressed" | "arrived" };
// active は PWA を開くか前に出したか、つながりが戻った。unsent は答えが届いたか分からない
type Cause = PhoneAsk["by"] | "active" | "unsent";

type Client = RouteClient<"R14">;
type Row = ListRow<"mfa_phone_requests.list">;
export type PhoneRequest = Extract<Row, { role: "answerer" }>;
type Answering = { readonly kind: "enter" | "again" | "checking" | "sending"; readonly request: PhoneRequest; readonly digits: string; readonly isUnsent?: boolean };
type Result = { readonly kind: "answered" | "wrong" | "refused" | "ended" };
export type Shown = Answering | Result | { readonly kind: "loading" | "error" };

const DIGITS = 2;

export const isResult = (shown: Shown): shown is Result => ["answered", "wrong", "refused", "ended"].includes(shown.kind);
// 端末の確かめか送信の途中。読み直しの結果で置き換えない
const isBusy = (shown: Shown | null): boolean => shown?.kind === "checking" || shown?.kind === "sending";

/** サインインが切れていれば取り直して、1 回だけ送り直す。送れなければ null */
async function callSigned(call: () => Promise<ApiReply>, io: ScreenIo): Promise<ApiReply | null> {
  try {
    const reply = await call();
    return (await handleAuthReply(reply, io.auth, MFA_REQUEST_NOTICE.path)) === "retry" && io.online() ? await call() : reply;
  } catch {
    return null;
  }
}

/** 今答えられる依頼。無ければ null */
async function readRequest(client: Client, io: ScreenIo): Promise<PhoneRequest | null | "unreadable"> {
  const reply = await callSigned(() => client.call("mfa_phone_requests.list", [{}]), io);
  const read = reply === null ? null : classifyRead(reply, "list");
  if (read?.kind === "empty") return null;
  if (read?.kind !== "rows") return "unreadable";
  return (read.results as readonly { items: readonly Row[] }[])[0]?.items.find((row) => row.role === "answerer") ?? null;
}

type Answer = { readonly kind: "approve"; readonly number: string; readonly response_json: string } | { readonly kind: "refuse" };

/** invalid は、番号か署名が違うか、依頼がもう使えない。unknown は、届いたか分からないか、ほかの理由で断られた */
async function sendAnswer(client: Client, io: ScreenIo, requestId: PhoneRequest["request_id"], answer: Answer): Promise<"done" | "invalid" | "unknown"> {
  const item = { ...answer, request_id: requestId, idempotency_key: newIdempotencyKey(io.clock) };
  const reply = await callSigned(() => client.call("mfa_phone_answers.create", [item]), io);
  const first = reply?.kind === "response" && reply.result.ok ? (reply.result.results[0] as ItemResult | undefined) : undefined;
  if (first?.ok === true) return "done";
  return first?.reason === "code_invalid" ? "invalid" : "unknown";
}

/** 読んだ結果の後に出すもの。人が求めていない読み出しでは、答えられる依頼があるときだけ新しく出す */
function afterRead(shown: Shown | null, read: PhoneRequest | null | "unreadable", by: Cause): Shown | null {
  if (read === "unreadable") return shown?.kind === "loading" || (shown === null && by === "arrived") ? { kind: "error" } : shown;
  if (read === null) return shown === null || isResult(shown) ? shown : { kind: "ended" };
  if (shown !== null && "request" in shown && shown.request.request_id === read.request_id) return shown;
  return { kind: "enter", request: read, digits: "", isUnsent: by === "unsent" };
}

type PhoneCheckInput = { readonly client: Client; readonly io: ScreenIo; readonly online: boolean; readonly ask: PhoneAsk | null };

export function usePhoneCheck({ client, io, online, ask }: PhoneCheckInput) {
  const [shown, setShown] = useState<Shown | null>(null);
  // 待つ間に閉じられたか、ほかの依頼に替わったかを、今の値で確かめる
  const now = useRef<Shown | null>(null);
  const reads = useRef(0);
  const taken = useRef<PhoneAsk | null>(null);
  // 端末のデータを開くと io が作り直されるので、読むきっかけには数えない
  const port = useRef(io);
  useEffect(() => {
    port.current = io;
  });

  const show = useCallback((next: Shown | null) => {
    now.current = next;
    setShown(next);
  }, []);

  const read = useCallback(
    async (by: Cause) => {
      const mine = ++reads.current;
      if ((by === "pressed" || by === "unsent") && !isBusy(now.current)) show({ kind: "loading" });
      if (!port.current.online()) return;
      const found = await readRequest(client, port.current);
      if (mine === reads.current && !isBusy(now.current)) show(afterRead(now.current, found, by));
    },
    [client, show],
  );

  // 初めに開いたとき・通知を押したとき・通知が届いたとき・つながりが戻ったとき
  useEffect(() => {
    const by = ask === null || ask === taken.current ? "active" : ask.by;
    taken.current = ask;
    void read(by);
  }, [ask, online, read]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void read("active");
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [read]);

  const send = async (from: Answering, answer: Answer) => {
    // 読んでいる途中の結果は、答える前のものなので使わない
    reads.current += 1;
    const sending: Shown = { ...from, kind: "sending" };
    show(sending);
    const sent = await sendAnswer(client, port.current, from.request.request_id, answer);
    if (sent !== "unknown") void closeNotices(MFA_REQUEST_NOTICE.tag);
    if (now.current !== sending) return;
    if (sent === "done") return show({ kind: answer.kind === "approve" ? "answered" : "refused" });
    if (sent === "invalid") {
      // 断る答えに番号は無く、期限の過ぎた依頼は、番号が合っていても同じ理由で断られる
      const isOver = answer.kind === "refuse" || Date.parse(from.request.expires_at) <= port.current.clock.epochMs();
      return show({ kind: isOver ? "ended" : "wrong" });
    }
    show({ kind: "loading" });
    await read("unsent");
  };

  // 押した操作の直後でなければ始められないブラウザーがあるので、パスキーを呼び出すまでに何も待たない
  const check = async (from: Answering) => {
    const checking: Shown = { ...from, kind: "checking" };
    show(checking);
    let response_json: string | null = null;
    try {
      const optionsJSON = JSON.parse(from.request.options_json) as Parameters<typeof startAuthentication>[0]["optionsJSON"];
      response_json = JSON.stringify(await startAuthentication({ optionsJSON }));
    } catch {
      // 始まらなかったのか、本人が閉じたのかは見分けられない。どちらも 1 回押す表示に替える
    }
    if (now.current !== checking) return;
    if (response_json !== null && port.current.online()) return send(from, { kind: "approve", number: from.digits, response_json });
    show({ ...from, kind: "again" });
    // 待つ間に、依頼が終わったか替わったかもしれない
    await read("active");
  };

  return {
    shown,
    // 続けて押されても取りこぼさないよう、今の値に足す
    press: (digit: string) => {
      const at = now.current;
      if (at?.kind !== "enter" || !port.current.online()) return;
      const next = { ...at, digits: at.digits + digit };
      if (next.digits.length < DIGITS) show(next);
      else void check(next);
    },
    erase: () => {
      const at = now.current;
      if (at?.kind === "enter") show({ ...at, digits: at.digits.slice(0, -1) });
    },
    start: (from: Answering) => void check(from),
    retype: (from: Answering) => show({ ...from, kind: "enter", digits: "" }),
    refuse: (from: Answering) => {
      if (port.current.online()) void send(from, { kind: "refuse" });
    },
    reload: () => void read("pressed"),
    close: () => {
      if (now.current?.kind === "checking") WebAuthnAbortService.cancelCeremony();
      // 読んでいる途中の結果で、閉じたページをまた出さない
      reads.current += 1;
      show(null);
    },
  };
}
