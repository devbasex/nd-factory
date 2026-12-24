# NDF の認証のモック

設定の「NDF の認証」。PC ごとに足りない認証を、続けて許可するページ。設計は [NDF の認証を続けて許可する](../../account-auth.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/account-auth/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/account-auth/index.html npm run mock:up` で開く。ブラウザーの幅を 640 px 未満にすると、スマートフォンの並びになる。

上端の帯で状態を選ぶ。URL の末尾でも指せる。「所有PC」のページは `#pc` を付ける。

| 状態 | URL の末尾 |
| --- | --- |
| 2 台目の PC を登録した（5 件を続けて許可する） | 無し |
| 1 台目の PC を登録した（Claude アカウントの名前を入力する） | `?state=first` |
| すべて設定済み | `?state=ready` |
| 1 台だけ GitHub が失効した | `?state=relogin` |
| PC がつながっていない | `?state=away` |
| オフライン | `?state=offline` |

[Claude アカウントをまとめて追加するページ](../../account-auth.md#claude-アカウントをまとめて追加する) は、このモックに無い。

点線の枠の「モックの操作」は、相手の画面での許可の代わりで、実際のフロントには出さない。期限切れも、ここから起こせる。

モックを直したら、`node docs/nd-factory/mock/account-auth/check.mjs http://127.0.0.1:8000/account-auth/index.html` を打つ。360・768・1280 px と明暗と状態の組ではみ出さないこと、続けて許可を最後まで押せること、「この PC では使わない」が件数に効くことを確認する。最後の行が `NG 0 errors []` なら通っている。末尾にディレクトリを足すと、ページの写しをそこへ書く。
