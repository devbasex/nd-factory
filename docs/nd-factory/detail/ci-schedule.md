---
covers:
  - "tools/checks/src/ci-schedule.ts"
---
# main の定期の CI

[CI と手元の検査](ci.md) のうち、`main` の全体の `ci` を定期に流す決まりと、落ちたときの知らせ・原因のマージの探し方を持つ。

## main の定期の全体の実行

`main` の全体の `ci` は、`schedule` で 1 日 3 回（UTC の 0・5・10 時台。GitHub の定期の起動が混む毎時 0 分は避ける）と、`workflow_dispatch`（手動）で流す。既定のブランチが `main` なので、定期の回は `main` の先頭のコミットで動く。`main` への push の `ci` の結果を読むものは無い。反映のパイプラインは push を直に受けて起動し、GitHub Actions の結果を読まない。リリースの前には、出すコミットの全体の `ci` の成功を見る（[リリースの承認と作り方](../../operations/pipeline-approval.md#リリースの承認と作り方)）。

- 最初のジョブ `schedule-scope` は定期の回だけで動き、先頭のコミットで定期か手動の全体の回が既に成功していれば `full=false` を出す（`tools/checks/src/ci-schedule.ts scope`）。ほかのジョブは `schedule-scope` を待ち、`full=false` のときだけ飛ぶので、マージの無かった間の定期の回は最初のジョブだけで終わる。Pull Request・push・手動では `schedule-scope` が飛ばされて出力が空になり、ほかのジョブは動く。`schedule-scope` が落ちたときも出力が空になり、流す側に倒れる
- `schedule-scope` を先祖に持つジョブ（`e2e-shard` のように間に別のジョブを挟むものも）の `if` には `!cancelled()` か `always()` を付ける。状態の関数が無いと GitHub が暗黙の `success()` を掛けて先祖まで見るので、`schedule-scope` が飛ばされた回でいつも飛ぶ。外れると CI の定義のテストが落ちる
- 定期の回でジョブが 1 つでも落ちたら、`schedule-notify` が Issue で知らせる（`tools/checks/src/ci-schedule.ts notify`）。落ちたジョブの名前と結論・実行の URL・前に成功した全体の回からのコミットの範囲を書く。時間切れで打ち切られたジョブ（結論は `cancelled` か `timed_out`）と取り消されたジョブも、落ちたジョブに数える。同じ題の開いた Issue があれば、コメントを足す。`issues: write` はこのジョブにだけ与える
- 人が定期の回を実行ごと取り消したときも、`schedule-notify` が知らせる。時間切れも取り消しも、待つジョブの結果は同じ `cancelled` になる。どちらでも `main` の全体は確かめ終えていないので、見分けて黙るより知らせる方に倒す。わざと取り消した回の知らせは、届いた先で扱いを分ける
  - その取り消しで新しく起きた Issue で、本文にもコメントにもほかの失敗が書かれていなければ、閉じる
  - 前からある Issue へのコメントとして届いたか、ほかの失敗も書かれていれば、閉じずに残す。同じ題の Issue を使い回すので、まだ直っていない失敗を追っていることがある
- 題は、NDF の `ndf supervisor` が既定のブランチの定期実行で落ちたチェックに使う題（`デフォルトブランチ main の必須でないチェックが落ちている`）と同じにする。`ndf supervisor` は同じ題の Issue を使い回し、`## 落ちたチェック` の章を今の失敗に置き換えるので、同じ失敗で Issue が 2 件にならない。使い回すのは、持ち主・メンバー・共同作業者か GitHub Actions が作った Issue だけにする（外の人が同じ題で作った Issue に書かない）
- 定期の回の失敗は、NDF がマージを止めない失敗として扱う（定期実行で動いたチェックは、マージを止める落ちたチェックに数えない）

## main の定期の実行の並び

`main` の定期・手動の `ci` は、枝ごとに 1 つの `concurrency` のグループ（`ci-<ref>`）に入れ、`cancel-in-progress` は Pull Request でだけ真にする。動いている実行は取り消さず、まだ始まっていない古い実行だけを、同じグループの新しい実行が取り消す（GitHub の `concurrency` の決まり）。並びに残るのは、動いている 1 本と最も新しい 1 本である。始まる前に取り消された実行は、結論が `cancelled` でジョブを 1 つも動かさない。`schedule-notify` も動かず、知らせは出ない。`leak-check-push` は `leak-check-push.yml` の枝ごとのグループで同じく並ぶ。

## main の失敗を起こしたマージを探す

定期の回は前の回からのマージをまとめて確かめるので、落ちた回が受け持つのは、前に成功した全体の回のコミット `<前>` から、落ちた回のコミット `<落ちた>` までのマージのすべてである。知らせの Issue に、その範囲が書かれる。

1. `gh run list --workflow ci --branch main --event schedule --limit 20 --json databaseId,headSha,status,conclusion`（手動の回は `--event workflow_dispatch`）で、`<落ちた>` と `<前>` を読む。`<前>` は、結論が `success` の実行まで遡る。結論が `cancelled` の実行のうち、知らせの Issue に書かれた回（時間切れか、途中の取り消し）は `<落ちた>` になりうる。始まる前に取り消された実行は除く
2. `git log --first-parent --oneline <前>..<落ちた>` でマージを並べる。1 件なら、それが起こした
3. 2 件以上なら、どれも Pull Request では通っているので、マージの重なりで落ちている。`git bisect start --first-parent <落ちた> <前>` と `git bisect run <落ちた検査のコマンド>`（`npm run check`、または `npm run e2e -w apps/web -- <spec>`。拡張機能の e2e なら `-w apps/browser-extension`）で絞る

## 決めたことと理由

- **`main` への push では全体の `ci` を流さず、1 日 3 回の定期と手動で流す**。push ごとに流すと、組織の同時に動けるジョブの上限（20）で Pull Request の `ci` を待たせ、マージが遅れる。引き換えに、Pull Request どうしの組み合わせで壊れたことに気づくのが、最長で次の定期の回まで遅れる。リリースの前に、出すコミットで全体の `ci` の成功を見るので、リリースへ出る前には必ず見つかる。漏れの検査は遅らせないよう、`leak-check-push` を `leak-check-push.yml` へ分けて push ごとに流す。採らなかった案: 定期の回をワークフローごと分ける案は、同じジョブを 2 か所に書くことになり、必須のチェックの名前の照合も 2 つのワークフローに割れる。失敗の知らせを NDF の `ndf supervisor` だけに任せる案は、`ndf supervisor` が動いていない間の失敗に気づけない。題を同じにして、どちらが先に起票しても 1 件にする
- **動いている実行を取り消すのは Pull Request だけにし、main の定期・手動の実行は、まだ始まっていない古い実行だけを取り消す**。動いている定期・手動の実行を取り消すと、分けた e2e が取り消されてまとめのジョブが失敗にし、問題が無くてもデフォルトブランチの検査が落ちたと見える。一方、実行をコミットごとに全部流すと、同時に動けるジョブの上限に溜まり、Pull Request の `ci` が長く待つ。最も新しいコミットの検査はいつも動くので、落ちたことは見逃さない。Pull Request は最新のコミットの結果だけが要るので、動いている古い実行も取り消す。採らなかった案: main の push で、Pull Request で通した検査を省く案は、マージの重なりで壊れたことを見逃す。形が外れると、CI の定義のテストが落ちる
