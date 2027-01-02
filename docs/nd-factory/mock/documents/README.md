# 共有文書のモック

共有文書。AI が作った文書を URL で受け取り、読み、動かし、直す。設計は [共有文書](../../shared-documents.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/documents/index.html#chat を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/documents/index.html npm run mock:up` で開く。

上端の帯の 1 → 2 → 3 の順に押すと、会話で URL を受け取り、読んで動かし、別の Claude アカウントの会話で直すまでを通せる。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 状態 | `?state=` の後に、`ok`（文書がある）・`empty`（まだ無い）・`unset`（置き場を決めていない）・`open`（置き場が非公開でなくなった） |
| 配色 | `&color=` の後に、`light`・`dark` |

表示できない部分のある共有文書を開いた状態は、実際のフロントを撮った画像で見る。文書の上に、表示できない部分があることを 1 行で出す（[PC](../../manual/images/documents-removed.webp)・[スマートフォン](issue-4072-phone.webp)）。

「動かす」は、設計と同じ二重の枠で本当に動かしている。会話と設定のページは流れを見せるための略図で、見た目の手本は `ui-v12/` である。

モックを直したら、`node docs/nd-factory/mock/documents/check.mjs http://127.0.0.1:8000/documents/index.html` を打つ。360・768・1280 px と明暗と状態の組ではみ出さないこと、押すまで動かないこと、公開のリポジトリを選べないことなどを確認する。最後の行が `NG 0 errors []` なら通っている。ページの写しは `documents/shots/` に書き、Git には入れない。
