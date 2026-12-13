# 用語集: 実行（`execution`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

スプリント・レーン・区間・実行の場所・推論の手段・進捗の事象

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| スプリント | — | 1 つのプロジェクトで、選んだ課題を NDF の工程で通す 1 回の実行。1 つ以上のレーンからなる | — | — | `docs/nd-factory/design.md` |
| レーン | — | スプリントの中で、1 つのリポジトリの課題を NDF の工程で回す単位。同時に 1 つのコンテナで動く。NDF の契約が複数の課題を 1 回で渡すインタフェースを持つまでは、レーンの中の課題を順に流し、並列はリポジトリの間だけになる | — | — | `docs/nd-factory/design.md` |
| 区間 | — | レーンの中で、ランナーが claude（`NDF_FACTORY_RUN` を入れた人のいない実行）を 1 回起動して次の区切り（承認・問い・終わり）まで動かした分 | — | — | `docs/nd-factory/design.md` |
| 実行の場所 | — | レーンを動かす所。ホステッド（サービスが起動するコンテナ）か手元のマシン | — | — | `docs/nd-factory/design.md` |
| 手元のマシン | — | チームが登録し、nd ランタイムがレーンを受けて動かす利用者のマシン | — | — | `docs/nd-factory/design.md` |
| 推論の手段 | — | レーンの claude が推論を呼ぶ手段。サービスの推論（`managed`）か持ち込みのキー（`byok`） | — | — | `docs/nd-factory/design.md` |
| 進行テーブルの DB | — | NDF の進行テーブルと耐久の記録を置く PostgreSQL。プロジェクトごとに分ける | — | — | `docs/nd-factory/design.md` |
| 持ち込みのキー | — | チームが登録した推論の API キー（`byok`）。値はシークレットにだけ置き、nd-factory の画面と記録には名前だけを出す | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 実行の設定 | — | チームが決める、既定の実行の場所・推論の手段・使う持ち込みのキーの組。チームの行に置く。スプリントとオーガナイザーは、始める時に実行の場所と推論の手段だけを写す。使う持ち込みのキーは写さず、ホステッドの `byok` のレーンについて、ランナーがそのときのチームの行から読む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 端末キー | — | nd ランタイムが初期化（`nd-runtime init`）のときに作り、手元のマシンの要求に DPoP の proof として署名する P-256 のキーペア。マシンの持ち主は登録の token を発行するときに、そのキーのフィンガープリント（fingerprint）を入れる。秘密鍵は OS の鍵の保管庫（macOS は Secure Enclave、Linux は TPM）に取り出せない形で置き、使えないときは状態ディレクトリの 0600 のファイルに置く。マシンの外へ出さない | — | — | `docs/nd-factory/detail/machine-security.md` |
| 推論の中継 | — | レーンの中の claude からの推論の要求に、claude に見せない資格情報を付けて推論の提供元へ送る部品。オーガナイザーのレーンではランナーが、手元のマシンでは nd ランタイムが持つ | — | — | `docs/nd-factory/detail/machine-security.md` |
| 進め方 | — | NDF のスプリントが、承認ゲートを人に尋ねるかを決める値（normal・auto・fast）。レーンで許すのは normal だけ | — | — | `docs/nd-factory/detail/runner.md` |
| 引継ぎ文書 | — | NDF が会話を切り替えるときに、続きに要る内容を作業のリポジトリの .ndf/handoff/ に書くファイル | — | — | `docs/nd-factory/detail/runner.md` |
