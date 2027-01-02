import type { ItemOf } from "@nd-factory/contracts/operation";
import type { Operation } from "@nd-factory/contracts/operations";
import { ROW_KEEP_DAYS } from "@nd-factory/contracts/rows/common";
import { MFA_METHOD_LIMITS, mfaMethodCodec, mfaMethodKey, type MfaChange, type MfaMethodKind, type MfaMethodRow, type MfaSummaryRow } from "@nd-factory/contracts/rows/mfa";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { checkStepUp, type StepUpPorts, type StepUpVerdict } from "@nd-factory/core/step-up";
import { load, type Loaded } from "../projects/rows.ts";
import { failedAtLimit } from "../teams/rules.ts";
import { issueChallenge, openChallenge } from "./challenges.ts";
import { answerRefused, reported, withChange } from "./events.ts";
import { methodsOf, summaryOf, summaryWrite } from "./method-rows.ts";
import type { Passkeys } from "./passkeys.ts";
import { isRecovering, newRecoveryCodes } from "./recovery.ts";
import { FLAG_OFF, refusal, refused } from "./refusal.ts";
import { confirmationWrite, dropRecovery, signInOf } from "./sign-in-rows.ts";
import { totpMethodIdOf, type TotpVerifier } from "./totp.ts";

// 手段の一覧・追加・名前の変更・削除（docs/nd-factory/mfa.md の「API」）。種類で変わるのは、問いの中身と答えの確かめだけである

// 帯に出す変更の古さの上限
const CHANGE_SHOWN_MS = ROW_KEEP_DAYS * 86_400_000;

type Item<Name extends Operation["name"]> = ItemOf<Extract<Operation, { name: Name }>>;
type CreateItem = Item<"mfa_methods.create">;

type MethodDeps = { readonly stepUp: StepUpPorts; readonly passkeys: Passkeys; readonly totp: TotpVerifier; readonly isPhoneReady: (ctx: HandlerContext, methods: readonly MfaMethodRow[]) => Promise<boolean> };

type Registration = {
  readonly ok: true;
  /** first は手段が 0 個の人の最初の登録、redo は控えのコードを使った後の登録し直し、add は確認済みの人の追加。extend は 2 時間を数え直す */
  readonly mode: { readonly kind: "first" | "redo" } | { readonly kind: "add"; readonly extend: () => Promise<boolean> };
  readonly summary: Loaded<MfaSummaryRow> | null;
  /** 登録した後も残る手段 */
  readonly methods: readonly MfaMethodRow[];
  /** 登録し直しで消す、前の手段のすべて */
  readonly replaced: readonly Loaded<MfaMethodRow>[];
};
type Refused = { readonly ok: false; readonly output: HandlerOutput };

/** 読んだ手段を消す件 */
const deletionOf = ({ row, stored }: Loaded<MfaMethodRow>): TransactItem => deleteIfVersion({ table: "users", key: mfaMethodKey(row), expect: stored, onConflict: "rebuild" });

const refuse = (output: HandlerOutput): Refused => ({ ok: false, output });

const shown = (passkeys: Passkeys, { method_id, name, created_at, last_used_at, credential }: MfaMethodRow) => ({ method_id, kind: credential.kind, name, created_at, last_used_at, usable: passkeys.isUsable(credential) });

/** どの条件で手段を足すか。足せなければ null。登録し直しの途中なら、確認済みでも登録し直す */
async function modeOf(ctx: HandlerContext, summary: Loaded<MfaSummaryRow> | null, verdict: Exclude<StepUpVerdict, { kind: "off" }>): Promise<Registration["mode"] | null> {
  if (verdict.kind === "reject" && verdict.reason === "mfa_not_registered") return { kind: "first" };
  if (await isRecovering(ctx, summary)) return { kind: "redo" };
  return verdict.kind === "confirmed" ? { kind: "add", extend: verdict.extend } : null;
}

/** 手段を足してよいか。通すのは、手段が 0 個・登録し直しの途中・確認済みのどれかのときだけ */
async function registrationOf(stepUp: StepUpPorts, ctx: HandlerContext, kind: MfaMethodKind): Promise<Registration | Refused> {
  const me = signInOf(ctx);
  // 判定より先に読む。判定の後に手段が増減すれば、この行の版が変わって書き込みが外れる
  const summary = await summaryOf(ctx.db, me.userId);
  const verdict = await checkStepUp(me, stepUp);
  if (verdict.kind === "off") return refuse(FLAG_OFF);
  if (verdict.kind === "reject" && (verdict.reason === "human_only" || verdict.reason === "browser_connected")) return refuse(refused(verdict.reason));
  const mode = await modeOf(ctx, summary, verdict);
  if (mode === null) return refuse(refused("step_up_required"));
  const current = await methodsOf(ctx.db, me.userId);
  const replaced = mode.kind === "redo" ? current : [];
  const methods = mode.kind === "redo" ? [] : current.map(({ row }) => row);
  const held = methods.filter(({ credential }) => credential.kind === kind).length;
  if (held >= MFA_METHOD_LIMITS[kind]) return refuse({ result: failedAtLimit(409, "mfa_method_limit", held, MFA_METHOD_LIMITS[kind]), writes: [] });
  return { ok: true, mode, summary, methods, replaced };
}

/** 答えを確かめ、手段の行に書く鍵を返す。spend は、問いを使ったことにする件 */
async function checkAnswer({ passkeys, totp }: Pick<MethodDeps, "passkeys" | "totp">, ctx: HandlerContext, item: CreateItem, { summary, methods }: Registration, methodId: Id<"mfa">): Promise<{ readonly ok: true; readonly credential: MfaMethodRow["credential"]; readonly spend: TransactItem } | Refused> {
  if (item.kind === "passkey") return passkeys.checkNew(ctx, item, methods);
  const challenge = await openChallenge(ctx, item.challenge_id, "register_totp");
  if (challenge === null) return refuse(answerRefused());
  const { secret_ciphertext } = challenge.use;
  // コードを違えても問いは残す。同じキーで、次のコードを入れ直せる
  const checked = await totp.checkNew(ctx, summary, { methodId, secretCiphertext: secret_ciphertext, code: item.code });
  return checked.ok ? { ok: true, credential: { kind: "totp", secret_ciphertext, last_step: checked.lastStep }, spend: challenge.spend } : checked;
}

const listHandler = ({ stepUp, passkeys, isPhoneReady }: MethodDeps): Handler => async (_item, ctx) => {
  const me = signInOf(ctx);
  const [methods, summary, confirmation] = await Promise.all([methodsOf(ctx.db, me.userId), summaryOf(ctx.db, me.userId), stepUp.confirmationOf(me)]);
  const untilMs = (confirmation?.lastCriticalAtMs ?? 0) + STEP_UP_LIFETIME_MS;
  const item = {
    methods: methods.map(({ row }) => shown(passkeys, row)).toSorted((a, b) => a.created_at.localeCompare(b.created_at)),
    recovery_codes_left: summary?.row.recovery_code_hashes.length ?? 0,
    confirmed_until: untilMs > ctx.clock.epochMs() ? new Date(untilMs).toISOString() : null,
    // 帯は、変えた本人のサインインには出さない。通知と同じ日数を過ぎた変更も出さない
    recent_changes: (summary?.row.recent_changes ?? []).filter((c) => c.session_id !== me.sessionId && ctx.clock.epochMs() - Date.parse(c.at) < CHANGE_SHOWN_MS).map(({ at, change }) => ({ at, change })),
    phone_ready: await isPhoneReady(ctx, methods.map(({ row }) => row)),
  };
  return { result: { ok: true, items: [item], next_cursor: null }, writes: [] };
};

const challengeHandler = ({ stepUp, passkeys, totp }: MethodDeps): Handler => async (raw, ctx) => {
  const { purpose } = raw as Item<"mfa_challenges.create">;
  const me = signInOf(ctx);
  if (purpose === "confirm_passkey") {
    if (await stepUp.isBrowserConnected(me)) return refused("browser_connected");
    const methods = (await methodsOf(ctx.db, me.userId)).map(({ row }) => row);
    if (methods.length === 0) return refused("mfa_not_registered");
    const options = await passkeys.confirmationOptions(methods);
    if (options === null) return refused("not_found");
    const { write, ...issued } = issueChallenge(ctx, { purpose, challenge: options.challenge });
    return { result: { ok: true, item: { kind: "passkey", ...issued, options_json: JSON.stringify(options) } }, writes: [write] };
  }
  const registration = await registrationOf(stepUp, ctx, purpose === "register_passkey" ? "passkey" : "totp");
  if (!registration.ok) return registration.output;
  if (purpose === "register_passkey") {
    const options = await passkeys.registrationOptions(ctx, registration.methods);
    const { write, ...issued } = issueChallenge(ctx, { purpose, challenge: options.challenge });
    return { result: { ok: true, item: { kind: "passkey", ...issued, options_json: JSON.stringify(options) } }, writes: [write] };
  }
  const challengeId = newId("mfc", ctx.clock);
  const key = await totp.issue(ctx, totpMethodIdOf(challengeId));
  const { write, ...issued } = issueChallenge(ctx, { purpose, secret_ciphertext: key.secretCiphertext }, challengeId);
  return { result: { ok: true, item: { kind: "totp", ...issued, otpauth_uri: key.otpauthUri } }, writes: [write] };
};

const createHandler = (deps: MethodDeps): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const me = signInOf(ctx);
  const registration = await registrationOf(deps.stepUp, ctx, item.kind);
  if (!registration.ok) return registration.output;
  const { mode, summary, methods, replaced } = registration;
  if (mode.kind === "add" && !(await mode.extend())) return refused("step_up_required");
  const method_id = item.kind === "totp" ? totpMethodIdOf(item.challenge_id) : newId("mfa", ctx.clock);
  const checked = await checkAnswer(deps, ctx, item, registration, method_id);
  if (!checked.ok) return checked.output;

  // 最初の登録と登録し直しでは、控えのコードを新しくし、確かめも済んだことにする
  const fresh = mode.kind === "add" ? null : newRecoveryCodes();
  const at = ctx.clock.iso();
  const columns = { user_id: me.userId, method_id, version: 1, name: item.name, created_at: at, last_used_at: null, credential: checked.credential };
  const change: MfaChange = { kind: "method_added", method: { kind: item.kind, name: item.name } };
  const writes = [
    // 登録も本人の確かめなので、コードの失敗を数え直す。最初の登録どうしが重なれば 1 つだけを通し、もう 1 つには追加認証を求める。ほかは、読み直して続ける
    summaryWrite(me.userId, summary, { method_count: methods.length + 1, failed_codes: 0, codes_locked_until: null, ...withChange(ctx, summary, change), ...(fresh === null ? {} : { recovery_code_hashes: fresh.hashes }) }, mode.kind === "first" ? "state_mismatch" : "rebuild"),
    checked.spend,
    putIfAbsent({ table: "users", item: rowToCreate(mfaMethodCodec, columns), onConflict: "fail" }),
    ...(fresh === null ? [] : [await confirmationWrite(ctx, method_id), dropRecovery(me)]),
    // 前の手段が消えるので、それで通したほかのブラウザーの確認済みも効かなくなる
    ...replaced.map(deletionOf),
  ];
  const added = { method_id, kind: item.kind, name: item.name, created_at: at, last_used_at: null, usable: true };
  return reported(
    ctx,
    { event: "method_added", kind: item.kind, method_id },
    change,
    { result: { ok: true, item: { ...added, recovery_codes: fresh?.codes ?? null } }, writes, conflicts: [refusal("step_up_required"), refusal("code_invalid")] },
  );
};

const updateHandler = ({ passkeys }: MethodDeps): Handler => async (raw, ctx) => {
  const { method_id, name } = raw as Item<"mfa_methods.update">;
  const read = await load(ctx.db, mfaMethodCodec, mfaMethodKey({ user_id: signInOf(ctx).userId, method_id }), "users");
  if (read === null) return refused("not_found");
  const next = { ...read.row, name };
  return { result: { ok: true, item: shown(passkeys, next) }, writes: [replaceRead({ table: "users", codec: mfaMethodCodec, read, next, onConflict: "rebuild" })] };
};

// 追加認証は、印 stepUp の判定が済ませている
const removeHandler: Handler = async (raw, ctx) => {
  const { method_id } = raw as Item<"mfa_methods.delete">;
  const { userId } = signInOf(ctx);
  const summary = await summaryOf(ctx.db, userId);
  const methods = await methodsOf(ctx.db, userId);
  const read = methods.find(({ row }) => row.method_id === method_id);
  if (read === undefined) return refused("not_found");
  const { kind } = read.row.credential;
  const change: MfaChange = { kind: "method_deleted", method: { kind, name: read.row.name } };
  return reported(
    ctx,
    { event: "method_deleted", kind, method_id: read.row.method_id },
    change,
    {
      result: { ok: true, item: { method_id } },
      writes: [
        // 手段が無くなれば、前の控えのコードも使えなくする。次の最初の登録で新しく作る
        summaryWrite(userId, summary, { method_count: methods.length - 1, ...(methods.length === 1 ? { recovery_code_hashes: [] } : {}), ...withChange(ctx, summary, change) }, "rebuild"),
        deletionOf(read),
      ],
    },
  );
};

export const createMethodHandlers = (deps: MethodDeps) => ({ list: listHandler(deps), challenge: challengeHandler(deps), create: createHandler(deps), update: updateHandler(deps), remove: removeHandler });
