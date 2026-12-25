# 手元の Chrome のモック

会話の AI が、利用者の PC の Chrome を操作するときの見え方。会話のカードから、拡張機能を入れる・範囲を選ぶ・つなぐ・切るまでと、設定の「PC の Chrome」、SaaS 管理の「開発者モード」を押して試せる。設計は [手元の Chrome](../../local-browser.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/local-browser/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/local-browser/index.html npm run mock:up` で開く。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 場面 | `?scene=` の後に、`first`（初めて。拡張機能が無い）・`pick`（範囲を選ぶ窓）・`saved`（保存した Chrome でつなぐ）・`on`（つないでいる間）・`lost`（途中で切れた）・`settings`（設定の「PC の Chrome」）・`admin`（SaaS 管理の「開発者モード」） |
| 開発者モード | `&dev=` の後に、`off`・`on` |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

本物の Chrome にはつながず、拡張機能も入れない。範囲を選ぶ窓は、実際は拡張機能が Chrome の別の窓に出す。タブと名前は作り物で、読み込み直すと戻る。

モックを直したら、`node docs/nd-factory/mock/local-browser/check.mjs http://127.0.0.1:8000/local-browser/index.html` を打つ。360・768・1280 px と明暗と場面の組ではみ出さないこと、初めてのときに入れる案内からつながるまで進むこと、nd-factory と GitHub のタブを開発者モードのほかでは選べないこと、保存した Chrome は 1 回でつながること、1 回で切れて何も残らないこと、途中で切れたときのトーストから 1 回でつなぎ直せることと、トーストが「×」と時間で消えること、保存した Chrome を削除できること、開発者モードの切り替えが記録に並ぶことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
