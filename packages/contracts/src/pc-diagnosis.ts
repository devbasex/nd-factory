// つながらない PC の診断の、原因の番号の対応表（docs/nd-factory/pc-diagnosis.md の「原因の番号」）。`nd-runtime diagnose` が読む。
// 上から順に当て、最初に当たったものを原因にする。先に直さないと後のものを直せない順に並べる。
// 文は AI や公開の Issue へ渡るので、パスと名前を書かない

/** 出力の始まりと終わりの行。貼り付けた文から、この間だけを取り出せる */
export const PC_DIAGNOSIS_START = "--- nd-factory PC の診断 ここから ---";
export const PC_DIAGNOSIS_END = "--- nd-factory PC の診断 ここまで ---";

const RESTART = "実行したコマンドの末尾の diagnose を restart に替えて実行します";
const REGISTER_AGAIN = "フロントの設定の「所有PC」でこのPC の登録を解除し、実行したコマンドの末尾の diagnose を uninstall --purge に替えて実行してから、「所有PC」のコマンドで登録し直します";
const KEY_IN_FILE = "登録し直すときに、フロントのコマンドの末尾に --key-storage file を付けます（キーをファイルに置きます）";

export const PC_CAUSES = [
  {
    code: "PC-01",
    cause: "このPC はまだ登録していません（この OS ユーザーの登録の記録がありません）",
    fix: "nd-factory をインストールした OS ユーザーが別なら、そのユーザーで実行し直します。登録していなければ、フロントの設定の「所有PC」で登録のコマンドを発行して実行します",
  },
  {
    code: "PC-02",
    cause: "登録の記録を読めません（権限か形が違います）",
    fix: `nd-factory をインストールした OS ユーザーで実行し直します。同じ結果なら、${REGISTER_AGAIN}`,
  },
  { code: "PC-03", cause: "このPC の登録が停止されたか、解除されています", fix: REGISTER_AGAIN },
  { code: "PC-04", cause: "このPC を休ませているか、nd-factory を終了しています", fix: "実行したコマンドの末尾の diagnose を start に替えて実行します" },
  { code: "PC-05", cause: "nd ランタイムのバージョンが古く、サービスが受け付けません", fix: "フロントの設定の「所有PC」で登録のコマンドを発行し、このPC で実行し直して更新します" },
  { code: "PC-06", cause: "PC の時計がずれています", fix: `OS の設定で時計を自動で合わせてから、${RESTART}` },
  {
    code: "PC-11",
    cause: "端末キーで署名できません（このPC のキーは、本人が OS にログインしている間だけ使えます）",
    fix: `このPC に、nd-factory をインストールした OS ユーザーでログインし（SSH は不可）、${RESTART}。ログインしないで使う PC なら、${REGISTER_AGAIN}。${KEY_IN_FILE}`,
  },
  {
    code: "PC-12",
    cause: "端末キーで署名できません（このPC のキーは TPM にあります）",
    fix: `nd-factory をインストールした OS ユーザーが TPM を使えるようにし（tss グループと、openssl の tpm2 プロバイダー）、${RESTART}。直せなければ、${REGISTER_AGAIN}。${KEY_IN_FILE}`,
  },
  {
    code: "PC-13",
    cause: "端末キーで署名できません（このPC のキーはファイルにあります）",
    fix: `端末キーのファイルを読める OS ユーザーで常駐サービスを動かし、${RESTART}。ファイルが無ければ、${REGISTER_AGAIN}。${KEY_IN_FILE}`,
  },
  { code: "PC-21", cause: "サービスの名前を引けません", fix: "PC がネットワークに接続できているかと、VPN・DNS の設定を確認します" },
  { code: "PC-22", cause: "サービスに接続できません（名前は引けます）", fix: "ファイアウォール・VPN・プロキシの設定を確認します" },
  { code: "PC-23", cause: "サービスとの通信の証明書を検証できません", fix: "社内のプロキシやセキュリティソフトが通信を中継していないかを確認し、中継していればサービスを対象から除外します" },
  { code: "PC-24", cause: "サービスの側が失敗を返しています", fix: "PC ですることはありません。しばらく待ち、続くならサービスの運用者に伝えます" },
  { code: "PC-31", cause: "常駐サービスが動いていません", fix: RESTART },
  {
    code: "PC-32",
    cause: "ターミナルからはサービスに届きますが、常駐サービスからは届いていません",
    fix: `${RESTART}。直らなければ、ターミナルだけにプロキシか VPN の設定が無いかを確認します`,
  },
  { code: "PC-41", cause: "今はサービスに届いています", fix: "何もしなくてかまいません（スリープから戻った後などは、しばらくするとフロントの表示も戻ります）" },
  { code: "PC-99", cause: "原因が見つかりません", fix: "この出力をセッションに渡して、原因を聞きます" },
] as const;

export type PcCause = (typeof PC_CAUSES)[number];
