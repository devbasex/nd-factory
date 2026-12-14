---
covers:
  - "apps/web/src/routes/**"
  - "apps/web/scripts/build-route-operations.ts"
---
# 画面のルートと操作

画面の URL と、画面ごとに呼べる操作と、場面ごとの手数の上限を受け持つ。画面の一覧の表はこの文書が正本で、ルートごとに呼べる操作の型をここから生成する。画面は Claude セッションを中心に作り直す。改めた決まりは [画面の作り直し](#画面の作り直し) にあり、「画面マップ」から「画面一覧」までは今動いている画面である。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 画面マップ | `routes/route-table.ts` | ルートの URL・群・オフラインで読めるか・ナビゲーションの行き先。ほかの所に URL を書かない |
| ルーター | `routes/router.tsx` | 表の行からルートを作り、[枠まで描けないときの表示](web-foundation.md#描くときの失敗)を付ける |
| 操作の対応 | `routes/route-operations.generated.ts` | 下の「画面一覧」から生成した、ルートごとの操作の名前 |
| 生成 | `scripts/build-route-operations.ts` | 見出し「画面一覧」の直後の最初の表を読む。表が無い・ルートが欠けるときは、何も書かずに落ちる |

## 画面マップ

ルートは 16 本だけにする。R7 は欠番で、ほかの番号を文書とテストが引くので詰めない。機能ごとの一覧・タブ・転送のルートを足すと、人を待つものが散らばり、画面を渡り歩くことになる。チームを作る・委任を発行する・手元のマシンを登録するは、ダイアログにしてルートを足さない（決定 21）。

| 決まり | 理由 |
| --- | --- |
| プロジェクトの画面は `/p/:projectId`、チームの画面は `/t/:teamId`、手元の会話は `/m/:machineId` で始める | URL だけで何の何かが決まり、通知から直に開ける。認可の単位とも一致する。今のチームを画面の中の状態で持つと、URL に載せられない |
| 手元の会話を、サービスの会話（R15）と別のルートにする | 手元の会話はプロジェクトに属さず、1 つのルートの意味が 2 つになる |
| ルートを `#` の後ろでなく path で持つ（決定 38） | 通知に載せる URL が読みやすく、サインインの後の戻り先の値と混ざらない。直に開いたときの `index.html` は[配信の書き換え](app-stack.md#画面の配信の書き換え)が返す |
| 割り当ての外の ID は「見つからない」にする | 権限が無いと言うと、存在が伝わる |
| 知らない URL は、履歴を置き換えて `/` へ移す | 転送の表を持たずに済む |

画面ではない戻り先が 4 つあり、ルーターより先に見分ける。`/signed-out` はサインアウトの戻り、`/me/logins/return` はログインをつなぐ戻り、`/github/return` は [GitHub App を結ぶ](users-and-teams.md#github-app-の導入を結ぶ)戻り、`code` と `state` の両方を持つ `/` はサインインの戻りである。前の 3 つの `code` を普通のサインインに渡すと、別の流れの値で照合に落ちる。

サインインの前に開いた画面へは、サインインの後に戻す。通知から開いた承認を、セッションが切れていても探し直さずに読めるようにするためである。戻すのは、同じオリジンで画面マップに合う URL（R1 を除く）だけにし、外の URL へは移らない。

最初の画面（R2）は、最後に開いた会話があればその会話を、無ければ一覧を出す。PC とタブレットでは一覧と会話を並べ、スマートフォンでは 1 つずつ出す。

## ナビゲーション

行き先は、オーガナイザー（R2）・承認待ち（R16）・スプリント（今のプロジェクトの R3）・設定（R14）の 4 つで、どの幅でも同じ順に並べる。スマートフォンは下の帯、タブレットは左の細い帯、PC は左の帯に置く（決定 24）。4 つに絞れば、メニューを開く 1 手が要らない。スプリントを始めるのは会話か R3 からなので、行き先に持たない。チームの画面（R9・R11・R12・R13）は持ち主が PC でたまに使うものなので、開いているチームの持ち主のときに、PC の帯の区切りの下だけに足す。

- 承認待ちには承認の依頼の数を、オーガナイザーには止まったものの数を添える。0 と、読めていない間は出さない。読めていない数を 0 と見せない
- 数はリンクの名前に含めず、説明として読み上げる。行き先の名前が数で変わらないようにする
- 今いる場所（チーム › プロジェクト）を、スマートフォンは画面の上、タブレットと PC は帯の上端に出す。押すと場所の一覧を開く。どれも選んでいない画面では「チームとプロジェクトの切り替え」と出す
- 場所の一覧は、チームを名前順に、その下にプロジェクトを名前順に並べ、末尾に「チームを作る」を置く。席を持つものだけを出し、割り当ての外は名前も数も出さない
- チームもプロジェクトも 1 つだけの人には、一覧を開かずに題だけを出す。選ぶ先が無いのに開かせない。スプリントの行き先も、その 1 つのプロジェクトにする
- オーガナイザーと承認待ちの一覧は、プロジェクトを選ばずに全部をまたいで並べる（決定 22）。待っているものは、どのプロジェクトのものでも同じく急ぐ。絞り込みは保存しない。絞ったまま忘れると、待っているものを見落とす
- 通知の種類ごとに開く画面は、[通知の種類の表](decisions.md#通知)に従う。URL に通知の ID（`?notice=`）を添え、開いた画面が既読にする
- 通知の一覧の画面は持たない。通知は承認待ちの行の未読の点と会話の項目に出し、開くと既読にする。同じものを 2 か所に並べない

## 手数の目標

利用者がよく行う場面ごとに、押す・選ぶの回数と、通るページの数の上限を置く（決定 20）。文字の入力と IdP の画面の中の操作は数えない。文で「手数を減らす」と書くだけでは、増えたことに気づけないので、e2e が数えて上限を超えたら落とす。

| 場面 | 始まり → 終わり | 手数 | ページ | 目標の待ち時間 |
| --- | --- | --- | --- | --- |
| S15 会話で指示する | 会話 → 項目が出る | 1 | 0 | 1 秒。つながらなくても出す |
| S1 始める（課題 1 つ） | スプリントの一覧 →「始めました」 | 3 | 1 | 2 秒 |
| S1 始める（課題 n 個） | 同じ | 2 + n | 1 | 2 秒 |
| S2 いま | アプリを開く → 最後の会話と承認待ちの数 | 0 | 1 | 端末の写しから 1 秒、最新まで 3 秒 |
| S3 承認 | 承認待ちの行か会話の項目 → 確定 | 2 | 1 | 2 秒 |
| S3 差し戻し | 同じ | 3 | 1 | 2 秒 |
| S5 通知から承認 | 端末の通知 → 確定 | 2 | 1 | 通知を押してから 2 秒で読める |
| S5 Slack から承認 | Slack の URL → 確定 | 2 | 1 | 同じ |
| S6 移動中に読む | オフラインで開く → 承認資料 | 2 | 2 | 端末の写しから 1 秒 |
| サインインから | サインインの画面 → オーガナイザー | 1 | 1 | — |

- 承認資料・課題の候補は、別のページへ移らずに読めるようにする。GitHub へのリンクで代えてよいのは、コードと差分だけである
- 待ち時間は 4G 相当に絞った回線で測って記録する。実行する機械で値が揺れるので、合否には使わない
- 写しからの表示は、利用者の操作を待たずに出るまでを、本番のビルドで測る（`e2e/device-cache.spec.ts`）。結果は下の「写しからの表示の計測」に置く
- S2 は、R2 がサービスのオーガナイザーを読むまで満たせないので、今は数える対象から外している

### 写しからの表示の計測

2026-12-13 に、本番のビルドと Service Worker で開き直し、ページを開いてから写しの中身が初めて描かれるまでを測った。値は 5 回の中央値で、幅は左から 360・768・1280 px である。

| 開いた画面 | つながらない | 4G 相当 |
| --- | --- | --- |
| 承認待ちの一覧（R16） | 77・81・92 ミリ秒 | 699・696・697 ミリ秒 |
| 承認資料（R6） | 71・69・75 ミリ秒 | 694・687・690 ミリ秒 |

どれも目標の 1 秒に収まる。4G 相当で約 0.6 秒長いのは、写しを出す前に token の取り直しと利用者の読み出しを 1 回ずつ待つためである。API とログインの応答は差し替え、1 回に 300 ミリ秒（往復の遅れ 150 ミリ秒の 2 倍）を足した。開発用の Linux の機械のヘッドレスの Chromium で 1 つずつ測り、CPU は絞っていない。実機の値ではない。

## 画面一覧

「機能」は[設計書の機能一覧](../design.md#機能一覧)の番号、操作は [API の操作の一覧](contracts.md#操作の表) の名前である。画面にしか無い操作は持たない。人に限る操作かどうかは、操作の定義（`packages/contracts`）が持つ。

| HTTP のルート | 画面 | 機能 | 読む・書く API の操作 | オフライン |
| --- | --- | --- | --- | --- |
| R1 `/signin` | サインイン | F1 | `sessions.create` | 読めない |
| R2 `/` | オーガナイザーの一覧と会話 | F24・F25・F14 | `organizers.list`・`organizers.create`・`organizers.close`・`organizers.resume`・`organizer_messages.list`・`organizer_messages.create`・`organizer_messages.withdraw`・`waiting_counts.get`・`teams.list`・`projects.list`・`machines.list`・`local_sessions.list`・`local_runs.list` | 読める |
| R3 `/p/:projectId` | スプリントの一覧 | F9 | `projects.get`・`sprints.list` | 読める |
| R4 `/p/:projectId/start` | スプリントを始める | F8・F18・F19 | `issue_candidates.list`・`machines.list`・`usage.get`・`sprints.create` | 読めない |
| R5 `/p/:projectId/sprints/:sprintId` | スプリントの詳細 | F9・F10・F11・F13 | `sprints.get`・`lanes.list`・`progress_events.list`・`usage_records.list`・`approvals.list`・`sprints.cancel`・`lanes.resume`・`notices.list`・`notices.mark_read` | 読める |
| R6 `/p/:projectId/approvals/:approvalId` | 承認の詳細 | F11・F12・F14 | `approvals.get`・`approvals.answer`・`notices.mark_read` | 読める |
| R8 `/p/:projectId/settings` | プロジェクトの設定 | F4・F5・F6 | `projects.get`・`projects.update`・`repositories.list`・`repositories.add`・`repositories.remove`・`github_installations.list`・`project_transfers.list`・`project_transfers.create`・`project_transfers.delete`・`projects.close`・`sprints.list`・`lanes.list` | 読めない |
| R9 `/t/:teamId` | チーム | F3・F4・F6 | `teams.get`・`teams.update`・`teams.create`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.delete`・`invitations.accept`・`projects.list`・`project_transfers.list`・`project_transfers.accept` | 読めない |
| R10 `/t/:teamId/projects/new` | プロジェクトを作る | F4・F5 | `github_installations.list`・`github_installations.start`・`github_installations.verify`・`github_installations.link`・`projects.create` | 読めない |
| R11 `/t/:teamId/execution` | 実行の場所 | F17 | `execution_settings.get`・`execution_settings.update`・`model_keys.list`・`model_keys.create`・`model_keys.delete` | 読めない |
| R12 `/t/:teamId/usage` | 使える量と費用 | F19 | `usage.get`・`usage_records.list`・`spend_caps.update` | 読めない |
| R13 `/t/:teamId/audit` | 操作の記録 | F20 | `audit_records.list` | 読めない |
| R14 `/me` | 自分の設定 | F1・F2・F15・F16・F18・F35 | `users.get`・`users.update`・`login_links.create`・`logins.create`・`logins.delete`・`notification_targets.list`・`notification_targets.create`・`notification_targets.update`・`notification_targets.test`・`notification_targets.delete`・`delegations.list`・`delegations.create`・`delegations.revoke`・`sessions.delete`・`machines.list`・`machines.create`・`machines.delete`・`machine_teams.update`・`machine_downloads.list`・`local_sessions.list` | 読める |
| R15 `/p/:projectId/organizers/:organizerId` | オーガナイザーの会話 | F24・F25 | `organizers.get`・`organizer_messages.list`・`organizer_messages.create`・`organizer_messages.withdraw`・`organizers.close`・`organizers.resume`・`notices.mark_read` | 読める |
| R16 `/approvals` | 承認待ちの一覧 | F7・F9・F11・F13・F14・F24 | `organizers.list`・`approvals.list`・`stopped_issues.list`・`sprints.list`・`waiting_counts.get`・`notices.list`・`notices.mark_read` | 読める |
| R17 `/m/:machineId/c/:containerId/sessions/:sessionId` | 手元の会話 | F27・F28 | `machines.list`・`local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_inputs.withdraw` | 読める |

R1 の画面は、つながらなくても開けるが、サインインはできない。

ルートの行に無い操作を画面が呼ぶと、型の検査と実行の両方で落ちる。設計に無い操作を画面が黙って増やせない。1 つの操作を足すときは、この表と contracts の操作の定義の両方に足す。機能の列も、その行の操作が受け持つ機能と合うことをテストが確かめる。

## これから作るもの

### 画面の作り直し

画面を、Claude セッションを中心に作り直す。手本は [新しいモック](../mock/README.md#新しいモックを見る) で、設計書と違うときは設計書に従う。なぜセッションを中心にするかは [設計書の決定 4](../design.md#人が見るのは-claude-セッションにする決定-4)、見た目と語は [画面の土台](web-foundation.md#画面の作り直し)、画面ごとの振る舞いは [業務の画面](web-screens.md#画面の作り直し) にある。

上の「画面マップ」から「画面一覧」までは、今動いている画面である。受け持つ Issue が、作った画面の行を上の表へ移し、下の表から消す。

#### 作り直した後のルート

| 画面 | ルート | オフライン | 作る Issue |
| --- | --- | --- | --- |
| サインイン。変えない | R1 `/signin` | 読めない | — |
| 最後に開いたセッションを開く（R17）。セットアップの途中なら R18、セッションが 1 つも無ければ、その案内を出す | R2 `/` | 読める | [#616](https://github.com/devbasex/nd-factory/issues/616) |
| セッション。会話と補助パネル | R17 `/m/:machineId/c/:containerId/sessions/:sessionId` | 読める | [#618](https://github.com/devbasex/nd-factory/issues/618) |
| 承認資料だけの画面 | R6 `/p/:projectId/approvals/:approvalId` | 読める | [#623](https://github.com/devbasex/nd-factory/issues/623) |
| サインイン直後のセットアップ | R18 `/setup` | 読めない | [#630](https://github.com/devbasex/nd-factory/issues/630) |
| 設定の「自分」 | R14 `/me` | 読める | [#621](https://github.com/devbasex/nd-factory/issues/621) |
| 設定の「自分のマシン」 | R19 `/me/machines` | 読める。コンテナの操作と認証は押せない | [#621](https://github.com/devbasex/nd-factory/issues/621) |
| マシンの登録 | R20 `/me/machines/new` | 読めない | [#619](https://github.com/devbasex/nd-factory/issues/619) |
| NDF の認証 | R21 `/me/machines/:machineId/auth` | 読めない | [#626](https://github.com/devbasex/nd-factory/issues/626) |
| 設定の「チーム」 | R9 `/t/:teamId` | 読めない | [#621](https://github.com/devbasex/nd-factory/issues/621) |

- **補助パネルは、R17 の URL の後ろの値で開く**。`?panel=queue`（キュー）・`?panel=run&repo=<リポジトリ>&issue=<番号>`（実行の詳細）・`?panel=approval&id=<承認の依頼の ID>`・`?panel=question&id=<質問の ID>` の 4 つである。通知から資料を直に開け、ブラウザーの「戻る」で閉じられる。画面の中の状態で持つと、どちらもできない
- **設定の項目も、`?item=<項目>` で開く**。「対応する」のボタンと検索・コマンドが、開いた項目を指せる。R19 で見るマシンは `?machine=<マシンの ID>` で指す
- **R6 を残す**。会話を読めるのはマシンの持ち主だけ（I30）だが、承認資料はチームの人も読める。持ち主が開き、セッションが残っていれば、R17 の承認資料のパネルへ移す。ほかの人と、セッションの消えた古い承認では、資料だけを 1 画面に出す。届いた通知の URL も、そのまま開ける
- **マシンの登録と NDF の認証は、ダイアログでなくルートにする**（決定 21 を改める）。どちらも、ターミナルや GitHub の画面へ移ってから戻る。スマートフォンでは戻ったときにページが読み直され、ダイアログなら途中の状態が消える。チームとプロジェクトの作成は、画面を離れないのでダイアログのままにする

#### やめるルート

やめた番号は使い回さない。古い URL は、履歴を置き換えて移す。ブックマークと、届いた通知から開けるようにするためである。

| やめるルート | 移す先 | やめる Issue |
| --- | --- | --- |
| R3・R4・R5（スプリントの一覧・始める・詳細） | R2。ヘッダーのチームを、そのプロジェクトのチームに切り替える | [#632](https://github.com/devbasex/nd-factory/issues/632) |
| R8（プロジェクトの設定） | R9 の「プロジェクト」。そのプロジェクトを開く | [#621](https://github.com/devbasex/nd-factory/issues/621) |
| R10（プロジェクトを作る） | R9 の「プロジェクト」。作成のダイアログを開く | [#621](https://github.com/devbasex/nd-factory/issues/621)・[#627](https://github.com/devbasex/nd-factory/issues/627) |
| R11（実行の場所） | R9。選べる場所が自分のマシンだけの間は、項目を出さない。操作は残し、ホステッド（[#372](https://github.com/devbasex/nd-factory/issues/372)）が画面を作る | [#621](https://github.com/devbasex/nd-factory/issues/621) |
| R12（使える量と費用）・R13（操作の記録） | R9 の「利用量と上限」・「監査ログ」 | [#621](https://github.com/devbasex/nd-factory/issues/621) |
| R15（オーガナイザーの会話） | R2。見本だけがあり、動く操作が無い。サービスが立てる AI を作るとき（[#10](https://github.com/devbasex/nd-factory/issues/10)）に、セッションの形で設計し直す | [#616](https://github.com/devbasex/nd-factory/issues/616) |
| R16（承認待ちの一覧） | R2。ベルの一覧を開く（`?open=notices`） | [#631](https://github.com/devbasex/nd-factory/issues/631) |

#### 枠と、チームの切り替え

PC では、上にヘッダー、左にセッションの一覧、下端に状態の帯を置く。スマートフォンでは、一覧と会話を 1 つずつ出し、状態の帯は出さない。

| 場所 | 置くもの |
| --- | --- |
| ヘッダー | ロゴ・チームの切り替え・検索・通知のベル |
| 左の列 | 「新しいセッション」・セッションの一覧（状態別かマシン別）・左下のアカウント欄 |
| アカウント欄 | 設定・マシン・所属チーム・サインアウト。要対応の設定の件数を添える |
| 下端の帯 | つながり・マシンごとの起動中の数・Claude アカウントの使用率・本日のマージの数と費用 |

- **ロゴをヘッダーに置く**。どのサービスの画面かが、どのルートでも分かる。押すと R2 を開く
- **設定は、左下のアカウント欄から開く**。毎日は使わないので、一覧と会話に並べない。Claude のチャットと同じ位置なので、探さずに見つかる
- **チームは、ヘッダーで切り替える**。1 人が複数のチームに入り、1 つのチームに複数の人が入るので、どのチームのものを見ているかを、どの画面でも同じ所に出す。「すべてのチーム」も選べる。切り替えると、一覧・検索・新しいセッションの候補が、そのチームのものになる
- **選んだチームは、URL でなく端末に残す**。変わるのは見え方だけで、見てよい範囲は変わらない。URL に載せると、同じセッションの URL が人によって変わる
- **絞っていても、ベルとほかのチームの要対応の件数は出し続ける**。絞ったまま忘れて、待っているものを見落とさないためである
- **チームの分からない会話は、「すべてのチーム」のときだけ出す**。手元の端末で始めた会話は、どのプロジェクトのものか分からないことがある。特定のチームの一覧に混ぜると、誤って結び付ける
- 席の無いチームとプロジェクトは、一覧・候補・件数のどこにも出さない（I2）

#### モックの画面と操作

操作の名前は [操作の表](contracts.md#操作の表) のものである。「新しく作る」は、まだ無い操作で、形と名前は書いてある Issue が決める。「オフライン」は、つながらないときに読めるかである。書く操作の扱いは [操作の 3 つの扱い](web-data.md#操作の-3-つの扱い) に従う。

| モックの画面 | ルート | 今ある操作 | 新しく作る操作 | オフライン |
| --- | --- | --- | --- | --- |
| チームの切り替え | 枠 | `teams.list`・`projects.list` | — | 読める |
| 検索・コマンド | 枠 | —（端末の写しから探す） | — | 使える |
| 通知のベル | 枠 | `notices.list`・`notices.mark_read`・`approvals.list`・`local_sessions.list` | 質問の一覧（[#629](https://github.com/devbasex/nd-factory/issues/629)）・認証の状態（[#626](https://github.com/devbasex/nd-factory/issues/626)）・失敗した実行（[#625](https://github.com/devbasex/nd-factory/issues/625)） | 読める |
| アカウント欄 | 枠 | `users.get`・`sessions.delete` | — | 読める |
| セッションの一覧 | 枠 | `machines.list`・`local_sessions.list`・`session_containers.list` | 画面は [#627](https://github.com/devbasex/nd-factory/issues/627) | 読める |
| 下端の帯 | 枠 | `machines.list`・`local_runs.list` | Claude アカウントの使用率（[#626](https://github.com/devbasex/nd-factory/issues/626)） | 出さない |
| 会話・過去の会話・ターミナル | R17 | `local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_inputs.withdraw` | — | 読める |
| 再開・停止 | R17・R19 | `session_containers.stop`・`session_containers.resume` | 画面は [#627](https://github.com/devbasex/nd-factory/issues/627) | 押せない |
| 承認カード | R17 | `approvals.list`・`approvals.answer` | セッションの実行から承認の依頼を作ること（[#623](https://github.com/devbasex/nd-factory/issues/623)）。答えを NDF へ渡すこと（[#614](https://github.com/devbasex/nd-factory/issues/614)） | 読める |
| 標準の質問のカード | R17 | `local_messages.list`・`local_inputs.create`・`local_inputs.withdraw` | 選択肢の説明と見本を形に足す（[#624](https://github.com/devbasex/nd-factory/issues/624)） | 読める |
| `ndf ask` の質問のカード | R17 | — | 質問を読む・答える（[#629](https://github.com/devbasex/nd-factory/issues/629)） | 読める |
| 承認資料（概要・差分・確認結果） | R17 のパネル・R6 | `approvals.get`・`approvals.answer`・`notices.mark_read` | NDF の新しい材料を形に足す（[#623](https://github.com/devbasex/nd-factory/issues/623)） | 開いたことのあるものは読める |
| リリースの確認（概要・含まれる PR） | R17 のパネル | — | リリースの材料を読む・答える（[#623](https://github.com/devbasex/nd-factory/issues/623)）。質問の操作では受けない | 同上 |
| 判断資料（概要・選択肢の比較・根拠） | R17 のパネル | — | 質問の材料を読む（[#629](https://github.com/devbasex/nd-factory/issues/629)） | 同上 |
| キューの件数の帯・キューのパネル | R17 | `local_runs.list`（`ndf run` の分だけ） | セッションごとのキューを読む（[#625](https://github.com/devbasex/nd-factory/issues/625)） | 読める |
| 実行の詳細 | R17 のパネル | `local_runs.list` | 工程ごとの時間と、失敗した工程の出力の末尾（[#625](https://github.com/devbasex/nd-factory/issues/625)） | 読める。出力は読めない |
| 新しいセッション | ダイアログ | `projects.list`・`machines.list`・`session_containers.create` | 選べない理由とブランチの候補（[#627](https://github.com/devbasex/nd-factory/issues/627)） | 押せない |
| プロジェクトを作成 | ダイアログ | `github_installations.list`・`projects.create` | — | 押せない |
| セッションの準備 | R17 | `session_containers.list` | 画面は [#627](https://github.com/devbasex/nd-factory/issues/627) | 読める |
| 開始の画面（勧める作業） | R17 | `local_inputs.create` | リポジトリの状態を読む（[#627](https://github.com/devbasex/nd-factory/issues/627)） | 入力欄だけ出す。送れない |
| セッションが無いときの案内 | R2 | `machines.list`・`teams.list` | — | 読める |
| セットアップ（最初の 1 人） | R18 | `teams.create`・`github_installations.start`・`github_installations.verify`・`github_installations.link`・`github_installations.list`・`machines.list` | 認証の状態（[#626](https://github.com/devbasex/nd-factory/issues/626)）。案内は [#630](https://github.com/devbasex/nd-factory/issues/630) | 読めない |
| セットアップ（招待された人） | R18 | `invitations.accept`・`teams.list`・`machines.list` | 同上 | 読めない |
| マシンの登録（コマンド・接続の確認・動作環境・完了） | R20 | `machines.list`・`machine_downloads.list` | コードの発行・確認コードの照合と確定・動作環境の確認（[#619](https://github.com/devbasex/nd-factory/issues/619)）。`machines.create` は古い手順のために残す | 読めない |
| NDF の認証 | R21・R19 | — | 認証を始める・コードを渡す・状態を読む・外す（[#626](https://github.com/devbasex/nd-factory/issues/626)） | 読めない |
| 自分: 一般 | R14 | `users.get`・`users.update` | — | 読める |
| 自分: サインイン方法 | R14 | `login_links.create`・`logins.create`・`logins.delete` | — | 読める |
| 自分: 通知 | R14 | `notification_targets.list`・`notification_targets.create`・`notification_targets.update`・`notification_targets.test`・`notification_targets.delete` | — | 読める |
| 自分: 所属チーム | R14 | `teams.list`・`teams.create` | 自分の席を外す（脱退）。今の `seats.delete` は持ち主だけが打てる（[#621](https://github.com/devbasex/nd-factory/issues/621)） | 読める |
| 自分のマシン: 動作環境 | R19 | `machines.list` | 足りないものと直し方（[#619](https://github.com/devbasex/nd-factory/issues/619)） | 読める |
| 自分のマシン: 使用するチーム | R19 | `teams.list`・`machines.list`・`machine_teams.update` | 今は R14 にある。R19 へは [#621](https://github.com/devbasex/nd-factory/issues/621) が移す | 読める |
| 自分のマシン: コンテナ | R19 | `local_sessions.list`・`session_containers.list`・`session_containers.stop`・`session_containers.resume`・`session_containers.delete` | 画面は [#627](https://github.com/devbasex/nd-factory/issues/627) | 読める |
| 自分のマシン: 同時実行の上限 | R19 | — | 上限を読む・変える（[#628](https://github.com/devbasex/nd-factory/issues/628)） | 読める |
| 自分のマシン: 登録の解除 | R19 | `machines.delete` | — | 押せない |
| チーム: メンバー | R9 | `teams.get`・`teams.update`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.delete` | — | 読めない |
| チーム: GitHub 連携 | R9 | `github_installations.list`・`github_installations.start`・`github_installations.verify`・`github_installations.link` | — | 読めない |
| チーム: プロジェクト | R9 | `projects.list`・`projects.get`・`projects.create`・`projects.update`・`projects.close`・`repositories.list`・`repositories.add`・`repositories.remove`・`project_transfers.list`・`project_transfers.create`・`project_transfers.accept`・`project_transfers.delete` | — | 読めない |
| チーム: 利用量と上限 | R9 | `usage.get`・`usage_records.list`・`spend_caps.update`。形だけがあり、動かす側は [#29](https://github.com/devbasex/nd-factory/issues/29) が作る | — | 読めない |
| チーム: 監査ログ | R9 | `audit_records.list` | — | 読めない |

設定の枠と並びは [#621](https://github.com/devbasex/nd-factory/issues/621)、ヘッダーと一覧の枠は [#616](https://github.com/devbasex/nd-factory/issues/616) が作る。委任はモックに無い。`delegations.*` は形だけなので、動かす側を作る [#11](https://github.com/devbasex/nd-factory/issues/11) が「自分」に項目を足す。

#### 見直した決まり

| 今の決まり | 改めた後 | 改める理由 |
| --- | --- | --- |
| ルートは 16 本だけにする | 10 本にする。足すときは、直に開く必要があるかを先に見る | 16 本は、スプリントと管理の画面ごとに分けた数だった。承認と質問を会話の中で受け、設定を 3 つにまとめると要らなくなる。画面を渡り歩かせないという狙いは変えない |
| 行き先は 4 つで、どの幅でも同じ帯に置く（決定 24） | 帯をやめ、セッションの一覧・ヘッダー・アカウント欄にする | 4 つのうちスプリントは無くなり、承認待ちはベルに、設定はアカウント欄に移る。残る 1 つのために帯を置くと、会話の幅と高さが減る |
| 通知の一覧の画面は持たない | 画面（ルート）は持たないまま、ヘッダーのベルに一覧を出す | 承認と質問がセッションごとの会話に分かれるので、またいで見渡す所が要る。承認待ちの一覧（R16）がその役だった。2 か所に並べないよう、R16 をやめてベルにまとめる |
| 一覧はプロジェクトを選ばず、またいで並べる。絞り込みは保存しない（決定 22） | 初めは「すべてのチーム」で、選んだチームは端末に残す。ベルは絞らない | 会社と個人のチームを掛け持つ人は、仕事の間は片方だけを見たい。見落としを防ぐ役は、絞らないベルが受け持つ |

ベルに並べるのは、自分の対応を待つ承認・質問・失敗・再ログインの 4 つだけである。件数は、一覧の要対応と同じ値から出し、食い違わせない。終わったことの知らせは [通知先](decisions.md#通知先) へ送り、ベルには並べない。対応の要らないものが混ざると、件数を見て動けなくなる。ほかの人のマシンの承認は、自分では答えられないので数えない。

#### 作り直した後の手数の目標

e2e が数える上の表は、画面を替える Issue が、次の行に合わせて直す。

| 場面 | 始まり → 終わり | 手数 | 直す Issue |
| --- | --- | --- | --- |
| S1 始める | 「新しいセッション」→ 準備が始まる（プロジェクトとマシンは選んである） | 2 | [#627](https://github.com/devbasex/nd-factory/issues/627) |
| S1 最初の作業を頼む | 開始の画面 → 勧める作業を送る | 2 | [#627](https://github.com/devbasex/nd-factory/issues/627) |
| S3 承認 | 会話の承認カード → 資料を読む → 確定 | 2 | [#623](https://github.com/devbasex/nd-factory/issues/623) |
| S3 却下 | 同じ。理由の欄を開く 1 手を足す | 3 | [#623](https://github.com/devbasex/nd-factory/issues/623) |
| S4 質問に答える | 会話の質問のカード → 選ぶ → 送る | 2 | [#624](https://github.com/devbasex/nd-factory/issues/624) |
| S5 ベルから承認 | ベル → 承認資料 → 確定 | 3 | [#631](https://github.com/devbasex/nd-factory/issues/631) |
| S5 端末の通知・Slack から承認 | 通知 → 確定 | 2 | [#631](https://github.com/devbasex/nd-factory/issues/631) |

### ほかに足すもの

- Web アプリのアイコンに、ベルと同じ数を出す。通知の許可が無い端末では出さない
