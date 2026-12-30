# K6 と K7 の設定の案

[外さないもの](mission-freedom.md#外さないもの) の K6（プロジェクトの割り当てと、見られる範囲を変える操作の確定）と K7（消すと戻せない操作の確定）を、AI が [設定の案](detail/api.md#設定の案) として書き、本人が会話のカードで確定する。確定は、フロントのふだんのページと同じ操作を本人の権限で通す（I14・I46）。会話の AI が書ける設定の案は、これと [シークレットの入力](mission-scenarios.md#案の受け取りと確定) と [シークレットを別のアカウントグループへ移す変更](work-teams.md#今の-2-つの決まりとの両立) だけで、ほかの設定は AI が直に変える。

| 種類 | 確定で呼ぶ操作 |
| --- | --- |
| [`project_create`](detail/api.md#プロジェクトを作る案と-github-app-の接続) | `projects.create` |
| `project_transfer`・`project_transfer_accept` | `project_transfers.create`・`project_transfers.accept` |
| `project_archive` | `projects.archive` |
| `invitation_create` | `invitations.create` |
| `repository_add`: 今あるプロジェクトに足すサブのリポジトリ | `repositories.add` |
| `shared_document_place` | `shared_document_places.update`。リポジトリが null なら外す |
| `work_repository_create`・`work_repository_update`・`work_repository_delete` | `work_repositories.create`・`work_repositories.update`・`work_repositories.delete` |
| `account_delete`・`team_delete`・`machine_delete`・`session_delete` | `users.delete`・`teams.delete`・`machines.delete`・`session_containers.delete` |

| 決まり | 理由 |
| --- | --- |
| カードに、対象の呼び名を出す。戻せない変更（K7 の 4 つと、アーカイブ・ndf-home のリポジトリの変更と解除）には、失うものと、元に戻せないことも出す | 本人が、何を失うかを読んでから確定する |
| セッションの削除の案は、push していない作業の数を案の行に残し、カードに出す。数が分からなければ、未保存の変更があれば削除せずに残ると書く | 失う作業を、確定の前に知らせる |
| 案を受けるときは、外へ働きかけない。リポジトリを登録できるかの GitHub への問い合わせ・Cognito の利用者の削除・PC の接続の切断は、確定だけが行う | 案を出しただけで、何かが変わることを防ぐ。マシンの API の関数は、Cognito の利用者を消す権限を持たない。GitHub App の秘密鍵は [承認のチェック](detail/decisions.md#承認のないマージを-github-で止める) などのために読めるが、案を受けるときは使わない |
| `repository_add` のカードには、足す先のプロジェクトの名前・リポジトリの `owner/name`・足すとそのプロジェクトを読める人が読めるようになることを出す。プロジェクトのチームの GitHub App からリポジトリが見えなければ、[`project_create` と同じ接続の欄](detail/api.md#プロジェクトを作る案と-github-app-の接続) を出し、見えるまで確定に含めない | だれに見えるようになるかを読んでから確定する。GitHub App の設定のために、会話から離れずに済む。カードの例は [確定できるとき](mock/issue-3492-ready-phone.webp) と [接続を待つとき](mock/issue-3492-github-phone.webp) |
| `repositories.add` は [人に限る操作](detail/api.md#人に限る操作) にしていない。`repository_add` は、AI が本人に読ませてから足すための道で、API は [ミッションの証明](mission-freedom.md#ミッションの証明) での直の呼び出しを断らない。この表のほかの操作は、証明では 403 `human_only` になる（`session_containers.delete` は、push していない作業があるときだけ） | 委任の AI エージェントもツールとして使う操作で、人に限ると、その使い方も止まる |
| `repository_add` の案を受けたら、`nd-settings` は、足した後にサブリポジトリの Issue を計画で流すのに要るもの（[プロジェクトの設定の写し](detail/session-claude.md#プロジェクトの設定の写し) が会話へ伝えるものと同じ文）も出す | ミッションのセッションのプロジェクトは ndf-home なので、足した先のプロジェクトの写しは届かない |
| 退会の案を受けるときに確かめるのは、最後の持ち主であるチームが無いことだけである。ほかの理由は確定が断る | マシンの API の関数が触れる行を増やさない |
| 退会の確定は、Cognito の利用者を消す直前に、本人のログインが生きているかを照らし直す | 外へ働きかけるほかの操作と同じ守りにする |
| 退会は、選んだ変更の最後に送る。確定したら、サインアウトしてサインインのページへ移る | 先に退会すると、残りの変更を送れない |

移しの ID は [今の設定](detail/api.md#今の設定) に出さない。AI が移しの受け入れの案を書くには、`project_transfers.list` を読む [ミッションの証明](mission-freedom.md#ミッションの証明) を使う。

## 案の後に値が変わったとき

[設定の案](detail/api.md#設定の案) のどの種類の [確定](detail/api.md#確定する) にも当たる。

| 決まり | 理由 |
| --- | --- |
| 案の「変える前の値」と今の値を、フロントの操作を呼ぶ前に照らす。違えば、サインインの利用者の削除や PC の接続の切断も行わずに断る | 確定を断ったのに、戻せない処理だけが済むことを防ぐ |
| 違うときは、案を受けるときと同じ、外へ働きかけない呼び方で操作の断る理由を見る。あればその理由を返し、無ければ 409 `state_mismatch` を返す | 見えなくなった対象は、値が変わったことも知らせず 404 にする（I2） |
| 「変える前の値」が変わったら、案の行を今の値に揃えずに断る。同じ案の変更を先に確定して変わったときも、AI が名前などを直に変えたときも同じで、AI が案を出し直す | 本人が読んだものと違う変更を通さない |
