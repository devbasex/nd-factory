---
covers:
  - "apps/web/src/routes/**"
  - "apps/web/scripts/build-route-operations.ts"
---
# 画面のルートと操作

画面の URL と、呼べる操作と、場面ごとの手数の上限を受け持つ。画面の一覧の表はこの文書が正本で、ルートごとに呼べる操作の型をここから生成する。ここではセッションが中心のチャットモードを書く。[ミッションモード](../mission-mode.md) の作りは [別の文書](mission-mode.md) にあり、ここにはルートへの影響だけを書く。チャットモードの作り直しの残りは [画面の作り直し](#画面の作り直し) にある。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 画面マップ | `routes/route-table.ts` | ルートの URL・群・オフラインで読めるか・画面の題。ほかの所に URL を書かない |
| ルーター | `routes/router.tsx` | 表の行からルートを作り、[枠まで描けないときの表示](web-foundation.md#描くときの失敗)を付ける |
| 操作の対応 | `routes/route-operations.generated.ts` | 下の「画面一覧」から生成した、ルートごとの操作の名前 |
| 生成 | `scripts/build-route-operations.ts` | 見出し「画面一覧」の直後の最初の表を読む。表が無い・ルートが欠けるときは、何も書かずに落ちる |

## 画面マップ

ルートは 14 本だけにする。R3〜R5・R7・R8・R10〜R13・R15 は欠番で、番号を文書とテストが引くので詰めない。R8・R10〜R13 だったプロジェクトとチームの管理の画面は、設定の「チーム」（R9）の項目にまとめた。機能ごとの一覧・タブ・転送のルートを足すと、人を待つものが散らばり、画面を渡り歩く。チームを作る・Personal Access Token（委任）を発行するは、ダイアログにしてルートを足さない（決定 21）。プロジェクトのページ（R3〜R5）を持たないのは、進みを会話とキューで読むためである。サインイン直後のセットアップ（R18）とマシンの登録（R20）はルートにする。R18 は、最初の画面から移し、GitHub と NDF の認証から戻るので、直に開く URL が要る。R20 は [途中で離れて戻る](#途中で離れて戻る画面)。ndf-home のリポジトリのテーマ（R24）は、直に開き、文書から「戻る」で戻るのでルートにする。過去のセッション（R25）は、100 件を超える一覧から探すので、左ペインに収まらずルートにする。URL には ID だけを載せる。テーマの名前には事業や人事の中身を含みうるので、履歴に残さない。

| 決まり | 理由 |
| --- | --- |
| プロジェクトの画面は `/p/:projectId`、チームの画面は `/t/:teamId`、手元の会話は `/m/:machineId` で始める | URL だけで何の何かが決まり、通知から直に開ける。認可の単位とも一致する。今のチームを画面の中の状態で持つと、URL に載せられない |
| セッション（R17）の URL に、プロジェクトもチームも入れない | 手元の会話はどのプロジェクトのものか分からないことがある。人ごとの見え方を URL に載せると、同じセッションの URL が人によって変わる |
| ルートを `#` の後ろでなく path で持つ（決定 38） | 通知に載せる URL が読みやすく、サインインの後の戻り先の値と混ざらない。直に開いたときの `index.html` は[配信の書き換え](app-stack.md#フロントの配信の書き換え)が返す |
| 割り当ての外の ID は「見つからない」にする | 権限が無いと言うと、存在が伝わる |
| 知らない URL は、履歴を置き換えて `/` へ移す | 転送の表を持たずに済む |

画面ではない戻り先が 4 つあり、ルーターより先に見分ける。`/signed-out` はサインアウトの戻り、`/me/logins/return` はログインをつなぐ戻り、`/github/return` は [GitHub App を結ぶ](users-and-teams.md#github-app-の導入を結ぶ)戻り、`state` と、`code` か `error` のどちらかを持つ `/` はサインインの戻りである。`error` の付いた戻り（IdP か Cognito が断った）もサインインの戻りとして受け、[サインインの画面](signin.md#サインインの画面)で理由を出す。ただの `/` として開くと、断られた理由を伝えられない。前の 3 つの `code` を普通のサインインに渡すと、別の流れの値で照合に落ちる。

サインインの前に開いた画面へは、サインインの後に戻す。通知から開いた承認を、セッションが切れていても探し直さずに読めるようにするためである。戻すのは、同じオリジンで画面マップに合う URL（R1 を除く）だけにし、外の URL へは移らない。

最初の画面（R2）は、最後に開いたセッションの会話（R17）へ、履歴を置き換えて移す。最後に開いたセッションは端末に残す。無いか、今の一覧に無ければ移さずに、次にすることを案内する。マシンが無ければ登録、セッションが無ければ始め方、どちらもあれば一覧から選ぶことである。「セッションの一覧」のボタンから来たときも移さない。会話から一覧へ戻れなくなるためである。席のあるチームが 1 つも無い人には、先にチームの作成を出す。セットアップの途中（自分のセッションが無く、この端末でセットアップを終えた印も無い）なら、会話や案内より先に R18 へ移す。

やめたルートの古い URL は、知らない URL と同じく R2 へ移る。ただし設定のルート（R8・R10〜R13）の古い URL は、[やめるルート](#やめるルート)のとおり R9 の項目へ、検索の値（`?notice=` など）を残して移す。R8 はプロジェクトのチームを引くので、枠がプロジェクトの一覧を読むまで待ち、見えないプロジェクトは R2 へ移す。プロジェクトのページ（R3〜R5）も同じくチームを引き、ヘッダーのチームを切り替えて R2 へ移す。R15（サービスが立てるオーガナイザーの会話）は見本だけで、動く操作が無かった。サービスが立てる AI を作るとき（[#10](https://github.com/devbasex/nd-factory/issues/10)）にセッションの形で設計し直す。

## ナビゲーション

PC とタブレットでは、上にヘッダー、左にセッションの一覧、下端に状態の帯を置く。スマートフォンでは、一覧と画面を 1 つずつ出し、状態の帯は出さない。帯の値は、会話を読む狭い画面で場所を取るほど急がない。

| 場所 | 置くもの |
| --- | --- |
| ヘッダー | ロゴ・[モードの切り替え](mission-mode.md#モジュールの構成)・チームの切り替え・検索。640 px 未満では「承認待ち・問い合わせ」の入口と、アカウント欄を開く人のマークも置く |
| 左の列 | 「承認待ち・問い合わせ」の入口と件数・左ペインを開閉するボタン・「新しいセッション」・[セッションの一覧](local-conversation.md#セッションの一覧)と、その下の [過去のセッション](local-conversation.md#過去のセッション) の入口・左下のアカウント欄（640 px 以上だけ） |
| アカウント欄 | 設定（下にシークレット・通知）・マシン・ndf設定・チーム・配色テーマ・サインアウト。要対応の件数と、直せる 1 件を一番上に出す。640 px 以上では左下の名前の欄、未満ではヘッダーの人のマークだけに出す |
| スマートフォンの下端 | 一覧へ戻るボタンと「新しいセッション」。一覧では置かない |
| 下端の帯 | つながり・マシンごとの起動中の数・Claude アカウントの使用率・[バージョン](repository.md#バージョン) |

- **ロゴをヘッダーの先頭（左端）に置き、すぐ隣に開閉や一覧のボタンを置かない**。どのサービスの画面かが、どのルートでも同じ位置で分かる。押すと R2 を開く。ロゴのすぐ右は、モードの切り替えにする
- **スマートフォンの一覧へ戻るボタンは、画面の下端に留める**。会話では「一覧」と短くして左に寄せ、モデルとコンテキストの行と 1 行にする。よく使う移動なので、片手の親指で届く所に置く。入力欄などの帯は、その上に置く。補助パネルが画面を覆っている間は、資料を読む高さを残すために隠し、パネルを閉じると戻す。[会話の入力欄に触れている間](local-conversation.md#画面の置き方)も隠す。横にしたスマートフォン（高さ 500 px 未満）では本文の高さを残すため、ヘッダーの右端に置く
- **設定は、アカウント欄から開く**。毎日は使わないので、一覧と会話に並べない。Claude のチャットと同じ位置なので、探さずに見つかる
- **アカウント欄の行は、チームとプロジェクトの数で変えない**。所属チームとプロジェクトは並べず、「チーム」の 1 行を置く。チームの数に上限は無く、並べると、左下から上へ開く PC の欄で「設定」が遠くなるためである。押す回数は [モック](../mock/layout/index.html) の 4 にある
- **「チーム」は、ヘッダーで選んだチーム（「すべてのチーム」なら設定の「チーム」のタブと同じチーム）の設定を、「プロジェクト」の項目を開いて出す**（`/t/:teamId?item=projects`）。プロジェクトが 1 つなら、その設定（`&project=:projectId`）まで開く。席のあるチームが無ければ行を出さない。プロジェクトの設定には、1 つなら 2 回、2 つ以上なら 3 回で届き、どの幅でも同じである。見るのは枠が読んだ `projects.list` だけである（I2）
  - 採らなかった案: よく使う 3 つに絞る。記録が要り、並びが変わって探しにくい。一覧だけをスクロールさせる。欄がいつも高さの上限まで広がり、ヘッダーのチームの切り替えと役目が重なる
- **640 px 未満では、アカウント欄をヘッダーの右に人のマークとして置く**。この幅では一覧と画面を 1 つずつ出すので、左下の名前の欄は会話などの画面から見えず、一覧の末尾で「停止中」を開くとさらに離れる。名前の欄には設定のマークも文字も無く、設定の入口と分かりにくい。ヘッダーならどの画面にも出て、マークを押して「設定」を選ぶ 2 回で開ける。マークは要対応の件数を右上に重ね、名前は読み上げにだけ渡す。同じメニューの入口を 2 か所に出さないよう、この幅では一覧の末尾の名前の欄を出さない
- **チームは、ヘッダーで切り替える**。1 人が複数のチームに入るので、どのチームのものを見ているかを、どの画面でも同じ所に出す。初めは「すべてのチーム」で、切り替えると、セッションの一覧がそのチームのものになる。チームの作成と、持ち主のチームへのプロジェクトの作成も、ここから開く。640 px 未満のヘッダーでは「すべてのチーム」が入らず切れるので、「全チーム」と短く出し、ボタンは名前の幅だけを取る
- **ヘッダーで選んだチームと、設定の「チーム」で開くチームをそろえる**。ヘッダーでチームを選ぶと、設定の「チーム」を開いていればそのチームへ移り、開いている項目は保つ。設定でチームを替えると、ヘッダーもそのチームにする。ただし、ヘッダーが「すべてのチーム」のときは替えない。セッションの一覧が急に絞られるためである。ヘッダーで「すべてのチーム」を選んでも、設定は開いているチームのままにする
- **選んだチームは、URL でなく端末に残す**。変わるのは見え方だけで、見てよい範囲は変わらない。席を失ったチームを選んだままなら、「すべてのチーム」に戻す
- **絞っていても、「承認待ち・問い合わせ」の入口の件数と、ほかのチームの要対応の件数は出し続ける**。絞ったまま忘れて、待っているものを見落とさないためである（決定 22 を改める）
- **チームの分からない会話は、「すべてのチーム」のときだけ出す**。特定のチームの一覧に混ぜると、誤って結び付ける。絞っている間は、出していない件数を添える。結び付け方は [セッションの一覧](local-conversation.md#セッションの一覧) にある
- 席の無いチームは、切り替え・一覧・件数のどこにも名前も数も出さない（I2）
- **帯には、今の値が分かるものだけを出す**。読めていない値を 0 と見せず、つながらない間は、つながりだけを出す。起動中は、要対応・実行中・指示待ちのセッションを数え、会話のまだ無い準備の途中のものも含める。つながらないか一時停止中のマシンの起動中の数と、5 分より古い使用率は、欄ごと出さない
- **人の答えを待つものの入口は、どの幅でも [承認待ち・問い合わせ](#承認待ち問い合わせ) の 1 つだけにする**。640 px 以上では左ペインの上（閉じても細い列に残す）、640 px 未満ではヘッダーに置く。名前は「承認待ち・問い合わせ」のまま読み上げる。件数は 0 と、読めていない間は出さない。ただしミッションモードのヘッダーでは、読めていない間を「?」にし、0 件と見分ける。名前は数で変えず、数は説明として読み上げる。ヘッダーに、同じものの短い一覧は持たない。短い一覧では材料を読めず、もう 1 回押して R16 へ移ることになり、同じ件数の入口が 2 つあると、どちらを押すか迷うためである。受信箱の印は封筒と読まれ、承認待ちの入口と伝わらなかったので、印はベルにする。並べるものの決め方は [待つものの決め方](#待つものの決め方) にある
- 検索は、[検索・コマンド](web-foundation.md#検索コマンド) を開く
- 「新しいセッション」は、始めるプロジェクトとマシンなどを選ぶダイアログを開く。決まりは [セッションを始めてから指示するまで](web-screens.md#セッションを始めてから指示するまで) にある
- 設定は、上に「アカウント」（R14）「自分のマシン」（R19）「チーム」（R9）「[ndf設定](ndf-settings.md)」（R23）のタブを並べ、区分ごとの要対応の件数を添える。チームのタブは、ヘッダーで選んだチームか、席のある最初のチームを開く。プロジェクトの設定は、チームの「プロジェクト」の項目で開く
- 通知の種類ごとに開く画面は、[通知の種類の表](decisions.md#通知)に従う。URL に通知の ID（`?notice=`）を添え、開いた画面が既読にする
- 通知の一覧の画面は持たない。通知は承認待ちの行の未読の点と会話の項目に出し、開くと既読にする。同じものを 2 か所に並べない

### 左ペインの開閉と幅

640 px 以上の幅では、左の列（左ペイン）を閉じることも、幅を変えることもできる。会話を広く読みたいときと、長いリポジトリの名前を読みたいときのためである。640 px 未満では操作を出さず、覚えた値も使わない。

| 操作 | 手段 |
| --- | --- |
| 開閉 | 左ペインのボタン（開いている間は左ペインの上端の右、閉じている間は本文の左上）・`Ctrl B`（macOS は `⌘B`）・[検索・コマンド](web-foundation.md#検索コマンド)の「左ペインを閉じる」「左ペインを開く」 |
| 幅 | 右端の分割線のドラッグ。分割線にフォーカスして左右の矢印キー（16 px ずつ）・`Home`（下限）・`End`（上限） |
| 既定の幅に戻す | 分割線のダブルクリック |

- **開閉のボタンは、ヘッダーでなく左ペインに置く**。ヘッダーに置くと、ロゴを右へ押しやるか、ロゴの隣に並ぶ。左ペインの中なら、何を閉じるボタンかも場所で分かる
- **閉じている間は、「承認待ち・問い合わせ」の入口・開くボタン・「新しいセッション」だけの細い列を、本文の左に残す**。本文の上に重ねると見出しや会話を隠し、本文の流れに置くと長い会話を送ったときに見えなくなる。本文の左の余白を詰めて、減る幅を抑える。入口の件数は開閉によらず出す
- **幅は 200 px から 480 px まで、既定は 270 px にする**。描く幅は画面の 40%（既定の幅より狭くはしない）でも止める。タブレットの幅で、本文が読めないほど細くなるためである。1024 px 以上で [補助パネル](web-screens.md#補助パネル)を横に並べる間は、会話とパネルの下限を残す幅でも止める。覚えた幅は変えないので、広い画面へ戻すと元の幅で出る
- **開閉と幅は、端末の localStorage（`nd-side-pane`）に置く**。最初に描くときから使えるので、開いてから閉じる動きを見せない。見え方だけの値で秘密を含まないので、サインアウトでも消さない。保存できない端末では、ページを開いている間だけ保つ
- **開閉するときに左ペインの中にあったフォーカスは、開閉のボタンへ移す**。見えない所にフォーカスが残ると、キーボードで続きを操作できない
- 補助パネルと本文は、`ui.css` の 1 つの値（`--nd-side`）から位置と幅を決める。下端の帯は、開閉によらず画面の幅の全体に出す

### 承認待ち・問い合わせ

自分の答えを待つものを、すべてのセッションとプロジェクトから 1 つの一覧に集め、その場で答える画面（R16）である。会話に流れたものは読み落とすので、ここを見れば足りるようにする。名前が「承認待ち」だけだと質問が入っていると分からないので、問い合わせも名前に出す。

| 種類 | 元になる値 | 右に出すもの | 答えないと止まるもの |
| --- | --- | --- | --- |
| 承認 | 待っている承認の依頼（`approvals.list`）のうち、置き場が自分のマシンで、人へ出たもの（オーガナイザーが人へ出したか、期限を過ぎたもの。[オーガナイザーが先に捌く](decisions.md#オーガナイザーが先に捌く)）。セッションのキューの計画の `asking` と `ndf run` の `waiting` からは行を足さない | 承認資料と答えの欄（[業務の画面](web-screens.md#承認の流れ)） | その Issue の実装・マージ・リリース。会話は続く |
| 質問 | `ndf ask` の質問の依頼（区分 `ask`）と、会話が開いている標準の質問 | `ndf ask` は判断資料と答えの欄。標準の質問は会話ログの末尾から読んだ問いと選択肢 | `ndf ask` はその質問に関わる作業だけ。標準の質問は会話 |
| 検証依頼 | `ndf ask` の検証依頼の依頼（区分 `verify`。[検証依頼](decisions.md#検証依頼)） | 対象・目的・理由・時間と影響・準備・手順（開く所・すること・こうなれば正しい。印を付けられる）・戻し方と、期待どおり・期待と違う・できない・後での答えの欄 | 対象の Issue を閉じること。会話は続く |
| ツールの許可 | 会話の状態の [`terminal_waiting`](machine-conversations.md#会話の状態) | 端末につなぐコマンド。画面からは答えられない | 会話 |
| ブラウザーでの承認 | 会話の状態の [`browser_approval`](machine-conversations.md#ブラウザーでの承認) | コマンド・開く URL・コード・期限 | コマンドと会話 |
| 失敗 | セッションのキューで失敗した Issue（`session_queues.list`）。捌く者が人へ回したものと、期限の段を尽くして捌けなかったものだけ（[キューの失敗を会話へ自動で頼む](decisions.md#キューの失敗を会話へ自動で頼む)） | 人がすることと理由（捌けなかったものは経過も）・失敗の理由・[続きから実行と一覧から削除](#止まった実行の対処)・実行の詳細へのリンク | その Issue。会話は続く |
| 中断 | 途中で終わった実行（同じ値）のうち、会話に結び付くもの。セッションの停止で止めたものと、進めていたプロセスが消えたもの | 中断の理由と止まった工程・セッションの再開で続きを始められなかったときはその理由・失敗と同じ操作 | その Issue。会話は続く |
| 再ログイン | Claude か GitHub のログインが要ると分かって失敗したセッションのコンテナ（`session_containers.list`）と、キューの認証切れ（`session_queues.list` の `auth_stopped`） | 準備の画面へのリンク。認証切れは、理由と「NDF の認証」へのリンク | セッションの開始。認証切れは、計画の新しい作業 |

- **待ち始めた古い順に並べ、種類とプロジェクトで絞れる**。行には、種類・問いの 1 文・どのセッションか・Issue・待っている時間・答えないと何が止まるかを出す。検証依頼には、かかる時間の目安も出す。急ぐかどうかを、開かずに決められるようにするためである
- **行を選ぶと、同じ画面の右に材料と答えの欄を開く**。1024 px 未満では一覧と入れ替え、「一覧に戻る」を置く。欄の先頭には、選んだ行と同じ種類の印と問いの 1 文を出し、その下に止まるものと材料を続ける。承認資料の題は依頼の問いと違う語のことがあり、一覧と入れ替える幅では一覧も見えないので、どの行の詳細かが分からなくなるためである（[モック](../mock/layout/index.html) の 3）。PC の幅では、選んだ行に左の線と地の色の印を付ける。選んだ行は `?item=<行の鍵>` で指すので、読み直しても開いたままになる。どの行にも会話へのリンクを置く
- **1024 px 以上では、一覧と右のパネルの境目で幅を変えられる**。承認資料は長い文や表が多く、広げて読みたいためである。分割線は [補助パネル](web-screens.md#補助パネル) と同じ部品（`ui/side-divider.tsx` の `PaneDivider`）で、ドラッグ・矢印キー・Home と End で動かし、ダブルクリックで既定に戻す。既定は一覧 2・パネル 3 の割合で、一覧もパネルも 280 px（足りなければ半分）より狭くしない。範囲の計算は `ui.css` の `.nd-waiting-detail` の 1 か所に置く。幅は補助パネルと同じ localStorage（`nd-panel-width` の `waiting`）に覚え、会話の横の補助パネルとは別の値にする。並ぶ場所の幅が違うためである
- **答えが確定すると、次の行を開く**。標準の質問は、送った時に進む。答えた承認は読み直しを待たずに一覧から外し、一覧・会話・入口の件数をすぐに読み直す。2 か所で答えても、先に確定した 1 つだけが効く（後の方は 409）
- **ほかの人のマシンで待つ承認は、別の節に分けて件数に入れない**。読めるが、答えられるのはマシンの持ち主だけである
- **入口は、どの画面でも見える所に 1 つだけ置き、件数を添える**。置き場は [ナビゲーション](#ナビゲーション) にある。`?open=notices` を付けた URL は、届いた古いリンクのために、この画面を開く
- **待っている時間は、種類ごとの待ち始めた時刻から数える**。標準の質問は問いの ID の後半（問いが開いた時刻）、ツールの許可は `terminal_waiting_since`、ブラウザーでの承認は `browser_approval` の `since` を使う。状態の `at` はハートビートのたびに新しくなるので使わない。待ち始めた時刻の分からない行（送らない版の nd ランタイムの会話など）は、時間を出さずに最後に並べる
- 止まったオーガナイザーは出さない。オーガナイザーの API がまだ無いためで、[オーガナイザー](organizer.md#これから作るもの) を作るときに足す

### 止まった実行の対処

失敗と中断の行を開くと、止まった時刻と工程と、次の操作を出す。操作は `screens/waiting-run.tsx` が持ち、ミッションモードの最初の画面（R2）の [異常の行](../mission-mode.md#異常の種類と対策) も同じ部品を使う。人の介入を前提にしない（Value 2）ので、会話で頼まなくても、見た所で片付けられるようにする。

| 操作 | 出すとき | すること |
| --- | --- | --- |
| 続きから実行 | セッションが動いている | `session_runs.continue` で、止まった工程から `ndf run` を始める。始まったことか、始められなかった理由を、同じ所に出す |
| 再開 | セッションが停止中か失敗 | 会話の [再開](local-conversation.md#停止再開削除) と同じ。動いていないと続けられないので、続きから実行の代わりに出す。停止で中断した実行は、[再開だけで続く](session-queues.md#セッションのキュー) |
| 一覧から削除 | 実行がある | `session_runs.dismiss` で、この一覧・入口の件数・会話の要対応から消す。実行の記録・Issue・PR は変えない |
| 会話に対処を頼む | いつも | 行の題と失敗の理由を添えた依頼を、そのセッションの会話に送る（`local_inputs.create`）。実行の無い失敗（リリースの失敗など）と、続きがまた同じ工程・同じ理由で止まったときは、主のボタンにする |
| 対処済みにする | 続けられる実行が無く、キューに項目がある（リリースの失敗・セッションのリポジトリでない実行） | `session_queue_items.dismiss` で、この一覧・入口の件数・会話の要対応から消す。Issue・PR・NDF の記録は変えず、承認も回答もしない。理由が変われば、また出す。見せた後に理由が変わったか消えて断られたら、一覧から外さず、そのことと押し直し方を出す |

- **中断を失敗と分ける**。人が止めただけのものを失敗と出すと、どの失敗に手を打つべきかが分からなくなる。見分け方は [セッションのキュー](session-queues.md#セッションのキュー) にある。人が `ndf run --stop` で止めた実行は、対処を待たないので並べない
- **一覧から削除したことは、サーバーに置く**。ほかの端末でも消える。実行の最終更新と比べるので、もう一度動いて止まれば、また並ぶ
- **Issue が閉じたか PR がマージされた実行は、自動で消える**。nd ランタイムが 5 分ごとに確かめる
- **続きを始めた後は、操作を 3 分まで隠す**。キューは 1 分ごとに届くので、その間は止まったままに見え、2 回押される。実行中と届けば行が消え、3 分たっても止まったままなら、もう一度押せる
- **どの行にも、利用者ができる操作を置く**。実行の無い失敗（リリースの失敗）とセッションのリポジトリでない実行は、nd ランタイムが続けられないので続きから実行を出さず、会話に対処を頼むと対処済みにするを出す。操作の無い行を残すと、対処の済んだものと要るものを見分けられない
- **失敗した時刻を出す**。実行は最終更新、実行の無い失敗は API が付けた [初めて届いた時刻](session-queues.md#セッションのキュー) を日時で出す。古い失敗だと分かるようにするためである
- **続きから実行した後にまた止まったら、そのことと止まった時刻を出す**。押したことが効いたかを分かるようにするためである。前と同じ工程・同じ理由で止まったときは、原因が残っていると出し、会話に対処を頼むを主のボタンにする。原因が外で直ったかを画面は判定できないので、続きから実行も押せるまま残す
- **止まったセッションのものも、件数に数える**。対処を待つことは変わらない。会話の一覧では、その会話を停止中のままにする

### 待つものの決め方

[承認待ち・問い合わせ](#承認待ち問い合わせ) に並べるものと、その入口の件数を、次のとおりに決める。

- **入口の件数・R16 の一覧・セッションの一覧の要対応を、同じ値から決める**。枠のセッションの一覧と同じ読み出し（R2 の操作）の値から並べるものを決め、並べたものが結び付くセッションを、一覧で要対応にする。実行中のセッションも、承認や、失敗・中断の対処を待っていれば要対応になる。答えられない問い（席の無いチームのコンテナの会話と、次の開発コンテナの会話）は、一覧でも要対応にしない
- **画面から答えられない開発コンテナのものは出さない**。PC で [送信と回答を許していない](dev-containers.md#開発コンテナへの送信と回答) 間は、質問・承認・ツールの許可・ブラウザーでの承認・失敗と中断のどれも、件数・R16 の一覧・要対応に入れない。開いても答えられず、件数だけが残って、答えられるものを埋もれさせるためである。判定は `packages/contracts` の `acceptsScreenInput` の 1 か所に置き、API の断りと同じものを使う。知らせの元になる承認と `ndf ask` の質問の依頼は、セッションのコンテナにしか作らないので、開発コンテナの会話からは送られない
- **席の無いチームのものは出さない**。承認はプロジェクトの、コンテナはコンテナのプロジェクトの、チームの席で絞る。見えないプロジェクトのものも出さない（I2）
- **読めていない間は、件数を出さず、一覧にも「読み込めていません」と出す**。待っている承認かチームが読めていなければ、0 件と見せない
- **対応が済めば一覧から消える**。会話の状態は枠の一覧と同じ 5 秒ごと、待っている承認は画面が見えている間 30 秒ごとに読み直すので、ほかの端末で答えたものも消える。この端末で答えたものは、すぐに読み直す
- **`ndf ask` の質問は、依頼の行 1 つにする**。標準の質問の行は、開いている質問のある会話だけに出す
- 端末の通知と Slack へ送るのは、承認と `ndf ask` の質問だけである。標準の質問・ツールの許可・ブラウザーでの承認・失敗・中断・再ログインは、まだ送らない

## 手数の目標

利用者がよく行う場面ごとに、押す・選ぶの回数と、通るページの数の上限を置く（決定 20）。文字の入力と IdP の画面の中の操作は数えない。文で「手数を減らす」と書くだけでは、増えたことに気づけないので、e2e が数えて上限を超えたら落とす。

| 場面 | 始まり → 終わり | 手数 | ページ | 目標の待ち時間 |
| --- | --- | --- | --- | --- |
| S15 会話で指示する | セッションの会話 → 送った文が出る | 1 | 0 | 1 秒 |
| S1 始める | 「新しいセッション」→ 準備が始まる（プロジェクトとマシンは選んである） | 2 | 0 | 2 秒 |
| S2 いま | アプリを開く → 最後に開いたセッションの会話と、「承認待ち・問い合わせ」の入口の件数 | 0 | 1 | 端末の写しから 1 秒、最新まで 3 秒 |
| S3 承認 | 「承認待ち・問い合わせ」の行 → 資料を読む → 確定 | 2 | 0 | 2 秒 |
| S3 却下 | 同じ | 3 | 0 | 2 秒 |
| S5 通知から承認 | 端末の通知 → 確定 | 2 | 1 | 通知を押してから 2 秒で読める |
| S5 Slack から承認 | Slack の URL → 確定 | 2 | 1 | 同じ |
| S6 移動中に読む | オフラインで開く → 承認資料 | 2 | 1 | 端末の写しから 1 秒 |
| サインインから | サインインの画面 → 最初の画面（R2） | 1 | 1 | — |

- 承認資料・Issue の候補は、別のページへ移らずに読めるようにする。GitHub へのリンクで代えてよいのは、コードと差分だけである
- 待ち時間は 4G 相当に絞った回線で測って記録する。実行する機械で値が揺れるので、合否には使わない
- 写しからの表示は、利用者の操作を待たずに出るまでを、本番のビルドで測る（`e2e/device-cache.spec.ts`）。結果は下の「写しからの表示の計測」に置く

### 写しからの表示の計測

2026-12-13 に、本番のビルドと Service Worker で開き直し、ページを開いてから写しの中身が初めて描かれるまでを測った。値は 5 回の中央値で、幅は左から 360・768・1280 px である。

| 開いた画面 | つながらない | 4G 相当 |
| --- | --- | --- |
| 承認待ち・問い合わせ（R16） | 77・81・92 ミリ秒 | 699・696・697 ミリ秒 |
| 承認資料（R6） | 71・69・75 ミリ秒 | 694・687・690 ミリ秒 |

どれも目標の 1 秒に収まる。4G 相当で約 0.6 秒長いのは、写しを出す前に token の取り直しと利用者の読み出しを 1 回ずつ待つためである。API とログインの応答は差し替え、1 回に 300 ミリ秒（往復の遅れ 150 ミリ秒の 2 倍）を足した。開発用の Linux のヘッドレスの Chromium で 1 つずつ測り、CPU は絞っていない（実機の値でない）。

## 画面一覧

「機能」は[設計書の機能一覧](../design.md#機能一覧)の番号、操作は [API の操作の一覧](contracts.md#操作の表) の名前である。画面にしか無い操作は持たない。人に限る操作かどうかは、操作の定義（`packages/contracts`）が持つ。

**載せるのは、API の処理がある操作だけにする。** 処理の無い操作を呼ぶと、本番の画面がいつも「読めませんでした」と出す。今の例外は、R9 の利用量・上限額と、R14 の委任の操作である。表には載せるが、呼ぶ項目を[画面に出さない](web-screens.md#今の画面で残るもの)。

| HTTP のルート | 画面 | 機能 | 読む・書く API の操作 | オフライン |
| --- | --- | --- | --- | --- |
| R1 `/signin` | サインイン | F1 | `sessions.create` | 読めない |
| R2 `/` | 最初の画面。セットアップの途中なら R18 へ、そうでなければ最後に開いたセッション（R17）へ移す。ミッションモードでは、仕事の続き・答えを待つもの・任せているものの要約を出す（[ミッションモード](mission-mode.md)）。枠の一覧・チームの切り替え・下端の帯・「承認待ち・問い合わせ」の入口の件数の読み出しも、この行の操作で行う | F27・F5・F3・F30・F31・F11・F44・F43 | `users.get`・`themes.list`・`teams.list`・`projects.list`・`repositories.list`・`repositories.get`・`machines.list`・`machine_runtime.update`・`local_sessions.list`・`session_containers.list`・`session_containers.create`・`session_containers.stop`・`session_containers.resume`・`session_containers.restart`・`session_containers.rename`・`session_containers.delete`・`session_secrets.list`・`session_clouds.list`・`session_handoffs.list`・`session_queues.list`・`ndf_auths.get`・`approvals.list`・`allowed_domains.list`・`allowed_domains.create`・`session_runs.continue`・`session_runs.dismiss`・`session_queue_items.dismiss`・`local_inputs.create` | 読める |
| R6 `/p/:projectId/approvals/:approvalId` | 承認の詳細 | F11・F12・F14 | `approvals.get`・`approvals.answer`・`notices.mark_read` | 読める |
| R9 `/t/:teamId` | 設定の「チーム」。名前・メンバーと招待・GitHub との接続・プロジェクト（作る・設定・移す）・[シークレット](secrets.md#フロント)・利用量と上限（まだ出さない）・監査ログ・[チームを消す](users-and-teams.md#退会とチームの削除)を項目に並べる | F3・F4・F5・F6・F19・F20・F44 | `teams.get`・`teams.update`・`teams.delete`・`teams.create`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.delete`・`invitations.accept`・`projects.list`・`project_transfers.list`・`project_transfers.accept`・`projects.get`・`projects.update`・`shared_document_places.update`・`cloud_federations.update`・`repositories.list`・`repositories.add`・`repositories.update`・`repositories.remove`・`github_installations.list`・`project_transfers.create`・`project_transfers.delete`・`projects.archive`・`github_installations.start`・`github_installations.verify`・`github_installations.link`・`projects.create`・`usage.get`・`usage_records.list`・`spend_caps.update`・`audit_records.list`・`secrets.list`・`secrets.create`・`secrets.update`・`secrets.delete`・`given_secrets.list`・`secret_scans.create`・`secret_scans.list`・`secret_transfers.create`・`secret_transfers.list`・`session_containers.list`・`ndf_setting_changes.get`・`ndf_setting_pulls.create` | 読めない |
| R14 `/me` | 設定の「アカウント」。一般・サインイン方法・[NDF の認証](machine-auth.md#続けて許可)・通知・許可されたドメイン・[シークレット](secrets.md#フロント)・委任（まだ出さない）・所属チーム（作る・抜ける）と、[ndf-home](work-repository.md)（作る・つなぐ・テーマの一覧）と、[退会](users-and-teams.md#退会とチームの削除)を項目に並べる | F1・F2・F3・F5・F15・F16・F34・F43・F44 | `users.get`・`users.update`・`users.delete`・`login_links.create`・`logins.create`・`logins.delete`・`notification_targets.list`・`notification_targets.create`・`notification_targets.update`・`notification_targets.test`・`notification_targets.delete`・`allowed_domains.list`・`allowed_domains.create`・`allowed_domains.delete`・`delegations.list`・`delegations.create`・`delegations.revoke`・`sessions.delete`・`teams.create`・`seats.leave`・`github_installations.list`・`ndf_homes.list`・`work_repositories.create`・`themes.list`・`consultations.create`・`secrets.list`・`secrets.create`・`secrets.update`・`secrets.delete`・`secret_scans.create`・`secret_scans.list`・`secret_transfers.create`・`secret_transfers.list`・`ndf_auths.get`・`ndf_auths.update`・`ndf_auth_logins.create`・`ndf_auth_logins.code`・`ndf_auth_logins.cancel` | 読める |
| R16 `/approvals` | 承認待ち・問い合わせ。答えを待つものを集めて答える。選んだ行は `?item=` で指す | F7・F11・F12・F14・F27・F30・F31・F44 | `approvals.list`・`approvals.get`・`approvals.answer`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_inputs.withdraw`・`waiting_counts.get`・`session_runs.continue`・`session_runs.dismiss`・`session_queue_items.dismiss`・`session_containers.resume`・`session_containers.restart`・`session_secrets.list`・`session_clouds.list`・`notices.list`・`notices.mark_read` | 読める |
| R17 `/m/:machineId/c/:containerId/sessions/:sessionId` | 手元の会話と、承認資料・進捗・実行の詳細・エディターのパネル。始めたばかりのセッションは、準備の段階と開始のページを出す | F27・F28・F30・F31・F8・F44 | `machines.list`・`machine_runtime.update`・`local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_input_images.create`・`local_inputs.withdraw`・`local_inputs.interrupt`・`session_containers.list`・`session_containers.stop`・`session_containers.resume`・`session_containers.restart`・`session_containers.rename`・`session_containers.delete`・`session_secrets.list`・`session_secrets.give`・`session_clouds.list`・`session_queues.list`・`session_queue_order.update`・`run_talk_messages.list`・`session_editors.open`・`session_editors.close`・`session_editors.extend`・`issue_candidates.list`・`approvals.list`・`approvals.get`・`approvals.answer`・`notices.mark_read` | 読める |
| R18 `/setup` | サインイン直後のセットアップ。6 つのステップ（招待された人は 4 つ）を今の状態から出し、NDF の認証のほかはここで済ませる。セットアップの途中の R2 はここへ移す | F3・F5・F34 | `teams.create`・`github_installations.list`・`ndf_auths.get` | 読めない |
| R19 `/me/machines` | 設定の「自分のマシン」。マシンを選び、動作環境・NDF の認証・使用するチーム・ndfコンテナ・その他のコンテナ・同時実行の上限・登録の解除を項目に並べる | F18・F27・F34・F35・F40 | `machines.list`・`machines.delete`・`machine_teams.update`・`machine_concurrency.update`・`machine_runtime.update`・`machine_auto_update.update`・`machine_downloads.list`・`local_sessions.list`・`ndf_auths.get`・`ndf_auths.update`・`ndf_auths.delete`・`ndf_auth_logins.create`・`ndf_auth_logins.code`・`ndf_auth_logins.cancel`・`dev_containers.list`・`dev_containers.update` | 読める |
| R20 `/me/machines/new` | マシンの登録。コマンド・接続の確認・動作環境・完了の順に進み、読み直しても `?machine=<登録の ID>` の続きが出る。前の手順の登録は `?legacy=<段>` で開く | F18・F33 | `machine_downloads.list`・`machines.create`・`machine_registrations.create`・`machine_registrations.get`・`machine_registrations.confirm_code` | 読めない |
| R22 `/p/:projectId/docs` | プロジェクトの文書と [共有文書](documents.md#共有文書)。枠の左の列を文書の一覧に替える。中身は [文書ビューア](documents.md) | F38 | `repositories.list`・`documents.list`・`documents.get`・`documents.search`・`documents.history` | 読めない |
| R23 `/me/ndf-settings` | 設定の「ndf設定」。スコープを先に選び、要る場所だけを選んで値を読み、変える。リポジトリの値は Pull Request で変える。中身は [ndf設定](ndf-settings.md) | F39・F30 | `ndf_settings.list`・`ndf_setting_changes.get`・`ndf_setting_changes.create`・`ndf_setting_changes.withdraw`・`ndf_setting_pulls.create`・`session_containers.restart` | 読める |
| R24 `/p/:projectId/themes/:themeId` | テーマと AI との相談。[ndf-home](work-repository.md) | F43・F27・F30・F31・F8・F44・F5・F4 | `themes.get`・`consultations.create`・`consultations.push`・`consultations.hand`・`consultation_diffs.list`・`repositories.get`・`github_installations.list`・`projects.create`・`machines.list`・`machine_runtime.update`・`local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_input_images.create`・`local_inputs.withdraw`・`local_inputs.interrupt`・`session_containers.list`・`session_containers.stop`・`session_containers.resume`・`session_containers.restart`・`session_containers.rename`・`session_containers.delete`・`session_secrets.list`・`session_clouds.list`・`session_queues.list`・`session_queue_order.update`・`run_talk_messages.list`・`session_editors.open`・`session_editors.close`・`session_editors.extend`・`issue_candidates.list`・`approvals.list`・`approvals.get`・`approvals.answer`・`notices.mark_read` | 読める |
| R25 `/sessions` | 過去のセッション。停止中でコンテナが残っているセッションを 1 つ 1 行で並べ、検索と絞り込みで探し、左ペインへの固定とまとめての削除を行う。一覧は枠の読み出しを使う。中身は [過去のセッション](local-conversation.md#過去のセッション) | F30 | `session_containers.list`・`session_containers.delete` | 読める |

ルートの行に無い操作を呼ぶと、型の検査と実行の両方で落ち、設計に無い操作を黙って増やせない。操作を足すときは、この表と contracts の定義の両方に足す。機能の列も、その行の操作が受け持つ機能と合うことをテストが確かめる。

R1 は、つながらなくても開けるが、サインインはできない。

R18 の各ステップは、枠が読んだチーム・マシン・セッションと、R18 の操作で読む GitHub App の導入（持ち主のチームだけ）と NDF の認証（自分のマシンごと）から決める。枠の一覧の読み出しと同じ場所で読むので、左の列の「セットアップ」の残りの数も同じ値から数える。導入と認証を読むのは、セットアップの途中か R18 を開いている間だけにする。使い始めた人の読み出しを増やさないためである。

R19 は、マシンと会話の一覧の写しを端末に置き、つながらないときも読める。書く操作はどれも押せない。NDF の認証は、ログインのコードと URL を端末に残さないよう写しに置かず、つながらずに開くと「つながると読めます」と出す。写しは前に読んだ一覧なので、マシンの登録が外れたかの判定には使わない。

### 途中で離れて戻る画面

マシンの登録（R20）と NDF の認証（R14 と R19 の `?machine=<マシンの ID>&item=auth`）は、ダイアログでなく URL で開ける画面にする（決定 21 を改める）。どちらも、ターミナルや GitHub の画面へ移ってから戻る。スマートフォンでは戻ったときにページが読み直され、ダイアログなら途中の状態が消える。チームとプロジェクトの作成は、画面を離れないのでダイアログのままにする。

- NDF の認証は、セットアップからも設定からも同じ URL の画面を開く。マシンの登録は、セットアップでは部品をステップに出す。R20 から戻る先は、セットアップの途中なら R18、ほかは R19
- **進みはサーバーが持ち、URL には ID だけを載せる**。R20 は登録コードを作ると `?machine=<登録の ID>` を付け、読み直すとその登録の今の段から続ける。登録コードと確認コードは URL にも端末にも残さないので、読み直した後の扱いは [コマンド 1 つの登録](machines.md#読み直した後の続き) が決める。認証のログインの進みは [画面からの認証](machine-auth.md) にある
- NDF の認証に専用のルートを持たない。すべての PC の [続けて許可](machine-auth.md#続けて許可) と [Claude アカウントの追加](machine-auth.md#claude-アカウントをまとめて追加する) は R14、1 台の PC の状態と 1 件ずつの操作は R19 の項目として開ければ足りる。登録の後とセットアップからは R14 を開き、理由を見て 1 件を直す「新しいセッション」とシークレットからは R19 を開く

## これから作るもの

### 画面の作り直し

チャットモードの画面を、Claude セッションを中心に作り直す。手本は [新しいモック](../mock/README.md#新しいモックを見る) で、設計書と違うときは設計書に従う。2 つのモードの分担は [設計書の決定 4](../design.md#人の判断と仕事の続きを主にし会話は従にする決定-4)、見た目と語は [画面の土台](web-foundation.md#画面の作り直し)、画面ごとの振る舞いは [業務の画面](web-screens.md#画面の作り直し) にある。

「これから作るもの」より前は、今動いている画面である。受け持つ Issue が、作った画面の行を上の表へ移し、下の表から消す。

#### 作り直した後のルート

| 画面 | ルート | オフライン | 作る Issue |
| --- | --- | --- | --- |
| サインイン。変えない | R1 `/signin` | 読めない | — |
| 承認資料だけの画面。会話が残っていれば R17 のパネルへ移す | R6 `/p/:projectId/approvals/:approvalId` | 読める | — |

- **補助パネルは、R17 の URL の後ろの値で開く**。`?panel=queue`（進捗）・`?panel=run&repo=<リポジトリ>&issue=<番号>`（実行の詳細。Issue でない行は `issue` の代わりに `name=<行の名前>`）・`?panel=talk&talk=<会話の ID>`（[実行の会話](session-queues.md#実行の会話の履歴)。Issue のものは戻る先の `repo`・`issue` も添える）・`?panel=approval&id=<承認の依頼の ID>`・`?panel=question&id=<質問の依頼の ID>`（判断資料。`&tab=<overview・compare・evidence>&ev=<根拠の位置>` でタブと根拠を開く）・`?panel=verification&id=<検証依頼の依頼の ID>`（検証依頼の手順）・`?panel=editor`（[エディター](web-screens.md#エディターのパネル)。広げた形は `&wide=1`）の 7 つである。通知から資料を直に開け、「戻る」で閉じられる。画面の中の状態で持つと、どちらもできない
- **設定の項目も、`?item=<項目>` で開く**。「対応する」のボタンと検索・コマンドが、開いた項目を指せる。R19 で見るマシンは `?machine=<マシンの ID>` で指す
- **R6 を残す**。会話を読めるのはマシンの持ち主だけ（I30）だが、承認資料はチームの人も読める。持ち主が開き、セッションが残っていれば、R17 の承認資料のパネルへ移す。ほかの人と、セッションの消えた古い承認では、資料だけを 1 画面に出す。届いた通知の URL も、そのまま開ける

#### やめるルート

やめた番号は使い回さない。古い URL は、履歴を置き換えて移す。ブックマークと、届いた通知から開けるようにするためである。

| やめるルート | 移す先 | やめる Issue |
| --- | --- | --- |
| R3・R4・R5（プロジェクトのページ） | R2。ヘッダーのチームを、そのプロジェクトのチームに切り替える | やめた |
| R8（プロジェクトの設定） | R9 の「プロジェクト」。そのプロジェクトを開く（`?item=projects&project=<ID>`） | やめた |
| R10（プロジェクトを作る） | R9 の「プロジェクト」。作成の欄を開く（`?item=projects&new=1`）。欄をダイアログにするのはこれから | やめた |
| R11（実行の場所） | R9。開発を動かすのは自分のマシンだけで、推論もマシンの Claude のログインで行う。選ぶものが無いので項目を出さない | やめた |
| R12（使える量と費用）・R13（操作の記録） | R9 の「利用量と上限」・「監査ログ」（`?item=usage`・`?item=audit`） | やめた |

#### 枠に足すもの

枠は [ナビゲーション](#ナビゲーション) のとおりにできている。残りは次のとおりである。

| 場所 | 足すもの | 作る Issue |
| --- | --- | --- |
| 下端の帯 | 会話の無い間の、Claude アカウントの使用率 | [画面からの認証の残り](machines.md#これから作るもの) |

#### モックの画面と操作

操作の名前は [操作の表](contracts.md#操作の表) のものである。「新しく作る」は、まだ無い操作で、形と名前は書いてある Issue が決める。「オフライン」は、つながらないときに読めるかである。書く操作の扱いは [操作の 3 つの扱い](web-data.md#操作の-3-つの扱い) に従う。

| モックの画面 | ルート | 今ある操作 | 新しく作る操作 | オフライン |
| --- | --- | --- | --- | --- |
| 「承認待ち・問い合わせ」の入口の件数 | 枠 | `notices.list`・`notices.mark_read`・`approvals.list`・`local_sessions.list`・`session_queues.list`・`session_containers.list`・`ndf_auths.get`（認証の状態。まだ出していない） | — | 読める |
| セッションの一覧 | 枠 | `machines.list`・`local_sessions.list`・`session_containers.list`・`session_queues.list` | — | 読める |
| 外部のリンクの確認 | 枠 | `allowed_domains.list`・`allowed_domains.create` | — | 毎回確かめる |
| 下端の帯 | 枠 | `machines.list`・`ndf_auths.get`（使用率。まだ出していない） | — | 出さない |
| 会話・ターミナル | R17 | `local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_input_images.create`・`local_inputs.withdraw`・`local_inputs.interrupt` | — | 読める |
| 停止・再開・削除 | 枠・R17・R19 | `session_containers.stop`・`session_containers.resume`・`session_containers.restart`・`session_containers.delete`・`session_secrets.list`・`session_clouds.list` | —。R19 の画面はこれから | 押せない |
| 名前の変更・短いセッション ID のコピー | 枠・R17 | `session_containers.rename`・`session_containers.list` | — | 名前は変えられない。短いセッション ID は写しにあれば出し、コピーできる |
| 会話に残す承認の行 | R17 | `approvals.list`・`approvals.get`・`approvals.answer` | — | 読める |
| 標準の質問のカード | R17 | `local_messages.list`・`local_inputs.create`・`local_inputs.withdraw` | —（選択肢の説明と見本は会話ログから読む） | 読める |
| 会話に残す `ndf ask` の質問の行 | R17 | `approvals.list`・`approvals.get`・`approvals.answer`（区分 `ask`・答えの語 `reply`） | — | 読める |
| 承認資料（概要・差分・確認結果） | R17 のパネル・R6 | `approvals.get`・`approvals.answer`・`notices.mark_read` | — | 開いたことのあるものは読める |
| リリースの確認（概要・含まれる PR） | R17 のパネル・R6 | `approvals.get`・`approvals.answer`・`notices.mark_read` | —。質問の操作では受けない | 同上 |
| 判断資料（概要・選択肢の比較・根拠） | R17 のパネル・R6 | `approvals.get`・`approvals.answer`・`notices.mark_read` | — | 同上 |
| 止まった実行の対処 | R16・R2（ミッションモードの異常の行） | `session_runs.continue`・`session_runs.dismiss`・`session_queue_items.dismiss`・`session_containers.resume`・`local_inputs.create` | — | 押せない |
| 進捗の帯・進捗のパネル | R17 | `session_queues.list` | — | 端末に残さない。画面を開いている間は、最後に読んだ値を出す |
| 実行の詳細 | R17 のパネル | `session_queues.list` | — | 同上 |
| 新しいセッション | ダイアログ | `projects.list`・`repositories.list`・`repositories.get`・`machines.list`・`session_containers.list`・`ndf_auths.get`・`session_secrets.list`・`session_clouds.list`・`session_containers.create` | — | 押せない |
| プロジェクトを作成 | ダイアログ | `github_installations.list`・`projects.create` | — | 押せない |
| セッションの準備 | R17 | `session_containers.list`・`session_containers.resume`・`session_secrets.list`・`session_clouds.list` | — | 読める |
| 開始のページ（勧める作業） | R17 | `session_containers.list`・`session_queues.list`・`issue_candidates.list`・`local_inputs.create`・`session_secrets.list`・`session_clouds.list`・`session_containers.resume` | — | 入力欄だけ出す。送れない |
| セットアップ | R18 | `teams.create`・`github_installations.list`・`ndf_auths.get`。GitHub との接続とプロジェクトの作成は R9、マシンの登録は R20、セッションの開始は R2、NDF の認証は R14 の操作で行う | — | 読めない |
| マシンの登録（コマンド・接続の確認・動作環境・完了） | R20 | `machine_downloads.list`・`machine_registrations.create`・`machine_registrations.get`・`machine_registrations.confirm_code` | —。`machines.create` は前の手順のために残す | 読めない |
| NDF の認証 | R19 | `ndf_auths.get`・`ndf_auths.update`・`ndf_auths.delete`・`ndf_auth_logins.create`・`ndf_auth_logins.code`・`ndf_auth_logins.cancel` | — | 読めない |
| 自分: 一般 | R14 | `users.get`・`users.update` | — | 読める |
| 自分: サインイン方法 | R14 | `login_links.create`・`logins.create`・`logins.delete` | — | 読める |
| 自分: NDF の認証（続けて許可） | R14 | `ndf_auths.get`・`ndf_auths.update`・`ndf_auth_logins.create`・`ndf_auth_logins.code`・`ndf_auth_logins.cancel`。PC の一覧は枠が読んだ値を使う | — | 読めない |
| 自分: 通知 | R14 | `notification_targets.list`・`notification_targets.create`・`notification_targets.update`・`notification_targets.test`・`notification_targets.delete` | — | 読める |
| 自分: 許可されたドメイン | R14 | `allowed_domains.list`・`allowed_domains.create`・`allowed_domains.delete` | — | 読めない |
| 自分: シークレット | R14 | `secrets.list`・`secrets.create`・`secrets.update`・`secrets.delete`・`secret_scans.*`・`secret_transfers.*` | — | 読めない |
| 自分: 所属チーム | R14 | `teams.list`・`teams.create`・`seats.leave`（自分で抜ける。最後の持ち主は抜けられない） | — | 読める |
| 自分のマシン: 動作環境 | R19 | `machines.list`・`machine_runtime.update`・`machine_auto_update.update` | 足りないものと直し方。今は R20 にだけ出る | 読める |
| 自分のマシン: 使用するチーム | R19 | `teams.list`・`machines.list`・`machine_teams.update` | — | 読める |
| 自分のマシン: コンテナ | R19 | `local_sessions.list`・`session_containers.list`・`session_containers.stop`・`session_containers.resume`・`session_containers.delete` | —。画面はこれから | 読める |
| ndf設定 | R23 | `ndf_settings.list`・`ndf_setting_changes.get` | [変更の操作](ndf-settings.md#正本と受け渡し) | 読める |
| 自分のマシン: ndfコンテナ・その他のコンテナ | R19 | `dev_containers.list`・`dev_containers.update`・`local_sessions.list` | — | 読める |
| 自分のマシン: 同時実行の上限 | R19 | `machines.list`・`machine_concurrency.update` | — | 読める |
| 自分のマシン: 登録の解除 | R19 | `machines.delete` | — | 押せない |
| チーム: メンバー | R9 | `teams.get`・`teams.update`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.delete` | — | 読めない |
| チーム: GitHub 連携 | R9 | `github_installations.list`・`github_installations.start`・`github_installations.verify`・`github_installations.link` | — | 読めない |
| チーム: プロジェクト | R9 | `projects.list`・`projects.get`・`projects.create`・`projects.update`・`shared_document_places.update`・`cloud_federations.update`・`projects.archive`・`repositories.list`・`repositories.add`・`repositories.update`・`repositories.remove`・`project_transfers.list`・`project_transfers.create`・`project_transfers.accept`・`project_transfers.delete` | — | 読めない |
| チーム: シークレット（プロジェクトの設定にも出す） | R9 | `secrets.list`・`secrets.create`・`secrets.update`・`secrets.delete`・`secret_scans.*`・`secret_transfers.*` | — | 読めない |
| チーム: 利用量と上限 | R9 | `usage.get`・`usage_records.list`・`spend_caps.update`。動かす側を [#29](https://github.com/devbasex/nd-factory/issues/29) が作るまで、項目を出さない | — | 読めない |
| チーム: 監査ログ | R9 | `audit_records.list` | — | 読めない |

委任はモックに無いが、アカウントの設定でできることを落とさないよう、「アカウント」に項目を作ってある。動かす側を [#11](https://github.com/devbasex/nd-factory/issues/11) が作るまでは出さない。画面の名前は「Personal Access Token」で、日本語でも訳さない。範囲と期限を選んで発行し、値を 1 度だけ表示する形が、GitHub などの個人用アクセストークンと同じためである。

#### 見直した決まり

| 今の決まり | 改めた後 | 改める理由 |
| --- | --- | --- |
| ルートは 15 本だけにする | 今は 14 本である。足すときは、直に開く必要があるかを先に見る | 15 本は、進みと管理の画面ごとに分けた数だった。承認と質問を会話の中で受け、設定を区分ごとの 1 画面にまとめると要らなくなる。画面を渡り歩かせないという狙いは変えない |
| ルートは 11 本だけにする（ミッションモードを作るとき） | 数では決めず、直に開くか「戻る」で戻る対象が 1 つ増えるときだけ足す。足すのは、テーマの R24 の 1 本だけ | [ミッションモードのルート](../mission-mode.md#ルート) にある |
| 通知の一覧の画面は持たない | 終わったことの通知の一覧は持たない。人の答えを待つものは「承認待ち・問い合わせ」（R16）に集める | 承認と質問はセッションごとの会話に分かれるので、またいで見渡し、その場で答える所が要る |
| ヘッダーのベルは、R16 と同じ値の短い一覧を開く | ベルの短い一覧は持たない。人の答えを待つものの入口は、どの幅でも「承認待ち・問い合わせ」の 1 つだけにし、印をベルにする | 短い一覧は中身も件数も R16 と同じで、ベルだけが持つ役割が無い。小さな面では材料を読めず、答えるのにもう 1 回押して移ることになる。同じ件数の入口が 2 つ並ぶと、どちらを押せばよいかが分からない。PC では、名前が出ていて閉じても残る左ペインの入口を残す |

入口の件数に数えるのは、自分の答えを待つ 8 種類（[承認待ち・問い合わせ](#承認待ち問い合わせ)）だけである。件数は、一覧の要対応と同じ値から出し、食い違わせない。終わったことの知らせは [通知先](decisions.md#通知先) へ送り、入口には数えない。対応の要らないものが混ざると、件数を見て動けなくなる。ほかの人のマシンの承認は、自分では答えられないので数えない。

#### 作り直した後の手数の目標

e2e が数える上の表は、画面を替える Issue が、次の行に合わせて直す。

| 場面 | 始まり → 終わり | 手数 | 直す Issue |
| --- | --- | --- | --- |
| S1 最初の作業を頼む | 開始のページ → 勧める作業を送る | 2 | 決めていない |
| S4 質問に答える | 会話の質問のカードか「承認待ち・問い合わせ」の行 → 選ぶ → 送る | 2〜3 | [#624](https://github.com/devbasex/nd-factory/issues/624) |
| S5 入口から承認 | 「承認待ち・問い合わせ」の入口 → 行 → 確定 | 3 | [#631](https://github.com/devbasex/nd-factory/issues/631) |
| S5 端末の通知・Slack から承認 | 通知 → 確定 | 2 | [#631](https://github.com/devbasex/nd-factory/issues/631) |

### ほかに足すもの

- Web アプリのアイコンに、「承認待ち・問い合わせ」の入口と同じ数を出す。通知の許可が無い端末では出さない
