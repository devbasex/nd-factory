# 画面の基盤（画面マップ・共通の部品・翻訳・Service Worker・ダミー）

## 概要

機能の画面（[#28](https://github.com/devbasex/nd-factory/issues/28)）が共通に使う、画面の土台の仕組みである。`apps/web/` に React と TypeScript で実装し、Vite でビルドする。次のものを持つ。

- 画面マップ: 16 本の HTTP のルート（R1〜R16）を 1 つの表としてコードに持ち、ルーター・ナビゲーション・e2e・操作の対応の検査がその表を読む
- 共通の部品: 画面の文書の「共通の部品」を 1 ファイル 1 部品で置き、部品の一覧（カタログ）とディレクトリの一致をテストで確かめる
- 見た目の値: 色や寸法を JSON に持ち、そこから CSS の変数を生成する
- 翻訳: 文言を翻訳のファイルのキーで引き、日時・数・金額を利用者の言語と時刻帯で出す
- Service Worker: 画面の殻と画面の設定の値だけを保存し、オフラインでも画面を起動できるようにする
- ダミーのクライアント: mode `dummy` のビルドだけに入り、クエリパラメータで画面の状態を切り替える。本番の成果物に入らないことをビルドの検査で確かめる
- e2e の計測: 3 つの幅・手数とページの数・回線の絞り・押せる要素の大きさを数える

16 本のルートは、すべて機能の画面を出す（#28）。基盤の時点で置いていた、題と 5 つの状態だけを出す仮の画面（`placeholder.tsx`）と、その専用の表示データは #28 で消した。

端末に置くデータ（端末のキャッシュ・送る列・保留の件・隔離・ログインのキャッシュ）と、つながったときのそろえ方は [端末のデータとそろえ方](screen-offline-data.md) にある。

## 用語

語の意味は [用語集](../glossary.md) に従う（画面の殻・写し・送る列・確定待ち・キャッシュして送る・つながってから押すなど）。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| 画面マップの表 | 16 本の HTTP のルートの行を持つ表（`apps/web/src/routes/route-table.ts` の `ROUTES`） |
| 戻り先 | 画面ではない 3 つの受け口（サインインの戻り・連携ログインの戻り・サインアウトの戻り）。ルートにせず、ルーターの前で見分ける |
| 起動の組み立て | 本物かダミーのクライアントを 1 か所で選び、各要素を組む処理（`apps/web/src/app/compose.ts` の `composeApp`） |

## 対象範囲

含む: 16 本のルートの機能の画面と、それが共通に使う仕組み。画面は、生成したサンプルを返すダミーの mode で通しで操作できる。本番の mode の画面は同じコードで API を呼ぶが、操作のハンドラーは受け持つ課題が後から入れる。

含まない: API の中身、ログインの切り替えと `Retry-After` の公開と枠の細部（[#196](https://github.com/devbasex/nd-factory/issues/196)）。

画面一覧の表がルートに挙げる操作のうち、次の部分は画面にまだ無い。

| 画面 | まだ無いもの | 扱う課題 |
| --- | --- | --- |
| R4 | 課題の番号で足す欄と「リポジトリを読めません」の表示 | [#255](https://github.com/devbasex/nd-factory/issues/255) |
| R8・R10 | GitHub App を入れる流れ（`github_installations.link`）と「スプリントが止まりきっていない」の表示 | [#259](https://github.com/devbasex/nd-factory/issues/259) |
| R9 | 最後の持ち主を外す・メンバーにするときの失敗の理由 | [#262](https://github.com/devbasex/nd-factory/issues/262) |
| R11・R12 | 手元のマシンの登録（`machines.create`）の残りの段・消去の確認・料金プランの名前・`machine_key_retired` の案内 | [#266](https://github.com/devbasex/nd-factory/issues/266) |
| R14 | 呼び名・言語・時刻帯の変更（`users.update`）・通知先（`notification_targets.*`）・サインアウト（`sessions.delete`） | 未起票 |

スマートフォンの幅では、固定した答えの帯がフォーカスした要素を隠すおそれがある（WCAG 2.4.11。[#273](https://github.com/devbasex/nd-factory/issues/273)）。

## 構成要素と責務

| 要素 | 置き場（`apps/web/` から） | 責務 |
| --- | --- | --- |
| ページの起動 | `src/main.tsx` | `#app` の要素に描く。組み立てと起動の順序を通し、失敗したらエラーの表示と「もう一度」を出す |
| 起動の組み立て | `src/app/compose.ts` | 言語と時刻帯を決め、mode `dummy` のときだけダミーのモジュールを動的に読み込む。それ以外は本物のブラウザーにつなぐ依存を組む |
| 起動の順序 | `src/app/boot.ts` | 画面の設定の値を読み、戻り先を判定し、サインインと利用者の取得を通して最初の画面の状態を返す |
| 画面の描き分け | `src/app/App.tsx` | 起動の状態に応じて、枠とルーターか起動の途中の表示を描く。`<html lang>` を決めた言語へ書き換える |
| 画面マップの表 | `src/routes/route-table.ts` | 16 本のルートの行と、戻り先の判定 |
| ルートと操作の対応 | `src/routes/route-operations.generated.ts` | 画面の文書の「画面一覧」の表から生成した、ルートごとの操作の名前 |
| ルーター | `src/routes/router.tsx` | 表の行から React Router のルートを作る。画面の工場（`ScreenFactory`）は、ルートの ID で絞った行（`RouteDef<R>`）を受ける |
| ルートごとのクライアント | `src/app/operations.ts` | ルートごと・枠ごとに呼べる操作を型で絞ったクライアントと、画面の読み書きが使う口（`ScreenIo`）と、対象のチームの役割 |
| 画面 | `src/screens/` | 16 本のルートの機能の画面・保留の一覧のダイアログ |
| 読み出しと書き込み | `src/screens/shared/read.ts`・`write.ts` | 画面の読み出しと、操作の 3 つの区分に従う書き込み（[端末のデータとそろえ方](screen-offline-data.md#画面の読み出し)） |
| 入力の検査 | `src/screens/shared/form.ts` | 入力欄の値を操作の入力欄の形（`fields`）で検査し、外れた入力欄ごとに文言のキーを返す |
| 共通の部品 | `src/ui/` | 19 の部品と、その一覧 `catalog.ts`。見た目の値と共通の CSS（`ui.css`） |
| 翻訳 | `src/i18n/` | 翻訳のファイル（`ja.json`・`en.json`）・言語の決め方・キーの引き当て・書式 |
| Service Worker | `src/sw/` | 保存の規則（`cache-rules.ts`）・本体（`service-worker.ts`）・登録（`register.ts`） |
| ダミーのクライアント | `src/dummy/` | クエリパラメータの読み取り・ダミーの送信の口と書いた後の記録・ダミーの時計・つながり・端末のデータ |
| 生成と検査のスクリプト | `scripts/` | 見た目の値の生成・ルートと操作の対応の生成・Service Worker のビルド・成果物のモジュールの一覧・ダミーの混入の検査 |
| e2e の計測 | `e2e/support/` | 手数・ページの数・回線の絞り・押せる要素の大きさ・描き分けの組の URL と端末のデータの消し方 |

依存の向きは `main.tsx` → `app/` → `screens/` → `ui/`・`i18n/` で、`app/` が `routes/`・`offline/`・`sw/register.ts` を組む。`offline/`・`ui/`・`routes/` は `app/` と `screens/` を読まない。`dummy/` は起動の組み立ての動的な import だけが読む。`screens/` は、汎用のクライアント（`packages/contracts/src/client.ts`）と送信（`src/offline/api-transport.ts`・`src/offline/send.ts`）を値として import しない（依存関係の検査の規則 `screens-use-route-client-only`。型だけの import は通す）。大域の `fetch` を直に呼ぶのは `app/compose.ts` と `sw/service-worker.ts` だけで、`fetch` という名前のプロパティを読めるファイルは ESLint が 4 つに限る（[画面の通信の部品の仕様](./screen-api-transport.md)）。

## 背景

画面の振る舞い（画面マップ・ナビゲーション・端末の幅・オフライン・国際化）は、画面の文書（[screens.md](../design/screens.md)）が決めている。この仕組みは、その決まりをどのファイルとライブラリで実現するかを持つ。主な選択と理由は次のとおりである。

| 選択 | 理由 |
| --- | --- |
| ルーターに React Router を使う | 画面マップの表から HTTP のルートを作れる |
| Service Worker は登録・保存の規則・版の切り替えを自前で書く | 画面の殻だけを保存し、API のレスポンスを残さないため（画面の文書の決定 28） |
| 見た目の値は Style Dictionary で CSS の変数にし、生成物をコミットする | 色や寸法の値を 1 か所に置くため |
| ルートと操作の対応は画面の文書の「画面一覧」から生成する | 対応を 1 か所に置き、操作の表と両方向で照合するため |
| 部品の一覧を 1 つのファイルに持つ | 部品の一覧と置き場を食い違わせないため |
| 回線の絞りは Chromium の DevTools Protocol で掛ける | 待ち時間を毎回同じ条件で測るため |
| ダミーは起動の組み立てで mode を見て動的に読み込む | 本番の成果物にダミーを入れないため |
| 翻訳は i18next を使わず自前で持つ | 画面の文書の決定 34 |
| 画面が呼ぶ操作の最初の形は、機能の画面の側がスキーマの正本へ書く。受け持つ課題の番号は変えず、以後の変更はその課題が持つ | ダミーのサンプルを生成するには形が要り、画面は API より先に作るため |
| 画面は、ルートごとに呼べる操作を絞ったクライアントだけを通して読み書きする | 画面にしか無い操作を型の検査で止めるため |
| データの読み出しのライブラリは使わず、端末のキャッシュの上に自前の読み出しを置く | 同じ中身を 2 か所に持たないため |
| 入力欄の検査は、操作の定義の入力欄の形（zod）で行う。フォームのライブラリは使わない | 入力の上限を 2 か所に持たないため |
| 席の役割ごとの見え方は、ダミーのクエリパラメータ `role` で切り替える | 役割ごとの画面を URL で再現するため |
| 資料の本文のリンクの行き先の決まりは引数で渡し、既定を狭い方にする | 信頼しない本文から外へ移らせないため。承認資料と問いの本文は、GitHub の外の `https:` も押せる必要がある |
| 描き分けの e2e は、1 本のルートと 1 つの幅ごとのテストにまとめる | 720 の組を 1 つの CI のジョブに収めるため。1 つのテストが落ちると、同じルートと幅の残りの組の結果は出ない |

## 仕様

### 起動の順序

`boot` は次の順に条件を確かめ、当たった所で最初の画面の状態を返す。状態は `config_unavailable`・`login_waiting`・`signin`・`returning`・`ready` の 5 つである。

| 順 | 条件 | 結果 |
| --- | --- | --- |
| 1 | 画面の設定の値（`/config.json`）を読めない | `config_unavailable`。エラーの表示と「もう一度」（押すと再読み込み） |
| 2 | 本番の配信のときは Service Worker を登録する。完了を待たず、失敗はログに残して続ける | 次の行へ |
| 3 | 設定の `login_ready` が偽 | `login_waiting`。設定の待ちを示し、ログインへ送らない |
| 4 | 戻り先が連携ログインの戻りかサインアウトの戻り | `returning`。URL を保ったまま、サインインの処理（[#4](https://github.com/devbasex/nd-factory/issues/4)）へ渡す |
| 5 | 戻り先がサインインの戻り | 認可コードを交換する。失敗したら `returning` のエラーと「もう一度」。成功・失敗とも、認可コードを履歴から消し、戻す先の path へ置き換える |
| 6 | 期限内の token が無い | 認可コードと PKCE（S256）で認可の頁へ送り、`signin` |
| 7 | 利用者の取得（`users.get`）が 401 で、送り直しの印がタブの `sessionStorage`（キー `nd.reauth`）に無い | 印を置いてログインへ 1 回だけ送り直す |
| 8 | 上のどれでもない | `ready`。2 回目の 401 はエラーと「もう一度」を出し、送り直しを繰り返さない |

`ready` は利用者の情報・再ログインの関数に加えて、API の出所（`api: { baseUrl, session, opened }`）を返す。

| 項目 | 中身 |
| --- | --- |
| `baseUrl` | 設定の `api_url` |
| `session` | 呼ぶたびに認証のクライアントの `getUser` を読み、期限の切れていない利用者の access token・`sub`・セッションの指紋（`sub` と `origin_jti` をつないだ SHA-256）を返す（`apiSessionOf`）。利用者が無い・期限切れ・claim を読めないときは `null`。署名は検証しない（API が検証する） |
| `opened` | `ready` を返したときのセッション（画面を開いたセッション）の `sub` と指紋。token の claim を読めなければ、どのセッションとも一致しない空の値 |

`fetchSelf` と 401 の判定（順 7・8）は、API の出所を足す前と変わらない。

サインインの後に戻す先は、同じ配信元の画面マップの path（サインインの画面 R1 を除く）だけにする。それ以外は `/` に戻す。

ログインのキャッシュ（refresh token）の保存先は、今はタブの `sessionStorage` である（`oidc-client-ts` の `WebStorageStateStore`）。暗号化した端末のデータベースへの切り替えは、#4 の「サインインを確定する」呼び出しと同じリリースで行う（[画面の基盤の続き #196](https://github.com/devbasex/nd-factory/issues/196)）。切り替えるまで、本番の起動は端末のデータベースを開かず、写し・送る列・そろえ方を動かさない。端末のデータの部品は起動の組み立ての `device` に入れて渡してあり、ダミーの mode だけが使う。

### 画面マップの表

`ROUTES` の各行は `{ id, path, group, titleKey, operations, offline, nav }` を持つ。`operations` は生成物から引き、手で書かない。

| ルート | path | 群 | オフラインで読めるか | ナビゲーションの行き先 |
| --- | --- | --- | --- | --- |
| R1 | `/signin` | サインイン | 読めない | — |
| R2 | `/` | 主 | 読める | オーガナイザー |
| R3 | `/p/:projectId` | プロジェクト | 読める | スプリント |
| R4 | `/p/:projectId/start` | プロジェクト | 読めない | スプリント |
| R5 | `/p/:projectId/sprints/:sprintId` | プロジェクト | 読める | スプリント |
| R6 | `/p/:projectId/approvals/:approvalId` | プロジェクト | 読める | 承認待ち |
| R7 | `/p/:projectId/questions/:questionId` | プロジェクト | 読める | 承認待ち |
| R8 | `/p/:projectId/settings` | プロジェクト | 読めない | 設定 |
| R9 | `/t/:teamId` | チーム | 読めない | 設定 |
| R10 | `/t/:teamId/projects/new` | チーム | 読めない | 設定 |
| R11 | `/t/:teamId/execution` | チーム | 読めない | 設定 |
| R12 | `/t/:teamId/usage` | チーム | 読めない | 設定 |
| R13 | `/t/:teamId/audit` | チーム | 読めない | 設定 |
| R14 | `/me` | 自分 | 読める | 設定 |
| R15 | `/p/:projectId/organizers/:organizerId` | 主 | 読める | オーガナイザー |
| R16 | `/approvals` | 主 | 読める | 承認待ち |

- ルーターは表の 16 行からルートを作る。表に無い path は、履歴を置き換えて `/` へ移す
- 戻り先は、ルーターより先に次の順で判定する（`matchReturn`）。`/signed-out` はサインアウトの戻り、`/me/logins/return` は連携ログインの戻り、`code` と `state` の両方のクエリパラメータを持つ `/` はサインインの戻りである。`code` か `state` の片方だけの `/` は戻り先にしない
- 設定の画面（R8〜R13）は、オフラインで読めず開く回数も少ないので、`React.lazy` で分けて読み込む。分けたチャンクも Service Worker が事前に保存する一覧に載る。旧い版のタブが自分の版のチャンクを取れることは、R13 のチャンクで確かめる（`e2e/support/releases.ts`）

#### ルートと操作の対応の生成

`scripts/build-route-operations.ts` が、画面の文書の見出し「## 画面一覧」の直後の最初の表から、ルートごとの操作の名前を読み、`src/routes/route-operations.generated.ts` を作る。`npm run generate` で書き、`npm run generate:check` で古さを比べる。表の見出しが無いか、ルートが R1〜R16 の 16 本そろわなければ、欠けた見出しか番号を標準エラーに出して終了コード 1 で止まり、何も書かない。

### 枠の件数

枠のナビゲーションのバッジ（承認待ちの人を待つものの数と、オーガナイザーの止まったものの数）は、枠のクライアント（`src/app/operations.ts` の `frameClientOf`）で `waiting_counts.get` を読んだ結果の `waiting`・`stopped` から出す。枠のクライアントが受ける操作は、画面一覧の R2 と R16 の行にある枠の 4 つの操作（`waiting_counts.get`・`organizers.list`・`teams.list`・`projects.list`）だけで、ほかの名前は型が拒み、実行の時も送らずに `TypeError` を投げる。件数の型（`src/ui/app-frame.tsx` の `FrameCounts`）は、契約の `waiting_counts.get` の成功の結果の `item` から導く。

次の 2 つの契機は、今のダミーの件数を出すための仮の契機である。実 API につなぐときは、この契機をそのまま使わない。

- サインイン画面の外を初めて表示したとき。ほかの画面へ移っても読み直さない
- 接続が戻ったとき。接続していないあいだは送らず、接続の状態が変わる前に始めた読み取りの結果は捨てる

今は、この 2 つのほかには件数を読まない。サインイン画面では読まず、再レンダーのたびにも読まない。

実 API につないだ後は、接続が戻った直後に件数を読まない。件数を読み直すのは、画面の文書の [つながったときのそろえ方](../design/screens.md#つながったときのそろえ方) の段 4 である。その前の段で、見られるプロジェクトを確かめ、確定待ちの操作を送り終える。この順を守らないと、オフラインのあいだに答えた依頼や問いが、答えを送った後もバッジの件数に残る。

バッジは次のように出す。

- 最初の件数を読み終わるまでと、一度も読めていないとき（送らなかった・通信の失敗・要求全体の誤り・アイテムの失敗）は、バッジを出さない
- 読み直しに失敗したときは、前に読めた件数を出したままにする
- 数が 99 を超えると `99+` を出す

枠の操作は、起動の組み立ての `sender` が `ready` の API の出所から作る送信の口で送る（下の「送信の口の場面」）。

### 枠の場所の一覧と役割

枠のデータ（件数・場所の一覧・スプリントの行き先・対象のチームの役割）は、枠の操作の読み出しから作る。起動の組み立ては固定の枠の値を渡さない。

読み出しと組み立ては、`src/app/App.tsx` の次の 2 つに分かれる。ルーターはルートごとに別の画面の要素を作るので、画面を移ると画面の部品は作り直される。読み出しを画面の部品に置くと、移るたびに一覧が空に戻り、全ページを読み直す。つながっていなければ読み直せず、場所のメニューが空のままになる。このため、読み出しはログインの間に 1 度だけ作る `Ready` に置く。

| 部分 | 置き場所 | すること |
| --- | --- | --- |
| `useFrameData(client, skip, online)` | `Ready` | `waiting_counts.get`・`teams.list`・`projects.list` を読み、結果（`FrameSource`）を文脈で画面へ渡す。`skip` は今のルートが R1 のとき真にする |
| `frameStateOf(source, route, params)` | ルートごとの画面 | 読み出しの結果と今のルートの値から `FrameState` を作る。何も読まない |

| 枠の部分 | 出所 |
| --- | --- |
| 待っている件数と止まった件数のバッジ | `waiting_counts.get`（上の「枠の件数」） |
| 場所の一覧 | `teams.list` と `projects.list` の全ページ。API が返す順のまま、チームの行（R9 へのリンク）の後にプロジェクトの行（R3 へのリンク）を並べる |
| スプリントの行き先 | 今のルートの `projectId` の R3。ルートにプロジェクトが無ければ持たず、押すと場所の一覧を開く |
| 対象のチームの役割 | `teams.list` の対象の行の `my_role`（下の「ルートごとのクライアント」の `roleFor`） |
| プロジェクトの割り当て先のチーム（`projectTeams`） | `projects.list` の行の `team_id`。R4 は使える量と実行の場所をこのチームの ID で読む |
| 自分のチームの名前（`teams`） | `teams.list` の行の `team_id` と `name`。R8 は割り当てたチームの名前と割り当てを移す先の選択肢に、R10 は割り当てるチームの名前に使う |

- 一覧は `src/app/operations.ts` の `readAllPages` で、`next_cursor` が `null` になるまで、前のページの `next_cursor` をアイテムの `cursor` に入れて読む。途中のページで失敗したら、読めたページも捨てて失敗にする。カーソルが続き続けても、`MAX_PAGES`（100）ページで失敗にする。結果は、アイテムの 403・404 を `denied`、401 を `auth`、ほかの失敗（通信の失敗・送らなかった・5xx）を `temporary` に分ける
- 読む契機は件数と同じで、サインイン画面の外を初めて表示したときと、接続が戻ったときである。サインイン画面では読まない。ほかの画面へ移っても読み直さず、読めた行をそのまま使う。例外は、画面が `FrameState.reloadPlaces()` で読み直しを求めたときで、R9 はチームを作った後と招待を受けた後に呼び、`teams.list` と `projects.list` を読み直す（件数は読み直さない）。読み直しに失敗したら、前に読めた行を残す
- 読み終わるまでと、`teams.list` と `projects.list` のどちらも読めないときは、場所の一覧を `null` にし、場所のメニューを開いても一覧も「切り替える先がありません」も出さない。片方だけ読めたときは、読めた方の行だけを出す
- 役割は、画面へ `FrameState.role(project)` として渡す。R8 の画面は割り当て先を決める `projects.get` の結果を渡し、ほかのルートは `null` を渡す。`teams.list` の全ページを読むまでと、読めないときは `unknown` である。対象は前に開いたチームでなく、そのルートの対象だけで決める
- ルートごとの機能の画面は `SCREENS` の表に置き、`route`・`deps`・`state`・`frame`（`FrameState`）・`online` を受ける。表は R1 のほかの 15 本のルートをすべて持つ（型が欠けを落とし、単体テストが仮の画面のモジュールが無いことを確かめる）。R1 は枠の外のサインインの画面を出す
- 帯の確定待ちと保留の件数は、端末のデータを開いていなければ 0 である

端末のデータのそろえ方の読み手（`src/app/device.ts` の `createReaders(send)`）は、段 1 の見られるプロジェクトとチームを、枠のクライアントで `projects.list` と `teams.list` の全ページから読む（`readAllPages`）。件の対象は、会話の投稿と取り下げの件だけを `organizer_messages.list` の先頭のページで読み直し、404 なら写しを消させる。割り当ての移し・見ている画面・一覧・ほかの件の対象の読み出しは、一時の失敗（`temporary`）を返し、何も消さない。画面が読んだ結果は、そろえ方の `apply` が写しへ置く（[端末のデータとそろえ方](screen-offline-data.md#画面の読み書きの入口)）。

### 送信の口の場面

起動の組み立ての `senderFor` は、場面に合う照合の関数を選んで送信の口（`ApiSender`）を作る。どの場面も、照合の関数は fetch の直前にサインインの錠（`SIGNIN_LOCK`）の中で呼ばれ、外れたら fetch を呼ばずに `aborted`（`session`）を返す。送るセッション（`owner`）が画面を開いたセッション（`opened`）と違えば、どの場面でも送らない。送ったリクエストの `Authorization` は、照合を通したセッションの token である。

| 場面 | 送るセッション | 照合 | 今の使い手 |
| --- | --- | --- | --- |
| `before-switch`（ログインの切り替えの前） | `ready` の `api.session` | 錠の中で `session` を読み直し、`null` でなく、送るセッションと同じであること | 本番の起動の組み立て |
| `device`（切り替えの後で、端末のデータを使えるとき） | 渡されたセッション。画面を開いたセッションと違えば、端末のデータを読む前に外す | `createApiSender` の照合（[オフラインのデータの仕様](screen-offline-data.md) の「段 2 の送る前の確かめ」） | まだ無い（ログインの切り替え [#196](https://github.com/devbasex/nd-factory/issues/196) で使う） |
| `no-device`（切り替えの後で、端末のデータベースを開けないとき） | 起動がメモリに持つ今のセッション | サインアウトの途中のフラグが無く、錠の中で読み直したメモリのセッションが送るセッションと同じであること | まだ無い（#196 が起動のメモリのセッションを読む口を作った後に使う） |

ダミーの mode の送信の口は、API の出所を読まずに下の「ダミーのクライアント」の送信の口（生成したサンプルを返す）を返す。

### 共通の部品

`src/ui/catalog.ts` は `{ name, file }` の配列で、次の 19 件を持つ。画面の文書の [共通の部品](../design/screens.md#共通の部品) の 17 行のうち「ボタン・入力欄・選択の欄」を 3 ファイルに分けている。見た目と振る舞いの決まりは同じ表にある。

| ファイル（`src/ui/`） | 部品 | 状態 |
| --- | --- | --- |
| `app-frame.tsx` | 枠（ナビゲーション・場所の切り替え・帯の置き場） | 場所のメニューの開・閉 |
| `top-bar.tsx` | 上の帯 | — |
| `data-list.tsx` | 一覧 | 行あり（0 件は空の状態） |
| `detail-list.tsx` | 詳細 | — |
| `collapsible.tsx` | 畳む節 | 開・閉 |
| `status-badge.tsx` | 状態のバッジ | 画面の文書の 7 つの調子 |
| `empty-state.tsx` | 空の状態 | 空・見つからない・「つながると読めます」 |
| `loading.tsx` | 読み込み中 | 動く・動きを減らす |
| `error-notice.tsx` | エラーの表示 | やり直せる・やり直せない |
| `confirm-dialog.tsx` | 確認のダイアログ | 開・閉 |
| `offline-banner.tsx` | オフラインの帯 | 出ない・オフライン・読み直せない・保留あり・拒まれた操作の知らせあり（閉じられる） |
| `pending-badge.tsx` | 確定待ちのバッジ | 確定待ち・結果未確認 |
| `action-result.tsx` | 操作の結果 | 成功（`status`）・失敗（`alert`） |
| `time-text.tsx` | 時刻 | 相対・絶対 |
| `money-text.tsx` | 金額 | 通常・通貨が無い（エラーの表示） |
| `document-body.tsx` | 資料の本文 | 通常 |
| `button.tsx` | ボタン | 通常・押せない（「つながると使えます」） |
| `text-field.tsx` | 入力欄 | 通常・誤り |
| `select-field.tsx` | 選択の欄 | 通常・押せない |

- 幅の区切りは CSS の `@media (min-width: 640px)` と `(min-width: 1024px)` だけに置き、TSX は幅を読まない。ナビゲーションの 4 つの行き先（オーガナイザー・承認待ち・スプリント・設定）は、640 px 未満で下の帯、1024 px 未満で細い帯、1024 px 以上で横の帯に、同じ順で出る
- 押せる要素の最小の大きさは、見た目の値 `size.target.min`（44 px）を共通の CSS の 1 か所で当てる
- 資料の本文（`DocumentBody`）は Markdown を `mdast-util-from-markdown`（GFM）で構文木にし、段落・見出し・箇条・表・コード・引用・強調・リンクだけを React の要素にする。HTML の節は捨て、画像は代わりの文だけを出す。`dangerouslySetInnerHTML` は使わない
- リンクの行き先は、引数のリンクの決まり（`links`）に従って `resolveLink` が決める。行き先をアプリのオリジン（引数の `origin`。既定は今のページのオリジン）を基に解析し、解析した後のオリジンで判定する。下の表に当たらない行き先（`javascript:`・`http:`・別のオリジンの画面と同じパス・アプリのオリジンの画面マップに無いパス・解析できない値）は、リンクにせず文字だけを出す

  | 解析した後の行き先 | `app-or-github`（既定） | `app-or-https` |
  | --- | --- | --- |
  | アプリと同じオリジンで、パスが画面マップに合う | 画面の中のリンク（パス・クエリ・ハッシュ） | 同じ |
  | オリジンが `https://github.com` | 新しいタブの外のリンク（`rel="noopener noreferrer"`） | 同じ |
  | ほかの `https:` | 文字だけ | 新しいタブの外のリンク |
- 確認のダイアログは `<dialog>` の `showModal` を使い、フォーカスを中に留め、Esc で確定せずに閉じる。確定の前に書く欄（取り下げの理由など）を置け、開くと欄があれば欄に、無ければ最初のボタンにフォーカスを移す

### 見た目の値

`src/ui/tokens.json`（ライト）と `src/ui/tokens.dark.json`（ダーク）を Design Tokens Format で持つ。`scripts/build-tokens.ts` が Style Dictionary で `src/ui/tokens.generated.css` を作る。ダークの値は `@media (prefers-color-scheme: dark)` の中に出る。`npm run generate` で書き、`npm run generate:check` で古さを比べる。参照の解けない値か古い生成物があれば、理由を出して終了コード 1 で止まる。

### 翻訳

| 項目 | 決まり |
| --- | --- |
| 言語 | `ja` と `en`。言語を足すときは、翻訳のファイル 1 つと `src/i18n/locales.ts` の 1 行を足す |
| 言語の決め方 | 自分の設定 → ブラウザーの言語のうち最初に当たるもの → `ja` の順。`ja-JP` は `ja` に当てる |
| キーの並び | 画面ごとの文言は `screens.<ルートの名前>.<項目>`、入力の外れは `fields.<操作の名前の . を _ にしたもの>.<項目>.<外れ方>`、理由のコードは `errors.reason.<理由のコード>` |
| キーの引き当て | キーは `ja.json` の入れ子のキーを `.` でつないだ型（`MessageKey`）である。`{{name}}` の差し込みと、`_one`・`_other` の複数の形を解く。翻訳の無い理由のコードは `errors.reason.unknown` を引く |
| 日時 | 利用者の時刻帯で出す。相対の表示は 24 時間以内だけで、それより前は日時を出す |
| 数と金額 | `Intl` で言語ごとの区切りを出す。通貨の無い金額は出さず、エラーの表示にする |

時刻帯は `Intl.DateTimeFormat().resolvedOptions().timeZone` から決める。端末の時刻は、読むたびに新しい時計（`createClock().epochMs()`）を作って読む。

### Service Worker

Service Worker が保存するのは、画面の殻と画面の設定の値だけである。API のレスポンスは保存しない。保存先は Cache Storage の `nd-shell-<版>` である。

| リクエスト | 扱い |
| --- | --- |
| GET 以外・別の配信元・`/signed-out` | ネットワークへ通す |
| `/config.json` | ネットワークから読み、形が合えば保存して返す。読めなければ保存した値を返す |
| 画面へのナビゲーション | 保存した `index.html` を返す |
| 事前に保存する一覧にある path で、クエリパラメータが無いもの | 保存した応答を返す |
| そのほか | ネットワークへ通す |

- 事前に保存する一覧と版は `scripts/build-sw.ts` が作る。一覧は Vite のビルドの一覧と、`index.html` などの名前の決まったファイルが直に参照する公開のファイルから作る。版は、一覧のファイルの中身と、一覧と版を埋め込む前の Service Worker のコードから求める。ビルドの一覧そのものは配らない
- `skipWaiting` と `clients.claim` を呼ばない。開いているタブには、読み込んだ版の 1 揃いを返し続ける。開き直すと新しい版になる
- 配信の S3 は古い版のファイルを消さない（`infra/lib/app-stack.ts` の `BucketDeployment` の `prune: false`）。開いているタブが前の版のチャンクを取れるようにするためである
- 設定の値には、読み出しを始める前に取った番号を付けて保存する。番号は、端末のデータベースとは別の IndexedDB `nd-config-seq` の番号の生成器から取る。この IndexedDB は行を残さず、サインアウトでも消さない。新しい番号の値だけが古い値を上書きする
- `activate` では、すべての版の保存から一番新しい番号の値を今の版へ写し、旧い版の保存を消す。`install` で設定を読めず、旧い版に値があるのに引き継げる値が無いときは、install を失敗させて旧い版を残す
- 初回の訪問では、ページは Service Worker の制御の前に設定を読む。そこで登録（`registerServiceWorker`）は、ページが読んだ設定の値をメッセージで渡し、保存の完了の返事を待つ。ページから受けた値は、保存した値が無いときだけ書く
- Web App Manifest は `public/manifest.webmanifest` にある（`display: standalone`・`start_url: /`）

### ダミーのクライアント

mode `dummy` のビルド（`vite build --mode dummy`）のときだけ、起動の組み立てが `src/dummy/dummy-client.ts` を動的に読み込む。外へは何も送らず、作り物の値だけを使う。クエリパラメータ `scenario`・`connection`・`role`・`failure` を読むのは、このモジュールの中だけである（`readDummyParams`）。

| クエリパラメータ | 値 | 振る舞い |
| --- | --- | --- |
| `scenario` | `normal`（既定）・`empty`・`error`・`notFound`・`slow` | 送信の口は、生成したサンプルの `normal`・`empty` を返す。`error` は、どの操作にも要求全体の 503 `unavailable` を返し、操作ごとの失敗のサンプル（`failures`）を選ばない。`notFound` はアイテムの 404 `not_found` を返す。`slow` は 2 秒待ってから `normal` を返す。知らない値は `normal` |
| `connection` | `online`（既定） | 値を付けないときと同じ。ブラウザーのつながりに従う |
| `connection` | `offline` | つながっていないとして扱う。送信の口は送らずに通信の失敗を返す |
| `connection` | `pending` | 確定待ちが 1 件ある状態にする |
| `role` | `owner`（既定）・`member` | 役割ごとの見本（`byRole`）を持つ操作だけ、値に合う方の `normal` を返す。知らない値は `owner` |
| `failure` | 理由のコード・`in_progress`・`in_progress_stuck` | 書き込みの操作のうち、生成した `failures` にその理由を持つ操作だけ、そのアイテムの失敗を返す。読み出しと、その理由を持たない操作には効かない。`in_progress` は同じ冪等キーの 1 回目だけ 409 `in_progress` を返し、2 回目から成功する。`in_progress_stuck` は 409 `in_progress` を返し続ける。値の無いときと、理由のコードの形でない値は何も変えない |

見本の選び方（選択順・プロジェクト別の見本・書いた後の見本の当てはめ方）は `packages/contracts/src/client.ts` の `pickDummy` が持ち、ダミーのクライアントは URL の値と下の記録から選び方（`DummyPick`）を組むだけである。値を作らず、行を絞らない。

- 書いた後の記録（`createAfterLog`）: 書き込みが成功すると、操作の定義の `after` の反映先（読み出しの名前と対象の ID の組）ごとに、成功した順の並びで記録する。行を作る書き込みは組の中の何件目かと成功の結果が作る ID を、既にある行を変える書き込みは変える行の ID を持つ。読み直しは、この記録を書いた後の見本に当てはめて返す。アイテムに対象の ID が無い一覧の読み直しには、その読み出しのすべての組の記録を、組を初めて記録した順につないで渡す（`DummyPick` の `afterAll`）。冪等キーごとの再送の記録（アイテムの指紋と、1 回だけ返す値を `null` にした成功の結果）と、冪等キーごとの送信回数も同じ記録に持つ。同じ操作の同じ冪等キーの送り直しは、記録も件数も増やさずに 1 回目の結果を返す
- 記録の置き場: 3 つをまとめた値の全体を端末の暗号化（`src/offline/crypto.ts` の `seal`。鍵は端末のデータベースの鍵）で暗号化し、`sessionStorage` の `nd.dummy.after` へ 1 回の `setItem` で置く。平文では書かない。暗号化か保存に失敗した書き込みは、記録を変えずに要求全体の 503 `unavailable` を返す。見本の上限（行を作る書き込みは組ごとに `AFTER_ROWS` 件、変えた後の見本の無い行）で処理できない書き込みも、記録を足さずに 503 を返す。同じタブの書き込みは 1 本の鎖で順に通し、重なった 2 つの書き込みの記録を失わない
- 記録を消すとき: `scenario`・`connection`・`role` のどれかが前と違う URL を開いたとき（前の値は `nd.dummy.params`）と、タブを閉じたとき。置いてある値が壊れているか復号できない（端末のデータベースを消して鍵が替わった）ときは、記録の無い状態で続ける
- 端末のデータベースの鍵の用意（`src/dummy/device.ts` の `prepareDummyKeys`）は 1 回だけ行い、ダミーの端末のデータと書いた後の記録の暗号化が共有する。別のタブが先に鍵を作っていたときは、保存済みの鍵を読み直す。端末のデータベースを開けないときは、読み出しは記録の無いものとして選び、書き込みは 503 を返す
- 時計（`createDummyClock`）: 送信の口の応答の `Date` は、作り物の基準の時刻 `2026-01-02T03:04:05.000Z` に、`sessionStorage` の `nd.dummy.clockOffsetMs`（ミリ秒）を足した時刻である。読めない値は 0 とみなす

ダミーの mode は、端末のデータベースと送る列とそろえ方の本物の部品を使い、送り先だけを作り物にする（`src/dummy/device.ts`）。`connection=pending` の確定待ちの 1 件は、承認の詳細（R6）の見本の先頭の依頼（`approvals.get` の `normal` の先頭）への「承認する」（`approvals.answer`。照合の値はその見本の版と資料の要約値）を、共通の組み立て（`src/offline/item-build.ts` の `buildItem`）で組んで置く。送る列の件は、生成したサンプルの拒む見本（`examples.refusals`）で拒む。今は `approvals.answer` が、承認待ちの一覧の見本のうち受付の終わった依頼に `state_mismatch`、資料の変わった依頼に `version_mismatch` を返す。送り先は、送った書き込みの対象の ID を送った順に `<html>` の `data-nd-sent` へ JSON の配列で残す（e2e が送った順を確かめる。対象の ID は、名前が `_id` で終わり `project_id` でない最初の文字列の項目の値）。

送信の口（ダミーのクライアントの `frameSend`。起動の組み立ての `sender` が返し、枠と画面と端末のデータが使う）は、上の選び方で、生成したサンプル（`packages/contracts/generated/dummy/<操作>.json`）を返す。サンプルを読み込むのはダミーのクライアントの表に挙げた操作だけで、ほかの操作には要求全体の 503 `unavailable` を返す。ダミーの端末のデータは、送る列の件をこの送信の口（書いた後の記録つき）へ回し、そろえ方の見られるプロジェクトとチームも、この送信の口で読んだ見本の一覧に `connection=pending` の確定待ちの依頼の所属（プロジェクトとチーム）を足して決める（見本の一覧が 404 なら足したものだけ、一時の失敗はそのまま返す）。`scenario` で一覧の見本が空か 404 になっても、置いた確定待ちを保留へ移さないためである。ダミーの送信の口の応答と端末のデータの持ち主は、同じダミーのセッション（`DUMMY_SESSION`）を指す。`teams.list` は `role` の値に合う役割別の見本（どのチームも `my_role` が `owner` か `member`）を返す。

#### 本番の成果物の検査

`npm run build`（`apps/web`）は、Vite のビルド → Service Worker のビルド → ダミーの混入の検査（`scripts/check-dummy-free.ts`）の順に通し、検査が失敗すると終了コード 1 で止まる。検査は次の 3 つを調べる。

| 調べるもの | 落とす条件 |
| --- | --- |
| 成果物に入ったモジュールの一覧（画面と Service Worker の 2 つ。`scripts/module-list-plugin.ts` が書く） | `apps/web/src/dummy/` か `packages/contracts/generated/dummy/` のモジュールがある。`packages/contracts/src/client.ts` に `createDummyTransport` の書き出しが残る。どちらかの一覧が空（プラグインが働いていない） |
| 成果物のファイルの中身 | 目印の文字列 `nd-factory:dummy-client` がある |

### e2e の計測

`apps/web/e2e/support/measure.ts` が次の計測を持つ。e2e は Chromium の 3 つの幅（360・768・1280 px）で打ち、本番の mode とダミーの mode の 2 組の配信物を `vite preview` で出す。

| 計測 | 中身 |
| --- | --- |
| 回線の絞り（`throttle`） | DevTools Protocol で、遅延 150 ms・下り 200,000 バイト/秒・上り 93,750 バイト/秒（`NETWORK_4G`）を掛ける |
| 手数とページの数（`countActions`） | 押した回数と、利用者の操作で開いたページの数を数える。数えるページは、`open` で開いた URL（Web アプリを開く・通知と Slack から開く URL。通知と Slack の中で押した 1 手は `external` で手数に足す）・押したリンクの行き先・別の配信元（IdP）へ出て戻ったページの 3 つである。ボタンの確定の結果として画面が自分で移った先（スプリントの開始の成功の後の R5）は場面の終わりに当たり、数えない。`result` は終わりの表示の locator が出るのを待ってから数を返す。上限を超えると `assertBudget` が落とす |
| 待ち時間（`recordTiming`） | 絞りの設定と一緒に、幅（プロジェクトの名前）とワーカーごとのファイル `test-results/timings/<プロジェクト>-<ワーカー>.json` に、今回の実行の ID・CI 全体の値・shard の番号を添えて足す。合否には使わない |
| 押せる要素の大きさ（`smallTargets`） | 文中のリンクを除き、幅か高さが 44 px 未満の要素を返す |

基盤（#12）は仕組みを作り、当時の仮の画面（#28 で消した）で上限を超えると落ちることを確かめた。

#### 手数の目標の場面と待ち時間の記録

`budget.spec.ts` は、`e2e/support/budget-scenes.ts` の `BUDGET_SCENES`（[手数の目標](../design/screens.md#手数の目標) の表の 11 行と、行ごとの手数とページの数の上限）から、場面ごとのテストを作る。各テストは場面の注記（種類 `budget-scene`、説明に場面の名前）を持ち、始まりの画面から終わりの表示までを数えて、回線を絞った待ち時間を記録する。

| 場面 | 始まりと終わり（e2e の数え方） |
| --- | --- |
| S15 会話で指示する | 会話（R15）で「送る」を押し、キャッシュ中のバッジつきの項目が末尾に出るまで |
| S1 始める（課題 1 つ・課題 n 個） | スプリントの一覧（R3）から「スプリントを始める」→ 課題を選ぶ（n は 3）→「始める」の後、R5 の「始めました」まで |
| S2 いま | Web アプリ（`/`）を開き、承認待ちの数と、最後に開いた会話（スマートフォンの幅では一覧）が出るまで |
| S3 承認・S3 差し戻し・S4 問い | 承認待ちの一覧（R16）の行から、承認の詳細（R6）か問い（R7）で答え済みが出るまで |
| S5 通知から承認 | 通知が開く承認の詳細の URL を始まりに置き、承認の確定まで |
| S5 Slack から承認 | Slack が開く承認待ちの一覧の URL を始まりに置き、行 → 承認の確定まで |
| S6 移動中に読む | つながっているうちに受け取った写しから、オフラインで承認待ちの一覧（動いているスプリントを含む）を開き、承認の詳細の承認資料が出るまで。上限は表の「S2・S3 と同じ」を、開く（0 手・1 ページ）と承認の詳細を読む（2 手・1 ページ）の和とした |
| サインインから | 本番の配信物で利用者プールの認可を差し替え、サインインの画面（R1）の「サインインする」→ IdP の画面の後、オーガナイザー（R2）が開くまで。R1 からのサインインは R1 へ戻さず R2 を開く（`boot.ts` の戻り先） |

記録は、次の 3 つの部品が 1 つの実行の中でまとめる。Playwright は `globalTeardown` を全部の spec の後に打つので、spec の中ではまとめた記録を確かめない。

| 部品 | 置き場 | 中身 |
| --- | --- | --- |
| 全体の始め（`globalSetup`） | `e2e/support/timings-setup.ts` | `test-results/timings/` と前の `test-results/timings.json` を消し、今回の実行の ID を `ND_TIMINGS_RUN` に置く。範囲の指定（`ND_TIMINGS_SCOPE`。`full` が既定で、ほかは `partial`）・CI 全体の値（`ND_TIMINGS_CI_RUN`）・`config.shard`・CLI の絞り（`--last-failed`・`--project`・`--grep`・`--grep-invert`・ファイルの指定など）を `run.json` に書く |
| レポーター | `e2e/support/timings-reporter.ts` | `onBegin` で、その実行が受け持った場面の注記のテストを、場面と幅の組で `scheduled.json` に書く。この組は `partial` の範囲にだけ使う |
| 全体の終わり（`globalTeardown`） | `e2e/support/merge-timings.ts` | 今回の実行の ID のファイルだけを、幅と場面の名前を付けて `test-results/timings.json` にまとめる。`full` では `BUDGET_SCENES` × 3 つの幅の 33 組を、`partial` では受け持った組を求め、足りなければまとめた後に例外を投げて実行を失敗にする。`full` のまま `--shard` か CLI の絞りがあると「絞った実行は ND_TIMINGS_SCOPE=partial を付ける」で失敗にする |

そのため、1 つの spec や 1 つの幅だけを手元で打つときは `ND_TIMINGS_SCOPE=partial` を付ける。CI を `--shard` に分けるときは、各 shard のジョブが `ND_TIMINGS_SCOPE=partial` と同じ `ND_TIMINGS_CI_RUN` を付けて打ち、`test-results/timings/` と `test-results/e2e-report.json` を `e2e-shard-<shard の番号>` の成果物に上げる。集めるジョブ（必須のチェック `e2e`）は成果物を `test-results/shards/e2e-shard-<番号>/` に取り込み、`node e2e/support/merge-timings-cli.ts --all --ci-run <値> --dir <ディレクトリ>…` を打つ。この入口は同じ CI 全体の値の記録だけを読み、1 から総数までの shard の `run.json` と 33 組がそろわなければ終了コード 1 で終える。今の CI は e2e を 3 つの shard（`e2e-shard`）に分け、集めるジョブが 33 組を確かめる（分け方とまとめのジョブの判定は [CI の並列の実行の仕様](./ci-parallel-checks.md)）。手元で分けずに打つときは、既定の `full` のまま全体の終わりが 33 組を確かめる。

`apps/web/e2e/support/combos.ts` は、描き分けの組とアクセシビリティの検査が開くダミーの mode の URL（`comboUrl`）と、端末のデータを消す部品（`resetDevice`）を持つ。`resetDevice` は、画面の部品を読み込まない同じオリジンの空のページ（試験の中でネットワークの手前で返す）へ移ってから、端末のデータベース・ダミーの書き込みの記録（`sessionStorage`）・失効の世代（`localStorage`）を消す。画面を離れてから消すので、端末のデータベースの接続に消すのを待たされない。`scenario=slow` の読み出しの遅れ（2 秒のタイマー）は実時間で待たない。2 つの spec は `page.clock.install()` でページの時計を差し替え、`releaseSlow` が読み込み中の表示が消えるまで時計を進める。読み込み中が出ることの確かめは、時計を進める前に行う。

### 画面の状態の出し分け

ダミーの `scenario=empty` と `notFound` で各ルートが出すものは、ルートの主な読み出しの種類で決まる。生成するサンプルの `empty` は、一覧では 0 件、1 件の読み出しではアイテムの 404 になる（操作の定義が空の見本を書かない場合）。

| 主な読み出しの種類 | ルート | `empty` で出すもの | `notFound` で出すもの |
| --- | --- | --- | --- |
| API を読まない | R1 | 通常のサインインの画面 | 通常のサインインの画面 |
| 一覧 | R2・R4・R10・R13・R16 | 一覧の空の状態（何が無いか・次にすること） | 「見つからないか、見る権限がありません」 |
| 対象を 1 件読む | R3・R5・R6・R7・R8・R9・R15 | 「見つからないか、見る権限がありません」 | 同じ |
| いつもある設定を読む | R11・R12・R14 | 未設定の状態 | 「見つからないか、見る権限がありません」 |

`scenario=error`（5xx・通信の失敗）は、写しがあれば写しを出したまま「読み直せませんでした（時刻）」を出し、無ければエラーの表示と「もう一度」を出す。

オフラインのときの出し方は、画面マップの表の「オフラインで読めるか」と、画面を開いたときにつながっていたかで分かれる。

| ルート | オフラインで新しく開いた | つながっている間に開き、表示したまま接続が切れた |
| --- | --- | --- |
| 読める | オフラインの帯と写し。写しが無ければ空の状態 | 同じ |
| 読めない | 中身を出さず「つながると読めます」 | 中身をメモリに持ったまま出し続け、オフラインの帯を出す。確定待ちにできる操作は、表示中の値を照合の値にして確定待ちに置ける。ほかの操作は「つながると使えます」で押せない |

招待のリンク（クエリパラメータ `invitation`）から開いた R9 は、招待を受ける操作（`invitations.accept`）だけを出し、チームの中身と管理の操作は読まず出さない。招かれた人はまだ席を持たないためである。受けて加わったら枠の一覧を読み直し、`invitation` を外した R9 を開く。

### R14 の利用者の表示と、サインインの手段

利用者の表示の出所は起動の組み立てが渡す（`SelfSource`）。本番の mode は起動が `fetchSelf`（暫定の `PUT /v1/users`）で読んだ結果を出し、ダミーの mode は `users.get` のサンプルを読む。`users.get` のハンドラーを入れる課題（[#4](https://github.com/devbasex/nd-factory/issues/4)）が、同じ変更で本番の出所を `users.get` に替え、`fetchSelf`・`users-client.ts`・`PUT /v1/users` のハンドラーを消し、起動の 401 の判定も移す。

サインインの手段をつなぐ流れ（`linkLogin`）と、今のログインの外し（`unlinkCurrent`）は、起動の組み立てが渡す入口を呼ぶだけで、画面の書き込みの部品を通さない。どちらも途中の状態を端末に置くので、一般の送り直しを当てられないためである。本番の mode はまだ入口を渡さないので、つなぐ節と、今のログインの「外す」は出ない。ダミーの mode はダミーの入口を渡す。

### 本番の mode で API が未実装の操作

API はハンドラーの無い操作に要求全体の 503 `unavailable` を返す。画面は、ほかの 5xx と同じく共通のエラーの表示と「もう一度」を出す。未実装を見分ける分岐は画面に持たない。

### ルートごとのクライアント

画面が呼べる操作は、画面の文書の画面一覧の表から作った `ROUTE_OPERATIONS` のそのルートの行だけである（I14）。

- `routeClientOf(route, send)` は、送信の口（`ApiSender`）を、`ROUTE_OPERATIONS[route]` の名前だけを受ける型（`RouteClient<R>`）に絞って返す。結果の型は呼んだ操作の結果の形に絞る。表の外の名前は型検査（`npm run check`）が拒み、実行の時も送らずに `TypeError` を投げる。枠のクライアント（`frameClientOf`）も同じ作り方で、枠の 4 つの操作だけを受ける
- 型の絞りは、渡されたクライアントを通した呼び出ししか縛らない。そこで、`src/screens/` の下のファイルが汎用のクライアントと送信を値として import すると、依存関係の検査（`npm run deps-check`）が規則 `screens-use-route-client-only` で落とす
- `createScreenIo` は、画面の読み書きが使う口（つながり・API の時刻の読み出し・端末のデータの入口・認証の扱い・時計）を 1 つにまとめる。時刻の読み出しは、つながっているときだけ送信の口で `projects.list` の最初のページを読み、応答の `Date` を返す。つながっていなければ読まずに `null` を返す。画面には送信の口を渡さない。端末のデータを使えないときは、端末のデータの入口を `null` にする
- `roleFor` は、対象のチームの `teams.list` の行の `my_role`（`owner`・`member`）を返す。対象は、R8 ではプロジェクトの割り当て先のチーム（`projects.get` の結果の `team_id`）、R9〜R13 ではルートの `teamId` である。ほかのルート、対象の行を読む前・読めないとき・行が無いとき・知らない役割の値は `unknown` を返す
- 機能の画面は `RouteScreenProps<R>`（ルートごとのクライアント・画面の口・対象のチームの役割・枠のデータ・自分の利用者の ID・ルートの値）を受ける。App はルートごとに `routeClientOf` でクライアントを作り、画面の口（`createScreenIo`）を、起動が返した API の出所のセッションで照合する認証の扱いと、端末のデータを開いた後の端末のデータの入口から作る。ダミーの mode は、ダミーのセッションで照合する認証の扱いとダミーの時計を起動の組み立てから渡す（`AppDeps.screenAuth`・`AppDeps.clock`）。16 本のルートは、すべて機能の画面を出す
- 自分の利用者の ID は、起動が読んだ利用者の行（`users-client.ts` の `UserRow` の `id`）で、読めなければ `null` である。R2・R15 は、これと結果の行の `created_by` を照らして、立てた人にだけ会話の入力欄と取り下げを出す。会話は、開いたときと末尾の項目が変わったときに最新へ送り、入力欄を会話の下端に固定する。取り下げは 1 手の「取り下げる」と、項目のメニューの「理由を添えて取り下げる」（理由の欄は任意）の 2 つである。ダミーの利用者の ID は、見本のオーガナイザーを立てた人と同じ値（`SAMPLE_SELF_ID`）である

### 入力の検査

`checkFields(operation, values)` は、入力欄の値を操作の定義の入力欄の形（`fields`）で検査する。上限の値は操作の定義だけに置き、画面と翻訳のファイルに写さない。

- 形に合えば、検査した値を返す
- 外れた入力欄ごとに、最初の外れの文言のキー `fields.<操作の名前の . を _ にしたもの>.<項目>.<外れ方>` を返す。入力欄は zod の issue の `path` の先頭の名前で決め、判別つきの union はどの枝の項目も入力欄に数える
- issue の `path` が入力欄に当たらない（知らない項目・値がオブジェクトでない）ときは、画面の誤りとして `screenError` を返す。操作が入力欄の形を持たないか、スキーマの正本に無いときは `TypeError` を投げる

外れ方は、zod の issue と外れた項目の値から次のとおり当てる（`failureKindOf`）。zod 4 の issue は入力の値を持たないので、項目の値は検査した値から引く。

| zod の issue | 外れ方 |
| --- | --- |
| `invalid_type`・`invalid_union`（判別の値の外れ）で、値が無いか空文字 | `required` |
| `too_big`（文字列）・`too_small`（文字列） | `tooLong`・`tooShort`（下限が 1 の空文字は `required`） |
| `too_big`（配列）・`too_small`（配列） | `tooMany`・`tooFew` |
| そのほか（形式の外れ・値の外れ・値のある型の外れなど） | `invalid` |

`focusFirstError(form, errors)` は、外れた最初の入力欄（フォームの並び順）へフォーカスを移す。外れが無いか、外れた欄がフォームに無ければフォーカスを動かさない。

## データ・設定

| 保存先 | 置くもの |
| --- | --- |
| Cache Storage `nd-shell-<版>` | 画面の殻と画面の設定の値 |
| IndexedDB `nd-config-seq` | 設定の値の番号の生成器だけ（行を残さない） |
| `sessionStorage` | OIDC の認可フローの状態・今のログインのキャッシュ・401 の送り直しの印 `nd.reauth` |

API の CORS は `Date` ヘッダーを公開する（`infra/lib/app-stack.ts` の `exposeHeaders: ["date"]`）。画面が API の時刻を読むためである。`Retry-After` は公開していないため、画面は `Retry-After` が無いものとして既定の待ちを使う。公開は #196 で行う。

端末のデータベースの保存先と列は [端末のデータとそろえ方](screen-offline-data.md#データ設定) にある。

## エラー処理

| 場面 | 扱い | 利用者に見えるもの |
| --- | --- | --- |
| 組み立てか起動が例外を投げた | 止める | エラーの表示と「もう一度」（再読み込み） |
| 画面の設定の値を読めない | 止める | エラーの表示と「もう一度」 |
| サインインの戻りの失敗 | 止める | エラーの表示と「もう一度」（ログインへ送り直す） |
| 2 回目の 401 | 止める | エラーの表示と「もう一度」（サインインのやり直し） |
| Service Worker の登録の失敗 | 続ける。ログに残す | 出さない |
| 資料の本文の許さない節・行き先 | 捨てるか文字だけにする | 文字として出る |

## セキュリティ

- Service Worker の保存先に API のレスポンスを置かない
- 本番の成果物にダミーのモジュール・ダミーの送信・目印が無いことを、ビルドごとに検査する
- 資料の本文は、許した節と行き先だけを要素にし、HTML の文字列を作らない
- 例・テスト・ダミーには作り物の値だけを使う

## 運用

- 生成物（`tokens.generated.css`・`route-operations.generated.ts`）は `npm run generate` で作り直してコミットする。CI の `check` が古さを落とす
- 手元の確かめは `npm run check`・`npm run knip`・`npm run build:web`・`npm run e2e`
- 機能の画面を本番へ出す（`main` へのマージ）のは、下の「機能の画面を本番へ出す条件」がそろった後にする
- Service Worker を反映した後は、利用者のブラウザーに Service Worker が残る。戻すときは直した版を出し直す。`prune: false` は戻さない
- 実機でしか分からない値（iOS の Safari・Badging と Background Sync・鍵の置き場・端末のキャッシュの量・実 API をつないだ待ち時間）は、まだ測っていない。手元の値は次のとおりである（2026-11-26）

| 項目 | 値 |
| --- | --- |
| 画面の殻の初回の大きさ | 約 206 KB（gzip。圧縮前は約 686 KB）。事前に保存する 6 ファイルの合計 |
| S2「Web アプリを開く」の仮の画面（#12 の時点。#28 で消した）の初回の読み込み（ダミー・`NETWORK_4G`・Service Worker の保存なし） | 2,192〜2,211 ミリ秒（ヘッドレスの Chromium、Playwright 1.65.1、3 つの幅） |

### 機能の画面を本番へ出す条件

ログインの切り替えの前の本番は写しを使わないので、最後に受け取った資料をオフラインで開けない（MVV の Value 3 に届かない）。このため、次の 4 つがそろうまで機能の画面を本番へ出さない。持ち主は、4 つの結果を見てリリース承認ゲートで承認する。

1. ログインの切り替え（[#196](https://github.com/devbasex/nd-factory/issues/196) と [#4](https://github.com/devbasex/nd-factory/issues/4)）が本番の環境に入っている
2. 本番の API が機能の画面の操作のルート（`POST /v1/<エンティティ>/<動詞>`）を受け、CORS が本番の配信元からの `POST` を許している。本番の配信元のオリジンを付けた preflight を本番の API へ送って確かめる
3. 下の表の必須ハンドラーがすべて本番の API に入っている。ハンドラーの無い操作の 503 は、この条件の合格に数えない
4. 本番と同じ構成の配信先（一般の利用者に公開しない）で、受け取った後にオフラインでスプリントの一覧・詳細・承認資料を開けることと、R4 でスプリントを始めて R5 で読み、R6 で承認するか R7 で答えるまでが確定の表示まで進むことを確かめた

提供するのは、スプリントを始めてから承認するまでの流れである。必須ハンドラーは、無いと主な読み出しか確定が 503 で止まる操作で、補助の操作は、失敗してもその部分だけを「読めませんでした」にする操作である。

| 画面 | 必須ハンドラー（受け持つ課題） | 補助の操作（受け持つ課題） |
| --- | --- | --- |
| 枠 | `projects.list`（#5） | `waiting_counts.get`（#6）・`teams.list`（#4）・`organizers.list`（#10） |
| R3 | `projects.get`（#5）・`sprints.list`（#6） | — |
| R4 | `issue_candidates.list`・`execution_settings.get`・`sprints.create`（#6）・`usage.get`（#29） | — |
| R5 | `sprints.get`・`lanes.list`・`progress_events.list`・`sprints.cancel`（#6）・`approvals.list`・`questions.list`（#8） | `usage_records.list`（#29） |
| R6 | `approvals.get`・`approvals.answer`（#8） | `notices.mark_read`（#8） |
| R7 | `questions.get`・`questions.answer`（#8） | `notices.mark_read`（#8） |
| R16 | `approvals.list`・`questions.list`（#8）・`sprints.list`（#6） | `organizers.list`（#10）・`waiting_counts.get`・`notices.list`（#8） |

この表に無い画面（R2・R8〜R15）は、ハンドラーが入るまで共通のエラーの表示になる。承認資料には、まだ使えない画面を書く。

## テスト観点

| 観点 | 確かめ方 |
| --- | --- |
| 16 本の path を直に開くと、その画面が出る。本番の mode でサインインを挟むと、R1 から入ったときだけ R2 の `/` が開く。表に無い path は履歴を置き換えて `/` へ移る。3 つの戻り先は URL を保ったまま渡す | e2e（`routes.spec.ts`） |
| 3 つの幅で、ナビゲーションの 4 つの行き先が同じ順で出る | e2e（`layout.spec.ts`） |
| ナビゲーションの行き先のリンクは、名前を見える文字から取り（`aria-label` で上書きしない）、待ちの数の文は説明（`aria-describedby`）にだけ出す | 単体テスト（`ui.test.tsx`） |
| 16 本 × 3 幅 × 15 組（`scenario` の 5 値 × `connection` の 3 値）を、1 本のルートと 1 つの幅ごとの 1 つのテストで順に開き、各組を端末のデータを消した状態から始める。期待は上の「画面の状態の出し分け」の表から作る。組の始めに消さないと、前の組の確定待ちが残って落ちる | e2e（`matrix.spec.ts`） |
| 16 本 × 3 幅 × `scenario` の 5 値の描画で、axe-core のタグ `wcag2a`・`wcag2aa`・`wcag21a`・`wcag21aa`・`wcag22aa` の当たりが 0 件で、押せる要素が 44 px 以上 | e2e（`a11y.spec.ts`） |
| どの幅でも、押せる要素が 44 px 未満だと落ちる | e2e（`layout.spec.ts`・`routes.spec.ts`） |
| 部品の一覧とディレクトリの `*.tsx` が両方向で一致する | 単体テスト（`ui.test.tsx`） |
| 画面の操作と、スキーマの正本の操作の一覧が対応する。生成物が古いと落ちる | `npm run generate:check` と単体テスト（`route-table.test.ts`） |
| ルートのクライアントは表の外の操作の名前を型と実行の時の両方で拒む。F1〜F20・F24・F25 のそれぞれが 1 つ以上のルートの操作に対応し、画面一覧の各行の「機能」の列を、その行の操作の機能が覆う | 型検査と単体テスト（`route-client.test.ts`・`packages/contracts/test/screen-operations.test.ts`） |
| 画面のファイルが汎用のクライアントと送信を値として import すると落ち、型だけの import は通る | 単体テスト（`tools/test/deps-config.test.ts`）と `npm run deps-check` |
| 入力の検査が、外れた入力欄ごとに外れ方のキーを返し、当たらない `path` を画面の誤りにする | 単体テスト（`form.test.ts`） |
| 言語を切り替えると文言が変わり、日時は利用者の時刻帯で出る。`ja` と `en` のキーの集合が一致する | e2e（`i18n.spec.ts`）と単体テスト |
| 手数の目標の 11 場面が、手数とページの数の上限以内で終わる。上限を超えると落ちる。待ち時間を絞りの設定と一緒に記録する | e2e（`budget.spec.ts`） |
| ワーカーごとの待ち時間の記録が 1 つにまとまり、`full` で 33 組の 1 つでも欠けるか、`full` のまま絞って打つと落ちる。`partial` は受け持った組だけ、全 shard を集める入口は同じ CI 全体の値のすべての shard と 33 組を求める | 単体テスト（`merge-timings.test.ts`） |
| オーガナイザーの一覧と会話・承認待ちの一覧・承認の詳細と問い・スプリント・設定の各画面の項目と操作（空の選択・件数の上限・差し戻しの理由の必須・409 の理由・1 度だけ出す token） | e2e（`organizers.spec.ts`・`approvals.spec.ts`・`sprints.spec.ts`・`settings.spec.ts`）と単体テスト（`screens.test.tsx`） |
| 席の役割がメンバーのとき、許されない操作を出さず、読む項目は出す | e2e（`roles.spec.ts`） |
| 本番の成果物にダミーが無い。ダミーの mode では `scenario` と `connection` で状態が変わる | ビルドの検査と e2e（`dummy.spec.ts`） |
| ダミーの `scenario=error` は `failure` を付けても要求全体の 503 を返す。`role` と `failure`（`in_progress`・`in_progress_stuck`）で見本が変わる。書いた後の記録が読み直しに出て、再読み込みの後も残り、暗号化した 1 つの鍵だけに置かれる。保存の失敗と見本の上限で 503 を返し、記録を足さない。応答の `Date` がダミーの時計の時刻になる | 単体テスト（`dummy-client.test.ts`） |
| Service Worker の保存先に API のレスポンスが無い。オフラインで画面の URL を直に開くと起動する | e2e（`offline.spec.ts`） |
| 旧い版のタブは自分の版のチャンクと設定の値を読み続け、開き直すと新しい版になる。更新で設定を読めなくても旧い値を引き継ぐ | e2e（`sw-update.spec.ts`） |
| 骨組みの起動の振る舞い（認可の頁への送り・`login_ready`・401 の 1 回の送り直し・設定と戻りの失敗） | e2e（`user-page.spec.ts`）と単体テスト（`boot.test.ts`） |
| `ready` の API の出所と、送信の口の場面ごとの照合（別のセッションの token・token の無いとき・フラグで fetch を呼ばない） | 単体テスト（`boot.test.ts`・`compose.test.ts`・`offline/api-transport.test.ts`） |
| 資料の本文で `<script>` と `javascript:` のリンクが要素にならない。画面と同じパスの別のオリジンの URL を、既定の決まりでは押せる形にしない | 単体テスト（`ui.test.tsx`） |

## 関連リンク

- [画面の文書](../design/screens.md)（画面マップ・共通の部品・オフライン・国際化の決まり）
- [端末のデータとそろえ方](screen-offline-data.md)
- [スキーマの正本と横断の部品](contracts-and-core.md)
- 機能の画面 [#28](https://github.com/devbasex/nd-factory/issues/28)、利用者とチーム [#4](https://github.com/devbasex/nd-factory/issues/4)、画面の基盤の続き [#196](https://github.com/devbasex/nd-factory/issues/196)
