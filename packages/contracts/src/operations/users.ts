import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { itemWith, okItem } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { colorTheme, conversationLanguage, environmentKind, guideMode, timeZone } from "../values.ts";
import { at, version } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { LAST_SAAS_OWNER } from "./saas.ts";
import { SAMPLE_SELF_ID } from "./organizers.ts";

// F1・F2: サインイン・利用者・IdP のログインの組（受け持つ子 #4）。
// R14 のページが読み書きする操作の最初の形は #28 が書く
const { read, write, human } = ownedBy("#4");

const idp = z.enum(["google", "github"]);

// 利用者のログインの組（rows/users.ts の USER#<利用者> / LOGIN#<IdP>#<主体>）。外すアイテムは一覧で読んだ bound_auth_time を持つ
const loginRow = z.strictObject({
  idp,
  subject: z.string().min(1).max(255),
  // 利用者が見分ける表示の名前（IdP が返したメールアドレス）
  account_label: z.string().min(1).max(254),
  // 今のセッションのサインインに使ったログイン。外すのは起動の組み立ての入口（unlinkCurrent）が持つ
  is_current: z.boolean(),
  bound_auth_time: at,
  // このログインの連携の解除が途中で止まっている（解除の予約がある）か。真ならフロントは改めて解除する操作へ導く（#106 の決定 3）
  delete_pending: z.boolean(),
  // サインインに使った Google アカウントの会社のドメイン（hd）。無ければ持たない。本人の読み出しだけが返す
  hosted_domain: z.string().min(1).max(253).optional(),
});

// 自分の利用者の行。呼び名は 0〜32 字（R14 のページの行）で、空は未設定
const selfRow = z.strictObject({
  user_id: idOf("usr"),
  display_name: z.string().max(32),
  locale: z.enum(["ja", "en"]),
  // 対話の言語。選んでいなければフロントの表示の言語（locale）を返す
  conversation_language: conversationLanguage,
  time_zone: z.string().min(1).max(64),
  // フロントの配色テーマ。選んでいなければ standard を返す
  color_theme: colorTheme,
  // 今効く進め方。選んでいないか、トグル guide.beginner_mode が Off なら standard を返す。
  // 今の API はいつも返す。前の版の API は返さないので、フロントが読めなくならないよう、無くても受ける
  guide_mode: guideMode.optional(),
  // 進め方を選んだことがあるか。まだなら、セットアップの最初に選んでもらう。前の版の API は返さない
  guide_mode_chosen: z.boolean().optional(),
  created_at: at,
  logins: z.array(loginRow).min(1).max(2),
  // 仕事のリポジトリのプロジェクト。登録していなければ（アーカイブした後も）持たない。本人の読み出しだけが返す
  work_project_id: idOf("prj").optional(),
  // SaaS オーナーのときだけ持つ（#1752）。ほかの人には、SaaS 管理があることを伝えない。
  // environment_kind は設定のファイルの環境の種類で、書いていない設置では null
  saas_admin: z.strictObject({ environment_kind: environmentKind.nullable() }).optional(),
  version,
});
type SelfRow = z.infer<typeof selfRow>;

// ログインをつなぐ流れの ID（認可の URL の state。rows/users.ts の LINK#<流れの ID>）
const LINK_ID = "01935b4e-7c2a-7d10-8f3e-00000000f0b1";

// アカウントの設定の入力欄。呼び名は 0〜32 字（空は未設定）、言語は ja か en、時刻帯は IANA の名前の形（名前の実在はハンドラーが照らす）。
// 対話の言語・配色テーマ・進め方は、渡さなければ今の値のまま変えない（この欄を知らない呼び手の更新で、選んだ値を消さない）
const UPDATE_FIELDS = z.strictObject({
  display_name: z.string().max(32),
  locale: z.enum(["ja", "en"]),
  conversation_language: conversationLanguage.optional(),
  time_zone: timeZone,
  color_theme: colorTheme.optional(),
  guide_mode: guideMode.optional(),
});

// 外すログインを持たない流れの理由。流れの行が無い・期限切れ・別のセッションの流れ・IdP の主体を引けないなど、始め直すしかない外れ
const LINK_INVALID = { code: "link_invalid", status: 409, when: "always", ground: "corruption" } as const;

// logins.create のアイテム。1 回の呼び出しに 2 種類を入れられる。
// 交換: 認可コード（code）を token に交換し、流れの行を verified へ進める（まだ結ばない）。確定: confirm: true で、利用者が確かめたアカウントを結ぶ。
// どちらも state は login_links.create が返した流れの ID
const LOGIN_EXCHANGE_ITEM = z.strictObject({ state: uuidValue, code: z.string().min(1).max(2048), idempotency_key: uuidValue });
const LOGIN_CONFIRM_ITEM = z.strictObject({ state: uuidValue, confirm: z.literal(true), idempotency_key: uuidValue });
// ログインの移しを止める、移しの元の利用者に残っているもの（#720）。teams: チームの席・machines: PC（登録の途中と削除待ちを含む）・
// logins: ほかのログインか、連携の解除の予約・delegations: 委任・notices: 通知・other: そのほかの行
const MOVE_BLOCKERS = ["teams", "machines", "logins", "delegations", "notices", "other"] as const;

// つなぐ候補のアカウントと、結んだかどうか。交換は候補（linked: false）を、確定は結んだログイン（linked: true）を返す。表示の名前は IdP が返したメールアドレス。
// move は、つなぐアカウントが別の利用者に結ばれているときだけ交換が返す。remaining が空なら、確定でログインを今の利用者へ移し、元の利用者を消す。
// 空でなければ確定を断る（409 login_not_movable）
const loginsCreateResult = z.strictObject({
  idp,
  account_label: z.string().max(254),
  linked: z.boolean(),
  move: z.strictObject({ remaining: z.array(z.enum(MOVE_BLOCKERS)).max(MOVE_BLOCKERS.length) }).optional(),
});

const GOOGLE = { idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false, hosted_domain: "example.com" } as const;
const GITHUB = { idp: "github", subject: "acme-github", account_label: "ops@example.com", is_current: false, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false } as const;

const self = (over: Partial<SelfRow>): { ok: true; item: SelfRow } => ({
  ok: true,
  item: {
    user_id: SAMPLE_SELF_ID,
    display_name: "acme",
    locale: "ja",
    conversation_language: "ja",
    time_zone: "Asia/Tokyo",
    color_theme: "standard",
    guide_mode: "standard",
    guide_mode_chosen: true,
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
  // IdP から戻った token（Authorization）で、初回・既存・付け替えを同じ操作で受け、サインインした本人の利用者の ID を返す
  // 初めて見るログインは、start_new が真のときだけ利用者を作る。無ければ何も書かずに 409 first_signin を返し、フロントが案内を出す（#720）
  human("sessions.create", ["F1"], "users.get", { ...IDEMPOTENT, ...missionClosed("/signin") }, {
    item: z.strictObject({ idempotency_key: uuidValue, start_new: z.literal(true).optional() }),
    sameTarget: "item",
    reasons: [{ code: "first_signin", status: 409, when: "always", ground: "identity" }],
    result: okItem(z.strictObject({ user_id: idOf("usr") })),
    examples: { normal: [{ ok: true, item: { user_id: SAMPLE_SELF_ID } }], edge: [] },
  }),
  // サインアウト。取り消しの行を書き、取り消した時刻を返す（期限を過ぎた token の送り直しも同じ時刻）
  human("sessions.delete", ["F1"], "users.get", {}, {
    item: z.strictObject({}),
    sameTarget: "item",
    result: okItem(z.strictObject({ revoked_at: at })),
    examples: { normal: [{ ok: true, item: { revoked_at: "2026-01-02T03:04:05.000Z" } }], edge: [] },
  }),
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
  // 呼び名・言語・対話の言語・時刻帯・配色テーマ・進め方を、読んだ版を条件に置き換える。古い版は 409 version_mismatch。
  // トグル guide.beginner_mode が Off の人が進め方を渡すと 404 feature_disabled
  write("users.update", ["F2"], "manage", {}, {
    fields: UPDATE_FIELDS,
    item: itemWith(UPDATE_FIELDS, { version }),
    // 対象は自分の行だけで ID を持たないため、同じ版の行を 2 回指す要求を断つ
    sameTarget: ["version"],
    result: okItem(z.strictObject({ version })),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [{ ok: true, item: { version: 2 } }], edge: [] },
  }),
  // つなぐ IdP を選び、Cognito の認可の URL と流れの ID を返す。設定で連携を有効にするまでは 409 link_invalid
  human("login_links.create", ["F1"], "users.get", { ...IDEMPOTENT, ...missionClosed("/me?item=logins") }, {
    item: z.strictObject({ idp, idempotency_key: uuidValue }),
    sameTarget: "item",
    reasons: [LINK_INVALID],
    result: okItem(z.strictObject({ link_id: uuidValue, authorization_url: z.url() })),
    examples: {
      normal: [{ ok: true, item: { link_id: LINK_ID, authorization_url: "https://login.example.com/oauth2/authorize?response_type=code&state=01935b4e-7c2a-7d10-8f3e-00000000f0b1" } }],
      edge: [],
    },
  }),
  // 交換のアイテムが認可コードを含む
  human("logins.create", ["F1"], "users.get", { ...IDEMPOTENT, secretInput: true, ...missionClosed("/me?item=logins") }, {
    item: z.union([LOGIN_EXCHANGE_ITEM, LOGIN_CONFIRM_ITEM]),
    sameTarget: "item",
    // account_unidentifiable: IdP がメールアドレスを返さず、利用者がどのアカウントかを確かめられない。already_linked: 選んだ IdP で既につないだアカウントが返った。
    // login_not_movable: 別の利用者に結ばれたアカウントで、その利用者にチームや PC などが残っているため、ログインを移さない（#720）
    reasons: [
      LINK_INVALID,
      { code: "already_linked", status: 409, when: "always", ground: "corruption" },
      { code: "account_unidentifiable", status: 409, when: "always", ground: "identity" },
      { code: "login_not_movable", status: 409, when: "always", ground: "irreversible" },
    ],
    result: okItem(loginsCreateResult),
    examples: {
      normal: [
        { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false } },
        { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: true } },
      ],
      // 別の空の利用者に結ばれたアカウント（移せる）と、チームと PC が残る利用者に結ばれたアカウント（移せない）
      edge: [
        { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: [] } } },
        { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: ["teams", "machines"] } } },
      ],
    },
  }),
  // ログインを外す処理の中で Cognito を呼ぶ（要求の中で外へ働きかける）
  human("logins.delete", ["F1"], "users.get", { ...IDEMPOTENT, ...SYNC_OUTBOUND }, {
    item: LOGIN_DELETE_ITEM,
    sameTarget: ["idp", "subject"],
    resultOnlyField: "result_only",
    // 別のログインの連携の解除の予約がある（結果の分からない解除を含む）か、同じログインの連携を別の要求が解除している最中のため、
    // Cognito を呼ばずに終わった。解除は確定していない（#106 の受け入れ条件 2）
    // result_unknown は結果の照会だけが返す。保存済みの結果が無いため、解除したかを答えられない（#158 の受け入れ条件 3）
    reasons: [
      { code: "login_delete_in_progress", status: 409, when: "always", ground: "wait" },
      { code: "result_unknown", status: 409, when: "always", ground: "irreversible" },
      // 最後の 1 つのログインの連携は解除できない（サインインの手段が 0 になる）
      { code: "last_login", status: 409, when: "always", ground: "irreversible" },
    ],
    result: okItem(z.strictObject({ idp, subject: z.string().min(1).max(255) })),
    examples: { normal: [{ ok: true, item: { idp: GITHUB.idp, subject: GITHUB.subject } }], edge: [] },
  }),
  // 退会（#131。docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。利用者の行・ログイン・席を消し、削除待ちの行を書く。
  // 残りの行は定期ジョブが消す。要求の中で Cognito の利用者を消す（外へ働きかける）。users.get で読んだ版で照らす
  human("users.delete", ["F2"], "users.get", { ...IDEMPOTENT, ...SYNC_OUTBOUND, ...missionClosed("/me?item=delete") }, {
    item: z.strictObject({ version, idempotency_key: uuidValue }),
    sameTarget: ["version"],
    // last_owner: ほかに持ち主のいないチームがある（先に持ち主を譲るか、チームを消す）。too_many_teams: 1 回の書き込みで外せない数の席がある（先に抜ける）。
    // login_delete_in_progress: ログインの連携の解除が途中で止まっている。last_saas_owner: 最後の SaaS オーナー（先にほかの人を SaaS オーナーにする）
    reasons: [
      { code: "last_owner", status: 409, when: "always", ground: "irreversible" },
      LAST_SAAS_OWNER,
      { code: "too_many_teams", status: 409, when: "always", ground: "capacity" },
      { code: "login_delete_in_progress", status: 409, when: "always", ground: "wait" },
    ],
    result: okItem(z.strictObject({ user_id: idOf("usr") })),
    examples: { normal: [{ ok: true, item: { user_id: SAMPLE_SELF_ID } }], edge: [] },
  }),
] as const;
