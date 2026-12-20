# 用語集: プロジェクト（`project`）

この文書は `docs/nd-factory/glossary.json` から作る。手で直さない。索引は `docs/nd-factory/glossary.md` にある。

プロジェクト・リポジトリ・割り当て

| 語 | 識別子 | 意味 | 廃止した語 | 廃止した識別子 | SSOT |
| --- | --- | --- | --- | --- | --- |
| プロジェクト | — | 主リポジトリ 1 つとサブリポジトリ 0 以上の集まり。1 つのチームに割り当てる | — | — | `docs/nd-factory/design.md` |
| メインの控え | — | チームの中で、リポジトリをメイン（主リポジトリ）にしているプロジェクトを指す行。同時に届いた作成と移しの受け入れを 1 つずつ通し、同じメインのプロジェクトを 2 つ作らせない。主の正本はリポジトリの行が持つ | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| プロジェクトの割り当て | — | プロジェクトを見られるチームを決める関係。作る・変える・外すのは `human_only`（P2） | — | — | `docs/nd-factory/design.md` |
| 永久にアーカイブ | — | プロジェクトの今の割り当てを外し、どのチームからも見えなくする操作。プロジェクトとセッションの記録は消さずに残すが、元に戻す操作は無い。動いているセッションがある間はできない | プロジェクトを閉じる | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub App の導入 | — | GitHub の組織か個人のアカウントに nd-factory の GitHub App をインストールしたもの。チームのオーナーが接続すると、その人が読めることを確認して許可したリポジトリを、チームのプロジェクトへ登録できる。同じ導入を複数のチームが接続できる。フロントでは「GitHub App のインストール先」と出す | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| GitHub App 連携 | — | チームの設定の項目と、プロジェクトの作成のページの見出しで、GitHub App をインストールし（「GitHub App インストール」）、インストール済みの App に接続して（「GitHub App に接続」）、チームで使うリポジトリを選ぶ機能。設計の文書の「GitHub App を結ぶ」「GitHub との接続」に当たる | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| 未接続のリポジトリ | — | GitHub App 連携でリポジトリを選び直すとき、もう接続した GitHub App の導入のリポジトリのうち、今の接続で許していないもの（接続の後に GitHub で増えたものを含む）。フロントではチェックを外した状態で「未接続」と印を付けて出す。比べるのはリポジトリの ID | — | — | `docs/nd-factory/detail/users-and-teams.md` |
| シークレット | — | 利用者がフロントから登録し、選んだプロジェクトのセッションのコンテナへ環境変数かファイルで渡す値。API キー・レジストリの token・DB の接続情報など。サービス自身が使う秘密の値と、認証ボリュームのログインは含まない | — | — | `docs/nd-factory/detail/secrets.md` |
| シークレットの置き場 | — | シークレットを登録する単位。利用者・プロジェクト・チームの 3 つで、書ける人と渡る先が決まる。同じ名前が重なれば、この順に優先する | — | — | `docs/nd-factory/detail/secrets.md` |
| データキー | — | 4,096 バイトを超えるシークレットの値を暗号化するために、AWS Encryption SDK が KMS に作らせる値ごとの鍵。値はこの鍵で暗号化し、鍵は KMS の鍵で包んで暗号文に添える（包む）。4,096 バイトまでの値は使わず、KMS で直に暗号化する | — | — | `docs/nd-factory/detail/secrets.md` |
| 1 時間の証明 | — | nd-factory が、連携を設定したプロジェクトのセッションへ出す、期限 1 時間の OIDC の ID token。利用者の AWS アカウントか Google Cloud のプロジェクトが、信頼の設定に従って自分のロールの 1 時間の権限に替える。保管する値は無い | — | — | `docs/nd-factory/detail/secrets.md` |
| クラウドの連携 | — | 利用者の AWS のロールか Google Cloud のプロバイダを、プロジェクトの設定で nd-factory に結び、長く使えるキーを預けずにセッションから使えるようにする設定。渡すのは 1 時間の証明だけ。決めるのはチームの持ち主 | — | — | `docs/nd-factory/detail/secrets.md` |
| クラウドの連携の発行者 | — | 1 時間の証明の `iss` になる、設置ごとの公開の URL。発見の文書と公開鍵だけを置き、署名のキーは GitHub のサインインの仲介と分ける。設定のファイルに `cloud_federation` を書いた設置だけが持つ | — | — | `docs/nd-factory/detail/secrets.md` |
| 確認のロール | — | オーガナイザーのセッションが、1 時間の証明で引き受ける検証環境の AWS のロール。反映の結果を読むことと、シークレットの鍵の確認専用の行の暗号化と復号だけができる。設定のファイルに `pipeline.check_role` を書いた設置だけが持つ | — | — | `docs/nd-factory/detail/pipeline.md` |
| 文書ビューア | — | プロジェクトのリポジトリにある仕様書・設計書（Markdown と HTML）を、GitHub App の導入で読み、nd-factory のフロントに出す機能 | — | — | `docs/nd-factory/detail/documents.md` |
| 文書の置き場 | — | 文書ビューアが文書を探す、リポジトリの中のディレクトリ。リポジトリごとに持ち主が決め、既定は docs | — | — | `docs/nd-factory/detail/documents.md` |
| 文書の版 | — | 文書ビューアで読むコミット。ブランチ・タグ・Pull Request・コミットのどれかで指し、読み始めたときのコミットに決まる | — | — | `docs/nd-factory/detail/documents.md` |
| テーマ | — | ndf-home のリポジトリの中の、1 つの考えごと。theme.md のあるフォルダを指し、ねらい・決めたことと理由・まだ決めていないこと・次に考えることを文書に持つ | — | — | `docs/nd-factory/mission-work.md` |
| 材料 | — | 利用者が選んだプロジェクトの Issue・進み・文書・MVV の写し。相談の AI が読むだけで、元のプロジェクトには書かない | — | — | `docs/nd-factory/mission-work.md` |
| 説明の資料 | — | テーマで決めたことを、利用者が選んだ読む人に向けて AI がまとめた Markdown の文書。書く前の差分を読んで押すまでテーマの文書に入らず、nd-factory は人に送らない。人が写すか GitHub から取って渡す | — | — | `docs/nd-factory/detail/work-repository.md` |
| 渡す文 | — | 相談で決めたことを既存のプロジェクトへ伝えるときと、新しいプロジェクトにするとき、利用者がフロントで読んで Issue にする題と本文。読んだ印を付けた後に文・送信先・公開の範囲のどれかが変わると、印は外れる。ndf-home のリポジトリとテーマを書かない | — | — | `docs/nd-factory/detail/work-repository.md` |
| 考える材料 | — | ミッションモードの最初のページに 1 日 1 つまで出す 1 行。AI を使わず決まった規則で選ぶ（開いた Issue があるのに 7 日動いていないプロジェクト、次に考えることがあるのに 14 日変わっていない active のテーマの順）。「今は出さない」で、同じ対象の同じ理由を状態が変わるまで消せる。通知・Slack・チャットモードには出さない | — | — | `docs/nd-factory/mission-work.md` |
| 共有文書 | — | AI が作った報告・比較・図・モックのうち、URL でチームに渡し、どの Claude アカウントの会話からも直せるもの。HTML か Markdown の 1 つのファイルで、直しても URL は変わらない | — | — | `docs/nd-factory/shared-documents.md` |
| 共有文書の置き場 | — | プロジェクトの共有文書を置く、専用の非公開リポジトリの中のフォルダ。プロジェクトの持ち主が決める。文書ビューアの「文書の置き場」とは別のもの | — | — | `docs/nd-factory/shared-documents.md` |
| プロジェクトの片付け | — | 永久にアーカイブしたプロジェクトの、進行テーブルの DB のデータベース・役割・パスワードの秘密と、1 年の後の承認の依頼と承認資料を消す定期ジョブの仕事。アーカイブのときに置く削除待ちの行から始まる | — | — | `docs/nd-factory/detail/database.md` |
| PC から転送 | — | PC（手元のマシン）で使っている環境変数と設定のファイルを、nd ランタイムが決めた場所から探して候補にし、本人がフロントで選んで確定した分だけをシークレットに登録すること。値は確定の後に PC で読み、暗号化だけができる関数へ送る。相談で作る転送の案はまだ無い | — | — | `docs/nd-factory/secret-transfer.md` |
| 転送の候補 | — | PC から転送で nd ランタイムが見つけたものの 1 件。名前・種類（環境変数かファイル）・見つけた場所・大きさ（ファイルだけ）・推す扱い（写す・セッションでログインする・写せない・要らない）だけを持ち、値は持たない | — | — | `docs/nd-factory/secret-transfer.md` |
| 転送の案 | — | ndf-home のセッションの AI が、利用者と相談して書く、どの転送の候補を・どの置き場と名前で・どの渡し方で登録するかの下書き。値を持たず、送るのは利用者がフロントで読んで確定したときだけ | — | — | `docs/nd-factory/secret-transfer.md` |
| 受け取りの関数 | — | PC から転送で、nd ランタイムが確定した分の値を送る先の Lambda 関数。シークレットの鍵で暗号化だけができ、復号はできない。マシンの API の関数とは別に置き、値を受ける経路（machine.secret_transfers.deliver）はこの関数だけが持つ | — | — | `docs/nd-factory/secret-transfer.md` |
| ndf-home | — | 利用者 1 人に 1 つの専用の private のリポジトリ。初めの名前は ndf-home で、利用者が変えられる。構想と記録（テーマ）と、ユーザーのスコープの ndf設定・nd-factory の設定の控え（秘密の値は入れない）を置き、別のサーバーから同じリポジトリを指して引き継げる。根の ndf-home.json で見分ける。専用の 1 人だけのチームのプロジェクトとして登録し、nd-factory では本人だけが見られる。リポジトリを指すときは「ndf-home のリポジトリ」と書く | 自分の仕事、仕事のリポジトリ | — | `docs/nd-factory/mission-work.md` |
