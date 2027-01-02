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
  // 「この内容で作るか」「この設計で作るか」「Issue を作るか」「Issue は作られません」は、設計の承認を受けた通知の文なので、そのまま出す（#3980）
  { pattern: /(?<!この(?:内容|設計)で|Issue [をは])作(?:る|り直|った|れ|られ)/u, use: "作成・再作成" },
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
  // 「PC がつながると渡します」は、PC の不在で待っている文に添える、承認を受けた文（issues/3599/design.md）なので、そのまま出す（#3634）。「つながるまで」も、承認を受けた PC の途絶えの通知の文である（#3980）
  { pattern: /(?<!PC が)つな(?!がるまで)/u, use: "連携・接続・オンライン・オフライン" },
  { pattern: /写[すしさ]/u, use: "コピー" },
  { pattern: /試しの/u, use: "テスト通知" },
  { pattern: /時刻帯/u, use: "タイムゾーン" },
  { pattern: /利用者の ID/u, use: "ユーザー ID" },
  { pattern: /クライアントの名前/u, use: "クライアント名" },
  // 承認・質問
  { pattern: /対応を待つもの|人を待つもの|対応待ち/u, use: "承認待ち・問い合わせ" },
  { pattern: /(?<![問課])題/u, use: "タイトル" },
  // 「答えるまで」「読んで答えられます」「あなたの答えが必要です」「答えられず進みません」は、設計の承認を受けた通知の文と、その説明なので、そのまま出す（#3980）
  { pattern: /(?<!読んで|あなたの)答え(?!るまで|られず進)/u, use: "回答" },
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
  // 「今の値を入れて直す」は、登録済みのシークレットの値を欄に出して直す操作の名前で、承認を受けた文なので、そのまま出す（docs/nd-factory/secret-view.md）
  { pattern: /(?<!受け|計画に|前に|今の値を)入れ(?!替)/u, use: "インストール・入力" },
  { pattern: /要[りるら]/u, use: "必要" },
  // 「課題発見」は用語集にある巡回の種類の名前なので、そのまま出す
  // 判断資料の先頭の見出し「課題」（今、何に困っているか）は、Issue のことでなく、承認を受けた見出しなので、そのまま出す（#3879）
  { pattern: /(?!^課題$)課題(?!発見)/u, use: "Issue" },
  { pattern: /流[すしせさ]/u, use: "実行・再開" },
  { pattern: /登録の token/u, use: "登録トークン" },
  // 「共有文書の置き場」は用語集にある名前なので、そのまま出す
  { pattern: /(?<!共有文書の)置き場/u, use: "収集元" },
  // 「対象の版」は、コミットや更新の時刻も指す、判断資料の承認を受けた項目の名前なので、そのまま出す（#3879）
  { pattern: /(?<!対象の)版/u, use: "バージョン" },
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
  // 保存していない変更のあるファイルを閉じるときの「やめる」は、承認を受けた選択肢の名前（docs/nd-factory/editor-tabs.md）なので、それだけの文はそのまま出す（#2672）。
  // 「取りやめる」は、シークレットを別のプロジェクトへ渡したことを止める操作の、承認を受けた名前（issues/3674/design.md）で、「キャンセル」とは別の操作である
  { pattern: /(?!^やめる$)(?<!取り)やめ/u, use: "キャンセル" },
  { pattern: /直に送った|キャッシュして送る/u, use: "送信済みの操作・オフラインで保存した操作" },
  { pattern: /確かめ/u, use: "確認" },
  { pattern: /書いてください/u, use: "入力してください" },
  // 全文を読んで見つけた言い方（#736）
  { pattern: /(?:ログイン|サインイン)が終わり|ログインを終え/u, use: "有効期限が切れ・中止し" },
  { pattern: /(?:最後の|ほかの|別の|同じ|この|その)ログイン(?:の連携|を|が進)|ログインの?を?連携/u, use: "サインイン方法" },
  { pattern: /承認待ちの一覧/u, use: "承認待ち・問い合わせ" },
  // 「会話を起こす」は用語集にある名前なので、そのまま出す（#3634）
  { pattern: /(?<!会話を)起こ[しす]/u, use: "起動・再起動" },
  { pattern: /道具/u, use: "ツール" },
  { pattern: /リポジトリの根/u, use: "リポジトリのルート" },
  { pattern: /描/u, use: "表示" },
  { pattern: /鍵の保管庫/u, use: "キーの保管庫" },
  { pattern: /無し/u, use: "なし" },
  { pattern: /この PC/u, use: "このPC" },
];

/**
 * 利用者を遠ざける、書かない言い方（docs/nd-factory/beginner-mode.md の「接し方」）。両方のモードの文に当てる。
 * 「〜するだけ」は手順を軽く見せる形だけを拾い、範囲を絞る「〜するときだけ」「〜するだけなら」は拾わない
 */
const AVOIDED_PHRASES: Readonly<Record<"ja" | "en", readonly RetiredWord[]>> = {
  ja: [
    { pattern: /^それはできません/u, use: "やりたいことを先に受け止める" },
    { pattern: /規約違反です/u, use: "相手や自分に起きること" },
    { pattern: /初心者/u, use: "言葉の説明" },
    { pattern: /簡単(?:です|に|な)/u, use: "すること" },
    { pattern: /(?:する|押す|選ぶ|開く|貼る|待つ)だけ(?:で|。|$)/u, use: "すること" },
    { pattern: /正しくは/u, use: "どちらで進めますか" },
  ],
  en: [
    { pattern: /^(?:you|that) can(?:not|'t) (?:do|be done)/iu, use: "acknowledge what the person wants first" },
    { pattern: /(?:violates|against) the terms/iu, use: "what happens to others or to the person" },
    { pattern: /\b(?:for|as an?) beginners?\b/iu, use: "an explanation of the term" },
    { pattern: /\b(?:easy|easily|simply|obviously)\b/iu, use: "what to do" },
    { pattern: /\bjust (?:click|press|select|choose|open|paste|run|wait)\b/iu, use: "what to do" },
    { pattern: /\bthe (?:correct|right) way\b/iu, use: "ask which one to use" },
  ],
};

const hitsOf = (words: readonly RetiredWord[], text: string): string[] =>
  words.flatMap(({ pattern, use }) => {
    const hit = pattern.exec(text);
    return hit === null ? [] : [`${hit[0]} → ${use}`];
  });

/** 文に残っている言い換えた前の語を「当たった語 → 代わりの語」で返す */
export const retiredWordsIn = (text: string): string[] => hitsOf(RETIRED_WORDS, text);

/** 文に残っている書かない言い方を「当たった言い方 → 代わりに書くこと」で返す */
export const avoidedPhrasesIn = (locale: "ja" | "en", text: string): string[] => hitsOf(AVOIDED_PHRASES[locale], text);
