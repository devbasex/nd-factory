import { z } from "zod";
import { idOf } from "../ids.ts";
import { AFTER_ROWS, itemWith, okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { authLoginPhase, authLoginProblem, authLoginState, authPublicKey, authUrl, authUserCode, ndfAccountName, ndfAuthKind, ndfAuthStatus, NDF_AUTHS_MAX, imageBuildSteps, sealedCode, unusableAuthKind, unusedAuth } from "../rows/local.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { one, uuid } from "./samples.ts";

// F34: NDF の認証を、フロントからマシンに設定する（#626。machine-auth.md の「フロントからの認証」）。始めるのも読むのも、マシンの持ち主本人のログインだけ。
// どれも指示を残すだけで、ログインはマシンの nd ランタイムが CLI で行う。認証コードはブラウザーで暗号化した暗号文だけを受け、平文を受けない
const { read, human } = ownedBy("#626");

const MACHINE = `mch_${uuid(0xe701)}`;
const LOGIN = (n: number): string => `aul_${uuid(0xe800 + n)}`;
const PUBLIC_KEY = `B${"A".repeat(86)}`;

// フロントに出すログイン 1 回か、認証を外す指示 1 回（removal）。暗号文は返さない
const login = z.strictObject({
  login_id: idOf("aul"),
  kind: ndfAuthKind,
  name: ndfAccountName.nullable(),
  removal: z.boolean(),
  state: authLoginState,
  url: authUrl.nullable(),
  user_code: authUserCode.nullable(),
  // フロントが認証コードを暗号化する公開鍵。claude で、マシンが出した後だけ
  public_key: authPublicKey.nullable(),
  problem: authLoginProblem.nullable(),
  // URL を出す前の段階（#691）。マシンがまだ受け取っていなければ null。初回の準備（image）は、イメージの組み立ての段（分からなければ null）と始めた時刻を添える
  phase: authLoginPhase.nullable(),
  build_steps: imageBuildSteps.nullable(),
  image_started_at: at.nullable(),
  // マシンが最後に準備を知らせた時刻。フロントは、受け取りも知らせも無いまま時間が経ったら、マシンが応答しないと出す
  phase_reported_at: at.nullable(),
  created_at: at,
  expires_at: at,
});
type Login = z.infer<typeof login>;

const auths = z.strictObject({
  machine_id: idOf("mch"),
  // マシンが最後に知らせた状態。まだ知らせていなければ空
  statuses: z.array(ndfAuthStatus).max(NDF_AUTHS_MAX),
  reported_at: at.nullable(),
  // 持ち主がこのマシンでは使わないと決めた認証（#896）。足りない認証に数えない
  unused: z.array(unusedAuth).max(NDF_AUTHS_MAX),
  // このマシンで動いているセッションの数。認証を外す前に、影響を知らせる
  running_sessions: z.int().min(0),
  // 期限の内のログインと、認証を外す指示（新しい順）
  logins: z.array(login).max(NDF_AUTHS_MAX),
});

const loginOf = (n: number, over: Partial<Login>): Login => ({
  login_id: LOGIN(n),
  kind: "github",
  name: null,
  removal: false,
  state: "requested",
  url: null,
  user_code: null,
  public_key: null,
  problem: null,
  phase: null,
  build_steps: null,
  image_started_at: null,
  phase_reported_at: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});

const STATUSES: z.infer<typeof ndfAuthStatus>[] = [
  { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
  {
    kind: "claude",
    name: "main",
    state: "ready",
    usage_percent: 42,
    resets_at: "2026-01-03T05:00:00.000Z",
    account: {
      kind: "oauth",
      email: "ops@example.com",
      org_name: "Acme",
      state: "usable",
      percent: 42,
      five_hour: 42,
      seven_day: 18,
      five_hour_resets_at: "2026-01-03T05:00:00.000Z",
      seven_day_resets_at: "2026-01-08T00:00:00.000Z",
      pinned: true,
      fetched_at: "2026-01-03T00:00:00.000Z",
      error: null,
    },
  },
  {
    kind: "claude",
    name: "sub",
    state: "relogin",
    usage_percent: null,
    resets_at: null,
    account: {
      kind: "oauth",
      email: "ops@example.com",
      org_name: null,
      state: "relogin",
      percent: null,
      five_hour: null,
      seven_day: null,
      five_hour_resets_at: null,
      seven_day_resets_at: null,
      pinned: false,
      fetched_at: null,
      error: "token",
    },
  },
];

const AUTH_FIELDS = z.strictObject({
  kind: ndfAuthKind,
  // Claude アカウントで要る名前。ほかの種類では省く
  name: ndfAccountName.optional(),
});
// GitHub は受けない。無いとセッションを始められない
const UNUSED_FIELDS = z.strictObject({
  kind: unusableAuthKind,
  // Claude アカウントで要る名前。ほかの種類では省く
  name: ndfAccountName.optional(),
  unused: z.boolean(),
});
const CODE_FIELDS = z.strictObject({ sealed: sealedCode });
const NO_FIELDS = z.strictObject({});
const TARGET = { machine_id: idOf("mch"), login_id: idOf("aul") };
const result = okItem(z.strictObject({ login_id: idOf("aul"), state: authLoginState }));
const target = (n: number, state: Login["state"]) => one({ login_id: LOGIN(n), state });

const START_REASONS = [
  { code: "login_in_progress", status: 409, when: "always", ground: "wait" },
  { code: "auth_name_required", status: 400, when: "always", ground: "corruption" },
] as const;

// 「この PC では使わない」の印を読み書きする操作。委任には、403 でなく 404 を返す（machine-auth.md の「この PC では使わない」）
export const HIDDEN_FROM_DELEGATION = ["ndf_auths.get", "ndf_auths.update"] as const;

export const NDF_AUTH_OPERATIONS = [
  read("ndf_auths.get", ["F34"], {
    item: z.strictObject({ machine_id: idOf("mch") }),
    result: okItem(auths),
    examples: {
      normal: [
        one({
          machine_id: MACHINE,
          statuses: STATUSES,
          reported_at: "2026-01-03T00:00:00.000Z",
          unused: [{ kind: "codex", name: null }],
          running_sessions: 1,
          logins: [loginOf(1, { kind: "claude", name: "sub", state: "waiting", url: "https://claude.example.com/oauth/authorize?code=true", public_key: PUBLIC_KEY })],
        }),
        one({ machine_id: MACHINE, statuses: STATUSES.slice(0, 1), reported_at: "2026-01-03T00:00:00.000Z", unused: [], running_sessions: 0, logins: [loginOf(2, { state: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234" })] }),
      ],
      edge: [
        one({ machine_id: MACHINE, statuses: [], reported_at: null, unused: [], running_sessions: 0, logins: [loginOf(3, { kind: "claude", name: "main", state: "failed", problem: "rejected" })] }),
        // 初回の準備中。イメージの組み立ての段を出す
        one({
          machine_id: MACHINE,
          statuses: [],
          reported_at: null,
          unused: [],
          running_sessions: 0,
          logins: [loginOf(4, { phase: "image", build_steps: { step: 3, total: 8 }, image_started_at: "2026-01-03T00:00:01.000Z", phase_reported_at: "2026-01-03T00:02:00.000Z", expires_at: "2026-01-03T00:12:00.000Z" })],
        }),
      ],
    },
  }),
  // 設定した認証を 1 つ外す。マシンが認証ボリュームから消す。同じ相手のログインか外す指示が終わっていなければ 409。
  // 使うセッションが動いている Claude アカウントは、マシンが外さずに account_in_use で知らせる
  human("ndf_auths.delete", ["F34"], "ndf_auths.get", IDEMPOTENT, {
    fields: AUTH_FIELDS,
    item: itemWith(AUTH_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: START_REASONS,
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => target(0x20 + k, "requested")), edge: [] },
  }),
  // 認証 1 つを、このマシンでは使わないと決めるか、使うに戻す（#896）。マシンには渡さず、設定した認証も外さない
  human("ndf_auths.update", ["F34"], "ndf_auths.get", {}, {
    fields: UNUSED_FIELDS,
    item: itemWith(UNUSED_FIELDS, { machine_id: idOf("mch") }),
    sameTarget: ["machine_id", "kind", "name"],
    result: okItem(z.strictObject({ machine_id: idOf("mch"), unused: z.array(unusedAuth).max(NDF_AUTHS_MAX) })),
    reasons: [{ code: "auth_name_required", status: 400, when: "always", ground: "corruption" }],
    examples: { normal: [one({ machine_id: MACHINE, unused: [{ kind: "claude", name: "sub" }] })], edge: [one({ machine_id: MACHINE, unused: [] })] },
  }),
  // 新しいログインを始める。同じ相手の閉じていないログインがあれば 409。期限切れ・取り消し・失敗の後は、新しく始め直す
  human("ndf_auth_logins.create", ["F34"], "ndf_auths.get", IDEMPOTENT, {
    fields: AUTH_FIELDS,
    item: itemWith(AUTH_FIELDS, { machine_id: idOf("mch"), idempotency_key: uuidValue }),
    sameTarget: "item",
    result,
    reasons: START_REASONS,
    examples: { normal: Array.from({ length: AFTER_ROWS }, (_, k) => target(0x10 + k, "requested")), edge: [] },
  }),
  // ブラウザーで暗号化した認証コードを渡す。マシンが受け取るか、期限の 10 分を過ぎると消える
  human("ndf_auth_logins.code", ["F34"], "ndf_auths.get", { secretInput: true }, {
    fields: CODE_FIELDS,
    item: itemWith(CODE_FIELDS, TARGET),
    sameTarget: ["login_id"],
    result,
    reasons: [{ code: "login_not_waiting", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [target(1, "sent")], edge: [] },
  }),
  // 閉じていないログインを取り消す。置いた暗号文も消す
  human("ndf_auth_logins.cancel", ["F34"], "ndf_auths.get", {}, {
    fields: NO_FIELDS,
    item: itemWith(NO_FIELDS, TARGET),
    sameTarget: ["login_id"],
    result,
    reasons: [{ code: "login_closed", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [target(1, "failed")], edge: [] },
  }),
] as const;
