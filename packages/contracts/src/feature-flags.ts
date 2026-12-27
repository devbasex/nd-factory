import { z } from "zod";
import type { ReasonDef } from "./reasons.ts";

// フィーチャートグルの定義の表（docs/nd-factory/detail/saas-admin.md の「フラグの定義」）。環境の値は置かず、
// 名前・説明の文言のキー・既定値・種類・片付けの期限・受け持つ Issue だけを持つ。API の評価・SaaS 管理ページ・片付けの期限の検査が同じ表を引く

// 種類。リリースは新しい機能を絞り、片付けの期限を持つ。運用は外へ出るもの（通知など）を止め、片付けない
export type FlagKind = "release" | "ops";

type FlagDefinitionBase = {
  // フロントの翻訳のファイルのキー。文言そのものは定義に持たない
  readonly descriptionKey: string;
  // どの段でも値を決めていないときの値。原則 On。作りが複数の PR に分かれ、まだ通して使えない間だけ Off にし、使えるようになる PR で On にする。
  // Off のままにする例外は、理由を定義の横に書く。値を読めない・届いていないときと定義に無い名前は、この値によらず Off
  readonly defaultValue: boolean;
  // 受け持つ Issue
  readonly issue: `#${number}`;
};

export type FlagDefinition =
  // 片付けの期限は足した日から 90 日（YYYY-MM-DD）。過ぎると tools/test/feature-flag-expiry.test.ts が CI を落とす
  | (FlagDefinitionBase & { readonly kind: "release"; readonly removeBy: string })
  | (FlagDefinitionBase & { readonly kind: "ops"; readonly removeBy: null });

// フラグの名前の形（区切りの点と小文字・数字・下線）。応答の形はこれで受け、表に無い名前も通す（新しい API と古いフロント・nd ランタイムが食い違っても応答全体を捨てない）
export const FLAG_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
export const flagName = z.string().max(64).regex(FLAG_NAME);

// NDF のフラグの名前の頭。NDF の設定のキーと同じ名前で db-saas に置く。どのフラグがあるかはここに写さず、マシンから届いた `ndf settings schema` の定義から読む。
// FEATURE_FLAGS の名前には、この頭を使わない
export const NDF_FLAG_PREFIX = "features.";
export const isNdfFlagName = (name: string): boolean => name.startsWith(NDF_FLAG_PREFIX) && flagName.safeParse(name).success;

export const FEATURE_FLAGS = {
  // Web Push の通知
  "notice.web_push": { descriptionKey: "feature_flag.notice_web_push", defaultValue: true, kind: "ops", removeBy: null, issue: "#1686" },
  // Slack の通知
  "notice.slack": { descriptionKey: "feature_flag.notice_slack", defaultValue: true, kind: "ops", removeBy: null, issue: "#1686" },
  // オンボーディング（docs/nd-factory/onboarding.md の「費用とトグル」）。ミッションのセッションの「シナリオ」に並べる「新しく作る」とシナリオ
  onboarding: { descriptionKey: "feature_flag.onboarding", defaultValue: true, kind: "release", removeBy: "2027-03-21", issue: "#1813" },
  // ミッションシナリオ（docs/nd-factory/mission-scenarios.md の「費用とトグル」）。設定の手順書を、ミッションのセッションのコンテナへ置くことと、フロントの「設定を進める」の一覧と、シークレットの入力のカード
  mission_scenarios: { descriptionKey: "feature_flag.mission_scenarios", defaultValue: true, kind: "release", removeBy: "2027-03-23", issue: "#2199" },
  // 手元の Chrome（docs/nd-factory/local-browser.md）。登録の一覧・追加・変更・削除の操作
  local_browser: { descriptionKey: "feature_flag.local_browser", defaultValue: true, kind: "release", removeBy: "2027-03-23", issue: "#2206" },
  // 停止中のセッションを別の PC で再開する（docs/nd-factory/session-move.md）。再開用のコピーを作ることと、移す先の PC の指定と選択
  session_move: { descriptionKey: "feature_flag.session_move", defaultValue: true, kind: "release", removeBy: "2027-03-24", issue: "#2247" },
  // 会話の量の上限の延長（docs/nd-factory/context-extension.md）。始める指示の名乗りの印・待ちの受け取りと一覧・答えの操作
  context_extension: { descriptionKey: "feature_flag.context_extension", defaultValue: true, kind: "release", removeBy: "2027-03-24", issue: "#2333" },
  // 共有文書の要素を選んで会話の指示に添える（docs/nd-factory/element-pick.md）。共有文書の「要素を選ぶ」
  element_pick: { descriptionKey: "feature_flag.element_pick", defaultValue: true, kind: "release", removeBy: "2027-03-25", issue: "#2362" },
  // ミッションの証明の発行（docs/nd-factory/mission-freedom.md の「証明の発行」）
  mission_token: { descriptionKey: "feature_flag.mission_token", defaultValue: true, kind: "release", removeBy: "2027-03-25", issue: "#2498" },
  // コネクタ（docs/nd-factory/connectors.md）の全体。証明・中継・フロントがそろうまで通して使えないので、Off にしておく
  connectors: { descriptionKey: "feature_flag.connectors", defaultValue: false, kind: "release", removeBy: "2027-03-25", issue: "#2412" },
  // コネクタの種類ごとのトグル。相手のサービスが仕様か規約を変えたときに止めるので、片付けない。Notion は、つなぐページができるまで Off にしておく
  "connectors.notion": { descriptionKey: "feature_flag.connectors_notion", defaultValue: false, kind: "ops", removeBy: null, issue: "#2412" },
  // 受け入れテスト（docs/nd-factory/human-checks.md の「出し方」）。一覧の受け取りと読み取り。nd ランタイム・フロント・NDF の口がそろうまで通して使えないので、Off にしておく
  acceptance_tests: { descriptionKey: "feature_flag.acceptance_tests", defaultValue: false, kind: "release", removeBy: "2027-03-26", issue: "#2520" },
  // システムメッセージの履歴を見返すパネルとページと、その入口（docs/nd-factory/detail/web-ui.md の「システムメッセージの履歴」）。端末に残すことは、Off でも続ける
  message_history: { descriptionKey: "feature_flag.message_history", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#2783" },
  // ターミナルパネル（docs/nd-factory/terminal-panel.md）。開く操作。フロントのパネルができるまで通して使えないので、Off にしておく
  terminal_panel: { descriptionKey: "feature_flag.terminal_panel", defaultValue: false, kind: "release", removeBy: "2027-03-27", issue: "#1592" },
  // ローカル検証環境（docs/nd-factory/local-environment.md）。状態を読む操作と、開く・動かす・止める・消す操作。nd ランタイム・フロント・ストレージの片付けがそろうまで通して使えないので、Off にしておく
  local_environment: { descriptionKey: "feature_flag.local_environment", defaultValue: false, kind: "release", removeBy: "2027-03-27", issue: "#2792" },
  // 無くした・壊れた PC の切り離し（docs/nd-factory/pc-stop.md の「無くした・壊れた PC」）。オフラインの PC の「この PC を切り離す」と、その操作
  machine_detach: { descriptionKey: "feature_flag.machine_detach", defaultValue: true, kind: "release", removeBy: "2027-03-27", issue: "#2814" },
} as const satisfies Readonly<Record<string, FlagDefinition>>;

export type FeatureFlagName = keyof typeof FEATURE_FLAGS;

export const FEATURE_FLAG_NAMES = Object.keys(FEATURE_FLAGS) as readonly FeatureFlagName[];

// 通知先の種類ごとの、通知を止める運用のフラグ。送る関数・設定の「通知」・導入の時の移行が同じ対応を引く
export const NOTICE_FLAGS = { web_push: "notice.web_push", slack: "notice.slack" } as const satisfies Readonly<Record<"web_push" | "slack", FeatureFlagName>>;

// 会話の文を送ると使ったことになるトグル。専用の操作が無いので、送る要求に名前を添える（docs/nd-factory/feature-usage.md の「トグルと操作の対応」）
export const MESSAGE_FEATURES = ["element_pick", "onboarding", "mission_scenarios"] as const satisfies readonly FeatureFlagName[];
export type MessageFeature = (typeof MESSAGE_FEATURES)[number];

export function isFeatureFlagName(name: string): name is FeatureFlagName {
  return Object.hasOwn(FEATURE_FLAGS, name);
}

// 評価した結果の 1 件（名前と真偽だけ）。feature_flags.get の応答とハートビートの応答が同じ形で渡す
export const evaluatedFlag = z.strictObject({ name: flagName, on: z.boolean() });
export type EvaluatedFlag = z.infer<typeof evaluatedFlag>;

// 利用者のユーザーのスコープに書く NDF のフラグの 1 件（#1701）
export const ndfFlag = evaluatedFlag.refine(({ name }) => isNdfFlagName(name), { message: "NDF のフラグの名前でない" });

// 1 回の応答に載せるフラグの数の上限
export const FEATURE_FLAGS_MAX = 200;

// トグルが Off の機能の操作を断る理由。絞る操作は reasons にこれを足す
export const FEATURE_DISABLED = { code: "feature_disabled", status: 404, when: "always" } as const satisfies ReasonDef;

// 片付けの期限を過ぎたリリースのフラグの名前（today は YYYY-MM-DD。期限の日までは過ぎていない）
export function expiredReleaseFlags(flags: Readonly<Record<string, FlagDefinition>>, today: string): readonly string[] {
  return Object.entries(flags).flatMap(([name, def]) => (def.kind === "release" && def.removeBy < today ? [name] : []));
}
