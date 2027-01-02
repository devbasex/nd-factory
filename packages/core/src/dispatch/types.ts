import type { Capacity } from "@nd-factory/contracts/capacity";
import type { FeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { OperationDef } from "@nd-factory/contracts/operation";
import type { BodyFault, BodyFaultReason } from "@nd-factory/contracts/request-body";
import type { AuditBrowser, AuditContextExtension, AuditGithub, AuditMfa, AuditPlugin, AuditSaasChange, AuditSecretView, AuditSetting } from "@nd-factory/contracts/rows/audit";
import type { AuditChannel } from "../audit.ts";
import type { AuthEndpoint, AuthSetup, Principal } from "../auth/authenticate.ts";
import type { ConfirmationStage, ItemAuthz, ScopeReader } from "../authorize.ts";
import type { Clock } from "../clock.ts";
import type { TransactItem } from "../conditional-write.ts";
import type { Db, StoredRow } from "../db.ts";
import type { ItemResult } from "../idempotency.ts";
import type { Id } from "../ids.ts";
import type { Logger } from "../log.ts";
import type { StepUpPorts } from "../step-up.ts";

// 操作の振り分けの型（docs/nd-factory/detail/api.md の「流れ」）。
// MCP の型（McpCall ほか）は #11 が mcp.ts に置く（決定 7）

export type { ItemResult };

// 振り分けを通る受け口。GitHub の Webhook は操作の表の経路でないため振り分けを通らない
export type CallEndpoint = Exclude<AuthEndpoint, "github">;

// 要求全体の誤りの理由のうち、本文で決まるもの（readHttpCall の検査の順）。ダミーの送り手と同じ型を contracts から使う
export type { BodyFaultReason };

// readHttpCall が見つけた要求全体の誤り。dispatch が記録の行とともに返す（404・405 は認証の前、400 は認証の後）。404・405 は理由のコードを持たない。
// 404 は表に無い HTTP の経路で、呼び出しの操作の名前は空（記録の行の操作は null）
export type RequestFault = ({ readonly status: 400 } & BodyFault) | { readonly status: 404 | 405; readonly reason: null };

export type OperationCall = {
  readonly endpoint: CallEndpoint;
  // 入口。人の token はフロント、委任の token とミッションの証明は受け口 user で API・受け口 mcp で MCP
  readonly channel: AuditChannel;
  readonly operation: string;
  readonly token: string | null;
  // 手元の Chrome の拡張機能が付けた印の値（AGENT_CONNECTION_HEADER）。無ければ null
  readonly agentConnection?: string | null;
  // MCP の tools/call で serveMcp が決めた主体だけが入れる。あれば dispatch は認証を繰り返さない
  readonly principal?: Principal;
  readonly items: readonly unknown[];
  readonly requestId: string;
  readonly mcpClientName?: string;
  // 関数の残り時間（ミリ秒）の読み手。起点が context.getRemainingTimeInMillis を渡し、dispatch が要素ごとの前に読む
  readonly remainingMs: () => number;
  readonly fault?: RequestFault;
};

// 要求全体の誤り（application/problem+json）。reason は REQUEST_REASONS のコードで、404・405 は持たない。
// url は、ミッションの証明に閉じる操作を断ったときの、本人が押すページ。capacity は、待っても通らない上限で断ったときの、今の値・上限・減らし方
export type Problem = { readonly kind: "problem"; readonly status: number; readonly reason: string | null; readonly url?: string; readonly capacity?: Capacity };

export type DispatchResult = { readonly kind: "items"; readonly items: readonly ItemResult[] } | Problem;

export type AllowedAuthz = Extract<ItemAuthz, { decision: "allow" }>;

// 件を渡した要求元の照合の結果。committed なら渡した件がすべて確定している。ほかの 2 つではどの件も書かれていない。
// failed は渡した件の中の番号（0 始まり、小さい順）。要求元の照合の失敗は、渡した件の失敗より先に当てる
export type RequesterVerdict =
  | { readonly kind: "committed" }
  | { readonly kind: "requester_failed" }
  | { readonly kind: "write_failed"; readonly failed: readonly number[] };

// 要求の中で同期に外へ働きかける操作（logins.delete の Cognito の呼び出し・notification_targets.test の送信）が、働きかける直前に呼ぶ要求元の照合
// （docs/nd-factory/detail/api.md の「認証と主体」）。
// 引数なし: 要求元の件（人は 2 件、まだ結んでいない人の sessions.create は取り消しの行の 1 件）と、冪等キーの借りをまだ持っているかの 1 件だけのトランザクションを打ち、条件を満たさなければ false を返す。照らす件が無ければ打たずに true。
// 件を渡す: 渡した件を要求元の件と同じトランザクションで打つ。logins.delete は、最後のログインを残す条件と解除の対象を押さえる
// 解除の予約の件を渡し、committed を受けた実行だけが Cognito を呼ぶ。予約はこの照合と同じトランザクションで確定するため、2 つは食い違わない。
// 渡す件どうしは同じ行を指さない（指すと要求全体の 503）。要求元の対応の行と同じ行を指す件は、要求元の条件と 1 件にまとめる。
// 要求元の照合に失敗したとき（false・requester_failed）ハンドラーは外へ働きかけずに返し、dispatch は戻り値によらず要素を 409 state_mismatch（外れたのが借りだけなら 409 in_progress）にして何も確定しない。
// write_failed の要素の結果はハンドラーが決める。
// 表に届かなければ要求全体の 503 unavailable。このとき件が確定したかどうかは分からない（確定していることがある）。
// 呼べるのは操作の定義が外へ働きかける印（syncOutbound）を持つ操作のハンドラーだけで、印を持たない操作から呼ぶと照合を打たずに要求全体の 503 unavailable
export type CheckRequester = {
  (): Promise<boolean>;
  (writes: readonly TransactItem[]): Promise<RequesterVerdict>;
};

// もう一方のプロジェクトに残す記録。hidesActor は、操作した人がそのチームに席を持たず、だれかをそのチームの人に見せないとき
export type AuditCounterpart = { readonly projectId: Id<"prj">; readonly hidesActor: boolean };

export type HandlerContext = {
  readonly principal: Principal;
  // 要求の入口
  readonly channel: AuditChannel;
  readonly authz: AllowedAuthz;
  readonly clock: Clock;
  readonly db: Db;
  // authenticate の sessionRevokedAt（sessions.delete で取り消しの行があったときだけその revoked_at、ほかは null）
  readonly sessionRevokedAt: string | null;
  // 外へ働きかける直前の要求元の照合（CheckRequester）
  readonly checkRequester: CheckRequester;
  // 実行の ID（UUID）。dispatch がアイテムごとに 1 つ作る。同じアイテムの確定の組み直しの呼び直しでは同じ値、
  // 同じ冪等キーの送り直しと次のアイテムでは別の値になる（docs/nd-factory/detail/signin.md の「ログインを外す」）
  readonly attemptId: string;
  // 1 つの要求の中の要素どうしで共有する値。dispatch が要求ごとに 1 つ作り、要素と呼び直しをまたいで同じものを渡す。
  // 鍵はモジュールが自分の symbol で持つ（応答の全体で共有する上限の残りなど）。要求をまたいでは残らない
  readonly requestScope: Map<symbol, unknown>;
};

// 書き込みの件が外れたときの要素の結果。result は操作の契約にある失敗の結果（logins.delete の最後のログイン・logins.create の already_linked など）。
// existing は onConflict が return_existing の件で、既にある行（強い整合で読んだ行。読んだ時に無ければ null）から今回の結果を組む
export type WriteConflict = { readonly result: ItemResult } | { readonly existing: (row: StoredRow | null) => ItemResult };

// ハンドラーは状態を自分で書かない。要素の結果と組んだ書き込み（putIfAbsent・replaceIfVersion・deleteIfVersion・usageAddItem の戻り値）を返す。
// onConflict が rebuild の件だけが外れたら、dispatch が同じ要素と借りた冪等の鍵のままハンドラーを呼び直す（ハンドラーは行を読み直して組む）。
// 要求元の照らし（人の書き込み）は dispatch が足すため、ハンドラーは要求元の行を照らさない。
// conflicts は writes と同じ番号の件が外れたときの結果（無い件は onConflict の version_mismatch・state_mismatch を要素の 409 にする）。
// createdUserId は sessions.create の初回で利用者を作った要素だけが返し、記録の主体をその利用者の人にする（audit の actorOfCreatedUser）。
// unsettled はハンドラーが結果を確定できないとき（同じ冪等キーの前の実行がリースを持つ logins.delete）に立てる。dispatch は要素を 409 in_progress にし、
// result・writes・conflicts を読まず、状態の書き込み・要素の記録の行・冪等キーの済みの行を書かず、冪等キーのリースも解放しない
// afterCommit は、書き込みが確定した後に 1 回だけ呼ぶ続きの仕事。失敗しても要素の結果を変えず、呼ばれないこともあるので、
// ほかの契機（定期の処理など）が同じ所から続けられる仕事だけを置く。全部か無かの操作では呼ばない
// auditSetting は、ndf設定のどのスコープのどのキーを変えたか（auditSettings は、1 つの要素で変えたすべて）。成功した要素の記録の行に残す。
// auditSaas は、SaaS 管理の変更（SaaS オーナーを足す・外す、フラグの値、開発者モード）。成功した要素の記録の行に残し、その行は区切り SAAS に置く
// auditGithub は、本人が答えた GitHub への書き込みの宛先と答え（#1597）
// auditBrowser は、手元の Chrome へつないだ・切ったときのオリジンと理由（#2261）
// auditContextExtension は、会話の量の上限の延長の、どの待ちに何と答えたか（#2333）
// auditPlugin は、足したか更新したプラグインのリポジトリ・パスと、前と後の SHA（#2968）
// auditMfa は、多要素認証のできごと（#3713）。断った要素でも残す（コードを止めたこと）
// auditFeature は、専用の操作を呼ばずに機能を使ったときの、フィーチャートグルの名前（docs/nd-factory/feature-usage.md）
// auditSecretView は、返すシークレットの値の名前とチーム（docs/nd-factory/secret-view.md の「記録」）。読む操作のうち、これを持つ要素だけが writes を返せる。
// 記録の行と writes を 1 つのトランザクションで確定してから、値を返す
// auditCounterparts は、2 つのプロジェクトにまたがる操作の、もう一方のプロジェクト（#3674）。成功した要素の記録を、その区切りにも 1 行ずつ残す。元の行の対象のうち、プロジェクトの ID だけをその側のものに替える
export type HandlerOutput = {
  readonly result: ItemResult;
  readonly writes: readonly TransactItem[];
  readonly auditSetting?: AuditSetting;
  readonly auditSettings?: readonly AuditSetting[];
  readonly auditGithub?: AuditGithub;
  readonly auditBrowser?: AuditBrowser;
  readonly auditContextExtension?: AuditContextExtension;
  readonly auditPlugin?: AuditPlugin;
  readonly auditMfa?: AuditMfa;
  readonly auditFeature?: FeatureFlagName;
  readonly auditSecretView?: AuditSecretView;
  readonly auditSaas?: readonly AuditSaasChange[];
  readonly auditCounterparts?: readonly AuditCounterpart[];
  readonly conflicts?: readonly (WriteConflict | undefined)[];
  readonly createdUserId?: Id<"usr">;
  readonly unsettled?: true;
  readonly afterCommit?: () => Promise<void>;
};

// 要素は操作の形の正本で検証した後の値
export type Handler = (item: unknown, ctx: HandlerContext) => Promise<HandlerOutput>;

export type DispatchDeps = {
  readonly operations: readonly OperationDef[];
  // 鍵は操作の表の名前
  readonly handlers: Readonly<Record<string, Handler>>;
  readonly scope: ScopeReader;
  // 認証の依存のうち Db と席の読み手を除くもの。dispatch が下の db（委任の使った時刻の行の読み書き）と scope.seatsOf（委任した人の今の席の照らし）を渡す
  readonly auth: AuthSetup;
  readonly db: Db;
  readonly clock: Clock;
  readonly log: Logger;
  // 人の確定の段階。無ければ human とみなす（API の起点が環境変数 ND_CONFIRMATION_STAGE から決める）
  readonly confirmationStage?: ConfirmationStage;
  // 追加認証の読み手。無ければ、追加認証の要る操作（印 stepUp）をすべて断る
  readonly stepUp?: StepUpPorts;
  // フロントのオリジン。ミッションの証明を断った答えに、本人が押すページの URL を付けるのに使う。無ければ URL を付けない
  readonly webOrigin?: string | null;
};

// HTTP API（ペイロードの形式 2.0）の要求のうち、振り分けが読む所
export type HttpEvent = {
  readonly rawPath: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string;
  readonly isBase64Encoded: boolean;
  readonly requestContext: { readonly requestId: string; readonly http: { readonly method: string } };
};

export type HttpResponse = { readonly statusCode: number; readonly headers: Readonly<Record<string, string>>; readonly body: string };
