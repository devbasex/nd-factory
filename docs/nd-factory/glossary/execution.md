# 用語集: 実行（`execution`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

キュー・Issue の実行・実行の場所・進捗の事象

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| 実行の場所 | — | Issue の実行を動かす所。手元のマシンだけで、サービスが実行の場所を立てる形は 2026-12-18 に廃した。フロントでは「実行環境」と出す | — | — | `docs/nd-factory/design.md` |
| 手元のマシン | — | オーナーが登録し、nd ランタイムがセッションのコンテナを動かす利用者のマシン。フロントでは「PC」と出し、設定の区分の名前は「所有PC」。サーバーも登録できる | — | — | `docs/nd-factory/design.md` |
| 推論の手段 | — | 実行の claude が推論を呼ぶ手段（サービスの推論か持ち込みのキー）を選ぶこと。2026-12-18 に廃した。推論は、手元のマシンの持ち主の Claude のログインで行う | — | — | `docs/nd-factory/requirements.md` |
| 進行テーブルの DB | — | NDF 11 の進行テーブルを置く前提で用意した PostgreSQL。プロジェクトごとに分ける。ndf run は使わず、使い方は NDF が記録を DB に置く形が決まった後に決める | — | — | `docs/nd-factory/design.md` |
| 持ち込みのキー | — | チームが登録した推論の API キー。2026-12-18 に推論の手段とともに廃した。nd-factory は推論のキーを預からない | — | — | `docs/nd-factory/requirements.md` |
| 実行の設定 | — | チームが決める、既定の推論の手段と使う持ち込みのキーの組。2026-12-18 に推論の手段とともに廃した | — | — | `docs/nd-factory/requirements.md` |
| 端末キー | — | nd ランタイムが初期化（`nd-runtime init`）か、コマンド 1 つの登録（`nd-runtime setup`）のときに作り、手元のマシンの要求に DPoP の proof として署名する P-256 のキーペア。マシンの持ち主は登録の token を発行するときに、そのキーのフィンガープリント（fingerprint）を入れる。秘密鍵は OS の鍵の保管庫（macOS は Secure Enclave、Linux は TPM）に取り出せない形で置き、使えないとき（`--key-storage file` で選んだときを含む）は状態ディレクトリの 0600 のファイルに置く。マシンの外へ出さない | — | — | `docs/nd-factory/detail/machine-security.md` |
| 推論の中継 | — | claude からの推論の要求に、claude に見せない資格情報を付けて推論の提供元へ送る部品。オーガナイザーの実行と、隔離した実行で使う | — | — | `docs/nd-factory/detail/machine-security.md` |
| セッションのコンテナ | — | フロントの「新しいセッション」ごとに nd ランタイムが手元のマシンに 1 つ作り、Claude Code・ndf supervisor・ndf run を動かす Docker のコンテナ。停止しても作業場所が残り、再開できる。利用者が自分で作る開発コンテナとは別のもの。フロントでは、設定した開発コンテナと合わせて「ndfコンテナ」と出す | — | — | `docs/nd-factory/detail/session-containers.md` |
| 短いセッション ID | — | フロントから始めたセッションに、始めたときに 1 つ付ける持ち主ごとの連番。`S12` の形で書き、一覧と会話の見出しに出る。停止・再開・名前の変更・会話の切り替えで変わらず、削除したセッションの番号は使い回さない。コンテナの名前に使う長い ID（`ses_…`）とは別のもの | — | — | `docs/nd-factory/detail/session-containers.md` |
| プロジェクトの設定の写し | — | nd-factory のフロントで設定したプロジェクトの設定（名前・主リポジトリとサブリポジトリ・セッションに渡すシークレットの名前と種類と説明・クラウドの連携）を、値を含めずにセッションのコンテナへ置いたもの。nd ランタイムが開始と再開のたびと変わったときに置き、session.sh がサブリポジトリの取得と ndf supervisor の計画へ加えることに、hook が会話への案内に使う。端末のキャッシュの「写し」とは別のもの | — | — | `docs/nd-factory/detail/session-containers.md` |
| 開発コンテナ | — | 利用者が自分で作り、中で Claude Code を動かす Docker のコンテナ。devcontainer.json や compose などで作る。nd ランタイムは、持ち主のものと確認できたものだけをフロントの一覧に出し、フロントで「会話を表示する」を押したものか、定義に表示のラベルを付けたものの会話を集める。nd ランタイムが作る「セッションのコンテナ」とは別のもの。フロントではこの語を使わず、会話を表示して送信と回答も許したものは「ndfコンテナ」、ほか（表示のみのものを含む）は「その他のコンテナ」と出す | — | — | `docs/nd-factory/detail/dev-containers.md` |
| ndfコンテナ | — | フロントの表記。nd-factory で会話を読めて、フロントから送信と回答もできるコンテナで、「セッションのコンテナ」と、会話を表示し（フロントで「会話を表示する」を押したか、表示のラベルを付けた）、PC で送信と回答を許した（マシンの dev_container_input が true）「開発コンテナ」を合わせて指す。許すのをやめると「その他のコンテナ」へ戻る | — | — | `docs/nd-factory/detail/dev-containers.md` |
| その他のコンテナ | — | フロントの表記。利用者が自分で作り、「ndfコンテナ」でない「開発コンテナ」。会話を表示していないものと、会話を表示しているが送信と回答を許していないもの（表示のみ）を含む。「会話を表示する」を押し、PC で送信と回答を許すと「ndfコンテナ」になり、「表示を終了する」を押すか許すのをやめると戻る | — | — | `docs/nd-factory/detail/dev-containers.md` |
| Docker のサイドカー | — | docker を使うリポジトリのセッションにだけ付ける、rootless の Docker を動かすコンテナ。セッションのコンテナとネットワークと作業場所を共有し、ホストの Docker には届かない | — | — | `docs/nd-factory/detail/session-images.md` |
| セッションのエディター | — | セッションのコンテナの中のファイルを、持ち主本人がフロントの補助パネルで開いて読み書きするもの。本文は CodeMirror 6 で描き、エディターの中継でファイルの操作を運ぶ | — | — | `docs/nd-factory/detail/session-editor.md` |
| エディターの中継 | — | セッションのエディターのブラウザーと nd ランタイムをつなぐ、API Gateway の WebSocket と Lambda。暗号文を分けて運び、中身を読まない | — | — | `docs/nd-factory/detail/session-editor.md` |
| エディターのファイルの操作 | — | エディターの中継に載せる、セッションのコンテナの中のファイルの一覧・読む・書く・名前の検索・中身の検索・ファイルが変わったことを伝える合図。nd ランタイムがエディターの接続ごとに docker exec を 1 本だけ打って運び、リポジトリの作業場所の外と `.git` の中は拒む。保存は読んだときの中身の要約値が合うときだけ書く | — | — | `docs/nd-factory/detail/session-editor-files.md` |
| 接続チケット | — | セッションのエディターを開くたびに API が発行する、ブラウザー用と nd ランタイム用の 2 つの値。60 秒で切れ、エディターの中継へ 1 回だけつなげる。URL に入れない | — | — | `docs/nd-factory/detail/session-editor.md` |
| エディターのオリジン | — | code-server の形のためにエディターのページだけを配る、CloudFront の既定のドメインのオリジン。フロントのパネルは使わず、エディターの中継もこのオリジンからはつながせない。消すまで資源が残る | — | — | `docs/nd-factory/detail/session-editor.md` |
| エディターのページ | — | エディターのオリジンが配る、セッションのエディターを開くための小さなページの 1 揃い（読み込むページ・Service Worker・VS Code の WebSocket を置き換えるスクリプト）。フロントから接続チケットを受けてエディターの中継へつなぎ、VS Code の画面のファイルと通信を中継に載せる。VS Code の画面のファイルそのものは持たない | — | — | `docs/nd-factory/detail/session-editor.md` |
| 認証ボリューム | — | Claude アカウントの登録簿と、gh・Codex・Kiro のログインを置く、手元のマシンに 1 つの Docker のボリューム。すべてのセッションのコンテナが同じものをマウントする | — | — | `docs/nd-factory/detail/machine-auth.md` |
| シークレットの中継 | — | セッションのコンテナに偽の値だけを渡し、登録した宛先への要求にだけ本物のシークレットを差し込む、セッションごとの別のコンテナ。設計だけがあり、作っていない。NDF の会話の中継（`ndf relay`）とは別のもの | — | — | `docs/nd-factory/detail/secrets.md` |
| ログインの待ちのコンテナ | — | フロントからの Claude アカウントの追加で、NDF が 1 段目で残す認証コードの待ちを 2 段目まで生かしておく、認証ボリュームだけをマウントしたコンテナ。ログイン 1 回に 1 つで、2 段とも `docker exec` で打つ。2 段目が済むか・取り消すか・10 分の期限で消え、nd ランタイムを起こし直した後の残りも消す | — | — | `docs/nd-factory/detail/machine-auth.md` |
| 登録コード | — | 手元のマシンを登録するコマンドに入る、10 分で切れて 1 回だけ使えるコード。これだけでは登録できず、登録の token とは別のもの | — | — | `docs/nd-factory/detail/machines.md` |
| 確認コード | — | マシンの登録で、見つかった端末が本人のものかを確認するためにフロントにだけ出す 6 桁の数字。ターミナルで打ってもらい、端末キーに結び付けて照合する | — | — | `docs/nd-factory/detail/machines.md` |
| スーパーバイザー | — | 1 つのコンテナの中で Issue を監視し、スロットが空くたびにキューの先頭から `ndf run` で流す役。動かすコマンドは `ndf supervisor` | キューを回すプロセス、計画を回すプロセス | — | `docs/nd-factory/detail/runner.md` |
| キュー | — | 1 つのコンテナの中で、優先順に 1 本に並んだ Issue の列。順番待ち・前工程待ち・着手の条件待ち・実行中・承認待ち・マージ後の確認待ち・失敗・中断・完了の Issue を持つ。流す役は「スーパーバイザー」と呼ぶ。オフラインの操作を保持する「送る列」とは別のもの | スプリント、待ち行列 | — | `docs/nd-factory/detail/runner.md` |
| スロット | — | Issue を同時に流せる場所。数は「同時実行の上限」で決まり、実行中の Issue だけが使う | 実行枠 | — | `docs/nd-factory/detail/runner.md` |
| 中断 | — | Issue の実行が、工程の失敗でなく途中で終わったこと。セッションの停止で止めたものと、進めていたプロセスが消えたものを指す。人が止めたキューも「中断」と出す。止まった工程から続けられる | — | — | `docs/nd-factory/detail/web-routes.md` |
| Issue の実行 | — | スーパーバイザーか人が起動した `ndf run` が、1 件の Issue を工程の順に進めること。紛れない所では「実行」と略す | レーン | — | `docs/nd-factory/detail/runner.md` |
| 順番待ち | — | キューの中の Issue か、`ndf run` に渡してまだ始まっていない Issue が、スロットが空けば流せる状態。フロントの状態も「順番待ち」と出す（英語は Queued）。先に終わるべき Issue を待つ「前工程待ち」とは分ける。「待機」は待機モードだけに使う | 待機中、空き待ち | — | `docs/nd-factory/detail/web-foundation.md` |
| 前工程待ち | — | キューの Issue が、先に終わるべき Issue（blocked by）を待つ状態。スロットが空いても流さない | 完了待ち | — | `docs/nd-factory/detail/web-foundation.md` |
| CI・マージ待ち | — | `ndf run` がスロットを返し（NDF のスロットの状態が `freed` か `wanted`。状態を出さない前の NDF では工程 `merge` に入ったとき）、CI とマージ（とその後の工程）を待っている状態。工程 `merge` の中でも、衝突を解く間はスロットを取り直すので含めない。スロットを使わないリリース（版上げ）も含む。同時実行の上限に数えず、進捗のパネルでは「進行中」と別の組に出す | — | — | `docs/nd-factory/detail/local-conversation.md` |
| マージ後の確認待ち | — | キューの Issue が、本文の着手の条件に残る `human:` の確認を待つ NDF の状態。多くは開発とマージが済み、実機などでの確認だけが残る。確認した人が結果を書くまで流さない。利用者の回答が要る「承認待ち」とは別のもので、要対応の件数に入れない。進捗には組として出さず、確認の Issue は順番待ちに並べ、確認だけが残る元の Issue は行に出さない | 人の作業待ち | — | `docs/nd-factory/detail/local-conversation.md` |
| 確認の Issue | — | マージ後に元の Issue に残った確認のために NDF が起票する Issue。`ndf verify` が環境ごとに 1 つ起票し、AI が代わりに確認する Issue と、版の確認の Issue の 2 種類で、どちらも複数の元の Issue をまとめる。キューの行に、確認する元の Issue の番号の一覧を持つ。進捗では順番待ちにほかの Issue と同じ行で出し、「確認」の語と残る件数を添える | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 版の確認の Issue | — | 版上げの PR に含まれる元の Issue の、残った確認（`check:`・`human:`）を、バージョンごとに 1 つにまとめた Issue。NDF が起票し、ラベル `ndf: release-checks` を付ける。確認の Issue の 1 種類 | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 着手の条件待ち | — | キューの Issue が、本文の着手の条件のうち、人の作業でないものが揃うのを待つ状態。揃えば人の対処なしに流れる | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 承認の前 | — | キューの Issue が承認の工程まで来たが、PR がマージ先と衝突しているなどで、計画がまだ承認を問わない状態。揃えば承認待ちになる。人が今答えられないので「承認待ち・問い合わせ」に出さず、待ち・済みに置く。キューに無い実行が承認を待っていても、答えられる承認の依頼が無ければ、こちらに出す | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 続きから実行 | — | 失敗か中断した Issue の実行を、止まった工程から続ける操作。「再開」は、停止中のセッションに使う | — | — | `docs/nd-factory/detail/web-foundation.md` |
| 対処済みにする | — | 続けられる実行の無い止まったキューの項目（リリースの失敗など）を、「承認待ち・問い合わせ」から外す操作。理由の違う失敗は、また出る。実行のある行を外すのは「一覧から削除」 | — | — | `docs/nd-factory/detail/web-routes.md` |
| 同時実行の上限 | — | 同時に実行中にしてよい Issue の数。コンテナごとと、マシン全体の 2 段で持つ。承認待ちと失敗は数えない | — | — | `docs/nd-factory/detail/runner.md` |
| 使用するチーム | — | 手元のマシンの持ち主が、そのマシンで開発してよいと決めたチーム。オンのチームのプロジェクトだけでセッションを始められる | — | — | `docs/nd-factory/detail/web-routes.md` |
| 画面ログインの無い常駐 | — | nd ランタイムを動かす OS ユーザーが画面にログインしていない間も動く常駐（利用者が自分で作った LaunchDaemon や、SSH だけで使うマシンの常駐）。macOS の Secure Enclave の端末キーはこの間は使えないので、端末キーをファイルに置いて（`--key-storage file`）登録する | — | — | `docs/nd-factory/detail/machines.md` |
| 動作環境 | — | 手元のマシンでセッションを動かすために要るもの（Docker・Node.js・nd ランタイム・コンテナイメージ）と、その状態 | — | — | `docs/nd-factory/detail/web-routes.md` |
| NDF の認証 | — | マシンの中で NDF が使う GitHub・Claude アカウント・Codex などのログイン。nd-factory へのサインインと、チームの GitHub App の導入とは別のもの | — | — | `docs/nd-factory/detail/web-routes.md` |
| 続けて許可 | — | 1 台の PC に足りない NDF の認証を、1 つのページで 1 件ずつ順にログインする操作。1 件の許可が済むと、次のログインが始まる。許可の回数は減らさない | — | — | `docs/nd-factory/account-auth.md` |
| この PC では使わない | — | 足りない NDF の認証に数えないと、持ち主が PC ごとに決める印。Claude アカウント・Codex・Kiro に付けられ、いつでも「使う」に戻せる。設定した認証は外さない | — | — | `docs/nd-factory/account-auth.md` |
| 認証コード | — | Claude アカウントを NDF の認証に登録するとき、Claude の画面で許可した後に出る 1 回だけのコード。フロントはマシンが出した公開鍵でブラウザーの中で暗号化して送り、サーバーは暗号文だけを受け取りか 10 分まで置き、マシンだけが復号する | — | — | `docs/nd-factory/detail/machine-auth.md` |
| 初回の準備 | — | マシンで初めてセッションか NDF の認証を使う前に、nd ランタイムがコンテナのイメージを用意すること。セッションのイメージの置き場から取り、取れなければ組み立てる（数分かかる）。2 回目からは要らない | — | — | `docs/nd-factory/detail/session-images.md` |
| セッションのイメージの置き場 | — | 反映のパイプラインが版ごとに組み立てたセッションのイメージ（arm64 と x86_64）を置く ECR Public のリポジトリ。設定のファイルで決め、nd ランタイムは版に書いたダイジェストで取る | — | — | `docs/nd-factory/detail/session-images.md` |
| 置く前の検査 | — | 反映のパイプラインが、組み立てたセッションのイメージをセッションのイメージの置き場へ置く前に、Kiro の本体が入っていないこと・Claude Code の本体が配布元の要約値と一致すること・道具がすぐ使えることを確認する検査。外れれば置かずに止める | — | — | `docs/nd-factory/detail/session-images.md` |
| 共通のイメージ | — | どのプロジェクトのセッションにも使うセッションのイメージ（層 `nd-session:<要約値>`）。プロジェクトのイメージの `FROM` になり、プロジェクトの Dockerfile の無いプロジェクトのセッションはこれで始まる | — | — | `docs/nd-factory/detail/session-images.md` |
| プロジェクトの Dockerfile | — | プロジェクトの主リポジトリの `.ndf/session.Dockerfile`。共通のイメージを `FROM` にして、そのプロジェクトのセッションに要る道具を足す。宛て先のブランチに入ったものだけを使い、設定のページかオーガナイザーが Pull Request で変える | — | — | `docs/nd-factory/detail/session-images.md` |
| プロジェクトのイメージ | — | nd ランタイムがプロジェクトの Dockerfile から PC の上で組み立てるセッションのイメージ（`nd-project:<要約値>`）。置き場には置かない。組み立てられなければ、セッションは共通のイメージで始まり、理由をフロントに出す | — | — | `docs/nd-factory/detail/session-images.md` |
| Kiro の入口 | — | セッションのイメージの PATH に置く小さな `kiro-cli`。Kiro は再配布を許さないので本体をイメージに入れず、初めて使うときに配布元から取って照合して入れ、そのまま本体を実行する。操作の記録の「入口」とは別のもの | — | — | `docs/nd-factory/detail/session-images.md` |
| Google の中継 | — | Google アカウントを使うと決めたプロジェクトのセッションごとに、別のコンテナで本物の gwscli を動かすもの。そのアカウントの token を持ち、セッションの gwscli から受けた引数のうち許した道具だけを打ち、Gmail は決めたラベルのメールだけを返す。セッションの AI は token を読めない。設計だけがあり、作っていない | — | — | `docs/nd-factory/google-account.md` |
