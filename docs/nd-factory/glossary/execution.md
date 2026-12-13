# 用語集: 実行（`execution`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

スプリント・レーン・実行の場所・推論の手段・進捗の事象

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| スプリント | — | 1 つのプロジェクトで、選んだ課題を NDF の工程で通す 1 回の実行。1 つ以上のレーンからなる | — | — | `docs/nd-factory/design.md` |
| レーン | — | スプリントの中で、1 つのリポジトリの課題をまとめて 1 回の ndf run で流す単位。手元のマシンでは持ち主の権限で直に動き、止まっても同じレーンのまま続きから流せる | — | — | `docs/nd-factory/design.md` |
| 実行の場所 | — | レーンを動かす所。ホステッド（サービスが起動するコンテナ）か手元のマシン | — | — | `docs/nd-factory/design.md` |
| 手元のマシン | — | 持ち主が登録し、nd ランタイムが ndf run を打ってレーンを流す利用者のマシン | — | — | `docs/nd-factory/design.md` |
| 推論の手段 | — | レーンの claude が推論を呼ぶ手段。サービスの推論（`managed`）か持ち込みのキー（`byok`） | — | — | `docs/nd-factory/design.md` |
| 進行テーブルの DB | — | NDF 11 の進行テーブルを置く前提で用意した PostgreSQL。プロジェクトごとに分ける。ndf run は使わず、ホステッドの設計で使い方を決め直す | — | — | `docs/nd-factory/design.md` |
| 持ち込みのキー | — | チームが登録した推論の API キー（`byok`）。値はシークレットにだけ置き、nd-factory の画面と記録には名前だけを出す | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 実行の設定 | — | チームが決める、既定の実行の場所・推論の手段・使う持ち込みのキーの組。チームの行に置く。スプリントとオーガナイザーは、始める時に実行の場所と推論の手段だけを写す。使う持ち込みのキーは写さず、ホステッドの `byok` のレーンについて、ランナーがそのときのチームの行から読む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 端末キー | — | nd ランタイムが初期化（`nd-runtime init`）のときに作り、手元のマシンの要求に DPoP の proof として署名する P-256 のキーペア。マシンの持ち主は登録の token を発行するときに、そのキーのフィンガープリント（fingerprint）を入れる。秘密鍵は OS の鍵の保管庫（macOS は Secure Enclave、Linux は TPM）に取り出せない形で置き、使えないときは状態ディレクトリの 0600 のファイルに置く。マシンの外へ出さない | — | — | `docs/nd-factory/detail/machine-security.md` |
| 推論の中継 | — | claude からの推論の要求に、claude に見せない資格情報を付けて推論の提供元へ送る部品。ホステッドのオーガナイザーのレーンと、隔離したレーンで使う | — | — | `docs/nd-factory/detail/machine-security.md` |
