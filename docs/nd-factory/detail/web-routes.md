---
covers:
  - "apps/web/src/routes/**"
  - "apps/web/scripts/build-route-operations.ts"
---
# 画面のルートと操作

画面の URL と、画面ごとに呼べる操作と、場面ごとの手数の上限を受け持つ。画面の一覧の表はこの文書が正本で、ルートごとに呼べる操作の型をここから生成する。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 画面マップ | `routes/route-table.ts` | ルートの URL・群・オフラインで読めるか・ナビゲーションの行き先。ほかの所に URL を書かない |
| ルーター | `routes/router.tsx` | 表の行からルートを作る |
| 操作の対応 | `routes/route-operations.generated.ts` | 下の「画面一覧」から生成した、ルートごとの操作の名前 |
| 生成 | `scripts/build-route-operations.ts` | 見出し「画面一覧」の直後の最初の表を読む。表が無い・ルートが欠けるときは、何も書かずに落ちる |

## 画面マップ

ルートは 17 本だけにする。機能ごとの一覧・タブ・転送のルートを足すと、人を待つものが散らばり、画面を渡り歩くことになる。チームを作る・委任を発行する・手元のマシンを登録するは、ダイアログにしてルートを足さない（決定 21）。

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

- 承認待ちには承認の依頼と問いの数を、オーガナイザーには止まったものの数を添える。0 と、読めていない間は出さない。読めていない数を 0 と見せない
- 数はリンクの名前に含めず、説明として読み上げる。行き先の名前が数で変わらないようにする
- 今いる場所（チーム › プロジェクト）を、スマートフォンは画面の上、タブレットと PC は帯の上端に出す。押すと場所の一覧を開く。どれも選んでいない画面では「チームとプロジェクトの切り替え」と出す
- 場所の一覧は、チームを名前順に、その下にプロジェクトを名前順に並べ、末尾に「チームを作る」を置く。席を持つものだけを出し、割り当ての外は名前も数も出さない
- チームもプロジェクトも 1 つだけの人には、一覧を開かずに題だけを出す。選ぶ先が無いのに開かせない。スプリントの行き先も、その 1 つのプロジェクトにする
- オーガナイザーと承認待ちの一覧は、プロジェクトを選ばずに全部をまたいで並べる（決定 22）。待っているものは、どのプロジェクトのものでも同じく急ぐ。絞り込みは保存しない。絞ったまま忘れると、待っているものを見落とす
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
| S4 問い | 承認待ちの行か会話の項目 → 確定 | 3 | 1 | 2 秒 |
| S5 通知から承認 | 端末の通知 → 確定 | 2 | 1 | 通知を押してから 2 秒で読める |
| S5 Slack から承認 | Slack の URL → 確定 | 3 | 2 | 同じ |
| S6 移動中に読む | オフラインで開く → 承認資料 | 2 | 2 | 端末の写しから 1 秒 |
| サインインから | サインインの画面 → オーガナイザー | 1 | 1 | — |

- 承認資料・問いの選択肢・課題の候補は、別のページへ移らずに読めるようにする。GitHub へのリンクで代えてよいのは、コードと差分だけである
- Slack からの手数が 1 つ多いのは、プロジェクトを指す URL を運ばず、承認待ちの一覧を開くためである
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
| R5 `/p/:projectId/sprints/:sprintId` | スプリントの詳細 | F9・F10・F11・F13 | `sprints.get`・`lanes.list`・`progress_events.list`・`usage_records.list`・`approvals.list`・`questions.list`・`sprints.cancel`・`lanes.resume`・`notices.list`・`notices.mark_read` | 読める |
| R6 `/p/:projectId/approvals/:approvalId` | 承認の詳細 | F11・F12・F14 | `approvals.get`・`approvals.answer`・`notices.mark_read` | 読める |
| R7 `/p/:projectId/questions/:questionId` | 問い | F13・F14 | `questions.get`・`questions.answer`・`notices.mark_read` | 読める |
| R8 `/p/:projectId/settings` | プロジェクトの設定 | F4・F5・F6 | `projects.get`・`projects.update`・`repositories.list`・`repositories.add`・`repositories.remove`・`github_installations.list`・`project_transfers.list`・`project_transfers.create`・`project_transfers.delete`・`projects.close`・`sprints.list`・`lanes.list` | 読めない |
| R9 `/t/:teamId` | チーム | F3・F4・F6 | `teams.get`・`teams.update`・`teams.create`・`seats.list`・`seats.update`・`seats.delete`・`invitations.list`・`invitations.create`・`invitations.delete`・`invitations.accept`・`projects.list`・`project_transfers.list`・`project_transfers.accept` | 読めない |
| R10 `/t/:teamId/projects/new` | プロジェクトを作る | F4・F5 | `github_installations.list`・`github_installations.start`・`github_installations.verify`・`github_installations.link`・`projects.create` | 読めない |
| R11 `/t/:teamId/execution` | 実行の場所 | F17 | `execution_settings.get`・`execution_settings.update`・`model_keys.list`・`model_keys.create`・`model_keys.delete` | 読めない |
| R12 `/t/:teamId/usage` | 使える量と費用 | F19 | `usage.get`・`usage_records.list`・`spend_caps.update` | 読めない |
| R13 `/t/:teamId/audit` | 操作の記録 | F20 | `audit_records.list` | 読めない |
| R14 `/me` | 自分の設定 | F1・F2・F15・F16・F18 | `users.get`・`users.update`・`login_links.create`・`logins.create`・`logins.delete`・`notification_targets.list`・`notification_targets.authorize`・`notification_targets.create`・`notification_targets.test`・`notification_targets.delete`・`delegations.list`・`delegations.create`・`delegations.revoke`・`sessions.delete`・`machines.list`・`machines.create`・`machines.delete`・`machine_downloads.list`・`local_sessions.list` | 読める |
| R15 `/p/:projectId/organizers/:organizerId` | オーガナイザーの会話 | F24・F25 | `organizers.get`・`organizer_messages.list`・`organizer_messages.create`・`organizer_messages.withdraw`・`organizers.close`・`organizers.resume`・`notices.mark_read` | 読める |
| R16 `/approvals` | 承認待ちの一覧 | F7・F9・F14・F24 | `organizers.list`・`approvals.list`・`questions.list`・`sprints.list`・`waiting_counts.get`・`notices.list`・`notices.mark_read` | 読める |
| R17 `/m/:machineId/c/:containerId/sessions/:sessionId` | 手元の会話 | F27・F28 | `machines.list`・`local_sessions.list`・`local_messages.list`・`local_inputs.list`・`local_inputs.create`・`local_inputs.withdraw` | 読める |

R1 の画面は、つながらなくても開けるが、サインインはできない。

ルートの行に無い操作を画面が呼ぶと、型の検査と実行の両方で落ちる。設計に無い操作を画面が黙って増やせない。1 つの操作を足すときは、この表と contracts の操作の定義の両方に足す。機能の列も、その行の操作が受け持つ機能と合うことをテストが確かめる。

## これから作るもの

- Slack の通知先を足した後の戻りを R14 で受ける。戻りの `state` を、始めたタブの値と照合してから交換する（[通知先の登録](decisions.md#通知先の登録を結ぶ)）
- 通知の種類ごとに開く画面は、[通知の種類の表](decisions.md#通知)に従う
- Web アプリのアイコンに、承認待ちと同じ数を出す。通知の許可が無い端末では出さない
