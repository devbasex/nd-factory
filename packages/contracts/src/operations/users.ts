import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { SAMPLE_SELF_ID } from "./organizers.ts";

// F1・F2: サインイン・利用者・IdP のログインの組（受け持つ子 #4）。
// 画面 R14 が読み書きする操作の最初の形は #28 が書く（docs/design/api.md の分担の表）
const { read, write, human } = ownedBy("#4");

const idp = z.enum(["google", "github"]);

// 利用者のログインの組（data.md の USER#<利用者> / LOGIN#<IdP>#<主体>）。外すアイテムは一覧で読んだ bound_auth_time を持つ
const loginRow = z.strictObject({
  idp,
  subject: z.string().min(1).max(255),
  // 利用者が見分ける表示の名前（IdP が返したメールアドレス）
  account_label: z.string().min(1).max(254),
  // 今のセッションのサインインに使ったログイン。外すのは起動の組み立ての入口（unlinkCurrent）が持つ
  is_current: z.boolean(),
  bound_auth_time: at,
  // このログインの連携の解除が途中で止まっている（解除の予約がある）か。真なら画面は改めて解除する操作へ導く（#106 の決定 3）
  delete_pending: z.boolean(),
});

// 自分の利用者の行。呼び名は 0〜32 字（screens.md の R14 の行）で、空は未設定
const selfRow = z.strictObject({
  user_id: idOf("usr"),
  display_name: z.string().max(32),
  locale: z.enum(["ja", "en"]),
  time_zone: z.string().min(1).max(64),
  created_at: at,
  logins: z.array(loginRow).min(1).max(2),
  version,
});
type SelfRow = z.infer<typeof selfRow>;

const GOOGLE = { idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false } as const;
const GITHUB = { idp: "github", subject: "acme-github", account_label: "ops@example.com", is_current: false, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false } as const;

const self = (over: Partial<SelfRow>): { ok: true; item: SelfRow } => ({
  ok: true,
  item: {
    user_id: SAMPLE_SELF_ID,
    display_name: "acme",
    locale: "ja",
    time_zone: "Asia/Tokyo",
    created_at: "2026-01-02T03:04:05.000Z",
    logins: [GOOGLE, GITHUB],
    version: 1,
    ...over,
  },
});

// 外すアイテム。IdP と主体で組を指し、一覧で読んだ bound_auth_time で照らす（409 version_mismatch なら一覧を読み直す）
const LOGIN_DELETE_ITEM = z.strictObject({
  idp,
  subject: z.string().min(1).max(255),
  bound_auth_time: at,
  idempotency_key: uuidValue,
  // 結果の照会（#158 の決定 1）。真なら保存済みの結果を知るためだけの要求で、連携を解除しない。偽は受けない
  result_only: z.literal(true).optional(),
});

export const USER_OPERATIONS = [
  human("sessions.create", ["F1"], "users.get", IDEMPOTENT),
  human("sessions.delete", ["F1"], "users.get"),
  read("users.get", ["F1", "F2"], {
    item: z.strictObject({}),
    result: okItem(selfRow),
    examples: {
      normal: [self({})],
      // 呼び名は上限の 32 字で、サインインの手段は最後の 1 つだけ
      edge: [self({ display_name: "a".repeat(32), logins: [GOOGLE] })],
      // 始めたばかりの利用者。呼び名が未設定で、サインインの手段はサインインに使った 1 つだけ
      empty: self({ display_name: "", logins: [GOOGLE] }),
    },
  }),
  write("users.update", ["F2"], "manage"),
  human("login_links.create", ["F1"], "users.get", IDEMPOTENT),
  // 交換のアイテムが認可コードを含む
  human("logins.create", ["F1"], "users.get", { ...IDEMPOTENT, secretInput: true }),
  // ログインを外す処理の中で Cognito を呼ぶ（要求の中で外へ働きかける）
  human("logins.delete", ["F1"], "users.get", { ...IDEMPOTENT, ...SYNC_OUTBOUND }, {
    item: LOGIN_DELETE_ITEM,
    sameTarget: ["idp", "subject"],
    resultOnlyField: "result_only",
    // 別のログインの連携の解除の予約がある（結果の分からない解除を含む）か、同じログインの連携を別の要求が解除している最中のため、
    // Cognito を呼ばずに終わった。解除は確定していない（#106 の受け入れ条件 2）
    // result_unknown は結果の照会だけが返す。保存済みの結果が無いため、解除したかを答えられない（#158 の受け入れ条件 3）
    reasons: [
      { code: "login_delete_in_progress", status: 409, when: "always" },
      { code: "result_unknown", status: 409, when: "always" },
    ],
    result: okItem(z.strictObject({ idp, subject: z.string().min(1).max(255) })),
    examples: { normal: [{ ok: true, item: { idp: GITHUB.idp, subject: GITHUB.subject } }], edge: [] },
  }),
] as const;
