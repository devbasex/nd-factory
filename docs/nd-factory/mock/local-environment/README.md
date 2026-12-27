# ローカル検証環境のモック

所有PC の中で動かしたアプリの、検証環境のカード。状態の表示と、アプリを開く・止める・動かす・消すを押して試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確認

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/local-environment/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/local-environment/index.html npm run mock:up` で開く。設計は [ローカル検証環境](../../local-environment.md) にある。プロジェクト・PC・URL・大きさは作り物で、何も止めず、消さない。

動かさずに見るときは、次の画像を開く。どれも、まだ作っていないフロントの案である。

- PC の幅: [動作中](issue-2791-pc-running.png)・[「消す」を押したときの確認](issue-2791-pc-remove.png)
- スマートフォンの幅: [動作中](issue-2791-phone-running.png)・[Tailscale が未設定](issue-2791-phone-tailscale.png)

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`running`（動作中）・`preparing`（準備中）・`stopped`（停止中）・`failed`（起動できない）・`offline`（所有PC がオフライン）・`none`（まだ無い）・`remote`（Tailscale が未設定） |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/local-environment/check.mjs http://127.0.0.1:8000/local-environment/index.html` を打つ。360・390・768・1280 px と明暗と場面の組ではみ出さず、押せる部品が 44 px 以上であること、PC とスマートフォンの幅のどちらにも状態と「アプリを開く」「止める」「消す」があり、押すと変わること、確認を出すのが「消す」だけであること、開けないときに理由を出すことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
