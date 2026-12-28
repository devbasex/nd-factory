// 利用者に見える文で、言い換えた前の語（#690・#736）。フロントの文言（apps/web/src/i18n/ の日本語）・拡張機能の文言・通知の文・nd ランタイムの出力の
// テストがこの一覧を読み、どれかが戻ると落ちる。コードのコメント・識別子・設計の文書は対象にしない

export type RetiredWord = {
  /** 言い換えた前の語に当たる形 */
  readonly pattern: RegExp;
  /** 代わりに使う語 */
  readonly use: string;
};

export const RETIRED_WORDS: readonly RetiredWord[] = [
  // オーナーが決めた言い方
  { pattern: /持ち主/u, use: "オーナー" },
  { pattern: /結[ぶべびん]/u, use: "GitHub App 連携・GitHub App に接続" },
  { pattern: /導入/u, use: "インストール" },
  { pattern: /マシン/u, use: "所有PC・PC・このPC" },
  { pattern: /手元/u, use: "PC・セッション" },
  // 設定の区分「アカウント」の前の名前（#851）
  { pattern: /自分の設定|「自分」|^自分$/u, use: "設定の「アカウント」" },
  // GitHub 連携
  { pattern: /運用の担当者|承認を頼/u, use: "運用担当者・承認を依頼" },
  // 所有PC のコンテナ（#931）。「ndfコンテナ」は送信と回答もできるもの、「その他のコンテナ」はほか（表示のみを含む。#956）
  { pattern: /開発コンテナ/u, use: "ndfコンテナ・その他のコンテナ・自分で作成したコンテナ" },
  // チーム・プロジェクト
  { pattern: /席/u, use: "メンバー" },
  { pattern: /招(?!待)/u, use: "招待" },
  { pattern: /招待を受け|受けられています/u, use: "招待を承認・参加済み・すでに使われています" },
  { pattern: /加わ|加えた/u, use: "参加" },
  { pattern: /呼び名/u, use: "表示名" },
  { pattern: /作(?:る|り直|った|れ|られ)/u, use: "作成・再作成" },
  { pattern: /変え/u, use: "変更" },
  // パネルの「⋯」の「（ペインの名前）へ移す」は、プロジェクトの移管でなく、パネルを動かす操作の名前なので、そのまま出す（#2237）
  { pattern: /(?<!\{\{pane\}\}へ)移す|移し|移行|移せ/u, use: "移管" },
  { pattern: /割り当てた/u, use: "所属チーム" },
  { pattern: /主のリポジトリ|サブのリポジトリ/u, use: "メインリポジトリ・サブリポジトリ" },
  { pattern: /(?<!除)外[すしせさ]/u, use: "削除・連携を解除・アンインストール" },
  { pattern: /足[すしせさ]/u, use: "追加" },
  { pattern: /立てた人/u, use: "作成者" },
  // サインイン・通知・委任
  { pattern: /委任/u, use: "Personal Access Token" },
  { pattern: /手段/u, use: "サインイン方法・モデルの利用方法" },
  { pattern: /つな/u, use: "連携・接続・オンライン・オフライン" },
  { pattern: /写[すしさ]/u, use: "コピー" },
  { pattern: /試しの/u, use: "テスト通知" },
  { pattern: /時刻帯/u, use: "タイムゾーン" },
  { pattern: /利用者の ID/u, use: "ユーザー ID" },
  { pattern: /クライアントの名前/u, use: "クライアント名" },
  // 承認・質問
  { pattern: /対応を待つもの|人を待つもの|対応待ち/u, use: "承認待ち・問い合わせ" },
  { pattern: /(?<![問課])題/u, use: "タイトル" },
  { pattern: /答え/u, use: "回答" },
  { pattern: /問い(?!合わせ)/u, use: "質問" },
  { pattern: /要約値/u, use: "ハッシュ値" },
  { pattern: /出した元|待ち始め/u, use: "依頼元・待機開始" },
  { pattern: /未検証の危険/u, use: "未検証のリスク" },
  { pattern: /変更の量/u, use: "変更量" },
  { pattern: /(?<!受け)取れませんでした/u, use: "取得できませんでした" },
  { pattern: /は知らせません|知らな/u, use: "対応していません・未対応" },
  { pattern: /抜粋を切|伏せ/u, use: "抜粋を省略・隠しました" },
  // マシン・セッション・キュー
  { pattern: /打[っつちた]/u, use: "実行・入力" },
  // 「入れ替える」は、前の値を新しい値に替えること（docs/nd-factory/secrets-page.md）で、入力ともインストールとも違う
  // 「計画に入れる」は、Issue を計画の順番に加える操作の名前なので、そのまま出す（#2616）
  // 「前に入れたもの」は、プラグインを読めないときに、今も使えるものを伝える文（docs/nd-factory/plugins.md の「様子」）
  { pattern: /(?<!受け|計画に|前に)入れ(?!替)/u, use: "インストール・入力" },
  { pattern: /要[りるら]/u, use: "必要" },
  // 「課題発見」は用語集にある巡回の種類の名前なので、そのまま出す
  { pattern: /課題(?!発見)/u, use: "Issue" },
  { pattern: /流[すしせさ]/u, use: "実行・再開" },
  { pattern: /登録の token/u, use: "登録トークン" },
  // 「共有文書の置き場」は用語集にある名前なので、そのまま出す
  { pattern: /(?<!共有文書の)置き場/u, use: "収集元" },
  { pattern: /版/u, use: "バージョン" },
  { pattern: /(?<!間)違えた/u, use: "間違えた" },
  { pattern: /最後に受け|最後に読ん/u, use: "最終受信・最終読み込み" },
  { pattern: /古い分|新しい分/u, use: "以前のメッセージ・新しいメッセージ" },
  { pattern: /文を送|送った文/u, use: "メッセージを送信・送信したメッセージ" },
  { pattern: /^(?:済み|省いた)$/u, use: "完了・スキップ" },
  // キューの状態の語（#853）
  { pattern: /待ち行列|実行枠|待機中|空き待ち|完了待ち/u, use: "キュー・スロット・順番待ち・前工程待ち" },
  // 会話が人の次の指示を待つ状態（#1568）。「待機」は待機モードだけに使う
  { pattern: /アイドル/u, use: "指示待ち" },
  { pattern: /省[いき]/u, use: "スキップ・省略" },
  { pattern: /途中で終わった/u, use: "途中で終了" },
  // 利用量・実行環境・監査ログ・共通
  { pattern: /使える量|使った額/u, use: "利用量・利用額" },
  { pattern: /最小の単位/u, use: "最小単位" },
  { pattern: /実行の場所/u, use: "実行環境" },
  { pattern: /持ち込み/u, use: "自分の API キー" },
  { pattern: /操作の記録/u, use: "監査ログ" },
  { pattern: /主体|入口/u, use: "実行者・操作元" },
  // 保存していない変更のあるファイルを閉じるときの「やめる」は、承認を受けた選択肢の名前（docs/nd-factory/editor-tabs.md）なので、それだけの文はそのまま出す（#2672）
  { pattern: /(?!^やめる$)やめ/u, use: "キャンセル" },
  { pattern: /直に送った|キャッシュして送る/u, use: "送信済みの操作・オフラインで保存した操作" },
  { pattern: /確かめ/u, use: "確認" },
  { pattern: /書いてください/u, use: "入力してください" },
  // 全文を読んで見つけた言い方（#736）
  { pattern: /(?:ログイン|サインイン)が終わり|ログインを終え/u, use: "有効期限が切れ・中止し" },
  { pattern: /(?:最後の|ほかの|別の|同じ|この|その)ログイン(?:の連携|を|が進)|ログインの?を?連携/u, use: "サインイン方法" },
  { pattern: /承認待ちの一覧/u, use: "承認待ち・問い合わせ" },
  { pattern: /起こ[しす]/u, use: "起動・再起動" },
  { pattern: /道具/u, use: "ツール" },
  { pattern: /リポジトリの根/u, use: "リポジトリのルート" },
  { pattern: /描/u, use: "表示" },
  { pattern: /鍵の保管庫/u, use: "キーの保管庫" },
  { pattern: /無し/u, use: "なし" },
  { pattern: /この PC/u, use: "このPC" },
];

/** 文に残っている言い換えた前の語を「当たった語 → 代わりの語」で返す */
export function retiredWordsIn(text: string): string[] {
  return RETIRED_WORDS.flatMap(({ pattern, use }) => {
    const hit = pattern.exec(text);
    return hit === null ? [] : [`${hit[0]} → ${use}`];
  });
}
