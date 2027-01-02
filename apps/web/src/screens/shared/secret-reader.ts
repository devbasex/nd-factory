import type { Clock } from "@nd-factory/core/clock";
import { useContext, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../../app/operations.ts";
import { isStepUpReason, type StepUp, StepUpContext, type StepUpReason } from "../../app/step-up.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import type { SecretHolder } from "../secret-parts.tsx";
import { handleAuthReply } from "./reply-verdict.ts";

// 登録済みのシークレットの値を読む口と、読んだ値を捨てる時機（docs/nd-factory/secret-view.md の「値の見え方」）。
// ページの読み出し（read.ts）は写しを端末に置くので使わない。値は呼び手の部品の状態にだけ渡す

/** 見せた値と、今の値を入れた欄を伏せるまでの時間。ほかのファイルではテストだけが使う @internal */
export const SECRET_SHOWN_MS = 60_000;

/** 値を出せなかった理由と次にすること。at は、また表示できる時刻 */
export type SecretReadNote = { readonly key: MessageKey; readonly at?: string };

/** left は、ページを離れたか本人の確認をやめたので、何も出さない */
type SecretRead = { readonly kind: "value"; readonly value: string; readonly version: number } | { readonly kind: "refused"; readonly note: SecretReadNote } | { readonly kind: "left" };

export type SecretReader = {
  /** 値を 1 件読む。isWanted が偽になったら、送り直さずに捨てる */
  read(secretId: string, isWanted: () => boolean): Promise<SecretRead>;
  readonly clock: Clock;
};

type ViewRoute = "R9" | "R14" | "R28";
type Ports = { readonly client: RouteClient<"R14">; readonly auth: ScreenIo["auth"]; readonly stepUp: StepUp | null; readonly holder: SecretHolder; readonly returnTo: string; readonly reload: () => void };

const LEFT = { kind: "left" } as const;
const refused = (key: MessageKey, at?: string): SecretRead => ({ kind: "refused", note: at === undefined ? { key } : { key, at } });

const FAILED = refused("screens.secretValue.failed");

type Reply = Extract<Awaited<ReturnType<Ports["client"]["call"]>>, { kind: "response" }>;

/** サインインを取り直す。送り直してよければ null */
async function signAgain(reply: Reply, { auth, returnTo }: Ports, isWanted: () => boolean): Promise<SecretRead | null> {
  const next = await handleAuthReply(reply, auth, returnTo);
  if (next === "signin" || !isWanted()) return LEFT;
  return next === "ignored" ? FAILED : null;
}

/** 本人を確かめる。送り直してよければ null */
async function confirmAgain(reason: StepUpReason, stepUp: StepUp, isWanted: () => boolean): Promise<SecretRead | null> {
  return (await stepUp({ operation: "secret_values.get", reason })) && isWanted() ? null : LEFT;
}

/** 送り直しても通らない断りを、出す理由にする */
function endOf(failure: { readonly status: number; readonly reason: string }, reload: () => void): SecretRead {
  const { status, reason } = failure;
  if (reason === "too_many_requests") {
    // 結果の型は理由ごとの追加の項目を落とすので、ここで読む
    const { retry_at } = failure as { retry_at?: string };
    return retry_at === undefined ? refused(reasonKey(reason)) : refused("screens.secretValue.limit", retry_at);
  }
  if (status !== 403 && status !== 404) return FAILED;
  // 消えたか、書き換えられる人でなくなった。今の一覧を出す
  reload();
  return refused("screens.secretValue.gone");
}

async function readValue(ports: Ports, secretId: string, isWanted: () => boolean): Promise<SecretRead> {
  const { client, stepUp, holder, reload } = ports;
  // 認証の取り直しと本人の確認は、それぞれ 1 回だけ挟んで送り直す
  let isAuthRetried = false;
  let isConfirmed = false;
  for (;;) {
    const reply = await client.call("secret_values.get", [{ ...holder, secret_id: secretId }]).catch(() => null);
    if (!isWanted()) return LEFT;
    if (reply?.kind !== "response") return FAILED;
    const { result } = reply;
    let ended: SecretRead | null;
    if (!result.ok && reply.status === 401) {
      ended = isAuthRetried ? FAILED : await signAgain(reply, ports, isWanted);
      isAuthRetried = true;
    } else {
      const first = result.ok ? result.results[0] : result;
      if (first === undefined) return FAILED;
      if (first.ok) return { kind: "value", value: first.item.value, version: first.item.version };
      if (!isStepUpReason(first.reason)) return endOf(first, reload);
      ended = stepUp === null || isConfirmed ? refused(reasonKey(first.reason)) : await confirmAgain(first.reason, stepUp, isWanted);
      isConfirmed = true;
    }
    if (ended !== null) return ended;
  }
}

/** 値を読む口。トグル mfa が Off の間は null で、呼び手は値を見る操作を何も出さない */
export function useSecretReader<R extends ViewRoute>(client: RouteClient<R>, io: ScreenIo, { holder, returnTo, reload }: Pick<Ports, "holder" | "returnTo" | "reload">): SecretReader | null {
  const isOn = useContext(FeatureFlagsContext).get("mfa") === true;
  const stepUp = useContext(StepUpContext);
  // どのルートもこの操作を持つが、型の引数のままでは絞れない
  const ports: Ports = { client: client as unknown as RouteClient<"R14">, auth: io.auth, stepUp, holder, returnTo, reload };
  return isOn ? { clock: io.clock, read: (secretId, isWanted) => readValue(ports, secretId, isWanted) } : null;
}

/** 押した操作が今も要るか。begin は、次に押すか、部品が消えるか、ページを離れるまで真を返す関数を返す。onLeave は、ページを離れるときに値を捨てる */
export function usePressed(onLeave: () => void): () => () => boolean {
  const turn = useRef(0);
  const leaving = useRef(onLeave);
  useEffect(() => {
    leaving.current = onLeave;
  });
  useEffect(() => {
    // ブラウザーの「戻る」で復元されるページは、離れた時の DOM のまま出るので、離れる前に描き直す
    const leave = () => {
      turn.current += 1;
      flushSync(() => leaving.current());
    };
    window.addEventListener("pagehide", leave);
    return () => {
      turn.current += 1;
      window.removeEventListener("pagehide", leave);
    };
  }, []);
  return () => {
    const mine = ++turn.current;
    return () => turn.current === mine;
  };
}

/** isShown の間、SECRET_SHOWN_MS たったら onExpire を呼ぶ。restart が変わると数え直す。別のタブにいた間と端末が眠っていた間も数える */
export function useExpiry(isShown: boolean, clock: Clock | undefined, onExpire: () => void, restart?: string): void {
  useEffect(() => {
    if (!isShown || clock === undefined) return;
    const until = clock.epochMs() + SECRET_SHOWN_MS;
    const timer = setTimeout(onExpire, SECRET_SHOWN_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible" && clock.epochMs() >= until) onExpire();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [isShown, clock, restart]);
}
