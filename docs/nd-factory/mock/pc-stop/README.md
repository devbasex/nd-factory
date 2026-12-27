# PC を休ませる・終了する・切り離すのモック

所有PC を休ませる・終了する・切り離す。止める順の進み・今すぐ止める・休止中と戻す・Docker の停止・切り離すときの変更の選び方・無くした PC・PC のコマンドを押して試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/pc-stop/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/pc-stop/index.html npm run mock:up` で開く。設計は [PC を休ませる・終了する・切り離す](../../pc-stop.md) にある。PC・セッション・変更の数は作り物で、何も止めず、消さない。点線の「（モック）次の段へ進める」は、止める順が進む代わりで、実際のフロントには出さない。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`running`（動いている）・`stopping`（止めている）・`rested`（休止中）・`quit`（終了した）・`docker`（Docker が止まった）・`detach`（切り離す）・`lost`（無くした PC）・`terminal`（PC のコマンド） |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/pc-stop/check.mjs http://127.0.0.1:8000/pc-stop/index.html` を打つ。360・768・1280 px と明暗と場面の組ではみ出さないこと、休ませると終了に確認を出さないこと、止める順の段階・待っている Git の書き込み・見込み時間・今すぐ止めて失われうるものを出すこと、戻すと動いていたものだけが再開すること、切り離すではすべてのリポジトリを選ぶまで進めず消す直前に 1 回だけ確認すること、無くした PC の残りの手順を出すことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。

## 実装したフロント

作ったフロントを作り物の値で動かして撮った画像である。幅は `pc`（1280 px）と `phone`（390 px）。

| 出す所と状態 | 画像 |
| --- | --- |
| 所有PC の動作環境: 動いている・止めている・休止中・終了した | [動いている](issue-1924-pc-running.png)・[止めている](issue-1924-pc-stopping.png)・[休止中](issue-1924-pc-rested.png)・[終了した](issue-1924-pc-quit.png)・[止めている（phone）](issue-1924-phone-stopping.png)・[休止中（phone）](issue-1924-phone-rested.png) |
| 所有PC の動作環境: 無くした・壊れた PC の切り離し | [ボタン](issue-2814-pc-detach-offline.png)・[確認](issue-2814-pc-detach-confirm.png)・[残りの手順](issue-2814-pc-detach-steps.png)・[ボタン（phone）](issue-2814-phone-detach-offline.png)・[確認（phone）](issue-2814-phone-detach-confirm.png)・[残りの手順（phone）](issue-2814-phone-detach-steps.png) |
| 左の一覧: 休止中 | [状態別](issue-1924-pc-rested-list.png)・[PC 別](issue-1924-pc-rested-bypc.png)・[状態別（phone）](issue-1924-phone-rested-list.png) |
| 会話のトースト: 休止中・終了した | [休止中](issue-1924-pc-rested-talk.png)・[終了した](issue-1924-pc-quit-talk.png)・[休止中（phone）](issue-1924-phone-rested-talk.png) |
