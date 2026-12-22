# フィーチャートグルのモック

設定の「SaaS 管理」。フィーチャートグルの全体と利用者ごとの切り替え・SaaS オーナーを足す・外す・操作の記録を押して試せる。390 px と PC の幅を切り替えられる。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/feature-toggles/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/feature-toggles/index.html npm run mock:up` で開く。設計は [フィーチャートグルと SaaS 管理ページ](../../feature-toggles.md) にある。値は作り物で、読み込み直すと戻る。

上端の帯で次を選ぶ。実際のフロントには、この帯を出さない。

| 選ぶもの | 値（URL の末尾） |
| --- | --- |
| 利用者 | `?role=` の後に、`owner`（SaaS オーナー）・`member`（SaaS オーナーでない人） |
| 環境の種類 | `&env=` の後に、`development`・`production` |
| 項目 | `&item=` の後に、`flags`・`owners`・`history` |
| 幅 | `&view=` の後に、`phone`（390 px）・`pc` |
| 配色 | `&color=` の後に、`light`・`dark` |

モックを直したら、`node docs/nd-factory/mock/feature-toggles/check.mjs http://127.0.0.1:8000/feature-toggles/index.html` を打つ。360・768・1280 px と明暗と項目の組ではみ出さないこと、SaaS オーナーでない人に区分が出ないこと、全体の切り替えが確認なしにすぐ効くこと、運用のトグルに取り消せないことを書くこと、利用者をメールアドレスで指して足せ当たらなければ理由が出ること、最後の SaaS オーナーを外せないこと、操作が記録に並ぶことを確認する。最後の行が `OK 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
