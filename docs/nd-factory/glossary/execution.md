# 用語集: 実行（`execution`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

キュー・Issue の実行・スプリント・レーン・実行の場所・推論の手段・進捗の事象

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| スプリント | — | 1 つのプロジェクトで、選んだ課題を NDF の工程で通す 1 回の実行。1 つ以上のレーンからなる。#632 で廃止する古い語で、新しい画面と文書には書かない | — | — | `docs/nd-factory/design.md` |
| レーン | — | スプリントの中で、1 つのリポジトリの課題をまとめて 1 回の ndf run で流す単位。手元のマシンでは持ち主の権限で直に動き、止まっても同じレーンのまま続きから流せる。#632 で廃止する古い語で、新しい画面と文書には書かない | — | — | `docs/nd-factory/design.md` |
| 実行の場所 | — | レーンを動かす所。ホステッド（サービスが起動するコンテナ）か手元のマシン | — | — | `docs/nd-factory/design.md` |
| 手元のマシン | — | 持ち主が登録し、nd ランタイムが ndf run を打ってレーンを流す利用者のマシン | — | — | `docs/nd-factory/design.md` |
| 推論の手段 | — | レーンの claude が推論を呼ぶ手段。サービスの推論（`managed`）か持ち込みのキー（`byok`） | — | — | `docs/nd-factory/design.md` |
| 進行テーブルの DB | — | NDF 11 の進行テーブルを置く前提で用意した PostgreSQL。プロジェクトごとに分ける。ndf run は使わず、ホステッドの設計で使い方を決め直す | — | — | `docs/nd-factory/design.md` |
| 持ち込みのキー | — | チームが登録した推論の API キー（`byok`）。値はシークレットにだけ置き、nd-factory の画面と記録には名前だけを出す | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 実行の設定 | — | チームが決める、既定の実行の場所・推論の手段・使う持ち込みのキーの組。チームの行に置く。スプリントとオーガナイザーは、始める時に実行の場所と推論の手段だけを写す。使う持ち込みのキーは写さず、ホステッドの `byok` のレーンについて、ランナーがそのときのチームの行から読む | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 端末キー | — | nd ランタイムが初期化（`nd-runtime init`）か、コマンド 1 つの登録（`nd-runtime setup`）のときに作り、手元のマシンの要求に DPoP の proof として署名する P-256 のキーペア。マシンの持ち主は登録の token を発行するときに、そのキーのフィンガープリント（fingerprint）を入れる。秘密鍵は OS の鍵の保管庫（macOS は Secure Enclave、Linux は TPM）に取り出せない形で置き、使えないときは状態ディレクトリの 0600 のファイルに置く。マシンの外へ出さない | — | — | `docs/nd-factory/detail/machine-security.md` |
| 推論の中継 | — | claude からの推論の要求に、claude に見せない資格情報を付けて推論の提供元へ送る部品。ホステッドのオーガナイザーのレーンと、隔離したレーンで使う | — | — | `docs/nd-factory/detail/machine-security.md` |
| セッションのコンテナ | — | 画面の「新しいセッション」ごとに nd ランタイムが手元のマシンに 1 つ作り、Claude Code・ndf queue・ndf run を動かす Docker のコンテナ。停止しても作業場所が残り、再開できる。利用者が自分で作る開発コンテナとは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| Docker のサイドカー | — | docker を使うリポジトリのセッションにだけ付ける、rootless の Docker を動かすコンテナ。セッションのコンテナとネットワークと作業場所を共有し、ホストの Docker には届かない | — | — | `docs/nd-factory/detail/machines.md` |
| セッションのエディター | — | セッションのコンテナの中で動かす code-server（VS Code）を、持ち主本人が画面の補助パネルから開いたもの。ファイルのツリー・表示・編集・検索・ターミナルを使える。画面と別のオリジンに置く | — | — | `docs/nd-factory/detail/machines.md` |
| エディターの中継 | — | セッションのエディターのブラウザーと nd ランタイムをつなぐ、API Gateway の WebSocket と Lambda。暗号文を分けて運び、中身を読まない | — | — | `docs/nd-factory/detail/machines.md` |
| 接続チケット | — | セッションのエディターを開くたびに API が発行する、ブラウザー用と nd ランタイム用の 2 つの値。60 秒で切れ、エディターの中継へ 1 回だけつなげる。URL に入れない | — | — | `docs/nd-factory/detail/machines.md` |
| 認証ボリューム | — | Claude アカウントの登録簿と、gh・Codex・Kiro のログインを置く、手元のマシンに 1 つの Docker のボリューム。すべてのセッションのコンテナが同じものをマウントする | — | — | `docs/nd-factory/detail/machines.md` |
| 登録コード | — | 手元のマシンを登録するコマンドに入る、10 分で切れて 1 回だけ使えるコード。これだけでは登録できず、登録の token とは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| 確認コード | — | マシンの登録で、見つかった端末が本人のものかを確認するために画面にだけ出す 6 桁の数字。ターミナルで打ってもらい、端末キーに結び付けて照合する | — | — | `docs/nd-factory/detail/machines.md` |
| キュー | — | 1 つのコンテナの `ndf queue` が、順に流す Issue の並び。待機中・実行中・承認待ち・失敗・中断・完了の Issue を持つ。オフラインの操作を保持する「送る列」とは別のもの | スプリント | — | `docs/nd-factory/detail/sprints.md` |
| Issue の実行 | — | キューか人が起動した `ndf run` が、1 件の Issue を工程の順に進めること。紛れない所では「実行」と略す | レーン | — | `docs/nd-factory/detail/sprints.md` |
| 待機中 | — | キューの中の Issue が、空きかほかの Issue の完了を待っている状態 | — | — | `docs/nd-factory/detail/web-foundation.md` |
| 再実行 | — | 失敗した Issue の実行を、止まった工程から続ける操作 | — | — | `docs/nd-factory/detail/web-foundation.md` |
| 同時実行の上限 | — | 同時に実行中にしてよい Issue の数。コンテナごとと、マシン全体の 2 段で持つ。承認待ちと失敗は数えない | — | — | `docs/nd-factory/detail/sprints.md` |
| 使用するチーム | — | 手元のマシンの持ち主が、そのマシンで開発してよいと決めたチーム。オンのチームのプロジェクトだけでセッションを始められる | — | — | `docs/nd-factory/detail/web-routes.md` |
| 動作環境 | — | 手元のマシンでセッションを動かすために要るもの（Docker・Node.js・nd ランタイム・コンテナイメージ）と、その状態 | — | — | `docs/nd-factory/detail/web-routes.md` |
| NDF の認証 | — | マシンの中で NDF が使う GitHub・Claude アカウント・Codex などのログイン。nd-factory へのサインインと、チームの GitHub App の導入とは別のもの | — | — | `docs/nd-factory/detail/web-routes.md` |
| 認証コード | — | Claude アカウントを NDF の認証に登録するとき、Claude の画面で許可した後に出る 1 回だけのコード。画面はマシンが出した公開鍵でブラウザーの中で暗号化して送り、サーバーは暗号文だけを受け取りか 10 分まで置き、マシンだけが復号する | — | — | `docs/nd-factory/detail/machines.md` |
