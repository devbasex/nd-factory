# チャットモードのモック

Claude セッションを中心にしたフロント。1 つのファイルで、押すとフロントが変わる。持ち主がレビューを終えた、新しいフロントの手本である（[作り直しの設計](../../detail/web-routes.md#フロントの作り直し)）。「承認待ち・問い合わせ」のフロントと入口は、今の形では描いていない。[設計](../../detail/web-navigation.md#承認待ち問い合わせ) を見る。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/ui-v12/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/ui-v12/index.html npm run mock:up` で開く。

| 状態 | URL の末尾 |
| --- | --- |
| 利用中 | 無し |
| サインイン直後（最初の 1 人） | `?s=first` |
| サインイン直後（招待された人） | `?s=invited` |
| ndf設定（[設計](../../detail/ndf-settings.md)） | `#ndf`。採らなかった置き場所の案は `?nd=b#ndf` |
| その他のコンテナ（[設計](../../detail/dev-containers.md#開発コンテナを作り直さずに表示する)） | `#devc` |

画面の上端の「表示する状態」でも切り替えられる。点線の枠の「モックの操作」は、実際のフロントには出さない。

モックを直したら、サーバーを起動したまま、次の 3 つを打つ。`npm ci` で入る Playwright の Chromium を使う。ページの写しは `ui-v12/shots/` に書き、Git には入れない。

| コマンド | 確かめること | 通った印 |
| --- | --- | --- |
| `node docs/nd-factory/mock/ui-v12/setup-shot.mjs <URL>` | サインイン直後の 2 つの道順を最後まで押せる。狭い幅ではみ出さない | 「はみ出し」「開かない」の行が無く、`errors []` |
| `node docs/nd-factory/mock/ui-v12/flow.mjs <URL>` | 承認・回答・設定の結果が、ほかのページにも出る。ndf設定の追加・変更・削除・オフライン・Pull Request を押せ、その他のコンテナの会話の表示を始めると表示のみで残り、送信を許可すると「ndfコンテナ」へ移り、終了すると戻り、狭い幅ではみ出さない | `NG 0 errors []` |
| `node docs/nd-factory/mock/ui-v12/audit.mjs <URL>` | 各ページの文字を書き出す。件数と名前の食い違いを読んで探す | `errors []` |

`<URL>` は `http://127.0.0.1:8000/ui-v12/index.html` である。
