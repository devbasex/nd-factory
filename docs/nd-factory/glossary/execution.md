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
| セッションのコンテナ | — | 画面の「新しいセッション」ごとに nd ランタイムが手元のマシンに 1 つ作り、Claude Code・ndf queue・ndf run を動かす Docker のコンテナ。停止しても作業場所が残り、再開できる。利用者が自分で作る開発コンテナとは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| Docker のサイドカー | — | docker を使うリポジトリのセッションにだけ付ける、rootless の Docker を動かすコンテナ。セッションのコンテナとネットワークと作業場所を共有し、ホストの Docker には届かない | — | — | `docs/nd-factory/detail/machines.md` |
| 認証ボリューム | — | Claude アカウントの登録簿と、gh・Codex・Kiro のログインを置く、手元のマシンに 1 つの Docker のボリューム。すべてのセッションのコンテナが同じものをマウントする | — | — | `docs/nd-factory/detail/machines.md` |
| 登録コード | — | 手元のマシンを登録するコマンドに入る、10 分で切れて 1 回だけ使えるコード。これだけでは登録できず、登録の token とは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| 確認コード | — | マシンの登録で、見つかった端末が本人のものかを確認するために画面にだけ出す 6 桁の数字。ターミナルで打ってもらい、端末キーに結び付けて照合する | — | — | `docs/nd-factory/detail/machines.md` |
