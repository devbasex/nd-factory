# 用語集: プラットフォーム（`platform`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

画面・状態の保存先・スキーマの正本など、コンテキストをまたいで使う共通の仕組み

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| プロジェクトの指針 | — | リポジトリの `.ndf/policy.md`。オーナーが決めた、繰り返し当たる判断の基準とやってよいことを持ち、NDF がオーガナイザー・ワーカー・レフェリーに渡す。MVV より下に立ち、コードの書き方は持たない | — | — | `docs/nd-factory/detail/repository.md` |
| サービスのテーブル | — | サービスの状態を置く DynamoDB の表。持ち主のモジュールごとに分け、パーティションキーのプレフィックスにプロジェクトかチームの ID を置く | — | — | `docs/nd-factory/design.md` |
| スキーマの正本 | — | API の HTTP のルートと形・型・JSON Schema・MCP のツール・環境変数・終了コードを定義し、ほかの表現を生成する元（`packages/contracts/`） | — | — | `docs/nd-factory/design.md` |
| ホーム（いま） | — | 人を待つものと動いている開発を 1 枚に並べる、ログインの後に最初に開く画面 | — | — | `docs/nd-factory/design.md` |
| 端末のキャッシュ | — | 画面が受け取った API のレスポンスを、端末の IndexedDB に暗号化して置いた写し。つながらない間に読む | — | — | `docs/nd-factory/design.md` |
| キャッシュして送る | — | 取り消せる操作を、先に端末のキャッシュへ映し、つながってから送る扱い。画面では「オフラインで保存した操作」と出す | — | — | `docs/nd-factory/design.md` |
| 確定待ち | — | 取り消せない操作を、押した時点のバージョンとともに保存し、つながってからサーバーの今の状態と照合して確定する扱い | — | — | `docs/nd-factory/design.md` |
| 資格情報の差し替え | — | 進行テーブルの DB の役割のパスワードを新しい値へ替え、古い値での接続を断つこと。プロジェクトの差し替えの番号で順を決める | — | — | `docs/nd-factory/detail/database.md` |
| ログインのキャッシュ | — | サインインで受けた refresh token を含む利用者の値を、端末の IndexedDB に暗号化して置いたもの。タブを閉じても残り、サインアウトで消す | — | — | `docs/nd-factory/detail/signin.md` |
| 送る列 | — | 未送信、または送信したが結果を確認できていない操作（キャッシュして送る・確定待ち）を、押した順に端末の IndexedDB へ暗号化して保持するキュー | — | — | `docs/nd-factory/detail/web-data.md` |
| ログインキャッシュ行 | — | ログインのキャッシュを置く、端末の IndexedDB の保存レコード（1 件）。消しても連携ログインは解除されない | — | — | `docs/nd-factory/detail/signin.md` |
| 写し | — | 端末のキャッシュに置いた API のレスポンス（または画面の状態）1 件分 | — | — | `docs/nd-factory/detail/web-data.md` |
| 書いた後の読み直しの表 | — | 書く操作ごとに、済んだ後に古くなる読み出しの操作を決めた画面の表。開いている画面と枠の一覧は、この表に従って読み直す | — | — | `docs/nd-factory/detail/web-data.md` |
| 保留の件 | — | 送らないと決まり、サーバーから結果を受けていない操作。利用者が破棄を確認するまで端末に暗号化して残す | — | — | `docs/nd-factory/detail/web-data.md` |
| 隔離 | — | 端末のデータベースを消すときに、持ち主が破棄を確認していない操作とそのキーを別の IndexedDB へ移して残すこと。同じ利用者がサインインしたら戻す | — | — | `docs/nd-factory/detail/web-data.md` |
| そろえ方の回 | — | そろえ方（つながったときに端末とサーバーを合わせる処理）1 回分の実行 | — | — | `docs/nd-factory/detail/web-data.md` |
| 錠 | — | Web Locks API で取るロック。同じ端末のタブの間で、処理を同時に 1 つに限る | — | — | `docs/nd-factory/detail/signin.md` |
| つながってから押す | — | 外部のサービスとのその場でのやり取りが要る操作や、その場でしか結果を受け取れない操作を、オフラインでは押せなくする扱い。取り消せない操作でも、サーバーが後から照合できるもの（承認・却下など）は確定待ちに入れ、この扱いにしない | — | — | `docs/nd-factory/detail/web-data.md` |
| 画面の殻 | — | 画面の HTML・JS・CSS・アイコン・翻訳のファイルの 1 揃い。Service Worker が保存する | — | — | `docs/nd-factory/detail/web-data.md` |
| アプリの窓 | — | ブラウザーへインストールした nd-factory を、タブでなくアドレスバーの無い専用の窓で開いたもの。同じプロファイルのタブと保存（IndexedDB・Cookie）を共有し、受け取るのは URL だけ。画面では Chrome の語（「インストール」「アプリで開く」）のままにする | — | — | `docs/nd-factory/detail/web-foundation.md` |
| 配布キー | — | 設置した人の AWS の KMS に置き、配布のマニフェストと応答キーの証明に署名するキー。nd ランタイムが登録で固定する信頼の起点 | — | — | `docs/nd-factory/detail/machine-security.md` |
| 応答キー | — | 設置した人の AWS の KMS に置き、API の関数が応答の署名に使う短命キーを証明するキー | — | — | `docs/nd-factory/detail/machine-security.md` |
| 短命キー | — | API の関数がメモリの中で作り、応答ごとの署名に使うキー。応答キーが 24 時間の期限で証明する | — | — | `docs/nd-factory/detail/machine-security.md` |
| 配布のマニフェスト | — | nd ランタイムのバージョンと配布物の SHA-256 を、配布キーで署名したもの。反映のステージが作り、nd ランタイムが自分を更新する前に検証する。ランナーのイメージはこれから載せる | — | — | `docs/nd-factory/detail/machine-security.md` |
| 日付と時刻のバージョン | — | 画面と API・nd ランタイム・main へのリリースのバージョン。コミットの時刻（日本時間）から自動で決まり、`2026.12.16-2230` の形で見せる。nd ランタイムの中では、比べるために `2026.1216.2230` の形で持つ | — | — | `docs/nd-factory/detail/repository.md` |
| nd ランタイムの更新 | — | nd ランタイムが、配布のマニフェストで検証した新しい版へ自分を入れ替えて起き直すこと。持ち主が画面で求めるか、自動の更新（既定でオン）で始まり、起きられなければ前の版へ戻す | — | — | `docs/nd-factory/detail/runtime-update.md` |
| 画面の通信の部品 | — | 画面が API へ要求を送るときに通る部品。スキーマの正本の送り方と画面の送信の口の 2 つで、どちらも大域の fetch を読まず、起動の組み立てから渡された関数で送る | — | — | `docs/nd-factory/detail/web-data.md` |
| 同じ対象の決まり | — | 1 つの要求の中の 2 つのアイテムが同じ対象を指すかを見分ける、操作ごとの決まり。操作の定義の sameTarget が、対象を指すアイテムの項目の並びか、冪等キーを除いたアイテムの全体（"item"）で持つ。同じ対象を指すアイテムが 2 つあれば、要求全体が 400 duplicate_item になる | — | — | `docs/nd-factory/detail/contracts.md` |
| リクエストの中で外へ働きかける操作 | — | 確定の前に外のサービスを呼ぶ操作（logins.delete の Cognito の呼び出し・notification_targets.test の送信）。操作の定義の syncOutbound が真で、働きかける直前に要求元の照合を打つ。確定しなかった冪等キーのリースを、リースの期限の後でも中身の違う送り直しで取り直さない（取り直せるのは外へ働きかけない操作のリースだけ。中身が同じ送り直しは取り直す） | — | — | `docs/nd-factory/detail/api.md` |
| 左ペイン | — | 640 px 以上の幅で、枠の左に本文と並べる列。セッションの一覧（文書ビューアでは文書の一覧）を出し、閉じることと幅を変えることができる | — | — | `docs/nd-factory/detail/web-routes.md` |
| 補助パネル | — | Claude セッションの会話の横に開く欄。進捗・実行の詳細・承認資料・判断資料・検証依頼・セッションのエディターのどれか 1 つを出す | — | — | `docs/nd-factory/detail/web-screens.md` |
| 実行の詳細 | — | 補助パネルの 1 つ。キューの Issue の実行の、工程の並び・状態・かかった時間・失敗した工程の出力の末尾・トークン量を出す。従量で払った実行には費用も出す | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 実行の会話 | — | `ndf run` と `ndf supervisor` が工程の中で呼ぶ AI の会話のうち、NDF が会話の対応（`talks`）に出すもの（`claude -p --resume` で続ける会話と、tmux に常駐する対話の会話）。人が話す手元の会話と別のもので、進捗のパネルから読むだけの形で開け、セッションの一覧・検索・通知・承認待ちには出さない | — | — | `docs/nd-factory/detail/session-queues.md` |
| 進捗 | — | 補助パネルの 1 つ。Claude セッションのキューと、会話から流した `ndf run` の実行の、状態・今の工程・工程の進み・経過時間を並べる | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 進捗のカード | — | 進捗のパネルの区切り。「進行中」は実行中だけ、「待機中」は順番を待つ Issue（並び順に並べる）、ほか（待ち・済み）は組ごとに 1 枚ずつ（失敗・マージ後の確認待ち・中断・前工程待ち・そのほかの状態・完了。行の無い組は出さない）。どのカードも見出し（名前と件数）を押して開閉でき、進行中・待機中は開いて、待ち・済みの組は閉じて始まる。どれに入れるかは、行の組だけで決める | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 回答待ち | — | 1 つの会話で、人の答えを待っている承認・質問・ツールの許可・ブラウザーでの承認の合計。進捗の帯に件数を出す。失敗と中断は含めない | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 進捗の帯 | — | Claude セッションの会話の見出しの下に留める、実行中・回答待ち・失敗・前工程待ち・待機中の件数と今の工程。押すと進捗のパネルを、回答待ちを押すと答える所を開く。実行の無いセッションでは、無いことを出す | キューの帯 | — | `docs/nd-factory/detail/local-conversation.md` |
| 検索・コマンド | — | ヘッダーか Ctrl K で開き、セッション・プロジェクト・設定・操作を 1 つの入力で探して移る欄 | — | — | `docs/nd-factory/detail/web-foundation.md` |
| セットアップ | — | サインイン直後から最初のセッションまでの 5 つのステップの案内。済んだかは今の状態から決める | — | — | `docs/nd-factory/detail/web-screens.md` |
| 処理中の印 | — | マシンの処理を待つ間に、今していることの一文に添える回るインジケーターか進み具合のバー。始めた時刻が分かれば経過時間も出す | — | — | `docs/nd-factory/detail/web-foundation.md` |
| 独自のドメイン | — | 設定のファイルの `domain` に書いた、画面を開くドメイン名。書いた設置は画面をこの名前で配り、CloudFront の既定の名前で開いた画面をこの名前へ移す | — | — | `docs/nd-factory/detail/app-stack.md` |
| 照合できない間 | — | 端末のデータを使えないタブか、ほかのタブが端末のデータを使わずに送った結果の分からない操作が残る間。冪等キーつきで版の照合を持たない操作を押すと、前に送った同じ操作が残っていないかを端末で照合できないので、画面が操作の扱い（聞かずに送る・一覧を読み直してから送る・聞く）に従って、送ってよいかを決める | — | — | `docs/nd-factory/detail/web-data.md` |
| ミッションモード | — | 利用者の自分の仕事の続きを主役にし、動いているプロジェクトは人の答えが要るときと異常のときだけ割り込ませる画面の並べ方。プロジェクト MVV の Mission とは別のもの | — | — | `docs/nd-factory/mission-mode.md` |
| チャットモード | — | Claude セッションの会話を中心にした画面の並べ方。セッションの一覧・会話・補助パネルからなる | — | — | `docs/nd-factory/mission-mode.md` |
| タッチの端末 | — | 指で触って操作し、ポインターを浮かせられない端末（media query の (pointer: coarse) and (hover: none) に当たる）。スマートフォンとタブレットの多く。会話の入力欄では Enter を改行にし、送るのは送信のボタンだけにする | — | — | `docs/nd-factory/detail/local-conversation.md` |
| 固定の SHA | — | 漏れの検査の非公開の検査で、呼び出しのワークフローが leak-check-secret.yml を呼ぶときに使う 40 桁のコミットの SHA。持ち主が検査のコードを読んで承認した main の上のコミットで、起動の入力の検査のコードのコミット（code_sha）と同じでなければ秘密を渡さない。検査のコードを main で変えたら、世代を切り替えて更新する | — | — | `docs/nd-factory/detail/leak-check.md` |
| 検査用の GitHub App | — | 漏れの検査の非公開の検査が成功したときだけ、公開のリポジトリの Pull Request の head に成功のステータス leak-check-secret を付ける GitHub App。持ち主が作り、公開のリポジトリにだけ入れる。main のルールセットは、この App が付けたステータスだけを必須に数える。nd-factory の GitHub App とは別のもの | — | — | `docs/nd-factory/detail/leak-check.md` |
| 起動のワークフロー | — | 漏れの検査の非公開リポジトリに写すワークフロー（見本は leak-check-dispatch.yml）。15 分ごとに、同じリポジトリのブランチから出た開いた main 向けの Pull Request を読み、まだ探していない head と世代の組ごとに呼び出しのワークフローを起動する | — | — | `docs/nd-factory/detail/leak-check.md` |
| 戻しの予行 | — | データを持つ資源を消す反映の前に、時点を指した復元（PITR）か控えから別の名前の資源へ戻せることを実際に試すこと。戻した資源は試した後に消す。骨組みの古い利用者の表（accounts）は、どの関数も読み書きしないので行わない | — | — | `docs/operations/retire-accounts-table.md` |
| 保持の期間 | — | テーブルと置き場ごとに決めた、データを残す長さ。消す書き手（TTL・定期ジョブ・ライフサイクルの規則・人）と組で決め、書き手の無いデータを残し続けない | — | — | `docs/nd-factory/detail/database.md` |
| 機種の枠 | — | e2e の枠（Playwright の project）のうち、スマートフォンの機種の設定（幅・モバイルの表示・タッチ・端末の倍率）を真似るもの。幅だけを変える枠と分ける。今は mobile（Pixel 7）の 1 つで、崩れの検査だけを打つ | — | — | `docs/nd-factory/detail/ci.md` |
| 崩れの検査 | — | 主な画面を機種の枠で開き、文字の省略・画面の幅の外へのはみ出し・押せる要素の重なり・タッチの大きさ・留めた見出しと帯の透けを一律に調べる e2e | — | — | `docs/nd-factory/detail/ci.md` |
| スクリーンショットの比べ | — | 主な画面を機種の枠でライトとダークの両方で撮り、リポジトリに置いた前のスクリーンショットと画素で比べる検査。差が出たら CI が落ち、差の画像を成果物に残す。端末のキャッシュの写しとは別のもの | — | — | `docs/nd-factory/detail/ci.md` |
| 運用の見張り | — | 障害と外からの呼びすぎに気づくための CloudWatch のアラームと、HTTP API の流量の上限。鳴ったら、予算と同じ SNS のトピックへ送り、運用者のメールへ届ける | — | — | `docs/nd-factory/detail/cost.md` |
| 反映の止まりの警告 | — | 反映のパイプラインの実行の失敗が 2 回続いたときに、運用者のメールへ届く SNS のトピックへ 1 通だけ送る「反映が止まっている」の警告。実行ごとの失敗のメールとは別に送り、次に成功するまで送り直さない | — | — | `docs/nd-factory/detail/pipeline.md` |
| 流量の上限 | — | HTTP API が経路ごとに受ける毎秒の要求の数とバーストの上限。超えた要求は API Gateway が 429 で断り、関数を起こさない | — | — | `docs/nd-factory/detail/cost.md` |
| 秘密を回す | — | サービス自身が使う秘密の値を新しい値へ替え、古い値を無効にすること。漏れたとき・読めた人が役を外れたとき・周期で行う。プロジェクトの DB の役割のパスワードを替える「資格情報の差し替え」と、利用者が登録するシークレットは含まない | — | — | `docs/operations/rotate-secrets.md` |
| 版の固定 | — | CI と開発の道具・イメージ・GitHub Actions・Node.js・NDF の版を、リポジトリの中の値（版・要約値・コミット）で決めること。値は Renovate が最新へ上げ、人は書き換えない。Renovate が上げない固定は、理由を添えた例外だけにする | — | — | `docs/nd-factory/detail/ci.md` |
| Renovate | — | 版の固定の値に新しい版が出たら、値を上げる Pull Request を既定のブランチへ出し、必須の検査がすべて通ればマージする GitHub App。設定は .github/renovate.json | — | — | `docs/nd-factory/detail/ci.md` |
