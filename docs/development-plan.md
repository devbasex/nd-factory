# 全体の開発計画: ステージ 1 から順に、実際の運用に使える場面を届ける

nd-factory の機能の API をつなぐ作業を、5 つの提供の段階（ステージ）の順に並べた計画である。読み手は、次に流す課題と、同時に流せる課題を決める人と AI である。ステージ 1・2 は同時に 2 つまで、ステージ 3〜5 は 1 つずつ流れる見込みである。**次に届けるのは、手元のマシンで動くオーガナイザーを画面から使えるようにする 5 つの目標（ステージの表の「目標」の行。[全体の設計の決定 191](nd-factory/design.md#手元のマシンを先にホステッドを後にする決定-189191)）で、ステージ 2 より先に流す。** その上で、**最優先の目標は、nd-factory を使って nd-factory と devbasex/ai-plugins を、手元のマシン（macOS（Apple Silicon）・Windows の上の WSL2・EC2 などに設置した Linux）で開発できるようにすること（ステージ 2 まで）である**（[全体の設計の決定 190](nd-factory/design.md#手元のマシンを先にホステッドを後にする決定-189191)）。2026-12-08 に持ち主の決定で、手元のマシンでの実行をステージ 4 からステージ 2 へ移し、ホステッドの実行と月間上限額を 5 つのステージの後へ回した（[全体の設計の決定 189](nd-factory/design.md#手元のマシンを先にホステッドを後にする決定-189191)）。

この文書は「どの順で流すか」だけを持つ。ステージの名前と「実運用で使える」の条件は[要求定義書の提供の段階](nd-factory/requirements.md#提供の段階)が、どう作るかは[全体の設計](nd-factory/design.md)と[全体の詳細設計](nd-factory/detail/core.md)が持つ。下の「ステージごとの課題」の表は、nd-factory 全体の実装計画を兼ねる。この文書は [全体: 要求仕様書・設計書・詳細設計書・開発計画を現在の NDF の規則で作り直し、実運用で使える機能をできたものから提供するステージを決める（#261）](https://github.com/devbasex/nd-factory/issues/261) で書いた。

## 表の読み方

| 語 | 意味 |
| --- | --- |
| ステージ | 提供の段階の番号。ステージ 1 から順に届ける |
| 作業 | 1 つのスプリントで流す課題のまとまり。並列開発計画の作業の名前になる |
| 先に要る作業 | 中身の依存。前の作業の結果が無いと実装を始められないもの |
| 触る場所 | コードはディレクトリ、設計書は `docs/design/` のファイルの単位で書いた見込み。重なる作業は同時に流さない |

触る場所の短い名前は次のディレクトリを指す。

| 短い名前 | ディレクトリ |
| --- | --- |
| ci | `.github/workflows/` |
| contracts | `packages/contracts/` |
| core | `packages/core/` |
| api | `apps/api/` |
| web | `apps/web/` |
| runner | `apps/runner/`（まだ無い） |
| nd-runtime | `apps/nd-runtime/`（まだ無い） |
| infra | `infra/` |
| tools | `tools/` |

`.md` の名前は `docs/design/` のファイルである。`detail/` で始まる名前は `docs/nd-factory/detail/` のファイルである。

## ステージごとの課題

行はステージの番号の順に並べる。ステージの中の行は流す順の目安で、守る順は「先に要る作業」と、触る場所の重なりに付ける順序（下の「並列開発計画の直し方」）である。

| ステージ | 作業 | 課題 | 題 | 先に要る作業 | 触る場所 | 備考 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `github-idp` | [#86](https://github.com/devbasex/nd-factory/issues/86) | GitHub のサインイン: Cognito が GitHub を OIDC の IdP として直に受けられないため、仲介する OIDC の IdP を決める | 無し | api・infra<br>platform.md・detail/api.md | — |
| 1 | `sessions-design` | [#106](https://github.com/devbasex/nd-factory/issues/106) | 設計（logins.delete）: 同時の外しで最後のログインの Cognito の利用者を消し、作り直した利用者にも作用し得る | 無し | core・web<br>detail/api.md・detail/database.md・detail/core.md・screens.md | — |
| 1 | `sessions-design` | [#107](https://github.com/devbasex/nd-factory/issues/107) | 設計（sessions.create の newcomer）: 確定と保存済みの成功の返しでセッションの取り消しを照らさない | 同じ作業 | 同じ作業 | — |
| 1 | `sessions-design` | [#108](https://github.com/devbasex/nd-factory/issues/108) | 設計（セッションの取り消しの行）: 保持の長さが sessions.delete の期限切れの猶予を含まず、再送が別の revoked_at を返し得る | 同じ作業 | 同じ作業 | — |
| 1 | `sessions-design` | [#158](https://github.com/devbasex/nd-factory/issues/158) | 設計: 今のログインの外しの結果を確かめる送り直しが、冪等キーの保持期限の後に届くと新しい削除になる | 同じ作業 | 同じ作業 | — |
| 1 | `items-design` | [#111](https://github.com/devbasex/nd-factory/issues/111) | 形の正本: 操作ごとの「同じ対象」の鍵が決まっておらず、照合の時刻だけが違う要素を duplicate_item で断てない | 無し | contracts・core<br>detail/api.md・detail/core.md | — |
| 1 | `items-design` | [#113](https://github.com/devbasex/nd-factory/issues/113) | 冪等の鍵: 確定しなかった全部か無かの借りを手放せないと、直した中身の送り直しが借りの期限の後も 24 時間 idempotency_key_reused になる | 同じ作業 | 同じ作業 | — |
| 1 | `items-design` | [#151](https://github.com/devbasex/nd-factory/issues/151) | 全部か無かの操作で、確定済みの要素と失敗する要素を一緒に送り直したときの応答を設計で決め、API の仕様と詳細設計・実装を揃える | 同じ作業 | 同じ作業 | — |
| 1 | `teams-design` | [#262](https://github.com/devbasex/nd-factory/issues/262) | チームの画面: 最後の持ち主を外す・メンバーにするの失敗に要る理由のコードが設計に無い | 無し | contracts・web<br>detail/api.md・screens.md | — |
| 1 | `cdn-rewrite` | [#177](https://github.com/devbasex/nd-factory/issues/177) | 画面の配信: 画面のルートを直に開いても画面が出るよう、CloudFront Function で index.html に書き換える（決定 141） | 無し | infra | — |
| 1 | `users-teams` | [#4](https://github.com/devbasex/nd-factory/issues/4) | 利用者とチーム: Google か GitHub でサインインし、チームを作って人を招ける | `github-idp`、`sessions-design`、`items-design`、`teams-design` | contracts・core・api・web・infra | ステージ 1〜4 の間、ログインの後に最初に開く画面をどう見せるかを、この課題の設計で決める。[全体の設計の決定 4](nd-factory/design.md#ログインの後はオーガナイザーの一覧と会話を開く決定-4) の画面は、ステージ 5 まで実際のデータで出せない |
| 目標 | `remote-design` | [#398](https://github.com/devbasex/nd-factory/issues/398) | 設計: 手元のマシンのオーガナイザーとレーンの会話を、画面から読み・答え・送る（第一〜第五の目標。決定 151 の見直し） | 無し | 無し<br>remote.md・organizer.md・machine.md・nd-factory/design.md | 2026-12-09 に足した（決定 191）。実装を含まない設計の Pull Request にする。設計は [remote.md](design/remote.md) に置く（決定 213） |
| 目標 | `organizer-log` | [#399](https://github.com/devbasex/nd-factory/issues/399) | 手元のオーガナイザー: マシンを登録し、オーガナイザーの会話のログを画面でリアルタイムに読める（第一目標） | `remote-design`、`users-teams`、`items-design` | contracts・core・api・web・nd-runtime・infra<br>overview.md・detail/api.md・detail/database.md・screens.md・detail/core.md・remote.md | 登録と会話の読み出しだけを入れる（決定 214）。マシンは利用者に登録する（決定 218）。#7 から nd ランタイムの最小の範囲（配布物を示す読み取り・init・利用者の OS ユーザーでの常駐・OS の鍵の保管庫の端末キー・登録・ハートビート・`organizer` の会話の送信）を切り出して入れる（決定 220）。最初の作業で remote.md の API の操作・データ・画面・不変条件を全体の文書へ移す（決定 213）。NDF 側の変更（`ndf relay run --role organizer`・セッションファイル・NDF の契約の一覧への掲載）は、並列開発計画に ai-plugins のレーンを足して同時に作り、最後の作業（NDF の版を上げて契約の照合に足す）は、そのレーンの変更を含む NDF のリリースの後に行う（決定 207） |
| 目標 | `organizer-answer` | [#400](https://github.com/devbasex/nd-factory/issues/400) | 手元のオーガナイザー: オーガナイザーの問い（AskUserQuestion）に画面から答えられる（第二目標） | `organizer-log` | contracts・api・web・nd-runtime | 問いへの答えと、nd ランタイムが共有ディレクトリの `in/` へ書く動きを入れる（決定 214・216）。NDF のラッパーが `in/` の答えを拾って今の `answer` の経路で渡し、結果を `in/<ラッパーの ID>/results/` に書く契約を待つ（決定 216） |
| 目標 | `organizer-chat` | [#401](https://github.com/devbasex/nd-factory/issues/401) | 手元のオーガナイザー: オーガナイザーへ画面から会話を送れる（第三目標） | `organizer-answer` | contracts・api・web・nd-runtime | 会話の送信と取り下げを入れる（決定 214）。NDF のラッパーが `in/` の会話と取り下げを拾って今の `say` の経路で渡し、結果を書く契約を待つ（決定 216） |
| 目標 | `conductor-log` | [#402](https://github.com/devbasex/nd-factory/issues/402) | 手元のオーガナイザー: レーンの conductor の会話のログを画面で読める（第四目標） | `organizer-chat` | web・nd-runtime | レーンの conductor の会話を読むだけで入れる。API の操作は足さない（決定 214） |
| 目標 | `multi-machine` | [#403](https://github.com/devbasex/nd-factory/issues/403) | 手元のオーガナイザー: 手元のマシンを複数登録し、マシンごとのオーガナイザーとやり取りできる（第五目標） | `conductor-log` | api・web | 複数のマシンの一覧と選び方、マシンごとに混ざらないことのテストを入れる（決定 214） |
| 2 | `exec-design` | [#33](https://github.com/devbasex/nd-factory/issues/33) | 全体の設計: GitHub の token の失効に要る token の値をサービスが持つかが決まっていない | 無し | tools<br>execution.md・detail/api.md・detail/database.md・platform.md | — |
| 2 | `exec-design` | [#47](https://github.com/devbasex/nd-factory/issues/47) | NDF との契約: block-next の口の source が固定の点に無い置き場（forms/ndf-next-block.json）を指す | 同じ作業 | 同じ作業 | — |
| 2 | `exec-design` | [#59](https://github.com/devbasex/nd-factory/issues/59) | 全体の設計: 同時に動くレーンの枠の取り方と、答えの後の続きの起動の図を直す | 同じ作業 | 同じ作業 | — |
| 2 | `exec-design` | [#87](https://github.com/devbasex/nd-factory/issues/87) | 実行の文書: スプリントの終端・休止と答えの確定・送達の再送・上限の待ちの欠けを直す | 同じ作業 | 同じ作業 | — |
| 2 | `dispatch-design` | [#112](https://github.com/devbasex/nd-factory/issues/112) | 設計（dispatch の return_existing の再送）: 省ける条件と照らし直す条件が決まっておらず、世代の替わったレーンへの再送にも既にある事象を返し得る | 無し | core<br>detail/api.md・detail/core.md | — |
| 2 | `dispatch-design` | [#119](https://github.com/devbasex/nd-factory/issues/119) | dispatch: 確定時の条件の外れを要求全体の 401 unauthorized にできず、使用済みの 1 回だけの token の引き換えが要素の失敗か 503 になる | 同じ作業 | 同じ作業 | — |
| 2 | `row-version` | [#109](https://github.com/devbasex/nd-factory/issues/109) | 設計（行の版の書き手）: 通常の書き換え・冪等の鍵・月の使った量の加算・移しの直しが、移しと並ぶときの版の条件を決めていない | 無し | core<br>detail/database.md・detail/core.md | — |
| 2 | `sprint-screens-design` | [#255](https://github.com/devbasex/nd-factory/issues/255) | スプリントを始める画面: 課題の番号で足す欄と「リポジトリを読めません」の表示に要る理由のコードが設計に無い | 無し | contracts・web<br>detail/api.md・screens.md | — |
| 2 | `sprint-screens-design` | [#266](https://github.com/devbasex/nd-factory/issues/266) | 実行の場所と費用の画面: マシンの登録の残りのステップ・消去の確認・料金プランの名前・machine_key_retired の案内に要る形が設計に無い | 同じ作業 | 同じ作業 | — |
| 2 | `sprint-screens-design` | [#275](https://github.com/devbasex/nd-factory/issues/275) | 設計: スプリントを始める画面のオフラインの文言が「つながると使えます」と「つながると読めます」の 2 通りある | 同じ作業 | 同じ作業 | — |
| 2 | `execution` | [#6](https://github.com/devbasex/nd-factory/issues/6) | 実行: 課題を指してスプリントを始め、リポジトリごとのレーンが NDF の工程を回す | `projects`、`exec-design`、`dispatch-design`、`row-version`、`sprint-screens-design` | contracts・core・api・web・runner・infra | 手元のマシンとホステッドに共通の部分だけを受ける。ホステッドにだけ要る部分は #372 へ分け、後の段階へ回した（決定 189）。手元のマシンの実行は #7 が受ける |
| 2 | `machine-design` | [#171](https://github.com/devbasex/nd-factory/issues/171) | 実行の文書: 手元のマシンの受け取りで返すもの（レーンの token か交換用トークンか）が、ステージの表と図で食い違う | 無し | infra<br>execution.md・machine.md | — |
| 2 | `machine-design` | [#240](https://github.com/devbasex/nd-factory/issues/240) | 手元のマシンの守り: develop への push だけで署名つきの nd ランタイムが全マシンへ配られる経路を塞ぐ（#147 の残り） | 同じ作業 | 同じ作業 | — |
| 2 | `machine-design` | [#250](https://github.com/devbasex/nd-factory/issues/250) | 手元のマシンの設計: 外部の調査の LIB164・LIB165 の出典に URL が無い（#147 の受け入れ条件 4） | 同じ作業 | 同じ作業 | — |
| 2 | `machine-design` | [#374](https://github.com/devbasex/nd-factory/issues/374) | 手元のマシン: macOS（Apple Silicon）・Windows の WSL2・EC2 などの Linux（x86_64 と arm64）でレーンを回せる（決定 162・87 の見直し） | 同じ作業 | 同じ作業 | 2026-12-08 に足した（決定 190） |
| 2 | `machine` | [#7](https://github.com/devbasex/nd-factory/issues/7) | 手元のマシン: 利用者のマシンを登録し、nd ランタイムがレーンを受けて動かせる | `execution`、`machine-design` | contracts・api・web・nd-runtime・infra | 2026-12-08 にステージ 4 から移した（[決定 189](nd-factory/design.md#手元のマシンを先にホステッドを後にする決定-189191)）。登録・ハートビート・`organizer` の会話の送信は #399 が先に入れた（remote.md の決定 220）。この課題に残すのは、レーン・コンテナ・専用の OS ユーザーでのレーンの実行（Mac での動かし方を含む。決定 217）・チームのレーンを受けるときにマシンをチームへ結ぶ形（決定 218）・切り離しの点検・推論の中継・交換用トークン・応答の署名・マニフェストの署名・自動更新・消去の通知・兆候の報告で、#399 の形を変えずに足す |
| 2 | `answer-bar` | [#273](https://github.com/devbasex/nd-factory/issues/273) | 画面: スマートフォンの幅で、固定した答えの帯がフォーカスした要素を隠す恐れがある（WCAG 2.4.11） | 無し | web | — |
| 2 | `material-url` | [#175](https://github.com/devbasex/nd-factory/issues/175) | 承認資料: コードの中の設定値（KEY=https://…）に書いた署名つき URL が、URL の検査を通らずに承認資料に残る | `execution` | runner<br>execution.md | — |
| 2 | `approvals` | [#8](https://github.com/devbasex/nd-factory/issues/8) | 人の判断と知らせ: 承認と問いに画面で答え、Web Push と Slack で知らせを受けられる | `execution` | contracts・core・api・web | 通知（F14・F15）は #286、起票の依頼の答えを委任から受ける認可は #283 が受ける。委任の確定は拒むところまで |
| 3 | `notify-design` | [#94](https://github.com/devbasex/nd-factory/issues/94) | 同期に外へ働きかける操作: 確定の順と冪等の再送の応答が決まっておらず、記録の無い送信と二重の送信が起きうる | 無し | core・api<br>detail/api.md・detail/database.md・detail/core.md・execution.md | — |
| 3 | `notify-design` | [#170](https://github.com/devbasex/nd-factory/issues/170) | 通知: 外部の通知先の着信で、チームの外の人にプロジェクトの動きが伝わる | 同じ作業 | 同じ作業 | — |
| 3 | `notifications` | [#286](https://github.com/devbasex/nd-factory/issues/286) | 通知: 人を待つものを Web Push と Slack で知らせ、通知先を管理できる（#8 から分離。F14・F15） | `approvals`、`notify-design` | contracts・api・web・infra | #8 から分けた |
| 3 | `audit-read` | [#287](https://github.com/devbasex/nd-factory/issues/287) | 操作の記録を読む: プロジェクトの操作の記録を、だれが・いつ・どの入口から・何をしたかで読める（#11 から分離。F20） | `projects` | contracts・api・web | #11 から分けた |
| 4 | `delegation-design` | [#93](https://github.com/devbasex/nd-factory/issues/93) | 設計: 1 回だけ返す token を持つ発行で、応答を失ったときの回復の手順が無い | 無し | contracts・core<br>detail/api.md・detail/core.md・screens.md | — |
| 4 | `delegation-design` | [#99](https://github.com/devbasex/nd-factory/issues/99) | MCP の道具の入力: items の件数の境界と応答が、全体の設計と #2 の生成物で食い違う | 同じ作業 | 同じ作業 | — |
| 4 | `delegation-design` | [#150](https://github.com/devbasex/nd-factory/issues/150) | 操作の記録: 自由入力のクライアントの名前（委任の名前・MCP の名乗り）が記録に入り、個人情報が残りうる | 同じ作業 | 同じ作業 | — |
| 4 | `confirm-stage` | [#181](https://github.com/devbasex/nd-factory/issues/181) | 人の確定の段階: 設定のキー・合成の環境変数 ND_CONFIRMATION_STAGE・API の認可への接続を同時に実装する（決定 156） | 無し | contracts・api・infra | 委任の確定は拒むところまで。確定を受ける認可は #282 が受ける |
| 4 | `delegation-mcp` | [#11](https://github.com/devbasex/nd-factory/issues/11) | 委任と MCP: AI のエージェントへ委任し、MCP から人と同じ操作を行え、操作の記録を読める | `users-teams`、`approvals`、`delegation-design` | contracts・core・api・web | 操作の記録の読み出し（F20）は #287、委任が扱う委任は #284 が受ける。委任の確定は拒むところまで |
| 4 | `transfer-design` | [#125](https://github.com/devbasex/nd-factory/issues/125) | 認可: I2 の移す途中の例外が、移す先の持ち主の委任にもプロジェクトの名前を読ませる | 無し | core<br>detail/database.md・nd-factory/design.md | — |
| 4 | `transfer-design` | [#145](https://github.com/devbasex/nd-factory/issues/145) | 状態の S3: 署名つき URL の期限だけを待って割り当てを移すため、期限の前に始めたダウンロードが移した後も続く | 同じ作業 | 同じ作業 | — |
| 4 | `transfer` | [#285](https://github.com/devbasex/nd-factory/issues/285) | プロジェクトの割り当てを移す: 別のチームへ移し、受け入れ・取り下げ・閉じるを確定できる（#5 から分離。F6） | `projects`、`execution`、`transfer-design` | contracts・core・api・web・infra | #5 から分けた |
| 5 | `organizer` | [#10](https://github.com/devbasex/nd-factory/issues/10) | AI のオーガナイザー: プロジェクトに 1 つ動く AI と会話で指示できる | `execution`、`approvals`、`delegation-mcp` | contracts・core・api・web・runner・infra | #10 からは委任の確定の課題を分けない。オーガナイザー専用の委任は、どの段階でも確定できないためである |

ステージの受け入れ条件は、ステージの最後の作業を `develop` へマージして運用する環境へ反映した後に、[要求定義書の検証手段](nd-factory/requirements.md#ステージごとの受け入れ条件)で判定する。判定のための課題は置かない。

## 保留の作業

次の表の 9 つの作業は、流せる条件がそろうまで「ステージごとの課題」の表に置かず、並列開発計画にも載せない。`ndf lanes` の計画の設定には作業を開始させない指定が無く、載せると、先の作業が終わった時点で流れるためである。条件は作業ごとに次のとおりである。

| 作業 | 流せる条件 |
| --- | --- |
| `redline-judge` | 下の「外部の依存」の改訂が NDF の版として出る |
| `r3-design` | `redline-judge` の条件に加えて、持ち主が[要求定義書の R3](nd-factory/requirements.md#委任が確定できる範囲)を決め、プロジェクト MVV を改訂するかも決める |
| `confirm-delegation` | `r3-design` の条件に加えて、持ち主がプロジェクト MVV の改訂を承認し、改訂がマージ先のブランチに入る |
| `hold-design` | 先に要る `r3-design` と同じ |
| `confirm-issue-request` | `confirm-delegation` の条件に加えて、R3 で選択肢 (A) が選ばれ、委任が C5（他のリポジトリへの公開）の承認を確定できるようにする NDF の共通原則の改訂が出る。この改訂は「外部の依存」の改訂（C1〜C4 が対象）とは別である |
| `confirm-child` | `confirm-delegation` の条件に加えて、R3 で選択肢 (A) が選ばれ、委任の発行と取り消し（C2。認証・認可を変える）を委任に開く NDF の共通原則の改訂が出る。「外部の依存」の改訂だけでは足りない。2026-12-01 時点のその改訂の案では、一般公開した本番の環境と実在の利用者のデータに、C2 が当たったままになる |
| `projects-design`・`screen-session`・`projects` | 目標 1〜5 の作業（`remote-design`〜`multi-machine`）を `develop` へマージした（決定 191）。条件がそろったらステージ 1 の行へ戻す |

**外部の依存:** `r3-design`・`redline-judge`・`confirm-delegation`・`confirm-issue-request`・`confirm-child` は、このリポジトリの外の課題 [devbasex/ai-plugins#5037](https://github.com/devbasex/ai-plugins/issues/5037)（NDF の共通原則 C1〜C4 の当たる範囲を、本番・実在のデータ・開発環境の外に影響が残るものに限る改訂）が NDF の版として出た後に置く（持ち主の指示、2026-12-01）。`hold-design` は `r3-design` の結果が無いと始められないため、同じく後になる。委任に開く確定の範囲と、操作が当たるかの判定の方法が、この改訂で変わるためである。プロジェクト MVV の改訂の案（版 5）も、この限定を前提にして持ち主が改めて決める。それまで委任の確定は拒むままにする。拒むところまでの作業（`confirm-stage`・`delegation-mcp`）は、この依存を待たない。

条件がそろった作業の行は、「ステージごとの課題」の表のステージ 4 へ移す。`r3-design`・`redline-judge` はステージ 4 の先頭に置き、ほかはステージ 4 の末尾にこの表の順で置く。並列開発計画の作業・課題・順序の表を Pull Request の本文や承認資料に載せるときは、外した課題と理由も載せる。

保留の作業を待つものと待たないものは、次のとおりである。

- `r3-design`・`redline-judge` の完了をステージ 4 の中で待つのは、委任の確定の認可を作る分けた課題（`confirm-delegation`・`confirm-issue-request`・`confirm-child`）と、その前提の `hold-design` だけである。人による承認と問いの回答（ステージ 2）、通知（ステージ 3）、委任の確定を拒むところまでの作業（`confirm-stage`・`delegation-mcp`）は待たない
- `redline-judge` の実装は、触る場所が重なるステージ 4 の作業のうち、分けた課題でも `hold-design` でもないものの後に流す
- ステージ 4 の受け入れ条件のうち、段階 `ai` の設置で委任の確定を受けることを求める部分（S3-2・S4-2・S9-1）は、`confirm-delegation` を反映するまで満たせない。ステージ 4 のほかの受け入れ条件の判定は、保留の作業を待たない
- `confirm-issue-request`・`confirm-child` の完了は、ほかの作業も、ステージの受け入れ条件の判定も待たない

| ステージ（移す先） | 作業 | 課題 | 題 | 先に要る作業 | 触る場所 | 備考 |
| --- | --- | --- | --- | --- | --- | --- |
| 4 | `r3-design` | [#280](https://github.com/devbasex/nd-factory/issues/280) | 全体の設計: R3 の決定（委任に開く確定の範囲）を全体の設計とテスト設計へ反映する | 無し | detail/api.md・detail/database.md・nd-factory/design.md・execution.md・organizer.md・screens.md・detail/core.md | 実装を含まない設計の Pull Request にする |
| 4 | `redline-judge` | [#281](https://github.com/devbasex/nd-factory/issues/281) | 委任の確定: 操作が共通原則とプロジェクト MVV の P の承認に当たるかを判定する方法を設計で決めて実装する | 無し | contracts・core・api<br>detail/api.md・detail/core.md | 方法を設計の Pull Request で決め、決めた判定をこの課題で実装する |
| 4 | `hold-design` | [#172](https://github.com/devbasex/nd-factory/issues/172) | 設計: 段階 human で、起票の依頼と ndf-ask:irreversible を設定で human_only から外せる（決定 72・78） | `r3-design` | contracts・tools<br>detail/api.md・execution.md・detail/core.md | `r3-design` を先に要るため、あわせて保留する |
| 4 | `hold-design` | [#182](https://github.com/devbasex/nd-factory/issues/182) | 設計: 段階 ai の設置での human_only の操作の扱いが、人の確定の段階・委任の表・MCP の tools/list と I14 で食い違う（決定 156） | 同じ作業 | 同じ作業 | — |
| 4 | `confirm-delegation` | [#282](https://github.com/devbasex/nd-factory/issues/282) | 委任の確定の認可: 段階 ai の設置で、確定の範囲を持つ委任の承認・問い・人に限る操作の確定を受ける（#181 から分離） | `r3-design`、`redline-judge`、`confirm-stage`、`delegation-mcp`、`hold-design` | contracts・core・api | #181 から分けた |
| 4 | `confirm-issue-request` | [#283](https://github.com/devbasex/nd-factory/issues/283) | 委任の確定の認可: 起票の依頼の答えを人が発行した委任から受ける判定を作る（#8 から分離） | `r3-design`、`redline-judge`、`approvals`、`confirm-delegation` | contracts・core・api | #8 から分けた。R3 の選択肢 (B) では作らず、課題を取り下げる。(A) でも、起票の依頼は共通原則の C5（他のリポジトリへ公開する）に当たるため、上の条件の表の C5 の改訂が出るまで着手せず、委任の答えは 403 のままにする |
| 4 | `confirm-child` | [#284](https://github.com/devbasex/nd-factory/issues/284) | 委任の確定の認可: 委任から作る委任と取り消せる委任を親の内側に絞り、祖先の取り消しを照らす（#11 から分離） | `r3-design`、`redline-judge`、`delegation-mcp`、`confirm-delegation` | contracts・core・api | #11 から分けた。R3 の選択肢 (B) では作らず、課題を取り下げる。(A) でも、委任の発行と取り消しは共通原則の C2（認証・認可を変える）に当たるため、上の条件の表の C2 の改訂が出るまで着手せず、委任からの呼び出しは 403 のままにする |
| 1 | `projects-design` | [#144](https://github.com/devbasex/nd-factory/issues/144) | プロジェクトの設定: リポジトリを外す操作で主リポジトリを外す要求を拒む規定が、API とデータの設計に無い | 無し | contracts<br>detail/api.md・detail/database.md・screens.md | 2026-12-09 に目標 1〜5 の後へ回した（決定 191） |
| 1 | `projects-design` | [#259](https://github.com/devbasex/nd-factory/issues/259) | プロジェクトの画面: GitHub App を入れる流れと「スプリントが止まりきっていない」の表示に要る形と理由のコードが設計に無い | 同じ作業 | 同じ作業 | 2026-12-09 に目標 1〜5 の後へ回した（決定 191） |
| 1 | `screen-session` | [#196](https://github.com/devbasex/nd-factory/issues/196) | 画面の基盤の続き: ログインの切り替え・Retry-After の公開・枠の細部を、#4 と設計の後に仕上げる | `users-teams` | contracts・web・infra | 端末に残すログインのキャッシュを暗号化した保存先へ移す。#4 の呼び出しと同じリリースで切り替える。2026-12-09 に目標 1〜5 の後へ回した（決定 191） |
| 1 | `projects` | [#5](https://github.com/devbasex/nd-factory/issues/5) | プロジェクトとリポジトリ: プロジェクトを作ってチームへ割り当て、リポジトリを登録できる | `users-teams`、`projects-design`、`items-design` | contracts・core・api・web・infra | F6（割り当てを移す・閉じる）は #285 が受ける。2026-12-09 に目標 1〜5 の後へ回した（決定 191） |

## 見込みの並列度

触る場所をディレクトリの単位で書いたため、同じアプリを触る作業は 1 つずつ流れる。実際の並列度は、課題の設計で触るファイルが決まった時点で見直す。

| ステージ | 見込みの並列度 | 同時に流せる作業の例 |
| --- | --- | --- |
| 1 | 2 | `teams-design`、`cdn-rewrite` |
| 2 | 2 | `dispatch-design`、`machine-design` |
| 3 | 1 | 無し（1 つずつ） |
| 4 | 1 | 無し（1 つずつ） |
| 5 | 1 | 無し（1 つずつ） |

ステージをまたぐと、後のステージの設計の作業が、前のステージの実装と同時に流れることがある。ステージ 5 はステージ 4 の後に届くため、触る場所が重なるステージ 4 の作業の後に置く。ただし、保留の作業は待たない。

## 後に回すもの

ステージごとに、そのステージに入れないと決めたものを挙げる。

### ステージ 1

| 課題 | 題 | 回す先と理由 |
| --- | --- | --- |
| [#285](https://github.com/devbasex/nd-factory/issues/285) | プロジェクトの割り当てを移す: 別のチームへ移し、受け入れ・取り下げ・閉じるを確定できる（#5 から分離。F6） | ステージ 4。割り当てを移す・閉じる操作は、ステージ 1 の場面に要らない |
| [#88](https://github.com/devbasex/nd-factory/issues/88) | 行の版の移し: migrate の Lambda が自分を起こし直す lambda:InvokeFunction の権限が設計に無い | 最初にスキーマのバージョンを上げる課題の前まで |
| [#129](https://github.com/devbasex/nd-factory/issues/129) | 運用の監視: API・関数・ストリーム・移しの失敗と流量の上限を、アラームと運用の知らせで見ていない | ステージの受け入れ条件に含まれない運用の備えのため、ステージの作業にしない。ステージ 1 から実際のデータを保存するので、流すときはこの文書に行を足してから流す |
| [#130](https://github.com/devbasex/nd-factory/issues/130) | 戻しと保持: 表・進行表の DB・状態の S3 を戻す手順と、保持の期間・閉じたプロジェクトの片付けが無い | 同上 |
| [#132](https://github.com/devbasex/nd-factory/issues/132) | 秘密の回し方: OAuth の secret・GitHub App の私有鍵・Web Push の鍵・管理の役割の器を回す手順と周期が無い | 同上 |
| [#137](https://github.com/devbasex/nd-factory/issues/137) | 開発の目標（MVV Value 12・14・16）の受け先が設計に無い: リファクタリングの続け方・依存の更新と脆弱性・類似と競合の製品の調べ | ステージの受け入れ条件に含まれない設計の欠けのため、ステージの作業にしない。順は決めていない。流すときはこの文書に行を足してから流す |

### ステージ 2

| 課題 | 題 | 回す先と理由 |
| --- | --- | --- |
| [#286](https://github.com/devbasex/nd-factory/issues/286) | 通知: 人を待つものを Web Push と Slack で知らせ、通知先を管理できる（#8 から分離。F14・F15） | ステージ 3。ステージ 2 では、人を待つものを画面を開いて知る |
| [#44](https://github.com/devbasex/nd-factory/issues/44) | インフラの実測: 進行表の DB へ接続して、再開の待ち・カタログの分け方・差し替えの排他・ACU の平均を確かめる | 実測と費用の見込みの反映で、ステージの受け入れ条件に含まれない |
| [#138](https://github.com/devbasex/nd-factory/issues/138) | 費用の見込み: レーンの推論（サービスの推論 `managed`）の費用が入っていない | 費用の見込みの直しで、月間上限額の動きは変えない |
| [#258](https://github.com/devbasex/nd-factory/issues/258) | 実行: 承認の無いマージを GitHub の側でも止める（nd-factory のステータスチェックを必須にする） | 商用利用の開始の前に設計する |

### ステージ 3

メールの通知は後の段階に回す（課題は無い）。通知先は Web Push と Slack だけにする。

### ステージ 4

MCP の OAuth 2.1 による認可は後に回す（課題は無い）。画面で発行した委任の token を貼る形にする。起票の依頼と共通原則に当たる承認を委任に開くことは、NDF の共通原則が改訂されるまで作らない（[要求定義書の R3](nd-factory/requirements.md#委任が確定できる範囲)）。

### ステージ 5

| 課題 | 題 | 回す先と理由 |
| --- | --- | --- |
| [#9](https://github.com/devbasex/nd-factory/issues/9) | 開発ループ: 課題を続けて選び、スプリントを周回させられる | 5 つのステージの後（後の段階） |

### 5 つのステージの後

理由は[要求定義書の後の段階](nd-factory/requirements.md#後の段階)が持つ。

| 課題 | 題 | 中身 |
| --- | --- | --- |
| [#31](https://github.com/devbasex/nd-factory/issues/31) | 請求の仕組み: サービスの公開の前に、利用者から支払いを受ける形を決める | 請求の仕組み |
| [#9](https://github.com/devbasex/nd-factory/issues/9) | 開発ループ: 課題を続けて選び、スプリントを周回させられる | 開発ループ |
| [#131](https://github.com/devbasex/nd-factory/issues/131) | 退会と削除: 利用者とチームを消す操作が無く、個人情報を消す求め（Value 5）に応じる経路が無い | 退会と削除 |
| [#14](https://github.com/devbasex/nd-factory/issues/14) | 公開の準備: だれでも手順を読んで、自分の AWS へ nd-factory を設置できる | 公開の準備 |
| [#15](https://github.com/devbasex/nd-factory/issues/15) | 運用する環境の切り替え: 運用する環境の利用者を新しい側へ案内し、戻せる | 運用する環境の切り替え |
| [#16](https://github.com/devbasex/nd-factory/issues/16) | サービスの公開: 社内のテストを経て、運用する環境のサービスを公開できる | サービスの公開 |
| [#205](https://github.com/devbasex/nd-factory/issues/205) | 本番の環境: main へのマージで本番へ反映されるようにし、商用利用の開始の前に権限の分離を決め直す | 本番の環境 |
| [#372](https://github.com/devbasex/nd-factory/issues/372) | ホステッドの実行: サービスが起動するコンテナでレーンを回し、承認の待ちで休止する（#6 から分離。F17 のホステッド） | ホステッドの実行（2026-12-08 にステージ 2 から回した。決定 189）。先に要る作業は `execution` と下の #82 |
| [#82](https://github.com/devbasex/nd-factory/issues/82) | 進行表の DB: 共有のクラスタでは A の役割から B の存在と数が見え、I2 を満たす分け方へ戻す | ホステッドの実行の前提（2026-12-08 にステージ 2 の `progress-db` から回した。手元のマシンは進行テーブルの DB を使わない） |
| [#29](https://github.com/devbasex/nd-factory/issues/29) | 使える量と費用: 月の上限額でスプリントを止め、使った額を通貨で読める | 月間上限額（2026-12-08 にステージ 2 の `usage` から回した。手元のマシンの推論は `byok` だけで、サービスの費用が生じない） |
| [#126](https://github.com/devbasex/nd-factory/issues/126) | usageAddItem: 月の替わり目に旧月の行が無いと、新月の行へ費用を足し、旧月の上限の判定から漏れる | 月間上限額（#29 と同じ作業） |

## ステージの作業にしないもの

次の課題は、実装を `develop` へ入れた後も開いている。残る確認と閉じる判定は課題の側で行い、並列開発計画に入れない。残る実装が見つかったら、「ステージごとの課題」の表に行を足してから流す。

| 課題 | 題 | 中身と、前提にする作業 |
| --- | --- | --- |
| [#2](https://github.com/devbasex/nd-factory/issues/2) | 形の正本と横断の部品: 1 つの操作の表から型・API・MCP の道具・ダミーデータを作れる | スキーマの正本と横断の部品。ステージ 1 の作業の前提 |
| [#13](https://github.com/devbasex/nd-factory/issues/13) | インフラ: 常駐する計算と NAT なしで、自前の VPC・Aurora・ECS を安く立てられる | インフラ。後の段階のホステッドの実行（#372）の前提（2026-12-08 まではステージ 2 の `execution` の前提） |
| [#133](https://github.com/devbasex/nd-factory/issues/133) | データの置き場: 招待・GitHub App の導入・持ち込みのキー・実行の設定・月の上限額の行が、表と鍵と集約に無い | データの行の設計。ステージ 1・2 の作業の前提 |
| [#134](https://github.com/devbasex/nd-factory/issues/134) | 実行: NDF の進め方 auto・fast で承認ゲートが自動で越えられるとき、照らす守りがレーンを落とす | 承認が自動で通る進め方の守り。ステージ 2 の `execution` の前提 |
| [#135](https://github.com/devbasex/nd-factory/issues/135) | 実行: NDF 11.0.32 の契約への追い付き（子へ渡す環境変数・引継ぎ文書の保持・承認資料の材料・古い名前） | NDF の入出力の取り決めへの追随。ステージ 2 の `execution` の前提 |
| [#136](https://github.com/devbasex/nd-factory/issues/136) | NDF との契約: 固定の点を 11.0.32 へ上げ、受ける組（決定 104）と照合を新しい契約で効かせる | NDF の固定の値と照合。ステージ 2 の `execution` の前提 |
| [#147](https://github.com/devbasex/nd-factory/issues/147) | 手元のマシンと nd ランタイムのセキュリティを設計する（隔離・資格情報・API と配布物の真正性） | 手元のマシンの守りの設計。ステージ 2 の `machine` の前提 |
| [#164](https://github.com/devbasex/nd-factory/issues/164) | 反映のパイプライン: 起点のブランチへの push から承認を待たずに反映まで進める | 反映のパイプライン。どのステージの提供にも使う |

この文書に番号の無い開いた課題（検査とテストの直し、運用の手順、開発の進め方など）は、ステージの受け入れ条件に含めない。ステージの場面に要ると分かったら、この文書を直してから足す。

## 並列開発計画の直し方

**並列開発計画を直すときは、先にこの全体の開発計画を直す。** 並列開発計画（`.ndf/parallel/` の下の JSON。コミットしない）はこの文書の表から作るもので、JSON だけを直すと、課題を流した順の理由を後から追えなくなる。

1. この文書の「ステージごとの課題」の表（作業・課題・先に要る作業・触る場所）を直し、`develop` へマージする
2. 表から JSON を作り直す。作業の名前・課題・触る場所は表のとおりに写す。「保留の作業」の表の作業は JSON に載せない
3. `after` を付ける。「先に要る作業」の依存と、触る場所が重なる作業の組のすべてに順序を付ける。重なる組の向きは次のとおりにする
   - 基本は、ステージの番号の小さい作業を先にし、同じステージでは表の上の行を先にする
   - ステージ 4 の `r3-design`・`redline-judge` と重なるステージ 4 の作業が、分けた課題でなく、この 2 つのどちらにも依存しないときは、その作業を先にする
   - `hold-design` は `r3-design` に依存するため、上の例外に当たらない。基本のとおり、表で上の行にある `r3-design`・`redline-judge` を先にする
4. `ndf lanes init <並列開発計画> <スプリント実行計画>...` が `ok` を返すことと、JSON の課題の集まりが、「ステージごとの課題」の表の課題の集まりと一致することを確認する
5. 始めた後の計画は、`ndf lanes set`・`ndf lanes row add` などで、この文書に合わせる

次の場合も、同じ手順で先にこの文書を直す。

- 課題の設計で、触るファイルが決まった
- ステージに要る作業で課題の無いものが見つかった（このリポジトリに起票してから行を足す。番号の無い行は置かない）
- 課題を分けた、まとめた、取り下げた
- 保留の作業の条件がそろった（行を「ステージごとの課題」の表へ移してから、JSON に足す）

課題を自動で流し始める操作（`ndf lanes start`）は、持ち主が再開を決めるまで打たない。
