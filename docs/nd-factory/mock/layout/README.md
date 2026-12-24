# 部品の位置関係のモック

承認待ち・問い合わせとその詳細パネル・進捗と実行の詳細・会話の見出しの「⋯」・プロジェクトの設定への道を、直す前の形（モックの「今」）とフロントに入れた形（「直した後」）で並べたもの。390 px と PC の幅を切り替えられる。「直した後」をフロントに入れた。持ち主がスマートフォンで確かめる前。設計は [会話の見出し](../../detail/local-conversation.md#会話の見出し)・[進捗と実行の詳細](../../detail/local-conversation.md#進捗と実行の詳細)・[承認待ち・問い合わせ](../../detail/web-navigation.md#承認待ち問い合わせ)・[ナビゲーション](../../detail/web-navigation.md#ナビゲーション)。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/layout/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/layout/index.html npm run mock:up` で開く。4 つの場面ごとに、直す前の形（「今」）とフロントに入れた形（「直した後」）を並べる。上端の帯の「幅」（`?view=phone`・`?view=pc`）と「配色」（`&color=light`・`&color=dark`）で切り替える。実際のフロントには、この帯を出さない。
