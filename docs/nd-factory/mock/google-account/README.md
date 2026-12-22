# Google アカウント連携のモック

設定の「アカウント」の「Google アカウント」（追加の 4 段）と、プロジェクトの設定の「自分の Google アカウント」。設計は [Google アカウント連携](../../google-account.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/google-account/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/google-account/index.html npm run mock:up` で開く。ブラウザーの幅を 640 px 未満にすると、スマートフォンの並びになる。

上端の帯で状態を選ぶ。URL の末尾でも指せる。プロジェクトの設定は `#project` を付ける。

| 状態 | URL の末尾 |
| --- | --- |
| まだつないでいない | 無し |
| 仕事用のアカウントをつないだ | `?state=ready` |
| Google がログインを無効にした | `?state=relogin` |
| PC がつながっていない | `?state=away` |
| オフライン | `?state=offline` |

点線の枠の「モックの操作」は、クライアントの JSON のファイルを選ぶこと・戻り先の URL を貼ることの代わりで、実際のフロントには出さない。5 分を過ぎた形も、ここから起こせる。

モックを直したら、`node docs/nd-factory/mock/google-account/check.mjs http://127.0.0.1:8000/google-account/index.html` を打つ。360・768・1280 px と明暗と状態の組ではみ出さないこと、追加の 4 段を最後まで押せること、Gmail を使うときにラベルが要ることを確認する。最後の行が `NG 0 errors []` なら通っている。末尾にディレクトリを足すと、写しをそこへ書く。
