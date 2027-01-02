# Google につなぐページのモック

会話に出た URL から Google につなぐ流れと、うまくいかないときのページ。設計は [Google への接続](../../google-connection.md) にある。

## 見方と直した後の確かめ

[手元のサーバー](../README.md#手元で見る)で http://127.0.0.1:8000/google-connection/index.html を開く。プロジェクト Skill `mock-viewer` では `MOCK_START=/google-connection/index.html npm run mock:up` で開く。中身は作り物で、Google へは何も送らない。

上端の帯で様子を選ぶ。URL の末尾の `?scene=` と `&color=`（`light`・`dark`）でも指せる。モックの画像は、このディレクトリの `issue-3119-*.png` である。実装したページの様子の一覧と画像（`issue-3955-*.webp`・`issue-4197-*.webp`）は [設計書の「様子」](../../google-connection.md#様子) にあり、モックと違う所は実装したページに従う。Google の許可のページは「Google で許可した（モックの操作）」で代える。

モックを直したら、`node docs/nd-factory/mock/google-connection/check.mjs http://127.0.0.1:8000/google-connection/index.html docs/nd-factory/mock/google-connection` を打つ。9 つの様子・2 つの幅・明暗の組で、はみ出さないこと・押す所が 44 px 以上あること・axe の違反が無いこと・貼り付ける欄が無いことを確かめ、画像を撮り直す。
