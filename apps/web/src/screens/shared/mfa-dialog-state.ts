import type { ItemOf } from "@nd-factory/contracts/operation";
import type { MfaMethodKind } from "@nd-factory/contracts/rows/mfa";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { startAuthentication, startRegistration, WebAuthnAbortService, WebAuthnError } from "@simplewebauthn/browser";
import { useEffect, useRef, useState } from "react";
import { browserEnvironment, browserName } from "../../app/browser-environment.ts";
import type { OneItem, OpNamed, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { MfaMethod, StepUpOperation, StepUpReason } from "../../app/step-up.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { MFA_PATH, sendMfa } from "./mfa-send.ts";
import { callSigned, type ItemResult } from "./reply-verdict.ts";

// 本人を確かめる・方法を登録する・登録し直すダイアログの状態（docs/nd-factory/mfa.md の「フロント」）。
// 確かめたかはサーバーだけが決め、ここは断られた理由で次に出すものを選ぶ。コードと控えのコードは、このダイアログが出ている間だけ持つ

/** ダイアログを開いた目的 */
export type MfaGoal =
  | { readonly kind: "confirm"; readonly operation: StepUpOperation; readonly reason: StepUpReason }
  | { readonly kind: "register"; readonly method: MfaMethodKind; readonly methods: readonly MfaMethod[] }
  | { readonly kind: "renew"; readonly methods: readonly MfaMethod[] };

type PasskeyPurpose = "confirm_passkey" | "register_passkey";
export type MfaView =
  | { readonly kind: "loading" }
  // isAsking は、端末の確かめの表示が出ている間
  | { readonly kind: "passkey"; readonly purpose: PasskeyPurpose; readonly isAsking: boolean; readonly error?: MessageKey }
  | { readonly kind: "code"; readonly isWrong: boolean }
  | { readonly kind: "locked"; readonly until: string | null }
  | { readonly kind: "connected" }
  | { readonly kind: "choose" }
  | { readonly kind: "app"; readonly challengeId: string; readonly expiresAt: string; readonly uri: string; readonly isWrong: boolean }
  // added は、今登録した方法。作り直したときは null
  | { readonly kind: "codes"; readonly codes: readonly string[]; readonly added: MfaMethodKind | null }
  | { readonly kind: "codesLost" }
  | { readonly kind: "lost"; readonly isWrong: boolean }
  | { readonly kind: "failed"; readonly error: MessageKey; readonly retry: (() => void) | null };

type State = {
  readonly view: MfaView;
  readonly methods: readonly MfaMethod[];
  /** 控えのコードを使った後の、登録し直しの期限 */
  readonly redoUntil: string | null;
  readonly note: MessageKey | null;
  readonly isBusy: boolean;
};

type Write = Parameters<typeof sendMfa>[2];
type Sent<N extends Write> = ItemOf<OpNamed<N>>;
/** まだ答えを送っていないパスキーの問い */
type Question = { readonly purpose: PasskeyPurpose; readonly id: string; readonly expiresAt: string; readonly options: string };

const RECOVERY_CODE = /^[A-Z0-9]{16}$/;

export const hasUsable = (methods: readonly MfaMethod[], kind: MfaMethodKind): boolean => methods.some((method) => method.kind === kind && method.usable);

/** 一覧で見分けるための名前。「Mac の Chrome」のように端末から作る */
function defaultName(kind: MfaMethodKind, t: I18n["t"]): string {
  if (kind === "totp") return t("mfaBanner.kinds.totp");
  const { os } = browserEnvironment();
  const browser = browserName();
  const osName = os === null ? null : t(`local.queue.acceptance.detail.os.${os}`);
  return osName !== null && browser !== null ? t("phoneCheck.pcName", { os: osName, browser }) : (osName ?? browser ?? t("mfaBanner.kinds.passkey"));
}

/** 端末のパスキーに答えさせる */
async function askPasskey({ purpose, options }: Question): Promise<string> {
  const optionsJSON: unknown = JSON.parse(options);
  const answer = purpose === "confirm_passkey" ? await startAuthentication({ optionsJSON: optionsJSON as Parameters<typeof startAuthentication>[0]["optionsJSON"] }) : await startRegistration({ optionsJSON: optionsJSON as Parameters<typeof startRegistration>[0]["optionsJSON"] });
  return JSON.stringify(answer);
}

type Input = { readonly goal: MfaGoal; readonly client: RouteClient<"R14">; readonly io: ScreenIo; readonly onEnd: (isDone: boolean) => void };

export function useMfaDialog({ goal, client, io, onEnd }: Input) {
  const { t } = useI18n();
  const [state, setState] = useState<State>({ view: { kind: "loading" }, methods: goal.kind === "confirm" ? [] : goal.methods, redoUntil: null, note: null, isBusy: false });
  // 待った後に、今の値で続きを決める
  const now = useRef(state);
  // 閉じるか別の方法へ移ると進む番号。前の番号で始めた結果は使わない
  const turn = useRef(0);
  const question = useRef<Question | null>(null);
  // 追加認証で断られても、同じ操作は同じキーで送り直す
  const renewKey = useRef<string | null>(null);

  const set = (patch: Partial<State>) => {
    now.current = { ...now.current, ...patch };
    setState(now.current);
  };
  const show = (view: MfaView, note: MessageKey | null = null) => set({ view, note, isBusy: false });
  const newKey = () => newIdempotencyKey(io.clock);
  const begin = (): number => {
    WebAuthnAbortService.cancelCeremony();
    return ++turn.current;
  };
  /** 方法がまだ無いか、登録し直しの途中。登録すると、控えのコードも新しくなる */
  const isFresh = () => now.current.redoUntil !== null || now.current.methods.length === 0;

  const submit = async <N extends Write>(name: N, item: Sent<N>, done: (item: OneItem<N>) => void, refused: Partial<Record<string, () => void>> = {}): Promise<void> => {
    const mine = begin();
    set({ isBusy: true });
    const sent = await sendMfa(client, io, name, item);
    if (mine !== turn.current) return;
    if (sent === null) return show({ kind: "failed", error: "mfa.unsent", retry: () => void submit(name, item, done, refused) });
    if (sent.ok) return done(sent.item);
    const own = refused[sent.reason];
    if (own !== undefined) return own();
    switch (sent.reason) {
      case "browser_connected":
        return show({ kind: "connected" });
      case "mfa_not_registered":
        set({ methods: [], redoUntil: null });
        return show({ kind: "choose" });
      case "step_up_required": {
        // 登録し直しの時間が過ぎたか、ほかのブラウザーが先に登録した
        const isOver = now.current.redoUntil !== null;
        return void confirm(isOver ? "mfa.redoOver" : null);
      }
      case "code_locked":
        return show({ kind: "locked", until: sent.lockedUntil });
      default:
        return show({ kind: "failed", error: reasonKey(sent.reason), retry: null });
    }
  };

  /** 登録した方法を読み、使えるもので確かめ始める */
  const confirm = async (note: MessageKey | null = null): Promise<void> => {
    const mine = begin();
    set({ redoUntil: null });
    show({ kind: "loading" });
    const reply = await callSigned(() => client.call("mfa_methods.list", [{}]), io, MFA_PATH);
    if (mine !== turn.current) return;
    const first = reply?.kind === "response" && reply.result.ok ? (reply.result.results[0] as ItemResult | undefined) : undefined;
    const methods = first?.ok === true ? (first.items as readonly { methods: readonly MfaMethod[] }[])[0]?.methods : undefined;
    if (methods === undefined) return show({ kind: "failed", error: "mfa.unread", retry: () => void confirm(note) });
    set({ methods });
    if (methods.length === 0) return show({ kind: "choose" }, note);
    if (hasUsable(methods, "passkey")) return passkey("confirm_passkey", note);
    otherThanPasskey(note);
  };
  const otherThanPasskey = (note: MessageKey | null = null) => show(hasUsable(now.current.methods, "totp") ? { kind: "code", isWrong: false } : { kind: "lost", isWrong: false }, note);

  /** 確かめが済んだ後に、開いた目的の続きをする */
  const proceed = () => {
    if (goal.kind === "confirm") onEnd(true);
    else if (goal.kind === "register") register(goal.method);
    else renew();
  };

  /** パスキーの問いを用意して、端末を呼び出す。使っていない問いがあれば、押した直後に呼び出せるよう何も待たない */
  const passkey = (purpose: PasskeyPurpose, note: MessageKey | null = null) => {
    const kept = question.current;
    if (kept !== null && kept.purpose === purpose && Date.parse(kept.expiresAt) > io.clock.epochMs()) return void answer(kept, note);
    show({ kind: "passkey", purpose, isAsking: true }, note);
    void submit(
      "mfa_challenges.create",
      { purpose, idempotency_key: newKey() },
      (item) => {
        if (item.kind === "passkey") void answer({ purpose, id: item.challenge_id, expiresAt: item.expires_at, options: item.options_json }, note);
      },
      { not_found: () => otherThanPasskey(note) },
    );
  };
  const answer = async (asked: Question, note: MessageKey | null): Promise<void> => {
    const mine = begin();
    const { purpose } = asked;
    question.current = asked;
    show({ kind: "passkey", purpose, isAsking: true }, note);
    let response_json: string;
    try {
      response_json = await askPasskey(asked);
    } catch (error) {
      // 始まらなかったのか、本人が閉じたのかは見分けられない。どちらも、押すと始まる表示に替える
      const isKnown = error instanceof WebAuthnError && error.code === "ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED";
      if (mine === turn.current) show({ kind: "passkey", purpose, isAsking: false, error: isKnown ? "mfa.passkey.known" : "mfa.passkey.again" });
      return;
    }
    if (mine !== turn.current) return;
    // 問いは 1 回しか使えない
    question.current = null;
    const refused = { code_invalid: () => show({ kind: "passkey", purpose, isAsking: false, error: "mfa.passkey.wrong" }) };
    const sent = { kind: "passkey", challenge_id: asked.id as `mfc_${string}`, response_json, idempotency_key: newKey() } as const;
    if (purpose === "confirm_passkey") await submit("mfa_confirmations.create", sent, proceed, refused);
    else await submit("mfa_methods.create", { ...sent, name: defaultName("passkey", t) }, registered, refused);
  };

  const register = (method: MfaMethodKind) => {
    if (method === "passkey") passkey("register_passkey");
    else void issueApp();
  };
  const issueApp = (note: MessageKey | null = null): Promise<void> => {
    show({ kind: "loading" });
    return submit("mfa_challenges.create", { purpose: "register_totp", idempotency_key: newKey() }, (item) => {
      if (item.kind !== "totp") return;
      // 送り直しの答えには、キーが入らない
      if (item.otpauth_uri === null) return show({ kind: "failed", error: "mfa.unsent", retry: () => void issueApp() });
      show({ kind: "app", challengeId: item.challenge_id, expiresAt: item.expires_at, uri: item.otpauth_uri, isWrong: false }, note);
    });
  };
  const registered = ({ kind, recovery_codes }: OneItem<"mfa_methods.create">) => {
    if (recovery_codes !== null) return show({ kind: "codes", codes: recovery_codes, added: kind });
    if (isFresh()) return show({ kind: "codesLost" });
    onEnd(true);
  };

  const renew = () => {
    renewKey.current ??= newKey();
    show({ kind: "loading" });
    void submit("mfa_recovery_codes.create", { idempotency_key: renewKey.current }, ({ recovery_codes }) => {
      renewKey.current = null;
      show(recovery_codes === null ? { kind: "codesLost" } : { kind: "codes", codes: recovery_codes, added: null });
    });
  };

  const start = () => {
    if (now.current.redoUntil !== null) return show({ kind: "choose" });
    if (goal.kind === "confirm") void confirm();
    else proceed();
  };
  const opened = useRef(false);
  useEffect(() => {
    if (!opened.current) {
      opened.current = true;
      if (goal.kind !== "confirm" || goal.reason === "step_up_required") start();
      else show({ kind: goal.reason === "mfa_not_registered" ? "choose" : "connected" });
    }
    return () => {
      // 閉じた後に届いた結果で、送り直しも登録もしない
      opened.current = false;
      begin();
    };
    // 開いたときに 1 回だけ始める。目的が替わるときは、呼び手が部品を作り直す
  }, []);

  return {
    ...state,
    /** 今の目的の始めからやり直す。Chrome を切断した後に使う */
    start,
    /** 方法がまだ無いか、登録し直しの途中 */
    isFresh: state.redoUntil !== null || state.methods.length === 0,
    passkey: (purpose: PasskeyPurpose) => passkey(purpose),
    register,
    toCode: () => {
      begin();
      show({ kind: "code", isWrong: false });
    },
    toLost: () => {
      begin();
      show({ kind: "lost", isWrong: false });
    },
    toChoose: () => {
      begin();
      show({ kind: "choose" });
    },
    sendCode: (code: string) => void submit("mfa_confirmations.create", { kind: "totp", code, idempotency_key: newKey() }, proceed, { code_invalid: () => show({ kind: "code", isWrong: true }) }),
    sendAppCode: (view: Extract<MfaView, { kind: "app" }>, code: string) =>
      void submit("mfa_methods.create", { kind: "totp", challenge_id: view.challengeId as `mfc_${string}`, name: defaultName("totp", t), code, idempotency_key: newKey() }, registered, {
        // 期限を過ぎた問いは、正しいコードでも同じ理由で断られる
        code_invalid: () => (Date.parse(view.expiresAt) <= io.clock.epochMs() ? void issueApp("mfa.app.over") : show({ ...view, isWrong: true })),
      }),
    sendRecoveryCode: (text: string) => {
      const code = text.normalize("NFKC").replaceAll(/[\s-]/g, "").toUpperCase();
      if (!RECOVERY_CODE.test(code)) return show({ kind: "lost", isWrong: true });
      void submit(
        "mfa_recoveries.create",
        { code, idempotency_key: newKey() },
        ({ expires_at }) => {
          set({ redoUntil: expires_at });
          show({ kind: "choose" });
        },
        { code_invalid: () => show({ kind: "lost", isWrong: true }) },
      );
    },
    renew,
    close: () => {
      const { view } = now.current;
      // 登録と作り直しは、コードを出した時点で済んでいる。重要な操作は、「続ける」を押したときだけ送り直す
      onEnd(goal.kind !== "confirm" && (view.kind === "codes" || view.kind === "codesLost"));
    },
    finish: () => onEnd(true),
  };
}
