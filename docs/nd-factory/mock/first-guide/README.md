# 始まりの選択と、最初の 1 件の案内のモック

初めて使う人が「新しく作成」か「今あるリポジトリを任せる」を選ぶ所と、最初の 1 件が終わるまでの 4 つの段の一覧を見られる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/first-guide/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/first-guide/index.html npm run mock:up` で開く。決まりは [初めて使う人の案内](../../first-guide.md) にある。リポジトリ・Issue・PC・チームは作り物で、ボタンを押しても次へは進まない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。幅は、ブラウザーの幅を変えて見る。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 始まりの場面 | `?scene=` の後に、`setup`（セットアップの初め）・`setup-new`（「新しく作成」を選んだ後）・`setup-invited`（招待リンクを開いた人）・`ready`（準備が済み、セッションが無い）・`home`（トップ）・`new-talk`（「新しく作成」の会話） |
| 案内の場面 | `?scene=` の後に、`guide-settings`・`guide-phase`・`guide-task`・`guide-running`・`guide-stopped`・`guide-result`・`guide-finished`（段を順に）・`guide-folded`（畳んだ形）・`guide-closed`（閉じた後に開き直す所）・`guide-unread`（状態を読めない） |
| 配色 | `&color=` の後に、`light`・`dark` |
| 帯 | `&bare` で帯を隠す |

モックを直したら、`node docs/nd-factory/mock/first-guide/check.mjs http://127.0.0.1:8000/first-guide/index.html` を打つ。360・390・768・1280 px と明暗と場面の組ではみ出さず、押せる部品が 44 px 以上あること、招待された人にだけ 3 つ目の道が出ること、案内がいつも 4 つの段で、次にすることが 1 つだけであることを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

始まりの場面の画像（`issue-3953-setup*`・`issue-3953-ready*`・`issue-3953-home-*`・`issue-3953-new-talk-*`）は、このモックの写しでなく、作ったフロントを作り物のデータで動かして撮ったものである。参加した後（`setup-joined`）と、GitHub の作成ページで作る欄（`ready-github`）は画像だけがある。案内の場面は 2 種類ある。`issue-3953-guide-*` はモックの写しで、`issue-4003-*-phone` は、作ったフロントを作り物のデータで動かして撮ったものである。PC の幅の見え方は、[最初の 1 件を進めるマニュアル](../../manual/first-guide.md) の画像で見られる。マニュアルと同じ中身の 5 枚（`setup-new-pc`・`setup-joined-pc`・`ready-pc`・`ready-github-pc`・`home-phone`）はここに置かず、[マニュアルの画像](../../manual/images/)の `start-choice-*` を使う。写しを書き直すときは、始まりの場面の画像を上書きせず、この 5 枚も足さない。
