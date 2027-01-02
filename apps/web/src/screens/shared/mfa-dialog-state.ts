import type { ItemOf } from "@nd-factory/contracts/operation";
import type { MfaMethodKind } from "@nd-factory/contracts/rows/mfa";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { startAuthentication, startRegistration, WebAuthnAbortService, WebAuthnError } from "@simplewebauthn/browser";
import { useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { browserEnvironment, browserName } from "../../app/browser-environment.ts";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { OneItem, OpNamed, RouteClient, ScreenIo } from "../../app/operations.ts";
import type { MfaMethod, MfaSummary, StepUpOperation, StepUpReason } from "../../app/step-up.ts";
import { type I18n, useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { useRememberedFlag } from "../local/remembered-flag.ts";
import { MFA_PATH, sendMfa } from "./mfa-send.ts";
import { type PhoneRow, readPhoneRows } from "./phone-requests.ts";
import { usePollWhile } from "./poll.ts";
import { callSigned, type ItemResult } from "./reply-verdict.ts";

// 本人を確かめる・方法を登録する・登録し直すダイアログの状態（docs/nd-factory/mfa.md の「フロント」）。
// 確かめたかはサーバーだけが決め、ここは断られた理由で次に出すものを選ぶ。コードと控えのコードは、このダイアログが出ている間だけ持つ

/** ダイアログを開いた目的 */
export type MfaGoal =
  | { readonly kind: "confirm"; readonly operation: StepUpOperation; readonly reason: StepUpReason }
  | { readonly kind: "register"; readonly method: MfaMethodKind; readonly methods: readonly MfaMethod[] }
  | { readonly kind: "renew"; readonly methods: readonly MfaMethod[] };

/** 確かめの依頼が通らずに終わったわけ。gone は依頼がもう無い、unsent は依頼を送れたか分からない */
export type PhoneEnd = Exclude<Extract<PhoneRow, { role: "requester" }>["state"], "waiting" | "answered"> | "gone" | "unsent";

type PasskeyPurpose = "confirm_passkey" | "register_passkey";
export type MfaView =
  | { readonly kind: "loading" }
  // isAsking は、端末の確かめの表示が出ている間
  | { readonly kind: "passkey"; readonly purpose: PasskeyPurpose; readonly isAsking: boolean; readonly error?: MessageKey }
  | { readonly kind: "code"; readonly isWrong: boolean }
  | { readonly kind: "locked"; readonly until: string | null }
  // スマートフォンで確かめる（docs/nd-factory/mfa-phone.md の「PC の側」）。番号は受け取った応答にしか無いので、この表示の間だけ持つ
  | { readonly kind: "phoneSending" }
  | { readonly kind: "phoneWait"; readonly requestId: string; readonly number: string; readonly expiresAt: string }
  | { readonly kind: "phoneEnded"; readonly why: PhoneEnd }
  | { readonly kind: "phoneLimited"; readonly until: string }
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
  /** 「スマートフォンで確かめる」を出せるか。prepare は準備が足りない、none はトグルが Off か、PC でない */
  readonly phone: "ready" | "prepare" | "none";
  /** 控えのコードを使った後の、登録し直しの期限 */
  readonly redoUntil: string | null;
  readonly note: MessageKey | null;
  readonly isBusy: boolean;
};

type Write = Parameters<typeof sendMfa>[2];
type Sent<N extends Write> = ItemOf<OpNamed<N>>;
/** まだ答えを送っていないパスキーの問い */
type Question = { readonly purpose: PasskeyPurpose; readonly id: string; readonly expiresAt: string; readonly options: string };

// 依頼の結果を読み直す間隔
const PHONE_POLL_MS = 2_000;
// この手段で通ったブラウザーに残す印。次からは、ダイアログを開いた時点で依頼を送る
const BY_PHONE_KEY = "nd-mfa-by-phone";

const RECOVERY_CODE = /^[A-Z0-9]{16}$/;

export const hasUsable = (methods: readonly MfaMethod[], kind: MfaMethodKind): boolean => methods.some((method) => method.kind === kind && method.usable);

/** 本人を確かめてから行う操作 */
export function operationOf(goal: MfaGoal): StepUpOperation {
  if (goal.kind === "confirm") return goal.operation;
  return goal.kind === "register" ? "mfa_methods.create" : "mfa_recovery_codes.create";
}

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

/** 表示と、始めた番号と、出したままの依頼。ダイアログの続きを決める下の部品が、どれも使う */
function useDialogCore({ goal, client, io }: Input) {
  const [state, setState] = useState<State>({ view: { kind: "loading" }, methods: goal.kind === "confirm" ? [] : goal.methods, phone: "none", redoUntil: null, note: null, isBusy: false });
  // 待った後に、今の値で続きを決める
  const now = useRef(state);
  // 閉じるか別の方法へ移ると進む番号。前の番号で始めた結果は使わない
  const turn = useRef(0);
  // まだ使える、自分が出した確かめの依頼
  const phoneRequest = useRef<string | null>(null);

  const set = (patch: Partial<State>) => {
    now.current = { ...now.current, ...patch };
    setState(now.current);
  };
  const show = (view: MfaView, note: MessageKey | null = null) => set({ view, note, isBusy: false });
  const newKey = () => newIdempotencyKey(io.clock);
  /** 依頼を取り消す。送れなくても、ほかの方法への切り替えを止めない */
  const cancelPhone = (requestId: string) => void sendMfa(client, io, "mfa_phone_requests.delete", { request_id: requestId as `mfp_${string}` });
  const begin = (isRedeeming = false): number => {
    WebAuthnAbortService.cancelCeremony();
    if (!isRedeeming && phoneRequest.current !== null) {
      cancelPhone(phoneRequest.current);
      phoneRequest.current = null;
    }
    return ++turn.current;
  };
  /** 方法がまだ無いか、登録し直しの途中。登録すると、控えのコードも新しくなる */
  const isFresh = () => now.current.redoUntil !== null || now.current.methods.length === 0;
  return { goal, client, io, state, now, turn, phoneRequest, set, show, newKey, cancelPhone, begin, isFresh };
}
type Core = ReturnType<typeof useDialogCore>;

/** 次の表示へ移る。note は、移った理由として添える文 */
type Next = (note?: MessageKey | null) => void;
type Submit = ReturnType<typeof submitWith>;
type PasskeyStart = (purpose: PasskeyPurpose, note?: MessageKey | null) => void;
/** 送った操作が通った後の続き */
type Ends = { readonly passed: (byPhone: boolean) => void; readonly registered: (item: OneItem<"mfa_methods.create">) => void };

/** 書く操作を 1 つ送り、断られた理由で次に出すものを選ぶ。confirm は、本人の確かめからやり直す */
function submitWith({ client, io, now, turn, set, show, begin }: Core, confirm: Next) {
  const submit = async <N extends Write>(name: N, item: Sent<N>, done: (item: OneItem<N>) => void, refused: Partial<Record<string, () => void>> = {}): Promise<void> => {
    // 引き換える依頼は取り消さない
    const mine = begin("request_id" in item);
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
        // 登録し直しの時間が過ぎたか、ほかのブラウザーで登録が変わったか、手元の Chrome をつないだ
        const isOver = now.current.redoUntil !== null;
        return void confirm(isOver ? "mfa.redoOver" : null);
      }
      case "code_locked":
        return show({ kind: "locked", until: sent.lockedUntil });
      default:
        return show({ kind: "failed", error: reasonKey(sent.reason), retry: null });
    }
  };
  return submit;
}

/** 登録した方法で確かめ始める。ほかの方法へ移る順も決める */
function confirmSteps({ client, io, now, turn, set, show, begin }: Core, phone: { readonly isOn: boolean; readonly isPreferred: boolean; readonly send: Next }, passkey: PasskeyStart) {
  /** 登録した方法を読み、使えるもので確かめ始める */
  const confirm = async (note: MessageKey | null = null): Promise<void> => {
    const mine = begin();
    set({ redoUntil: null });
    show({ kind: "loading" });
    const reply = await callSigned(() => client.call("mfa_methods.list", [{}]), io, MFA_PATH);
    if (mine !== turn.current) return;
    const first = reply?.kind === "response" && reply.result.ok ? (reply.result.results[0] as ItemResult | undefined) : undefined;
    const summary = first?.ok === true ? (first.items as readonly MfaSummary[])[0] : undefined;
    if (summary === undefined) return show({ kind: "failed", error: "mfa.unread", retry: () => void confirm(note) });
    const { methods, phone_ready } = summary;
    // スマートフォンとタブレットは、その端末のパスキーで直に答えられる
    const isOffered = phone.isOn && !["phone", "tablet"].includes(browserEnvironment().device);
    set({ methods, phone: !isOffered ? "none" : phone_ready ? "ready" : "prepare" });
    if (methods.length === 0) return show({ kind: "choose" }, note);
    if (phone.isPreferred && now.current.phone === "ready") return phone.send(note);
    otherThanPhone(note);
  };
  const otherThanPhone = (note: MessageKey | null = null) => (hasUsable(now.current.methods, "passkey") ? passkey("confirm_passkey", note) : otherThanPasskey(note));
  const otherThanPasskey = (note: MessageKey | null = null) => show(hasUsable(now.current.methods, "totp") ? { kind: "code", isWrong: false } : { kind: "lost", isWrong: false }, note);
  return { confirm, otherThanPhone, otherThanPasskey };
}

/** スマートフォンで確かめる。出した依頼の結果を読み直し、答えが届いたら引き換える */
function usePhoneSteps({ goal, client, io, state, now, turn, phoneRequest, set, show, newKey, cancelPhone, begin }: Core, submit: Submit, { passed, otherThanPhone }: Pick<Ends, "passed"> & { readonly otherThanPhone: Next }) {
  /** 確かめの依頼を出し、番号を受け取る */
  const sendPhone = async (note: MessageKey | null = null): Promise<void> => {
    const mine = begin();
    show({ kind: "phoneSending" }, note);
    const sent = await sendMfa(client, io, "mfa_phone_requests.create", { operation: operationOf(goal), os: browserEnvironment().os, browser: browserName(), idempotency_key: newKey() });
    if (mine !== turn.current) {
      // 送っている間に、ほかの方法へ切り替えたか閉じた
      if (sent?.ok === true) cancelPhone(sent.item.request_id);
      return;
    }
    // 番号は 1 回しか返らないので、受け取れなければ新しい依頼を出し直す
    if (sent === null) return show({ kind: "phoneEnded", why: "unsent" });
    if (sent.ok) {
      const { request_id, number, expires_at } = sent.item;
      if (number === null) return show({ kind: "phoneEnded", why: "unsent" });
      phoneRequest.current = request_id;
      return show({ kind: "phoneWait", requestId: request_id, number, expiresAt: expires_at }, note);
    }
    if (sent.reason === "browser_connected") return show({ kind: "connected" });
    if (sent.reason === "code_locked" && sent.lockedUntil !== null) return show({ kind: "phoneLimited", until: sent.lockedUntil });
    if (sent.reason === "phone_not_ready" || sent.reason === "feature_disabled") {
      set({ phone: sent.reason === "phone_not_ready" ? "prepare" : "none" });
      return otherThanPhone(note);
    }
    show({ kind: "phoneEnded", why: "unsent" });
  };
  const endPhone = (why: PhoneEnd) => {
    phoneRequest.current = null;
    show({ kind: "phoneEnded", why });
  };
  const readPhone = async (): Promise<void> => {
    const { view, isBusy } = now.current;
    if (view.kind !== "phoneWait" || isBusy) return;
    const { requestId, expiresAt } = view;
    const mine = turn.current;
    const rows = await readPhoneRows(client, io, MFA_PATH);
    // 引き換えを始めると番号が進むので、重なった読み直しは 2 度引き換えない
    if (mine !== turn.current) return;
    const isOver = Date.parse(expiresAt) <= io.clock.epochMs();
    if (rows === null) return isOver ? endPhone("expired") : undefined;
    const own = rows.find((row) => row.role === "requester");
    // 同じブラウザーの別のタブが出すと、行ごと新しい依頼に替わる
    if (own === undefined) return endPhone(isOver ? "expired" : "gone");
    if (own.request_id !== requestId) return endPhone("replaced");
    if (own.state === "waiting") return;
    if (own.state !== "answered") return endPhone(own.state);
    await submit("mfa_confirmations.create", { kind: "phone", request_id: own.request_id, idempotency_key: newKey() }, () => passed(true), { code_invalid: () => endPhone("gone") });
  };
  const isWaiting = state.view.kind === "phoneWait" && !state.isBusy;
  usePollWhile(() => void readPhone(), isWaiting, PHONE_POLL_MS, io);
  // 隠れている間は読まないので、見えたらすぐ読む
  const onVisible = useEffectEvent(() => {
    if (document.visibilityState === "visible" && io.online()) void readPhone();
  });
  useEffect(() => {
    if (!isWaiting) return;
    const listen = () => onVisible();
    document.addEventListener("visibilitychange", listen);
    return () => document.removeEventListener("visibilitychange", listen);
  }, [isWaiting]);
  return sendPhone;
}

/** 端末のパスキーで確かめるか、登録する */
function usePasskeySteps({ io, turn, show, newKey, begin }: Core, submit: Submit, { passed, registered, otherThanPasskey }: Ends & { readonly otherThanPasskey: Next }, t: I18n["t"]): PasskeyStart {
  const question = useRef<Question | null>(null);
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
    if (purpose === "confirm_passkey") await submit("mfa_confirmations.create", sent, () => passed(false), refused);
    else await submit("mfa_methods.create", { ...sent, name: defaultName("passkey", t) }, registered, refused);
  };
  return passkey;
}

/** 認証アプリの問いと、作り直した控えのコードを出す */
function useIssueSteps({ show, newKey }: Core, submit: Submit) {
  // 追加認証で断られても、同じ操作は同じキーで送り直す
  const renewKey = useRef<string | null>(null);
  const issueApp = (note: MessageKey | null = null): Promise<void> => {
    show({ kind: "loading" });
    return submit("mfa_challenges.create", { purpose: "register_totp", idempotency_key: newKey() }, (item) => {
      if (item.kind !== "totp") return;
      // 送り直しの答えには、キーが入らない
      if (item.otpauth_uri === null) return show({ kind: "failed", error: "mfa.unsent", retry: () => void issueApp() });
      show({ kind: "app", challengeId: item.challenge_id, expiresAt: item.expires_at, uri: item.otpauth_uri, isWrong: false }, note);
    });
  };
  const renew = () => {
    renewKey.current ??= newKey();
    show({ kind: "loading" });
    void submit("mfa_recovery_codes.create", { idempotency_key: renewKey.current }, ({ recovery_codes }) => {
      renewKey.current = null;
      show(recovery_codes === null ? { kind: "codesLost" } : { kind: "codes", codes: recovery_codes, added: null });
    });
  };
  return { issueApp, renew };
}

/** 人が入れたコードを送る */
function codeSteps({ io, set, show, newKey }: Core, submit: Submit, { passed, registered, issueApp }: Ends & { readonly issueApp: Next }, t: I18n["t"]) {
  return {
    sendCode: (code: string) => void submit("mfa_confirmations.create", { kind: "totp", code, idempotency_key: newKey() }, () => passed(false), { code_invalid: () => show({ kind: "code", isWrong: true }) }),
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
  };
}

export function useMfaDialog(input: Input) {
  const { goal, io, onEnd } = input;
  const { t } = useI18n();
  const isOn = useContext(FeatureFlagsContext).get("mfa_phone") === true;
  const [isPreferred, rememberByPhone] = useRememberedFlag(BY_PHONE_KEY);
  const core = useDialogCore(input);
  const { state, now, phoneRequest, show, begin, isFresh } = core;

  /** 確かめが通った。使った方法を、次に開いたときのために覚える */
  const passed = (byPhone: boolean) => {
    phoneRequest.current = null;
    rememberByPhone(byPhone);
    proceed();
  };
  /** 確かめが済んだ後に、開いた目的の続きをする */
  const proceed = () => {
    if (goal.kind === "confirm") onEnd(true);
    else if (goal.kind === "register") register(goal.method);
    else renew();
  };
  const registered = ({ kind, recovery_codes }: OneItem<"mfa_methods.create">) => {
    if (recovery_codes !== null) return show({ kind: "codes", codes: recovery_codes, added: kind });
    if (isFresh()) return show({ kind: "codesLost" });
    onEnd(true);
  };

  // 互いの続きを呼ぶので、後で作るものは、呼ぶときに引く
  const submit = submitWith(core, (note) => void confirm(note));
  const { issueApp, renew } = useIssueSteps(core, submit);
  const sendPhone = usePhoneSteps(core, submit, { passed, otherThanPhone: (note) => otherThanPhone(note) });
  const passkey = usePasskeySteps(core, submit, { passed, registered, otherThanPasskey: (note) => otherThanPasskey(note) }, t);
  const { confirm, otherThanPhone, otherThanPasskey } = confirmSteps(core, { isOn, isPreferred, send: (note) => void sendPhone(note) }, passkey);
  const register = (method: MfaMethodKind) => {
    if (method === "passkey") passkey("register_passkey");
    else void issueApp();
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
    sendPhone: () => void sendPhone(),
    /** 依頼に答えられる残りの時間 */
    leftMs: (expiresAt: string) => Math.max(0, Date.parse(expiresAt) - io.clock.epochMs()),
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
    ...codeSteps(core, submit, { passed, registered, issueApp }, t),
    renew,
    close: () => {
      const { view } = now.current;
      // 登録と作り直しは、コードを出した時点で済んでいる。重要な操作は、「続ける」を押したときだけ送り直す
      onEnd(goal.kind !== "confirm" && (view.kind === "codes" || view.kind === "codesLost"));
    },
    finish: () => onEnd(true),
  };
}
